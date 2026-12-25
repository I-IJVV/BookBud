#!/usr/bin/env node
// BookBud 单 Node 服务：静态前端（/、/reading/、/web/*、/vendor/*）+ 全部 /api/*（原 read-along dev-server + server.js 合一）
const http = require("http");
const fs = require("fs");
const path = require("path");
const store = require("./lib/store");
const { parseEpub } = require("./lib/epub");
const { parseTxt } = require("./lib/txt");
const { importParsed } = require("./lib/import");
const { getBookView } = require("./lib/book");
const knowledgeLib = require("./lib/knowledge");
const llm = require("./lib/llm");
const chatLib = require("./lib/chat");
const highlightsLib = require("./lib/highlights");
const metricsLib = require("./lib/metrics");
const personasLib = require("./lib/personas");
const { TOKEN_LIMIT } = require("./lib/harness");

const ROOT_DIR = __dirname;
const WEB_DIR = path.join(ROOT_DIR, "web");
const VENDOR_DIR = path.join(ROOT_DIR, "vendor");
const DEFAULT_PORT = 18005;
const IMPORT_MAX_BYTES = 50 * 1024 * 1024;
const JSON_BODY_LIMIT = 1024 * 1024;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

function pct(bs, manifest) {
  if (!manifest || !manifest.paraCount) return 0;
  // 长篇小说（如 24 万段）读到第 2 章时进度约为 0.0003：保留小数位避免四舍五入成「0%」看起来像没动
  const raw = Math.max(0, Math.min(1, (bs.furthestSeq + 1) / manifest.paraCount)) * 100;
  if (raw <= 0) return 0;
  if (raw < 1) return Math.round(raw * 100) / 100;
  if (raw < 10) return Math.round(raw * 10) / 10;
  return Math.round(raw * 10) / 10;
}

function clampCursorSafe(value, manifest) {
  const max = Math.max(0, (manifest ? manifest.paraCount : 1) - 1);
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(max, Math.floor(n)));
}

// ── 静默翻页（0 Token）：/api/beat 只更新本地 state，不做任何外部推送 ──

function handleBeat(body) {
  const { bookId, event } = body || {};
  if (!bookId) return { status: 400, json: { error: "bookId required" } };
  const manifest = store.readManifest(bookId);
  if (!manifest) return { status: 404, json: { error: "unknown book" } };

  const state = store.readState();
  const bs = store.bookState(state, bookId);
  const now = Date.now();

  if (!["open", "page", "beat", "close"].includes(event)) {
    return { status: 400, json: { error: "bad event" } };
  }

  if (event === "open") {
    if (!bs.session) {
      bs.session = { openedAt: now, lastBeatAt: now, pushedChars: 0 };
      bs.lastOpenedAt = new Date().toISOString();
    } else {
      bs.session.lastBeatAt = now;
    }
  } else if (event === "page" || event === "beat") {
    if (!bs.session) {
      bs.session = { openedAt: now, lastBeatAt: now, pushedChars: 0 };
      bs.lastOpenedAt = new Date().toISOString();
    }
    bs.session.lastBeatAt = now;
    const chapter = Number(body.chapter);
    const seqStart = Number(body.seqStart);
    const seqEnd = Number(body.seqEnd);
    if (Number.isInteger(chapter) && Number.isInteger(seqStart) && Number.isInteger(seqEnd) && seqEnd >= seqStart) {
      const clampedStart = clampCursorSafe(seqStart, manifest);
      const clampedEnd = clampCursorSafe(seqEnd, manifest);
      bs.lastPos = { chapter, seqTop: clampedStart, seqEnd: clampedEnd, pageKey: String(body.pageKey || "") };
      // 静默翻页：仅推进本地 furthestSeq 与已读范围，消耗 0 Token
      const nextFurthest = Math.max(bs.furthestSeq, clampedEnd);
      if (clampedEnd > bs.furthestSeq) bs.furthestSeq = nextFurthest;
      bs.pushedRanges = store.mergeRange(bs.pushedRanges, clampedStart, clampedEnd);
    } else if (Number.isInteger(chapter) && Number.isInteger(seqStart)) {
      const clamped = clampCursorSafe(seqStart, manifest);
      bs.lastPos = { chapter, seqTop: clamped, pageKey: String(body.pageKey || "") };
      if (clamped > bs.furthestSeq) bs.furthestSeq = clamped;
      bs.pushedRanges = store.mergeRange(bs.pushedRanges, clamped, clamped);
    }
    if (Number.isInteger(body.confirmedSeq)) bs.furthestSeq=clampCursorSafe(body.confirmedSeq,manifest);
  } else if (event === "close") {
    if (bs.session) {
      const sessionMs = Math.max(0, now - bs.session.openedAt);
      bs.totalReadMs = (bs.totalReadMs || 0) + sessionMs;
      bs.lastClosedAt = now;
      bs.session = null;
    }
  }

  store.writeState(state);
  return {
    status: 200,
    json: {
      ok: true,
      bookId,
      furthestSeq: bs.furthestSeq,
      progressPct: pct(bs, manifest),
      lastPos: bs.lastPos,
      totalReadMs: bs.totalReadMs || 0,
      tokenCost: 0,
      pushed: false,
    },
  };
}

// ── 批注 / 书签（沿用 read-along 能力） ──

function createAnnotation(body) {
  const { bookId, author, comment, seedComments } = body || {};
  const manifest = store.readManifest(bookId);
  if (!manifest) return { status: 404, json: { error: "unknown book" } };
  if (!comment || !String(comment).trim()) return { status: 400, json: { error: "comment required" } };
  if (!["human", "ai"].includes(author)) return { status: 400, json: { error: "author must be human|ai" } };
  const chapterIdx = Number(body.chapter);
  const paraIdx = Number(body.paraIdx);
  const chapter = store.readChapter(bookId, chapterIdx);
  if (!chapter || !Array.isArray(chapter.paragraphs) || typeof chapter.paragraphs[paraIdx] !== "string") {
    return { status: 400, json: { error: "bad anchor" } };
  }
  const para = chapter.paragraphs[paraIdx];
  const startOff = Math.max(0, Math.min(para.length, Number(body.startOff) || 0));
  const endOff = Math.max(0, Math.min(para.length, Number(body.endOff) || 0));
  if (endOff <= startOff) return { status: 400, json: { error: "bad offsets" } };
  const seq = chapter.baseSeq + paraIdx;
  const annotations = store.readAnnotations(bookId);
  const now = new Date().toISOString();
  const comments = [];
  // 可选：创建批注时一并写入历史评论（例如把书友原随评作为第一条书友评论带入线程，排在读者新回复之前）
  if (Array.isArray(seedComments)) {
    for (const c of seedComments) {
      if (!c || typeof c !== "object") continue;
      const cAuthor = c.author === "ai" ? "ai" : c.author === "human" ? "human" : null;
      const cText = typeof c.text === "string" ? c.text.trim().slice(0, 1000) : "";
      if (!cAuthor || !cText) continue;
      comments.push({
        id: store.newId(),
        author: cAuthor,
        text: cText,
        createdAt: typeof c.createdAt === "string" && c.createdAt ? c.createdAt : now,
      });
    }
  }
  comments.push({ id: store.newId(), author, text: String(comment).trim(), createdAt: now });
  const annotation = {
    id: store.newId(),
    seq,
    startOff,
    endOff,
    quote: para.slice(startOff, endOff),
    createdBy: author,
    fromHighlight: body.fromHighlight === true,
    createdAt: now,
    comments,
  };
  annotations.push(annotation);
  store.writeAnnotations(bookId, annotations);
  return { status: 200, json: { ok: true, annotation } };
}

function addComment(bookId, annoId, body) {
  const { author, text } = body || {};
  if (!["human", "ai"].includes(author)) return { status: 400, json: { error: "author must be human|ai" } };
  if (!text || !String(text).trim()) return { status: 400, json: { error: "text required" } };
  const annotations = store.readAnnotations(bookId);
  const annotation = annotations.find((a) => a.id === annoId);
  if (!annotation) return { status: 404, json: { error: "unknown annotation" } };
  const comment = { id: store.newId(), author, text: String(text).trim(), createdAt: new Date().toISOString() };
  annotation.comments.push(comment);
  store.writeAnnotations(bookId, annotations);
  return { status: 200, json: { ok: true, comment } };
}

function createBookmark(body) {
  const { bookId } = body || {};
  const manifest = store.readManifest(bookId);
  if (!manifest) return { status: 404, json: { error: "unknown book" } };
  const seq = Number(body.seq);
  if (!Number.isInteger(seq) || seq < 0 || seq >= manifest.paraCount) return { status: 400, json: { error: "bad seq" } };
  const bookmarks = store.readBookmarks(bookId);
  if (bookmarks.some((m) => m.seq === seq)) return { status: 409, json: { error: "bookmark exists" } };
  const ch = knowledgeLib && getBookView(bookId) ? getBookView(bookId).chapterOfSeq(seq) : manifest.chapters[0];
  const para = getBookView(bookId) ? getBookView(bookId).getPara(seq) : null;
  const bookmark = {
    id: store.newId(),
    seq,
    chapter: ch ? ch.idx : 0,
    chapterTitle: ch ? ch.title : "",
    excerpt: String(para ? para.text : "").slice(0, 40),
    createdAt: new Date().toISOString(),
  };
  bookmarks.push(bookmark);
  bookmarks.sort((a, b) => a.seq - b.seq);
  store.writeBookmarks(bookId, bookmarks);
  return { status: 200, json: { ok: true, bookmark } };
}

function deleteBookmark(bookId, markId) {
  const bookmarks = store.readBookmarks(bookId);
  const next = bookmarks.filter((m) => m.id !== markId);
  if (next.length === bookmarks.length) return { status: 404, json: { error: "unknown bookmark" } };
  store.writeBookmarks(bookId, next);
  return { status: 200, json: { ok: true } };
}

// ── HTTP 工具 ──

function send(res, status, json) {
  if (res.writableEnded) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(json));
}

function sendText(res, status, text, contentType) {
  if (res.writableEnded) return;
  res.writeHead(status, { "Content-Type": contentType || "text/plain; charset=utf-8" });
  res.end(text);
}

function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error("文件太大（上限50MB）"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on("data", (chunk) => {
      if (aborted) return;
      size += chunk.length;
      if (size > (req.url === "/api/builder" ? 64 * JSON_BODY_LIMIT : JSON_BODY_LIMIT)) {
        aborted = true;
        reject(Object.assign(new Error("request body too large"), { status: 413 }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (aborted) return;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return reject(Object.assign(new Error("body must be a JSON object"), { status: 400 }));
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error("bad json"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function serveStatic(res, absPath, { cacheControl = "no-cache", head = false } = {}) {
  fs.stat(absPath, (err, stat) => {
    if (err || !stat.isFile()) return send(res, 404, { error: "not found" });
    const type = MIME_TYPES[path.extname(absPath).toLowerCase()] || "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": type,
      "Content-Length": stat.size,
      "Cache-Control": cacheControl,
    });
    if (head) return res.end();
    fs.createReadStream(absPath).on("error", () => res.end()).pipe(res);
  });
}

// ── API 路由处理 ──

async function handleApi(req, res, url, p) {
  let m;

  if (req.method === "GET" && p === "/health") {
    return send(res, 200, {
      ok: true,
      service: "bookbud",
      version: require("./package.json").version,
      time: new Date().toISOString(),
      mode: llm.publicConfig().mode,
      pushEnabled: false,
    });
  }

  const consent = require("./lib/consent");
  if (p === "/api/consent") {
    if(req.method==="GET") return send(res,200,consent.status());
    if(req.method==="POST") {
      if(req.headers.origin && req.headers.origin!=="http://"+req.headers.host) return send(res,403,{error:"仅限本机"});
      return send(res,200,consent.set(await readBody(req)));
    }
  }
  if (req.method==="POST" && (p==="/api/chat" || p.endsWith("/ai-reply"))
      && llm.resolveConfig().mode==="live" && !consent.allowed())
    return send(res,403,{error:"请先同意云端上传协议"});
  if (req.method === "POST" && p === "/api/builder") {
    if (req.headers.origin && req.headers.origin !== "http://" + req.headers.host)
      return send(res, 403, { error: "仅限本机阅读器" });
    try {
      const body = await readBody(req);
      if (body.bookId && !/^[\w-]+$/.test(body.bookId)) throw Error("无效书籍");
      return send(res, 200, await require("./lib/builder").handle(body));
    } catch (err) { return send(res, err.status || 400, {error:err.message}); }
  }

  // ── 书库 ──
  if (req.method === "GET" && p === "/api/books") {
    const state = store.readState();
    const books = store.listBookIds().map((bookId) => {
      const manifest = store.readManifest(bookId);
      if (!manifest) return null;
      const bs = store.bookState(state, bookId);
      const view = getBookView(bookId);
      return {
        bookId,
        title: manifest.title,
        author: manifest.author,
        chapterCount: manifest.chapterCount,
        paraCount: manifest.paraCount,
        totalChars: manifest.totalChars,
        progressPct: pct(bs, manifest),
        furthestSeq: bs.furthestSeq,
        lastOpenedAt: bs.lastOpenedAt,
        lastPos: bs.lastPos,
        readingChapter: bs.lastPos && manifest.chapters[bs.lastPos.chapter] ? manifest.chapters[bs.lastPos.chapter].title : "",
        totalReadMs: bs.totalReadMs || 0,
        hasCover: Boolean(manifest.coverExt),
        annotationCount: store.readAnnotations(bookId).length,
        knowledge: store.readKnowledgeRaw(bookId).exists || require("./lib/builder").available(bookId),
        currentSeq: view ? view.getPara(Math.max(0, Math.min(manifest.paraCount - 1, Math.max(0, bs.furthestSeq)))) : null,
      };
    }).filter(Boolean);
    return send(res, 200, { books });
  }

  if (req.method === "GET" && (m = p.match(/^\/api\/book\/([\w-]+)$/))) {
    const manifest = store.readManifest(m[1]);
    if (!manifest) return send(res, 404, { error: "unknown book" });
    const state = store.readState();
    const bs = store.bookState(state, m[1]);
    return send(res, 200, {
      manifest,
      progressPct: pct(bs, manifest),
      furthestSeq: bs.furthestSeq,
      lastPos: bs.lastPos,
      lastOpenedAt: bs.lastOpenedAt,
      totalReadMs: bs.totalReadMs || 0,
      hasKnowledge: store.readKnowledgeRaw(m[1]).exists || require("./lib/builder").available(m[1]),
    });
  }

  if (req.method === "GET" && (m = p.match(/^\/api\/book\/([\w-]+)\/chapter\/(\d+)$/))) {
    const chapter = store.readChapter(m[1], m[2]);
    if (!chapter) return send(res, 404, { error: "unknown chapter" });
    return send(res, 200, chapter);
  }

  if (req.method === "GET" && (m = p.match(/^\/api\/cover\/([\w-]+)$/))) {
    const manifest = store.readManifest(m[1]);
    if (!manifest || !manifest.coverExt) return send(res, 404, { error: "no cover" });
    const file = path.join(store.bookDir(m[1]), `cover${manifest.coverExt}`);
    if (!fs.existsSync(file)) return send(res, 404, { error: "no cover file" });
    const type = manifest.coverExt === ".png" ? "image/png" : "image/jpeg";
    res.writeHead(200, { "Content-Type": type, "Cache-Control": "public, max-age=86400" });
    return fs.createReadStream(file).pipe(res);
  }

  if (req.method === "POST" && p === "/api/import") {
    try {
      const filename = decodeURIComponent(url.searchParams.get("filename") || "");
      const ext = path.extname(filename).toLowerCase();
      if (![".epub", ".txt"].includes(ext)) return send(res, 400, { error: "只支持 .epub 和 .txt" });
      const buffer = await readRawBody(req, IMPORT_MAX_BYTES);
      if (!buffer.length) return send(res, 400, { error: "empty file" });
      const parsed = ext === ".epub"
        ? parseEpub(buffer)
        : parseTxt(buffer, { fallbackTitle: path.basename(filename, ext) });
      const book = importParsed(parsed, {
        bookId: url.searchParams.get("id") || undefined,
        sourceFile: filename,
        allowOverwrite: false,
      });
      return send(res, 200, { ok: true, book });
    } catch (error) {
      return send(res, error.status || 400, { error: String(error?.message || error) });
    }
  }

  // ── 静默心跳（0 Token）──
  if (req.method === "POST" && p === "/api/beat") {
    const out = handleBeat(await readBody(req));
    return send(res, out.status, out.json);
  }

  // ── 全局健康检查（/api 与根路径均可访问）──
  if (req.method === "GET" && (p === "/api/health" || p === "/health")) {
    return send(res, 200, {
      ok: true,
      service: "bookbud",
      version: require("./package.json").version,
      time: new Date().toISOString(),
      mode: llm.publicConfig().mode,
      pushEnabled: false,
    });
  }

  // ── 批注 / 书签 ──
  if (req.method === "GET" && (m = p.match(/^\/api\/annotations\/([\w-]+)$/))) {
    return send(res, 200, {
      annotations: store.readAnnotations(m[1]),
      friendHighlights: highlightsLib.listCachedHighlights(m[1]),
    });
  }
  if (req.method === "POST" && p === "/api/annotations") {
    const out = createAnnotation(await readBody(req));
    return send(res, out.status, out.json);
  }
  if (req.method === "POST" && (m = p.match(/^\/api\/annotations\/([\w-]+)\/([\w-]+)\/comment$/))) {
    const out = addComment(m[1], m[2], await readBody(req));
    return send(res, out.status, out.json);
  }
  // 批注聊天：AI 书友针对这段划词原文 + 批注上下文回复一条防剧透评论（复用 seq <= cursorSeq 硬门禁 + 黑名单哨兵 + 当前人格）
  if (req.method === "POST" && (m = p.match(/^\/api\/annotations\/([\w-]+)\/([\w-]+)\/ai-reply$/))) {
    try {
      const body = await readBody(req);
      const out = await chatLib.annotationAiReply({
        bookId: m[1],
        annoId: m[2],
        cursorSeq: body.cursorSeq,
        currentSeq: body.currentSeq,
        message: body.message,
      });
      return send(res, 200, out);
    } catch (error) {
      return send(res, error.status || 500, { error: String(error?.message || error) });
    }
  }
  if (req.method === "GET" && (m = p.match(/^\/api\/bookmarks\/([\w-]+)$/))) {
    return send(res, 200, { bookmarks: store.readBookmarks(m[1]) });
  }
  if (req.method === "POST" && p === "/api/bookmarks") {
    const out = createBookmark(await readBody(req));
    return send(res, out.status, out.json);
  }
  if (req.method === "DELETE" && (m = p.match(/^\/api\/bookmarks\/([\w-]+)\/([\w-]+)$/))) {
    const out = deleteBookmark(m[1], m[2]);
    return send(res, out.status, out.json);
  }

  // ── LLM 配置（UI 本地配置优先于 .env）──
  if (req.method === "GET" && p === "/api/llm-config") {
    return send(res, 200, llm.publicConfig());
  }
  if (req.method === "POST" && p === "/api/llm-config/models") {
    try {
      const models = await llm.listRemoteModels(await readBody(req));
      return send(res, 200, { ok: true, models });
    } catch (error) {
      return send(res, 200, { ok: false, error: error.message });
    }
  }
  // 测试连接：直接用当前保存配置或请求体临时传入的 { baseUrl, apiKey, model } 发一条极简探针
  if (req.method === "POST" && p === "/api/llm-config/test") {
    try {
      const body = await readBody(req);
      const out = await llm.testConnection(body);
      return send(res, 200, out);
    } catch (error) {
      return send(res, 200, { ok: false, error: String(error?.message || error) });
    }
  }

  // ── AI 书友人格（预置 default / old_bookworm + 导入 / 切换 / 删除）──
  if (req.method === "GET" && p === "/api/personas") {
    try {
      const out = personasLib.listPersonas();
      return send(res, 200, { ok: true, activeId: out.activeId, personas: out.personas });
    } catch (error) {
      return send(res, error.status || 500, { error: String(error?.message || error) });
    }
  }
  if (req.method === "POST" && p === "/api/personas/import") {
    try {
      const body = await readBody(req);
      const content = typeof body.content === "string" ? body.content : "";
      if (!content.trim()) return send(res, 400, { error: "content required" });
      const name = typeof body.name === "string" ? body.name : undefined;
      const out = personasLib.importPersona({ name, content, activate: body.activate !== false });
      const listed = personasLib.listPersonas();
      return send(res, 200, {
        ok: true,
        activeId: listed.activeId,
        persona: out.persona,
        personas: listed.personas,
      });
    } catch (error) {
      return send(res, error.status || 400, { error: String(error?.message || error) });
    }
  }
  if (req.method === "POST" && p === "/api/personas/activate") {
    try {
      const body = await readBody(req);
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) return send(res, 400, { error: "id required" });
      const out = personasLib.activatePersona(id);
      const listed = personasLib.listPersonas();
      return send(res, 200, { ok: true, activeId: listed.activeId, persona: out.persona, personas: listed.personas });
    } catch (error) {
      return send(res, error.status || 400, { error: String(error?.message || error) });
    }
  }
  if (req.method === "DELETE" && (m = p.match(/^\/api\/personas\/([\w-]+)$/))) {
    try {
      const out = personasLib.deletePersona(m[1]);
      const listed = personasLib.listPersonas();
      return send(res, 200, { ok: true, deletedId: out.deletedId, activeId: listed.activeId, personas: listed.personas });
    } catch (error) {
      return send(res, error.status || 400, { error: String(error?.message || error) });
    }
  }
  if (req.method === "POST" && p === "/api/llm-config") {
    try {
      const body = await readBody(req);
      const oldUrl=llm.resolveConfig().baseUrl;
      const saved = llm.saveConfig(body);
      if(oldUrl!==saved.baseUrl || !saved.hasApiKey) consent.set({accepted:false});
      return send(res, 200, saved);
    } catch (error) {
      return send(res, error.status || 400, { error: String(error?.message || error) });
    }
  }

  // ── 知识图谱与伏笔（按 cursorSeq 严格过滤）──
  if (req.method === "GET" && (m = p.match(/^\/api\/knowledge\/([\w-]+)$/))) {
    const bookId = m[1];
    const manifest = store.readManifest(bookId);
    if (!manifest) return send(res, 404, { error: "unknown book" });
    const rawCursor = url.searchParams.get("cursorSeq");
    let cursor;
    if (rawCursor !== null && rawCursor !== "") {
      const n = Number(rawCursor);
      if (!Number.isFinite(n)) return send(res, 400, { error: "cursorSeq must be a number" });
      cursor = clampCursorSafe(n, manifest);
    } else {
      cursor = knowledgeLib.resolveCursor(bookId, undefined, manifest);
    }
    const raw = store.readKnowledgeRaw(bookId);
    const filtered = knowledgeLib.filterKnowledge(bookId, cursor, raw);
    return send(res, 200, {
      ok: true,
      bookId,
      title: manifest.title,
      paraCount: manifest.paraCount,
      cursorSeq: filtered.cursorSeq,
      entities: filtered.entities,
      relations: filtered.relations,
      events: filtered.events,
      stats: filtered.stats,
    });
  }

  // ── AI 伴读对话 ──
  if (req.method === "GET" && (m = p.match(/^\/api\/chat\/([\w-]+)$/))) {
    const bookId = m[1];
    if (!store.readManifest(bookId)) return send(res, 404, { error: "unknown book" });
    const view = getBookView(bookId);
    const messages = store.readChat(bookId).map(m => {
      if (m.role !== "assistant" || !Number.isInteger(m.cursorSeq) || !/seq/i.test(m.content)) return m;
      const content = chatLib.restoreReferences(m.content, view, m.cursorSeq);
      if (content === m.content) return m;
      return { ...m, content, citations: chatLib.parseCitations(content, view, m.cursorSeq) };
    });
    return send(res, 200, { ok: true, bookId, messages });
  }

  if (req.method === "DELETE" && (m = p.match(/^\/api\/chat\/([\w-]+)$/))) {
    const bookId = m[1];
    if (!store.readManifest(bookId)) return send(res, 404, { error: "unknown book" });
    const removed = store.clearChat(bookId);
    return send(res, 200, { ok: true, bookId, removed });
  }

  if (req.method === "POST" && p === "/api/chat") {
    const body = await readBody(req);
    const bookId = body.bookId;
    if (!bookId || typeof bookId !== "string") return send(res, 400, { error: "bookId required" });
    if (!store.readManifest(bookId)) return send(res, 404, { error: "unknown book" });
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (!message) return send(res, 400, { error: "message required" });
    if (message.length > 2000) return send(res, 400, { error: "message 过长（上限 2000 字）" });
    try {
      const result = await chatLib.chatWithAblation({
        bookId,
        message,
        cursorSeq: body.cursorSeq,
        currentSeq: body.currentSeq,
        ablationMode: body.ablationMode,
        persist: body.persist !== false,
      });
      return send(res, 200, result);
    } catch (error) {
      return send(res, error.status || 500, { error: String(error?.message || error) });
    }
  }

  // ── 单章高能段评 ──
  if (req.method === "POST" && p === "/api/highlights") {
    const body = await readBody(req);
    const bookId = body.bookId;
    if (!bookId || typeof bookId !== "string") return send(res, 400, { error: "bookId required" });
    if (!store.readManifest(bookId)) return send(res, 404, { error: "unknown book" });
    try {
      const result = await highlightsLib.scanChapterHighlights({
        bookId,
        chapterIdx: body.chapterIdx,
        cursorSeq: body.cursorSeq,
        force: body.force === true,
        // 默认禁止上传云端：只有前端明确确认本书已启用 AI（BBManager.allowed()）才允许 Live。
        allowCloud: body.allowCloud === true,
      });
      return send(res, 200, result);
    } catch (error) {
      return send(res, error.status || 500, { error: String(error?.message || error) });
    }
  }

  // ── Token 指标统计与导出 ──
  if (req.method === "GET" && p === "/api/metrics/tokens") {
    const format = String(url.searchParams.get("format") || "json").toLowerCase();
    if (format === "csv") {
      const csv = metricsLib.exportTokensCsv();
      res.writeHead(200, {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="bookbud-token-metrics.csv"',
        "Cache-Control": "no-store",
      });
      return res.end(csv);
    }
    if (format !== "json") return send(res, 400, { error: "format 只支持 json / csv" });
    return send(res, 200, metricsLib.summarizeTokens());
  }

  // ── 可选：拦截日志查询（成员 D 排查） ──
  if (req.method === "GET" && p === "/api/metrics/interceptions") {
    return send(res, 200, { ok: true, records: metricsLib.readInterceptions() });
  }

  // ── 兼容旧 /api/gate 读取（只读、按 furthestSeq 门禁） ──
  if (req.method === "GET" && (m = p.match(/^\/api\/gate\/([\w-]+)$/))) {
    const manifest = store.readManifest(m[1]);
    if (!manifest) return send(res, 404, { error: "unknown book" });
    const state = store.readState();
    const bs = store.bookState(state, m[1]);
    return send(res, 200, {
      bookId: m[1],
      title: manifest.title,
      furthestSeq: bs.furthestSeq,
      progressPct: pct(bs, manifest),
      unlockedChapters: manifest.chapters.filter((ch) => ch.baseSeq <= bs.furthestSeq),
    });
  }

  return send(res, 404, { error: "not found" });
}

// ── 静态资源 ──

function handleStatic(req, res, url, p) {
  const method = req.method;
  if (method !== "GET" && method !== "HEAD") return false;
  const head = method === "HEAD";

  if (p === "/" || p === "") {
    res.writeHead(302, { Location: "/reading/" });
    res.end();
    return true;
  }
  if (p === "/reading" || p === "/reading/") {
    serveStatic(res, path.join(WEB_DIR, "reader.html"), { head });
    return true;
  }
  if (p.startsWith("/reading/")) {
    const rel = path.normalize(decodeURIComponent(p.slice("/reading/".length)));
    const abs = path.join(WEB_DIR, rel);
    if (!abs.startsWith(WEB_DIR)) {
      send(res, 403, { error: "forbidden" });
      return true;
    }
    serveStatic(res, abs, { head });
    return true;
  }
  if (p.startsWith("/web/")) {
    const rel = path.normalize(decodeURIComponent(p.slice("/web/".length)));
    const abs = path.join(WEB_DIR, rel);
    if (!abs.startsWith(WEB_DIR)) {
      send(res, 403, { error: "forbidden" });
      return true;
    }
    serveStatic(res, abs, { head });
    return true;
  }
  if (p.startsWith("/vendor/")) {
    const rel = path.normalize(decodeURIComponent(p.slice("/vendor/".length)));
    const abs = path.join(VENDOR_DIR, rel);
    if (!abs.startsWith(VENDOR_DIR)) {
      send(res, 403, { error: "forbidden" });
      return true;
    }
    serveStatic(res, abs, { cacheControl: "public, max-age=86400", head });
    return true;
  }
  if (p === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return true;
  }
  return false;
}

// ── 创建服务（导出 startServer 供 Electron 进程内拉起或测试）──

function createServer() {
  return http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, "http://localhost");
    } catch {
      return send(res, 400, { error: "bad url" });
    }
    if (process.env.BOOKBUD_RELEASE && (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host||"") ||
        (req.headers.origin && req.headers.origin!=="http://"+req.headers.host)))
      return send(res,403,{error:"仅限本机阅读器"});
    const p = url.pathname;

    try {
      if (p.startsWith("/api/") || p === "/health") {
        await handleApi(req, res, url, p);
        return;
      }
      if (handleStatic(req, res, url, p)) return;
      return send(res, 404, { error: "not found" });
    } catch (error) {
      if (res.writableEnded) return;
      return send(res, error.status || 500, { error: String(error?.message || error) });
    }
  });
}

function startServer(options = {}) {
  const port = Number(options.port ?? process.env.READING_PORT ?? DEFAULT_PORT);
  const host = options.host || "127.0.0.1";
  const server = createServer();
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      const address = server.address();
      const actualPort = address && typeof address === "object" ? address.port : port;
      const instance = {
        server,
        port: actualPort,
        host,
        url: `http://${host}:${actualPort}`,
        close: () => new Promise((done) => {
          try {
            server.close(() => done());
          } catch {
            done();
          }
          // 强制断开 keep-alive 连接，避免关闭时挂起
          if (typeof server.closeAllConnections === "function") {
            try { server.closeAllConnections(); } catch { /* ignore */ }
          }
        }),
      };
      if (options.quiet !== true) {
        console.log(`[bookbud] listening on http://${host}:${actualPort} (reader: /reading/)`);
      }
      resolve(instance);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

if (require.main === module) {
  startServer().catch((error) => {
    console.error("[bookbud] failed to start:", error && error.message ? error.message : error);
    process.exitCode = 1;
  });
  process.on("uncaughtException", (error) => console.error("[bookbud] uncaughtException", error));
  process.on("unhandledRejection", (error) => console.error("[bookbud] unhandledRejection", error));
}

module.exports = { startServer, createServer, handleBeat, TOKEN_LIMIT };
