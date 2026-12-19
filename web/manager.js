// BookBud · 阅读进度和统一授权的后台解析
(function () {
  "use strict";
  const $ = id => document.getElementById(id);
  const escape = value => String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
  const stateNames = {idle:"未启动", running:"解析中", queued:"排队中", paused:"已暂停", cancelled:"已取消", error:"任务异常", done:"已完成"};
  const jobs = new Map();
  const key = id => "bb5-progress-" + id;
  const read = k => { try { return localStorage.getItem(k); } catch { return null; } };
  const write = (k,v) => { try { localStorage.setItem(k,String(v)); } catch {} };
  const mode = () => read("bb5-mode") || "strict";
  let ctx, R, active, marker, busy, gap=false, asking=false, pollTimer;
  const idOf = () => R?.book?.bookId;
  function furthest(id = idOf()) { return Math.max(0,Number(read(key(id)))||0); }
  function numberAt(seq, list) {
    const n = list.findIndex(c => seq < c.baseSeq+c.paraCount);
    return n < 0 ? list.length : n+1;
  }
  function blocked() { return gap || !!R?.atlasPreview; }
  function accept(seq,force=false) {
    if (force || seq > furthest()) {
      write(key(idOf()), seq);
      if (force || R.lockMode!=="manual") ctx.onMode?.();
    }
  }
  async function api(bookId,action,extra) {
    return ctx.apiPost("/builder", {bookId,action,...extra});
  }
  function remember(job) {
    const prev = jobs.get(job.bookId);
    jobs.set(job.bookId,job);
    if (R.sessionOpen && job.bookId===idOf() && prev && (prev.completed!==job.completed || prev.throughSeq!==job.throughSeq)) ctx.loadKnowledge();
    if (active?.id===job.bookId) showProgress(job);
  }
  async function poll() {
    clearTimeout(pollTimer);
    try {
      const result = await api(undefined,"jobs");
      const list = result.jobs || [];
      for (const job of list) remember(job);
    } catch(e) { if (active) error(e); }
    finally {
      clearTimeout(pollTimer);
      pollTimer = setTimeout(poll,[...jobs.values()].some(j=>["running","queued"].includes(j.state)) ? 1400 : 12000);
    }
  }

  // Sequential credit uses foreground dwell time, never time spent behind a dialog.
  function visible() {
    return !document.hidden && !document.querySelector(".dlg-mask.open,.sheet.open,dialog[open]") && !R.atlasPreview;
  }
  function resetClock() { if (marker) marker.time=performance.now(); }
  function beat(payload) {
    const {bookId,event,chapter,seqStart,seqEnd} = payload;
    if (event==="open" || event==="close") { marker=null; gap=false; return; }
    if (!Number.isInteger(seqEnd) || !visible() || !R.manifest || idOf()!==bookId) return;
    const limit=furthest(), now=performance.now(), last=marker;
    const same=last && last.id===bookId && last.chapter===chapter && last.start===seqStart && last.end===seqEnd;
    const elapsed=last ? (now-last.time)/1000 : 0;
    const pace=Number(read("bb5-pace"))||600;
    const minTime=last ? Math.min(50,Math.max(1,last.chars*30/pace)) : 0;
    if (same && !gap && !jobs.get(bookId)?.follow) return;
    const skipped=seqStart>limit+1 || (!last && seqStart>limit && limit===0);
    const rapid=last && !same && seqEnd>limit && elapsed<minTime && seqStart>last.start;
    const over=seqEnd>limit && (skipped || rapid || (gap && seqStart>limit && elapsed<minTime));
    if (over && !gap) ctx.toast("已临时跳转，自动解析暂停。可在设置中确认已读位置");
    gap=over;
    if (!same) {
      const ch=R.chapters[chapter];
      const chars=ch?.paragraphs.slice(seqStart-ch.baseSeq,seqEnd-ch.baseSeq+1).join("").length || 120;
      marker={id:bookId, chapter, start:seqStart,end:seqEnd,time:now,chars};
    }
    if (gap) return;
    accept(seqEnd);
    if (last && !same && elapsed>=minTime && elapsed<240 && last.chars>50 && seqStart>last.start) {
      write("bb5-pace",Math.round(.8*pace+.2*Math.max(180,Math.min(1800,last.chars*60/elapsed))));
    }
    advance(bookId,seqEnd);
  }
  const cloudBook=id=>"bb5-cloud-"+id;
  let consent={}, lastSubmitted=null;
  const allowed=(id=idOf())=> !!(id && consent.accepted && consent.hasKey && consent.baseUrl && read(cloudBook(id))===consent.baseUrl);
  async function syncConsent() {
    consent={};
    try { consent=await ctx.apiGet("/consent"); } catch {}
    return consent;
  }
  async function authorize(id) {
    await syncConsent();
    if (!consent.hasKey) throw Error("请先在设置中配置模型密钥。");
    if (!consent.accepted) {
      if (!await ask("云端上传协议","使用 AI 时，BookBud 会向 "+consent.baseUrl+" 发送相关正文、对话、批注及知识库摘要。本书将在后台按已读进度解析并生成随评，预取最多 2,000 字，可能产生模型费用。此授权适用于后续主动使用 AI 的书，可在知识库设置中撤销。","同意并使用","暂不使用")) return false;
      consent=await ctx.apiPost("/consent",{accepted:true,baseUrl:consent.baseUrl});
    }
    if (!consent.accepted) return false;
    write(cloudBook(id),consent.baseUrl);
    return true;
  }
  async function advance(id,cursorSeq) {
    const job=jobs.get(id);
    if (!allowed(id) || !job?.follow || !["running","queued","done"].includes(job.state) || busy || R.lockMode==="manual") return;
    if(lastSubmitted?.id===id && lastSubmitted.cursorSeq>=cursorSeq)return;
    if(cursorSeq>job.targetSeq+1) return;
    busy=true;
    try {
      const res=await api(id,"auto",{cursorSeq});
      remember(res);
      lastSubmitted={id,cursorSeq};
      if(["queued","running"].includes(res.state))poll();
    } catch(e){ctx.toast(e.message);}
    finally {busy=false;}
  }
  function dialog(html) {
    const box=document.createElement("dialog");
    box.className="bb-manager";
    box.innerHTML=html;
    document.body.append(box);
    if (box.showModal) box.showModal(); else box.open=true;
    box.addEventListener("keydown",e=>e.stopPropagation());
    box.addEventListener("close",()=>{box.remove();resetClock();});
    return box;
  }
  function ask(title,body,yes,no="取消",field="") {
    return new Promise(resolve=>{
      const box=dialog('<h2>'+escape(title)+'</h2><p>'+escape(body)+'</p>'+field+
        '<footer><button>'+escape(no)+'</button><button class="primary">'+escape(yes)+'</button></footer>');
      const [cancel,ok]=box.querySelectorAll("footer button");
      cancel.onclick=()=>box.close();
      ok.onclick=()=>{const input=box.querySelector("input");if(!input || input.reportValidity()) box.close("yes");};
      box.addEventListener("close",()=>resolve(box.returnValue==="yes" ? (box.querySelector("input")?.value ?? true) : false));
    });
  }
  const yuan=x=> Number.isFinite(Number(x)) ? "约 ¥"+Number(x).toFixed(4) : "未知";
  async function beforeAI() {
    if (asking || !R.book) return false;
    asking=true;
    const id=idOf();
    try {
      const seq=ctx.currentParaRange()?.seqEnd;
      const cursorSeq=gap && !R.atlasPreview && Number.isInteger(seq)?seq:furthest(id);
      const s=await api(id,"status",{follow:true,cursorSeq});
      if (id!==idOf() || !await authorize(id) || id!==idOf()) return false;
      const follow=s.state==="idle" || (s.follow && ["queued","running","done"].includes(s.state));
      const jump=!R.atlasPreview && (gap || (s.follow && cursorSeq>s.targetSeq+1));
      if (jump) {
        const question=follow?"将从上次解析位置补齐到当前进度，并预取最多 2,000 字。预计"+yuan(s.estimatedCost)+"。":"确认后将已读进度推进到当前页。";
        if (!await ask("确认已读进度？","当前为临时跳转。"+question+"保留原进度时，伴读只参考原先已读内容。",follow?"确认并解析到这里":"标记已读","保留原进度")) return true;
        gap=false;accept(cursorSeq);resetClock();
      }
      if(follow && (jump || s.state==="idle")) {
        if(["running","queued"].includes(s.state))await api(id,"pause");
        const started=await api(id,"start",{follow:true,cursorSeq,consent:true});
        lastSubmitted={id,cursorSeq};remember(started);poll();
      }
      return true;
    } catch(e) {ctx.toast(e.message);return false;}
    finally {asking=false;}
  }
  async function correct(ent) {
    const cursorSeq=R.cursorSeq,id=idOf();
    const name=await ask("修正人物称呼","新称呼从当前阅读进度起生效，请避免填入后文身份。","保存","取消",'<input required maxlength="40" value="'+escape(ent.name)+'">');
    if(!name || !name.trim())return;
    try {await api(id,"correct",{id:ent.id,name:name.trim(),cursorSeq});ctx.loadKnowledge();}
    catch(e) {ctx.toast(e.message);}
  }

  function showProgress(job) {
    if (!$("bb-status")) return;
    $("bb-status").textContent=(stateNames[job.state]||"未启动")+" · "+job.completed+" / "+job.total+" 章";
    $("bb-meter").max=job.total||1;
    $("bb-meter").value=job.completed||0;
    if(job.inputTokens!=null) $("bb-used").textContent="已用 "+((job.inputTokens||0)+(job.outputTokens||0)).toLocaleString()+" tokens · "+yuan(job.cost);
    if(job.logs) $("bb-logs").textContent=job.logs.slice(-30).join("\n") || "暂无解析记录";
    $("bb-pause").hidden=!["running","queued"].includes(job.state);
    $("bb-resume").hidden=!["paused","error"].includes(job.state);
    $("bb-cancel").hidden=!job.follow && ["idle","cancelled","done"].includes(job.state);
  }
  function error(e) {
    if ($("bb-error")) $("bb-error").textContent=e.message;
    else ctx.toast(e.message);
  }
  async function open(book) {
    if(!book || active)return;
    const id=book.bookId;
    const box=dialog('<header><h2>知识库设置</h2><button aria-label="关闭">×</button></header><p>读取中…</p>');
    active={id,box};
    box.querySelector("button").onclick=()=>box.close();
    box.addEventListener("close",()=>{if(active?.box===box)active=null;});
    try {
      const {manifest}=await ctx.apiGet("/book/"+encodeURIComponent(id));
      const current=numberAt(furthest(id),manifest.chapters);
      const request={follow:true,cursorSeq:furthest(id)};
      await syncConsent();
      let s=await api(id,"status",request);
      if(active?.box!==box)return;
      const cfg=s.config;
      const inBook=R.sessionOpen && id===idOf();
      box.innerHTML=`
        <header><h2>知识库设置</h2><button id="bb-close" aria-label="关闭">×</button></header>
        <div class="bb-summary">
          <strong>${escape(manifest.title)}</strong>
          <span id="bb-status"></span>
          <progress id="bb-meter"></progress>
          <small id="bb-used"></small>
          <div class="bb-row">
            <button id="bb-pause">暂停</button><button id="bb-resume">继续</button><button id="bb-cancel">取消任务</button>
          </div>
        </div>
        <section>
          <h3>随阅读进度解析 · 提前最多 2,000 字</h3>
          <p id="bb-estimate"></p>
          <small>预取保留完整段落，翻页间隔和字数用于估计阅读速度。快速跳转时暂停自动解析。</small>
        </section>
        <details id="bb-model-details">
          <summary>模型与授权 · ${escape(cfg.model||"未配置")}</summary>
          <p>聊天、批注和知识库共用模型设置。费用为估算值，实际以服务商账单为准。</p>
          <div class="bb-row"><button id="bb-llm">模型设置</button><button id="bb-revoke" ${consent.accepted?"":"hidden"}>撤销云端授权</button></div>
        </details>
        <details>
          <summary>阅读进度与防剧透</summary>
          <label>阅读回退时
          <select id="bb-mode"><option value="strict">严格跟随当前段落</option><option value="furthest">允许使用最远已读内容</option><option value="off">关闭防剧透</option></select></label>
          <p id="bb-position">已读至目录第 ${current} 章 · 第 ${furthest(id)+1} 段（全书）</p>
          <button id="bb-accept" ${inBook?"":"hidden"}>将已读位置设为当前页</button>
        </details>
        <details>
          <summary>导入、导出与解析日志</summary>
          <div class="bb-row"><button id="bb-import">导入 JSON</button><input id="bb-file" type="file" accept=".json" hidden><button id="bb-export">导出知识库</button><button id="bb-refresh">刷新日志</button></div>
          <pre id="bb-logs"></pre>
        </details>
        <p id="bb-error" role="alert"></p>
        <footer><button id="bb-later">关闭</button><button class="primary" id="bb-start">开始解析</button></footer>
      `;
      $("bb-mode").value=mode();
      $("bb-mode").onchange=async e=>{
        const next=e.target.value;
        if(next==="off" && !await ask("关闭防剧透？","所有书籍的图谱与 AI 可能透露未读情节。","仍然关闭")) {e.target.value=mode();return;}
        write("bb5-mode",next);ctx.onMode?.();
      };
      $("bb-accept").onclick=()=>{
        const seq=ctx.currentParaRange()?.seqEnd;
        if(Number.isInteger(seq)) {gap=false;accept(seq,true);box.close();ctx.toast("已更新阅读进度");}
      };
      $("bb-llm").onclick=()=>{box.close();ctx.openLlmDlg();};
      $("bb-revoke").onclick=async()=>{
        try {
          consent=await ctx.apiPost("/consent",{accepted:false,baseUrl:consent.baseUrl});
          box.close();ctx.toast("已撤销云端授权");
        } catch(e){error(e);}
      };
      $("bb-close").onclick=$("bb-later").onclick=()=>box.close();
      function estimate() {
        showProgress(s);
        $("bb-estimate").textContent="预计新增 "+((s.estimatedInput||0)+(s.estimatedOutput||0)).toLocaleString()+" tokens · "+yuan(s.estimatedCost)+(s.config.hasKey?"":" · 尚未配置密钥");
        $("bb-start").hidden=s.follow && ["running","queued","done","paused"].includes(s.state) && allowed(id);
      }
      estimate();
      async function run(action,data={}) {
        if(active?.working)return;
        active.working=true;
        $("bb-error").textContent="";
        try {
          const result=await api(id,action,data);
          if(action==="export") {
            const a=document.createElement("a");
            a.href=URL.createObjectURL(new Blob([JSON.stringify(result.data)],{type:"application/json"}));
            a.download="BookBud-"+id+".json";a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000);
            return;
          }
          if(action==="import" && inBook)ctx.loadKnowledge();
          if(action==="cancel")write(cloudBook(id),"");
          lastSubmitted=null;
          remember(result);
          if(active?.box===box)box.close();
          ctx.toast(({import:"知识库已导入",pause:"任务已暂停",cancel:"已停止云端解析"})[action] || "已提交后台任务");
          poll();

        } catch(e) {error(e);}
        finally {if(active?.box===box)active.working=false;}
      }
      async function start(resume) {
        try {
          $("bb-error").textContent="";
          if (!s.config.hasKey) $("bb-model-details").open=true;
          if (!await authorize(id)) return;
          await run(resume?"resume":"start",{...request,consent:true});
        } catch(e) {error(e);}
      }
      $("bb-start").onclick=()=>start(false);
      $("bb-pause").onclick=()=>run("pause");
      $("bb-cancel").onclick=()=>run("cancel");
      $("bb-resume").onclick=()=>start(true);
      $("bb-refresh").onclick=async()=>{try{s=await api(id,"status",request);estimate();}catch(e){error(e);}};
      $("bb-export").onclick=()=>run("export");
      $("bb-import").onclick=()=>$("bb-file").click();
      $("bb-file").onchange=async e=>{
        const file=e.target.files[0]; e.target.value="";
        if(!file)return;
        try {
          const data=JSON.parse(await file.text());
          if(await ask("导入知识库？","请核对书籍和版本，导入会替换本书原有解析结果。","确认导入")) await run("import",{data});
        } catch(err){error(err);}
      };
    } catch(e){box.close();ctx.toast(e.message);}
  }

  function init(options) {
    ctx=options;R=ctx.R;
    const button=document.createElement("button");
    button.className="bb-entry";button.textContent="知识库";
    button.onclick=()=>{$("theme-dlg").classList.remove("open");open(R.book);};
    (document.querySelector("#theme-dlg .ai-settings")||document.querySelector("#theme-dlg .dlg-btns")).append(button);
    document.addEventListener("visibilitychange",resetClock);
    syncConsent();poll();
  }
  window.BBManager={init,mode,beat,blocked,furthest,beforeAI,correct,allowed,syncConsent};
})();
