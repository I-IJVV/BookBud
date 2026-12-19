const fs=require("node:fs");
const path=require("node:path");
const os=require("node:os");
const assert=require("node:assert/strict");
const {JSDOM}=require("jsdom");
const dir=fs.mkdtempSync(path.join(os.tmpdir(),"bookbud5-ui-"));
const data=path.join(dir,"data");
process.env.BOOKBUD_DATA_DIR=data;
process.env.BOOKBUD_FORCE_MOCK="1";
delete process.env.LLM_API_KEY;
fs.cpSync(path.resolve(__dirname,"../data/books/tide"),path.join(data,"books/tide"),{recursive:true});
async function run(){
  const server=await require("../server").startServer({port:0,quiet:true});
  const errors=[];
  let dom;
  try {
    dom=await JSDOM.fromURL(server.url+"/reading/",{
      resources:"usable",runScripts:"dangerously",pretendToBeVisual:true,
      beforeParse(w){
        w.fetch=(url,options)=>fetch(new URL(url,server.url),options);
        w.addEventListener("error",e=>errors.push(e.message));
        w.HTMLDialogElement.prototype.close=function(value){this.returnValue=value;this.open=false;this.dispatchEvent(new w.Event("close"));};
      }
    });
    const w=dom.window;
    const get=selector=>w.document.querySelector(selector);
    async function wait(selector){
      for(let i=0;i<100;i++){if(get(selector))return get(selector); await new Promise(r=>setTimeout(r,50));}
      throw Error(selector+" timeout "+errors.join(" "));
    }
    (await wait('.book-card[data-book-id="tide"]')).click();
    (await wait("#overlay-book.open .bb-entry")).click();
    await wait("#bb-plan");
    assert.equal(get("#bb-plan").value,"follow");
    get("#bb-start").click();
    await wait("#bb-model-details[open]");
    assert.match(get("#bb-error").textContent,/密钥/);
    get("#bb-close").click();
    get("#bk-read-btn").click();
    await wait("#r-flow p");
    get("#theme-btn").click();
    (await wait("#theme-dlg.open .bb-entry")).click();
    await wait("#bb-plan");
    assert(get("#bb-status").textContent.includes("5 章"));
    get("#bb-accept").click();
    assert(!get("dialog"));
    assert.deepEqual(errors,[]);
    console.log("完整阅读器与本地服务集成通过：管理面板、无密钥提示、进入阅读、手动进度确认");
  } finally {dom?.window.close();await server.close();}
}
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>fs.rmSync(dir,{recursive:true,force:true}));
