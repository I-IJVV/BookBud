// Token 估算与截断：保守估算（中文按 1 字 ≈ 1 token，英文数字按约 3.2 字符 ≈ 1 token），
// 用于 4,000 token 硬预算与指标统计，宁可高估也不低估。
function estimateTokens(text) {
  if (text === null || text === undefined) return 0;
  const s = String(text);
  if (!s) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp >= 0x2e80) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk * 1 + other / 3.2);
}

function estimateMessagesTokens(messages) {
  if (!Array.isArray(messages)) return 0;
  let total = 0;
  for (const m of messages) total += estimateTokens(m && m.content) + 4;
  return total;
}

// 截断到不超过 maxTokens（含结尾省略号），保证 truncateToTokens(x, n) 的估算值 <= n
function truncateToTokens(text, maxTokens) {
  const s = String(text === null || text === undefined ? "" : text);
  const limit = Math.max(0, Math.floor(Number(maxTokens) || 0));
  if (estimateTokens(s) <= limit) return s;
  if (limit <= 1) return "";
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(s.slice(0, mid)) <= limit - 1) lo = mid;
    else hi = mid - 1;
  }
  // 用 Array.from 避免截断代理对
  const chars = Array.from(s);
  let out = "";
  let used = 0;
  for (const ch of chars) {
    const next = out + ch;
    if (estimateTokens(next + "…") > limit) break;
    out = next;
    used += 1;
    if (used >= lo + 2) break;
  }
  return out ? `${out}…` : "";
}

module.exports = { estimateTokens, estimateMessagesTokens, truncateToTokens };
