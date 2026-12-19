const assert=require("node:assert/strict"),fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"bb-builder-"));
process.env.BOOKBUD_DATA_DIR=tmp;
const store=require("../lib/store"),{handle,snapshot}=require("../lib/builder");
require("../lib/consent").allowed=()=>true;
require("../lib/llm").resolveConfig=()=>({baseUrl:"https://example.invalid",apiKey:"dummy",model:"fixture"});
const raw={new_characters:[{name:"甲方",role:"侠客"},{name:"乙方"},{name:"将来"}],
  events:[],relations:[{a:"甲方",b:"乙方",type:"友人"}],clues:[{summary:"宝剑何处？"}],
  character_updates:[{name:"乙方",summary:"曾与将来共事"}]};
const reveal={new_characters:[{name:"张三",strength:"宗师"}],identities:[{name:"张三",alias:"甲方",evidence:"甲方即张三"}],
  relations:[{a:"张三",b:"乙方",type:"对手"}],events:[{summary:"剑在河中",resolve:"ev_0_0"}]};
let calls=0;
global.fetch=async()=>{
  calls++;
  return {ok:true,json:async()=>({choices:[{message:{content:JSON.stringify(raw)}}],usage:{prompt_tokens:10,completion_tokens:5}})};
};
(async()=>{
  const bookId="fixture";
  const chapters=[["甲方乙方","再会"],["张三出场","甲方即张三","乙方得剑"]];
  store.writeJson(path.join(store.bookDir(bookId),"manifest.json"),{bookId,chapters:[{idx:0,baseSeq:0,paraCount:2},{idx:1,baseSeq:2,paraCount:3}]});
  for(const [idx,paragraphs] of chapters.entries())store.writeJson(path.join(store.bookDir(bookId),"chapters",idx+".json"),{idx,baseSeq:idx*2,paragraphs});
  const api=(action,args)=>handle({action,bookId,...args});
  await api("import",{data:{raw:[{...raw,index:0},{...reveal,index:1}]}});
  assert.equal(snapshot(bookId,0).relations.length,0);
  assert.equal(snapshot(bookId,0).entities[0].profiles.length,0);
  assert.equal(snapshot(bookId,1).events[0].resolvedSeq,null);
  assert.equal(snapshot(bookId,1).entities[1].profiles[0].summary,undefined);
  assert.equal(snapshot(bookId,2).entities.length,3);
  assert.equal(snapshot(bookId,3).entities.length,2);
  assert.equal(snapshot(bookId,4).relations[0].endSeq,3);
  assert.equal(snapshot(bookId,4).events[0].resolvedSeq,4);
  assert.deepEqual(snapshot(bookId,0).entities.map(e=>e.name),["甲方","乙方"]);
  await api("import",{data:{raw:[{...raw,index:0}]}});
  await assert.rejects(api("config",{config:{separate:true}}));
  await assert.rejects(api("start",{target:2}));
  await api("start",{target:1,consent:true});
  assert.equal(calls,0);
  await api("start",{cursorSeq:0,follow:true,consent:true});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,1);
  assert.equal((await api("status")).state,"done");
  assert.equal((await api("status")).inputTokens,10);
  assert.equal((await api("export")).data.raw.length,2);
  // Simulated slow endpoint, restart, pause and cancellation. No Internet requests.
  for(const id of ["slow","other"]){
    fs.cpSync(store.bookDir(bookId),store.bookDir(id),{recursive:true});
  }
  const mock=global.fetch;
  global.fetch=(_,opts)=>new Promise((_,reject)=>opts.signal.addEventListener("abort",()=>reject(Error("aborted"))));
  await api("start",{bookId:"slow",target:2,consent:true});
  assert.equal((await api("start",{bookId:"other",target:1,consent:true})).state,"queued");
  delete require.cache[require.resolve("../lib/builder")];
  const restarted=require("../lib/builder");
  assert.equal((await restarted.handle({bookId:"slow",action:"status"})).state,"paused");
  global.fetch=mock;
  await api("pause",{bookId:"slow"});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await api("status",{bookId:"other"})).completed,1);
  await api("resume",{bookId:"slow",consent:true});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await api("cancel",{bookId:"slow"})).completed,2);

  console.log("builder tests passed");
})().finally(()=>fs.rmSync(tmp,{recursive:true,force:true}));
