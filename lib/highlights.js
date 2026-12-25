// 单章高能段评（自动触发 + 本地磁盘缓存）：按约 3,500 字切片扫描当前章，返回 0–3 个高能段落
const path = require("path");
const fs = require("node:fs");
const store = require("./store");
const llm = require("./llm");
const { getBookView } = require("./book");
const { estimateTokens } = require("./tokens");
const metrics = require("./metrics");
const { resolveCursor } = require("./knowledge");
const personas = require("./personas");

const SLICE_CHARS = 3500;
const MAX_HIGHLIGHTS_PER_CHAPTER = 3;
const CACHE_VERSION = 3;

const TITLE_RE = /^\s*第\s*[0-9零〇一二三四五六七八九十百千万两]+\s*[章回节卷集部]/;
const NON_STORY_TITLE_RE = /^\s*(catalog|catalogue|contents?|table\s+of\s+contents|toc|cover|front\s*cover|back\s*cover|title\s*page|copyright|colophon|index|目录|目\s*录|总目|封面|封底|书名页|扉页|版权|版权页|版权信息|出版说明|前折页|后折页|插图目录|图书在版编目)\s*$/i;
const LIST_ITEM_RE = /^\s*(?:[\*\-•·▪▫◦●○◆◇■□►▸]|\d+[.、\)]\s|[（(]?\d+[）)]\s)\s*/;
const SENTENCE_PUNCT_RE = /[。！？!?；;…—「“”"：:]/;

// 跳过目录、封面、版权页、折页及纯列表页（宁缺毋滥，不对非正文内容生造段评）
function isNonStoryChapter(chapter) {
  if (!chapter || !Array.isArray(chapter.paragraphs)) return true;
  const title = String(chapter.title || "").trim();
  if (NON_STORY_TITLE_RE.test(title)) return true;

  const body = chapter.paragraphs
    .map((t, i) => ({ text: String(t || "").trim(), idx: i }))
    .filter((p) => p.text.length > 0)
    .filter((p) => !(p.idx === 0 && (p.text === title || TITLE_RE.test(p.text))));

  if (!body.length) return true;
  if (body.length >= 3) {
    const listCount = body.filter((p) => LIST_ITEM_RE.test(p.text)).length;
    if (listCount / body.length >= 0.5) return true;
    const avgLen = body.reduce((s, p) => s + p.text.length, 0) / body.length;
    const noPunctCount = body.filter((p) => !SENTENCE_PUNCT_RE.test(p.text)).length;
    if (avgLen <= 16 && noPunctCount / body.length >= 0.75) return true;
  }
  return false;
}

function isHighlightableParagraph(text, idx, chapter) {
  const s = String(text || "").trim();
  if (s.length < 6) return false;
  const title = String((chapter && chapter.title) || "").trim();
  if (idx === 0 && (s === title || TITLE_RE.test(s))) return false;
  if (LIST_ITEM_RE.test(s)) return false;
  if (s.length < 18 && !SENTENCE_PUNCT_RE.test(s)) return false;
  return true;
}

// 高能片段线索词（Mock 打分用，也用于 live 模式兜底）
const HOT_WORDS = [
  "划线", "批注", "回音", "绿灯", "不会来的船", "别等了", "他来了", "铅笔", "画板",
  "很多年以后", "不灭", "最后一页", "日记", "秘密", "真相", "为什么", "钥匙", "名字",
  "不会来", "留下来", "消失", "约定", "再也", "第一次", "最后一次", "发现", "原来",
];
const STRONG_WORDS = ["别等了", "他来了", "不会来的船", "很多年以后", "最后一页", "真相", "秘密", "消失", "最后一次"];

function sliceChapter(chapter, sliceChars = SLICE_CHARS) {
  const slices = [];
  let current = [];
  let chars = 0;
  const push = () => {
    if (current.length) {
      slices.push({ paragraphs: current, chars });
      current = [];
      chars = 0;
    }
  };
  chapter.paragraphs.forEach((text, i) => {
    if (typeof text !== "string" || !text.trim()) return;
    const len = text.length;
    if (current.length && chars + len > sliceChars) push();
    current.push({ idx: i, seq: chapter.baseSeq + i, text });
    chars += len;
  });
  push();
  return slices;
}

// 统一随评防剧透过滤：按每条随评自身 seq 检查未来称呼黑名单；cursor 不为空时同时限制已读范围。
// 生成写缓存、接口返回、批注页 listCachedHighlights 都复用这一函数，避免绕过缓存看到已被正文拦下的评论。
function filterSafeHighlights(bookId, list, cursor) {
  const gate = require("./knowledge");
  const blockedBySeq = new Map();
  return (Array.isArray(list) ? list : []).filter((h) => {
    if (!h) return false;
    const seq = Number(h.seq);
    if (!Number.isFinite(seq)) return false;
    if (cursor != null && seq > cursor) return false;
    try {
      let blocked = blockedBySeq.get(seq);
      if (!blocked) { blocked = gate.collectBlacklist(bookId, seq); blockedBySeq.set(seq, blocked); }
      if (gate.matchBlacklist(String(h.comment || "") + " " + String(h.tag || ""), blocked).length) return false;
    } catch { /* 黑名单不可用时不阻断随评 */ }
    return true;
  });
}

function scoreParagraph(text, idx) {
  let score = 0;
  const s = String(text || "");
  // 长度适中（太短无力，太长信息密但需看关键词）
  score += Math.min(3, s.length / 14);
  // 引号对话 / 冒号停顿更有「高能感」
  if (/[「“”"]|：/.test(s)) score += 1.2;
  if (/[——…]/.test(s)) score += 0.8;
  if (/[！!]/.test(s)) score += 0.4;
  for (const w of HOT_WORDS) if (s.includes(w)) score += 1.4;
  for (const w of STRONG_WORDS) if (s.includes(w)) score += 2.2;
  // 章节靠后的句子更容易成为收束/悬念句
  score += Math.min(1.2, idx * 0.12);
  return score;
}

const TAG_BY_LEVEL = {
  3: ["一句点透", "读到拍案", "金句"],
  2: ["观点挺狠", "值得细品", "有意思"],
  1: ["随手一记", "细节动人", "读到共鸣"],
};

// 从整段文字里精准挑出「最值得荧光笔划出的那一句」（控制约 12–56 字，绝不整段大面积涂满）
function extractBestSentence(paragraphText) {
  const text = String(paragraphText || "");
  if (!text.trim()) return { quote: "", startOff: 0, endOff: 0 };

  // 先按句末标点切分，保留精确偏移量
  const sentences = [];
  const re = /[^。！？!?；;]+[。！？!?；;]*[”’"」』》）)]*/g;
  let m;
  while ((m = re.exec(text))) {
    const raw = m[0];
    const leadTrim = raw.length - raw.trimStart().length;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    sentences.push({
      text: trimmed,
      startOff: m.index + leadTrim,
      endOff: m.index + leadTrim + trimmed.length,
    });
  }
  if (!sentences.length) {
    const trimmed = text.trim();
    const startOff = text.indexOf(trimmed);
    return { quote: trimmed, startOff, endOff: startOff + trimmed.length };
  }

  // 如果单句太长（> 60 字），优先在句内找最凝练的观点分句（冒号后、转折词后、或含引号/书名的分句）
  function refineLongSentence(sent) {
    if (sent.text.length <= 60) return sent;
    // 尝试按冒号/破折号/转折词切取核心断言
    const pivot = sent.text.match(/(?:然而|但是|却|其实|在于|从根本上|说，|道，|认为，|总结道，|：|——)/);
    if (pivot && pivot.index != null) {
      const afterStart = pivot.index + (pivot[0] === "：" || pivot[0].endsWith("，") ? pivot[0].length : 0);
      const tail = sent.text.slice(afterStart).trim();
      if (tail.length >= 12 && tail.length <= 60) {
        const rel = sent.text.indexOf(tail, afterStart);
        return { text: tail, startOff: sent.startOff + rel, endOff: sent.startOff + rel + tail.length };
      }
    }
    // 否则按逗号切取 1–2 个连续分句，选得分最高且长度在 14–56 字之间的片段
    const clauses = [];
    const cre = /[^，,]+[，,]*/g;
    let cm;
    while ((cm = cre.exec(sent.text))) {
      const c = cm[0].trim();
      if (c) clauses.push({ text: c, off: cm.index + (cm[0].length - cm[0].trimStart().length) });
    }
    let best = null;
    for (let i = 0; i < clauses.length; i += 1) {
      let combined = clauses[i].text;
      let endOff = clauses[i].off + clauses[i].text.length;
      if (combined.length < 18 && i + 1 < clauses.length && combined.length + clauses[i + 1].text.length <= 58) {
        combined = sent.text.slice(clauses[i].off, clauses[i + 1].off + clauses[i + 1].text.length).trim();
        endOff = clauses[i].off + combined.length;
      }
      if (combined.length >= 10 && combined.length <= 62) {
        const sc = scoreSentenceForQuote(combined, i === clauses.length - 1);
        if (!best || sc > best.sc) {
          best = { sc, text: combined, startOff: sent.startOff + clauses[i].off, endOff: sent.startOff + endOff };
        }
      }
    }
    if (best) return { text: best.text, startOff: best.startOff, endOff: best.endOff };
    // 兜底：取末尾 45 字以内的一截
    const slice = sent.text.slice(-45).trim();
    const rel = sent.text.lastIndexOf(slice);
    return { text: slice, startOff: sent.startOff + rel, endOff: sent.startOff + rel + slice.length };
  }

  function scoreSentenceForQuote(s, isLast) {
    let sc = 0;
    const len = s.length;
    if (len >= 14 && len <= 48) sc += 3.2;
    else if (len >= 8 && len <= 62) sc += 2.0;
    else if (len > 62) sc -= 1.0;
    if (/[“”"「」『』《》]/.test(s)) sc += 1.6;
    if (/(从根本上|本质|在于|其实|然而|但是|不过|所谓|境界|冲突|命运|人心|自由|传统|价值|真相|秘密)/.test(s)) sc += 1.8;
    if (/[——…]/.test(s)) sc += 1.1;
    if (/[！？!?]/.test(s)) sc += 0.9;
    for (const w of HOT_WORDS) if (s.includes(w)) sc += 1.2;
    for (const w of STRONG_WORDS) if (s.includes(w)) sc += 1.8;
    if (isLast) sc += 1.0;
    return sc;
  }

  let picked = null;
  sentences.forEach((sent, idx) => {
    const refined = refineLongSentence(sent);
    const sc = scoreSentenceForQuote(refined.text, idx === sentences.length - 1);
    if (!picked || sc > picked.sc) picked = { sc, ...refined };
  });
  return { quote: picked.text, startOff: picked.startOff, endOff: picked.endOff };
}

function resolveQuoteSpan(paragraphText, modelQuote) {
  const text = String(paragraphText || "");
  const q = String(modelQuote || "").trim().replace(/^[“"「『]+|[”"」』]+$/g, "").trim();
  if (q && q.length >= 4 && q.length <= Math.min(80, text.length)) {
    const at = text.indexOf(q);
    if (at >= 0) return { quote: q, startOff: at, endOff: at + q.length };
  }
  return extractBestSentence(text);
}

// 从具体句子中提取关键词/引用短语，让无 Key 时的 Mock 点评也紧扣内容、有真人看法（杜绝“埋伏笔/留个心”AI味套话）
function extractTopicPhrase(quote) {
  const s = String(quote || "").trim();
  const book = s.match(/《([^》]{2,16})》/);
  if (book) return { kind: "book", phrase: `《${book[1]}》` };
  const quoted = s.match(/[“「『"]([^”」』"]{2,12})[”」』"]/);
  if (quoted) return { kind: "quoted", phrase: quoted[1] };
  const isLike = s.match(/(?:是|在于|称为|所谓)([^，。！？；：]{3,12})/);
  if (isLike) return { kind: "thesis", phrase: isLike[1].trim() };
  // 退回取最紧凑的核心词组
  const clean = s.replace(/[，。！？；：、“”"「」『』《》—…（）()\s]/g, "");
  return { kind: "plain", phrase: clean.slice(0, Math.min(10, clean.length)) };
}

function buildHumanMockComment(quote, level, seq) {
  const s = String(quote || "").trim();
  const topic = extractTopicPhrase(s);
  const idx = Math.abs(Number(seq) || 0);

  // 1) 议论/文化/学术/思辨句（如《人间词话》序言与正文）
  if (/(冲突|文明|传统|文化|制度|礼教|价值|现代|历史|科学|学者|思想|境界|意境|词|诗|审美|自然|人生|世事)/.test(s)) {
    const essayPool = topic.kind === "book"
      ? [
          `借${topic.phrase}这一句收束前面的脉络，比自己硬下结论有分量多了。`,
          `用${topic.phrase}里的判断来定调，一下子把整段的讨论拔高了一层。`,
        ]
      : topic.kind === "quoted"
      ? [
          `作者拿「${topic.phrase}」概括这层矛盾挺准的，读着虽然直白，细想还真反驳不了。`,
          `把问题归到「${topic.phrase}」上，视角很犀利，但换个立场看其实挺有讨论空间的。`,
        ]
      : [
          `这一句下判断下得很干脆，尤其是点出「${topic.phrase}」这层意思，放到今天看照样扎心。`,
          `前面铺垫那么多，其实核心全压在这句上了——不绕弯子，直接戳中要害。`,
          `挺喜欢这种把大问题讲透的写法，读到「${topic.phrase}」这儿忍不住停下来想了一会儿。`,
        ];
    return {
      comment: essayPool[idx % essayPool.length],
      tag: level === 3 ? "一句点透" : level === 2 ? "观点挺狠" : "值得细品",
    };
  }

  // 2) 转折/反思句
  if (/(然而|但是|却|其实|不过|从根本上|本质|反而|宁可|未尝)/.test(s)) {
    const turnPool = [
      `这个转折一下把语气拉回现实了，前面还顺着说，到这儿突然亮出真正态度。`,
      `我就喜欢这种反手一刀的表达，看似轻描淡写，其实立场非常鲜明。`,
    ];
    return {
      comment: turnPool[idx % turnPool.length],
      tag: level === 3 ? "反手一刀" : "角度犀利",
    };
  }

  // 3) 文学/叙事/对话/意象句（如《潮汐图书馆》等小说）
  if (/[「“”"]|——|：/.test(s) || s.length <= 24) {
    const fictionPool = [
      `最戳我的反而是这种短短的句子，情绪没喊出来，后劲倒全在里头。`,
      `这句写得克制又狠，多一个字都嫌啰嗦，刚好把人物那点没说出口的心思托住了。`,
      `读到这里莫名心头一动——这种留白比直接抒情杀伤力大得多。`,
    ];
    return {
      comment: fictionPool[idx % fictionPool.length],
      tag: level === 3 ? "后劲很大" : level === 2 ? "写得真好" : "细节动人",
    };
  }

  // 4) 通用内容点评（紧扣本句内容发表看法，绝不使用“埋伏笔/留个心”模板）
  const generalPool = [
    `这句把「${topic.phrase}」写得挺有画面感，不刻意煽情，反而让人想多看两遍。`,
    `读到这一句突然慢了下来，作者这里藏着自己的真实态度，挺耐咂摸的。`,
    `讲得挺实在的，围绕「${topic.phrase}」展开的这层意思，感觉后面还会反复回味。`,
  ];
  return {
    comment: generalPool[idx % generalPool.length],
    tag: pickBySeq(TAG_BY_LEVEL[level], idx),
  };
}

function pickBySeq(pool, seq) {
  const list = Array.isArray(pool) ? pool : [pool];
  return list[Math.abs(Number(seq) || 0) % list.length];
}

function mockScanChapter(bookId, chapter) {
  if (isNonStoryChapter(chapter)) return [];
  const candidates = chapter.paragraphs
    .map((text, i) => ({ text, idx: i, seq: chapter.baseSeq + i }))
    .filter((p) => typeof p.text === "string" && isHighlightableParagraph(p.text, p.idx, chapter))
    .map((p) => ({ ...p, score: scoreParagraph(p.text, p.idx) }))
    .sort((a, b) => b.score - a.score || a.seq - b.seq);

  if (!candidates.length) return [];

  // 控制密度，防止连续相邻段落全被涂满：
  // 极短微章（正文 <= 4 段，如示例短篇）保留最多 3 处；中长章节强制段落间距 >= 2 且按字数限 1–3 处
  const totalChars = candidates.reduce((s, p) => s + p.text.length, 0);
  const maxAllowed = candidates.length <= 4
    ? Math.min(MAX_HIGHLIGHTS_PER_CHAPTER, candidates.length)
    : totalChars < 900
    ? 1
    : totalChars < 2400
    ? 2
    : MAX_HIGHLIGHTS_PER_CHAPTER;
  const minGap = candidates.length <= 4 ? 1 : candidates.length <= 7 ? 2 : 3;

  const picked = [];
  for (const cand of candidates) {
    if (picked.length >= maxAllowed) break;
    if (picked.some((p) => Math.abs(p.idx - cand.idx) < minGap)) continue;
    picked.push(cand);
  }
  if (!picked.length && candidates.length) picked.push(candidates[0]);

  const out = [];
  picked.forEach((p, rank) => {
    const level = rank === 0 ? 3 : rank === 1 ? 2 : 1;
    const span = extractBestSentence(p.text);
    const note = buildHumanMockComment(span.quote, level, p.seq + rank);
    out.push({
      seq: p.seq,
      level,
      quote: span.quote,
      startOff: span.startOff,
      endOff: span.endOff,
      comment: note.comment,
      tag: note.tag,
    });
  });
  out.sort((a, b) => a.seq - b.seq);
  return out;
}

function parseModelJson(text, allowedSeqs, paraTextBySeq) {
  const s = String(text || "");
  const start = s.indexOf("[");
  const end = s.lastIndexOf("]");
  if (start < 0 || end <= start) return [];
  let parsed;
  try {
    parsed = JSON.parse(s.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const seq = Number(item.seq);
    if (!Number.isInteger(seq) || !allowedSeqs.has(seq)) continue;
    const level = [1, 2, 3].includes(Number(item.level)) ? Number(item.level) : 1;
    const comment = String(item.comment || "").trim().slice(0, 90);
    const tag = String(item.tag || "").trim().slice(0, 12) || TAG_BY_LEVEL[level][0];
    if (!comment) continue;
    const paraText = paraTextBySeq ? paraTextBySeq.get(seq) : "";
    const span = paraText ? resolveQuoteSpan(paraText, item.quote) : { quote: String(item.quote || "").trim(), startOff: 0, endOff: 0 };
    out.push({ seq, level, quote: span.quote, startOff: span.startOff, endOff: span.endOff, comment, tag });
  }
  // 同 seq 去重，按 seq 排序
  const seen = new Set();
  return out.filter((h) => (seen.has(h.seq) ? false : (seen.add(h.seq), true))).sort((a, b) => a.seq - b.seq);
}

const SCAN_PROTOCOL = [
  "你是 BookBud 的真实书友伴读员，负责在书页上用荧光笔挑出 0-2 句（长章最多 3 句）最值得停下来品味的单句原话，并随手写一句真人感批注。",
  "核心要求：",
  "1. 如果本章是目录、封面、版权页、折页、纯列表项或平淡过渡页，直接返回 []，宁缺毋滥，不要连续两段都划。",
  "2. quote 必须是该段里**逐字出自原文的一小句（12-55字）**，绝不要摘录整段话！",
  "3. comment 要像真人书友在书页空白处随手写的看法：紧扣这句话的具体观点、意象、人物心理或现实共鸣发表态度（赞同、质疑、共鸣、吐槽都行），不超过 45 字。",
  "4. 严禁出现 AI 套话：禁止写「这里埋下伏笔」「气氛铺垫」「值得放慢一点读」「读到这里觉得有什么要发生」「留个心」等空泛话术；严禁剧透该句所在 seq 及其后的内容（包括同章后文、人物真实身份、后续情节）；每条随评只能依据它对应的段落及此前已读信息。",
  "只输出一个 JSON 数组，不要任何解释文字。元素格式：{\"seq\": 段落seq, \"quote\": \"逐字摘录的单句\", \"level\": 1|2|3, \"comment\": \"真人感内容点评\", \"tag\": \"4-6字短标签\"}。",
].join("\n");

// Live 扫描提示词附加当前激活人格的一句风格提示（只影响口吻，不破坏单句摘录 / 去 AI 味 / 不剧透规则）
function buildScanProtocol() {
  let hint = "";
  try {
    const p = personas.getActivePersona();
    if (p) {
      const style = personas.styleHintFor(p);
      if (style && p.id !== "default") hint = `\n5. 当前随评书友人格「${p.name}」：${style} 但依然只写一句紧扣原文的真人短评，不改变上面的摘录与防剧透要求。`;
    }
  } catch { /* 人格读取失败不影响高能扫描 */ }
  return `${SCAN_PROTOCOL}${hint}`;
}

async function scanChapterWithLlm(bookId, chapter) {
  if (isNonStoryChapter(chapter)) {
    return { highlights: [], promptTokens: 0, completionTokens: 0, slices: 0, llmError: null, fallbackFromLive: false };
  }
  const slices = sliceChapter(chapter);
  const all = [];
  let promptTokens = 0;
  let completionTokens = 0;
  let llmError = null;
  let fallbackFromLive = false;
  for (const slice of slices) {
    const eligible = slice.paragraphs.filter((p) => isHighlightableParagraph(p.text, p.idx, chapter));
    if (!eligible.length) continue;
    const allowed = new Set(eligible.map((p) => p.seq));
    const paraTextBySeq = new Map(eligible.map((p) => [p.seq, p.text]));
    const body = eligible.map((p) => `[seq:${p.seq}] ${p.text}`).join("\n");
    const messages = [
      { role: "system", content: buildScanProtocol() },
      { role: "user", content: `章节：${chapter.title}\n\n${body}` },
    ];
    try {
      const out = await llm.chatCompletion({ messages, temperature: 0.7, maxTokens: 520 });
      promptTokens += out.usage ? out.usage.promptTokens : estimateTokens(messages.map((m) => m.content).join("\n"));
      completionTokens += out.usage ? out.usage.completionTokens : estimateTokens(out.content);
      all.push(...parseModelJson(out.content, allowed, paraTextBySeq));
    } catch (error) {
      // 切片请求失败：使用 Mock 对该切片打分兜底，同时把具体错误透传给前端（不静默吞错）

      if (!llmError) llmError = String(error?.message || error);
      fallbackFromLive = true;
      const sub = { ...chapter, paragraphs: chapter.paragraphs, baseSeq: chapter.baseSeq };
      const mockHits = mockScanChapter(bookId, sub).filter((h) => allowed.has(h.seq));
      all.push(...mockHits.slice(0, 1));
    }
  }
  const seen = new Set();
  const dedup = all.filter((h) => (seen.has(h.seq) ? false : (seen.add(h.seq), true))).sort((a, b) => b.level - a.level || a.seq - b.seq);
  // 控制间距：多段章节避免紧挨着的两段都划
  const bodyCount = chapter.paragraphs.filter((t, i) => isHighlightableParagraph(t, i, chapter)).length;
  const minGap = bodyCount <= 4 ? 1 : 2;
  const spaced = [];
  for (const h of dedup) {
    if (spaced.length >= MAX_HIGHLIGHTS_PER_CHAPTER) break;
    if (spaced.some((x) => Math.abs(x.seq - h.seq) < minGap)) continue;
    spaced.push(h);
  }
  return { highlights: spaced.sort((a, b) => a.seq - b.seq), promptTokens, completionTokens, slices: slices.length, llmError, fallbackFromLive };
}

// 主入口：返回 { highlights, cached, chapterIdx, cursorSeq, ... }
async function scanChapterHighlights({ bookId, chapterIdx, cursorSeq, force = false, allowCloud = true }) {
  const view = getBookView(bookId);
  if (!view) throw Object.assign(new Error("unknown book"), { status: 404 });
  const idx = Number(chapterIdx);
  if (!Number.isInteger(idx) || idx < 0 || idx >= view.manifest.chapterCount) {
    throw Object.assign(new Error("bad chapterIdx"), { status: 400 });
  }
  const chapter = view.loadChapter(idx);
  if (!chapter || !Array.isArray(chapter.paragraphs)) throw Object.assign(new Error("unknown chapter"), { status: 404 });

  const cursor = resolveCursor(bookId, cursorSeq, view.manifest);
  const cacheFile = store.highlightsFile(bookId, idx);
  const rawCached = force ? null : store.readHighlightsCache(bookId, idx);
  const chapterEnd = chapter.baseSeq + chapter.paragraphs.length - 1;
  const cfg = llm.resolveConfig();
  const live = allowCloud !== false && cfg.mode === "live" && require("./consent").allowed();
  // 合并前的整章缓存不带 until；合并期间产生的残缺进度缓存（until < 章末）一律重扫整章，
  // 避免旧版本只扫了开头几段却永久命中缓存，导致后面的页面没有任何书友随评。
  const completeCache = !rawCached || !Number.isInteger(rawCached.until) || rawCached.until >= chapterEnd;
  const cachedData = rawCached && rawCached.version === CACHE_VERSION && completeCache
    ? rawCached.preset === true ? rawCached : (live ? (rawCached.mode === "live" ? rawCached : null) : (rawCached.mode === "mock" ? rawCached : null))
    : null;

  let all;
  let cached = false;
  let mode = live ? "live" : "mock";
  let llmError = null;
  let fallbackFromLive = false;
  const skipped = isNonStoryChapter(chapter);

  if (cachedData) {
    cached = true;
    all = filterSafeHighlights(bookId, cachedData.highlights, chapterEnd);
    if (all.length !== cachedData.highlights.length) {
      store.writeHighlightsCache(bookId, idx, { ...cachedData, highlights: all });
    }
    mode = cachedData.mode || mode;
  } else if (skipped) {
    all = [];
    store.writeHighlightsCache(bookId, idx, {
      version: CACHE_VERSION,
      bookId,
      chapterIdx: idx,
      chapterTitle: chapter.title,
      generatedAt: new Date().toISOString(),
      mode,
      skipped: true,
      highlights: [],
    });
  } else {
    if (live) {
      const out = await scanChapterWithLlm(bookId, chapter);
      all = out.highlights;
      llmError = out.llmError || null;
      fallbackFromLive = Boolean(out.fallbackFromLive);
      if (fallbackFromLive) {
        // Live 请求失败时直接按整章做本地兜底，避免切片各自只留一条导致随评过稀。
        all = mockScanChapter(bookId, chapter);
        mode = "mock";
      }
      metrics.recordTokenMetric({
        endpoint: "/api/highlights",
        bookId,
        cursorSeq: cursor,
        ablationMode: "full",
        mode: fallbackFromLive ? "mock" : "live",
        promptTokens: out.promptTokens,
        completionTokens: out.completionTokens,
        totalTokens: out.promptTokens + out.completionTokens,
        estimatedLegacyTokens: 0,
        spoilerIntercepted: false,
      });
    } else {
      all = mockScanChapter(bookId, chapter);
      // 高能段评的输入只送当前章切片（mock 模式 0 外网请求），按实际切片正文估算 input tokens
      const sliceText = sliceChapter(chapter).map((s) => s.paragraphs.map((p) => p.text).join("\n")).join("\n");
      const promptTokens = estimateTokens(sliceText);
      const completionTokens = estimateTokens(JSON.stringify(all));
      metrics.recordTokenMetric({
        endpoint: "/api/highlights",
        bookId,
        cursorSeq: cursor,
        ablationMode: "full",
        mode: "mock",
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
        estimatedLegacyTokens: 0,
        spoilerIntercepted: false,
      });
    }
    all = filterSafeHighlights(bookId, all, chapterEnd);
    store.writeHighlightsCache(bookId, idx, {
      version: CACHE_VERSION,
      bookId,
      chapterIdx: idx,
      chapterTitle: chapter.title,
      generatedAt: new Date().toISOString(),
      mode,
      until: chapterEnd,
      highlights: all,
    });
  }

  // 严格防剧透：返回给前端的只保留 seq <= cursorSeq 且通过统一安全过滤的高能句子，
  // 并保证精确的 [startOff, endOff]。
  const highlights = filterSafeHighlights(bookId, all, cursor)
    .map((h) => {
      const para = view.getPara(Number(h.seq));
      const text = para ? String(para.text) : "";
      let startOff = Number(h.startOff);
      let endOff = Number(h.endOff);
      let quote = String(h.quote || "").trim();
      if (!Number.isInteger(startOff) || !Number.isInteger(endOff) || endOff <= startOff || endOff > text.length) {
        const span = resolveQuoteSpan(text, quote);
        quote = span.quote;
        startOff = span.startOff;
        endOff = span.endOff;
      }
      return {
        seq: Number(h.seq),
        level: [1, 2, 3].includes(Number(h.level)) ? Number(h.level) : 1,
        quote,
        startOff,
        endOff,
        comment: String(h.comment || ""),
        tag: String(h.tag || ""),
        ch: idx,
        preview: quote || text.slice(0, 30),
      };
    })
    .sort((a, b) => a.seq - b.seq);

  return {
    ok: true,
    bookId,
    chapterIdx: idx,
    chapterTitle: chapter.title,
    cursorSeq: cursor,
    cached,
    mode,
    llmError: llmError || undefined,
    fallbackFromLive: fallbackFromLive || undefined,
    cacheFile: path.relative(store.DATA_DIR, cacheFile).replace(/\\/g, "/"),
    totalInChapter: all.length,
    highlights,
  };
}

// 列出全部已缓存的「书友随评」，供批注页的「书友」筛选展示；只读磁盘缓存，不调用模型。
function listCachedHighlights(bookId) {
  const dir = path.dirname(store.highlightsFile(bookId, 0));
  let files = [];
  try { files = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  const seen = new Set();
  for (const name of files) {
    const match = /^ch_(\d+)\.json$/.exec(name);
    if (!match) continue;
    const chapterIdx = Number(match[1]);
    const cache = store.readHighlightsCache(bookId, chapterIdx);
    if (!cache || cache.version !== CACHE_VERSION || !Array.isArray(cache.highlights)) continue;
    for (const h of filterSafeHighlights(bookId, cache.highlights, null)) {
      if (!h || !h.quote || !h.comment) continue;
      const seq = Number(h.seq);
      if (!Number.isInteger(seq) || seq < 0) continue;
      const startOff = Number.isInteger(Number(h.startOff)) ? Number(h.startOff) : 0;
      const endOff = Number.isInteger(Number(h.endOff)) && Number(h.endOff) > startOff
        ? Number(h.endOff) : startOff + String(h.quote).length;
      const key = chapterIdx + ":" + seq + ":" + startOff + ":" + endOff;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        id: "hl_" + chapterIdx + "_" + seq + "_" + startOff + "_" + endOff,
        chapterIdx,
        seq,
        level: [1, 2, 3].includes(Number(h.level)) ? Number(h.level) : 1,
        quote: String(h.quote).trim(),
        startOff,
        endOff,
        comment: String(h.comment).trim(),
        tag: String(h.tag || "书友随评").trim() || "书友随评",
        unlockSeq: Number.isInteger(Number(h.unlockSeq)) ? Number(h.unlockSeq) : seq,
        mode: cache.mode || "",
        generatedAt: cache.generatedAt || "",
      });
    }
  }
  out.sort((a, b) => a.seq - b.seq || a.startOff - b.startOff);
  return out;
}

module.exports = {
  scanChapterHighlights,
  listCachedHighlights,
  sliceChapter,
  mockScanChapter,
  parseModelJson,
  isNonStoryChapter,
  isHighlightableParagraph,
  extractBestSentence,
  resolveQuoteSpan,
  buildScanProtocol,
  SLICE_CHARS,
};
