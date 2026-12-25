const {app,BrowserWindow}=require("electron");
const fs=require("node:fs"),path=require("node:path");
const dir=fs.mkdtempSync(path.join(require("os").tmpdir(),"bb-page-"));
app.setPath("userData",dir);
const data=path.join(dir,"data");
const id="example";
process.env.BOOKBUD_DATA_DIR=data;
process.env.BOOKBUD_FORCE_MOCK="1";
{
  const store=require("../lib/store");
  const text=["第一个标题","这段内容要找到的原句就在这里。",...Array.from({length:110},(_,i)=>i+" 阅读器分页测试。".repeat(10))];
  const quote=text[1];
  text[1]=text[0].repeat(650)+quote;
  const c={idx:0,title:text[0],baseSeq:0,paraCount:text.length,chars:text.join("").length};
  const later={...c,idx:1,baseSeq:text.length,title:"下一章"};
  store.writeJson(path.join(data,"books",id,"manifest.json"),{...c,paraCount:2*text.length,bookId:id,chapterCount:2,chapters:[c,later]});
  store.writeJson(path.join(data,"books",id,"chapters","1.json"),{...later,paragraphs:text});
  store.writeHighlightsCache(id,1,{version:3,mode:"mock",until:2*text.length-1,highlights:
    [130,200].map(seq=>({seq,startOff:0,endOff:8,quote:text[seq-text.length].slice(0,8),comment:"随评"+seq,tag:"旧评"}))});
  store.writeJson(path.join(data,"books",id,"chapters","0.json"),{...c,paragraphs:text});
  store.writeHighlightsCache(id,0,{version:3,mode:"mock",until:text.length-1,highlights:[{seq:1,startOff:1,endOff:1+quote.length,quote,comment:"定位测试",tag:"原句"},
    ...[35].map(seq=>({seq,startOff:0,endOff:8,quote:text[seq].slice(0,8),comment:"随评"+seq,tag:"旧评"}))]});
}
const seq=1;
require("../lib/store").writeChat(id,[{role:"assistant",cursorSeq:151,
  content:"- **seq 35 附近**：回到阅读器分页测试。\n另一处[[ch:1,seq:130]]\n- **seq 200**：不可定位。"}]);
fs.writeFileSync(path.join(data,"state.json"),JSON.stringify({books:{[id]:{furthestSeq:seq+150,lastPos:{chapter:1,seqTop:130}}}}));
async function verify(id,seq){
 const q=s=>document.querySelector(s),sleep=ms=>new Promise(r=>setTimeout(r,ms));
 localStorage.setItem("bb5-progress-"+id,String(seq+150));
 for(let i=0;i<60&&!q(".book-card");i++)await sleep(50);
 q(".book-card").click();await sleep(700);
 q('[data-tab="annos"]').click();await sleep(100);
 const item=[...document.querySelectorAll(".friend-highlight")].find(x=>x.dataset.id.split("_")[2]==seq && x.closest("#pane-annos"));
 const r=item.getBoundingClientRect();
 const x=r.left+70,y=r.top+20;
 const target=document.elementFromPoint(x,y);
 if(!item.contains(target))throw Error("card not visible");
 target.dispatchEvent(new MouseEvent("click",{bubbles:true,clientX:x,clientY:y}));
 for(const ms of [100,750]){
   await sleep(ms);
   const mark=q('.hl-mark[data-seq="'+seq+'"]'),b=mark.getBoundingClientRect(),v=q("#r-viewport").getBoundingClientRect(),p=q("#hl-pop").getBoundingClientRect();
   const visible=b.left>=v.left && b.right<=v.right && b.top>=v.top && b.bottom<=v.bottom;
   const clear=b.bottom<=p.top||b.top>=p.bottom||b.right<=p.left||b.left>=p.right;
   console.log(JSON.stringify({page:q(".reader-foot").textContent.trim().slice(0,12),left:b.left,visible,clear,open:!!q("#hl-pop.open")}));
   if(q(".reader-foot").textContent.trim().startsWith("1/"))throw Error("jump landed at paragraph start");
   if(!visible||!clear||!q("#hl-pop.open")||!item.textContent.includes(mark.textContent.trim()))throw Error("source hidden");
 }
 q('[data-tab="graph"]').click();
 const slider=q("#cursor-slider");
 slider.value="0";
 slider.dispatchEvent(new Event("input",{bubbles:true}));
 await sleep(250);
 if(Number(slider.value)!==0||!q('#r-flow .hl-mark[data-seq="1"]'))throw Error("rewind hid previously read comment");
 q('[data-tab="annos"]').click();
 const list=q("#pane-annos").textContent;
 if(!list.includes("随评130")||!list.includes("随评35")||list.includes("随评200"))throw Error("annotation cap: "+list);
 q('[data-tab="chat"]').click();await sleep(150);
 const chat=q("#chat-log").textContent, pill=q('#chat-log .cite-pill[data-seq="35"]');
 if(!pill || /seq|\*\*|^-/.test(chat) || q('#chat-log [data-seq="200"]'))throw Error("bad references: "+chat);
 pill.click();await sleep(100);
 const rect=q('#r-flow p[data-i="35"]').getBoundingClientRect(),v=q("#r-viewport").getBoundingClientRect();
 if(rect.right<=v.left || rect.left>=v.right)throw Error("citation off page");
 q('#chat-log .cite-pill[data-seq="130"]').click();await sleep(350);
 if(!q("#r-title").textContent.includes("下一章"))throw Error("second citation failed");
 return "PASS";
}
app.whenReady().then(async()=>{
 const server=await require("../server").startServer({port:0,quiet:true});
 const win=new BrowserWindow({show:false,width:1427,height:815,webPreferences:{backgroundThrottling:false}});
 win.webContents.on("console-message",(_,level,msg)=>{if(level===1)console.log(msg)});
 await win.loadURL(server.url+"/reading/");
 console.log(await win.webContents.executeJavaScript("("+verify.toString()+")("+JSON.stringify(id)+","+seq+")"));
 win.destroy();await server.close();app.quit();
}).catch(e=>{console.error(e);process.exitCode=1;app.quit()});
app.on("quit",()=>{
  fs.rmSync(data,{recursive:true,force:true});
  try { fs.rmSync(dir,{recursive:true,force:true}); } catch { /* Electron may still hold profile locks on Windows. */ }
});

