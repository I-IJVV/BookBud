// Run node_modules/electron/dist/electron.exe tests/atlas.electron.js
const {app,BrowserWindow}=require("electron");
const fs=require("node:fs"),path=require("node:path");
const dir=fs.mkdtempSync(path.join(require("os").tmpdir(),"atlas-"));
app.setPath("userData",dir);
const data=path.join(dir,"data");
for(const sub of ["books/tide","knowledge/tide","memory","personas"])
  fs.cpSync(path.join(__dirname,"../data",sub),path.join(data,sub),{recursive:true});
process.env.BOOKBUD_DATA_DIR=data;
process.env.BOOKBUD_FORCE_MOCK="1";
delete process.env.LLM_API_KEY;
async function verify() {
  const q=s=>document.querySelector(s);
  const sleep=ms=>new Promise(r=>setTimeout(r,ms));
  const wait=async(fn,msg)=>{
    for(let i=0;i<65;i++){if(fn())return;await sleep(60);}
    throw Error(msg);
  };
  const click=s=>q(s).click();
  localStorage.setItem("bb5-progress-tide","25");
  await wait(()=>q('[data-book-id="tide"]'),"book");
  click('[data-book-id="tide"]');
  await wait(()=>q("#r-flow p"),"reading");
  await sleep(260);
  const first=q("#r-title").textContent;
  if(q("#reader-top #cursor-slider") || q("#reader-top #ci-pct") || q("#reader-top #resync-btn")) throw Error("top progress bar remains");
  if(!q("#at-rail #cursor-slider") || !q("#at-rail #at-back") || !q(".graph-foot #at-ch")) throw Error("graph slider layout");
  const tabsBox=q(".side-tabs");
  if(!q('.side-tab[data-tab="annos"]') || tabsBox.scrollWidth>tabsBox.clientWidth+1) throw Error("annotation tab layout");
  click('[data-tab="graph"]');
  await wait(()=>q("#graph-canvas canvas"),"render");
  if (q("#at-full") || q("#at-play")) throw Error("legacy controls");
  const split=q("#reader-main").offsetWidth;
  const toggle = async () => {
    const b=q("#at-toggle"),{x,y,width,height}=b.getBoundingClientRect();
    const title=q("#r-title").textContent, transform=q("#r-flow").style.transform;
    if (!b.contains(document.elementFromPoint(x+width/2,y+height/2))) throw Error("toggle obscured");
    for (const type of ["mousedown","mouseup","click"]) b.dispatchEvent(new MouseEvent(type,{clientX:x+width/2,clientY:y+height/2,bubbles:true}));
    await sleep(150);
    if(q("#r-title").textContent!==title || q("#r-flow").style.transform!==transform || q(".reader.resizing")) throw Error("page jump");
  };
  await toggle();
  await wait(()=>q(".at-wide"),"expand");
  if (q("#reader-main").offsetWidth!==split || q("#side-panel").offsetWidth!==innerWidth) throw Error("expanded sidebar layout");
  const chart=echarts.getInstanceByDom(q("#graph-canvas"));
  const nodes=()=>chart.getOption()?.series?.[0].data || [];
  const slider=q("#cursor-slider");
  if(!slider || slider.closest("#pane-graph")!==q("#pane-graph")) throw Error("slider not in graph pane");
  slider.dispatchEvent(new MouseEvent("mousedown",{bubbles:true,button:0}));
  for(const n of [8,14,20,26]){
    slider.value=String(n);
    slider.dispatchEvent(new Event("input",{bubbles:true}));
    await sleep(40);
  }
  window.dispatchEvent(new MouseEvent("mouseup",{bubbles:true}));
  await wait(()=>nodes().length===6 && /进度 seq 25/.test(q("#graph-hint").textContent),"smooth slider graph");
  if(q("#r-title").textContent!==first) throw Error("slider jumped reading text");
  if(Number(slider.value)!==25) throw Error("slider progress cap");
  if(!q("#pane-clues .fs-reveal")) throw Error("clues at cap");
  await toggle();
  click('[data-tab="clues"]');
  const clues=q("#pane-clues"), beforeClues=clues.textContent;
  const oldClue=[...clues.querySelectorAll("button[data-seq]")].find(b=>Number(b.dataset.seq)<15);
  if(!oldClue)throw Error("missing older clue citation");
  oldClue.click();
  await wait(()=>q("#return-pos-btn.open"),"clue jump");
  await sleep(350);
  if(clues.textContent!==beforeClues || !clues.contains(oldClue))throw Error("clues changed after citation");
  click("#return-pos-btn");
  await wait(()=>q("#r-title").textContent===first,"return from clue");
  if(clues.textContent!==beforeClues)throw Error("clues changed after return");
  click('[data-tab="graph"]');
  await toggle();

  const chLabel=q("#at-ch"),foot=q(".graph-foot").getBoundingClientRect(),chRect=chLabel.getBoundingClientRect();
  if(!/回音/.test(chLabel.textContent) || chRect.right>foot.right || foot.right-chRect.right>24 || chRect.top<q("#at-rail").getBoundingClientRect().bottom-1) throw Error("chapter bottom-right");
  if (!q("#foreshadows").hidden) throw Error("unselected events");
  // Exercise the canvas itself, including empty margins outside the cluster.
  await sleep(550);
  const canvas=q("#graph-canvas canvas"), bounds=canvas.getBoundingClientRect();
  const series=()=>chart.getModel().getSeriesByIndex(0);
  const nodePoint=i=>{ chart.getZr().refreshImmediately();return series().getData().getItemGraphicEl(i).transformCoordToGlobal(0,0); };
  async function drag([x,y],dx,dy) {
    function fire(type,t) {
      canvas.dispatchEvent(new MouseEvent(type,{bubbles:true,button:0,buttons:type==="mouseup"?0:1,
        clientX:bounds.left+x+dx*t,clientY:bounds.top+y+dy*t}));
    }
    fire("mousemove",0);fire("mousedown",0);
    for(let i=1;i<=6;i++){fire("mousemove",i/6);await sleep(25);}
    fire("mouseup",1);await sleep(60);
  }
  const beforePan=chart.getViewOfSeriesModel(series()).group.x;
  await drag([12,15],70,30);
  const pan=chart.getViewOfSeriesModel(series()).group.x;
  const afterPan=nodePoint(0);
  if(Math.abs(pan-beforePan-70)>2)throw Error("empty margin cannot pan");
  await drag(afterPan,60,45);
  const afterDrag=nodePoint(0);
  await sleep(200);
  const settled=nodePoint(0);
  if(Math.hypot(settled[0]-afterDrag[0], settled[1]-afterDrag[1])>3)throw Error("node snapped back");
  if(Math.hypot(afterDrag[0]-afterPan[0]-60,afterDrag[1]-afterPan[1]-45)>20)throw Error("node drag missed");
  const edges=series().getEdgeData();
  if(!edges.count())throw Error("no edges");
  edges.eachItemGraphicEl(edge=>{
    const line=edge.childOfName("line"), label=edge.getTextContent();
    if(!label||label.ignore)throw Error("label hidden");
    const mid=line.transformCoordToGlobal(...line.pointAt(0.5)), pos=label.transformCoordToGlobal(0,0);
    if(!label.style.text || label.style.text==="{c}")throw Error("missing relation text");
    if(Math.hypot(mid[0]-pos[0],mid[1]-pos[1])>22)throw Error("detached relation");
  });
  if(q(".ec-name"))throw Error("drag opened profile");
  for(const type of ["mousemove","mousedown","mouseup","click"]) canvas.dispatchEvent(new MouseEvent(type,{
    bubbles:true,button:0,clientX:bounds.left+settled[0],clientY:bounds.top+settled[1]}));
  await wait(()=>q(".ec-name"),"profile");
  if (!q("#foreshadows.collapsed") || q("#foreshadows").hidden) throw Error("collapsed details");
  if(q("#entity-card [data-depth]") || /关系变化|总览|一度关系|二度关系/.test(q("#entity-card").textContent)) throw Error("legacy relation/depth sections");
  if(getComputedStyle(q("#entity-card")).backgroundColor!==getComputedStyle(q("#side-panel")).backgroundColor) throw Error("entity card background");
  click("#fs-head");
  if (q("#foreshadows.collapsed")) throw Error("show details");
  click("#at-all");
  click("#at-dismiss");
  slider.dispatchEvent(new MouseEvent("mousedown",{bubbles:true,button:0}));
  slider.value="2";
  slider.dispatchEvent(new Event("input",{bubbles:true}));
  window.dispatchEvent(new MouseEvent("mouseup",{bubbles:true}));
  await wait(()=>nodes().length===2 && !q(".fs-reveal"),"rewind");
  click("#at-back");
  await wait(()=>q("#at-back").hidden && q("#ci-state").textContent.includes("自动跟随"),"restore");
  if(q("#r-title").textContent!==first) throw Error("reading text moved");
  await toggle();
  if(q(".at-wide")) throw Error("collapse");
  click('[data-tab="clues"]');
  if (!q("#pane-clues.on .fs-item") || q("#pane-clues .fs-reveal")) throw Error("clues tab");
  await wait(()=>nodes().length>=2,"names");
  const walker=document.createTreeWalker(q("#r-flow"),NodeFilter.SHOW_TEXT);
  let n;
  while((n=walker.nextNode()) && !n.textContent.includes("姓温")){}
  const r=new Range(),i=n.textContent.indexOf("温");
  r.setStart(n,i);r.setEnd(n,i+1);getSelection().removeAllRanges();getSelection().addRange(r);
  n.parentElement.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true}));
  if(q("#at-lookup").style.display==="none")throw Error("lookup");
  click("#at-lookup");
  await wait(()=>q(".ec-name")?.textContent==="温","lookup profile");
  // 侧边栏拖动：隐藏窗口下 rAF 会被暂停，用定时器替身验证拖动中即时重排且不推进阅读进度
  const realRaf=window.requestAnimationFrame;
  window.requestAnimationFrame=cb=>setTimeout(()=>cb(performance.now()),16);
  try {
    const panel=q("#side-panel"),resizer=q("#side-resizer"),flow=q("#r-flow"),viewport=q("#r-viewport");
    const before={width:panel.offsetWidth,title:q("#r-title").textContent,col:parseFloat(flow.style.columnWidth),furthest:window.BBManager.furthest()};
    const x=panel.getBoundingClientRect().left;
    resizer.dispatchEvent(new MouseEvent("mousedown",{bubbles:true,button:0,clientX:x}));
    window.dispatchEvent(new MouseEvent("mousemove",{bubbles:true,clientX:x+80}));
    await sleep(220);
    if(!q(".reader.resizing") || panel.offsetWidth!==before.width-80) throw Error("resize width during drag");
    const liveCol=parseFloat(flow.style.columnWidth);
    if(liveCol!==viewport.clientWidth-92 || liveCol===before.col) throw Error("resize reflow during drag");
    if(q("#r-title").textContent!==before.title || window.BBManager.furthest()!==before.furthest) throw Error("resize progress drift");
    window.dispatchEvent(new MouseEvent("mouseup",{bubbles:true,clientX:x+80}));
    await sleep(220);
    if(q(".reader.resizing") || panel.offsetWidth!==before.width-80 || parseFloat(flow.style.columnWidth)!==viewport.clientWidth-92) throw Error("resize settle");
    if(q("#r-title").textContent!==before.title || !q("#r-flow p")) throw Error("resize layout");
  } finally { window.requestAnimationFrame=realRaf; }
  // 折叠后的展开按钮与收起按钮同款，位于功能栏下方，点击可恢复侧栏。
  q("#side-collapse-btn").click();
  await sleep(280);
  const reopen=q("#side-reopen-btn"),topbar=q("#reader-top"),rr=reopen.getBoundingClientRect();
  if(reopen.className!=="side-tool" || reopen.textContent.trim()!=="‹") throw Error("reopen style");
  if(reopen.offsetParent===null || rr.top<topbar.offsetHeight || rr.right>q("#reader-main").getBoundingClientRect().right) throw Error("reopen placement");
  reopen.click();
  await sleep(280);
  if(q("#side-panel").classList.contains("collapsed") || reopen.style.display!=="none") throw Error("reopen action");
  click('[data-tab="annos"]');
  await sleep(100);
  if(!q("#pane-annos.on .annos-head")) throw Error("annotation pane");
  return "PASS: real ECharts render, margin pan, node drag, edge alignment, expand, smooth slider graph, progress cap, bottom-right chapter, clues, profile, rewind, return, collapse, lookup, resize, reopen, annos";
}
app.whenReady().then(async()=>{
  const server=await require("../server").startServer({port:0,quiet:true});
  const win=new BrowserWindow({show:false,width:1300,height:850,webPreferences:{backgroundThrottling:false}});
  const errors=[];
  win.webContents.on("console-message",(_,level,msg,line,file)=>{if(level>=3) errors.push([msg,line,file]);});
  await win.loadURL(server.url+"/reading/");
  console.log(await win.webContents.executeJavaScript("("+verify.toString()+")()"));
  if(errors.length) throw Error(JSON.stringify(errors));
  win.destroy();await server.close();app.exit(0);
}).catch(err=>{console.error(err);app.exit(1);});
app.on("quit",()=>{try{fs.rmSync(dir,{recursive:true,force:true});}catch{}});
