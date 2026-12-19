const fs=require("node:fs");
const assert=require("node:assert/strict");
const path=require("node:path");
const {JSDOM}=require("jsdom");
const load=file=>fs.readFileSync(path.resolve(__dirname,"../web",file),"utf8");
const dom=new JSDOM(load("reader.html"),{runScripts:"outside-only",url:"http://localhost/",pretendToBeVisual:true});
const w=dom.window,d=w.document;
const $=id=>d.getElementById(id);
const wait=()=>new Promise(resolve=>setImmediate(resolve));
async function check(){
  w.HTMLDialogElement.prototype.close=function(value){this.returnValue=value;this.open=false;this.dispatchEvent(new w.Event("close"));};
  let time=0;
  w.performance.now=()=>time;
  w.eval(load("manager.js"));
  const book={bookId:"demo",title:"测试"};
  const manifest={...book,chapterCount:50,chapters:Array.from({length:50},(_,i)=>({idx:i,baseSeq:i*3,paraCount:3,paragraphs:["文","字","章"]}))};
  const R={sessionOpen:true,book,manifest,chapters:manifest.chapters,lockMode:"auto",ch:0};
  const status={...book,completed:2,total:50,target:2,state:"done",follow:true,config:{baseUrl:"https://example.com",model:"model",hasKey:true},logs:[]};
  const calls=[];
  const M=w.BBManager;
  M.init({R,apiGet:async()=>({manifest}),apiPost:async(url,body)=>{
    calls.push(body);
    if(body.action==="jobs")return{jobs:[status]};
    return status;
  },toast:()=>{},currentParaRange:()=>({seqEnd:R.ch*3+2}),loadKnowledge:()=>{}});
  await wait();
  await M.imported(book);
  assert.equal($("bb-plan").value,"follow");
  assert.equal($("bb-mode").value,"strict");
  $("bb-start").click();await wait();
  const dialog=d.querySelector("dialog:last-of-type");
  assert(dialog.textContent.includes("https://example.com"));
  dialog.querySelector("button").click();await wait();
  assert(!calls.some(c=>c.action==="start"));
  $("bb-close").click();
  function page(ch){
    R.ch=ch;
    M.beat({bookId:book.bookId,event:"page",chapter:ch,seqStart:ch*3,seqEnd:ch*3+2});
  }
  page(0);time+=5000;page(1);await wait();
  assert.equal(M.furthest(),5);
  assert.equal(calls.find(c=>c.action==="auto").target,3);
  time+=60000;page(29);time+=60000;page(29);
  assert(M.blocked());
  assert.equal(M.furthest(),5);
  assert.equal(calls.filter(c=>c.action==="auto").length,1);
  const prompt=M.beforeAI();await wait();
  assert(d.querySelector("dialog").textContent.includes("第 30 章"));
  d.querySelector("dialog button.primary").click();await prompt;
  assert.equal(calls.find(c=>c.action==="start").target,30);
  assert.equal(M.furthest(),89);
  console.log("管理界面通过：云解析二次确认、随读预取、跳章保护及显式补齐");
}
check().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>dom.window.close());
