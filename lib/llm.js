// 通用 OpenAI 兼容 LLM 客户端 + 双配置来源（UI data/config.json 优先于 .env 环境变量）+ 无 Key 自动 Mock 降级
const fs = require("fs");
const path = require("path");
const store = require("./store");

const ROOT_DIR = path.join(__dirname, "..");
const ENV_FILE = path.join(ROOT_DIR, ".env");
const DEFAULT_BASE_URL = "https://api.deepseek.com/v1";
const DEFAULT_MODEL = "deepseek-flash";

// 轻量 .env 读取：不覆盖已存在的进程环境变量
function loadDotEnv() {
  let raw = "";
  try {
    raw = fs.readFileSync(ENV_FILE, "utf8");
  } catch {
    return;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadDotEnv();

function envConfig() {
  return {
    apiKey: String(process.env.LLM_API_KEY || "").trim(),
    baseUrl: String(process.env.LLM_BASE_URL || "").trim(),
    model: String(process.env.LLM_MODEL || "").trim(),
  };
}

function cfgString(v) {
  return typeof v === "string" ? v.trim() : "";
}

function resolveConfig() {
  const env = envConfig();
  const local = store.readConfig();
  const localKey = cfgString(local.apiKey);
  const localBase = cfgString(local.baseUrl);
  const localModel = cfgString(local.model);

  const apiKey = localKey || env.apiKey;
  const baseUrl = localBase || env.baseUrl || DEFAULT_BASE_URL;
  const model = localModel || env.model || DEFAULT_MODEL;
  const forceMock = process.env.BOOKBUD_FORCE_MOCK === "1";
  const mode = apiKey && !forceMock ? "live" : "mock";

  return {
    apiKey,
    baseUrl,
    model,
    mode,
    forceMock,
    sources: {
      apiKey: localKey ? "ui" : env.apiKey ? "env" : "none",
      baseUrl: localBase ? "ui" : env.baseUrl ? "env" : "default",
      model: localModel ? "ui" : env.model ? "env" : "default",
    },
  };
}

function maskKey(key) {
  const k = String(key || "");
  if (!k) return "";
  if (k.length <= 8) return "****";
  return `${k.slice(0, 4)}****${k.slice(-4)}`;
}

// 脱敏配置：绝不返回明文 Key
function publicConfig() {
  const cfg = resolveConfig();
  return {
    ok: true,
    mode: cfg.mode==="mock" && process.env.BOOKBUD_RELEASE ? "offline":cfg.mode,
    hasApiKey: Boolean(cfg.apiKey),
    apiKeyMasked: maskKey(cfg.apiKey),
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    sources: cfg.sources,
    forceMock: cfg.forceMock,
    updatedAt: store.readConfig().updatedAt || null,
  };
}

function saveConfig(patch) {
  const body = patch && typeof patch === "object" ? patch : {};
  const current = store.readConfig();
  const next = {
    apiKey: cfgString(current.apiKey),
    baseUrl: cfgString(current.baseUrl),
    model: cfgString(current.model),
  };
  if (Object.prototype.hasOwnProperty.call(body, "apiKey")) {
    if (body.apiKey !== null && typeof body.apiKey !== "string") {
      throw Object.assign(new Error("apiKey 必须为字符串"), { status: 400 });
    }
    next.apiKey = cfgString(body.apiKey);
  }
  if (Object.prototype.hasOwnProperty.call(body, "baseUrl")) {
    if (body.baseUrl !== null && typeof body.baseUrl !== "string") {
      throw Object.assign(new Error("baseUrl 必须为字符串"), { status: 400 });
    }
    const v = cfgString(body.baseUrl);
    if (v && !/^https?:\/\//i.test(v)) {
      throw Object.assign(new Error("baseUrl 必须以 http:// 或 https:// 开头"), { status: 400 });
    }
    next.baseUrl = v.replace(/\/+$/, "");
  }
  if (Object.prototype.hasOwnProperty.call(body, "model")) {
    if (body.model !== null && typeof body.model !== "string") {
      throw Object.assign(new Error("model 必须为字符串"), { status: 400 });
    }
    const v = cfgString(body.model);
    if (v && v.length > 120) throw Object.assign(new Error("model 名称过长"), { status: 400 });
    next.model = v;
  }
  next.updatedAt = new Date().toISOString();
  store.writeConfig(next);
  return publicConfig();
}

// 调用 {baseUrl}/chat/completions（Node 18+ 原生 fetch，非流式）
async function chatCompletion({ messages, temperature = 0.6, maxTokens = 800, timeoutMs = 45000 }) {
  const cfg = resolveConfig();
  if (cfg.mode !== "live") {
    throw Object.assign(new Error("mock mode: 未配置 LLM_API_KEY"), { code: "MOCK_MODE" });
  }
  if (!require("./consent").allowed()) throw Object.assign(Error("请先同意云端上传协议"),{status:403});
  if (!Array.isArray(messages) || !messages.length) {
    throw Object.assign(new Error("messages required"), { status: 400 });
  }
  const url = `${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      redirect:"error",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        ...(cfg.model==="deepseek-flash"?{thinking:{type:"disabled"}}:{}),
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: false,
      }),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`LLM HTTP ${res.status}: ${String(text || "").slice(0, 240)}`);
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error("LLM 返回非 JSON 响应");
    }
    const content = String(data?.choices?.[0]?.message?.content || "").trim();
    if (!content) throw new Error("LLM 返回空内容");
    const u = data && data.usage;
    const usage = u
      ? {
          promptTokens: Number(u.prompt_tokens) || 0,
          completionTokens: Number(u.completion_tokens) || 0,
          totalTokens: Number(u.total_tokens) || (Number(u.prompt_tokens) || 0) + (Number(u.completion_tokens) || 0),
        }
      : null;
    return { content, usage, model: cfg.model };
  } catch (error) {
    if (error && error.name === "AbortError") throw new Error(`LLM 请求超时（${timeoutMs}ms）`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// 极简探针：用当前保存配置（或请求体临时传入的 baseUrl / apiKey / model）向 {baseUrl}/chat/completions
// 发一条 maxTokens: 16 的最小请求，返回 { ok: true, model, latencyMs } 或 { ok: false, error }。
// 用于 ⚙ 设置弹窗的「测试连接」按钮，快速定位 Base URL / API Key / Model 是否匹配可用。
async function testConnection(override, { timeoutMs = 15000 } = {}) {
  const body = override && typeof override === "object" ? override : {};
  const saved = resolveConfig();
  const overrideKey = cfgString(body.apiKey);
  let baseUrl = cfgString(body.baseUrl) || saved.baseUrl || DEFAULT_BASE_URL;
  baseUrl = baseUrl.replace(/\/+$/, "");
  if (!overrideKey && baseUrl !== saved.baseUrl.replace(/\/+$/, "")) {
    return { ok: false, error: "Base URL 已更改，请填写新端点的 API Key" };
  }
  const apiKey = overrideKey || saved.apiKey;
  const model = cfgString(body.model) || saved.model || DEFAULT_MODEL;
  if (!apiKey) {
    return { ok: false, error: "未配置 API Key（Mock 演示模式无需测试连接）" };
  }
  if (!/^https?:\/\//i.test(baseUrl)) {
    return { ok: false, error: "Base URL 必须以 http:// 或 https:// 开头" };
  }
  const url = `${baseUrl}/chat/completions`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  try {
    const res = await fetch(url, {
      redirect:"error",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        ...(model==="deepseek-flash"?{thinking:{type:"disabled"}}:{}),
        messages: [
          { role: "system", content: "You are a connectivity probe. Reply with OK." },
          { role: "user", content: "ping" },
        ],
        temperature: 0,
        max_tokens: 16,
        stream: false,
      }),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, error: `LLM HTTP ${res.status}: ${String(text || "").slice(0, 240)}` };
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return { ok: false, error: "LLM 返回非 JSON 响应" };
    }
    if (!data || !Array.isArray(data.choices)) {
      const detail = data && data.error ? (data.error.message || JSON.stringify(data.error)) : text;
      return { ok: false, error: `LLM 响应缺少 choices: ${String(detail || "").slice(0, 200)}` };
    }
    return { ok: true, model: data.model || model, latencyMs: Math.max(0, Date.now() - startedAt) };
  } catch (error) {
    if (error && error.name === "AbortError") return { ok: false, error: `LLM 请求超时（${timeoutMs}ms）` };
    return { ok: false, error: String((error && error.message) || error) };
  } finally {
    clearTimeout(timer);
  }
}

async function listRemoteModels({ baseUrl, apiKey } = {}, { timeoutMs = 15000 } = {}) {
  const saved = resolveConfig();
  const base = (cfgString(baseUrl) || saved.baseUrl).replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(base)) throw new Error("Base URL 必须以 http:// 或 https:// 开头");
  const key = cfgString(apiKey) || (base === saved.baseUrl.replace(/\/+$/, "") ? saved.apiKey : "");
  const headers = key ? { Authorization: "Bearer " + key } : {};
  try {
    const res = await fetch(base + "/models", { headers, signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
    if (!res.ok) throw new Error("获取模型失败 HTTP " + res.status + "，请检查端点和 API Key");
    const json = await res.json();
    const ids = Array.isArray(json?.data) ? json.data.map(row => cfgString(row?.id)).filter(Boolean) : [];
    if (!ids.length) throw new Error("该端点未提供模型列表，请手动填写模型 ID");
    return [...new Set(ids)];
  } catch (error) {
    if (["AbortError", "TimeoutError"].includes(error.name)) throw new Error("获取模型超时");
    if (error instanceof SyntaxError) throw new Error("模型列表响应不是有效的 JSON");
    throw error;
  }
}

module.exports = { listRemoteModels, resolveConfig, publicConfig, saveConfig, maskKey, chatCompletion, testConnection, loadDotEnv };
