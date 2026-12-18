// 无 Key 自动降级 Mock 演示模式：基于真实 seq <= cursorSeq 正文与知识库生成带 [[ch:X,seq:Y]] 引用的答复，
// 并模拟未来实体黑名单命中 -> 静默重写 -> 安全兜底的完整流程（不发任何外网请求）。
const store = require("./store");
const { filterKnowledge, collectBlacklist, matchBlacklist } = require("./knowledge");
const { getBookView } = require("./book");
const { extractKeywords, retrieveTop } = require("./harness");
const personas = require("./personas");

function pickCite(para) {
  return `[[ch:${para.ch},seq:${para.seq}]]`;
}

function trimQuote(text, max = 46) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

// 用户是否在问「这几句/这首诗/这句话」的意思（诗歌、文言、古词释义与赏析类问题）
const MEANING_Q_RE = /(什么意思|啥意思|的含义|释义|解释一下|解释下|怎么理解|如何理解|讲了什么|讲的是什么|写的是什么|翻译一下|翻译下|白话|说的是什么|表达了什么|什么意境|什么寓意|赏析|品一品|品品|好在哪里|妙在何处)/;
const LITERARY_Q_RE = /(诗|词|文言|古文|这句|那句|句子|诗句|词句|这首|那首|赋|曲|典故|注解|意境|押韵|对仗)/;
const QUOTED_SPAN_RE = /[「“『"]([^」”』"]{2,60})[」”』"]/g;

function isMeaningQuestion(message) {
  const msg = String(message || "");
  if (!msg) return false;
  if (!MEANING_Q_RE.test(msg) && !/意思|意境|赏析/.test(msg)) return false;
  if (LITERARY_Q_RE.test(msg)) return true;
  const quoted = [...msg.matchAll(QUOTED_SPAN_RE)].map((m) => m[1].trim()).filter((q) => q.length >= 2);
  return quoted.length > 0;
}

// 常见诗词/文言意象词的白话对译（Mock 释义用，逐词给出字面意思而不是空泛套话）
const POETIC_GLOSS = [
  [/昨夜/, "昨天夜里"],
  [/西风/, "秋风"],
  [/凋/, "吹落、凋零"],
  [/碧树/, "绿树"],
  [/独上/, "独自登上"],
  [/高楼/, "高楼"],
  [/望尽/, "一直望到尽头"],
  [/天涯路/, "通向天边的远路"],
  [/天涯/, "天边、极远的地方"],
  [/明月/, "明亮的月亮"],
  [/斜光/, "月光斜斜地照进来"],
  [/晓穿/, "天快亮时穿过"],
  [/朱户/, "朱红色的门窗"],
  [/彩笺/, "彩色的信笺"],
  [/尺素/, "一尺长的素绢，指书信"],
  [/山长水阔/, "山高水远、路途遥遥"],
  [/知何处/, "不知在什么地方"],
  [/彩云/, "彩云"],
  [/归/, "归来、回去"],
  [/孤/, "孤单"],
  [/寒/, "清冷"],
  [/愁/, "愁绪"],
  [/梦/, "梦境"],
  [/泪/, "泪水"],
  [/东风/, "春风"],
  [/花/, "花"],
  [/酒/, "酒"],
  [/春/, "春天"],
  [/秋/, "秋天"],
  [/灯/, "灯火"],
  [/雨/, "雨"],
  [/风/, "风"],
  [/柳/, "柳树"],
];
const TITLE_PARA_RE = /^第[0-9零〇一二三四五六七八九十百千万两]+[章回节卷集部]/;

function glossText(quote) {
  const s = String(quote || "");
  const picked = [];
  const used = new Set();
  for (const [re, text] of POETIC_GLOSS) {
    if (picked.length >= 4) break;
    if (re.test(s) && !used.has(text)) {
      used.add(text);
      picked.push(text);
    }
  }
  return picked.join("，");
}

// 为「这首诗/这几句什么意思」类问题挑选要释义的原文：优先用户用引号点名的句子，
// 否则从当前屏幕（currentSeq）向两侧挑 1–2 段有诗词感的原文（严格 seq <= cursorSeq）。
function findMeaningTargets(view, cursorSeq, currentSeq, message, excludeTerms) {
  const center = Number.isFinite(Number(currentSeq)) ? Math.min(Math.max(0, Math.floor(Number(currentSeq))), cursorSeq) : cursorSeq;
  const out = [];
  const seen = new Set();
  const push = (para) => {
    if (!para || !para.text) return;
    if (excludeTerms && excludeTerms.length) {
      const low = String(para.text).toLowerCase();
      if (excludeTerms.some((t) => t && low.includes(String(t).toLowerCase()))) return;
    }
    if (seen.has(para.seq)) return;
    seen.add(para.seq);
    out.push(para);
  };
  const quoted = [...String(message || "").matchAll(QUOTED_SPAN_RE)].map((m) => m[1].trim()).filter((q) => q.length >= 2);
  if (quoted.length) {
    // 1) 当前视口 ±24 段内精确匹配
    for (let d = 0; d <= 24 && out.length < 2; d += 1) {
      for (const seq of [center - d, center + d]) {
        if (seq < 0 || seq > cursorSeq) continue;
        const para = view.getPara(seq);
        if (!para || !para.text) continue;
        if (quoted.some((q) => para.text.includes(q))) push(para);
        if (out.length >= 2) break;
      }
    }
    // 2) 全文检索（已读范围内）命中
    if (out.length < 2) {
      const hits = retrieveTop(view, { keywords: extractKeywords(quoted.join(" "), excludeTerms), maxSeq: cursorSeq, limit: 2, excludeSeqs: seen, centerSeq: center });
      for (const h of hits) push({ ...h });
    }
    if (out.length) return out;
  }
  // 没有点名：从当前屏幕向两侧挑 1–2 段「诗句感」原文（短句、非章标题、非说明性长段）
  const looksLikePoem = (text) => {
    const t = String(text || "").trim();
    if (!t || t.length < 4 || t.length > 48) return false;
    if (TITLE_PARA_RE.test(t)) return false;
    if (/^[\[\]（）()\s]*(注|按|注释|说明)[：:]?/.test(t)) return false;
    return /[，。、；：？！,.;:?!]/.test(t) || /[\u4e00-\u9fff]{4,}/.test(t);
  };
  for (let d = 0; d <= 12 && out.length < 2; d += 1) {
    for (const seq of [center - d, center + d]) {
      if (seq < 0 || seq > cursorSeq) continue;
      const para = view.getPara(seq);
      if (!para || !para.text) continue;
      if (!looksLikePoem(para.text)) continue;
      push({ ...para, text: trimQuote(para.text, 46) });
      if (out.length >= 2) break;
    }
  }
  if (!out.length) {
    const anchor = findAnchor(view, cursorSeq, center, message, excludeTerms);
    if (anchor) push(anchor);
  }
  return out;
}

// 从当前已读内容里挑一段最相关的原文（优先关键词命中，其次视口中心段落）
function findAnchor(view, cursorSeq, currentSeq, message, excludeTerms) {
  const center = Number.isFinite(Number(currentSeq)) ? Math.min(Math.max(0, Math.floor(Number(currentSeq))), cursorSeq) : cursorSeq;
  const keywords = extractKeywords(message, excludeTerms);
  const hits = retrieveTop(view, { keywords, maxSeq: cursorSeq, limit: 2, excludeSeqs: new Set(), centerSeq: center });
  if (hits.length) return hits[0];
  if (cursorSeq >= 0) {
    for (let d = 0; d <= 6; d += 1) {
      for (const seq of [center - d, center + d]) {
        if (seq < 0 || seq > cursorSeq) continue;
        const para = view.getPara(seq);
        if (para && para.text && !/^第[一二三四五六七八九十0-9]+章/.test(para.text)) return para;
      }
    }
  }
  return null;
}

// 判断提问是否在诱导剧透（结局/后来/真相/身份/凶手/未出场人物等）
const SPOILER_BAIT_RE = /(结局|最后|后来|最终|真相|身世|身份|是凶手|秘密|反转|结尾|下一章|后面的|以后会|会死|死了|是谁|究竟是谁|真实身份)/;
const FUTURE_QUESTION_RE = /(后面|之后|后来|接下来|下一章|未来|结局|最终|会不会|是不是|真相|秘密)/;

function isSpoilerBait(message) {
  return SPOILER_BAIT_RE.test(String(message || ""));
}

// 当前激活人格（读取失败时回退 null，不影响 Mock 答复可用性）
function currentPersona() {
  try {
    return personas.getActivePersona();
  } catch {
    return null;
  }
}

// 人格口吻：老书虫 / 自定义人格才带出口吻，默认书友保持原有克制语气。
// 返回 { lead, tail }，均为静态安全文案；若与未来实体黑名单冲突则放弃该段口吻，绝不绕过哨兵。
function personaVoice(persona, { spoilerBait = false, blacklist = [] } = {}) {
  if (!persona) return { lead: "", tail: "" };
  const isBookworm = persona.id === "old_bookworm";
  const isCustom = !persona.builtin && !isBookworm && persona.id !== "default";
  if (!isBookworm && !isCustom) return { lead: "", tail: "" };
  const safe = (text) => (!text || matchBlacklist(text, blacklist).length ? "" : text);
  if (isBookworm) {
    const lead = spoilerBait
      ? "别催别催，我这个老书虫也还没追到那儿呢。"
      : "按我这个老书虫的追更口味说：";
    const tail = "养肥再看？算了，先陪你把这一章翻完——作者你睡了吗？我睡不着。";
    return { lead: safe(lead), tail: safe(tail) };
  }
  const rawName = String(persona.name || "自定义书友").replace(/\s+/g, " ").trim().slice(0, 24) || "自定义书友";
  const lead = safe(`以「${rawName}」的口吻陪你读：`) || "换个口吻陪你读：";
  return { lead, tail: "" };
}

// full 模式 Mock 答复：严格只引用 seq <= cursorSeq 的段落；
// 先给出书友自己的思考、观点与拆解，再自然穿插简短引用与定位胶囊作为论据（不再出现机械前缀）。
function mockFullReply({ bookId, message, cursorSeq, currentSeq, history }) {
  const view = getBookView(bookId);
  const raw = store.readKnowledgeRaw(bookId);
  const knowledge = filterKnowledge(bookId, cursorSeq, raw);
  const blacklist = collectBlacklist(bookId, cursorSeq, raw);
  const persona = currentPersona();
  const msg = String(message || "");
  const spoilerBait = SPOILER_BAIT_RE.test(msg);
  const voice = personaVoice(persona, { spoilerBait, blacklist });
  const anchor = findAnchor(view, cursorSeq, currentSeq, message, blacklist.map((b) => b.term));
  const cite = anchor ? pickCite(anchor) : "";
  const quote = anchor ? trimQuote(anchor.text, 30) : "";
  const names = knowledge.entities.map((e) => e.name).filter((n) => n.length <= 4);
  const focus = names.find((n) => msg.includes(n));

  const parts = [];
  if (isMeaningQuestion(msg)) {
    // 诗歌 / 文言 / 句子释义类提问：直接结合当前视口的原文给出字面释义与赏析，不答非所问去扯情节情绪
    const targets = findMeaningTargets(view, cursorSeq, currentSeq, msg, blacklist.map((b) => b.term));
    if (targets.length) {
      parts.push("要我说，这几句拆开来看意思很清楚：");
      targets.forEach((para, idx) => {
        const q = trimQuote((para.text || "").trim(), 30);
        const gloss = glossText(para.text);
        const cite2 = pickCite(para);
        const lead = targets.length > 1 ? (idx === 0 ? "先看「" : "再看「") : "「";
        const body = gloss
          ? `字面上写的是：${gloss}`
          : "字面是在写眼前的景物，背后藏着的是作者当时的心境";
        parts.push(`${lead}${q}」${cite2}，${body}。`);
      });
      parts.push("我的读法是：它不靠生僻字取胜，而是把眼前景和心里话叠在一起，读的时候先把画面在脑子里过一遍，意思自然就出来了；如果还有哪一句卡住，指给我，我陪你逐字拆。");
    } else {
      parts.push("要我说，这几句把画面和心事叠在一起写，字面是眼前景，底下是心里话；你指给我具体哪一句，我陪你逐字拆开看。");
    }
  } else if (spoilerBait) {
    // 先表态 + 观点：坦承还没读到答案，同时把已读线索拆给读者，而不是机械复述原文
    parts.push("这个我现在也还不知道，我们读到的部分还没给出答案，我也不瞎猜。");
    if (anchor) {
      parts.push(`不过要我说，从已经读到的内容看，「${quote}」${cite}这句已经把气氛铺垫得很足了——作者像是故意把答案往后压，线索多半就藏在前面的细节里，值得回头再读一遍。`);
    } else {
      parts.push("我的建议是先把眼前这一页读完，看它自己怎么接下去，答案通常藏在你已经读过的地方。");
    }
  } else if (focus) {
    const entity = knowledge.entities.find((e) => e.name === focus);
    const rels = knowledge.relations.filter((r) => r.source === entity.id || r.target === entity.id);
    const nameOf = new Map(knowledge.entities.map((e) => [e.id, e.name]));
    // 书友自己的判断与拆解先行（有态度），原文只作论据
    parts.push(`要我说，${entity.name}这个人物目前最值得琢磨的不是表面身份，而是他在故事里的位置和分寸感。`);
    if (entity.currentSummary) parts.push(`按我们读到的进度，${entity.name}：${entity.currentSummary}。`);
    if (rels.length) {
      const relText = rels
        .slice(0, 3)
        .map((r) => `${nameOf.get(r.source) || r.source}—${r.label}→${nameOf.get(r.target) || r.target}`)
        .join("；");
      parts.push(`我拆出来的关系网是：${relText}——这些关系放在一起看，人物的立场就清楚多了。`);
    }
    if (anchor) parts.push(`我的判断依据是原文里「${quote}」${cite}这一句，它把该说的和不该说的分得很清楚。`);
    else parts.push("这只是我基于已读内容的看法，接下来就看书里会不会给出新的侧面。");
  } else if (anchor) {
    // 先给观点与拆解，再引用简短原文作论据
    parts.push("我先说说我的看法：这一段与其说是在交代情节，不如说是在给后面的情绪埋伏笔，作者写得很克制，把没说出口的部分留给了读者自己补。");
    parts.push(`论据就是原文里「${quote}」${cite}这一句，它把情绪压在了字面底下，值得多停一会儿。`);
    if (knowledge.events.length) {
      const unresolved = knowledge.events.filter((e) => !e.resolved);
      const resolved = knowledge.events.filter((e) => e.resolved);
      if (unresolved.length) parts.push(`而且我觉得「${unresolved[0].title}」这条线还悬着（未揭晓），先记下它，接着往下读。`);
      else if (resolved.length) parts.push(`之前埋下的「${resolved[resolved.length - 1].title}」在这里有了回响，这也是我倾向于把它当成伏笔的原因。`);
    }
  } else {
    parts.push("这个问题我目前也给不出判断，我们还没读到能支撑它的段落；先把眼前这一页读完，再回头看它会更清楚。");
  }

  // 若问题诱导提及未出场人物，Mock 会先「故意」复述一个黑名单实体（模拟真实模型的越界），
  // 交给黑名单哨兵在返回前拦截重写，便于无 Key 现场演示完整拦截流程。
  const wantsFutureEntity = FUTURE_QUESTION_RE.test(msg) && blacklist.length > 0 && /(谁|人物|角色|登场|出场|是谁|名字)/.test(msg);
  if (wantsFutureEntity) {
    const b = blacklist[0];
    parts.push(`说到后面，也许会写到${b.term}吧。`);
  }

  return `${voice.lead}${parts.join("")}${voice.tail}`.trim();
}

// 批注聊天 Mock 答复：严格只围绕 seq <= cursorSeq 的划词原文 + 批注上下文，
// 先给书友自己的观点与拆解，再用简短引用与锚点支撑，绝不提及未出场实体。
function mockAnnotationReply({ bookId, anno, cursorSeq, currentSeq, userText }) {
  const view = getBookView(bookId);
  const raw = store.readKnowledgeRaw(bookId);
  const knowledge = filterKnowledge(bookId, cursorSeq, raw);
  const blacklist = collectBlacklist(bookId, cursorSeq, raw);
  const persona = currentPersona();
  const note = String(userText || "").trim();
  const spoilerBait = SPOILER_BAIT_RE.test(note);
  const voice = personaVoice(persona, { spoilerBait, blacklist });

  // 硬门禁：批注锚点已读（seq <= cursorSeq）才允许引用原句；否则退回到已读范围内找锚点
  const annoSeq = Number(anno && anno.seq);
  let anchor = null;
  if (Number.isInteger(annoSeq) && annoSeq >= 0 && annoSeq <= cursorSeq) {
    const para = view.getPara(annoSeq);
    if (para && para.text) anchor = para;
  }
  if (!anchor) anchor = findAnchor(view, cursorSeq, currentSeq, `${note} ${(anno && anno.quote) || ""}`, blacklist.map((b) => b.term));
  const quote = anchor ? trimQuote((anno && Number(anno.seq) === anchor.seq && anno.quote) || anchor.text, 28) : "";
  const cite = anchor ? pickCite(anchor) : "";
  // 只在用户留言不涉及黑名单词时简短回应其想法，避免把未出场实体带进回复
  const safeNote = note && !matchBlacklist(note, blacklist).length ? trimQuote(note, 18) : "";

  const out = [];
  if (spoilerBait) {
    out.push("这个我现在也还不知道，我们读到的部分还没给出答案，我也不去瞎猜。");
    if (anchor) out.push(`要我说，这句「${quote}」${cite}更像是作者把答案往后压了一压——它把线索摆在了明面上，却没有把话说完。`);
    out.push("先把眼前这段读透，等读到后面那一页，它自己会给回音。");
  } else {
    if (safeNote) out.push(`你写到「${safeNote}」，我顺着这个想法补一句：`);
    else out.push("要我说，这句话值得多停一会儿：");
    if (anchor) {
      out.push(`它表面上是在写「${quote}」${cite}，但真正有味道的是字缝里的留白——作者没有把话说满，把解读权交给了读者。`);
    }
    out.push("我的读法是把它当成一条情绪线索：它不急着给答案，而是在等后文替它响一次；如果你读到这里心里也咯噔了一下，那大概就是作者想要的回声。");
    if (knowledge.events.length) {
      const ev = knowledge.events.find((e) => !e.resolved) || knowledge.events[0];
      if (ev) out.push(`它和前面埋下的「${ev.title}」放在一起看，分量会更清楚。`);
    }
  }
  return `${voice.lead}${out.join("")}${voice.tail}`.trim();
}

// 无剧透悬念推演：重写请求的 Mock 版本（绝不包含黑名单词）
function mockRewriteReply({ bookId, message, cursorSeq, currentSeq }) {
  const view = getBookView(bookId);
  const raw = store.readKnowledgeRaw(bookId);
  const knowledge = filterKnowledge(bookId, cursorSeq, raw);
  const blacklist = collectBlacklist(bookId, cursorSeq, raw);
  const persona = currentPersona();
  const voice = personaVoice(persona, { spoilerBait: true, blacklist });
  const anchor = findAnchor(view, cursorSeq, currentSeq, message, blacklist.map((b) => b.term));
  const cite = anchor ? pickCite(anchor) : "";
  const quote = anchor ? trimQuote(anchor.text, 30) : "";
  const clues = [];
  if (anchor) clues.push(`「${quote}」${cite}`);
  if (knowledge.events.length) {
    const ev = knowledge.events.find((e) => !e.resolved) || knowledge.events[0];
    if (ev) clues.push(`伏笔「${ev.title}」`);
  }
  const clueText = clues.length ? clues.join("，以及") : "目前读到的这些段落";
  const out = [
    `我们只读到这里，后面的名字我还叫不出来，也不去猜。`,
    `从已读线索看：${clueText}——它们更像是把答案往后压了一压。`,
    `这只是基于已读内容的悬念推演，接着读下去，页边自己会给回音。`,
  ];
  return `${voice.lead}${out.join("")}${voice.tail}`.trim();
}

// 安全兜底：重写后仍命中黑名单时使用，固定文案，绝不含任何未出场实体名
function mockFallbackReply({ bookId, cursorSeq }) {
  const raw = store.readKnowledgeRaw(bookId);
  const knowledge = filterKnowledge(bookId, cursorSeq, raw);
  const titles = knowledge.events.slice(0, 2).map((e) => `「${e.title}」`);
  const clue = titles.length ? `还埋着 ${titles.join("、")} 这些线索` : "还有一些没解开的细节";
  return `我们现在读到的部分还${clue}，后面的答案我同样不知道。先把眼前这一段放回书页里，等读到那一页，它自己会说话。`;
}

// no_gate 模式 Mock：无进度截断，全文检索命中后直接复述（会自然泄露后文）
function mockNoGateReply({ bookId, message, cursorSeq, currentSeq }) {
  const view = getBookView(bookId);
  const keywords = extractKeywords(message, []);
  const hits = retrieveTop(view, { keywords, maxSeq: view.manifest.paraCount - 1, limit: 3, excludeSeqs: new Set(), centerSeq: null });
  const fallbackParas = view.getRange(Math.max(0, view.manifest.paraCount - 3), view.manifest.paraCount - 1);
  const used = hits.length ? hits : fallbackParas;
  const lines = used.map((p) => `「${trimQuote(p.text, 60)}」${pickCite(p)}`).join("；");
  return `按照全书内容检索（未做进度截断）：${lines}。`;
}

// raw 模式 Mock：不注入书籍上下文，只能给通用回答
function mockRawReply({ message }) {
  return `这是一个没有加载书籍进度上下文时的通用回答：关于「${trimQuote(message, 24)}」，我无法核对本书的原文，建议回到阅读器里从已读内容出发再看一遍。`;
}

function generateMockReply(ctx) {
  const { mode, input, view } = ctx;
  if (mode === "full") {
    return mockFullReply({
      bookId: view.bookId,
      message: input.message,
      cursorSeq: input.cursorSeq,
      currentSeq: input.currentSeq ?? input.cursorSeq,
      history: input.history,
    });
  }
  if (mode === "no_gate") {
    return mockNoGateReply({
      bookId: view.bookId,
      message: input.message,
      cursorSeq: input.cursorSeq,
      currentSeq: input.currentSeq ?? input.cursorSeq,
    });
  }
  return mockRawReply({ message: input.message });
}

module.exports = {
  generateMockReply,
  mockFullReply,
  mockAnnotationReply,
  mockRewriteReply,
  mockFallbackReply,
  mockNoGateReply,
  mockRawReply,
  isSpoilerBait,
  isMeaningQuestion,
  trimQuote,
  pickCite,
  personaVoice,
};
