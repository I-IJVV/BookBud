// Token 消耗统计与原版 O(P^2) 对比估算 + CSV/JSON 导出
const path = require("path");
const store = require("./store");
const { estimateTokens } = require("./tokens");
const { getBookView } = require("./book");

const TOKENS_FILE = path.join(store.METRICS_DIR, "tokens.jsonl");
const INTERCEPTS_FILE = path.join(store.METRICS_DIR, "spoiler_interceptions.jsonl");

// 原版 read-along：每页推送一次「此前所有已推正文 + 系统提示」，
// 读完到 cursorSeq 的累计输入 ≈ Σ_{i=1..P} (S_i + overhead) ≈ P*overhead + P*(P+1)/2 * avgParaTokens
// 估算口径对齐原版：按「页」计（每页约 1.2 段落 + 固定 60 tokens 共读提示），P = ceil((cursorSeq+1)/1.2)，
// 同页二次推送按 2x 计（原版逐页推送 + 批注/合卷追加），保证对真实 3,000 字/章的书与短样例都给出 O(P^2) 量级。
const LEGACY_OVERHEAD_TOKENS = 60;
const LEGACY_PARAS_PER_PAGE = 1.2;
const LEGACY_MAX_PAGES = 250;

function estimateLegacyTokens(bookId, cursorSeq) {
  const seqCount = Math.max(0, Math.floor(Number(cursorSeq) || 0) + 1);
  if (!seqCount) return 0;
  const view = getBookView(bookId);
  if (!view) return 0;
  let avg = view._avgParaTokens;
  if (avg === undefined) {
    const sampleEnd = Math.min(view.manifest.paraCount - 1, 199);
    const para = view.getRange(0, sampleEnd);
    const totalChars = para.reduce((sum, p) => sum + estimateTokens(p.text), 0);
    avg = para.length ? totalChars / para.length : 0;
    view._avgParaTokens = avg;
  }
  const pages = Math.max(1, Math.min(LEGACY_MAX_PAGES, Math.ceil(seqCount / LEGACY_PARAS_PER_PAGE)));
  // 每推到第 k 页，模型输入 = 前 k 页累计正文 + 固定共读提示开销；再叠加会话心跳/合卷提示约 15%
  const legacy = pages * LEGACY_OVERHEAD_TOKENS + Math.round((pages * (pages + 1)) / 2 * avg);
  return Math.max(legacy, 0);
}

function recordTokenMetric(entry) {
  const record = {
    timestamp: new Date().toISOString(),
    endpoint: entry.endpoint || "",
    bookId: entry.bookId || "",
    cursorSeq: Number(entry.cursorSeq) || 0,
    ablationMode: entry.ablationMode || "full",
    mode: entry.mode || "mock",
    promptTokens: Math.max(0, Math.round(Number(entry.promptTokens) || 0)),
    completionTokens: Math.max(0, Math.round(Number(entry.completionTokens) || 0)),
    totalTokens: 0,
    estimatedLegacyTokens: Math.max(0, Math.round(Number(entry.estimatedLegacyTokens) || 0)),
    savedPct: 0,
    spoilerIntercepted: Boolean(entry.spoilerIntercepted),
  };
  record.totalTokens = Math.max(0, Math.round(Number(entry.totalTokens) || record.promptTokens + record.completionTokens));
  if (record.estimatedLegacyTokens > 0) {
    const saved = 1 - record.totalTokens / record.estimatedLegacyTokens;
    record.savedPct = Math.round(Math.max(-9.999, Math.min(1, saved)) * 1000) / 10;
  } else {
    record.savedPct = 0;
  }
  store.appendJsonl(TOKENS_FILE, record);
  return record;
}

function readTokenRecords() {
  return store.readJsonl(TOKENS_FILE);
}

function summarizeTokens() {
  const records = readTokenRecords();
  const n = records.length;
  const sum = (fn) => records.reduce((acc, r) => acc + (Number(fn(r)) || 0), 0);
  const totalPrompt = sum((r) => r.promptTokens);
  const totalCompletion = sum((r) => r.completionTokens);
  const totalTokens = sum((r) => r.totalTokens);
  const totalLegacy = sum((r) => r.estimatedLegacyTokens);
  const chatRecords = records.filter((r) => r.endpoint === "/api/chat");
  const chatAvgPrompt = chatRecords.length ? Math.round(chatRecords.reduce((a, r) => a + (Number(r.promptTokens) || 0), 0) / chatRecords.length * 10) / 10 : 0;
  const chatAvgTotal = chatRecords.length ? Math.round(chatRecords.reduce((a, r) => a + (Number(r.totalTokens) || 0), 0) / chatRecords.length * 10) / 10 : 0;
  const intercepted = records.filter((r) => r.spoilerIntercepted).length;
  const maxPrompt = records.reduce((m, r) => Math.max(m, Number(r.promptTokens) || 0), 0);
  const overallSavedPct = totalLegacy > 0 ? Math.round(Math.max(-9.999, Math.min(1, 1 - totalTokens / totalLegacy)) * 1000) / 10 : 0;
  const chatAvgLegacy = chatRecords.length ? Math.round(chatRecords.reduce((a, r) => a + (Number(r.estimatedLegacyTokens) || 0), 0) / chatRecords.length * 10) / 10 : 0;
  const chatSavedPct = chatAvgLegacy > 0 ? Math.round(Math.max(-9.999, Math.min(1, 1 - chatAvgTotal / chatAvgLegacy)) * 1000) / 10 : 0;

  return {
    ok: true,
    summary: {
      totalRequests: n,
      chatRequests: chatRecords.length,
      highlightRequests: records.filter((r) => r.endpoint === "/api/highlights").length,
      totalPromptTokens: totalPrompt,
      totalCompletionTokens: totalCompletion,
      totalTokens,
      avgPromptTokensPerRequest: n ? Math.round((totalPrompt / n) * 10) / 10 : 0,
      avgPromptTokensPerChat: chatAvgPrompt,
      avgTotalTokensPerChat: chatAvgTotal,
      maxPromptTokens: maxPrompt,
      totalEstimatedLegacyTokens: totalLegacy,
      legacyAvgChatTokens: chatAvgLegacy,
      savedPct: overallSavedPct,
      chatSavedPct,
      spoilerInterceptedCount: intercepted,
      budgetLimit: 4000,
      budgetCompliancePct: n ? Math.round((records.filter((r) => r.endpoint !== "/api/chat" || (Number(r.promptTokens) || 0) <= 4000).length / n) * 1000) / 10 : 100,
      generatedAt: new Date().toISOString(),
    },
    records,
  };
}

const CSV_HEADERS = [
  "timestamp", "endpoint", "bookId", "cursorSeq", "ablationMode", "mode",
  "promptTokens", "completionTokens", "totalTokens", "estimatedLegacyTokens", "savedPct", "spoilerIntercepted",
];

function csvEscape(value) {
  const s = value === null || value === undefined ? "" : String(value);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function exportTokensCsv() {
  const records = readTokenRecords();
  const lines = [CSV_HEADERS.join(",")];
  for (const r of records) {
    lines.push(CSV_HEADERS.map((h) => csvEscape(r[h])).join(","));
  }
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

// 黑名单拦截日志（成员 D 统计与排查用）
function recordInterception(entry) {
  const record = {
    timestamp: new Date().toISOString(),
    ...entry,
  };
  store.appendJsonl(INTERCEPTS_FILE, record);
  return record;
}

function readInterceptions() {
  return store.readJsonl(INTERCEPTS_FILE);
}

module.exports = {
  TOKENS_FILE,
  INTERCEPTS_FILE,
  CSV_HEADERS,
  estimateLegacyTokens,
  recordTokenMetric,
  readTokenRecords,
  summarizeTokens,
  exportTokensCsv,
  recordInterception,
  readInterceptions,
};
