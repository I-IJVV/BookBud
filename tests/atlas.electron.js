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
  await wait(()=>q("#bk-title").textContent.includes("潮汐"),"open");
  click("#bk-read-btn");
  await wait(()=>q("#r-flow p"),"reading");
  await sleep(260);
  click('[data-tab="graph"]');
  await wait(()=>q("#graph-canvas canvas"),"render");
  click("#at-full");
  await wait(()=>q(".at-wide"),"expand");
  const chart=echarts.getInstanceByDom(q("#graph-canvas"));
  const nodes=()=>chart.getOption()?.series?.[0].data || [];
  const seek=n=>{
    q("#at-range").value=n;
    q("#at-range").dispatchEvent(new Event("change"));
  };
  const first=q("#r-title").textContent;
  seek(26);
  await wait(()=>nodes().length===6 && q("#r-title").textContent!==first,"timeline and reading");
  if(q("#at-range").max!=="25" || !q(".fs-reveal"))throw Error("limit or clues");
  chart.trigger("click",{dataType:"node",data:nodes()[0]});
  await wait(()=>q(".ec-name"),"profile");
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
  click("#at-play");
  await wait(()=>q("#at-play").textContent.includes("暂停"),"play");
  await sleep(230);
  click("#at-play");
  click("#at-back");
  await wait(()=>q("#at-back").hidden && q("#r-title").textContent===first,"restore");
  click("#at-full");
  if(q(".at-wide")) throw Error("collapse");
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
  return "PASS: real ECharts render, expand, progress cap, chapter sync, clues, profile, 1/2 degree, rewind, playback, return, collapse, lookup";
}
app.whenReady().then(async()=>{
  const server=await require("../server").startServer({port:0,quiet:true});
  const win=new BrowserWindow({show:false,width:1300,height:850,webPreferences:{backgroundThrottling:false}});
  win.webContents.on("console-message",(_,level,msg)=>{if(level>=2) console.log(msg);});
  await win.loadURL(server.url+"/reading/");
  console.log(await win.webContents.executeJavaScript("("+verify.toString()+")()"));
  win.destroy();await server.close();app.exit(0);
}).catch(err=>{console.error(err);app.exit(1);});
app.on("quit",()=>{try{fs.rmSync(dir,{recursive:true,force:true});}catch{}});
