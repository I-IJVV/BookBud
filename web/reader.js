/* BookBud 纸感伴读阅读器（免打包原生 JS）：
 * 书架 / 分页阅读 / 双色划线批注 / 书签 / 目录 / 纸感主题
 * + 顶部「当前认知进度锁」滑块（自动跟随 / 手动锁定演示）
 * + 右侧分屏面板：AI 书友伴读（多轮防剧透问答 + 引用跳转） / 动态人物关系图谱 + 伏笔列表
 * + 自动后台高能段评气泡（点击仅弹短评浮层，不联动聊天窗）
 * 注意：聊天 UI 绝不渲染任何拦截类徽章或提示条，保持读者沉浸体验。
 */
(function () {
  "use strict";

  var API = "/api";
  var $ = function (id) { return document.getElementById(id); };

  var reader = $("reader");
  var rFlow = $("r-flow");
  var rViewport = $("r-viewport");
  var rFoot = $("r-foot");
  var rTitle = $("r-title");
  var overlayBook = $("overlay-book");
  var sheet = $("sheet");
  var sheetMask = $("sheet-mask");
  var toastEl = $("toast");

  var R = {
    books: [],
    book: null,
    manifest: null,
    chapters: {},
    annos: [],
    friendHighlights: [],
    marks: [],
    ch: 0,
    page: 0,
    pages: 1,
    paraPages: [],
    step: 0,
    beatTimer: null,
    sessionOpen: false,
    selStart: null,
    selEnd: null,
    previewPara: null,
    pendingSel: null,
    filter: "all",
    sort: "time",
    panelMode: "annos",
    sheetMode: null,
    detailAnno: null,
    // 认知进度锁
    cursorSeq: 0,
    furthestSeq: -1,
    lockMode: "auto", // auto | manual
    // 知识图谱 / 伏笔缓存（按 cursorSeq）
    knowledge: { entities: [], relations: [], events: [], cursorSeq: 0, stats: {} },
    selectedEntityId: null,
    graph: null,
    // 高能段评
    highlights: {}, // chapterIdx -> [{seq, level, comment, tag}]
    highlightsLoading: {},
    hlPopSeq: null,
    hlPopAnnoId: null,
    hlSending: false,
    hlAiSending: false,
    hlHoverTimer: null,
    hlHideTimer: null,
    hlPinned: false,
    // 从书友随评跳转到原文时，程序化滚动产生的 scroll 事件不得立即收起目标浮层
    suppressHlScrollHide: false,
    hlScrollGuardTimer: null,
    // 批注浮层（鼠标移入 .seg / .bub 直接弹出；内嵌批注聊天）
    annoPopId: null,
    annoHoverTimer: null,
    annoHideTimer: null,
    annoPinned: false,
    annoSending: false,
    annoAiSending: false,
    // 右下角「回到当前进度」定位按钮（网易云音乐风格）
    returnPos: null,
    // 顶部/底部功能栏统一显隐：热区靠近显示 + 点击中间统一切换
    topHideTimer: null,
    bottomHideTimer: null,
    barHoverTop: false,
    barHoverBottom: false,
    sliderDragging: false,
    // 聊天
    chatMessages: [],
    chatSending: false,
    llmConfig: null,
    // AI 书友人格
    personas: [],
    activePersonaId: "",
    // 其它
    resizing: false,
  };

  /* ── 阅读设置（本地记忆）── */
  var SET_KEY = "bookbud-settings-v1";
  var settings = Object.assign(
    { fontSize: 17, lineHeight: 1.95, theme: "warm", sideWidth: 392, readingMode: "paged" },
    (function () { try { return JSON.parse(localStorage.getItem(SET_KEY)) || {}; } catch (e) { return {}; } })()
  );
  if (settings.readingMode !== "scroll" && settings.readingMode !== "paged") settings.readingMode = "paged";
  function saveSettings() { try { localStorage.setItem(SET_KEY, JSON.stringify(settings)); } catch (e) { /* ignore */ } }

  function isScrollMode() { return settings.readingMode === "scroll"; }

  function applyReadingMode() {
    var scroll = isScrollMode();
    reader.classList.toggle("mode-scroll", scroll);
    document.querySelectorAll("#mode-choices .mode-choice").forEach(function (el) {
      el.classList.toggle("on", el.dataset.mode === settings.readingMode);
    });
  }

  function applyTheme() {
    var theme = settings.theme || "warm";
    document.documentElement.dataset.theme = theme;
    document.querySelectorAll("#theme-choices .theme-choice").forEach(function (el) {
      el.classList.toggle("on", el.dataset.theme === theme);
    });
    if (R.graph) R.graph.setTheme(theme);
  }

  function applyTypography() {
    rFlow.style.fontSize = settings.fontSize + "px";
    rFlow.style.lineHeight = String(settings.lineHeight);
    var fsVal = $("fs-val"); if (fsVal) fsVal.textContent = settings.fontSize;
    var lhVal = $("lh-val"); if (lhVal) lhVal.textContent = Number(settings.lineHeight).toFixed(1);
  }

  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(toastEl._t);
    toastEl._t = setTimeout(function () { toastEl.classList.remove("show"); }, 1900);
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  // 长篇小说（如 24 万段）读到第 2 章时 seq/paraCount ≈ 0.0003，统一走 fmtProgressPct 保留小数位，
  // 避免四舍五入成「0%」看起来像整本没动。
  function fmtProgressPct(ratio) {
    var raw = Math.max(0, Math.min(1, Number(ratio) || 0)) * 100;
    if (raw <= 0) return "0%";
    if (raw < 1) return (Math.round(raw * 100) / 100) + "%";
    if (raw < 10) return (Math.round(raw * 10) / 10) + "%";
    return (Math.round(raw * 10) / 10) + "%";
  }
  // 统一把整数百分比/小数百分比转成展示文案（服务端 progressPct 已保留小数）
  function fmtPctValue(v) {
    var n = Number(v);
    if (!isFinite(n) || n <= 0) return "0%";
    return String(Math.round(n * 100) / 100) + "%";
  }

  function fmtTime(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    var p = function (n) { return String(n).padStart(2, "0"); };
    return p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
  }

  function fmtDur(ms) {
    var minutes = Math.round((ms || 0) / 60000);
    if (minutes < 60) return minutes + "分钟";
    return Math.floor(minutes / 60) + "小时" + (minutes % 60) + "分";
  }

  async function apiGet(path) {
    var r = await fetch(API + path);
    var json = await r.json().catch(function () { return {}; });
    if (!r.ok) throw new Error(json.error || ("HTTP " + r.status));
    return json;
  }
  async function apiPost(path, body, opts) {
    var r = await fetch(API + path, Object.assign({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    }, opts || {}));
    var json = await r.json().catch(function () { return {}; });
    if (!r.ok) throw new Error(json.error || ("HTTP " + r.status));
    return json;
  }
  async function apiDelete(path) {
    var r = await fetch(API + path, { method: "DELETE" });
    var json = await r.json().catch(function () { return {}; });
    if (!r.ok) throw new Error(json.error || ("HTTP " + r.status));
    return json;
  }

  // Live 请求失败降级 Mock 时，明确把具体报错透出到 #chat-status 与 Toast，绝不悄悄用 Mock 敷衍用户
  function notifyLlmError(llmError) {
    var msg = String(llmError || "").trim();
    if (!msg) return;
    var line = "Live 请求失败，已暂退 Mock：" + msg + "（请检查 ⚙ 设置中的 Model / Base URL）";
    var st = $("chat-status");
    if (st) {
      st.textContent = line;
      st.classList.add("err");
    }
    toast(line);
  }

  function coverUrl(book) {
    return book && book.hasCover ? API + "/cover/" + encodeURIComponent(book.bookId) : "";
  }

  /* ══════════ 书架 ══════════ */

  async function loadShelf() {
    var grid = $("shelf-grid");
    try {
      var res = await apiGet("/books");
      R.books = res.books || [];
      if (!R.books.length) {
        grid.innerHTML = '<div class="empty-tip">书架空空，点右上角「＋ 导入」加入一本 EPUB / TXT</div>';
        return;
      }
      grid.innerHTML = R.books.map(function (b) {
        var cover = coverUrl(b);
        var coverHtml = cover
          ? '<img src="' + esc(cover) + '" alt="" onerror="this.style.visibility=\'hidden\'">'
          : '<div class="cover-ph"></div>';
        return '<div class="book-card" data-book-id="' + esc(b.bookId) + '">' + coverHtml +
          '<div><div class="t">' + esc(b.title) + '</div>' +
          '<div class="m">' + esc(b.author) + ' · ' + b.chapterCount + '章' + (b.knowledge ? '<span class="badge-soft">已配知识库</span>' : '') + '<br>' +
          '已读 ' + (b.progressPct || 0) + '% · 划批 ' + (b.annotationCount || 0) + ' 条' +
          (b.lastPos ? '<br>上次停在第 ' + ((b.lastPos.chapter || 0) + 1) + ' 章' : '') +
          (b.totalReadMs ? '<br>累计 ' + fmtDur(b.totalReadMs) : '') +
          '</div></div><button class="book-more" title="书籍详情、目录与我的批注" aria-label="书籍详情、目录与我的批注">⋯</button></div>';
      }).join("");
    } catch (e) {
      grid.innerHTML = '<div class="empty-tip">加载失败：' + esc(e.message) + '</div>';
    }
  }

  $("shelf-grid").addEventListener("click", function (e) {
    var card = e.target.closest(".book-card");
    if (card) openBookPanel(card.dataset.bookId, !e.target.closest(".book-more"));
  });

  $("imp-btn").addEventListener("click", function () { $("imp-file").click(); });
  $("imp-file").addEventListener("change", async function (e) {
    var file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    toast("《" + file.name + "》导入中…");
    try {
      var r = await fetch(API + "/import?filename=" + encodeURIComponent(file.name), { method: "POST", body: file });
      var json = await r.json().catch(function () { return {}; });
      if (!r.ok) throw new Error(json.error || r.status);
      toast("《" + json.book.title + "》导入好了，共" + json.book.chapterCount + "章");
      loadShelf();

    } catch (err) {
      toast("导入失败：" + err.message);
    }
  });

  /* ══════════ 书籍面板 ══════════ */

  var selMenuEl = $("sel-menu");

  // 切换书籍 / 重新打开书籍时必须彻底重置上一本书的全部内存状态：
  // 随评缓存、进度锁、知识图谱、返回定位、选中实体与各类浮层，绝不允许上一本书的 seq 14 随评串到下一本书的 seq 14 上。
  function resetBookState() {
    knowledgeReqId++;
    R.highlights = {};
    R.highlightsLoading = {};
    R.furthestSeq = -1;
    R.cursorSeq = 0;
    R.lockMode = "auto";
    R.returnPos = null;
    R.selectedEntityId = null;
    R.knowledge = { entities: [], relations: [], events: [], cursorSeq: 0, stats: {} };
    R.hlPopSeq = null;
    R.hlPopAnnoId = null;
    R.hlPinned = false;
    R.suppressHlScrollHide = false;
    if (R.hlScrollGuardTimer) { clearTimeout(R.hlScrollGuardTimer); R.hlScrollGuardTimer = null; }
    if (R.hlHoverTimer) { clearTimeout(R.hlHoverTimer); R.hlHoverTimer = null; }
    if (R.hlHideTimer) { clearTimeout(R.hlHideTimer); R.hlHideTimer = null; }
    R.annoPopId = null;
    R.annoPinned = false;
    if (R.annoHoverTimer) { clearTimeout(R.annoHoverTimer); R.annoHoverTimer = null; }
    if (R.annoHideTimer) { clearTimeout(R.annoHideTimer); R.annoHideTimer = null; }
    R.pendingSel = null;
    R.chatMessages = [];
    R.page = 0;
    R.pages = 1;
    R.paraPages = [];
    var hlPop = $("hl-pop"); if (hlPop) hlPop.classList.remove("open");
    var annoPop = $("anno-pop"); if (annoPop) annoPop.classList.remove("open");
    if (selMenuEl) selMenuEl.classList.remove("open");
    hideReturnPosBtn();
    // 立即清空图谱/伏笔区，避免残留上一本书的人物与提示
    window.atlasView?.renderClues(R.knowledge);
    var fsl = $("fs-list"); if (fsl) fsl.innerHTML = "";
    var fsc = $("fs-count"); if (fsc) fsc.textContent = "";
    if (R.graph) R.graph.update(R.knowledge);
    renderEntityCard(null);
  }

  async function openBookPanel(bookId, resume) {
    var book = R.books.find(function (b) { return b.bookId === bookId; });
    if (!book) { await loadShelf(); book = R.books.find(function (b) { return b.bookId === bookId; }); }
    if (!book) return;
    // 切换书籍：先彻底重置上一本书的内存状态（随评 / 进度 / 图谱 / 浮层），再加载新书详情
    resetBookState();
    R.book = book;
    R.chapters = {};
    R.annos = [];
    R.friendHighlights = [];
    R.marks = [];
    R.manifest = null;
    renderAnnoPane();
    updateCursorUi();
    $("bk-cover").src = coverUrl(book);
    $("bk-title").textContent = book.title;
    refreshBookMeta();
    R.panelMode = "annos";
    if (!resume) overlayBook.classList.add("open");
    try {
      var results = await Promise.all([
        apiGet("/book/" + bookId),
        apiGet("/annotations/" + bookId),
        apiGet("/bookmarks/" + bookId),
      ]);
      if (R.book !== book) return;
      var detail = results[0], annos = results[1], marks = results[2];
      R.manifest = detail.manifest;
      R.marks = marks.bookmarks || [];
      R.book.lastPos = detail.lastPos;
      R.book.progressPct = detail.progressPct;
      R.book.furthestSeq = detail.furthestSeq;
      R.book.lastOpenedAt = detail.lastOpenedAt;
      R.book.totalReadMs = detail.totalReadMs;
      R.annos = annos.annotations || [];
      applyFriendHighlights(annos.friendHighlights || []);
      if (resume) return continueReading();
      refreshBookMeta();
      renderBookList();
    } catch (e) {
      toast("加载失败：" + e.message);
    }
  }

  function refreshBookMeta() {
    var b = R.book;
    if (!b) return;
    $("bk-meta").innerHTML = esc(b.author) + " · 已读 " + (b.progressPct || 0) + "%" +
      (b.totalReadMs ? " · 共读 " + fmtDur(b.totalReadMs) : "") +
      (b.lastOpenedAt ? "<br>上次翻开 " + fmtTime(b.lastOpenedAt) : "<br>还没翻开过");
  }

  function annoLastAt(a) {
    return a.comments && a.comments.length ? a.comments[a.comments.length - 1].createdAt : (a.createdAt || "");
  }

  function friendCap() {
    var bookFurthest = R.book && Number.isInteger(R.book.furthestSeq) ? R.book.furthestSeq : null;
    if (!reader.classList.contains("open")) return bookFurthest == null ? Infinity : bookFurthest;
    var m = window.BBManager;
    if (!m || typeof m.mode !== "function") return Math.max(R.furthestSeq, R.cursorSeq);
    if (m.mode() === "off") return Infinity;
    var f = typeof m.furthest === "function" ? m.furthest() : R.furthestSeq;
    if (!Number.isFinite(f)) f = R.furthestSeq;
    // 批注是已读记录，临时回看不改变已读上限。
    return f;
  }

  function applyFriendHighlights(list) {
    R.friendHighlights = Array.isArray(list) ? list.slice() : [];
    renderAnnoPane();
    if (overlayBook.classList.contains("open")) renderBookList();
  }

  function collectFriendHighlights() {
    var map = new Map();
    function add(h, fallbackChapter) {
      if (!h) return;
      var seq = Number(h.seq);
      if (!Number.isInteger(seq) || seq < 0) return;
      var quote = String(h.quote || "").trim();
      var comment = String(h.comment || "").trim();
      if (!quote || !comment) return;
      var startOff = Number(h.startOff), endOff = Number(h.endOff);
      if (!Number.isInteger(startOff) || startOff < 0) startOff = 0;
      if (!Number.isInteger(endOff) || endOff <= startOff) endOff = startOff + quote.length;
      var chapterIdx = Number(h.chapterIdx);
      if (!Number.isInteger(chapterIdx)) chapterIdx = Number(h.ch);
      if (!Number.isInteger(chapterIdx)) chapterIdx = Number(fallbackChapter);
      if (!Number.isInteger(chapterIdx)) {
        var ch = seqToChapter(seq);
        chapterIdx = ch ? ch.idx : 0;
      }
      var key = chapterIdx + ":" + seq + ":" + startOff + ":" + endOff;
      if (map.has(key)) return;
      var unlock = Number(h.unlockSeq);
      if (!Number.isInteger(unlock)) unlock = seq;
      map.set(key, {
        id: "hl_" + chapterIdx + "_" + seq + "_" + startOff + "_" + endOff,
        chapterIdx: chapterIdx,
        seq: seq,
        startOff: startOff,
        endOff: endOff,
        quote: quote,
        comment: comment,
        tag: String(h.tag || "书友随评").trim() || "书友随评",
        level: [1, 2, 3].indexOf(Number(h.level)) >= 0 ? Number(h.level) : 1,
        unlockSeq: unlock,
        createdAt: typeof h.createdAt === "string" ? h.createdAt : (typeof h.generatedAt === "string" ? h.generatedAt : "")
      });
    }
    (R.friendHighlights || []).forEach(function (h) { add(h, h.chapterIdx); });
    Object.keys(R.highlights || {}).forEach(function (k) {
      var list = R.highlights[k];
      if (Array.isArray(list)) list.forEach(function (h) { add(h, Number(k)); });
    });
    var cap = friendCap();
    return Array.from(map.values()).filter(function (h) { return h.seq <= cap; });
  }

  function friendAnnoFromHighlight(h) {
    return {
      id: h.id,
      virtualHighlight: true,
      createdBy: "ai",
      fromHighlight: true,
      seq: h.seq,
      startOff: h.startOff,
      endOff: h.endOff,
      quote: h.quote,
      tag: h.tag,
      level: h.level,
      chapterIdx: h.chapterIdx,
      createdAt: h.createdAt,
      comments: [{ id: h.id + "_c", author: "ai", text: h.comment, createdAt: h.createdAt }]
    };
  }

  function sameHighlightAnno(a, h) {
    if (!a || !a.fromHighlight || Number(a.seq) !== Number(h.seq)) return false;
    var as = Number(a.startOff), ae = Number(a.endOff);
    if (!Number.isInteger(as) || !Number.isInteger(ae)) return true;
    return as < h.endOff && ae > h.startOff;
  }

  function isFriendAnno(a) {
    return Boolean(a && (a.createdBy === "ai" || a.virtualHighlight || a.fromHighlight));
  }

  function allDisplayAnnos() {
    var real = R.annos || [];
    var virtuals = collectFriendHighlights()
      .filter(function (h) { return !real.some(function (a) { return sameHighlightAnno(a, h); }); })
      .map(friendAnnoFromHighlight);
    return real.concat(virtuals);
  }

  function filteredDisplayAnnos(all) {
    var list = (all || []).slice();
    if (R.filter === "human") list = list.filter(function (a) { return a.createdBy === "human"; });
    else if (R.filter === "ai") list = list.filter(isFriendAnno);
    if (R.sort === "time") list.sort(function (a, b) { return String(annoLastAt(b) || "").localeCompare(String(annoLastAt(a) || "")); });
    else list.sort(function (a, b) { return Number(a.seq) - Number(b.seq) || Number(a.startOff) - Number(b.startOff); });
    return list;
  }

  function annoEmptyText(every) {
    if (!every.length) return "还没有批注或书友随评：正文划选文字后右键「批注」，或阅读时生成书友随评";
    if (R.filter === "ai") return "当前进度还没有书友批注";
    if (R.filter === "human") return "还没有我的批注，在正文中划选文字后右键选择「批注」";
    return "这个筛选下还没有批注";
  }

  function annoItemHtml(a) {
    if (a.virtualHighlight) {
      return '<div class="anno-item friend-highlight" data-kind="highlight" data-id="' + esc(a.id) + '">' +
        '<div class="anno-quote">' + esc(a.quote) + '</div>' +
        '<div class="anno-friend-comment">' + esc(a.comments && a.comments[0] ? a.comments[0].text : "") + '</div>' +
        '<div class="anno-sub"><span class="who-ai">书友</span><span>' + esc(a.tag || "书友随评") + '</span></div></div>';
    }
    return '<div class="anno-item" data-id="' + esc(a.id) + '">' +
      '<div class="anno-quote">' + esc(a.quote) + '</div>' +
      '<div class="anno-sub"><span class="who-' + a.createdBy + '">' + (a.createdBy === "human" ? "我" : "书友") + '</span>' +
      '<span>' + fmtTime(annoLastAt(a)) + '</span><span>' + ((a.comments && a.comments.length) || 0) + '条</span></div></div>';
  }

  function renderBookList() {
    var list = $("bk-list");
    if (R.panelMode === "toc") {
      if (!R.manifest) { list.innerHTML = '<div class="empty-tip">目录加载中…</div>'; return; }
      list.innerHTML = R.manifest.chapters.map(function (ch) {
        return '<div class="toc-item" data-ch="' + ch.idx + '"><span>' + esc(ch.title) + '</span><span class="toc-chars">' + ch.chars + '字</span></div>';
      }).join("");
      return;
    }
    if (R.panelMode === "marks") {
      if (!R.marks.length) { list.innerHTML = '<div class="empty-tip">还没有书签，读到哪儿夹到哪儿</div>'; return; }
      list.innerHTML = R.marks.map(function (mk) {
        return '<div class="anno-item mark-item" data-ch="' + mk.chapter + '" data-seq="' + mk.seq + '">' +
          '<div class="anno-quote">' + esc(mk.excerpt) + '</div>' +
          '<div class="anno-sub"><span>' + esc(mk.chapterTitle) + '</span><span>' + fmtTime(mk.createdAt) + '</span></div></div>';
      }).join("");
      return;
    }
    var every = allDisplayAnnos();
    var annos = filteredDisplayAnnos(every);
    if (!annos.length) { list.innerHTML = '<div class="empty-tip">' + esc(annoEmptyText(every)) + '</div>'; return; }
    list.innerHTML = annos.map(annoItemHtml).join("");
  }

  function renderAnnoPane() {
    var pane = $("pane-annos");
    if (!pane) return;
    var oldList = pane.querySelector(".annos-list");
    var oldScroll = oldList ? oldList.scrollTop : 0;
    var every = allDisplayAnnos();
    var annos = filteredDisplayAnnos(every);
    function filterBtn(value, label) {
      return '<button type="button" data-f="' + value + '" class="' + (R.filter === value ? "on" : "") + '">' + label + '</button>';
    }
    pane.innerHTML =
      '<div class="annos-head">' +
        '<b>我的批注 <span id="annos-count">' + annos.length + ' 条</span></b>' +
        '<div class="annos-filter" role="group" aria-label="按作者筛选">' + filterBtn("all", "全部") + filterBtn("human", "我的") + filterBtn("ai", "书友") + '</div>' +
        '<button type="button" id="annos-sort" title="切换排序">' + (R.sort === "time" ? "按时间 ⇅" : "按原文 ⇅") + '</button>' +
      '</div>' +
      '<div class="annos-list">' +
        (annos.length ? annos.map(annoItemHtml).join("") : '<div class="empty-tip">' + esc(annoEmptyText(every)) + '</div>') +
      '</div>';
    var newList = pane.querySelector(".annos-list");
    if (newList && oldScroll) newList.scrollTop = oldScroll;
    syncAnnoFilterTabs();
  }

  function syncAnnoFilterTabs() {
    document.querySelectorAll("#bk-tabs span[data-f]").forEach(function (s) {
      s.classList.toggle("on", s.dataset.f === R.filter);
    });
  }

  $("bk-tabs").addEventListener("click", function (e) {
    var t = e.target;
    if (t.id === "bk-sort") {
      R.sort = R.sort === "time" ? "pos" : "time";
      t.textContent = R.sort === "time" ? "按时间 ⇅" : "按原文 ⇅";
      renderBookList();
      if (reader.classList.contains("open")) renderAnnoPane();
      return;
    }
    if (t.dataset.f) {
      R.filter = t.dataset.f;
      document.querySelectorAll("#bk-tabs span[data-f]").forEach(function (s) { s.classList.toggle("on", s === t); });
      R.panelMode = "annos";
      renderBookList();
      if (reader.classList.contains("open")) renderAnnoPane();
    }
  });
  $("bk-toc-btn").addEventListener("click", function () { R.panelMode = R.panelMode === "toc" ? "annos" : "toc"; renderBookList(); });
  $("bk-mark-btn").addEventListener("click", function () { R.panelMode = R.panelMode === "marks" ? "annos" : "marks"; renderBookList(); });
  function continueReading() {
    var pos = R.book.lastPos;
    if (pos && Number.isInteger(pos.chapter)) return enterReader(pos.chapter, pos.seqTop);
    return enterReader(0, 0);
  }
  $("bk-read-btn").addEventListener("click", continueReading);
  $("bk-list").addEventListener("click", function (e) {
    var toc = e.target.closest(".toc-item");
    if (toc) { enterReader(Number(toc.dataset.ch), null); return; }
    var mark = e.target.closest(".mark-item");
    if (mark) { enterReader(Number(mark.dataset.ch), Number(mark.dataset.seq)); return; }
    var item = e.target.closest(".anno-item");
    if (item) {
      if (item.dataset.kind === "highlight") {
        var highlight = findFriendHighlight(item.dataset.id);
        if (highlight) openFriendHighlight(highlight);
        return;
      }
      var anno = (R.annos || []).find(function (a) { return a.id === item.dataset.id; });
      if (anno) openSheet("detail", anno, { jump: true });
    }
  });

  function findFriendHighlight(id) {
    return collectFriendHighlights().find(function (h) { return h.id === id; }) || null;
  }

  async function openFriendHighlight(h) {
    if (!h || !R.book) return;
    overlayBook.classList.remove("open");
    var ch = seqToChapter(h.seq);
    if (!ch || h.seq > maxSeq()) return;
    var chIdx = ch.idx;
    R.suppressHlScrollHide = true;
    if (R.hlScrollGuardTimer) { clearTimeout(R.hlScrollGuardTimer); R.hlScrollGuardTimer = null; }
    try {
      var arr = R.highlights[chIdx];
      if (!Array.isArray(arr)) { arr = []; arr.__prefill = true; R.highlights[chIdx] = arr; }
      // 同段同位置若已有旧内容，以本次主动点击的随评为准，不让后台扫描覆盖用户正在看的短评。
      var sameSpan = arr.filter(function (x) {
        return Number(x.seq) === Number(h.seq) && Number(x.startOff) === Number(h.startOff) && Number(x.endOff) === Number(h.endOff);
      });
      if (!sameSpan.some(function (x) {
        return String(x.comment || "") === String(h.comment || "") && String(x.tag || "") === String(h.tag || "");
      })) {
        if (sameSpan.length) {
          arr = arr.filter(function (x) {
            return !(Number(x.seq) === Number(h.seq) && Number(x.startOff) === Number(h.startOff) && Number(x.endOff) === Number(h.endOff));
          });
          R.highlights[chIdx] = arr;
        }
        arr.push(Object.assign({ ch: chIdx }, h));
      }
      if (R.lockMode === "manual") R.lockMode = "auto";
      var jumpOptions = { instant: true, quote: h.quote, startOff: h.startOff };
      if (reader.classList.contains("open")) {
        if (!await jumpToSeq(h.seq, chIdx, jumpOptions)) return;
      } else {
        await enterReader(chIdx, h.seq);
        if (!gotoSeqPage(h.seq, jumpOptions)) return;
      }
      if (R.ch === chIdx && R.chapters[chIdx] && reader.classList.contains("open")) {
        rerenderBubblesForCursor();
      }
      var mark = rFlow.querySelector('.hl-mark[data-seq="' + h.seq + '"]');
      if (!mark && R.ch === chIdx && R.chapters[chIdx] && reader.classList.contains("open")) {
        if (R.cursorSeq < Number(h.seq)) {
          R.cursorSeq = Math.min(maxSeq(), Number(h.seq));
          updateCursorUi();
          refreshCursorDependents();
        }
        relayout(currentParaRange());
        mark = rFlow.querySelector('.hl-mark[data-seq="' + h.seq + '"]');
      }
      if (!mark) { toast("已跳转到书友批注所在位置"); return; }
      if (isScrollMode() && mark.scrollIntoView) mark.scrollIntoView({ behavior: "instant", block: "center" });
      hideAnnoPop(true);
      showHlPop(mark, h.seq);
    } finally {
      // 等程序化滚动产生的 scroll 事件处理完再恢复“滚动关闭浮层”，用户主动滚动仍会正常收起。
      R.hlScrollGuardTimer = setTimeout(function () {
        R.hlScrollGuardTimer = null;
        R.suppressHlScrollHide = false;
      }, 600);
    }
  }

  (function initAnnoPane() {
    var pane = $("pane-annos");
    if (!pane) return;
    pane.addEventListener("click", function (e) {
      var filter = e.target.closest(".annos-filter button[data-f]");
      if (filter) {
        R.filter = filter.dataset.f;
        renderAnnoPane();
        if (overlayBook.classList.contains("open")) renderBookList();
        return;
      }
      if (e.target.closest("#annos-sort")) {
        R.sort = R.sort === "time" ? "pos" : "time";
        renderAnnoPane();
        if (overlayBook.classList.contains("open")) renderBookList();
        return;
      }
      var item = e.target.closest(".anno-item");
      if (item) {
        if (item.dataset.kind === "highlight") {
          var highlight = findFriendHighlight(item.dataset.id);
          if (highlight) openFriendHighlight(highlight);
          return;
        }
        var anno = (R.annos || []).find(function (a) { return a.id === item.dataset.id; });
        if (anno) openSheet("detail", anno, { jump: true });
      }
    });
  })();
  overlayBook.addEventListener("click", function (e) { if (e.target === overlayBook) overlayBook.classList.remove("open"); });

  /* ══════════ 认知进度锁（cursorSeq）：自动跟随 / 手动锁定 ══════════ */

  function maxSeq() {
    return R.manifest ? Math.max(0, R.manifest.paraCount - 1) : 0;
  }

  function seqToChapter(seq) {
    if (!R.manifest) return null;
    var found = R.manifest.chapters[0];
    for (var i = 0; i < R.manifest.chapters.length; i += 1) {
      if (R.manifest.chapters[i].baseSeq <= seq) found = R.manifest.chapters[i];
      else break;
    }
    return found;
  }

  function updateCursorUi() {
    if (!R.manifest) return;
    var slider = $("cursor-slider");
    var max = maxSeq();
    slider.max = String(max);
    slider.value = String(Math.max(0, Math.min(max, R.cursorSeq)));
    var ch = seqToChapter(R.cursorSeq);
    var totalCh = R.manifest.chapters.length;
    var chPos = ch ? ch.idx + 1 : 1;
    var paraInCh = ch ? (R.cursorSeq - ch.baseSeq + 1) : 1;
    var stateEl = $("ci-state");
    var manual = R.lockMode === "manual";
    // 简洁进度条：核心标签固定为「AI 阅读进度」+ 百分比，完整章节/段落/seq 信息收敛到 title 悬浮提示
    var pctText = R.manifest.paraCount > 0 ? fmtProgressPct((R.cursorSeq + 1) / R.manifest.paraCount) : "0%";
    $("ci-main").textContent = "AI 阅读进度";
    $("ci-pct").textContent = pctText;
    var detail = "AI 阅读进度 " + pctText + " · " +
      (ch ? "第 " + chPos + "/" + totalCh + " 章 · " + ch.title : "") +
      " · 本章第 " + paraInCh + " 段 · seq " + R.cursorSeq + " / " + max +
      (manual ? " · 已手动锁定（不跳转正文）" : " · 自动跟随阅读进度");
    var infoEl = $("cursor-info") || $("ci-main");
    if (infoEl) infoEl.title = detail;
    slider.title = detail + " · 拖动调整认知进度（演示用，不跳转正文）";
    stateEl.textContent = manual ? "已锁定" : "自动跟随";
    stateEl.className = "ci-state " + (manual ? "manual" : "auto");
    var atBack = $("at-back");
    if (atBack) atBack.hidden = !manual;
    var atCh = $("at-ch");
    if (atCh) {
      atCh.textContent = ch ? ch.title : "";
      atCh.title = ch ? ("当前章节：" + ch.title + " · 本章第 " + paraInCh + " 段") : "";
    }
  }

  // 手动拖动滑块：切入「手动锁定 / 演示模式」——只刷新图谱/伏笔/问答使用的 cursorSeq，批注按最远已读显示，
  // 不强制跳转左侧正文。
  function setCursorManual(seq) {
    if (!R.manifest) return;
    var clamped = Math.max(0, Math.min(maxSeq(), Math.floor(Number(seq) || 0)));
    R.lockMode = "manual";
    R.cursorSeq = window.BBManager && window.BBManager.mode()!=="off" ? Math.min(window.BBManager.furthest(),clamped) : clamped;
    updateCursorUi();
    refreshCursorDependents();
  }

  // 自动跟随：翻页时推进 furthestSeq 并同步 cursorSeq
  function allowedProgress(seqEnd) {
    const m=window.BBManager;
    if (!m) return Math.max(0,R.furthestSeq);
    if (m.mode()==="off") return maxSeq();
    const cap=Math.min(maxSeq(),m.furthest());
    return m.mode()==="furthest" ? cap : Math.min(cap,Math.max(0,seqEnd));
  }
  function advanceCursorFromReading(seqEnd) {
    // References move the viewport while the reader keeps their reading position.
    if (!R.manifest || R.jumping || R.returnPos) return;
    if (seqEnd > R.furthestSeq) R.furthestSeq = seqEnd;
    if (R.lockMode === "auto") {
      var target = allowedProgress(seqEnd);
      if (target !== R.cursorSeq) {
        R.cursorSeq = target;
        updateCursorUi();
        refreshCursorDependents();
      } else {
        updateCursorUi();
      }
    }
  }

  function resyncCursor() {
    R.lockMode = "auto";
    R.sliderDragging = false;
    R.cursorSeq = allowedProgress(R.chapters[R.ch] ? currentParaRange()?.seqEnd ?? 0 : 0);
    updateCursorUi();
    refreshCursorDependents();
    toast("已返回当前阅读进度");
  }

  // cursorSeq 变化时同步刷新：图谱/伏笔（loadKnowledge）+ 高能气泡可见性；不移动正文页码
  function refreshCursorDependents() {
    loadKnowledge();
    renderChat();
    rerenderBubblesForCursor();
    renderAnnoPane();
    if (!R.suppressHlScrollHide) hideHlPop();
    else if (R.hlPopSeq !== null && $("hl-pop").classList.contains("open")) {
      var anchor = rFlow.querySelector('.hl-mark[data-seq="' + R.hlPopSeq + '"]');
      if (anchor && R.hlPopSeq <= friendCap()) positionPopAvoidingAnchor($("hl-pop"), anchor);
      else hideHlPop();
    }
    hideAnnoPop(true);
  }

  /* ══════════ 知识图谱与伏笔（按 cursorSeq 过滤） ══════════ */

  var knowledgeReqId = 0;
  async function loadKnowledge() {
    if (!R.book) return;
    var reqId = ++knowledgeReqId;
    if (R.knowledge.cursorSeq > R.cursorSeq && !R.sliderDragging) {
      // 回拖立即清空后文，避免请求等待期间仍能看到已撤回的节点、档案和事件。
      R.knowledge = { entities: [], relations: [], events: [], cursorSeq: R.cursorSeq, stats: {} };
      window.atlasView?.renderClues(R.knowledge);
      if (R.graph) R.graph.update(R.knowledge);
      renderEntityCard(null);
      $("fs-list").replaceChildren();
      $("fs-count").textContent = "";
      $("graph-hint").textContent = "";
    }
    try {
      var res = await apiGet("/knowledge/" + encodeURIComponent(R.book.bookId) + "?cursorSeq=" + R.cursorSeq);
      if (reqId !== knowledgeReqId) return;
      R.knowledge = res;
      renderGraph();
      renderForeshadows();
      renderEntityCard(R.selectedEntityId);
    } catch (e) {
      if (reqId === knowledgeReqId) $("graph-hint").textContent = "图谱加载失败：" + e.message;
    }
  }

  function renderGraph() {
    var s = (R.knowledge && R.knowledge.stats) || {};
    var graphEmpty = $("graph-empty");
    var hasKnowledge = Number(s.totalEntities || 0) > 0;
    if (graphEmpty) {
      if (!hasKnowledge && R.book) {
        graphEmpty.textContent = "继续阅读，人物与关系会随情节自动出现";
        graphEmpty.style.display = "";
      } else {
        graphEmpty.style.display = "none";
        graphEmpty.textContent = "";
      }
    }
    if (!window.echarts) {
      // 仅当图谱 Tab 可见时按需加载本地离线 ECharts（启动书架时不阻塞首屏）
      var graphPane = $("pane-graph");
      if (graphPane && graphPane.classList.contains("on")) {
        loadEchartsLocal().then(function () { renderGraph(); }).catch(function () {
          $("graph-hint").textContent = "离线 ECharts 加载失败（/vendor/echarts.min.js）";
        });
      }
      return;
    }
    if (!ensureGraph()) return;
    R.graph.update(R.knowledge);
    if (!hasKnowledge) {
      $("graph-hint").textContent = "进度 seq " + R.knowledge.cursorSeq + " · 正在从已读正文识别人物";
    } else {
      $("graph-hint").textContent = "进度 seq " + R.knowledge.cursorSeq +
        " · 已解锁人物 " + (s.unlockedEntities || 0) + " / " + (s.totalEntities || 0) +
        " · 关系 " + (s.unlockedRelations || 0) + " 条";
    }
    if (R.selectedEntityId && !R.knowledge.entities.some(function (e) { return e.id === R.selectedEntityId; })) {
      R.selectedEntityId = null;
      renderEntityCard(null);
    }
  }

  function renderEntityCard(entityId) {
    var card = $("entity-card");
    if (!entityId) { card.classList.remove("open"); card.innerHTML = ""; return; }
    var ent = (R.knowledge.entities || []).find(function (e) { return e.id === entityId; });
    if (!ent) { card.classList.remove("open"); card.innerHTML = ""; return; }
    var aliases = (ent.aliases || []).length ? "别名：" + ent.aliases.map(esc).join("、") : "";
    card.innerHTML =
      '<div class="ec-head"><span class="ec-name">' + esc(ent.name) + '</span>' +
      (ent.faction ? '<span class="ec-faction">' + esc(ent.faction) + '</span>' : '') + '</div>' +
      '<div class="ec-alias">' + aliases + '</div>' +
      '<div class="ec-summary">' + esc(ent.currentSummary || "（当前进度暂无档案）") + '</div>' +
      '<button class="ec-jump" id="ec-jump-btn">↩ 跳转到首次出场原文（seq ' + ent.firstAppearSeq + '）</button>';
    card.classList.add("open");
    var btn = $("ec-jump-btn");
    if (btn) btn.addEventListener("click", function () { jumpToSeq(ent.firstAppearSeq); });
  }

  function renderForeshadows() {
    if (window.atlasView) return window.atlasView.renderClues(R.knowledge);
    var events = R.knowledge.events || [];
    var dynamic = R.knowledge.stats && R.knowledge.stats.dynamic;
    var resolvedCount = events.filter(function (e) { return e.resolved; }).length;
    $("fs-head").querySelector("b").textContent = dynamic ? "已读情节" : "当前伏笔";
    $("fs-count").textContent = dynamic ? "共 " + events.length + " 条" : "共 " + events.length + " 条 · 已回收 " + resolvedCount;
    var list = $("fs-list");
    if (dynamic && !events.length) { list.innerHTML = ""; return; }
    if (!events.length) { list.innerHTML = '<div class="empty-tip">当前进度还没有埋下的伏笔</div>'; return; }
    list.innerHTML = events.map(function (ev) {
      if (dynamic) {
        return '<div class="fs-item"><div class="fs-title">' + esc(ev.title) + '</div><div class="fs-clue">' + esc(ev.clueText) + '</div></div>';
      }
      if (ev.resolved) {
        return '<div class="fs-item resolved"><div class="fs-title">' + esc(ev.title) +
          '<span class="fs-status">已回收</span></div>' +
          '<div class="fs-clue">' + esc(ev.clueText) + '</div>' +
          '<div class="fs-reveal">' + esc(ev.revealText || "") + '</div></div>';
      }
      return '<div class="fs-item"><div class="fs-title">' + esc(ev.title) +
        '<span class="fs-status">未揭晓</span></div>' +
        '<div class="fs-clue">' + esc(ev.clueText) + '</div></div>';
    }).join("");
  }

  $("fs-head").addEventListener("click", function () {
    var box = $("foreshadows");
    box.classList.toggle("collapsed");
    $("fs-toggle").textContent = box.classList.contains("collapsed") ? "展开 ▾" : "收起 ▴";
  });

  /* ══════════ 右侧面板 Tab 与折叠 / 调宽 ══════════ */

  document.querySelectorAll(".side-tab").forEach(function (tab) {
    tab.addEventListener("click", function () {
      document.querySelectorAll(".side-tab").forEach(function (t) { t.classList.toggle("on", t === tab); });
      document.querySelectorAll(".tab-pane").forEach(function (p) { p.classList.toggle("on", p.id === "pane-" + tab.dataset.tab); });
      if (tab.dataset.tab === "graph") {
        loadEchartsLocal().then(function () {
          ensureGraph();
          renderGraph();
          loadKnowledge();
          if (R.graph) setTimeout(function () { R.graph.resize(); }, 30);
        }).catch(function () {
          $("graph-hint").textContent = "离线 ECharts 加载失败（/vendor/echarts.min.js）";
        });
      } else if(tab.dataset.tab==="clues"){ renderForeshadows(); } else if(tab.dataset.tab==="annos"){ renderAnnoPane(); } else {
        scrollChatToBottom();
      }
    });
  });

  // 折叠/展开右侧面板后，正文可视宽度会剧烈变化：同步隐藏/恢复分隔条，并在 DOM 宽度完成重排后
  // 重新计算分页（columnWidth / step / pages / paraPages）并精确定位回当前段落，避免正文被截断或偏移。
  function relayoutAfterDomShift(delay) {
    var range = R.manifest && reader.classList.contains("open") && R.chapters[R.ch] ? currentParaRange() : null;
    runAfterLayout(function () {
      if (!R.manifest || !reader.classList.contains("open")) return;
      relayout(range);
      if (R.graph) setTimeout(function () { R.graph.resize(); }, 30);
    }, delay);
  }

  $("side-collapse-btn").addEventListener("click", function () {
    $("side-panel").classList.add("collapsed");
    var resizer = $("side-resizer");
    if (resizer) resizer.style.display = "none";
    $("side-reopen-btn").style.display = "";
    relayoutAfterDomShift(0);
  });
  $("side-reopen-btn").addEventListener("click", function () {
    $("side-panel").classList.remove("collapsed");
    var resizer = $("side-resizer");
    if (resizer) resizer.style.display = "";
    $("side-reopen-btn").style.display = "none";
    relayoutAfterDomShift(0);
  });

  // 拖动分隔条调宽
  (function initResizer() {
    var resizer = $("side-resizer");
    var panel = $("side-panel");
    function applyWidth(w) {
      var maxW = Math.round(window.innerWidth * 0.62);
      var next = Math.max(280, Math.min(maxW, Math.round(w)));
      panel.style.width = next + "px";
      settings.sideWidth = next;
    }
    panel.style.width = (settings.sideWidth || 392) + "px";
    resizer.addEventListener("mousedown", function (e) {
      if (e.button!==0 || e.target.closest("button") || panel.classList.contains("at-expanded")) return;
      var anchor=currentParaRange();
      var frame=0, width=0;
      R.resizing = true;
      reader.classList.add("resizing");
      e.preventDefault();
      document.body.style.cursor = "col-resize";
      var startX = e.clientX;
      var startW = panel.getBoundingClientRect().width;
      function paint() {
        frame=0;
        applyWidth(width);
        if (!anchor || !R.chapters[R.ch]) return;
        var idx=anchor.seqStart-R.chapters[R.ch].baseSeq;
        if(isScrollMode()) {
          var p=rFlow.querySelector('p[data-i="'+idx+'"]');
          if(p) rViewport.scrollTop=p.offsetTop-rFlow.offsetTop;
        } else {
          paginate();
          gotoPage(R.paraPages[idx]?.start || 0,{silentIfSame:false});
        }
        R.graph?.resize();
      }
      function onMove(ev) {
        width=startW+startX-ev.clientX;
        if(!frame) frame=requestAnimationFrame(paint);
      }
      function onUp() {
        if(frame){cancelAnimationFrame(frame);paint();}
        saveSettings();
        reader.classList.remove("resizing");
        R.resizing = false;
        window.removeEventListener("blur",onUp);
        document.body.style.cursor = "";
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        if (R.manifest && reader.classList.contains("open")) relayout(anchor);
      }
      window.addEventListener("blur",onUp);
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
  })();

  /* ══════════ 阅读器：加载与分页 ══════════ */

  async function loadChapter(idx) {
    if (!R.chapters[idx]) R.chapters[idx] = await apiGet("/book/" + R.book.bookId + "/chapter/" + idx);
    return R.chapters[idx];
  }

  async function enterReader(chIdx, seq) {
    overlayBook.classList.remove("open");
    reader.classList.add("open");
    // 若进入的是另一本书（例如直接切换后进入），同样先清空随评/进度/图谱缓存，杜绝串书
    if (!R.book || R.book.bookId !== R.stateBookId) resetBookState();
    // 若书籍详情尚未加载完（用户快速点击「继续阅读」），先补齐 manifest，避免进度锁/高能扫描拿不到段落总数
    if (!R.manifest && R.book) {
      try {
        var detail = await apiGet("/book/" + encodeURIComponent(R.book.bookId));
        R.manifest = detail.manifest;
        R.chapters = {};
        R.book.lastPos = detail.lastPos;
        R.book.furthestSeq = detail.furthestSeq;
      } catch (e) {
        toast("书籍加载失败：" + e.message);
        return;
      }
    }
    if (!R.sessionOpen) {
      R.sessionOpen = true;
      sendBeat("open");
    }
    R.stateBookId = R.book ? R.book.bookId : null;
    // 进入阅读器时初始化进度锁为自动跟随（furthestSeq 取服务端已记录的阅读进度）
    R.lockMode = "auto";
    if (Number.isInteger(seq) && seq > R.furthestSeq) R.furthestSeq = seq;
    if (Number.isInteger(R.book.furthestSeq) && R.book.furthestSeq > R.furthestSeq) R.furthestSeq = R.book.furthestSeq;
    R.cursorSeq = allowedProgress(R.chapters[R.ch] ? currentParaRange()?.seqEnd ?? 0 : 0);
    await showChapter(chIdx, seq);
    startBeats();
    loadChatHistory();
    updateCursorUi();
    loadKnowledge();
    renderAnnoPane();
  }

  async function showChapter(chIdx, seq, opts) {
    var ch;
    try {
      ch = await loadChapter(chIdx);
    } catch (e) { toast("章节加载失败"); return; }
    R.ch = chIdx;
    rTitle.textContent = (R.book ? R.book.title : "") + " · " + ch.title;
    hideHlPop();
    hideAnnoPop(true);
    renderChapterHtml(ch);
    paginate();
    if (isScrollMode()) {
      rViewport.scrollTop = 0;
      if (Number.isInteger(seq)) {
        var targetIdx = Math.max(0, Math.min(ch.paragraphs.length - 1, seq - ch.baseSeq));
        var targetEl = rFlow.querySelector('p[data-i="' + targetIdx + '"]');
        if (targetEl && targetEl.scrollIntoView) targetEl.scrollIntoView(opts && opts.instant ? { behavior: "instant", block: "start" } : { block: "start" });
      }
      updateScrollProgress({ sendPageBeat: true });
    } else {
      var page = 0;
      if (Number.isInteger(seq)) {
        var paraIdx = Math.max(0, Math.min(ch.paragraphs.length - 1, seq - ch.baseSeq));
        page = R.paraPages[paraIdx] ? R.paraPages[paraIdx].start : 0;
      }
      gotoPage(page, { silentIfSame: false, fromNav: true });
    }
    // 切换章节：静默后台触发高能段评扫描（带本地缓存，避免重复请求）
    requestHighlights(chIdx);
  }

  function highlightMapFor() {
    var cap = friendCap();
    // 只把最远已读范围内的高能气泡渲染到段落旁；且只读取当前书籍当前章（R.highlights 已随书重置），
    // 绝不允许上一本书的 seq 14 随评出现在下一本书的 seq 14 上。
    var map = {};
    var cch = String(R.ch);
    var list = R.highlights[cch] || [];
    for (var i = 0; i < list.length; i += 1) {
      var h = list[i];
      if (!h) continue;
      if (Number.isInteger(h.ch) && h.ch !== R.ch) continue;
      if (h.seq <= cap) map[h.seq] = h;
    }
    return map;
  }

  function renderChapterHtml(ch) {
    var annosByPara = {};
    for (var a = 0; a < R.annos.length; a += 1) {
      var anno = R.annos[a];
      var paraIdx = anno.seq - ch.baseSeq;
      if (paraIdx >= 0 && paraIdx < ch.paragraphs.length) {
        (annosByPara[paraIdx] = annosByPara[paraIdx] || []).push(anno);
      }
    }
    var hlMap = highlightMapFor();
    var parasHtml = ch.paragraphs.map(function (text, i) {
      var cls = i === 0 && text === ch.title ? ' class="is-title"' : "";
      var seq = ch.baseSeq + i;
      var hl = hlMap[seq];
      var body = renderParaHtml(text, annosByPara[i] || [], hl);
      return '<p data-i="' + i + '" data-seq="' + seq + '"' + cls + ">" + body + "</p>";
    }).join("");
    if (isScrollMode() && R.manifest) {
      var hasPrev = R.ch > 0;
      var hasNext = R.ch < R.manifest.chapterCount - 1;
      parasHtml += '<div class="scroll-ch-nav">' +
        '<button type="button" class="scroll-ch-prev"' + (hasPrev ? "" : " disabled") + '>← 上一章</button>' +
        '<button type="button" class="scroll-ch-next"' + (hasNext ? "" : " disabled") + '>下一章 →</button>' +
        '</div>';
    }
    rFlow.innerHTML = parasHtml;
  }

  function resolveHlOffsets(text, hl) {
    if (!hl || !text) return null;
    var s = Number(hl.startOff), e = Number(hl.endOff);
    if (Number.isInteger(s) && Number.isInteger(e) && e > s && s >= 0 && e <= text.length && (!hl.quote || text.slice(s, e) === hl.quote)) {
      return { start: s, end: e };
    }
    if (hl.quote) {
      var at = text.indexOf(hl.quote);
      if (at >= 0) return { start: at, end: at + hl.quote.length };
    }
    return null;
  }

  function renderParaHtml(text, annos, hl) {
    var hlSpan = resolveHlOffsets(text, hl);
    if (!annos.length && !hlSpan) return esc(text);
    var bounds = new Set([0, text.length]);
    annos.forEach(function (a) {
      bounds.add(Math.max(0, Math.min(text.length, a.startOff)));
      bounds.add(Math.max(0, Math.min(text.length, a.endOff)));
    });
    var points = Array.from(bounds).sort(function (x, y) { return x - y; });
    var html = "";
    for (var k = 0; k < points.length - 1; k += 1) {
      var s = points[k], e = points[k + 1];
      if (e <= s) continue;
      var covering = annos.filter(function (a) { return a.startOff <= s && a.endOff >= e; });
      var segText = esc(text.slice(s, e));
      if (hlSpan && hlSpan.start < e && hlSpan.end > s) {
        var left = Math.max(s, hlSpan.start), right = Math.min(e, hlSpan.end);
        // 不设置原生 title：避免系统白色提示框遮挡浮层（悬浮/点击均按 positionPopAvoidingAnchor 弹出）
        segText = esc(text.slice(s, left)) + '<span class="hl-mark lv' + hl.level + '" data-seq="' + hl.seq + '">' +
          esc(text.slice(left, right)) + "</span>" + esc(text.slice(right, e));
      }
      if (covering.length) {
        var classes = [];
        covering.forEach(function (a) { if (classes.indexOf("hl-" + a.createdBy) < 0) classes.push("hl-" + a.createdBy); });
        segText = '<span class="seg ' + classes.join(" ") + '" data-ids="' + covering.map(function (a) { return a.id; }).join(",") + '">' + segText + "</span>";
      }
      html += segText;
      annos.forEach(function (a) {
        if (a.endOff === e && a.id !== "preview") {
          html += '<span class="bub by-' + a.createdBy + '" data-id="' + a.id + '"></span>';
        }
      });
    }
    return html;
  }

  function paginate() {
    if (isScrollMode()) {
      R.step = 0;
      R.pages = 1;
      R.page = 0;
      R.paraPages = [];
      rFlow.style.transform = "none";
      rFlow.style.columnWidth = "";
      return;
    }
    var w = rViewport.clientWidth - 92; /* padding 46*2 */
    var gap = 68;
    R.step = w + gap;
    rFlow.style.transform = "none";
    rFlow.style.columnWidth = w + "px";
    var flowLeft = rFlow.getBoundingClientRect().left;
    R.pages = Math.max(1, Math.round(rFlow.scrollWidth / R.step));
    R.paraPages = [];
    rFlow.querySelectorAll("p").forEach(function (p) {
      var rects = p.getClientRects();
      if (!rects.length) { R.paraPages.push({ start: 0, end: 0 }); return; }
      var start = Math.round((rects[0].left - flowLeft) / R.step);
      var end = Math.round((rects[rects.length - 1].left - flowLeft) / R.step);
      R.paraPages.push({ start: start, end: end });
    });
  }

  function currentParaRange() {
    var ch = R.chapters[R.ch];
    if (!ch) return null;
    if (isScrollMode()) {
      var ps = rFlow.querySelectorAll("p[data-i]");
      if (!ps.length) return null;
      var vr = rViewport.getBoundingClientRect();
      var first = null, last = null;
      for (var i = 0; i < ps.length; i += 1) {
        var pr = ps[i].getBoundingClientRect();
        if (pr.bottom >= vr.top + 4 && pr.top <= vr.bottom - 4) {
          var idx = Number(ps[i].dataset.i);
          if (first === null) first = idx;
          last = idx;
        }
      }
      if (first === null) {
        first = 0;
        last = Math.min(ch.paragraphs.length - 1, 2);
      }
      return { seqStart: ch.baseSeq + first, seqEnd: ch.baseSeq + last };
    }
    var first = null, last = null;
    R.paraPages.forEach(function (pp, i) {
      if (pp.start <= R.page && pp.end >= R.page) {
        if (first === null) first = i;
        last = i;
      }
    });
    if (first === null) return null;
    return { seqStart: ch.baseSeq + first, seqEnd: ch.baseSeq + last };
  }

  function updateScrollProgress(opts) {
    opts = opts || {};
    var ch = R.chapters[R.ch];
    if (!ch) return;
    maybeClearReturnPos();
    var range = currentParaRange();
    var progress = range && R.manifest ? fmtProgressPct((range.seqEnd + 1) / R.manifest.paraCount) : "0%";
    rFoot.textContent = (ch ? ch.title : "") + " · 竖直阅读 · " + progress;
    updateMarkBtn();
    if (range) {
      advanceCursorFromReading(range.seqEnd);
      // 兜底：即便 lockMode 被异常保留为 manual，只要读到比 furthestSeq 更后的位置也立即推进（避免看起来莫名锁定）
      if (!R.jumping && !R.returnPos && R.lockMode !== "auto") {
        R.furthestSeq = Math.max(R.furthestSeq, range.seqEnd);
      }
      if (opts.sendPageBeat) sendBeat("page", range);
    }
  }

  function gotoPage(page, opts) {
    if (isScrollMode()) { updateScrollProgress({ sendPageBeat: true }); return; }
    opts = opts || {};
    var silentIfSame = opts.silentIfSame !== false;
    var clamped = Math.max(0, Math.min(R.pages - 1, page));
    if (silentIfSame && clamped === R.page) return;
    closeSelMenu();
    R.page = clamped;
    rFlow.style.transform = "translateX(" + (-clamped * R.step) + "px)";
    maybeClearReturnPos();
    var ch = R.chapters[R.ch];
    var range = currentParaRange();
    var progress = range && R.manifest ? fmtProgressPct((range.seqStart + 1) / R.manifest.paraCount) : "0%";
    rFoot.textContent = (clamped + 1) + "/" + R.pages + " · " + (ch ? ch.title : "") + " · " + progress;
    updateMarkBtn();
    if (range && !R.resizing) {
      // 自动跟随模式下：翻页推进 furthestSeq 与 cursorSeq（range.seqEnd 超过 furthestSeq 时立即更新滑块与后端 beat）
      advanceCursorFromReading(range.seqEnd);
      sendBeat("page", range);
    }
  }

  async function turnPage(dir) {
    if (isScrollMode()) {
      if (dir > 0 && R.manifest && R.ch < R.manifest.chapterCount - 1) await showChapter(R.ch + 1, null);
      else if (dir < 0 && R.ch > 0) await showChapter(R.ch - 1, null);
      return;
    }
    var next = R.page + dir;
    if (next >= R.pages && R.ch < R.manifest.chapterCount - 1) {
      await showChapter(R.ch + 1, null);
      return;
    }
    if (next < 0 && R.ch > 0) {
      await showChapter(R.ch - 1, null);
      gotoPage(R.pages - 1, { silentIfSame: false });
      return;
    }
    gotoPage(next);
  }

  /* ══════════ 静默心跳（0 Token） ══════════ */

  function beatPayload(event, range) {
    var r = range || currentParaRange() || {};
    return {
      bookId: R.book.bookId,
      event: event,
      chapter: R.ch,
      seqStart: r.seqStart,
      seqEnd: r.seqEnd,
      pageKey: "c" + R.ch + "p" + R.page,
    };
  }

  function sendBeat(event, range) {
    if (!R.book || R.resizing) return;
    var payload = (event === "open" || event === "close")
      ? { bookId: R.book.bookId, event: event }
      : beatPayload(event, range);
    if ((R.jumping || R.returnPos) && (event === "page" || event === "beat")) return;
    if (R.atlasPreview && event==="page") return;
    window.BBManager?.beat(payload);
    if (window.BBManager && event==="page" && Number.isInteger(payload.seqEnd)) advanceCursorFromReading(payload.seqEnd);
    if (R.atlasPreview || (window.BBManager?.blocked() && (event==="page" || event==="beat"))) return;
    if (window.BBManager) {
      payload.confirmedSeq=window.BBManager.furthest();
      if (event==="page" && payload.seqEnd>payload.confirmedSeq) return;
    }
    apiPost("/beat", payload).then(function (res) {
      if (window.BBManager) return;
      var seqEnd = payload.seqEnd;
      if (event === "page" && res && Number.isInteger(res.furthestSeq) && res.furthestSeq > R.furthestSeq) {
        R.furthestSeq = res.furthestSeq;
        if (!R.jumping && !R.returnPos && R.lockMode === "auto") {
          var target = allowedProgress(seqEnd);
          if (target !== R.cursorSeq) {
            R.cursorSeq = target;
            updateCursorUi();
            refreshCursorDependents();
          }
        }
      }
    }).catch(function () { /* 静默失败，不打扰阅读 */ });
  }

  function startBeats() {
    stopBeats();
    R.beatTimer = setInterval(function () {
      if (!document.hidden && reader.classList.contains("open")) sendBeat("beat");
    }, 10000);
  }
  function stopBeats() {
    if (R.beatTimer) clearInterval(R.beatTimer);
    R.beatTimer = null;
  }
  document.addEventListener("visibilitychange", function () {
    if (document.hidden && R.sessionOpen && R.book && !R.resizing && !window.BBManager?.blocked()) {
      try { navigator.sendBeacon(API + "/beat", new Blob([JSON.stringify(beatPayload("beat"))], { type: "application/json" })); } catch (e) { /* ignore */ }
    }
  });

  function exitReader() {
    if (R.sessionOpen) { sendBeat("close"); R.sessionOpen = false; }
    stopBeats();
    closeSelMenu();
    closeBar();
    hideTop();
    hideBottom();
    hideHlPop();
    hideAnnoPop(true);
    clearReturnPos();
    var active = document.activeElement;
    if (active && active.blur && (active.tagName === "TEXTAREA" || active.tagName === "INPUT")) active.blur();
    reader.classList.remove("open");
    loadShelf();
  }

  /* ══════════ 书签 ══════════ */

  function pageMark() {
    var range = currentParaRange();
    if (!range) return null;
    return R.marks.find(function (mk) { return mk.seq >= range.seqStart && mk.seq <= range.seqEnd; }) || null;
  }
  function updateMarkBtn() { $("r-mark").classList.toggle("on", Boolean(pageMark())); }

  async function toggleBookmark() {
    var range = currentParaRange();
    if (!range) return;
    var existing = pageMark();
    try {
      if (existing) {
        await apiDelete("/bookmarks/" + R.book.bookId + "/" + existing.id);
        R.marks = R.marks.filter(function (mk) { return mk.id !== existing.id; });
        toast("书签已取下");
      } else {
        var res = await apiPost("/bookmarks", { bookId: R.book.bookId, seq: range.seqStart });
        R.marks.push(res.bookmark);
        R.marks.sort(function (a, b) { return a.seq - b.seq; });
        toast("书签夹好了");
      }
      updateMarkBtn();
    } catch (e) { toast("书签失败：" + e.message); }
  }

  /* ══════════ 阅读器交互：翻页 / 划线批注 ══════════ */

  function openBar() {
    var prev = $("rb-prev"), next = $("rb-next");
    if (prev) prev.disabled = R.ch <= 0;
    if (next) next.disabled = !R.manifest || R.ch >= R.manifest.chapterCount - 1;
    reader.classList.add("bar-open");
    showTop();
  }
  function closeBar() {
    reader.classList.remove("bar-open");
    if (!isTopHover() && !R.barHoverTop && !R.sliderDragging) scheduleHideTop(BAR_HIDE_DELAY);
    if (!isBottomHover() && !R.barHoverBottom && !R.sliderDragging) scheduleHideBottom(BAR_HIDE_DELAY);
  }
  // 点击阅读区中间区域：统一切换 .reader.bar-open（打开时顶栏与底栏同时显示，再点一次同时隐藏）
  function toggleBar() {
    if (reader.classList.contains("bar-open")) closeBar();
    else openBar();
  }

  /* ── 顶部功能栏（.reader-top，仅归属左侧阅读区）与底部功能栏（.rbar）显隐逻辑完全统一 ──
   * 靠近触发：鼠标移到左侧阅读区顶部热区（相对 .reader-main 顶部 <= 42px）或悬停 .reader-top / 拖动滑块 → 显示顶栏；
   *          鼠标移到左侧阅读区底部热区（距 .reader-main 底部 <= 56px）或悬停 .rbar → 显示底栏；
   * 离开对应热区且未处于点击锁定（bar-open）时，延迟约 320ms 自动平滑收起；
   * 点击切换：点击阅读区中间区域统一切换 .reader.bar-open（打开时顶栏与底栏同时显示，再点一次或点空白区域同时隐藏）。 */
  var TOP_HOT_ZONE = 42;      // 相对 .reader-main 顶部热区
  var BOTTOM_HOT_ZONE = 56;   // 距 .reader-main 底部热区
  var BAR_HIDE_DELAY = 320;   // 离开热区后延迟收起（顶栏与底栏统一）
  function showTop() {
    if (R.topHideTimer) { clearTimeout(R.topHideTimer); R.topHideTimer = null; }
    reader.classList.add("top-open");
  }
  function hideTop() {
    if (R.topHideTimer) { clearTimeout(R.topHideTimer); R.topHideTimer = null; }
    reader.classList.remove("top-open");
  }
  function showBottom() {
    if (R.bottomHideTimer) { clearTimeout(R.bottomHideTimer); R.bottomHideTimer = null; }
    reader.classList.add("bottom-hover");
  }
  function hideBottom() {
    if (R.bottomHideTimer) { clearTimeout(R.bottomHideTimer); R.bottomHideTimer = null; }
    reader.classList.remove("bottom-hover");
  }
  function scheduleHideTop(delay) {
    if (R.topHideTimer) clearTimeout(R.topHideTimer);
    R.topHideTimer = setTimeout(function () {
      R.topHideTimer = null;
      if (R.sliderDragging || reader.classList.contains("bar-open")) return;
      if (isTopHover() || R.barHoverTop) return;
      reader.classList.remove("top-open");
    }, typeof delay === "number" ? delay : BAR_HIDE_DELAY);
  }
  function scheduleHideBottom(delay) {
    if (R.bottomHideTimer) clearTimeout(R.bottomHideTimer);
    R.bottomHideTimer = setTimeout(function () {
      R.bottomHideTimer = null;
      if (R.sliderDragging || reader.classList.contains("bar-open")) return;
      if (isBottomHover() || R.barHoverBottom) return;
      reader.classList.remove("bottom-hover");
    }, typeof delay === "number" ? delay : BAR_HIDE_DELAY);
  }
  function isTopHover() {
    var topEl = reader.querySelector(".reader-top");
    if (!topEl || !topEl.matches) return false;
    try { return Boolean(topEl.matches(":hover")); } catch (e) { return false; }
  }
  function isBottomHover() {
    var barEl = $("rbar");
    if (!barEl || !barEl.matches) return false;
    try { return Boolean(barEl.matches(":hover")); } catch (e) { return false; }
  }
  // 左侧阅读区（.reader-main）底部热区：优先用 getBoundingClientRect；jsdom 无布局时按视口高度兜底
  function inBottomHotZone(e) {
    var mainEl = $("reader-main");
    var y = typeof e.clientY === "number" ? e.clientY : -1;
    if (y < 0) return false;
    var bottom = mainEl ? mainEl.getBoundingClientRect().bottom : 0;
    if (!bottom || bottom < 1) bottom = (window.innerHeight || 0) || document.documentElement.clientHeight || 0;
    if (!bottom) return false;
    return bottom - y <= BOTTOM_HOT_ZONE && y <= bottom + 2;
  }

  reader.addEventListener("click", async function (e) {
    // 跳转同步刷新批注列表时，原卡片已脱离侧栏，closest 会漏判这次点击。
    // 用事件派发时的路径隔离侧栏操作，防止它再次触发正文翻页。
    if (e.composedPath().includes($("side-panel"))) return;
    if (e.target.closest("#side-reopen-btn")) return;
    if (e.target.closest("#r-back")) { exitReader(); return; }
    if (e.target.closest("#r-mark")) { toggleBookmark(); return; }
    if (e.target.closest("#theme-btn")) { openThemeDlg(); return; }
    if (e.target.closest(".scroll-ch-prev")) { if (R.ch > 0) await showChapter(R.ch - 1, null); return; }
    if (e.target.closest(".scroll-ch-next")) { if (R.manifest && R.ch < R.manifest.chapterCount - 1) await showChapter(R.ch + 1, null); return; }
    if (e.target.closest("#return-pos-btn")) { returnToPrevPos(); return; }

    if (e.target.closest("#rb-prev")) { closeBar(); if (R.ch > 0) await showChapter(R.ch - 1, null); return; }
    if (e.target.closest("#rb-next")) { closeBar(); if (R.manifest && R.ch < R.manifest.chapterCount - 1) await showChapter(R.ch + 1, null); return; }
    if (e.target.closest("#rb-toc")) { closeBar(); openTocSheet(); return; }
    if (e.target.closest("#rb-set")) { closeBar(); openThemeDlg(); return; }
    if (e.target.closest("#rbar")) return;
    if (e.target.closest(".reader-top") || e.target.closest(".reader-foot")) return;
    if (e.target.closest(".return-pos-btn")) return;
    if (e.target.closest(".side-panel") || e.target.closest(".side-resizer") || e.target.closest(".dlg-mask") || e.target.closest(".sheet") || e.target.closest(".sheet-mask")) return;
    if (e.target.closest(".anno-pop") || e.target.closest("#anno-pop")) return;
    if (e.target.closest(".hl-pop") || e.target.closest("#hl-pop")) return;

    // 划选文字松手后的 click 不触发翻页 / 底部工具栏
    if (selStillActive()) return;

    var route = popupRoute(e.target);
    if (route) {
      if (route.anno) {
        pinAnnoPop(route.anno.id);
        showAnnoPop(route.anno, route.anchor, e);
      } else showHlPop(route.anchor, route.seq, e);
      return;
    }

    // 点击阅读区左右边缘翻页；点击中间区域统一切换 .reader.bar-open（顶栏与底栏同时显示 / 同时隐藏）
    if (isScrollMode()) { toggleBar(); return; }
    var vr = rViewport.getBoundingClientRect();
    var relX = vr.width > 0 ? (e.clientX - vr.left) / vr.width : (e.clientX / Math.max(1, window.innerWidth));
    if (relX < 0.30) turnPage(-1);
    else if (relX > 0.70) turnPage(1);
    else toggleBar();
  });

  // Esc 分层处理：先关弹层/浮层，无弹层时返回书架
  function handleReaderEscape() {
    var active = document.activeElement;
    var inChatInput = active && active === $("chat-input");
    var inAnnoInput = active && active === $("anno-pop-input");
    if (inChatInput && active.blur) active.blur();
    if (inAnnoInput && active.blur) active.blur();
    var dlg = document.querySelector(".dlg-mask.open");
    if (dlg) { dlg.classList.remove("open"); return; }
    if (document.querySelector(".sheet.open")) { closeSheet(); return; }
    if ($("anno-pop") && ($("anno-pop").classList.contains("open") || R.annoPopId)) { hideAnnoPop(true); return; }
    if (R.hlPopSeq !== null || $("hl-pop").classList.contains("open")) { hideHlPop(); return; }
    if (selMenuEl && selMenuEl.classList.contains("open")) { closeSelMenu(); return; }
    // 焦点在聊天输入框时第一次 Esc 仅退出输入焦点，再按一次才返回书架
    if (inChatInput || inAnnoInput) return;
    if (reader.classList.contains("bar-open")) closeBar();
    exitReader();
  }

  /* ── 顶部/底部功能栏统一显隐：仅监听左侧阅读区 .reader-main 的 mousemove（顶栏已移入 .reader-main 内，不越界覆盖右侧面板） ── */
  var mainEl = $("reader-main");
  function handleMainMouseMove(e) {
    if (!reader.classList.contains("open")) return;
    var top = mainEl ? mainEl.getBoundingClientRect().top : 0;
    var y = typeof e.clientY === "number" ? e.clientY : -1;
    var inTopZone = y >= 0 && y - (top || 0) <= TOP_HOT_ZONE;
    var inTopEl = Boolean(e.target && e.target.closest && e.target.closest(".reader-top"));
    if (inTopZone || inTopEl || R.sliderDragging) showTop();
    else if (!reader.classList.contains("bar-open")) scheduleHideTop(BAR_HIDE_DELAY);
    var inBottomZone = inBottomHotZone(e);
    var inBarEl = Boolean(e.target && e.target.closest && e.target.closest("#rbar"));
    if (inBottomZone || inBarEl) showBottom();
    else if (!reader.classList.contains("bar-open")) scheduleHideBottom(BAR_HIDE_DELAY);
  }
  if (mainEl) {
    mainEl.addEventListener("mousemove", handleMainMouseMove);
    mainEl.addEventListener("mouseleave", function () {
      if (reader.classList.contains("bar-open")) return;
      scheduleHideTop(0);
      scheduleHideBottom(0);
    });
  }
  reader.addEventListener("mouseleave", function () {
    if (reader.classList.contains("bar-open")) return;
    scheduleHideTop(0);
    scheduleHideBottom(0);
  });
  var topEl = reader.querySelector(".reader-top");
  if (topEl) {
    topEl.addEventListener("mouseenter", function () { R.barHoverTop = true; showTop(); });
    topEl.addEventListener("mouseleave", function () {
      R.barHoverTop = false;
      if (!R.sliderDragging && !reader.classList.contains("bar-open")) scheduleHideTop(BAR_HIDE_DELAY);
    });
  }
  var rbarEl = $("rbar");
  if (rbarEl) {
    rbarEl.addEventListener("mouseenter", function () { R.barHoverBottom = true; showBottom(); });
    rbarEl.addEventListener("mouseleave", function () {
      R.barHoverBottom = false;
      if (!R.sliderDragging && !reader.classList.contains("bar-open")) scheduleHideBottom(BAR_HIDE_DELAY);
    });
  }

  // 键盘翻页（分页模式支持左右/上下/PageUp/PageDown/空格；输入框聚焦或弹层打开时不拦截）
  document.addEventListener("keydown", function (e) {
    if (!reader.classList.contains("open")) return;
    if (e.key === "Escape") {
      handleReaderEscape();
      return;
    }
    var active = document.activeElement;
    if (active && (/^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName) || active.isContentEditable)) return;
    if (document.querySelector(".dlg-mask.open, .sheet.open, .overlay.open")) return;
    if (isScrollMode()) return;

    if (e.key === "ArrowLeft" || e.key === "ArrowUp" || e.key === "PageUp") {
      e.preventDefault();
      closeBar();
      closeSelMenu();
      hideHlPop();
      turnPage(-1);
    } else if (e.key === "ArrowRight" || e.key === "ArrowDown" || e.key === "PageDown" || e.key === " ") {
      e.preventDefault();
      closeBar();
      closeSelMenu();
      hideHlPop();
      turnPage(1);
    }
  });

  // 鼠标滚轮翻页（分页模式下滚轮直接翻上/下一页；竖直滚动模式下保留原生平滑滚动）
  var lastWheelTurnAt = 0;
  rViewport.addEventListener("wheel", function (e) {
    if (!reader.classList.contains("open") || isScrollMode()) return;
    if (document.querySelector(".dlg-mask.open, .sheet.open, .overlay.open")) return;
    e.preventDefault();
    var delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    if (Math.abs(delta) < 4) return;
    var now = Date.now();
    if (now - lastWheelTurnAt < 240) return;
    lastWheelTurnAt = now;
    closeBar();
    closeSelMenu();
    hideHlPop();
    turnPage(delta > 0 ? 1 : -1);
  }, { passive: false });

  // 滚动时自动收起右键菜单
  rViewport.addEventListener("scroll", function () { closeSelMenu(); }, { passive: true });

  // 竖直滚动模式下节流同步当前可见段落进度与心跳
  var scrollSyncTimer = null;
  rViewport.addEventListener("scroll", function () {
    if (R.resizing || !reader.classList.contains("open") || !isScrollMode()) return;
    if (R.hlPopSeq !== null && !R.suppressHlScrollHide) hideHlPop();
    if (scrollSyncTimer) return;
    scrollSyncTimer = setTimeout(function () {
      scrollSyncTimer = null;
      updateScrollProgress({ sendPageBeat: true });
    }, 140);
  });

  /* ── 默认自由划选文本 + 右键菜单（复制 / 批注；#hl-pop 内为 复制 / 评论） ── */
  function repaintPara(paraIdx, extraAnno) {
    var ch = R.chapters[R.ch];
    var p = rFlow.querySelector('p[data-i="' + paraIdx + '"]');
    if (!p || !ch) return;
    var annos = R.annos.filter(function (a) { return a.seq - ch.baseSeq === paraIdx; });
    if (extraAnno) annos.push(extraAnno);
    var seq = ch.baseSeq + paraIdx;
    var hl = highlightMapFor()[seq];
    p.innerHTML = renderParaHtml(ch.paragraphs[paraIdx], annos, hl);
  }

  // 当前是否存在有效的非空选区（用于避免拖选松手后的 click 误触翻页/工具栏）
  function selStillActive() {
    var sel = window.getSelection && window.getSelection();
    if (!sel) return false;
    var txt = String(sel.toString ? sel.toString() : "").trim();
    if (!txt.length) return false;
    var anchor = sel.anchorNode;
    if (!anchor) return false;
    var anchorEl = anchor.nodeType === 1 ? anchor : anchor.parentElement;
    if (anchorEl && rFlow.contains(anchorEl)) return true;
    return false;
  }

  // 等 DOM 宽度完成重排后再执行（优先 rAF，jsdom 等无异步 rAF 环境安全兜底为 setTimeout）
  function runAfterLayout(fn, delay) {
    var ran = false;
    var run = function () {
      if (ran) return;
      ran = true;
      try { fn(); } catch (e) { /* 避免异步回调异常打断阅读 */ }
    };
    if (typeof window.requestAnimationFrame === "function") {
      var id = 0;
      try { id = window.requestAnimationFrame(run); } catch (e) { id = 0; }
      setTimeout(run, 200);
      if (!id) setTimeout(run, 30);
    } else {
      setTimeout(run, typeof delay === "number" ? delay : 30);
    }
  }

  function textLenOf(node) {
    if (!node) return 0;
    if (node.nodeType === 3) return node.textContent.length;
    if (node.nodeType === 1) {
      if (node.classList && node.classList.contains("bub")) return 0;
      return String(node.textContent || "").length;
    }
    return 0;
  }

  // 把选区在 p[data-i] 内文本节点的偏移映射为原始段落字符偏移：
  // 只遍历文本节点并跳过 .bub（批注圆点）等非原文装饰节点；.hl-mark / .seg 只包裹原文文字，偏移天然连续。
  function paraTextOffset(paraEl, container, offset) {
    if (!paraEl || !container) return null;
    if (container.nodeType === 1) {
      if (!paraEl.contains(container)) return null;
      // 元素容器：offset 是子节点索引，换算为该元素内此索引之前的原文文本总长
      var inner = 0;
      for (var k = 0; k < offset && k < container.childNodes.length; k += 1) inner += textLenOf(container.childNodes[k]);
      // 再累加该元素之前、位于段落内的文本长度
      var before = 0;
      var w0 = document.createTreeWalker(paraEl, NodeFilter.SHOW_TEXT);
      var t0;
      while ((t0 = w0.nextNode())) {
        if (t0.parentElement && t0.parentElement.closest(".bub")) continue;
        if (container.contains(t0)) break;
        before += t0.textContent.length;
      }
      return before + inner;
    }
    if (container.nodeType !== 3 || !paraEl.contains(container)) return null;
    if (container.parentElement && container.parentElement.closest(".bub")) return null;
    var total = 0;
    var walker = document.createTreeWalker(paraEl, NodeFilter.SHOW_TEXT);
    var n;
    while ((n = walker.nextNode())) {
      if (n.parentElement && n.parentElement.closest(".bub")) continue;
      if (n === container) return total + Math.max(0, Math.min(n.textContent.length, offset));
      total += n.textContent.length;
    }
    // 容器文本节点不在遍历结果里（例如边界落在元素上）：返回段落末尾
    return total;
  }

  // 将当前 window.getSelection() 解析为精确的单段锚点快照 { text, chapter, paraIdx, startOff, endOff, quote }
  function captureSelectionSnap() {
    var sel = window.getSelection && window.getSelection();
    if (!sel || !sel.rangeCount) return null;
    var rawText = String(sel.toString ? sel.toString() : "");
    if (!rawText.trim()) return null;
    var range = sel.getRangeAt(0);
    var anchorNode = range.startContainer;
    var anchorEl = anchorNode.nodeType === 1 ? anchorNode : anchorNode.parentElement;
    var startPara = anchorEl && anchorEl.closest ? anchorEl.closest("p[data-i]") : null;
    if (!startPara || !rFlow.contains(startPara)) return null;
    var ch = R.chapters[R.ch];
    if (!ch) return null;
    var paraIdx = Number(startPara.dataset.i);
    var paraText = ch.paragraphs[paraIdx];
    if (typeof paraText !== "string" || !paraText.length) return null;
    var startOff = paraTextOffset(startPara, range.startContainer, range.startOffset);
    if (startOff === null) return null;
    // 结束位置：若跨段则自动收敛到起始段落末尾，保证后端 /api/annotations 单段校验 100% 通过
    var endEl = range.endContainer.nodeType === 1 ? range.endContainer : range.endContainer.parentElement;
    var endPara = endEl && endEl.closest ? endEl.closest("p[data-i]") : null;
    var endOff;
    if (endPara === startPara) {
      endOff = paraTextOffset(startPara, range.endContainer, range.endOffset);
      if (endOff === null) endOff = paraText.length;
    } else {
      endOff = paraText.length;
    }
    if (endOff < startOff) { var tmp = startOff; startOff = endOff; endOff = tmp; }
    startOff = Math.max(0, Math.min(paraText.length, startOff));
    endOff = Math.max(0, Math.min(paraText.length, endOff));
    if (endOff <= startOff) {
      // 零宽选区兜底：至少覆盖一个字符
      if (startOff >= paraText.length) startOff = Math.max(0, paraText.length - 1);
      endOff = Math.min(paraText.length, startOff + 1);
    }
    var quote = paraText.slice(startOff, endOff);
    if (!quote.length) return null;
    return { text: quote, chapter: R.ch, paraIdx: paraIdx, startOff: startOff, endOff: endOff, quote: quote };
  }

  function showSelMenu(x, y) {
    if (!selMenuEl) return;
    // 高能随评内右键（#hl-pop）：只提供「复制」与「评论」；正文右键（rFlow）：提供「复制」与「批注」
    var inPopup = R.selMenuContext === "hl-pop" || R.selMenuContext === "anno-pop";
    var copyBtn = $("sel-copy");
    var annoBtn = $("sel-annotate");
    var commentBtn = $("sel-comment");
    if (copyBtn) copyBtn.style.display = "";
    if (annoBtn) annoBtn.style.display = inPopup ? "none" : "";
    if (commentBtn) commentBtn.style.display = inPopup ? "" : "none";
    selMenuEl.classList.add("open");
    var mr = selMenuEl.getBoundingClientRect();
    var mw = mr.width || 110;
    var mh = mr.height || 84;
    var vw = window.innerWidth || 1024;
    var vh = window.innerHeight || 768;
    var left = Math.max(8, Math.min(vw - mw - 8, x + 4));
    var top = Math.max(8, Math.min(vh - mh - 8, y + 4));
    selMenuEl.style.left = left + "px";
    selMenuEl.style.top = top + "px";
  }
  function closeSelMenu() {
    if (selMenuEl) selMenuEl.classList.remove("open");
  }

  function legacyCopy(text) {
    try {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "readonly");
      ta.style.position = "fixed";
      ta.style.left = "-9999px";
      ta.style.top = "0";
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand ? document.execCommand("copy") : false; } catch (e2) { ok = false; }
      document.body.removeChild(ta);
      return ok !== false;
    } catch (e3) { return false; }
  }
  function copyText(text) {
    // 优先异步剪贴板 API；不可用时回退隐藏 textarea + execCommand("copy")
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        return Promise.resolve(navigator.clipboard.writeText(text)).then(function () { return true; }).catch(function () { return legacyCopy(text); });
      }
    } catch (e) { /* fall through */ }
    return Promise.resolve(legacyCopy(text));
  }

  // 在正文阅读区右键：有选区则弹出自定义菜单（复制 / 批注）；无选区不弹菜单
  rFlow.addEventListener("contextmenu", function (e) {
    if (!reader.classList.contains("open")) return;
    if (document.querySelector(".dlg-mask.open, .sheet.open")) return;
    var snap = captureSelectionSnap();
    if (!snap) { closeSelMenu(); return; }
    if (e.preventDefault) e.preventDefault();
    closeSelMenu();
    R.pendingSel = snap;
    R.selMenuContext = "flow";
    showSelMenu(typeof e.clientX === "number" ? e.clientX : 120, typeof e.clientY === "number" ? e.clientY : 160);
  });
  // 两种浮层共用划选菜单，引用片段送到各自的输入框。
  (function initHlPopContextMenu() {
    ["hl-pop", "anno-pop"].forEach(function (id) {
      var pop = $(id);
      pop.addEventListener("contextmenu", function (e) {
        if (!reader.classList.contains("open")) return;
        var sel = window.getSelection && window.getSelection();
        var txt = sel ? String(sel.toString ? sel.toString() : "").trim() : "";
        if (!txt) return;
        var node = sel.anchorNode;
        var el = node && node.nodeType === 1 ? node : node && node.parentElement;
        if (!el || !pop.contains(el)) return;
        if (e.preventDefault) e.preventDefault();
        closeSelMenu();
        R.pendingSel = { text: txt, from: id };
        R.selMenuContext = id;
        showSelMenu(typeof e.clientX === "number" ? e.clientX : 120, typeof e.clientY === "number" ? e.clientY : 160);
      });
    });
  })();
  document.addEventListener("mousedown", function (e) {
    if (selMenuEl && selMenuEl.classList.contains("open") && !e.target.closest("#sel-menu")) closeSelMenu();
  });
  if (selMenuEl) {
    selMenuEl.addEventListener("click", async function (e) {
      var btn = e.target.closest("button");
      if (!btn) return;
      var action = btn.dataset.action;
      var snap = R.pendingSel;
      var ctx = R.selMenuContext;
      closeSelMenu();
      if (!snap) return;
      if (action === "copy") {
        var ok = await copyText(snap.text);
        toast(ok ? "已复制" : "复制失败");
        return;
      }
      if (action === "comment") {
        // 把所选片段带入/聚焦到 #hl-pop 下方的回复输入框
        var input = $(snap.from + "-input");
        if (input) {
          var cur = input.value.trim();
          input.value = cur ? (cur + "「" + snap.text + "」") : ("「" + snap.text + "」");
          try { input.focus(); } catch (e2) { /* ignore */ }
          if (input.setSelectionRange) { try { input.setSelectionRange(input.value.length, input.value.length); } catch (e3) { /* ignore */ } }
        }
        toast("已带入回复框");
        return;
      }
      if (action === "annotate") {
        if (ctx === "hl-pop" || snap.from === "hl-pop") {
          toast("高能随评请用「评论」带入回复框");
          return;
        }
        openSheet("create", null, {});
      }
    });
  }

  /* ══════════ 高能段评：后台扫描 + 气泡浮层 ══════════ */

  function requestHighlights(chapterIdx) {
    if (!R.book) return Promise.resolve([]);
    if (R.highlights[chapterIdx] && !R.highlights[chapterIdx].__prefill) return Promise.resolve(R.highlights[chapterIdx]);
    if (R.highlightsLoading[chapterIdx]) return R.highlightsLoading[chapterIdx];
    var pending = R.highlightsLoading;
    var task = (async function () {
      try {
        // 合并前行为：后台静默扫描整章（光标传全书最大 seq 以取整章结果），可见性由前端按 cursorSeq 动态控制：
        // 只渲染 seq <= cursorSeq 的段落气泡，避免拖动滑块时重复请求。
        var res = await apiPost("/highlights", {
          bookId: R.book.bookId,
          chapterIdx: chapterIdx,
          cursorSeq: maxSeq(),
          allowCloud: window.BBManager ? Boolean(window.BBManager.allowed()) : true,
        });
        if (pending !== R.highlightsLoading) return [];
        var prefilled = R.highlights[chapterIdx] && R.highlights[chapterIdx].__prefill ? R.highlights[chapterIdx] : [];
        var fresh = (res.highlights || []).map(function (h) { return Object.assign({ ch: chapterIdx }, h); });
        if (prefilled.length) {
          fresh = fresh.filter(function (x) {
            return !prefilled.some(function (old) {
              return Number(old.seq) === Number(x.seq) && Number(old.startOff) === Number(x.startOff) && Number(old.endOff) === Number(x.endOff);
            });
          });
        }
        R.highlights[chapterIdx] = fresh.concat(prefilled.filter(function (old) {
          return !fresh.some(function (x) {
            return Number(x.seq) === Number(old.seq) && Number(x.startOff) === Number(old.startOff) && Number(x.endOff) === Number(old.endOff);
          });
        }));
      } catch (e) {
        if (pending !== R.highlightsLoading) return [];
        if (!Array.isArray(R.highlights[chapterIdx])) R.highlights[chapterIdx] = [];
      } finally {
        delete pending[chapterIdx];
      }
      if (pending === R.highlightsLoading) {
        renderAnnoPane();
        if (overlayBook.classList.contains("open")) renderBookList();
        refreshAnnos();
      }
      // 若仍在当前章且阅读器打开，轻量刷新荧光笔划可见性（不打断当前位置）
      if (R.ch === chapterIdx && R.chapters[R.ch] && reader.classList.contains("open")) {
        rerenderBubblesForCursor();
        if ($("hl-pop").classList.contains("open") && R.hlPopSeq !== null) {
          var anchor = rFlow.querySelector('.hl-mark[data-seq="' + R.hlPopSeq + '"]');
          if (anchor) positionPopAvoidingAnchor($("hl-pop"), anchor);
        }
      }
      return R.highlights[chapterIdx] || [];
    })();
    pending[chapterIdx] = task;
    return task;
  }

  function rerenderBubblesForCursor() {
    if (!R.manifest || !R.chapters[R.ch] || !reader.classList.contains("open")) return;
    // 只精准重绘当前章里受高能荧光笔划影响的段落（句级偏移），不打断页码/滚动位置与人工划线
    var ch = R.chapters[R.ch];
    var hlMap = highlightMapFor();
    var touched = {};
    (R.highlights[R.ch] || []).forEach(function (h) { touched[h.seq] = true; });
    rFlow.querySelectorAll("p[data-seq]").forEach(function (p) {
      var seq = Number(p.dataset.seq);
      if (!touched[seq] && !p.querySelector(".hl-mark")) return;
      var paraIdx = Number(p.dataset.i);
      if (Number.isInteger(paraIdx)) repaintPara(paraIdx, null);
    });
  }

  function showHlPop(anchorEl, seq, evt) {
    clearTimeout(R.hlHoverTimer);
    R.hlPinned = true;
    openHlPopAt(anchorEl, seq, evt);
  }
  /* ══════════ 书友随评共享的 AI 跟帖回复（#hl-pop 与 #anno-pop 共用：2–3 秒拟人延迟、严守防剧透门禁） ══════════ */
  async function requestAnnoAiReply(anno, message, opts) {
    opts = opts || {};
    var bookId = R.book && R.book.bookId;
    if (!bookId || !anno) return null;
    if (window.BBManager && !(await window.BBManager.beforeAI())) return null;
    if (bookId!==R.book?.bookId) return null;
    var startedAt = Date.now();
    var targetDelay = chatTargetDelay();
    var res = null;
    try {
      res = await apiPost("/annotations/" + encodeURIComponent(bookId) + "/" + encodeURIComponent(anno.id) + "/ai-reply", {
        cursorSeq: R.cursorSeq,
        currentSeq: R.cursorSeq,
        message: message || "",
      });
      await awaitTypingPace(startedAt, targetDelay);
      if (res && res.comment) {
        anno.comments = Array.isArray(anno.comments) ? anno.comments : [];
        anno.comments.push(res.comment);
      }
      if (res && res.llmError) notifyLlmError(res.llmError);
    } catch (e2) {
      await awaitTypingPace(startedAt, targetDelay);
      anno.comments = Array.isArray(anno.comments) ? anno.comments : [];
      anno.comments.push({ id: "local-err-" + Date.now(), author: "ai", text: "（书友暂时没接上话：" + e2.message + "）", createdAt: new Date().toISOString() });
    }
    if (opts.onUpdate) opts.onUpdate();
    // 默认不整章重绘（评论追加不影响正文红圈），避免打断阅读位置；仅在明确需要时重绘
    await refreshAnnos({ rerender: opts.rerender === true });
    return res;
  }

  // 浮层渲染：斜切三格进度格（data-level / aria-label / hl-lv-cell）+ 随评文案 + seq 标签
  /* ══════════ 浮层智能避让定位算法（统一用于 #hl-pop 与 #anno-pop） ══════════
   * 计算 anchorEl.getClientRects() 的完整联合包围盒（覆盖跨行划词的完整区域），
   * 按「正下方 → 正上方 → 右侧 / 左侧」顺序寻找完全不与包围盒重叠且落在可视窗口内的位置（留 10px 呼吸间距）；
   * 仅当四个方向都无可避免超出视口时，才做视口内最小重叠贴边兜底。 */
  var POP_GAP = 10;
  var POP_MARGIN = 8;

  function anchorBBox(anchorEl) {
    var rects = [];
    try {
      if (anchorEl && typeof anchorEl.getClientRects === "function") {
        var list = anchorEl.getClientRects();
        for (var i = 0; i < list.length; i += 1) {
          var r = list[i];
          if (r && (r.width > 0 || r.height > 0 || r.left || r.top || r.right || r.bottom)) rects.push(r);
        }
      }
    } catch (e) { rects = []; }
    if (!rects.length && anchorEl && typeof anchorEl.getBoundingClientRect === "function") {
      var br = anchorEl.getBoundingClientRect();
      if (br) rects.push(br);
    }
    if (!rects.length) return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
    var top = Infinity, bottom = -Infinity, left = Infinity, right = -Infinity;
    rects.forEach(function (r) {
      top = Math.min(top, Number(r.top) || 0);
      bottom = Math.max(bottom, Number(r.bottom) || 0);
      left = Math.min(left, Number(r.left) || 0);
      right = Math.max(right, Number(r.right) || 0);
    });
    if (!isFinite(top) || !isFinite(bottom)) { top = 0; bottom = 0; }
    if (!isFinite(left) || !isFinite(right)) { left = 0; right = 0; }
    return { top: top, bottom: bottom, left: left, right: right, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  }

  function positionPopAvoidingAnchor(pop, anchorEl) {
    if (!pop) return;
    var popRect = pop.getBoundingClientRect ? pop.getBoundingClientRect() : null;
    var pw = (popRect && popRect.width) || pop.offsetWidth || 320;
    var ph = (popRect && popRect.height) || pop.offsetHeight || 240;
    var vw = window.innerWidth || document.documentElement.clientWidth || 1024;
    var vh = window.innerHeight || document.documentElement.clientHeight || 768;
    var box = anchorBBox(anchorEl);
    var gap = POP_GAP;
    var m = POP_MARGIN;
    var clampLeft = function (x) { return Math.max(m, Math.min(vw - pw - m, x)); };
    var clampTop = function (y) { return Math.max(m, Math.min(vh - ph - m, y)); };
    // 理想：水平居中对齐包围盒，且夹在视口内
    var idealLeft = clampLeft(box.left + box.width / 2 - pw / 2);
    var below = box.bottom + gap;
    var above = box.top - gap - ph;
    var rightX = box.right + gap;
    var leftX = box.left - gap - pw;
    var pos = null;
    // 1) 正下方：完整落入视口且与包围盒完全不重叠
    if (below >= m && below + ph <= vh - m && below >= box.bottom) {
      pos = { left: idealLeft, top: below };
    }
    // 2) 正上方
    if (!pos && above >= m && above + ph <= vh - m && above + ph <= box.top) {
      pos = { left: idealLeft, top: above };
    }
    // 3) 右侧 / 左侧
    if (!pos && rightX >= m && rightX + pw <= vw - m && rightX >= box.right) {
      pos = { left: rightX, top: clampTop(box.top + box.height / 2 - ph / 2) };
    }
    if (!pos && leftX >= m && leftX + pw <= vw - m && leftX + pw <= box.left) {
      pos = { left: leftX, top: clampTop(box.top + box.height / 2 - ph / 2) };
    }
    // 4) 四个方向都无可避免超出视口：选重叠最少且留在视口内的贴边位置兜底
    if (!pos) {
      var candidates = [
        { left: idealLeft, top: clampTop(below) },
        { left: idealLeft, top: clampTop(above) },
        { left: clampLeft(rightX), top: clampTop(box.top + box.height / 2 - ph / 2) },
        { left: clampLeft(leftX), top: clampTop(box.top + box.height / 2 - ph / 2) },
      ];
      var overlapArea = function (cand) {
        var ox = Math.max(0, Math.min(cand.left + pw, box.right) - Math.max(cand.left, box.left));
        var oy = Math.max(0, Math.min(cand.top + ph, box.bottom) - Math.max(cand.top, box.top));
        return ox * oy;
      };
      candidates.sort(function (a, b) { return overlapArea(a) - overlapArea(b); });
      pos = candidates[0];
    }
    pop.style.left = Math.round(pos.left) + "px";
    pop.style.top = Math.round(pos.top) + "px";
    pop.dataset.avoidTop = String(Math.round(pos.top));
    pop.dataset.avoidLeft = String(Math.round(pos.left));
    return pos;
  }

  function openHlPopAt(anchorEl, seq, evt) {
    if (R.hlHideTimer) { clearTimeout(R.hlHideTimer); R.hlHideTimer = null; }
    var hl = hlBySeq(seq);
    if (!hl) return;
    hideAnnoPop(true);
    R.hlPopSeq = seq;
    var pop = $("hl-pop");
    var lv = $("hl-pop-lv");
    var level = [1, 2, 3].indexOf(Number(hl.level)) >= 0 ? Number(hl.level) : 1;
    lv.className = "hl-pop-lv lv" + level;
    lv.dataset.level = String(level);
    lv.setAttribute("aria-label", "共鸣度 " + level + "/3");
    lv.innerHTML = "";
    for (var ci = 0; ci < 3; ci += 1) {
      var cell = document.createElement("i");
      cell.className = "hl-lv-cell" + (ci < level ? " on" : "");
      cell.dataset.filled = ci < level ? "1" : "0";
      cell.setAttribute("aria-hidden", "true");
      lv.appendChild(cell);
    }
    $("hl-pop-title").innerHTML = renderAssistantHtml(hl.tag || "书友随评", null, seq);
    $("hl-pop-comment").innerHTML = renderAssistantHtml(hl.comment, null, seq);
    $("hl-pop-tag").textContent = "seq " + hl.seq + " · 书友随评";
    renderHlPopThread(seq, hl);
    pop.classList.add("open");
    // 统一走智能避让定位：始终避开被批注文字的完整包围盒，不遮挡原文
    positionPopAvoidingAnchor(pop, anchorEl);
  }
  function hideHlPop() {
    if (R.hlHoverTimer) { clearTimeout(R.hlHoverTimer); R.hlHoverTimer = null; }
    if (R.hlHideTimer) { clearTimeout(R.hlHideTimer); R.hlHideTimer = null; }
    R.hlPinned = false;
    R.hlPopSeq = null;
    $("hl-pop").classList.remove("open");
  }
  $("hl-pop-close").addEventListener("click", hideHlPop);

  // 高能短评浮层：鼠标移入 .hl-mark 直接弹出（约 100ms 轻防抖防扫过误触），移入 #hl-pop 保持打开，
  // 移出 .hl-mark 与 #hl-pop 后约 240ms 自动收起；点击依然兼容（点击后可复制文案）。
  function hlBySeq(seq) {
    return highlightMapFor()[seq] || null;
  }
  function scheduleHideHlPop(delay) {
    if (R.hlPinned || R.hlAiSending || R.hlSending) return;
    if (R.hlHideTimer) clearTimeout(R.hlHideTimer);
    R.hlHideTimer = setTimeout(function () {
      R.hlHideTimer = null;
      if ($("hl-pop").matches && (function () { try { return $("hl-pop").matches(":hover"); } catch (e) { return false; } })()) return;
      var active = document.activeElement;
      if (active && $("hl-pop").contains(active)) return;
      hideHlPop();
    }, typeof delay === "number" ? delay : 240);
  }
  // 旧版随评回复只持久化了首条 AI 评论。
  function fromHighlight(a) {
    if (typeof a.fromHighlight === "boolean" && a.createdBy !== "ai") return a.fromHighlight;
    return a.createdBy === "ai" || a.comments?.[0]?.author === "ai";
  }
  function popupRoute(target) {
    var anchor = target.closest(".seg, .bub, .hl-mark");
    if (!anchor) return null;
    var seg = target.closest(".seg, .bub");
    var ids = seg ? (seg.dataset.ids || seg.dataset.id || "").split(",") : [];
    var annos = ids.map(annoById).filter(Boolean);
    var direct = annos.find(function (a) { return !fromHighlight(a); });
    if (direct) return { anno: direct, anchor: seg };
    var mark = target.closest(".hl-mark") || anchor.querySelector(".hl-mark");
    var seq = mark ? Number(mark.dataset.seq) : annos.length ? annos[0].seq : null;
    if (seq !== null && hlBySeq(seq)) return { seq: seq, anchor: mark || anchor };
    return annos.length && seq <= friendCap() ? { anno: annos[0], anchor: seg } : null;
  }

  rFlow.addEventListener("mouseover", function (e) {
    if (!reader.classList.contains("open")) return;
    var route = popupRoute(e.target);
    if (!route) return;
    clearTimeout(R.annoHoverTimer);
    clearTimeout(R.hlHoverTimer);
    if (route.anno) {
      clearTimeout(R.annoHideTimer);
      R.annoHoverTimer = setTimeout(function () {
        if (R.annoPopId !== route.anno.id) {
          R.annoPinned = false;
          showAnnoPop(route.anno, route.anchor, e);
        }
      }, 100);
    } else {
      clearTimeout(R.hlHideTimer);
      R.hlHoverTimer = setTimeout(function () {
        if (R.hlPopSeq !== route.seq) {
          R.hlPinned = false;
          openHlPopAt(route.anchor, route.seq, e);
        }
      }, 100);
    }
  });
  rFlow.addEventListener("mouseout", function (e) {
    if (!e.target.closest(".hl-mark, .seg, .bub")) return;
    clearTimeout(R.annoHoverTimer);
    clearTimeout(R.hlHoverTimer);
    var to = e.relatedTarget;
    if (to && to.closest && to.closest("#hl-pop, #anno-pop")) return;
    if (R.annoPopId) scheduleHideAnnoPop(240);
    if (R.hlPopSeq !== null) scheduleHideHlPop(240);
  });
  (function () {
    var pop = $("hl-pop");
    if (!pop) return;
    pop.addEventListener("mouseenter", function () {
      if (R.hlHideTimer) { clearTimeout(R.hlHideTimer); R.hlHideTimer = null; }
    });
    pop.addEventListener("mouseleave", function () {
      if (R.hlPopSeq !== null && $("hl-pop").classList.contains("open")) scheduleHideHlPop(240);
    });
  })();
  /* ══════════ #hl-pop 书友随评内嵌回复线程：像读者批注一样直接回复/聊天，并自动触发 AI 书友跟帖 ══════════ */

  // 找到该高能句对应的批注（同一本书、同一段落、且锚点与高能句重叠）
  function annoForHl(seq, hl) {
    var list = (R.annos || []).filter(function (a) {
      if (!a || Number(a.seq) !== Number(seq)) return false;
      if (!hl) return true;
      var hs = Number(hl.startOff), he = Number(hl.endOff);
      if (!Number.isInteger(hs) || !Number.isInteger(he) || he <= hs) return true;
      return Number(a.startOff) < he && Number(a.endOff) > hs;
    });
    if (!list.length) return null;
    return list.find(fromHighlight) || null;
  }

  function visibleComments(anno) {
    return (anno?.comments || []).filter(function (c) {
      return c.author !== "ai" || (c.cursorSeq == null ? anno.seq : c.cursorSeq) <= friendCap();
    });
  }

  function renderHlPopThread(seq, hl) {
    var list = $("hl-pop-comments");
    if (!list) return;
    var anno = annoForHl(seq, hl);
    R.hlPopAnnoId = anno ? anno.id : null;
    var cmts = visibleComments(anno);
    if (hl && cmts[0] && cmts[0].author === "ai" && cmts[0].text === hl.comment) cmts.shift();
    var html = cmts.map(function (c) {
      var isHuman = c.author === "human";
      return '<div class="anno-pop-cmt by-' + esc(c.author || "human") + '">' +
        '<div class="avatar">' + (isHuman ? "我" : "书") + '</div>' +
        '<div class="anno-pop-cmt-body">' +
          '<div class="anno-pop-cmt-meta">' + (isHuman ? "我" : "书友") + (c.createdAt ? " · " + fmtTime(c.createdAt) : "") + '</div>' +
          '<div class="anno-pop-cmt-text">' + (c.author === "human" ? esc(c.text) : renderAssistantHtml(c.text, null, anno.seq)) + '</div>' +
        '</div></div>';
    }).join("");
    list.innerHTML = html;
    list.scrollTop = list.scrollHeight;
  }

  async function sendHlPopReply(extraText) {
    if (R.hlSending || R.hlAiSending || !R.book) return;
    var seq = R.hlPopSeq;
    var hl = seq === null || seq === undefined ? null : hlBySeq(seq);
    if (seq === null || seq === undefined || !hl) return;
    var input = $("hl-pop-input");
    var text = typeof extraText === "string" && extraText.length ? extraText.trim() : (input ? input.value.trim() : "");
    if (!text) return;
    R.hlSending = true;
    if (input && !extraText) input.value = "";
    var sendBtn = $("hl-pop-send");
    if (sendBtn) sendBtn.disabled = true;
    var bookId = R.book.bookId;
    var anno = annoForHl(seq, hl);
    var createdNew = false;
    try {
      if (!anno) {
        // 该段尚无对应批注记录：自动以该高能句为锚点创建一条批注（带上书友原随评 + 读者的新回复）
        var ch = R.chapters[R.ch];
        if (!ch) throw new Error("章节未加载");
        var paraIdx = Math.max(0, Math.min(ch.paragraphs.length - 1, Number(seq) - ch.baseSeq));
        var paraText = String(ch.paragraphs[paraIdx] || "");
        var sOff = Number.isInteger(Number(hl.startOff)) ? Number(hl.startOff) : (hl.quote ? paraText.indexOf(hl.quote) : 0);
        if (!Number.isInteger(sOff) || sOff < 0) sOff = Math.max(0, paraText.indexOf(String(hl.quote || "")));
        var eOff = Number.isInteger(Number(hl.endOff)) && Number(hl.endOff) > sOff
          ? Number(hl.endOff)
          : Math.min(paraText.length, sOff + String(hl.quote || paraText.slice(sOff, sOff + 1)).length);
        if (eOff <= sOff || eOff > paraText.length) { sOff = 0; eOff = paraText.length; }
        if (eOff <= sOff) throw new Error("无法定位高能句锚点");
        var seed = [];
        if (hl.comment) seed.push({ author: "ai", text: String(hl.comment) });
        var created = await apiPost("/annotations", {
          bookId: bookId,
          author: "human",
          comment: text,
          chapter: R.ch,
          paraIdx: paraIdx,
          startOff: sOff,
          endOff: eOff,
          quote: String(hl.quote || paraText.slice(sOff, eOff)),
          fromHighlight: true,
          seedComments: seed,
        });
        anno = created && created.annotation;
        createdNew = Boolean(anno);
        if (anno) {
          R.annos = Array.isArray(R.annos) ? R.annos : [];
          R.annos.push(anno);
        }
      } else {
        var res = await apiPost("/annotations/" + encodeURIComponent(bookId) + "/" + encodeURIComponent(anno.id) + "/comment", { author: "human", text: text });
        if (res && res.comment) {
          anno.comments = Array.isArray(anno.comments) ? anno.comments : [];
          anno.comments.push(res.comment);
        }
      }
    } catch (e) {
      toast("发送失败：" + e.message);
      if (input && !extraText) input.value = text;
      R.hlSending = false;
      if (sendBtn) sendBtn.disabled = false;
      return;
    }
    R.hlPopAnnoId = anno ? anno.id : null;
    R.hlSending = false;
    // 新建/追加成功后实时刷新展示：先显示读者回复，等待期间安静无占位文案，时间到直接弹出书友跟帖（防剧透 2–3s 拟人延迟）
    R.hlAiSending = true;
    if (R.hlPopSeq === seq) renderHlPopThread(seq, hl);
    if (createdNew) {
      await refreshAnnos({ rerender: true });
      anno = annoById(anno.id) || anno;
    }
    if (anno) {
      await requestAnnoAiReply(anno, text, {
        rerender: false,
        onUpdate: function () { R.hlAiSending = false; },
      });
    } else {
      R.hlAiSending = false;
    }
    R.hlAiSending = false;
    if (sendBtn) sendBtn.disabled = false;
    // 若浮层仍打开着同一 seq，重新渲染最新线程
    if (R.hlPopSeq !== null && hlBySeq(R.hlPopSeq)) {
      renderHlPopThread(R.hlPopSeq, hlBySeq(R.hlPopSeq));
      var pop = $("hl-pop");
      if (pop && pop.classList.contains("open")) positionPopAvoidingAnchor(pop, currentHlAnchor());
    }
    // 回复完成后：若焦点已不在浮层内，解除锁定，让鼠标移出后仍按 240ms 自动收起
    var popEl = $("hl-pop");
    var active = document.activeElement;
    if (active && popEl && active === input) { try { input.blur(); } catch (e4) { /* ignore */ } }
    if (popEl && (!active || !popEl.contains(active))) R.hlPinned = false;
  }

  // 当前 #hl-pop 对应的 .hl-mark 锚点（用于浮层级联重排后重新避让定位）
  function currentHlAnchor() {
    if (R.hlPopSeq === null || R.hlPopSeq === undefined) return null;
    return rFlow.querySelector('.hl-mark[data-seq="' + R.hlPopSeq + '"]');
  }

  (function initHlPopReplyUi() {
    var input = $("hl-pop-input");
    if (input) {
      input.addEventListener("focus", function () { if (R.hlHideTimer) { clearTimeout(R.hlHideTimer); R.hlHideTimer = null; } });
      input.addEventListener("keydown", function (e) {
        if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendHlPopReply(); }
      });
      input.addEventListener("blur", function () {
        var pop = $("hl-pop");
        var active = document.activeElement;
        if (pop && pop.contains(active)) return;
        if (R.hlPopSeq !== null && pop && pop.classList.contains("open")) scheduleHideHlPop(240);
      });
    }
    var sendBtn = $("hl-pop-send");
    if (sendBtn) sendBtn.addEventListener("click", function () { sendHlPopReply(); });
  })();

  function annoById(id) {
    return R.annos.find(function (a) { return a.id === id; }) || null;
  }
  function renderAnnoPop(anno) {
    if (!anno) return;
    $("anno-pop-quote").textContent = anno.quote || "";
    var list = $("anno-pop-comments");
    var html = visibleComments(anno).map(function (c) {
      var isHuman = c.author === "human";
      return '<div class="anno-pop-cmt by-' + esc(c.author || "human") + '">' +
        '<div class="avatar">' + (isHuman ? "我" : "书") + '</div>' +
        '<div class="anno-pop-cmt-body">' +
          '<div class="anno-pop-cmt-meta">' + (isHuman ? "我" : "书友") + ' · ' + fmtTime(c.createdAt) + '</div>' +
          '<div class="anno-pop-cmt-text">' + (c.author === "human" ? esc(c.text) : renderAssistantHtml(c.text, null, anno.seq)) + '</div>' +
        '</div></div>';
    }).join("");
    list.innerHTML = html;
    list.scrollTop = list.scrollHeight;
  }
  function showAnnoPop(anno, anchorEl, evt) {
    if (!anno) return;
    if (R.annoHideTimer) { clearTimeout(R.annoHideTimer); R.annoHideTimer = null; }
    hideHlPop();
    R.annoPopId = anno.id;
    renderAnnoPop(anno);
    var pop = $("anno-pop");
    pop.classList.add("open");
    // 统一走智能避让定位：根据 .seg / .bub 的完整包围盒避开被批注文字
    positionPopAvoidingAnchor(pop, anchorEl);
  }
  function pinAnnoPop(id) {
    R.annoPinned = true;
    if (id && R.annoPopId !== id) {
      var anno = annoById(id);
      if (anno) renderAnnoPop(anno);
      R.annoPopId = id;
    }
  }
  function hideAnnoPop(force) {
    if (R.annoHideTimer) { clearTimeout(R.annoHideTimer); R.annoHideTimer = null; }
    if (R.annoHoverTimer) { clearTimeout(R.annoHoverTimer); R.annoHoverTimer = null; }
    if (!force && R.annoPinned) return;
    R.annoPinned = false;
    R.annoPopId = null;
    var pop = $("anno-pop");
    if (pop) pop.classList.remove("open");
  }
  function scheduleHideAnnoPop(delay) {
    if (R.annoPinned) return;
    if (R.annoHideTimer) clearTimeout(R.annoHideTimer);
    R.annoHideTimer = setTimeout(function () {
      R.annoHideTimer = null;
      if (R.annoPinned) return;
      var pop = $("anno-pop");
      if (pop && pop.matches) { try { if (pop.matches(":hover")) return; } catch (e) { /* ignore */ } }
      hideAnnoPop(false);
    }, typeof delay === "number" ? delay : 240);
  }
  (function () {
    var pop = $("anno-pop");
    if (!pop) return;
    pop.addEventListener("mouseenter", function () {
      if (R.annoHideTimer) { clearTimeout(R.annoHideTimer); R.annoHideTimer = null; }
    });
    pop.addEventListener("mouseleave", function () {
      if (R.annoPopId && $("anno-pop").classList.contains("open")) scheduleHideAnnoPop(240);
    });
    var closeBtn = $("anno-pop-close");
    if (closeBtn) closeBtn.addEventListener("click", function () { R.annoPinned = false; hideAnnoPop(true); });
    var input = $("anno-pop-input");
    if (input) {
      // 聚焦输入框时锁定浮层不自动收起
      input.addEventListener("focus", function () { R.annoPinned = true; });
      input.addEventListener("keydown", function (e) {
        if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendAnnoComment(); }
      });
    }
    var sendBtn = $("anno-pop-send");
    if (sendBtn) sendBtn.addEventListener("click", function () { sendAnnoComment(); });
  })();

  // 批注卡片内嵌聊天：先保存人工回复，再按勾选触发 AI 书友针对「划词原文 + 批注上下文」回复（同样 2–3 秒拟人延迟）
  async function sendAnnoComment() {
    if (R.annoSending || !R.book) return;
    var anno = annoById(R.annoPopId);
    if (!anno) return;
    var input = $("anno-pop-input");
    var text = input ? input.value.trim() : "";
    if (!text) return;
    R.annoPinned = true;
    R.annoSending = true;
    if (input) input.value = "";
    var sendBtn = $("anno-pop-send");
    if (sendBtn) sendBtn.disabled = true;
    try {
      var res = await apiPost("/annotations/" + encodeURIComponent(R.book.bookId) + "/" + encodeURIComponent(anno.id) + "/comment", { author: "human", text: text });
      if (res && res.comment) anno.comments.push(res.comment);
      if (R.annoPopId === anno.id) renderAnnoPop(anno);
      await refreshAnnos({ rerender: false });
    } catch (e) {
      toast("保存失败：" + e.message);
      if (input) input.value = text;
      R.annoSending = false;
      if (sendBtn) sendBtn.disabled = false;
      return;
    }
    var askEl = $("anno-pop-ask");
    var wantAi = !askEl || askEl.checked;
    if (wantAi) {
      R.annoAiSending = true;
      if (R.annoPopId === anno.id) renderAnnoPop(anno);
      await requestAnnoAiReply(anno, text, {
        rerender: false,
        onUpdate: function () { R.annoAiSending = false; if (R.annoPopId === anno.id) renderAnnoPop(anno); },
      });
      R.annoAiSending = false;
      if (R.annoPopId === anno.id) renderAnnoPop(anno);
    }
    R.annoSending = false;
    if (sendBtn) sendBtn.disabled = false;
  }

  /* ══════════ AI 书友伴读窗（不渲染任何拦截类徽章） ══════════ */

  // 按需懒加载本地离线 ECharts（不阻塞冷启动首屏，仅在首次打开图谱 Tab 时加载，0 外网依赖）
  var echartsLoadPromise = null;
  function loadEchartsLocal() {
    if (window.echarts) return Promise.resolve(window.echarts);
    if (echartsLoadPromise) return echartsLoadPromise;
    echartsLoadPromise = new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = "/vendor/echarts.min.js";
      s.async = true;
      s.onload = function () { resolve(window.echarts); };
      s.onerror = function (err) { echartsLoadPromise = null; reject(err || new Error("echarts load failed")); };
      document.head.appendChild(s);
    });
    return echartsLoadPromise;
  }

  // 延迟初始化图谱：仅在图谱 Tab 可见（容器有尺寸）时初始化，避免隐藏容器 0 尺寸告警
  function ensureGraph() {
    if (R.graph) return R.graph;
    if (!window.echarts) return null;
    if (typeof window.BookBudGraph !== "function") {
      $("graph-hint").textContent = "图谱组件未加载（web/graph.js）";
      return null;
    }
    R.graph = new window.BookBudGraph($("graph-canvas"), {
      onSelect: function (entityId) {
        R.selectedEntityId = entityId;
        renderEntityCard(entityId);
      },
    });
    R.graph.setTheme(settings.theme || "warm");
    return R.graph;
  }
  function initGraph() { /* 保留空壳：首次切到图谱 Tab 时调用 ensureGraph() */ }

  async function loadChatHistory() {
    if (!R.book) return;
    try {
      var res = await apiGet("/chat/" + encodeURIComponent(R.book.bookId));
      R.chatMessages = res.messages || [];
    } catch (e) {
      R.chatMessages = [];
    }
    renderChat();
  }

  // 只渲染正文与引用胶囊；不展示任何拦截类徽章或提示条
  function renderChat() {
    var log = $("chat-log");
    var messages = window.BBManager ? R.chatMessages : R.chatMessages.filter(function (m) { return m.cursorSeq == null || m.cursorSeq <= R.cursorSeq; });
    if (!messages.length) {
      log.innerHTML = '<div class="empty-tip">和书友聊聊刚读到的这一页吧。<br>它只知道你读到的地方，不会剧透后面。</div>';
      return;
    }
    log.innerHTML = messages.map(function (m) {
      var isUser = m.role === "user";
      var body = isUser ? esc(m.content) : renderAssistantHtml(m.content, m.citations, null, m.cursorSeq);
      return '<div class="chat-msg ' + (isUser ? "user" : "assistant") + '">' +
        '<div class="avatar">' + (isUser ? "我" : "书") + '</div>' +
        '<div class="chat-bubble">' + body + '</div></div>';
    }).join("");
    scrollChatToBottom();
  }

  // 旧对话也按纯文本展示，保留段落与引用，不解析 HTML。
  function renderAssistantHtml(text, citations, ownSeq, messageSeq) {
    var cap = Number.isInteger(messageSeq) ? Math.min(friendCap(), messageSeq) : friendCap();
    text = String(text || "")
      .replace(/^[ \t]*\x60{3}[^\n]*$/gm, "")
      .replace(/^[ \t]*(?:#{1,6}|[-*+>]|\d+[.)、])\s+/gm, "")
      .replace(/\*\*|__|~~|\x60+/g, "")
      .replace(/\*([^*\n]+)\*/g, "$1")
      .replace(/\[([^\]\n]+)\]\([^)]+\)/g, "$1")
      .replace(/^[ \t]*[：:]\s*/gm, "");
    var parts = [];
    var re = /\[\[ch:(\d+),seq:(\d+)\]\]/g;
    var last = 0;
    var m;
    var s = String(text || "").replace(/\[\[ch:[^\]\n]*\]{0,3}/gi, function (token) {
      return /^\[\[ch:\d+,seq:\d+\]\]$/.test(token) ? token : "";
    });
    var validSet = {};
    (citations || []).forEach(function (c) { validSet[c.ch + ":" + c.seq] = true; });
    while ((m = re.exec(s))) {
      if (m.index > last) parts.push(esc(s.slice(last, m.index)));
      var ch = Number(m[1]), seq = Number(m[2]);
      var chapter = seqToChapter(seq);
      
      var key = ch + ":" + seq;
      var invalid = citations && citations.length && !validSet[key];
      if (chapter && chapter.idx === ch && seq <= maxSeq() && !invalid && seq !== ownSeq && seq <= cap) parts.push('<span class="cite-pill' + (invalid ? " invalid" : "") + '" data-ch="' + ch + '" data-seq="' + seq + '" title="跳转到第' + (ch + 1) + '章 · 第' + (seq + 1) + '段">原文</span>');
      last = m.index + m[0].length;
    }
    if (last < s.length) parts.push(esc(s.slice(last)));
    return parts.join("");
  }

  function scrollChatToBottom() {
    var log = $("chat-log");
    if (log) log.scrollTop = log.scrollHeight;
  }

  document.addEventListener("click", function (e) {
    var pill = e.target.closest(".cite-pill");
    if (!pill || Number(pill.dataset.seq) > friendCap()) return;
    hideHlPop();
    hideAnnoPop(true);
    if (pill.closest("#sheet-comments")) closeSheet();
    jumpToSeq(Number(pill.dataset.seq), Number(pill.dataset.ch), { instant: true });
  });

  async function jumpToSeq(seq, chHint, opts) {
    if (!R.manifest || !Number.isInteger(seq) || seq < 0 || seq > maxSeq()) return false;
    var chapter = seqToChapter(seq);
    if (!chapter) return false;
    var chIdx = chapter.idx;
    var positioned = false;
    // 跳转离开当前阅读位置前先快照 R.returnPos（章节 + 当前屏起始段 + 页码 + scrollTop）：
    // 无论跨章跳转还是同章内跳转（例如第 150 段跳到第 10 段），只要目标位置与当前正在阅读的位置不同，
    // 都必须在跳转前记录，并在跳转完成后立即显示 #return-pos-btn。
    var cur = currentParaRange();
    var curStart = cur ? cur.seqStart : (R.manifest.chapters[R.ch] ? R.manifest.chapters[R.ch].baseSeq : 0);
    var leaving = chIdx !== R.ch || !cur || seq < cur.seqStart || seq > cur.seqEnd || seq !== curStart;
    // 连续跳转多处以「最初离开的位置」为返回锚点：已存在且当前不在该锚点时不覆盖
    if (leaving && !(R.returnPos && !isAtReturnPos())) saveReturnPos();
    R.jumping = true;
    try {
      if (chIdx !== R.ch || !R.chapters[chIdx]) await showChapter(chIdx, seq, opts);
      if (R.ch === chIdx) positioned = gotoSeqPage(seq, opts);
    } finally {
      R.jumping = false;
    }
    if (leaving && R.returnPos) showReturnPosBtn();
    else hideReturnPosBtn();
    return positioned;
  }

  /* ══════════ 网易云音乐风格「回到当前进度」圆形悬浮定位按钮（#return-pos-btn） ══════════ */

  // 记录跳转前的阅读位置（章节 + 段落 + 页码/滚动）：点击聊天引用胶囊或图谱人物「首次出场原文」离开当前位置时调用
  function saveReturnPos() {
    if (!R.manifest || !R.chapters[R.ch]) return null;
    var range = currentParaRange();
    R.returnPos = {
      ch: R.ch,
      seq: range ? range.seqStart : (R.manifest.chapters[R.ch] ? R.manifest.chapters[R.ch].baseSeq : 0),
      page: R.page,
      scrollTop: rViewport ? (rViewport.scrollTop || 0) : 0,
    };
    return R.returnPos;
  }
  function showReturnPosBtn() {
    var btn = $("return-pos-btn");
    if (btn) btn.classList.add("open");
  }
  function hideReturnPosBtn() {
    var btn = $("return-pos-btn");
    if (btn) btn.classList.remove("open");
  }
  function clearReturnPos() {
    R.returnPos = null;
    hideReturnPosBtn();
  }
  // 判断当前是否已回到 R.returnPos 对应的位置：回到则自动清理并隐藏按钮
  function isAtReturnPos() {
    var rp = R.returnPos;
    if (!rp) return false;
    if (rp.ch !== R.ch) return false;
    if (isScrollMode()) {
      var top = rViewport ? (rViewport.scrollTop || 0) : 0;
      return Math.abs(top - (rp.scrollTop || 0)) <= 28;
    }
    return R.page === rp.page;
  }
  function maybeClearReturnPos() {
    if (R.jumping) return;
    if (R.returnPos && isAtReturnPos()) clearReturnPos();
  }
  // 一键平滑跳回 R.returnPos 对应的章节与页码/滚动位置，并自动隐藏按钮
  async function returnToPrevPos() {
    var rp = R.returnPos;
    if (!rp || !R.manifest) return;
    R.returnPos = null;
    hideReturnPosBtn();
    R.jumping = true;
    try {
    if (rp.ch !== R.ch || !R.chapters[rp.ch]) {
      await showChapter(rp.ch, rp.seq);
    } else if (isScrollMode()) {
      gotoSeqPage(rp.seq);
    } else {
      gotoPage(rp.page, { silentIfSame: false });
    }
    if (isScrollMode() && rViewport) {
      try { rViewport.scrollTo({ top: rp.scrollTop || 0, behavior: "instant" }); } catch (e) { rViewport.scrollTop = rp.scrollTop || 0; }
    }
    } finally {
      R.jumping = false;
    }
    // 高亮原段落，让读者一眼认出回到了哪儿
    var chNow = R.chapters[R.ch];
    if (chNow && R.manifest) {
      var paraIdx = Math.max(0, Math.min(chNow.paragraphs.length - 1, rp.seq - chNow.baseSeq));
      var p = rFlow.querySelector('p[data-i="' + paraIdx + '"]');
      if (p) {
        p.classList.add("flash-para");
        setTimeout(function () { p.classList.remove("flash-para"); }, 1900);
      }
    }
    toast("已回到刚才读到的位置");
  }

  function gotoSeqPage(seq, opts) {
    var ch = R.chapters[R.ch];
    if (!ch) return;
    var paraIdx = seq - ch.baseSeq;
    if (!Number.isInteger(paraIdx) || paraIdx < 0 || paraIdx >= ch.paragraphs.length) return false;
    var p = rFlow.querySelector('p[data-i="' + paraIdx + '"]');
    if (!p) return false;
    var range;
    if (opts?.quote) {
      const span = resolveHlOffsets(ch.paragraphs[paraIdx], opts);
      if (!span) { toast("???????????"); return false; }
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      let offset = span.start;
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (offset < node.length) {
          range = document.createRange();
          range.setStart(node,offset);
          range.setEnd(node,offset+1);
          break;
        }
        offset -= node.length;
      }
    }
    if (isScrollMode()) {
      if (p && p.scrollIntoView) p.scrollIntoView(opts && opts.instant ? { behavior: "instant", block: "center" } : { behavior: "smooth", block: "center" });
      if (range?.getBoundingClientRect) {
        const rect = range.getBoundingClientRect();
        const vp = rViewport.getBoundingClientRect();
        if (rect.top < vp.top || rect.bottom > vp.bottom) rViewport.scrollTop += rect.top - vp.top - vp.height/2;
      }
      updateScrollProgress({ sendPageBeat: false });
    } else {
      var page = R.paraPages[paraIdx] ? R.paraPages[paraIdx].start : 0;
      const rect = range?.getClientRects?.()[0];
      if (rect && R.step > 0) page = Math.floor((rect.left-rFlow.getBoundingClientRect().left)/R.step);
      gotoPage(page, { silentIfSame: false });
    }
    if (p) {
      p.classList.add("flash-para");
      setTimeout(function () { p.classList.remove("flash-para"); }, 1900);
    }
    return true;
  }

  async function sendChat() {
    if (R.chatSending || !R.book) return;
    var input = $("chat-input");
    var text = input.value.trim();
    if (!text) return;
    const sendingBook=R.book;
    R.chatSending=true;
    if (window.BBManager && !(await window.BBManager.beforeAI())) { R.chatSending=false; return; }
    if (sendingBook!==R.book) { R.chatSending=false; return; }
    input.value = "";
    autoGrowChatInput();
    // 精准传入当前屏幕正在看的段落：优先取当前屏起始段 currentParaRange().seqStart，并限制 <= R.cursorSeq，
    // 这样停留在《蝶恋花》等页面问「这几首诗什么意思」时，后端视口上下文（currentSeq ± 12）一定精准覆盖当前屏幕上的诗句。
    var range = currentParaRange();
    var curSeq = range ? range.seqStart : R.cursorSeq;
    // 限制 <= R.cursorSeq：未读内容绝不作为视口上下文发给后端
    if (typeof R.cursorSeq === "number") curSeq = Math.min(R.cursorSeq, curSeq);
    curSeq = Math.max(0, curSeq);
    R.chatMessages.push({ role: "user", content: text, cursorSeq: curSeq, createdAt: new Date().toISOString() });
    renderChat();
    $("chat-send").disabled = true;
    // 拟人节奏：记录请求开始时间，若后端在 targetDelay（2–3 秒随机）内返回则补足剩余时间再展示回复
    var startedAt = Date.now();
    var targetDelay = chatTargetDelay();
    try {
      var res = await apiPost("/chat", {
        bookId: R.book.bookId,
        message: text,
        cursorSeq: R.cursorSeq,
        currentSeq: curSeq,
      });
      await awaitTypingPace(startedAt, targetDelay);
      if (sendingBook!==R.book) return;
      R.chatMessages.push({
        id: res.messageId,
        role: "assistant",
        content: res.reply,
        cursorSeq: res.cursorSeq,
        citations: res.citations || [],
        createdAt: new Date().toISOString(),
      });
      updateChatStatus(res);
      if (res && res.llmError) notifyLlmError(res.llmError);
    } catch (e) {
      await awaitTypingPace(startedAt, targetDelay);
      if (sendingBook!==R.book) return;
      R.chatMessages.push({ role: "assistant", content: "（书友暂时没接上话：" + e.message + "）", citations: [], createdAt: new Date().toISOString() });
    } finally {
      R.chatSending = false;
      $("chat-send").disabled = false;
      renderChat();
    }
  }

  function updateChatStatus(res) {
    var status = "已就绪";
    if (res && res.mode) status = (res.mode === "live" ? "Live 大模型" : offlineLabel(R.llmConfig)) + " · 上下文 " + (res.budget ? res.budget.total : "-") + " tokens";
    if (res && res.llmError) {
      status = "Live 请求失败，已暂退 Mock：" + res.llmError + "（请检查 ⚙ 设置中的 Model / Base URL）";
      var stEl = $("chat-status");
      if (stEl) { stEl.textContent = status; stEl.classList.add("err"); return; }
    }
    var stEl2 = $("chat-status");
    if (stEl2) stEl2.classList.remove("err");
    if (R.llmConfig && !res) status = (R.llmConfig.mode === "live" ? "Live 大模型" : offlineLabel(R.llmConfig));
    $("chat-status").textContent = status;
  }

  /* ── AI 书友人格管理（列表 / 切换 / 导入 Markdown / 删除自定义） ── */

  function activePersona() {
    return R.personas.find(function (p) { return p.id === R.activePersonaId; }) || null;
  }

  function renderChatPersona() {
    var el = $("chat-persona");
    if (!el) return;
    var p = activePersona();
    el.textContent = p ? p.name : "";
    el.title = p ? "点击切换书友人格 · 当前：" + p.name + (p.summary ? " · " + p.summary : "") : "点击切换书友人格";
    var st = $("persona-status");
    if (st) st.textContent = "当前人格：" + (p ? p.name : "默认书友");
  }

  function applyPersonaPayload(payload) {
    if (!payload) return;
    if (Array.isArray(payload.personas)) R.personas = payload.personas;
    if (typeof payload.activeId === "string") R.activePersonaId = payload.activeId;
    renderChatPersona();
  }

  /* ══════════ 拟人聊天节奏：2–3 秒延迟回复（不秒回；测试可用 window.__BOOKBUD_FAST_CHAT__ 加速为 0ms） ══════════ */

  // 每次发送后自然随机间隔 2000 + Math.random() * 1000 ms；若后端耗时已超过该间隔则立即展示，不额外等待。
  function chatTargetDelay() {
    try {
      if (window.__BOOKBUD_FAST_CHAT__) return 0;
    } catch (e) { /* ignore */ }
    return 2000 + Math.random() * 1000;
  }
  function sleepMs(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }
  async function awaitTypingPace(startedAt, targetDelay) {
    var delay = typeof targetDelay === "number" ? targetDelay : chatTargetDelay();
    if (delay <= 0) return;
    var remain = delay - (Date.now() - startedAt);
    if (remain > 0) await sleepMs(remain);
  }

  async function loadPersonas() {
    try {
      var res = await apiGet("/personas");
      applyPersonaPayload({ personas: res.personas || [], activeId: res.activeId || "" });
      return res;
    } catch (e) {
      return null;
    }
  }

  function renderPersonaList() {
    var list = $("persona-list");
    if (!list) return;
    if (!R.personas.length) { list.innerHTML = '<div class="empty-tip">还没有可用的人格卡片</div>'; return; }
    list.innerHTML = R.personas.map(function (p) {
      var using = p.id === R.activePersonaId;
      return '<div class="persona-item' + (using ? " active" : "") + '" data-id="' + esc(p.id) + '">' +
        '<div class="persona-item-head">' +
          '<span class="persona-item-name">' + esc(p.name) + '</span>' +
          (p.builtin ? '<span class="persona-badge">内置</span>' : '<span class="persona-badge">自定义</span>') +
          (using ? '<span class="persona-badge using">使用中</span>' : '') +
        '</div>' +
        '<div class="persona-item-summary">' + esc(p.summary || "（暂无简介）") + '</div>' +
        '<div class="persona-item-btns">' +
          (using
            ? '<button type="button" class="use" disabled>使用中</button>'
            : '<button type="button" class="use" data-act="use" data-id="' + esc(p.id) + '">一键切换</button>') +
          (!p.builtin ? '<button type="button" class="del" data-act="del" data-id="' + esc(p.id) + '" title="删除自定义人格">删除</button>' : '') +
        '</div>' +
      '</div>';
    }).join("");
  }

  async function openPersonaDlg() {
    $("theme-dlg").classList.remove("open");
    $("persona-dlg").classList.add("open");
    await loadPersonas();
    renderPersonaList();
    renderChatPersona();
  }

  async function activatePersonaById(id) {
    if (!id) return;
    try {
      var res = await apiPost("/personas/activate", { id: id });
      applyPersonaPayload(res);
      renderPersonaList();
      toast("已切换书友人格：" + ((activePersona() && activePersona().name) || id));
    } catch (e) {
      toast("切换失败：" + e.message);
    }
  }

  async function deletePersonaById(id) {
    try {
      var res = await apiDelete("/personas/" + encodeURIComponent(id));
      applyPersonaPayload(res);
      renderPersonaList();
      toast("已删除该人格");
    } catch (e) {
      toast("删除失败：" + e.message);
    }
  }

  async function importPersonaFromInputs() {
    var content = String($("persona-content").value || "").trim();
    if (!content) { toast("请粘贴或选择人格卡片内容"); return; }
    var name = String($("persona-name").value || "").trim();
    var btn = $("persona-import-btn");
    if (btn) btn.disabled = true;
    try {
      var res = await apiPost("/personas/import", { content: content, name: name || undefined, activate: true });
      applyPersonaPayload(res);
      var imported = res.persona || activePersona();
      renderPersonaList();
      $("persona-content").value = "";
      $("persona-name").value = "";
      $("persona-file-name").textContent = "未选择文件";
      $("persona-file").value = "";
      toast("已导入并切换人格：" + ((imported && imported.name) || "新人格"));
    } catch (e) {
      toast("导入失败：" + e.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  $("chat-send").addEventListener("click", sendChat);
  $("chat-input").addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendChat(); }
  });
  function autoGrowChatInput() {
    var ta = $("chat-input");
    ta.style.height = "auto";
    ta.style.height = Math.min(110, ta.scrollHeight) + "px";
  }
  $("chat-input").addEventListener("input", autoGrowChatInput);

  $("chat-clear").addEventListener("click", async function () {
    if (!R.book) return;
    try {
      await apiDelete("/chat/" + encodeURIComponent(R.book.bookId));
      R.chatMessages = [];
      renderChat();
      toast("对话已清空");
    } catch (e) { toast("清空失败：" + e.message); }
  });

  /* ── LLM 配置弹窗 ── */

  function offlineLabel(cfg){ return cfg?.mode==="mock" ? "Mock 演示模式" : "本地阅读（AI 未连接）"; }
  async function openLlmDlg() {
    $("theme-dlg").classList.remove("open");
    resetModelPicker();
    $("llm-dlg").classList.add("open");
    var tr = $("llm-test-result");
    if (tr) { tr.textContent = ""; tr.className = "dlg-test-result"; }
    var tb = $("llm-test");
    if (tb) tb.disabled = false;
    try {
      R.llmConfig = await apiGet("/llm-config");
      var cfg = R.llmConfig;
      $("llm-base").value = cfg.baseUrl || "";
      $("llm-model").value = cfg.model || "";
      $("llm-key").value = "";
      $("llm-key").placeholder = cfg.hasApiKey ? "已配置（" + (cfg.apiKeyMasked || "****") + "），留空沿用" : "未配置，留空则使用 本地阅读（AI 未连接）";
      var st = $("llm-status");
      st.className = "dlg-status " + (cfg.mode === "live" ? "live" : "mock");
      st.textContent = cfg.mode === "live" ? "当前模式：Live 大模型（" + (cfg.model || "") + "）" : "当前模式："+offlineLabel(cfg);
      updateChatStatus(null);
    } catch (e) {
      toast("读取配置失败：" + e.message);
    }
  }
  $("llm-config-btn").addEventListener("click", openLlmDlg);
  $("llm-close").addEventListener("click", function () { $("llm-dlg").classList.remove("open"); });
  $("llm-cancel").addEventListener("click", function () { $("llm-dlg").classList.remove("open"); });
  $("llm-dlg").addEventListener("click", function (e) { if (e.target === $("llm-dlg")) $("llm-dlg").classList.remove("open"); });
  $("llm-save").addEventListener("click", async function () {
    var patch = { baseUrl: $("llm-base").value.trim(), model: $("llm-model").value.trim() };
    var keyVal = $("llm-key").value.trim();
    if (keyVal) patch.apiKey = keyVal;
    try {
      var res = await apiPost("/llm-config", patch);
      R.llmConfig = res;
      await window.BBManager?.syncConsent();
      $("llm-dlg").classList.remove("open");
      toast("已保存：" + (res.mode === "live" ? "Live 模式" : offlineLabel(R.llmConfig)));
      updateChatStatus(null);
    } catch (e) { toast("保存失败：" + e.message); }
  });
  $("llm-clear").addEventListener("click", async function () {
    try {
      var res = await apiPost("/llm-config", { apiKey: "", baseUrl: "", model: "" });
      R.llmConfig = res;
      await window.BBManager?.syncConsent();
      resetModelPicker();
      $("llm-base").value = "";
      $("llm-model").value = "";
      $("llm-key").value = "";
      toast("已清空本地配置（回退 .env）");
      openLlmDlg();
    } catch (e) { toast("清空失败：" + e.message); }
  });
  var modelPicker = $("llm-picker");
  var modelRequest = 0;
  function resetModelPicker() {
    modelRequest++;
    $("llm-test-result").textContent = "";
    modelPicker.hidden = true;
    modelPicker.replaceChildren();
    $("llm-fetch-models").disabled = false;
  }
  ["llm-base", "llm-key"].forEach(function (id) { $(id).addEventListener("input", resetModelPicker); });
  modelPicker.addEventListener("change", function () {
    if (modelPicker.value) $("llm-model").value = modelPicker.value;
  });
  $("llm-fetch-models").addEventListener("click", async function () {
    resetModelPicker();
    var request = modelRequest;
    var result = $("llm-test-result");
    result.className = "dlg-test-result";
    result.textContent = "正在获取模型…";
    this.disabled = true;
    try {
      var res = await apiPost("/llm-config/models", { baseUrl: $("llm-base").value.trim(), apiKey: $("llm-key").value.trim() });
      if (request !== modelRequest) return;
      if (!res.ok) throw new Error(res.error);
      modelPicker.add(new Option("选择可用模型", ""));
      res.models.forEach(function (id) { modelPicker.add(new Option(id, id)); });
      modelPicker.hidden = false;
      result.textContent = "已获取 " + res.models.length + " 个模型";
    } catch (error) {
      if (request !== modelRequest) return;
      result.className = "dlg-test-result err";
      result.textContent = error.message;
    } finally {
      if (request === modelRequest) this.disabled = false;
    }
  });
  // 「测试连接」：直接用弹窗里当前填写的 baseUrl / apiKey / model（留空则沿用已保存配置）向 /api/llm-config/test 发探针
  (function initLlmTestButton() {
    var btn = $("llm-test");
    if (!btn) return;
    btn.addEventListener("click", async function () {
      var resultEl = $("llm-test-result");
      var patch = {
        baseUrl: $("llm-base") ? $("llm-base").value.trim() : "",
        model: $("llm-model") ? $("llm-model").value.trim() : "",
      };
      var keyVal = $("llm-key") ? $("llm-key").value.trim() : "";
      if (keyVal) patch.apiKey = keyVal;
      btn.disabled = true;
      if (resultEl) { resultEl.className = "dlg-test-result"; resultEl.textContent = "正在测试连接…"; }
      try {
        var res = await apiPost("/llm-config/test", patch);
        if (res && res.ok) {
          if (resultEl) {
            resultEl.className = "dlg-test-result ok";
            resultEl.textContent = "连接成功 ✓ " + (res.model || patch.model || "") + (typeof res.latencyMs === "number" ? " · " + res.latencyMs + "ms" : "");
          }
          toast("连接成功：" + (res.model || patch.model || "模型可用"));
        } else {
          var err = (res && res.error) || "未知错误";
          if (/model_not_found|model\s+(?:does\s+)?not\s+exist/i.test(err)) {
            err += "\n该端点不存在此模型名，可点『获取可用模型』一键选择或填写该平台实际模型 ID";
          }
          if (resultEl) { resultEl.className = "dlg-test-result err"; resultEl.textContent = "连接失败：" + err; }
          toast("连接失败：" + err);
        }
      } catch (e) {
        if (resultEl) { resultEl.className = "dlg-test-result err"; resultEl.textContent = "连接失败：" + e.message; }
        toast("连接失败：" + e.message);
      } finally {
        btn.disabled = false;
      }
    });
  })();

  /* ── 人格弹窗事件 ── */

  if ($("persona-btn")) $("persona-btn").addEventListener("click", openPersonaDlg);
  if ($("chat-persona")) {
    $("chat-persona").addEventListener("click", openPersonaDlg);
    $("chat-persona").addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openPersonaDlg(); }
    });
  }
  if ($("persona-close")) $("persona-close").addEventListener("click", function () { $("persona-dlg").classList.remove("open"); });
  if ($("persona-cancel")) $("persona-cancel").addEventListener("click", function () { $("persona-dlg").classList.remove("open"); });
  if ($("persona-dlg")) $("persona-dlg").addEventListener("click", function (e) { if (e.target === $("persona-dlg")) $("persona-dlg").classList.remove("open"); });
  if ($("persona-list")) $("persona-list").addEventListener("click", function (e) {
    var btn = e.target.closest("button[data-act]");
    if (!btn) return;
    var id = btn.dataset.id;
    if (btn.dataset.act === "use") activatePersonaById(id);
    else if (btn.dataset.act === "del") deletePersonaById(id);
  });
  if ($("persona-file-btn")) $("persona-file-btn").addEventListener("click", function () { $("persona-file").click(); });
  if ($("persona-file")) $("persona-file").addEventListener("change", function (e) {
    var file = e.target.files && e.target.files[0];
    if (!file) return;
    $("persona-file-name").textContent = file.name;
    var reader = new FileReader();
    reader.onload = function () { $("persona-content").value = String(reader.result || ""); };
    reader.onerror = function () { toast("读取文件失败"); };
    reader.readAsText(file);
  });
  if ($("persona-import-btn")) $("persona-import-btn").addEventListener("click", importPersonaFromInputs);

  /* ── 主题与排版弹窗 ── */

  function openThemeDlg() { applyTheme(); applyReadingMode(); $("theme-dlg").classList.add("open"); }
  $("theme-close").addEventListener("click", function () { $("theme-dlg").classList.remove("open"); });
  $("theme-ok").addEventListener("click", function () { $("theme-dlg").classList.remove("open"); });
  $("theme-dlg").addEventListener("click", function (e) { if (e.target === $("theme-dlg")) $("theme-dlg").classList.remove("open"); });
  $("theme-choices").addEventListener("click", function (e) {
    var el = e.target.closest(".theme-choice");
    if (!el) return;
    settings.theme = el.dataset.theme;
    saveSettings();
    applyTheme();
  });
  $("mode-choices").addEventListener("click", function (e) {
    var btn = e.target.closest(".mode-choice");
    if (!btn) return;
    var nextMode = btn.dataset.mode === "scroll" ? "scroll" : "paged";
    if (settings.readingMode === nextMode) return;
    var range = currentParaRange();
    settings.readingMode = nextMode;
    saveSettings();
    applyReadingMode();
    if (reader.classList.contains("open") && R.chapters[R.ch]) {
      relayout(range);
    }
    toast(nextMode === "scroll" ? "已切换为竖直滚动阅读" : "已切换为分页翻页阅读");
  });

  function bumpSetting(key, delta, min, max) {
    var next = Math.round((Number(settings[key]) + delta) * 100) / 100;
    if (next < min || next > max) return;
    settings[key] = next;
    saveSettings();
    applyTypography();
    relayout();
  }
  $("fs-dec").addEventListener("click", function () { bumpSetting("fontSize", -1, 14, 24); });
  $("fs-inc").addEventListener("click", function () { bumpSetting("fontSize", 1, 14, 24); });
  $("lh-dec").addEventListener("click", function () { bumpSetting("lineHeight", -0.1, 1.6, 2.6); });
  $("lh-inc").addEventListener("click", function () { bumpSetting("lineHeight", 0.1, 1.6, 2.6); });

  /* ══════════ 划线批注弹层 ══════════ */

  function renderComments(anno) {
    $("sheet-comments").innerHTML = visibleComments(anno).map(function (c) {
      return '<div class="cmt by-' + c.author + '"><div class="avatar">' + (c.author === "human" ? "我" : "书") + '</div>' +
        '<div><div class="cmt-meta">' + (c.author === "human" ? "我" : "书友") + ' · ' + fmtTime(c.createdAt) + '</div>' +
        '<div class="cmt-text">' + (c.author === "human" ? esc(c.text) : renderAssistantHtml(c.text, null, anno.seq)) + '</div></div></div>';
    }).join("");
  }

  function openSheet(mode, anno, opts) {
    opts = opts || {};
    R.sheetMode = mode;
    R.detailAnno = anno;
    var quoteEl = $("sheet-quote");
    var jumpEl = $("sheet-jump");
    var textEl = $("sheet-text");
    if (mode === "create") {
      quoteEl.textContent = R.pendingSel.quote;
      $("sheet-comments").innerHTML = "";
      textEl.placeholder = "写下你的批注…";
    } else {
      quoteEl.textContent = anno.quote;
      renderComments(anno);
      textEl.placeholder = "回复…";
    }
    jumpEl.style.display = opts.jump ? "" : "none";
    textEl.value = "";
    sheetMask.classList.add("open");
    sheet.classList.add("open");
    if (mode === "create") setTimeout(function () { textEl.focus(); }, 200);
  }
  function openSheetEl(el) { sheetMask.classList.add("open"); el.classList.add("open"); }
  function closeSheet() {
    sheetMask.classList.remove("open");
    document.querySelectorAll(".sheet").forEach(function (s) { s.classList.remove("open"); });
    R.sheetMode = null;
    R.detailAnno = null;
  }
  sheetMask.addEventListener("click", closeSheet);

  $("sheet-send").addEventListener("click", async function () {
    var textEl = $("sheet-text");
    var text = textEl.value.trim();
    if (!text) return;
    try {
      if (R.sheetMode === "create") {
        var anchor = R.pendingSel || {};
        var created = await apiPost("/annotations", {
          bookId: R.book.bookId,
          author: "human",
          comment: text,
          chapter: anchor.chapter,
          paraIdx: anchor.paraIdx,
          startOff: anchor.startOff,
          endOff: anchor.endOff,
          quote: anchor.quote,
        });
        closeSheet();
        R.pendingSel = null;
        toast("批注好了");
        await refreshAnnos({ rerender: true });
        // 新建批注成功后自动触发书友 AI 评论（2–3s 拟人延迟 + 防剧透）
        var newAnno = created && created.annotation;
        if (newAnno && (!window.BBManager || window.BBManager.allowed())) {
          var localAnno = (R.annos || []).find(function (a) { return a.id === newAnno.id; }) || newAnno;
          if (!localAnno.comments) localAnno.comments = newAnno.comments || [];
          R.annoAiSending = true;
          await requestAnnoAiReply(localAnno, text, {
            rerender: false,
            onUpdate: function () {
              R.annoAiSending = false;
              if (R.annoPopId === localAnno.id && $("anno-pop").classList.contains("open")) renderAnnoPop(localAnno);
            },
          });
          R.annoAiSending = false;
          // 若浮层正展示该批注，刷新线程
          if (R.annoPopId === localAnno.id && $("anno-pop").classList.contains("open")) renderAnnoPop(localAnno);
        }
      } else if (R.detailAnno) {
        var res = await apiPost("/annotations/" + R.book.bookId + "/" + R.detailAnno.id + "/comment", { author: "human", text: text });
        R.detailAnno.comments.push(res.comment);
        renderComments(R.detailAnno);
        textEl.value = "";
        await refreshAnnos({ rerender: reader.classList.contains("open") });
        // 在批注里发送评论成功后，同样自动触发书友 AI 评论
        if (R.detailAnno) {
          var detailAnno = R.detailAnno;
          await requestAnnoAiReply(detailAnno, text, {
            rerender: false,
            onUpdate: function () { if (R.detailAnno === detailAnno) renderComments(detailAnno); },
          });
          if (R.detailAnno === detailAnno) renderComments(detailAnno);
        }
      }
    } catch (e) { toast("保存失败：" + e.message); }
  });

  $("sheet-jump").addEventListener("click", async function () {
    var anno = R.detailAnno;
    if (!anno || !R.manifest) return;
    closeSheet();
    overlayBook.classList.remove("open");
    await jumpToSeq(Number(anno.seq), undefined, { instant: true, quote: anno.quote, startOff: anno.startOff });
  });

  async function refreshAnnos(opts) {
    opts = opts || {};
    var bookId = R.book && R.book.bookId;
    if (!bookId) return;
    try {
      var res = await apiGet("/annotations/" + bookId);
      if (!R.book || R.book.bookId !== bookId) return;
      R.annos = res.annotations || [];
      R.friendHighlights = Array.isArray(res.friendHighlights) ? res.friendHighlights : [];
      renderAnnoPane();
      if (opts.rerender && reader.classList.contains("open")) {
        var keep = R.page;
        renderChapterHtml(R.chapters[R.ch]);
        paginate();
        gotoPage(keep, { silentIfSame: false });
      }
      if (overlayBook.classList.contains("open")) renderBookList();
    } catch (e) { /* ignore */ }
  }

  function relayout(anchorRange) {
    if (!reader.classList.contains("open") || !R.chapters[R.ch]) return;
    var range = anchorRange && Number.isInteger(anchorRange.seqStart) ? anchorRange : currentParaRange();
    renderChapterHtml(R.chapters[R.ch]);
    paginate();
    if (isScrollMode()) {
      if (range) {
        var idx = Math.max(0, Math.min(R.chapters[R.ch].paragraphs.length - 1, range.seqStart - R.chapters[R.ch].baseSeq));
        var p = rFlow.querySelector('p[data-i="' + idx + '"]');
        if (p && p.scrollIntoView) p.scrollIntoView({ block: "start" });
      }
      updateScrollProgress({ sendPageBeat: false });
    } else {
      var page = 0;
      if (range) {
        var paraIdx = range.seqStart - R.chapters[R.ch].baseSeq;
        page = R.paraPages[paraIdx] ? R.paraPages[paraIdx].start : 0;
      }
      gotoPage(page, { silentIfSame: false });
    }
    if (R.graph) R.graph.resize();
  }
  // 窗口尺寸变化：轻量防抖 + rAF，保持当前段落不漂移
  var resizeTimer = null;
  window.addEventListener("resize", function () {
    if (resizeTimer) clearTimeout(resizeTimer);
    var range = R.manifest && reader.classList.contains("open") && R.chapters[R.ch] ? currentParaRange() : null;
    resizeTimer = setTimeout(function () {
      resizeTimer = null;
      runAfterLayout(function () { relayout(range); }, 0);
    }, 80);
  });

  /* ── 目录弹层 ── */
  function openTocSheet() {
    if (!R.manifest) return;
    var list = $("toc-list");
    list.innerHTML = R.manifest.chapters.map(function (ch) {
      return '<div class="toc-item' + (ch.idx === R.ch ? " cur" : "") + '" data-ch="' + ch.idx + '"><span>' + esc(ch.title) + '</span><span class="toc-chars">' + ch.chars + '字</span></div>';
    }).join("");
    openSheetEl($("sheet-toc"));
    var cur = list.querySelector(".cur");
    if (cur) cur.scrollIntoView({ block: "center" });
  }
  $("toc-list").addEventListener("click", async function (e) {
    var item = e.target.closest(".toc-item");
    if (!item) return;
    closeSheet();
    await showChapter(Number(item.dataset.ch), null);
  });

  /* ══════════ 图谱进度滑条：拖动即切入「手动锁定」，图谱实时变化，不跳转左侧正文 ══════════ */

  $("cursor-slider").addEventListener("pointerdown", function () { R.sliderDragging = true; });
  $("cursor-slider").addEventListener("mousedown", function () { R.sliderDragging = true; });
  $("cursor-slider").addEventListener("input", function (e) {
    setCursorManual(Number(e.target.value));
  });
  $("cursor-slider").addEventListener("change", function (e) {
    R.sliderDragging = false;
    setCursorManual(Number(e.target.value));
  });
  window.addEventListener("mouseup", function () { R.sliderDragging = false; });
  $("at-back").addEventListener("click", function () { if (R.lockMode === "manual") resyncCursor(); });

  // cursorSeq 变化时同步刷新：图谱/伏笔（loadKnowledge）+ 高能气泡可见性；不移动正文页码

  /* ══════════ 启动 ══════════ */

  // 点击其它区域时收起浮层；点击了 .hl-mark / .seg / .bub / #anno-pop 时锁定对应浮层（不自动收起）
  document.addEventListener("mousedown", function (e) {
    if (!e.target.closest(".hl-pop") && !e.target.closest(".hl-mark") && !e.target.closest("#sel-menu")) { R.hlPinned = false; hideHlPop(); }
    if (!e.target.closest("#anno-pop") && !e.target.closest("#sel-menu") && !e.target.closest(".seg") && !e.target.closest(".bub")) {
      R.annoPinned = false;
      hideAnnoPop(true);
    }
  });
  document.addEventListener("click", function (e) {
    if (!e.target.closest("#sel-menu")) closeSelMenu();
  });

  window.BBManager?.init({R,apiGet,apiPost,toast,loadKnowledge,currentParaRange,openLlmDlg,onMode:function(){
    if (!R.book || !R.manifest || !R.chapters[R.ch] || R.atlasPreview) return;
    R.lockMode="auto";
    advanceCursorFromReading(currentParaRange()?.seqEnd ?? 0);
  }});
  window.BookBudAtlas?.({R,jumpToSeq,returnToPrevPos,setCursorManual,refreshCursorDependents,updateCursorUi,seqToChapter,toast,closeSelMenu,relayoutAfterDomShift});
  applyTheme();
  applyReadingMode();
  applyTypography();
  loadShelf();

  // 启动时读一次 LLM 配置状态（仅用于底部状态文案，不渲染任何拦截提示）
  apiGet("/llm-config").then(function (cfg) {
    R.llmConfig = cfg;
    updateChatStatus(null);
  }).catch(function () {});

  // 启动时读取人格列表与当前激活人格（用于聊天栏底部状态显示与人格弹窗）
  loadPersonas().then(function () { renderChatPersona(); }).catch(function () {});
})();
