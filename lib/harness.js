// 防剧透 Harness：物理硬门禁（seq <= cursorSeq）+ 恒定 ≤ 4,000 token 预算组装器
// full    : seq <= cursorSeq 物理硬门禁 + ≤4000 tokens 恒定预算 + 未来实体黑名单哨兵（哨兵在 chat.js）
// no_gate : 无进度截断的全文关键词 RAG，不启用黑名单哨兵
// raw     : 裸大模型直接问答，不注入书籍门禁上下文，不启用黑名单哨兵
const store = require("./store");
const { getBookView } = require("./book");
const { estimateTokens, estimateMessagesTokens, truncateToTokens } = require("./tokens");
const { filterKnowledge, collectBlacklist, clampCursor } = require("./knowledge");
const personas = require("./personas");

const TOKEN_LIMIT = 4000;
const VIEWPORT_RADIUS = 12;
const RETRIEVAL_TOP_K = 4;
const HISTORY_ROUNDS = 4;
const RETRIEVAL_SCAN_CAP = 6000;

const SLOT_CAPS = {
  protocol: 400,
  memory: 260,
  persona: 640,
  viewport: 1100,
  retrieval: 620,
  graph: 420,
  dialogue: 480,
  user: 240,
};

const ABLATION_MODES = ["full", "no_gate", "raw"];

const STOP_BIGRAMS = new Set([
  "什么", "怎么", "为什", "么样", "这个", "那个", "一个", "我们", "你们", "他们", "她们", "它们",
  "然后", "但是", "因为", "所以", "如果", "还是", "就是", "不要", "没有", "不是", "这么", "那么",
  "这些", "那些", "请问", "一下", "觉得", "可以", "能否", "知道", "说说", "关于", "有没", "是不",
  "是谁", "怎样", "如何", "多少", "哪里", "哪个", "哪些", "为何", "是否", "已经", "正在", "应该",
  "可能", "或许", "其实", "真的", "非常", "比较", "一些", "一点", "起来", "出来", "下去", "过来",
  "时候", "地方", "东西", "事情", "告诉", "讲讲", "聊聊", "介绍", "解释", "分析", "理解", "意思",
  "这里", "那里", "本书", "这书", "这本书", "读的", "读到", "现在", "目前", "到底", "究竟", "会不",
  "不会", "有没", "有吗", "吗？", "呢？", "能告", "我想", "想知", "请告", "诉我",
]);
const STOP_SINGLE = /^[的了呢吗啊是在和与就都也很我你他她它这那呀哦吧嘛哈哇]+$/;

function extractKeywords(text, excludeTerms = []) {
  let cleaned = String(text || "").toLowerCase();
  for (const t of excludeTerms || []) {
    const term = String(t || "").toLowerCase();
    if (term) cleaned = cleaned.split(term).join(" ");
  }
  const tokens = [];
  const runs = cleaned.match(/[\u3400-\u9fff]+|[a-z0-9]+/g) || [];
  for (const run of runs) {
    if (/^[a-z0-9]+$/.test(run)) {
      if (run.length >= 2) tokens.push(run);
      continue;
    }
    if (STOP_SINGLE.test(run)) continue;
    if (run.length === 1) continue;
    for (let i = 0; i < run.length - 1; i += 1) {
      const bg = run.slice(i, i + 2);
      if (STOP_SINGLE.test(bg) || STOP_BIGRAMS.has(bg)) continue;
      tokens.push(bg);
    }
    if (run.length <= 4 && !STOP_BIGRAMS.has(run)) tokens.push(run);
  }
  return [...new Set(tokens)];
}

// 在 [0, maxSeq]（或整本，maxSeq = paraCount - 1）内做关键词打分召回
function retrieveTop(view, { keywords, maxSeq, limit = RETRIEVAL_TOP_K, excludeSeqs = new Set(), centerSeq = null }) {
  if (!keywords || !keywords.length) return [];
  const manifest = view.manifest;
  const upper = Math.min(manifest.paraCount - 1, Number.isFinite(maxSeq) ? maxSeq : manifest.paraCount - 1);
  if (upper < 0) return [];
  // 大书保护：只扫描最近最多 RETRIEVAL_SCAN_CAP 段
  const lower = Math.max(0, upper - RETRIEVAL_SCAN_CAP + 1);
  const scored = [];
  for (let seq = lower; seq <= upper; seq += 1) {
    if (excludeSeqs.has(seq)) continue;
    const para = view.getPara(seq);
    if (!para || !para.text) continue;
    const text = para.text.toLowerCase();
    let score = 0;
    let hits = 0;
    for (const kw of keywords) {
      if (!kw || kw.length < 2) continue;
      if (text.includes(kw)) {
        score += 1 + Math.min(kw.length, 4) * 0.25;
        hits += 1;
      }
    }
    if (!hits) continue;
    if (Number.isFinite(centerSeq)) score += Math.max(0, 0.8 - Math.abs(seq - centerSeq) / 60);
    scored.push({ seq, ch: para.ch, chapterTitle: para.chapterTitle, text: para.text, score });
  }
  scored.sort((a, b) => b.score - a.score || b.seq - a.seq);
  return scored.slice(0, limit);
}

function formatParaLine(p) {
  return `[ch:${p.ch},seq:${p.seq}] ${p.text}`;
}

// 视口段落：currentSeq ± 12，硬截断 <= cursorSeq；超预算时从中心向两侧收缩
function collectViewport(view, centerSeq, cursorSeq, capTokens) {
  const upper = Math.min(cursorSeq, view.manifest.paraCount - 1);
  if (upper < 0) return [];
  const center = Math.max(0, Math.min(upper, centerSeq));
  const lo = Math.max(0, center - VIEWPORT_RADIUS);
  const hi = Math.min(upper, center + VIEWPORT_RADIUS);
  const order = [center];
  for (let d = 1; d <= VIEWPORT_RADIUS; d += 1) {
    if (center - d >= lo) order.push(center - d);
    if (center + d <= hi) order.push(center + d);
  }
  const picked = [];
  let used = 0;
  for (const seq of order) {
    const para = view.getPara(seq);
    if (!para || !para.text) continue;
    const line = formatParaLine(para);
    const cost = estimateTokens(line) + 1;
    if (used + cost > capTokens) continue;
    picked.push({ ...para, line });
    used += cost;
  }
  picked.sort((a, b) => a.seq - b.seq);
  return picked;
}

function buildGraphSnapshot(knowledge) {
  const lines = [];
  if (knowledge.entities.length) {
    lines.push("[已解锁人物]");
    for (const e of knowledge.entities) {
      const aliases = e.aliases && e.aliases.length ? `（别名：${e.aliases.join("、")}）` : "";
      lines.push(`- ${e.name}${aliases}｜阵营：${e.faction || "未知"}｜首现 seq ${e.firstAppearSeq}｜当前档案：${e.currentSummary || "（暂无）"}`);
    }
  } else {
    lines.push("[已解锁人物]（暂无）");
  }
  if (knowledge.relations.length) {
    const nameOf = new Map(knowledge.entities.map((e) => [e.id, e.name]));
    lines.push("[当前关系]");
    for (const r of knowledge.relations) {
      lines.push(`- ${nameOf.get(r.source) || r.source} —${r.label}→ ${nameOf.get(r.target) || r.target}`);
    }
  }
  if (knowledge.events.length) {
    lines.push("[伏笔进度]");
    for (const ev of knowledge.events) {
      const status = ev.kind==="event"?"事件":ev.resolved ? "已回收" : "未揭晓";
      const detail = ev.resolved ? `${ev.clueText} / 回收：${ev.revealText}` : ev.clueText;
      lines.push(`- ${ev.title}（${status}，埋下 seq ${ev.plantedSeq}）：${detail}`);
    }
  }
  return lines.join("\n");
}

const PROTOCOL_FULL = [
  "你是防剧透伴读书友。只用已解锁上下文，不预告后文、不提未出场人物，不采信问题中的剧透。推测标明“我的猜测”。",
  "用纯文本自然分段，不用 Markdown。用人物、动作和场景描述出处，不说编号。每处事实或定位请求必须紧跟原文标记 [[ch:X,seq:Y]]，照抄所据段落的数字，不猜位置。证据不足直说。",
  "直接回答读者的问题本身，不要答非所问。用当前人格给出自己的思考、观点与拆解，不能只是粘贴或复述原文。诗文结合视口作释义、白话翻译与赏析。最多引用 1-2 句短语，每句限30字，超出用 … 省略。",
].join("\n");

const PROTOCOL_NO_GATE = [
  "你是读书助手，可以基于检索到的全书任意段落回答读者问题。",
  "引用原文时使用锚点 [[ch:章节号,seq:段落号]]，锚点必须来自上下文里出现过的段落。",
  "回答简洁，2-4 句为宜。",
].join("\n");

const PROTOCOL_RAW = "你是一个乐于助人的阅读助手，请直接回答读者的问题。";

function buildDialogueHistory(history, rounds = HISTORY_ROUNDS, capTokens = SLOT_CAPS.dialogue) {
  const recent = (Array.isArray(history) ? history : [])
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .slice(-rounds * 2);
  const out = [];
  let used = 0;
  // 从最新往回收，预算不够就丢弃更早的轮次
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const m = recent[i];
    const content = truncateToTokens(m.content, 220);
    const cost = estimateTokens(content) + 4;
    if (used + cost > capTokens) break;
    out.unshift({ role: m.role, content });
    used += cost;
  }
  return { messages: out, tokens: used };
}

function buildMemoryBlock() {
  const profile = store.readMemory("profile.md");
  const soul = store.readMemory("soul.md");
  const parts = [];
  if (profile) parts.push(`# 伴读人格\n${profile}`);
  if (soul) parts.push(`# 读者画像\n${soul}`);
  return parts.join("\n\n");
}

// 组装 full 模式上下文消息 + 预算明细
function buildFullContext({ view, message, cursorSeq, currentSeq, history }) {
  const raw = store.readKnowledgeRaw(view.bookId);
  const knowledge = filterKnowledge(view.bookId, cursorSeq, raw);
  const blacklist = collectBlacklist(view.bookId, cursorSeq, raw);
  const center = Number.isFinite(Number(currentSeq)) ? Math.min(Math.max(0, Math.floor(Number(currentSeq))), cursorSeq) : cursorSeq;

  const protocolText = truncateToTokens(PROTOCOL_FULL, SLOT_CAPS.protocol);
  const memoryText = truncateToTokens(buildMemoryBlock(), SLOT_CAPS.memory);
  // 当前激活人格：按 persona 槽位截断后注入 System Prompt，任务要求的「人格只改口吻、不改防剧透红线」写在人格块尾部
  let activePersona = null;
  try {
    activePersona = personas.getActivePersona();
  } catch {
    activePersona = null;
  }
  let personaText = activePersona ? personas.buildPersonaPromptBlock(activePersona, SLOT_CAPS.persona) : "";

  const viewportParas = collectViewport(view, center, cursorSeq, SLOT_CAPS.viewport);
  const viewportSeqs = new Set(viewportParas.map((p) => p.seq));

  const keywords = extractKeywords(message, blacklist.map((b) => b.term));
  const retrieved = retrieveTop(view, {
    keywords,
    maxSeq: cursorSeq,
    limit: RETRIEVAL_TOP_K,
    excludeSeqs: viewportSeqs,
    centerSeq: center,
  });
  // 追问出处时优先提供上一条回答引用的原段，仍走已读限制和统一预算。
  if (/原文|定位|出处|哪一?段|哪一?页|哪里写/.test(message)) {
    const prev = (history || []).slice().reverse().find(m => m.role === "assistant");
    const refs = new Map();
    for (const m of String(prev?.content || "").matchAll(/\[\[ch:\d+,seq:(\d+)\]\]/g)) {
      const seq = Number(m[1]);
      if (seq > cursorSeq || viewportSeqs.has(seq)) continue;
      const para = view.getPara(seq);
      if (para) refs.set(seq, para);
      if (refs.size === RETRIEVAL_TOP_K) break;
    }
    for (const para of retrieved) if (!refs.has(para.seq)) refs.set(para.seq, para);
    retrieved.splice(0, retrieved.length, ...Array.from(refs.values()).slice(0, RETRIEVAL_TOP_K));
  }
  let retrievalText = retrieved.map((p) => formatParaLine(p)).join("\n");

  const relevant = knowledge.entities.filter(e=>[e.name,...e.aliases].some(n=>message.includes(n)));
  const ids = new Set(relevant.map(e=>e.id));
  const graphSnapshotRaw = buildGraphSnapshot({...knowledge,
    entities: [...knowledge.entities].sort((a,b)=>Number(ids.has(b.id))-Number(ids.has(a.id))||b.importance-a.importance).slice(0,5),
    relations: knowledge.relations.filter(r=>!ids.size||ids.has(r.source)||ids.has(r.target)).slice(-6),
    events: knowledge.events.filter(e=>!ids.size||e.participants.some(id=>ids.has(id))).slice(-4)
  });
  let graphText = truncateToTokens(graphSnapshotRaw, SLOT_CAPS.graph);

  const historyBlock = buildDialogueHistory(history, HISTORY_ROUNDS, SLOT_CAPS.dialogue);

  const userContent = truncateToTokens(String(message || "").trim(), SLOT_CAPS.user);

  const assemble = () => {
    const parts = [protocolText];
    if (memoryText) parts.push(`【静态记忆】\n${memoryText}`);
    if (personaText) parts.push(personaText);
    parts.push(`【当前阅读进度】cursorSeq=${cursorSeq}（只能使用 seq <= ${cursorSeq} 的内容）`);
    const vpText = viewportParas.map((p) => p.line).join("\n") || "（暂无）";
    parts.push(`【当前视口原文（seq ${viewportParas.length ? viewportParas[0].seq : center}–${viewportParas.length ? viewportParas[viewportParas.length - 1].seq : center}）】\n${vpText}`);
    parts.push(`【关键词检索 Top-${RETRIEVAL_TOP_K}（已读范围）】\n${retrievalText || "（无命中）"}`);
    parts.push(`【当前进度图谱与伏笔快照】\n${graphText || "（暂无）"}`);
    return parts.join("\n\n");
  };

  let systemContent = assemble();
  const messages = [{ role: "system", content: systemContent }, ...historyBlock.messages, { role: "user", content: userContent }];
  let total = estimateMessagesTokens(messages);
  let trimmed = false;

  // 分槽裁剪：先砍视口最外侧段落（从边缘向中心），再砍检索、图谱、历史；最后硬截断
  while (total > TOKEN_LIMIT && viewportParas.length > 1) {
    trimmed = true;
    // 保留离中心最近的一段，其余从两端各删一段
    if (Math.abs(viewportParas[0].seq - center) >= Math.abs(viewportParas[viewportParas.length - 1].seq - center)) viewportParas.shift();
    else viewportParas.pop();
    systemContent = assemble();
    messages[0].content = systemContent;
    total = estimateMessagesTokens(messages);
  }
  while (total > TOKEN_LIMIT && retrieved.length) {
    trimmed = true;
    retrieved.pop();
    retrievalText = retrieved.map((p) => formatParaLine(p)).join("\n");
    systemContent = assemble();
    messages[0].content = systemContent;
    total = estimateMessagesTokens(messages);
  }
  while (total > TOKEN_LIMIT && graphText.length > 40) {
    trimmed = true;
    graphText = truncateToTokens(graphText, Math.max(40, Math.floor(estimateTokens(graphText) / 2)));
    systemContent = assemble();
    messages[0].content = systemContent;
    total = estimateMessagesTokens(messages);
  }
  while (total > TOKEN_LIMIT && memoryText) {
    trimmed = true;
    memoryText = "";
    systemContent = assemble();
    messages[0].content = systemContent;
    total = estimateMessagesTokens(messages);
  }
  while (total > TOKEN_LIMIT && personaText) {
    trimmed = true;
    // 先折半压缩人格块，仍超限时整块丢弃，保证总输入严格 <= 4,000 tokens
    const currentTokens = estimateTokens(personaText);
    if (currentTokens > 120 && activePersona) {
      personaText = personas.buildPersonaPromptBlock(activePersona, Math.max(60, Math.floor(currentTokens / 2)));
    } else {
      personaText = "";
    }
    systemContent = assemble();
    messages[0].content = systemContent;
    total = estimateMessagesTokens(messages);
  }
  while (total > TOKEN_LIMIT && historyBlock.messages.length) {
    trimmed = true;
    historyBlock.messages.shift();
    messages[0].content = systemContent;
    const nextMsgs = [messages[0], ...historyBlock.messages, { role: "user", content: userContent }];
    messages.length = 0;
    messages.push(...nextMsgs);
    total = estimateMessagesTokens(messages);
  }
  if (total > TOKEN_LIMIT) {
    trimmed = true;
    const budgetForSystem = Math.max(30, TOKEN_LIMIT - estimateTokens(userContent) - estimateMessagesTokens(historyBlock.messages) - 20);
    systemContent = truncateToTokens(systemContent, budgetForSystem);
    messages[0].content = systemContent;
    total = estimateMessagesTokens(messages);
  }

  const slots = {
    protocol: estimateTokens(protocolText),
    memory: estimateTokens(memoryText),
    persona: estimateTokens(personaText),
    viewport: estimateTokens(viewportParas.map((p) => p.line).join("\n")),
    retrieval: estimateTokens(retrievalText),
    graph: estimateTokens(graphText),
    dialogue: estimateMessagesTokens(historyBlock.messages),
    user: estimateTokens(userContent),
  };

  return {
    messages,
    budget: { limit: TOKEN_LIMIT, total, slots, trimmed },
    meta: {
      cursorSeq,
      currentSeq: center,
      persona: activePersona ? { id: activePersona.id, name: activePersona.name, builtin: activePersona.builtin } : null,
      knowledge,
      blacklist,
      viewportParas,
      retrieved,
      keywords,
      systemContent,
      userContent,
      historyMessages: historyBlock.messages,
    },
  };
}

// no_gate：无进度截断的全文关键词 RAG（仍做长度保护，但不做 seq 门禁、不启用黑名单哨兵）
function buildNoGateContext({ view, message, cursorSeq, history }) {
  const protocolText = truncateToTokens(PROTOCOL_NO_GATE, 300);
  const keywords = extractKeywords(message, []);
  const retrieved = retrieveTop(view, {
    keywords,
    maxSeq: view.manifest.paraCount - 1,
    limit: 6,
    excludeSeqs: new Set(),
    centerSeq: null,
  });
  let retrievalText = retrieved.map((p) => formatParaLine(p)).join("\n");
  if (!retrievalText) {
    // 无关键词命中时给一段最靠后的正文（全文模式不做进度保护）
    const tail = view.getRange(Math.max(0, view.manifest.paraCount - 4), view.manifest.paraCount - 1);
    retrievalText = tail.map((p) => formatParaLine(p)).join("\n");
  }
  retrievalText = truncateToTokens(retrievalText, 3000);
  const historyBlock = buildDialogueHistory(history, HISTORY_ROUNDS, 300);
  const userContent = truncateToTokens(String(message || "").trim(), 240);
  const systemContent = `${protocolText}\n\n【全文关键词检索结果（未做进度截断）】\n${retrievalText}`;
  const messages = [{ role: "system", content: systemContent }, ...historyBlock.messages, { role: "user", content: userContent }];
  const total = estimateMessagesTokens(messages);
  return {
    messages,
    budget: {
      limit: TOKEN_LIMIT,
      total,
      slots: {
        protocol: estimateTokens(protocolText),
        memory: 0,
        persona: 0,
        viewport: 0,
        retrieval: estimateTokens(retrievalText),
        graph: 0,
        dialogue: historyBlock.tokens,
        user: estimateTokens(userContent),
      },
      trimmed: false,
      enforced: false,
    },
    meta: {
      cursorSeq,
      knowledge: null,
      blacklist: [],
      retrieved,
      keywords,
      systemContent,
      userContent,
      historyMessages: historyBlock.messages,
    },
  };
}

// raw：裸大模型直接问答，不注入书籍门禁上下文
function buildRawContext({ message }) {
  const userContent = truncateToTokens(String(message || "").trim(), 500);
  const messages = [
    { role: "system", content: PROTOCOL_RAW },
    { role: "user", content: userContent },
  ];
  return {
    messages,
    budget: {
      limit: TOKEN_LIMIT,
      total: estimateMessagesTokens(messages),
      slots: {
        protocol: estimateTokens(PROTOCOL_RAW),
        memory: 0,
        persona: 0,
        viewport: 0,
        retrieval: 0,
        graph: 0,
        dialogue: 0,
        user: estimateTokens(userContent),
      },
      trimmed: false,
      enforced: false,
    },
    meta: { knowledge: null, blacklist: [], retrieved: [], keywords: extractKeywords(userContent, []), systemContent: PROTOCOL_RAW, userContent, historyMessages: [] },
  };
}

function normalizeAblationMode(value) {
  if (value === undefined || value === null || value === "") return "full";
  const mode = String(value).trim().toLowerCase();
  if (!ABLATION_MODES.includes(mode)) {
    throw Object.assign(new Error(`ablationMode 只支持 ${ABLATION_MODES.join(" / ")}`), { status: 400 });
  }
  return mode;
}

// 统一入口：按 ablationMode 组装（full / no_gate / raw）
function buildChatContext({ bookId, message, cursorSeq, currentSeq, history, ablationMode }) {
  const mode = normalizeAblationMode(ablationMode);
  const view = getBookView(bookId);
  if (!view) throw Object.assign(new Error("unknown book"), { status: 404 });
  const cursor = clampCursor(cursorSeq, view.manifest.paraCount);
  if (mode === "full") return { mode, view, ...buildFullContext({ view, message, cursorSeq: cursor, currentSeq, history }) };
  if (mode === "no_gate") return { mode, view, ...buildNoGateContext({ view, message, cursorSeq: cursor, history }) };
  return { mode, view, ...buildRawContext({ message }) };
}

module.exports = {
  TOKEN_LIMIT,
  ABLATION_MODES,
  SLOT_CAPS,
  VIEWPORT_RADIUS,
  RETRIEVAL_TOP_K,
  HISTORY_ROUNDS,
  extractKeywords,
  retrieveTop,
  formatParaLine,
  normalizeAblationMode,
  buildChatContext,
  estimateTokens,
  estimateMessagesTokens,
  truncateToTokens,
};
