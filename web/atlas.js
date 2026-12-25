"use strict";
// Atlas is mounted once per reader. Only the already gated knowledge snapshot enters this view.
window.BookBudAtlas = function ({R, jumpToSeq, returnToPrevPos, setCursorManual,
    refreshCursorDependents, updateCursorUi, seqToChapter, toast, closeSelMenu}) {
  const $ = id => document.getElementById(id);
  const pane = $("pane-graph"), wrap = pane.querySelector(".graph-wrap"), card = $("entity-card");
  const dossier = document.createElement("div");
  dossier.className = "at-dossier";
  wrap.appendChild(dossier);
  dossier.append(card,$("foreshadows"));
  const foot = wrap.querySelector(".graph-foot");
  if (foot) wrap.appendChild(foot);
  $("foreshadows").hidden = true;
  const escape = text => String(text ?? "").replace(/[&<>"]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
  const tab = document.querySelector('[data-tab="graph"]');
  let all = false, book;
  let activeData = {}, eventKind = "event", eventLimit = 30;
  wrap.insertAdjacentHTML("afterbegin", `
    <div class="at-bar">
      <b>人物关系</b><span id="at-count"></span>
      <button id="at-all">展开全部</button>
    </div>`);
  function chapter(seq) {
    const ch = R.manifest && seqToChapter(seq);
    return ch ? (ch.title || "第 " + (ch.idx + 1) + " 章") + " · " + (seq - ch.baseSeq + 1) + " 段" : "";
  }
  function reset() {
    R.atlasPreview = false;
    all = false;
    eventLimit = 30;
    if (wide()) expand(false);
  }
  const resizer = $("side-resizer"), body = resizer.parentElement;
  resizer.insertAdjacentHTML("beforeend", `
    <button id="at-toggle" aria-label="拉开图谱" aria-expanded="false">
      <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
        <path d="M10 3 5 8l5 5" stroke="currentColor" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
    </button>`);
  const toggle = $("at-toggle");
  const wide = () => body.classList.contains("at-expanded");
  function expand(yes) {
    if (wide() === yes) return;
    if (yes) {
      const gap = body.clientWidth - $("reader-main").offsetWidth;
      body.style.setProperty("--at-space",gap+"px");
    }
    body.classList.toggle("at-expanded", yes);
    pane.classList.toggle("at-wide", yes);
    toggle.setAttribute("aria-expanded", String(yes));
    toggle.setAttribute("aria-label", yes ? "收回图谱" : "拉开图谱");
    R.graph?.resize();
    if (pane.classList.contains("on") && R.manifest && book === R.book?.bookId) redraw();
  }
  toggle.onmousedown = e => e.stopPropagation();
  toggle.onclick = () => expand(!wide());
  for (const el of document.querySelectorAll('.side-tab:not([data-tab="graph"]), #side-collapse-btn')) {
    el.addEventListener("click", () => expand(false),true);
  }
  window.addEventListener("keydown", e => {
    if (!wide() || document.querySelector(".dlg-mask.open,dialog[open]")) return;
    if (e.key === "Escape") expand(false);
    if (["Escape","ArrowLeft","ArrowRight","ArrowUp","ArrowDown","PageUp","PageDown"," "].includes(e.key)) e.stopPropagation();
  }, true);
  new MutationObserver(() => {
    if (!$("reader").classList.contains("open")) reset();
  }).observe($("reader"), {attributes:true, attributeFilter:["class"]});
  $("at-all").onclick = () => { all = !all; redraw(); };

  function redraw() {
    if (R.graph) {
      R.graph.selectedId = R.selectedEntityId;
      R.graph.update(R.knowledge);
    }
  }
  function pick(id) {
    R.selectedEntityId = id;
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
    let visible = entities;
    if (!all) {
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
    $("at-all").textContent = all ? "精简" : "展开全部";
    $("at-all").disabled = !all && entities.length === visible.length;
    queueMicrotask(() => {
      if (activeData !== data || R.knowledge !== data || data.cursorSeq > R.cursorSeq) return;
      renderCard(selected);
      renderEvents(data, selected);
    });
    return {...data, entities: visible, relations: relations.filter(r => ids.has(r.source) && ids.has(r.target))};
  }
  window.atlasView = {pick,project,renderClues,labels: () => wide()};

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
    const history = profiles.filter(p => p.summary && p.summary !== e.currentSummary)
      .sort((a,b) => b.uptoSeq-a.uptoSeq)
      .map(p => {
        const source = Number.isInteger(p.evidenceSeq) ? cite(p.evidenceSeq, "查看原文") : "";
        return `<p>${escape(p.summary)}${source ? "<br>"+source : ""}</p>`;
      }).join("");
    card.innerHTML = `
      <div class="ec-head"><span class="ec-name">${escape(e.name)}</span>
        ${latest("faction") ? '<span class="ec-faction">' + escape(latest("faction")) + '</span>' : ""}
        <button id="at-dismiss" aria-label="关闭档案">×</button></div>
      <div class="ec-alias">${escape(e.aliases?.join(" · "))}</div>
      ${String(e.id).startsWith("k_") && window.BBManager?.correct ? '<div class="ec-tools"><button id="at-edit">纠错</button></div>' : ""}
      <div class="ec-summary">${escape(e.currentSummary)}</div>${facts}
      <button id="ec-jump-btn" class="ec-jump" data-seq="${Number(e.firstAppearSeq)}">首次出场 ↗</button>
      ${e.lastAppearSeq !== e.firstAppearSeq ? cite(e.lastAppearSeq,"最近出场") : ""}
      ${history ? "<h4>人物经历</h4>"+history : ""}`;
    $("at-dismiss").onclick = () => pick(null);
    if ($("at-edit")) $("at-edit").onclick = () => { if (wide()) expand(false); window.BBManager.correct(e); };
  }
  let eventOwner;
  function renderEvents(data, person) {
    const box = $("foreshadows");
    box.hidden = !person;
    if (eventOwner !== person?.id) {
      eventOwner = person?.id;
      box.classList.add("collapsed");
      eventLimit = 30;
      eventKind = "event";
    }
    if (!person) { $("fs-list").replaceChildren(); $("fs-count").textContent=""; return; }
    const names = [person.name,...(person.aliases || [])].filter(Boolean);
    const grouped = {event:[],clue:[]};
    for (const ev of data.events || []) {
      if (ev.participants?.length ? !ev.participants.includes(person.id) :
          !names.some(name => [ev.title,ev.clueText,ev.resolved && ev.revealText].some(t => t && t.includes(name)))) continue;
      const key = ev.kind || (data.stats?.dynamic ? "event" : "clue");
      grouped[key === "event" ? "event" : "clue"].push(ev);
    }
    if (!grouped[eventKind].length) eventKind = grouped.event.length ? "event" : "clue";
    $("fs-head").querySelector("b").textContent = person.name + " · 情节与伏笔";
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
          ${ev.evidenceSeq == null ? (ev.evidenceSeq === undefined ? cite(ev.plantedSeq, chapter(ev.plantedSeq)) : "") : cite(ev.evidenceSeq, chapter(ev.evidenceSeq))}
          ${ev.resolved ? '<div class="fs-reveal">' + escape(ev.revealText) + " " + cite(ev.resolvedSeq,"回收") + "</div>" : ""}
        </div>`).join("") || '<div class="empty-tip">继续阅读以发现情节与伏笔</div>'}
      ${rows.length > eventLimit ? '<button id="at-more">查看更多</button>' : ""}`;
  }
  const clues = $("pane-clues");
  let clueLimit = 30, clueBook;
  function renderClues(data) {
    if (!clues) return;
    if (!R.book || data.cursorSeq > R.cursorSeq) { clues.replaceChildren(); return; }
    if (clueBook !== R.book.bookId) {
      clueBook = R.book.bookId;
      clueLimit = 30;
      clues.scrollTop = 0;
    }
    const rows = (data.events || []).filter(e => e.kind === "clue" || (!e.kind && !data.stats?.dynamic)).reverse();
    const open = rows.filter(e => !e.resolved).length;
    clues.innerHTML = `<div class="at-bar"><b>伏笔</b><span>未揭晓 ${open} · 已回收 ${rows.length-open}</span></div>
      <div class="fs-list">${rows.slice(0,clueLimit).map(ev => `
        <article class="fs-item ${ev.resolved ? "resolved" : ""}">
          <div class="fs-title">${escape(ev.title)} <span class="fs-status">${ev.resolved ? "已回收" : "未揭晓"}</span></div>
          <div class="fs-clue">${escape(ev.clueText)}</div>
          ${ev.evidenceSeq == null ? (ev.evidenceSeq === undefined ? cite(ev.plantedSeq, chapter(ev.plantedSeq)) : "") : cite(ev.evidenceSeq, chapter(ev.evidenceSeq))}
          ${ev.resolved ? '<div class="fs-reveal">' + escape(ev.revealText) + " " + cite(ev.resolvedSeq,"回收") + "</div>" : ""}
        </article>`).join("") || '<div class="empty-tip">已读内容里还没有发现伏笔</div>'}
      ${rows.length > clueLimit ? '<button id="at-next-clues">查看更早的伏笔</button>' : ""}</div>`;
  }
  clues?.addEventListener("click", e => {
    const btn = e.target.closest("button");
    if (btn?.id === "at-next-clues") { clueLimit += 30; renderClues(R.knowledge); }
    if (btn?.dataset.seq != null && +btn.dataset.seq <= R.cursorSeq) jumpToSeq(+btn.dataset.seq, undefined, {instant:true}).catch(e => toast(e.message));
  });
  wrap.addEventListener("click", e => {
    const button = e.target.closest("button");
    if (!button) return;
    const d = button.dataset;
    if (d.person) pick(d.person);
    if (d.kind) { eventKind = d.kind; eventLimit = 30; renderEvents(activeData,activeData.entities.find(n => n.id===eventOwner)); }
    if (button.id === "at-more") { eventLimit += 30; renderEvents(activeData,activeData.entities.find(n => n.id===eventOwner)); }
    if (d.seq != null && +d.seq <= R.cursorSeq) {
      if (wide()) expand(false);
      jumpToSeq(+d.seq, undefined, {instant:true}).catch(e => toast(e.message));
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
