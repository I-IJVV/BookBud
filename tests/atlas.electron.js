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
  const seek=n=>{
    q("#at-range").value=n;
    q("#at-range").dispatchEvent(new Event("change"));
  };
  const first=q("#r-title").textContent;
  seek(26);
  await wait(()=>nodes().length===6 && q("#r-title").textContent!==first,"timeline and reading");
  if(q("#at-range").max!=="25" || !q("#pane-clues .fs-reveal"))throw Error("limit or clues");
  if (!q("#foreshadows").hidden) throw Error("unselected events");
  chart.trigger("click",{dataType:"node",data:nodes()[0]});
  await wait(()=>q(".ec-name"),"profile");
  if (!q("#foreshadows.collapsed") || q("#foreshadows").hidden) throw Error("collapsed details");
  click("#fs-head");
  if (q("#foreshadows.collapsed")) throw Error("show details");
  click('[data-depth="1"]');
  await sleep(160);
  const one=nodes().length;
  click('[data-depth="2"]');
  await sleep(160);
  if(nodes().length<one || !q('[data-depth="2"][aria-pressed="true"]')) throw Error("degrees");
  click("#at-all");
  click("#at-dismiss");
  seek(2);
  await wait(()=>nodes().length===2 && !q(".fs-reveal"),"rewind");
  await sleep(230);
  click("#at-back");
  await wait(()=>q("#at-back").hidden && q("#r-title").textContent===first,"restore");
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
  return "PASS: real ECharts render, expand, progress cap, chapter sync, clues, profile, 1/2 degree, rewind, return, collapse, lookup, resize, reopen, annos";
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
