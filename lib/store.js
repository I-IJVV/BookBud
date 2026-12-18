// 本地 JSON 存储层（基于 read-along 扩展）：书库、进度状态、批注、书签、知识库、聊天、高能缓存、指标、配置
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DATA_DIR = process.env.BOOKBUD_DATA_DIR
  ? path.resolve(process.env.BOOKBUD_DATA_DIR)
  : path.join(__dirname, "..", "data");
const BOOKS_DIR = path.join(DATA_DIR, "books");
const KNOWLEDGE_DIR = path.join(DATA_DIR, "knowledge");
const MEMORY_DIR = path.join(DATA_DIR, "memory");
const PERSONAS_DIR = path.join(DATA_DIR, "personas");
const CHAT_DIR = path.join(DATA_DIR, "chat");
const HIGHLIGHTS_DIR = path.join(DATA_DIR, "highlights");
const METRICS_DIR = path.join(DATA_DIR, "metrics");
const ANNO_DIR = path.join(DATA_DIR, "annotations");
const MARK_DIR = path.join(DATA_DIR, "bookmarks");
const STATE_FILE = path.join(DATA_DIR, "state.json");
const CONFIG_FILE = path.join(DATA_DIR, "config.json");

for (const dir of [DATA_DIR, BOOKS_DIR, ANNO_DIR, MARK_DIR, CHAT_DIR, HIGHLIGHTS_DIR, METRICS_DIR, PERSONAS_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

function safeId(value) {
  return String(value == null ? "" : value).replace(/[^a-zA-Z0-9_-]/g, "");
}

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, filePath);
}

function appendJsonl(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(obj)}\n`, "utf8");
}

function readJsonl(filePath) {
  let raw = "";
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      /* 跳过损坏行，避免单行脏数据拖垮统计 */
    }
  }
  return out;
}

// ── books ──

function listBookIds() {
  try {
    return fs
      .readdirSync(BOOKS_DIR)
      .filter((name) => fs.existsSync(path.join(BOOKS_DIR, name, "manifest.json")))
      .sort();
  } catch {
    return [];
  }
}

function bookDir(bookId) {
  const safe = safeId(bookId);
  if (!safe) throw new Error("bad bookId");
  return path.join(BOOKS_DIR, safe);
}

function readManifest(bookId) {
  return readJson(path.join(bookDir(bookId), "manifest.json"), null);
}

function readChapter(bookId, idx) {
  return readJson(path.join(bookDir(bookId), "chapters", `${Number(idx)}.json`), null);
}

// ── state (progress / sessions) ──

function readState() {
  const state = readJson(STATE_FILE, null);
  if (!state || typeof state !== "object") return { books: {} };
  if (!state.books || typeof state.books !== "object") state.books = {};
  return state;
}

function writeState(state) {
  writeJson(STATE_FILE, state);
}

function bookState(state, bookId) {
  if (!state.books[bookId]) {
    state.books[bookId] = {
      furthestSeq: -1,
      pushedRanges: [],
      lastPos: null,
      lastOpenedAt: "",
      totalPushedChars: 0,
      totalReadMs: 0,
      session: null,
      lastClosedAt: 0,
    };
  }
  const bs = state.books[bookId];
  if (!Number.isInteger(bs.furthestSeq)) bs.furthestSeq = -1;
  if (!Array.isArray(bs.pushedRanges)) bs.pushedRanges = [];
  if (!Number.isFinite(bs.totalReadMs)) bs.totalReadMs = 0;
  if (!Number.isFinite(bs.totalPushedChars)) bs.totalPushedChars = 0;
  return bs;
}

function mergeRange(ranges, start, end) {
  const merged = [];
  let [s, e] = [start, end];
  for (const [rs, re] of ranges) {
    if (re < s - 1 || rs > e + 1) {
      merged.push([rs, re]);
    } else {
      s = Math.min(s, rs);
      e = Math.max(e, re);
    }
  }
  merged.push([s, e]);
  merged.sort((a, b) => a[0] - b[0]);
  return merged;
}

function inRanges(ranges, seq) {
  return ranges.some(([s, e]) => seq >= s && seq <= e);
}

function missingSeqs(ranges, start, end) {
  const missing = [];
  for (let seq = start; seq <= end; seq += 1) {
    if (!inRanges(ranges, seq)) missing.push(seq);
  }
  return missing;
}

// ── annotations ──

function annoFile(bookId) {
  return path.join(ANNO_DIR, `${safeId(bookId)}.json`);
}

function readAnnotations(bookId) {
  const list = readJson(annoFile(bookId), []);
  return Array.isArray(list) ? list : [];
}

function writeAnnotations(bookId, annotations) {
  writeJson(annoFile(bookId), annotations);
}

// ── 书签（读者私有） ──

function markFile(bookId) {
  return path.join(MARK_DIR, `${safeId(bookId)}.json`);
}

function readBookmarks(bookId) {
  const list = readJson(markFile(bookId), []);
  return Array.isArray(list) ? list : [];
}

function writeBookmarks(bookId, bookmarks) {
  writeJson(markFile(bookId), bookmarks);
}

// ── knowledge（成员 A 契约：entities / relations / events） ──

function knowledgeDir(bookId) {
  return path.join(KNOWLEDGE_DIR, safeId(bookId));
}

function readKnowledgeRaw(bookId) {
  const dir = knowledgeDir(bookId);
  const exists =
    fs.existsSync(path.join(dir, "entities.json")) ||
    fs.existsSync(path.join(dir, "relations.json")) ||
    fs.existsSync(path.join(dir, "events.json"));
  const pick = (name) => {
    const value = readJson(path.join(dir, name), []);
    return Array.isArray(value) ? value : [];
  };
  return { exists, hasEntitiesFile: fs.existsSync(path.join(dir, "entities.json")), entities: pick("entities.json"), relations: pick("relations.json"), events: pick("events.json") };
}

// ── chat history ──

function chatFile(bookId) {
  return path.join(CHAT_DIR, `${safeId(bookId)}.json`);
}

function readChat(bookId) {
  const data = readJson(chatFile(bookId), null);
  if (!data || !Array.isArray(data.messages)) return [];
  return data.messages;
}

function writeChat(bookId, messages) {
  writeJson(chatFile(bookId), { bookId: safeId(bookId), updatedAt: new Date().toISOString(), messages });
}

function clearChat(bookId) {
  const file = chatFile(bookId);
  const previous = readChat(bookId).length;
  writeJson(file, { bookId: safeId(bookId), updatedAt: new Date().toISOString(), messages: [] });
  return previous;
}

// ── highlights cache ──

function highlightsFile(bookId, chapterIdx) {
  return path.join(HIGHLIGHTS_DIR, safeId(bookId), `ch_${Number(chapterIdx)}.json`);
}

function readHighlightsCache(bookId, chapterIdx) {
  const data = readJson(highlightsFile(bookId, chapterIdx), null);
  if (!data || !Array.isArray(data.highlights)) return null;
  return data;
}

function writeHighlightsCache(bookId, chapterIdx, payload) {
  writeJson(highlightsFile(bookId, chapterIdx), payload);
}

// ── config (UI 本地配置，优先于 .env) ──

function readConfig() {
  const cfg = readJson(CONFIG_FILE, null);
  return cfg && typeof cfg === "object" ? cfg : {};
}

function writeConfig(cfg) {
  writeJson(CONFIG_FILE, cfg);
}

// ── memory（静态只读模板槽位） ──

function readMemory(fileName) {
  const safe = path.basename(String(fileName || ""));
  if (!safe) return "";
  try {
    return fs.readFileSync(path.join(MEMORY_DIR, safe), "utf8").trim();
  } catch {
    return "";
  }
}

function newId() {
  return crypto.randomUUID().slice(0, 8);
}

module.exports = {
  DATA_DIR,
  BOOKS_DIR,
  KNOWLEDGE_DIR,
  MEMORY_DIR,
  PERSONAS_DIR,
  CHAT_DIR,
  HIGHLIGHTS_DIR,
  METRICS_DIR,
  ANNO_DIR,
  MARK_DIR,
  STATE_FILE,
  CONFIG_FILE,
  safeId,
  readJson,
  writeJson,
  appendJsonl,
  readJsonl,
  listBookIds,
  bookDir,
  readManifest,
  readChapter,
  readState,
  writeState,
  bookState,
  mergeRange,
  inRanges,
  missingSeqs,
  readAnnotations,
  writeAnnotations,
  readBookmarks,
  writeBookmarks,
  readKnowledgeRaw,
  knowledgeDir,
  chatFile,
  readChat,
  writeChat,
  clearChat,
  highlightsFile,
  readHighlightsCache,
  writeHighlightsCache,
  readConfig,
  writeConfig,
  readMemory,
  newId,
};
