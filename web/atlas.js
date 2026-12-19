"use strict";
// Atlas is mounted once per reader. Only the already gated knowledge snapshot enters this view.
window.BookBudAtlas = function ({R, jumpToSeq, returnToPrevPos, setCursorManual,
    refreshCursorDependents, updateCursorUi, seqToChapter, toast, closeSelMenu}) {
  const $ = id => document.getElementById(id);
  const pane = $("pane-graph"), wrap = pane.querySelector(".graph-wrap"), card = $("entity-card");
  const escape = text => String(text ?? "").replace(/[&<>"]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
  const tab = document.querySelector('[data-tab="graph"]');
  let all = false, depth = 0, book, playing = false, timer, origin, pending, busy = false;
  let activeData = {}, eventKind = "event", eventLimit = 30;
  wrap.insertAdjacentHTML("afterbegin", `
    <div class="at-bar">
      <b>人物关系</b><span id="at-count"></span>
      <button id="at-all">展开全部</button><button id="at-full" aria-label="切换全屏图谱">⛶ 全屏</button>
    </div>`);
  $("graph-canvas").insertAdjacentHTML("afterend", `
    <div class="at-rail">
      <div><button id="at-play">▶ 演进</button><span id="at-ch"></span><button id="at-back" hidden>↩ 返回阅读</button></div>
      <input id="at-range" min="0" max="0" value="0" type="range" aria-label="回看已读情节">
    </div>`);
  const slider = $("at-range");
  function ceiling() {
    return Math.max(0,Math.min((R.manifest?.paraCount || 1)-1, window.BBManager?.furthest?.() ?? R.furthestSeq ?? 0));
  }
  function chapter(seq) {
    const ch = R.manifest && seqToChapter(seq);
    return ch ? (ch.title || "第 " + (ch.idx + 1) + " 章") + " · " + (seq - ch.baseSeq + 1) + " 段" : "";
  }
  function sync() {
    slider.max = ceiling();
    slider.value = Math.min(+slider.max, R.cursorSeq);
    $("at-play").disabled = slider.disabled = !+slider.max;
    $("at-ch").textContent = chapter(+slider.value);
    $("at-back").hidden = !origin;
  }
  function stop() {
    clearTimeout(timer);
    playing = false;
    $("at-play").textContent = "▶ 演进";
  }
  function reset() {
    stop();
    pending = origin = null;
    R.atlasPreview = false;
    depth = 0;
    all = false;
    eventLimit = 30;
    pane.classList.remove("at-wide");
    $("at-full").textContent = "⛶ 全屏";
  }
  async function seek(seq) {
    if (!R.manifest || !pane.classList.contains("on")) return stop();
    pending = Math.min(ceiling(), Math.max(0, seq));
    if (busy) return;
    busy = true;
    if (!origin) origin = {cursor: R.cursorSeq, lock: R.lockMode};
    R.atlasPreview = true;
    try {
      while (pending != null) {
        const dest = pending;
        pending = null;
        setCursorManual(dest);
        await jumpToSeq(dest);
        if (origin && R.cursorSeq !== dest) setCursorManual(dest);
        sync();
      }
    } catch (e) { stop(); toast(e.message); }
    finally { busy = false; }
  }
  async function restore() {
    stop();
    pending = null;
    if (!origin || busy) return;
    const old = origin;
    busy = true;
    try {
      await returnToPrevPos();
      if (origin !== old) return;
      origin = null;
      R.atlasPreview = false;
      R.lockMode = old.lock;
      R.cursorSeq = window.BBManager?.mode() === "off" ? old.cursor : Math.min(old.cursor,ceiling());
      updateCursorUi();
      refreshCursorDependents();
      sync();
    } finally { busy = false; }
  }
  $("at-back").onclick = restore;
  $("resync-btn").addEventListener("click", () => {
    if (!origin) return;
    stop();
    origin = pending = null;
    R.atlasPreview = false;
    sync();
  });
  $("return-pos-btn").addEventListener("click", e => {
    if (!origin) return;
    e.stopImmediatePropagation();
    restore();
  }, true);
  slider.oninput = () => {
    stop();
    const dest = +slider.value;
    $("at-ch").textContent = chapter(dest);
    timer = setTimeout(() => seek(dest), 100);
  };
  slider.onchange = () => { stop(); seek(+slider.value); };
  $("at-play").onclick = async () => {
    if (playing) return stop();
    playing = true;
    $("at-play").textContent = "Ⅱ 暂停";
    async function advance(start) {
      if (!playing || !R.manifest) return;
      const ch = seqToChapter(R.cursorSeq);
      const end = ch.baseSeq + ch.paraCount - 1;
      const next = R.manifest.chapters[ch.idx + 1];
      const target = start ? 0 : end > R.cursorSeq ? end : next ? next.baseSeq + next.paraCount - 1 : ceiling();
      await seek(target);
      if (!playing || target >= ceiling()) return stop();
      timer = setTimeout(() => advance(false), 1900);
    }
    await advance(R.cursorSeq >= ceiling());
  };
  const wide = () => pane.classList.contains("at-wide");
  function expand(yes) {
    pane.classList.toggle("at-wide", yes);
    $("at-full").textContent = yes ? "↙ 收起" : "⛶ 全屏";
    R.graph?.resize();
    redraw();
  }
  $("at-full").onclick = () => expand(!wide());
  const resizer = $("side-resizer");
  resizer.addEventListener("mousedown", () => {
    if (!pane.classList.contains("on")) return;
    window.addEventListener("mouseup", e => { if (e.clientX < innerWidth * .28) expand(true); }, {once:true});
  });
  window.addEventListener("keydown", e => {
    if (!wide() || document.querySelector(".dlg-mask.open,dialog[open]")) return;
    if (e.key === "Escape") expand(false);
    if (["Escape","ArrowLeft","ArrowRight","ArrowUp","ArrowDown","PageUp","PageDown"," "].includes(e.key)) e.stopPropagation();
  }, true);
  new MutationObserver(() => {
    if (!$("reader").classList.contains("open")) reset();
    if (!pane.classList.contains("on") || $("side-panel").classList.contains("collapsed")) stop();
  }).observe($("reader"), {attributes:true, attributeFilter:["class"]});
  for (const el of [$("side-collapse-btn"),document.querySelector('[data-tab="chat"]')]) el?.addEventListener("click",stop);
  $("at-all").onclick = () => { all = depth ? true : !all; depth = 0; redraw(); };

  function redraw() {
    if (R.graph) {
      R.graph.selectedId = R.selectedEntityId;
      R.graph.update(R.knowledge);
    }
  }
  function pick(id) {
    R.selectedEntityId = id;
    if (!id) depth = 0;
    card.scrollTop = 0;
    redraw();
  }
  function project(data) {
    if (book !== R.book?.bookId) {
      reset();
      book = R.book?.bookId;
    }
    activeData = data;
    const entities = data.entities || [], relations = data.relations || [];
    const selected = entities.find(e => e.id === R.selectedEntityId);
    if (!selected) depth = 0;
    let visible = entities;
    if (depth) {
      const seen = new Set([selected.id]);
      for (let n = 0; n < depth; ++n) {
        const prev = new Set(seen);
        for (const r of relations) if (prev.has(r.source) || prev.has(r.target)) {
          seen.add(r.source); seen.add(r.target);
        }
      }
      visible = entities.filter(e => seen.has(e.id));
    } else if (!all) {
      const sorted = [...entities].sort((a,b) => (b.importance||0) - (a.importance||0));
      const recent = R.manifest?.chapters[Math.max(0,(seqToChapter(data.cursorSeq)?.idx || 0)-2)]?.baseSeq ?? Infinity;
      const key = new Set(sorted.slice(0, wide() ? 24 : 10));
      const active = sorted.filter(e => e.sceneMentions || (e.lastAppearSeq ?? e.firstAppearSeq) >= recent);
      for (const e of active.slice(0, wide() ? 18 : 6)) key.add(e);
      if (selected) key.add(selected);
      visible = entities.filter(e => key.has(e));
    }
    const ids = new Set(visible.map(e => e.id));
    $("at-count").textContent = visible.length + " / " + entities.length;
    $("at-all").textContent = all && !depth ? "精简" : "展开全部";
    $("at-all").disabled = !depth && !all && entities.length === visible.length;
    sync();
    queueMicrotask(() => {
      if (activeData !== data || R.knowledge !== data || data.cursorSeq > R.cursorSeq) return;
      renderCard(selected);
      renderEvents(data);
    });
    return {...data, entities: visible, relations: relations.filter(r => ids.has(r.source) && ids.has(r.target))};
  }
  window.atlasView = {pick,project,labels: () => wide() || depth === 1};

  function cite(seq, text) {
    return Number.isInteger(seq) && seq >= 0 && seq <= R.cursorSeq ?
      `<button class="at-cite" data-seq="${seq}">${escape(text)} ↗</button>` : "";
  }
  function renderCard(e) {
    card.classList.toggle("open",!!e);
    if (!e) { card.replaceChildren(); return; }
    const profiles = (e.profiles || []).filter(p => p.uptoSeq <= R.cursorSeq);
    function latest(field) { return e[field] || profiles.slice().reverse().find(p => p[field])?.[field]; }
    const facts = [["身份","identity"],["性格","personality"],["实力","strength"]]
      .filter(([,field]) => latest(field)).map(([title,field]) =>
        `<p><b>${title}</b>　${escape(latest(field))}</p>`).join("");
    const names = new Map(activeData.entities.map(n => [n.id,n.name]));
    const relations = [...(activeData.relationHistory||[]),...activeData.relations]
      .filter(r => r.source === e.id || r.target === e.id)
      .sort((a,b) => b.startSeq - a.startSeq);
    const links = [...new Set(relations.map(r => {
      const forward = r.source === e.id;
      const other = forward ? r.target : r.source;
      if (!names.has(other)) return "";
      return `<div>${cite(r.evidenceSeq ?? r.startSeq,r.label)} ${r.directed ? (forward ? "→":"←") : "·"}
        <button data-person="${escape(other)}">${escape(names.get(other))}</button></div>`;
    }))].join("");
    const events = activeData.events.filter(ev => ev.participants?.includes(e.id));
    const history = [...profiles.map(p => [p.uptoSeq,p.summary]),...events.map(ev => [ev.plantedSeq,ev.clueText || ev.title])]
      .filter(([,text]) => text && text !== e.currentSummary).sort((a,b) => b[0]-a[0])
      .map(([seq,text]) => `<p>${cite(seq,chapter(seq))}<br>${escape(text)}</p>`).join("");
    card.innerHTML = `
      <div class="ec-head"><span class="ec-name">${escape(e.name)}</span>
        ${latest("faction") ? '<span class="ec-faction">' + escape(latest("faction")) + '</span>' : ""}
        <button id="at-dismiss" aria-label="关闭档案">×</button></div>
      <div class="ec-alias">${escape(e.aliases?.join(" · "))}</div>
      <div class="at-degrees">${["总览","一度关系","二度关系"].map((label,i) =>
        `<button data-depth="${i}" aria-pressed="${depth === i}">${label}</button>`).join("")}
        ${String(e.id).startsWith("k_") && window.BBManager?.correct ? '<button id="at-edit">纠错</button>' : ""}</div>
      <div class="ec-summary">${escape(e.currentSummary)}</div>${facts}
      <button id="ec-jump-btn" class="ec-jump" data-seq="${Number(e.firstAppearSeq)}">首次出场 ↗</button>
      ${e.lastAppearSeq !== e.firstAppearSeq ? cite(e.lastAppearSeq,"最近出场") : ""}
      ${links ? "<h4>关系变化</h4>"+links : ""}
      ${history ? "<h4>人物经历</h4>"+history : ""}`;
    $("at-dismiss").onclick = () => pick(null);
    if ($("at-edit")) $("at-edit").onclick = () => { if (wide()) expand(false); window.BBManager.correct(e); };
  }
  function renderEvents(data) {
    const grouped = {event:[],clue:[]};
    for (const ev of data.events || []) {
      const key = ev.kind || (data.stats?.dynamic ? "event" : "clue");
      grouped[key === "event" ? "event" : "clue"].push(ev);
    }
    if (!grouped[eventKind].length) eventKind = grouped.event.length ? "event" : "clue";
    $("fs-head").querySelector("b").textContent = "情节与伏笔";
    $("fs-count").textContent = grouped.event.length + " 件事 · " + grouped.clue.length + " 条线索";
    $("fs-toggle").textContent = $("foreshadows").classList.contains("collapsed") ? "展开 ▾" : "收起 ▴";
    const rows = grouped[eventKind].reverse();
    $("fs-list").innerHTML = `
      <div class="at-degrees"><button data-kind="event" aria-pressed="${eventKind === "event"}" ${grouped.event.length ? "" : "disabled"}>关键事件</button>
      <button data-kind="clue" aria-pressed="${eventKind === "clue"}" ${grouped.clue.length ? "" : "disabled"}>伏笔</button></div>
      ${rows.slice(0,eventLimit).map(ev =>
        `<div class="fs-item ${ev.resolved ? "resolved" : ""}">
          <div class="fs-title">${escape(ev.title)}
            ${eventKind === "clue" ? '<span class="fs-status">' + (ev.resolved ? "已回收" : "未揭晓") + "</span>" : ""}</div>
          <div class="fs-clue">${escape(ev.clueText)}</div>
          ${cite(ev.plantedSeq,chapter(ev.plantedSeq))}
          ${ev.resolved ? '<div class="fs-reveal">' + escape(ev.revealText) + " " + cite(ev.resolvedSeq,"回收") + "</div>" : ""}
        </div>`).join("") || '<div class="empty-tip">继续阅读以发现情节与伏笔</div>'}
      ${rows.length > eventLimit ? '<button id="at-more">查看更多</button>' : ""}`;
  }
  wrap.addEventListener("click", e => {
    const button = e.target.closest("button");
    if (!button) return;
    const d = button.dataset;
    if (d.person) pick(d.person);
    if (d.depth != null) { depth = +d.depth; redraw(); }
    if (d.kind) { eventKind = d.kind; eventLimit = 30; renderEvents(activeData); }
    if (button.id === "at-more") { eventLimit += 30; renderEvents(activeData); }
    if (d.seq != null && +d.seq <= R.cursorSeq) {
      stop();
      if (wide()) expand(false);
      jumpToSeq(+d.seq).catch(e => toast(e.message));
    }
  });
  $("sel-menu").insertAdjacentHTML("beforeend", '<button class="sel-menu-item" style="display:none" role="menuitem" id="at-lookup">查看档案</button>');
  const lookup = $("at-lookup");
  document.addEventListener("contextmenu", event => {
    const text = window.getSelection()?.toString().trim();
    const entity = event.target.closest?.("#r-flow") && text &&
      R.knowledge.entities.find(e => e.name === text || e.aliases?.includes(text));
    lookup.style.display = entity ? "" : "none";
    lookup.onclick = () => {
      closeSelMenu();
      if (!entity || !R.knowledge.entities.includes(entity)) return;
      if ($("side-panel").classList.contains("collapsed")) $("side-reopen-btn").click();
      tab.click();
      pick(entity.id);
    };
  },true);
};
