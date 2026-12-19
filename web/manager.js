// BookBud · 阅读进度和按书授权的后台解析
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
    if (R.sessionOpen && job.bookId===idOf() && prev && prev.completed!==job.completed) ctx.loadKnowledge();
    if (active?.id===job.bookId) showProgress(job);
  }
  async function poll(startup=false) {
    clearTimeout(pollTimer);
    try {
      const result = await api(undefined,"jobs");
      const list = result.jobs || [];
      for (const job of list) remember(job);
      if (startup) {
        const paused = list.filter(j=>j.state==="paused");
        if (paused.length && !active) {
          const j=paused[0];
          if (await ask("继续解析？","《"+(j.title || j.bookId)+"》已暂停。打开知识库检查模型、范围和费用后可以继续。","查看任务","暂不继续"))
            await open({bookId:j.bookId,title:j.title||j.bookId});
        }
      }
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
    const job=jobs.get(bookId);
    const target=Math.min(R.manifest.chapterCount,chapter+2);
    if (!job?.follow || !["running","queued","done"].includes(job.state) || job.target>=target || job.target+1<target || busy || R.lockMode==="manual") return;
    busy=true;
    api(bookId,"auto",{target}).then(res=>{remember({...res,bookId});poll();}).catch(e=>ctx.toast(e.message)).finally(()=>{busy=false;});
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
  const cloud=(s,target,follow)=>"将向 "+s.config.baseUrl+" 的 "+s.config.model+" 发送未解析正文（截至目录第 "+target+" 章）及最多八条未回收伏笔摘要。"+(follow?"之后随正常阅读持续发送，提前 1 章。":"")+"本次"+yuan(s.estimatedCost)+"，按每百万输入 2 元、输出 8 元估算，实际以服务商账单为准。";
  async function beforeAI() {
    if (!gap || asking || !R.book || R.atlasPreview) return;
    asking=true;
    try {
      const id=idOf(),target=R.ch+1,seq=ctx.currentParaRange()?.seqEnd;
      const s=await api(id,"status",{target});
      if (id!==idOf() || !Number.isInteger(seq)) return;
      const build=s.follow && s.completed<target && s.config.hasKey;
      if (await ask("确认已读进度？","当前为临时跳转。"+(build?cloud(s,target,false):"确认后将已读进度推进到当前页。")+"若保留原进度，伴读仍受原进度限制。",build?"确认并解析到这里":"标记已读","保留原进度")){
        gap=false;accept(seq);resetClock();
        if(build) {
          if(["running","queued"].includes(s.state) && target>s.target) await api(id,"pause");
          if(!["running","queued"].includes(s.state) || target>s.target) await api(id,"start",{target,follow:true,consent:true});
          poll();
        }
      }
    } catch(e) {ctx.toast(e.message);}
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
  async function open(book,imported=false) {
    if(!book || active)return;
    const id=book.bookId;
    const box=dialog('<header><h2>知识库设置</h2><button aria-label="关闭">×</button></header><p>读取中…</p>');
    active={id,box};
    box.querySelector("button").onclick=()=>box.close();
    box.addEventListener("close",()=>{if(active?.box===box)active=null;});
    try {
      const {manifest}=await ctx.apiGet("/book/"+encodeURIComponent(id));
      const total=manifest.chapterCount;
      const current=numberAt(furthest(id),manifest.chapters);
      const followTarget=Math.min(current+1,total);
      let s=await api(id,"status",{target:followTarget});
      if(active?.box!==box)return;
      const cfg=s.config;
      const inBook=R.sessionOpen && id===idOf();
      box.innerHTML=`
        <header><h2>${imported?"已导入 · 选择解析方式":"知识库设置"}</h2><button id="bb-close" aria-label="关闭">×</button></header>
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
          <h3>解析范围</h3>
          <div class="bb-row">
            <select id="bb-plan" aria-label="解析范围">
              <option value="follow">随阅读进度 · 提前 1 章</option>
              <option value="custom">指定截止章节</option>
              <option value="all">全书</option>
              <option value="local">仅本地识别</option>
            </select>
            <input id="bb-target" type="number" min="1" max="${total}" value="${Math.min(total,45)}" aria-label="截止章节" hidden>
          </div>
          <p id="bb-estimate"></p>
          <small>章节按目录顺序计数，包含卷首。顺读时按翻页间隔和字数估计速度，快速跳转暂停自动解析。</small>
        </section>
        <details id="bb-model-details">
          <summary>解析模型 · ${escape(cfg.model||"未配置")}</summary>
          <label><input id="bb-independent" type="checkbox" ${cfg.separate?"checked":""}> 单独设置解析模型</label>
          <div id="bb-endpoint" ${cfg.separate?"":"hidden"}>
            <label>服务地址<input id="bb-base" type="url" value="${escape(cfg.baseUrl)}"></label>
            <label>模型<input id="bb-model" value="${escape(cfg.model)}"></label>
            <label>API Key<input id="bb-key" type="password" autocomplete="off" placeholder="${cfg.hasKey && cfg.separate?"留空沿用原密钥":"请输入密钥"}"></label>
          </div>
          <div class="bb-row"><button id="bb-config">保存解析模型</button><button id="bb-llm">伴读模型设置</button></div>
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
        <footer><button id="bb-later">${imported?"暂不解析":"关闭"}</button><button class="primary" id="bb-start">开始解析</button></footer>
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
      $("bb-independent").onchange=e=>{$("bb-endpoint").hidden=!e.target.checked;};
      $("bb-llm").onclick=()=>{box.close();ctx.openLlmDlg();};
      $("bb-close").onclick=$("bb-later").onclick=()=>box.close();
      const plan=$("bb-plan"), count=$("bb-target");
      const target=()=>plan.value==="follow"?followTarget:plan.value==="custom"?Number(count.value):total;
      if(!imported && !s.follow && s.target) { plan.value="custom"; count.value=s.target; }
      let token=0;
      async function estimate(refresh=true) {
        const v=++token;
        count.hidden=plan.value!=="custom";
        $("bb-start").textContent=plan.value==="local"?"设为本地识别":"开始解析";
        if(plan.value==="local") { $("bb-estimate").textContent="保留已解析数据，停止新增云端解析。";return; }
        if(!count.hidden && !count.checkValidity()){ $("bb-estimate").textContent="请输入 1～"+total+" 的整数。";return; }
        try {
          const result=refresh?await api(id,"status",{target:target()}):s;
          if(v!==token || active?.box!==box)return;
          s=result;showProgress(s);
          $("bb-estimate").textContent="截至第 "+target()+" 章 · 预计新增 "+((s.estimatedInput||0)+(s.estimatedOutput||0)).toLocaleString()+" tokens · "+yuan(s.estimatedCost)+(s.config.hasKey?"":" · 尚未配置密钥");
        } catch(e) {error(e);}
      }
      plan.onchange=()=>estimate();
      count.onchange=()=>estimate();
      showProgress(s);estimate(true);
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
          if(active?.box===box)box.close();
          ctx.toast(({config:"解析模型已保存",import:"知识库已导入",pause:"任务已暂停",cancel:"已停止云端解析"})[action] || "已提交后台任务");
          poll();
          if(action==="config")setTimeout(()=>open(book,imported),100);
        } catch(e) {error(e);}
        finally {if(active?.box===box)active.working=false;}
      }
      $("bb-config").onclick=()=>run("config",{config:{separate:$("bb-independent").checked,baseUrl:$("bb-base").value.trim(),model:$("bb-model").value.trim(),apiKey:$("bb-key").value.trim()}});
      async function authorize(resume) {
        if(!resume && plan.value==="local") { if(s.follow || ["running","paused","queued"].includes(s.state)) return run("cancel");box.close();return; }
        if(!resume && !count.hidden && !count.reportValidity())return;
        try {
          const end=resume?s.target:target(),follow=resume?s.follow:plan.value==="follow";
          const info=await api(id,"status",{target:end});
          if(!info.config.hasKey){$("bb-model-details").open=true;throw new Error("请先配置并保存模型密钥，或选择仅本地识别。");}
          if(await ask("允许云端解析？",cloud(info,end,follow),"同意并开始"))await run(resume?"resume":"start",{consent:true,target:end,follow});
        } catch(e) {error(e);}
      }
      $("bb-start").onclick=()=>authorize(false);
      $("bb-pause").onclick=()=>run("pause");
      $("bb-cancel").onclick=()=>run("cancel");
      $("bb-resume").onclick=()=>authorize(true);
      $("bb-refresh").onclick=()=>estimate();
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
    for(const host of ["llm-dlg","theme-dlg"]) {
      const btn=document.createElement("button");
      btn.className="bb-entry";btn.textContent="知识库与防剧透设置  ›";
      btn.onclick=()=>{$(host).classList.remove("open");open(R.book);};
      $(host).querySelector(".dlg-btns").before(btn);
    }
    const button=document.createElement("button");
    button.className="bb-entry";button.textContent="知识库设置";
    button.onclick=()=>open(R.book);
    $("bk-read-btn").before(button);
    document.addEventListener("visibilitychange",resetClock);
    poll(true);
  }
  window.BBManager={init,mode,beat,blocked,furthest,beforeAI,correct,imported:book=>open(book,true)};
})();
