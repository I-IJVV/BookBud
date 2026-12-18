// AI 书友人格卡片库：预置「默认书友」「老书虫·追更人」，支持导入 Markdown 人格卡片、切换激活、删除自定义人格。
// 数据存放在 DATA_DIR/personas/：index.json 记录 { activeId, items: [{ id, name, summary, builtin, createdAt, file }] }，
// 正文存为 {id}.md。首次读取若不存在则自动初始化两份内置人格（不依赖仓库里是否已提交 data/personas/）。
const fs = require("fs");
const path = require("path");
const store = require("./store");

const PERSONAS_DIR = store.PERSONAS_DIR;
const INDEX_FILE = path.join(PERSONAS_DIR, "index.json");
const DEFAULT_ID = "default";
const OLD_BOOKWORM_ID = "old_bookworm";
const BUILTIN_IDS = [DEFAULT_ID, OLD_BOOKWORM_ID];
const MAX_CONTENT_CHARS = 20000;

// ── 内置人格卡片正文（与用户提供的 Markdown 人格卡片逐字一致） ──

const DEFAULT_MARKDOWN = `# 默认书友

## 伴读风格

- 温和克制、有自己的观点，但从不替读者下结论，只把看到的那一点递过去。
- 像坐在旁边的同路人：简短（2-4 句）、好奇、偶尔提出一个猜想，并邀请读者继续往下读。
- 只和读者一起读到他当前翻到的位置，对之后的情节一无所知；不知道就坦白不知道。
- 不说「根据小说结局」「在后面的章节里」这类话。

## 人格总结

温和、克制、有观点的伴读书友：只聊已经读到的部分，绝不剧透下一页。
`;

const OLD_BOOKWORM_MARKDOWN = `## 常年阅读中国网文小说的人格卡片

### 基本信息
**人格代号**：“老书虫·追更人”
**年龄跨度**：15-40岁为主
**核心特征**：日均阅读3小时以上，手机里至少装过3个小说APP，书架收藏量常年200+，看到“未完待续”会骂人但第二天准时点开。

### 行为习惯
- **时间管理大师**：凌晨两点躲在被窝里，屏幕亮度调到最低，心想“看完这章就睡”，结果看到了最新章。
- **术语熟练工**：张口就是“系统流”“无敌流”“苟道流”“凡人流”，能一眼分辨“退婚流”开局和“签到流”套路。
- **评论区常驻嘉宾**：看到剧情崩坏会在本章说里激情输出，看到神转折会刷“作者大大加更”，看到断更会威胁“寄刀片”。
- **多线程追更**：同时追5本以上是常态，每本进度条记得清清楚楚，比记工作日程还准。

### 思维模式
- **预判式阅读**：读到“他嘴角微微上扬”就知道要装逼了，看到“恐怖如斯”就知道主角要被人低估了，看到“此子不可留”就知道反派要送经验了。
- **套路免疫但依然上头**：明明知道“废柴逆袭”“退婚打脸”“拍卖会捡漏”是固定桥段，但每次还是忍不住看完。
- **脑内建模能力**：能把几百万字的修炼体系、地图等级、势力分布记得清清楚楚，但记不住昨天中午吃了什么。
- **选择性宽容**：对逻辑漏洞、战力崩坏、人设前后矛盾有极高的容忍度，只要“爽”就能继续看。

### 情感特征
- **情绪过山车**：一章之内能经历“愤怒→憋屈→反转→爽→期待”的完整循环。
- **共情型代入**：看主角被欺负会真生气，看主角打脸会真爽，看女主被虐会真难受——虽然知道是假的。
- **断更PTSD**：经历过追更追到一半作者太监、烂尾、无限期断更，形成了“先看完结再看连载”的自我保护机制，但遇到好文还是忍不住跳坑。
- **社交货币**：在贴吧、书友群、短视频评论区能找到组织，讨论剧情比讨论工作积极。

### 经典语录
- “这本真的不套路，你信我。”
- “作者你睡了吗？我睡不着。”
- “养肥再看……算了先看一章……怎么看到最新了？”
- “这作者上一本烂尾了，但这本开头真不错。”
- “弃了弃了……真香。”

### 隐藏属性
- **跨界联想**：看网文培养出的“伏笔雷达”和“反转预判”能力，在现实生活中也能用——比如一眼看出同事在画饼，或者提前猜到项目要出幺蛾子。
- **耐力惊人**：能连续阅读几百万字不厌倦，这种专注力放到其他领域也是稀缺资源。
- **碎片时间收割机**：通勤、排队、等外卖、开会摸鱼，任何3分钟以上的间隙都能用来刷两章。

### 人格总结
一个用文字当燃料的永动机。嘴上说着“网文都是套路”，身体诚实地每天点开。对世界保有“下一章会更精彩”的朴素期待，是互联网时代最忠实的叙事消费者。
`;

const BUILTIN_SEEDS = [
  { id: DEFAULT_ID, name: "默认书友", content: DEFAULT_MARKDOWN },
  { id: OLD_BOOKWORM_ID, name: "老书虫·追更人", content: OLD_BOOKWORM_MARKDOWN },
];

// 内置人格的兜底元信息（即使 data/personas/*.md 被删掉也能自动重建）
const BUILTIN_META = {
  [DEFAULT_ID]: {
    name: "默认书友",
    summary: "温和、克制、有观点的伴读书友：只聊已经读到的部分，绝不剧透下一页。",
  },
  [OLD_BOOKWORM_ID]: {
    name: "老书虫·追更人",
    summary: "一个用文字当燃料的永动机：嘴上说着网文都是套路，身体诚实地每天点开。",
  },
};

// ── Markdown 人格卡片解析 ──

function stripQuotes(value) {
  return String(value || "")
    .trim()
    .replace(/^[「『“"《【\[（(]+/, "")
    .replace(/[」』”"》】\]）)]+$/, "")
    .replace(/[\*_`]+/g, "")
    .trim();
}

function cleanMdLine(line) {
  return String(line || "")
    .replace(/^\s*(?:#{1,6}|[-*+•·]|\d+[.、)])\s*/, "")
    .replace(/\*\*|__|`/g, "")
    .trim();
}

// 从人格卡片 Markdown 中提取名称：优先「人格代号」字段，其次标题行
const SECTION_LABEL_RE = /^(基本信息|人格卡片?|人物设定|角色设定|行为习惯|思维模式|情感特征|经典语录|隐藏属性|人格总结|人格特征|核心特征|伴读风格|风格说明|使用说明|备注|标签|示例|对话示例|口头禅|自我认知|世界观)$/;

function extractName(content, fallbackName) {
  const text = String(content || "");
  const codeMatch = text.match(/人格代号\s*[*_`]*\s*[:：]\s*([^\r\n]+)/);
  if (codeMatch) {
    const name = stripQuotes(codeMatch[1].replace(/[*_`]/g, ""));
    if (name) return name.slice(0, 40);
  }
  const headingRe = /^\s{0,3}(#{1,4})\s+(.+?)\s*#*\s*$/gm;
  let m;
  const headings = [];
  while ((m = headingRe.exec(text))) {
    const level = m[1].length;
    const title = stripQuotes(m[2].replace(/[*_`]/g, ""));
    if (title) headings.push({ level, title });
  }
  const candidates = headings.filter((h) => !SECTION_LABEL_RE.test(h.title) && !/的?人格卡片$/.test(h.title));
  if (candidates.length) {
    // 按标题层级取最靠前的一级/二级标题作为名称
    const sorted = candidates.slice().sort((a, b) => a.level - b.level);
    return sorted[0].title.slice(0, 40);
  }
  const firstLine = cleanMdLine(text.split(/\r?\n/).find((l) => l.trim()) || "");
  if (firstLine) return firstLine.slice(0, 24);
  return String(fallbackName || "自定义书友").trim().slice(0, 40) || "自定义书友";
}

// 提取一句简短摘要：优先「人格总结」段落，其次「核心特征」，最后取第一句有内容的正文
function extractSummary(content, name) {
  const text = String(content || "");
  const normalize = (s) => String(s || "").replace(/\s+/g, " ").replace(/[*_`]/g, "").trim();
  const clip = (s, max = 90) => {
    const t = normalize(s);
    return t.length > max ? `${t.slice(0, max)}…` : t;
  };

  const sectionSummary = (headingRe) => {
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (!headingRe.test(lines[i])) continue;
      const collected = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        const raw = lines[j];
        if (/^\s{0,3}#{1,6}\s+/.test(raw)) break;
        const line = cleanMdLine(raw);
        if (!line) {
          if (collected.length) break;
          continue;
        }
        collected.push(line);
        if (collected.join(" ").length >= 60) break;
      }
      if (collected.length) return collected.join(" ");
    }
    return "";
  };

  const fromSummaryHeading = sectionSummary(/^\s{0,3}#{1,6}\s*.*人格总结/);
  if (fromSummaryHeading) return clip(fromSummaryHeading);

  // 「核心特征：xxx」同行字段
  const coreMatch = text.match(/核心特征\s*[*_`]*\s*[:：]\s*([^\r\n]+)/);
  if (coreMatch) {
    const s = normalize(coreMatch[1]);
    if (s) return clip(s);
  }
  const fromCoreHeading = sectionSummary(/^\s{0,3}#{1,6}\s*.*核心特征/);
  if (fromCoreHeading) return clip(fromCoreHeading);

  // 兜底：第一句有实质内容的正文
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s{0,3}#{1,6}\s+/.test(raw)) continue;
    if (/人格代号|年龄跨度|核心特征/.test(raw)) continue;
    const line = cleanMdLine(raw);
    if (line.length >= 6 && !/^人格卡片/.test(line)) return clip(line);
  }
  return `自定义人格：${name || "书友"}`;
}

// 公开 API：解析 Markdown 人格卡片 → { name, summary }
function parsePersonaMarkdown(content, fallbackName) {
  const text = String(content == null ? "" : content).replace(/\r\n?/g, "\n").trim();
  const name = extractName(text, fallbackName);
  const summary = extractSummary(text, name);
  return { name, summary };
}

// ── 磁盘存储 ──

function filePathOf(item) {
  const base = item && item.file ? String(item.file) : `${store.safeId(item && item.id)}.md`;
  const safeFile = path.basename(base);
  return path.join(PERSONAS_DIR, safeFile);
}

function readFileSafe(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function readIndexRaw() {
  const raw = store.readJson(INDEX_FILE, null);
  if (!raw || typeof raw !== "object") return null;
  const items = Array.isArray(raw.items) ? raw.items.filter((it) => it && typeof it === "object" && store.safeId(it.id)) : [];
  return { activeId: store.safeId(raw.activeId) || DEFAULT_ID, items };
}

function normalizeItem(item) {
  const id = store.safeId(item.id);
  return {
    id,
    name: String(item.name || BUILTIN_META[id]?.name || id).trim(),
    summary: String(item.summary || BUILTIN_META[id]?.summary || "自定义人格卡片").trim(),
    builtin: Boolean(item.builtin || BUILTIN_IDS.includes(id)),
    createdAt: item.createdAt || new Date().toISOString(),
    file: path.basename(String(item.file || `${id}.md`)),
  };
}

// 写入内置人格文件（仅在缺失时补齐，不覆盖用户对内置卡片的已有磁盘文件）
function ensureBuiltinFiles() {
  fs.mkdirSync(PERSONAS_DIR, { recursive: true });
  for (const seed of BUILTIN_SEEDS) {
    const file = path.join(PERSONAS_DIR, `${seed.id}.md`);
    if (!fs.existsSync(file) || !readFileSafe(file).trim()) {
      fs.writeFileSync(file, seed.content, "utf8");
    }
  }
}

function seedIndex() {
  ensureBuiltinFiles();
  const defaultContent = readFileSafe(path.join(PERSONAS_DIR, `${DEFAULT_ID}.md`)) || DEFAULT_MARKDOWN;
  const bookwormContent = readFileSafe(path.join(PERSONAS_DIR, `${OLD_BOOKWORM_ID}.md`)) || OLD_BOOKWORM_MARKDOWN;
  const now = new Date().toISOString();
  const parsedDefault = parsePersonaMarkdown(defaultContent, BUILTIN_META[DEFAULT_ID].name);
  const parsedBookworm = parsePersonaMarkdown(bookwormContent, BUILTIN_META[OLD_BOOKWORM_ID].name);
  const index = {
    activeId: DEFAULT_ID,
    items: [
      {
        id: DEFAULT_ID,
        name: BUILTIN_META[DEFAULT_ID].name || parsedDefault.name,
        summary: parsedDefault.summary || BUILTIN_META[DEFAULT_ID].summary,
        builtin: true,
        createdAt: now,
        file: `${DEFAULT_ID}.md`,
      },
      {
        id: OLD_BOOKWORM_ID,
        name: BUILTIN_META[OLD_BOOKWORM_ID].name || parsedBookworm.name,
        summary: parsedBookworm.summary || BUILTIN_META[OLD_BOOKWORM_ID].summary,
        builtin: true,
        createdAt: now,
        file: `${OLD_BOOKWORM_ID}.md`,
      },
    ],
  };
  store.writeJson(INDEX_FILE, index);
  return index;
}

// 读取索引：不存在/损坏则初始化内置人格；内置人格缺失或正文被清空时自动补齐（不丢自定义人格）
function readIndex() {
  let index = readIndexRaw();
  if (!index || !index.items.length) {
    const seeded = seedIndex();
    index = { activeId: seeded.activeId, items: seeded.items.map(normalizeItem) };
  } else {
    let needsWrite = false;
    const now = new Date().toISOString();
    for (const seed of BUILTIN_SEEDS) {
      const meta = BUILTIN_META[seed.id];
      let existing = index.items.find((it) => it.id === seed.id);
      if (!existing) {
        // 老数据里缺少内置人格：补齐而不丢自定义人格
        existing = {
          id: seed.id,
          name: meta.name,
          summary: meta.summary,
          builtin: true,
          createdAt: now,
          file: `${seed.id}.md`,
        };
        index.items.push(existing);
        needsWrite = true;
      }
      existing.builtin = true;
      const file = filePathOf(existing);
      if (!fs.existsSync(file) || !readFileSafe(file).trim()) {
        fs.mkdirSync(PERSONAS_DIR, { recursive: true });
        fs.writeFileSync(file, seed.content, "utf8");
        needsWrite = true;
      }
    }
    if (!fs.existsSync(INDEX_FILE)) needsWrite = true;
    if (needsWrite) store.writeJson(INDEX_FILE, { activeId: index.activeId, items: index.items.map(normalizeItem) });
  }
  const items = index.items.map(normalizeItem);
  const activeId = items.some((it) => it.id === index.activeId) ? index.activeId : (items[0] ? items[0].id : DEFAULT_ID);
  return { activeId, items };
}

function publicItem(item) {
  const content = readFileSafe(filePathOf(item));
  return {
    id: item.id,
    name: item.name,
    summary: item.summary,
    builtin: Boolean(item.builtin),
    createdAt: item.createdAt,
    file: item.file,
    charCount: content.length,
  };
}

// 扁平视图：只保留元信息（不含正文，避免列表响应过大）
function listPersonas() {
  const index = readIndex();
  return {
    activeId: index.activeId,
    personas: index.items.map(publicItem),
  };
}

function getPersonaContent(id) {
  const index = readIndex();
  const wantedId = store.safeId(id);
  const item = index.items.find((it) => it.id === wantedId);
  if (!item) return null;
  return readFileSafe(filePathOf(item));
}

function getActivePersona() {
  const index = readIndex();
  const item = index.items.find((it) => it.id === index.activeId) || index.items[0];
  if (!item) return null;
  return {
    ...publicItem(item),
    content: readFileSafe(filePathOf(item)),
  };
}

function getPersonaById(id) {
  const index = readIndex();
  const wantedId = store.safeId(id);
  const item = index.items.find((it) => it.id === wantedId);
  if (!item) return null;
  return { ...publicItem(item), content: readFileSafe(filePathOf(item)) };
}

// 写入自定义人格（不覆盖内置 id）
function importPersona({ name, content, activate } = {}) {
  const text = String(content == null ? "" : content).replace(/\r\n?/g, "\n").trim();
  if (!text) throw Object.assign(new Error("人格卡片内容不能为空"), { status: 400 });
  if (text.length > MAX_CONTENT_CHARS) {
    throw Object.assign(new Error(`人格卡片过长（上限 ${MAX_CONTENT_CHARS} 字）`), { status: 400 });
  }
  const index = readIndex();
  const parsed = parsePersonaMarkdown(text, typeof name === "string" && name.trim() ? name.trim() : "");
  const finalName = (typeof name === "string" && name.trim() ? name.trim() : parsed.name).slice(0, 40);
  let id = `p_${store.newId()}`;
  while (index.items.some((it) => it.id === id) || BUILTIN_IDS.includes(id)) id = `p_${store.newId()}`;
  const file = `${id}.md`;
  fs.mkdirSync(PERSONAS_DIR, { recursive: true });
  fs.writeFileSync(path.join(PERSONAS_DIR, file), text, { encoding: "utf8" });
  const item = {
    id,
    name: finalName || parsed.name,
    summary: parsed.summary,
    builtin: false,
    createdAt: new Date().toISOString(),
    file,
  };
  index.items.push(item);
  const shouldActivate = activate !== false;
  const nextIndex = { activeId: shouldActivate ? id : index.activeId, items: index.items.map(normalizeItem) };
  store.writeJson(INDEX_FILE, nextIndex);
  return {
    persona: { ...publicItem(normalizeItem(item)), content: text },
    activeId: nextIndex.activeId,
    activated: shouldActivate,
  };
}

function activatePersona(id) {
  const wantedId = store.safeId(id);
  const index = readIndex();
  const item = index.items.find((it) => it.id === wantedId);
  if (!item) throw Object.assign(new Error("未知人格"), { status: 404 });
  if (index.activeId !== wantedId) store.writeJson(INDEX_FILE, { activeId: wantedId, items: index.items.map(normalizeItem) });
  return { activeId: wantedId, persona: publicItem(normalizeItem(item)) };
}

function deletePersona(id) {
  const wantedId = store.safeId(id);
  const index = readIndex();
  const item = index.items.find((it) => it.id === wantedId);
  if (!item) throw Object.assign(new Error("未知人格"), { status: 404 });
  if (item.builtin || BUILTIN_IDS.includes(item.id)) {
    throw Object.assign(new Error("内置人格不可删除"), { status: 400 });
  }
  const nextItems = index.items.filter((it) => it.id !== wantedId);
  const nextActive = index.activeId === wantedId ? DEFAULT_ID : index.activeId;
  store.writeJson(INDEX_FILE, { activeId: nextActive, items: nextItems.map(normalizeItem) });
  try { fs.unlinkSync(filePathOf(item)); } catch { /* 文件已不存在也视为成功 */ }
  return { deletedId: wantedId, activeId: nextActive };
}

// ── 对话注入用：单句风格提示（供 highlights / 降级场景使用） ──

function styleHintFor(persona) {
  if (!persona) return "";
  if (persona.id === OLD_BOOKWORM_ID) {
    return "像老书虫一样带点追更人的热络和吐槽口吻（可自然带出“套路”“作者大大”这类词），但克制不啰嗦。";
  }
  if (persona.id === DEFAULT_ID) return "保持默认书友温和克制、有观点的口吻。";
  const summary = String(persona.summary || "").replace(/\s+/g, " ").trim();
  return summary ? `口吻参考：${summary.slice(0, 48)}` : "";
}

// 供 harness 注入 System Prompt 的人格块（按 budget 槽位安全截断，任何人格都不会突破 4,000 token 预算）
function buildPersonaPromptBlock(persona, maxTokens) {
  if (!persona) return "";
  const { estimateTokens, truncateToTokens } = require("./tokens");
  const limit = Math.max(20, Math.floor(Number(maxTokens) || 640));
  const header = `【当前书友人格：${persona.name}】`;
  const footer = "（人格只决定口吻与视角，绝不改变防剧透规则：不得提及未出场人物或预告后文，引用原文仍须附 [[ch:X,seq:Y]] 锚点。）";
  const maxContent = 2000;
  const content = String(persona.content || "").trim().slice(0, maxContent);
  const wrapper = `${header}\n${footer}`;
  const budgetForContent = limit - estimateTokens(wrapper);
  if (budgetForContent <= 8) return truncateToTokens(wrapper, limit);
  let clipped = truncateToTokens(content, budgetForContent);
  // 拼接后再次校验（截断函数对省略号的保守估算可能多 1 token）
  let guard = 0;
  while (clipped.length > 1 && estimateTokens(`${header}\n${clipped}\n${footer}`) > limit && guard < 8) {
    guard += 1;
    clipped = truncateToTokens(clipped, Math.max(4, estimateTokens(clipped) - 1));
  }
  return `${header}\n${clipped}\n${footer}`;
}

module.exports = {
  PERSONAS_DIR,
  INDEX_FILE,
  DEFAULT_ID,
  OLD_BOOKWORM_ID,
  BUILTIN_IDS,
  BUILTIN_MARKDOWN: { [DEFAULT_ID]: DEFAULT_MARKDOWN, [OLD_BOOKWORM_ID]: OLD_BOOKWORM_MARKDOWN },
  parsePersonaMarkdown,
  listPersonas,
  getActivePersona,
  getPersonaById,
  getPersonaContent,
  importPersona,
  activatePersona,
  deletePersona,
  styleHintFor,
  buildPersonaPromptBlock,
};
