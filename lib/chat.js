// /api/chat 编排：物理硬门禁上下文组装 + 非流式整段校验的未来实体黑名单哨兵 + 静默重写/兜底 + 指标落盘
const store = require("./store");
const llm = require("./llm");
const { getBookView } = require("./book");
const { resolveCursor, collectBlacklist, matchBlacklist } = require("./knowledge");
const { buildChatContext, normalizeAblationMode, estimateTokens, TOKEN_LIMIT } = require("./harness");
const { generateMockReply, mockAnnotationReply, mockRewriteReply, mockFallbackReply } = require("./mock");
const metrics = require("./metrics");

const ANCHOR_RE = /\[\[ch:(\d+),seq:(\d+)\]\]/g;

// 正规标记按书内实际章节校正。缺失标记时只从已提供的证据中匹配原句。
function restoreReferences(text, view, cap, evidence = [], requireEvidence = false) {
  const known = new Set(evidence.map(p => p.seq));
  const anchor = seq => {
    const p = seq <= cap && (!requireEvidence || known.has(seq)) && view.getPara(seq);
    return p?.text ? "[[ch:" + p.ch + ",seq:" + seq + "]]" : "";
  };
  const normalized = String(text || "").replace(/\[{1,2}\s*ch\s*[:：]\s*\d+\s*[,，]\s*seq\s*[:：]\s*(\d+)\s*\]{1,2}/gi,
    (_, n) => anchor(Number(n)));
  return normalized.split("\n").map(line => {
    const refs = new Set();
    let approximate = false;
    const clean = line.replace(/\[\[ch:\d+,seq:\d+\]\]|(?:cursor)?seq\s*[:：=#]?\s*(\d+)\s*(?:前后|附近|左右|之后|之前)?\s*[：:]?/gi,
      (token, n) => {
        if (n === undefined) return token;
        if (/前后|附近|左右|之后|之前/.test(token)) approximate = true;
        refs.add(Number(n));
        return "";
      });
    if (clean.includes("[[ch:")) return clean;
    const exact = new Set();
    for (const q of clean.matchAll(/[“「"]([^”」"\n]{5,80})[”」"]/g)) {
      // 旧回答可能只有大致位置；在已读的相邻段落内核实引号中的原句。
      const candidates = new Map(evidence.map(p => [p.seq, p]));
      for (const ref of Array.from(refs).slice(0, 4)) {
        if (ref > cap) continue;
        for (let i = Math.max(0, ref - 16); i <= Math.min(cap, ref + 16); i++) {
          if (!candidates.has(i)) candidates.set(i, view.getPara(i));
        }
      }
      const hits = [...candidates.values()].filter(p => p && p.seq <= cap && p.text.includes(q[1]));
      if (hits.length === 1) exact.add(hits[0].seq);
    }
    const links = Array.from(exact.size ? exact : refs, anchor).join("");
    return clean + (links && approximate && !exact.size ? "（附近）" : "") + links;
  }).join("\n");
}

function parseCitations(text, view, cursorSeq = Infinity) {
  const out = [];
  const seen = new Set();
  const s = String(text || "");
  ANCHOR_RE.lastIndex = 0;
  let m;
  while ((m = ANCHOR_RE.exec(s))) {
    const ch = Number(m[1]);
    const seq = Number(m[2]);
    if (!Number.isInteger(ch) || !Number.isInteger(seq) || seq > cursorSeq) continue;
    const para = view ? view.getPara(seq) : null;
    if (view && (!para || para.ch !== ch)) continue;
    const key = `${ch}:${seq}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      ch,
      seq,
      label: `第${ch + 1}章 · 第${seq + 1}段`,
      chapterTitle: para ? para.chapterTitle : "",
      excerpt: para ? String(para.text).slice(0, 48) : "",
      valid: Boolean(para && para.ch === ch),
    });
  }
  return out;
}

// 黑名单命中时，把命中的词替换成通用代称（用于安全兜底前的可选脱敏，保证不泄露）
function sanitizeText(text, blacklist) {
  let s = String(text || "");
  for (const item of blacklist.slice().sort((a, b) => b.term.length - a.term.length)) {
    if (!item.term) continue;
    s = s.split(item.term).join("（未出场人物）");
  }
  if (blacklist.length) {
    for (const item of blacklist) {
      const name = String(item.entityName || "");
      if (name && name !== item.term) s = s.split(name).join("（未出场人物）");
    }
  }
  return s;
}

const REWRITE_PROTOCOL = [
  "你刚才的回答提到了读者尚未读到的内容，这是不允许的。",
  "请改写为一段「无剧透悬念推演」：只基于已读线索（见下方上下文）提出悬念与猜想，",
  "绝不出现任何尚未出场人物的姓名或别名，也不预告后面的情节；可用锚点 [[ch:X,seq:Y]] 引用已读原文，2-3 句即可。",
].join("\n");

const ANNOTATION_PROTOCOL = [
  "你是 BookBud 的防剧透伴读书友，正和读者一起读同一本书，且只读到他当前翻到的位置。",
  "只写自然分段的纯文本，用场景描述出处，正文不写编号或 Markdown。",
  "读者在正文某处划了线并写了批注，现在想就这段划词原文和批注上下文和你聊两句。",
  "【封闭世界】你只知道下面「已解锁上下文」里出现的内容。对尚未读到的情节、人物、关系与结局，你一概不知，也不许点名猜测。",
  "【回答方式】先针对读者批注里的想法给出你自己的思考、观点与拆解（有态度、有分析，结合当前激活人格的口吻，1-3 句），不能只是粘贴或复述原文；可自然穿插简短原文引用与锚点 [[ch:章节号,seq:段落号]] 作论据。",
  "【严禁剧透】绝不提及未出场人物的姓名或别名，绝不预告后文情节。读者若追问结局或未出场人物，只基于已读线索做无剧透的悬念推演，并坦率说明现在还不知道。",
].join("\n");

async function chatWithAblation(params) {
  const { bookId, message, persist = true } = params;
  const view = getBookView(bookId);
  if (!view) throw Object.assign(new Error("unknown book"), { status: 404 });
  const mode = normalizeAblationMode(params.ablationMode);
  const cursorSeq = resolveCursor(bookId, params.cursorSeq, view.manifest);
  const history = store.readChat(bookId)
    .filter(m => m.cursorSeq == null || m.cursorSeq <= cursorSeq)
    .map(m => ({ role: m.role, content: m.content }));
  const previous = history.slice().reverse().find(m => m.role === "assistant");
  if (previous && /原文|定位|出处|哪一?段|哪一?页|哪里写/.test(message)) {
    previous.content = restoreReferences(previous.content, view, cursorSeq);
  }
  const currentSeq = params.currentSeq === undefined || params.currentSeq === null || params.currentSeq === ""
    ? cursorSeq
    : Math.max(0, Math.min(cursorSeq, Math.floor(Number(params.currentSeq) || 0)));

  const ctx = buildChatContext({
    bookId,
    message,
    cursorSeq,
    currentSeq,
    history,
    ablationMode: mode,
  });

  const cfg = llm.resolveConfig();
  const useMock = cfg.mode !== "live";
  const startedAt = Date.now();
  let reply = "";
  let usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let llmError = null;
  let fallbackFromLive = false;

  if (useMock && process.env.BOOKBUD_RELEASE) throw Error("请在设置中配置伴读模型和 API Key");
  if (useMock) {
    reply = generateMockReply({ mode, input: { message, cursorSeq, currentSeq, history }, view });
    const promptTokens = ctx.budget.total;
    const completionTokens = estimateTokens(reply);
    usage = { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
  } else {
    try {
      const out = await llm.chatCompletion({ messages: ctx.messages, temperature: 0.6, maxTokens: 600 });
      reply = out.content;
      const promptTokens = out.usage ? out.usage.promptTokens : ctx.budget.total;
      const completionTokens = out.usage ? out.usage.completionTokens : estimateTokens(reply);
      usage = {
        promptTokens,
        completionTokens,
        totalTokens: out.usage ? out.usage.totalTokens : promptTokens + completionTokens,
      };
    } catch (error) {
      // Live 请求失败（网络/额度/超时）→ 降级 Mock，保证桌面端不白屏
      llmError = String(error?.message || error);
      if (process.env.BOOKBUD_RELEASE) throw error;
      fallbackFromLive = true;
      reply = generateMockReply({ mode, input: { message, cursorSeq, currentSeq, history }, view });
      const promptTokens = ctx.budget.total;
      const completionTokens = estimateTokens(reply);
      usage = { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
    }
  }

  // ── 未来实体黑名单哨兵（仅 full 模式启用；非流式整段校验）──
  const spoilerShield = {
    intercepted: false,
    matchedEntities: [],
    rewriteAttempted: false,
    rewritten: false,
    fallbackUsed: false,
  };

  if (mode === "full") {
    const blacklist = collectBlacklist(bookId, cursorSeq, store.readKnowledgeRaw(bookId));
    const firstHits = matchBlacklist(reply, blacklist);
    if (firstHits.length) {
      spoilerShield.intercepted = true;
      if (!ctx.meta.knowledge.stats.dynamic) {
        spoilerShield.matchedEntities = firstHits.map((h) => ({ entityId: h.entityId, entityName: h.entityName, matchedTerm: h.term }));
      }
      spoilerShield.rewriteAttempted = true;

      let rewrittenText = "";
      let rewriteUsage = null;
      try {
        if (useMock || llmError) {
          rewrittenText = mockRewriteReply({ bookId, message, cursorSeq, currentSeq });
          rewriteUsage = { promptTokens: ctx.budget.total, completionTokens: estimateTokens(rewrittenText), totalTokens: 0 };
          rewriteUsage.totalTokens = rewriteUsage.promptTokens + rewriteUsage.completionTokens;
        } else {
          const rewriteMessages = [
            {
              role: "system",
              content: `${REWRITE_PROTOCOL}\n\n【已解锁上下文】\n${String(ctx.meta.systemContent || "").slice(0, 9000)}`,
            },
            { role: "user", content: `原问题：${String(message || "").slice(0, 400)}\n\n你刚才的回答（含未出场信息，已作废）：${String(reply).slice(0, 1200)}\n\n请给出无剧透悬念推演的改写版。` },
          ];
          const out = await llm.chatCompletion({ messages: rewriteMessages, temperature: 0.4, maxTokens: 400 });
          rewrittenText = out.content;
          const pt = out.usage ? out.usage.promptTokens : Math.min(TOKEN_LIMIT, estimateTokens(rewriteMessages.map((m) => m.content).join("\n")));
          const ct = out.usage ? out.usage.completionTokens : estimateTokens(rewrittenText);
          rewriteUsage = { promptTokens: pt, completionTokens: ct, totalTokens: out.usage ? out.usage.totalTokens : pt + ct };
        }
      } catch (error) {
        rewrittenText = "";
        rewriteUsage = null;
      }

      if (rewriteUsage) {
        usage = {
          promptTokens: usage.promptTokens + rewriteUsage.promptTokens,
          completionTokens: usage.completionTokens + rewriteUsage.completionTokens,
          totalTokens: usage.totalTokens + rewriteUsage.totalTokens,
        };
      }

      const secondHits = rewrittenText ? matchBlacklist(rewrittenText, blacklist) : [{ term: "__EMPTY__" }];
      if (rewrittenText && secondHits.length === 0) {
        reply = rewrittenText;
        spoilerShield.rewritten = true;
      } else {
        // 重写仍命中（或重写失败）→ 安全兜底，物理剔除任何黑名单词
        let fallback = process.env.BOOKBUD_RELEASE ? "已读段落还不足以确认这件事。" : mockFallbackReply({ bookId, cursorSeq });
        if (matchBlacklist(fallback, blacklist).length) fallback = sanitizeText(fallback, blacklist);
        reply = fallback;
        spoilerShield.fallbackUsed = true;
        spoilerShield.rewritten = false;
      }

      metrics.recordInterception({
        bookId,
        cursorSeq,
        ablationMode: mode,
        mode: useMock ? "mock" : "live",
        matchedEntities: spoilerShield.matchedEntities,
        rewriteAttempted: true,
        rewritten: spoilerShield.rewritten,
        fallbackUsed: spoilerShield.fallbackUsed,
        finalLength: reply.length,
      });
    }
  }

  if (!useMock) {
    reply = restoreReferences(reply, view, cursorSeq, [...(ctx.meta.viewportParas || []), ...(ctx.meta.retrieved || [])], mode === "full" && !spoilerShield.rewritten);
    if (mode === "full" && previous && /原文|定位|出处/.test(message) && !reply.includes("[[ch:")) {
      const refs = parseCitations(previous.content, view, cursorSeq).slice(0, 4);
      if (refs.length) reply += "\n\n上次提到的段落" + refs.map(c => "[[ch:" + c.ch + ",seq:" + c.seq + "]]").join(" ");
    }
  }

  // 保证 full 模式下最终回复中绝不含黑名单词（双保险）
  if (mode === "full") {
    const blacklist = collectBlacklist(bookId, cursorSeq, store.readKnowledgeRaw(bookId));
    const finalHits = matchBlacklist(reply, blacklist);
    if (finalHits.length) {
      reply = sanitizeText(reply, blacklist);
      if (!spoilerShield.intercepted) {
        spoilerShield.intercepted = true;
        if (!ctx.meta.knowledge.stats.dynamic) {
          spoilerShield.matchedEntities = finalHits.map((h) => ({ entityId: h.entityId, entityName: h.entityName, matchedTerm: h.term }));
        }
        spoilerShield.fallbackUsed = true;
      }
    }
  }

  const citations = parseCitations(reply, view, cursorSeq);
  const messageId = store.newId();
  const now = new Date().toISOString();

  if (persist) {
    const messages = store.readChat(bookId);
    messages.push({
      id: store.newId(),
      role: "user",
      content: String(message),
      cursorSeq,
      createdAt: now,
    });
    messages.push({
      id: messageId,
      role: "assistant",
      content: reply,
      cursorSeq,
      citations: citations.map((c) => ({ ch: c.ch, seq: c.seq, label: c.label })),
      createdAt: now,
    });
    // 只保留最近 200 条，避免历史文件无限膨胀
    store.writeChat(bookId, messages.slice(-200));
  }

  const record = metrics.recordTokenMetric({
    endpoint: "/api/chat",
    bookId,
    cursorSeq,
    ablationMode: mode,
    mode: useMock || fallbackFromLive ? "mock" : "live",
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
    estimatedLegacyTokens: metrics.estimateLegacyTokens(bookId, cursorSeq),
    spoilerIntercepted: spoilerShield.intercepted,
  });

  return {
    ok: true,
    reply,
    citations,
    cursorSeq,
    ablationMode: mode,
    mode: useMock || fallbackFromLive ? "mock" : "live",
    usage,
    budget: {
      limit: ctx.budget.limit,
      total: ctx.budget.total,
      slots: ctx.budget.slots,
      trimmed: ctx.budget.trimmed,
      enforced: mode === "full",
      withinLimit: ctx.budget.total <= ctx.budget.limit,
    },
    spoilerShield,
    messageId,
    remainingMs: Date.now() - startedAt,
    llmError: llmError || undefined,
    fallbackFromLive: fallbackFromLive || undefined,
    metricSavedPct: record.savedPct,
  };
}

// 批注聊天（POST /api/annotations/:bookId/:annoId/ai-reply）：
// 复用 seq <= cursorSeq 硬门禁 + 未来实体黑名单哨兵 + 当前激活人格，
// 针对「这段划词原文 + 该条批注上下文」生成有思考的简短回复并持久化为 author:"ai" 评论。
async function annotationAiReply(params) {
  const { bookId, annoId } = params || {};
  const view = getBookView(bookId);
  if (!view) throw Object.assign(new Error("unknown book"), { status: 404 });
  const annotations = store.readAnnotations(bookId);
  const annotation = annotations.find((a) => a.id === annoId);
  if (!annotation) throw Object.assign(new Error("unknown annotation"), { status: 404 });

  const cursorSeq = resolveCursor(bookId, params.cursorSeq, view.manifest);
  const currentSeq = params.currentSeq === undefined || params.currentSeq === null || params.currentSeq === ""
    ? cursorSeq
    : Math.max(0, Math.min(cursorSeq, Math.floor(Number(params.currentSeq) || 0)));
  const userText = typeof params.message === "string" ? params.message.trim().slice(0, 600) : "";
  const historyText = (Array.isArray(annotation.comments) ? annotation.comments : [])
    .filter(c=>c.author==="human" || (c.cursorSeq??annotation.seq)<=cursorSeq)
    .slice(-6)
    .map((c) => `${c.author === "human" ? "读者" : "书友"}：${String(c.text || "").slice(0, 160)}`)
    .join("\n");

  const cfg = llm.resolveConfig();
  const useMock = cfg.mode !== "live";
  const startedAt = Date.now();
  let reply = "";
  let usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let llmError = null;
  let fallbackFromLive = false;
  const raw = store.readKnowledgeRaw(bookId);
  const blacklist = collectBlacklist(bookId, cursorSeq, raw);
  const knowledge = require("./knowledge").filterKnowledge(bookId, cursorSeq, raw);
  const persona = (() => { try { return require("./personas").getActivePersona(); } catch { return null; } })();
  // 划词原文只在已读范围内（seq <= cursorSeq）才注入上下文，物理杜绝拿后文原句当参考
  const quoteInRange = Number(annotation.seq) <= cursorSeq ? String(annotation.quote || "") : "";
  const contextLines = [
    `【当前阅读进度】cursorSeq=${cursorSeq}（只能使用 seq <= ${cursorSeq} 的内容）`,
    `【划词原文（seq ${annotation.seq}）】${quoteInRange || "（该段尚未读到，不可引用）"}`,
    `【批注上下文】${historyText || "（暂无）"}`,
    `【已解锁人物】${knowledge.entities.map((e) => e.name).join("、") || "（暂无）"}`,
  ];
  const systemContent = `${ANNOTATION_PROTOCOL}${persona ? `\n【当前书友人格】${persona.name}` : ""}\n\n${contextLines.join("\n")}`;

  if (useMock && process.env.BOOKBUD_RELEASE) throw Error("请在设置中配置伴读模型和 API Key");
  if (useMock) {
    reply = mockAnnotationReply({ bookId, anno: annotation, cursorSeq, currentSeq, userText });
    const promptTokens = estimateTokens(systemContent);
    const completionTokens = estimateTokens(reply);
    usage = { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
  } else {
    try {
      const messages = [
        { role: "system", content: systemContent },
        { role: "user", content: userText || `请就这句话「${quoteInRange || "（已读段落）"}」说说你的看法。` },
      ];
      const out = await llm.chatCompletion({ messages, temperature: 0.6, maxTokens: 320 });
      reply = out.content;
      const promptTokens = out.usage ? out.usage.promptTokens : estimateTokens(systemContent);
      const completionTokens = out.usage ? out.usage.completionTokens : estimateTokens(reply);
      usage = { promptTokens, completionTokens, totalTokens: out.usage ? out.usage.totalTokens : promptTokens + completionTokens };
    } catch (error) {
      llmError = String(error?.message || error);
      if (process.env.BOOKBUD_RELEASE) throw error;
      fallbackFromLive = true;
      reply = mockAnnotationReply({ bookId, anno: annotation, cursorSeq, currentSeq, userText });
      const promptTokens = estimateTokens(systemContent);
      const completionTokens = estimateTokens(reply);
      usage = { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
    }
  }

  // 未来实体黑名单哨兵（非流式整段校验）：命中即改写为安全的批注书友回复
  let intercepted = false;
  const firstHits = matchBlacklist(reply, blacklist);
  if (firstHits.length) {
    intercepted = true;
    let rewritten = process.env.BOOKBUD_RELEASE ? "这处线索还缺少已读原文佐证。" : mockAnnotationReply({ bookId, anno: annotation, cursorSeq, currentSeq, userText });
    if (matchBlacklist(rewritten, blacklist).length) rewritten = mockFallbackReply({ bookId, cursorSeq });
    reply = rewritten;
  }
  const finalHits = matchBlacklist(reply, blacklist);
  if (finalHits.length) {
    reply = sanitizeText(reply, blacklist);
  }

  if (!useMock) reply = restoreReferences(reply, view, cursorSeq);
  const comment = {
    cursorSeq,
    id: store.newId(),
    author: "ai",
    text: String(reply).trim(),
    createdAt: new Date().toISOString(),
  };
  annotation.comments = Array.isArray(annotation.comments) ? annotation.comments : [];
  annotation.comments.push(comment);
  store.writeAnnotations(bookId, annotations);

  const citations = parseCitations(reply, view, cursorSeq);
  const effectiveMode = useMock || fallbackFromLive ? "mock" : "live";
  try {
    metrics.recordTokenMetric({
      endpoint: "/api/annotations/ai-reply",
      bookId,
      cursorSeq,
      ablationMode: "full",
      mode: effectiveMode,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      totalTokens: usage.totalTokens,
      estimatedLegacyTokens: metrics.estimateLegacyTokens(bookId, cursorSeq),
      spoilerIntercepted: intercepted,
    });
  } catch { /* 指标失败不影响回复 */ }

  return {
    ok: true,
    comment,
    reply: comment.text,
    citations,
    anchorSeq: Number(annotation.seq),
    cursorSeq,
    mode: effectiveMode,
    usage,
    llmError: llmError || undefined,
    fallbackFromLive: fallbackFromLive || undefined,
    remainingMs: Date.now() - startedAt,
  };
}

module.exports = { restoreReferences, chatWithAblation, annotationAiReply, parseCitations, sanitizeText, REWRITE_PROTOCOL, ANNOTATION_PROTOCOL };
