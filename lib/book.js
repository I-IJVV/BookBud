// 书籍视图：按需加载章节并缓存，提供 seq ↔ 章节/段落 映射
const store = require("./store");

function chapterOfSeq(manifest, seq) {
  if (!manifest || !Array.isArray(manifest.chapters) || !manifest.chapters.length) return null;
  let lo = 0, hi = manifest.chapters.length;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (manifest.chapters[mid].baseSeq <= seq) lo = mid;
    else hi = mid;
  }
  return manifest.chapters[lo];
}

function createBookView(bookId) {
  const manifest = store.readManifest(bookId);
  if (!manifest) return null;
  const cache = new Map();

  function loadChapter(idx) {
    const chapter = cache.has(idx) ? cache.get(idx) : store.readChapter(bookId, idx);
    cache.delete(idx);
    cache.set(idx, chapter);
    if (cache.size > 48) cache.delete(cache.keys().next().value);
    return chapter;
  }

  function getPara(seq) {
    if (!Number.isInteger(seq) || seq < 0 || seq >= manifest.paraCount) return null;
    const ch = chapterOfSeq(manifest, seq);
    if (!ch) return null;
    const chapter = loadChapter(ch.idx);
    const raw = chapter && Array.isArray(chapter.paragraphs) ? chapter.paragraphs[seq - ch.baseSeq] : "";
    return { seq, ch: ch.idx, chapterTitle: ch.title, text: typeof raw === "string" ? raw : "" };
  }

  function getRange(from, to) {
    const out = [];
    const a = Math.max(0, Math.floor(Number(from) || 0));
    const b = Math.min(manifest.paraCount - 1, Math.floor(Number(to)));
    for (let seq = a; seq <= b; seq += 1) {
      const para = getPara(seq);
      if (para) out.push(para);
    }
    return out;
  }

  return {
    bookId,
    manifest,
    chapterOfSeq: (seq) => chapterOfSeq(manifest, seq),
    loadChapter,
    getPara,
    getRange,
  };
}

// 模块级缓存：同一本书（以 importedAt 区分版本）复用已加载章节，避免每次请求重复读盘
const viewCache = new Map();

function getBookView(bookId) {
  const manifest = store.readManifest(bookId);
  if (!manifest) return null;
  const existing = viewCache.get(bookId);
  if (existing && existing.manifest && existing.manifest.importedAt === manifest.importedAt) return existing;
  const view = createBookView(bookId);
  if (view) {
    if (viewCache.size >= 4) viewCache.delete(viewCache.keys().next().value);
    viewCache.set(bookId, view);
  }
  return view;
}

module.exports = { chapterOfSeq, createBookView, getBookView };
