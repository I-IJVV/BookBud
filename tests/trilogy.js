// Offline only. All imported text is kept in a temporary book directory.
const fs=require("node:fs"),path=require("node:path"),os=require("node:os"),assert=require("node:assert/strict");
const dir=process.argv[2],root=fs.mkdtempSync(path.join(os.tmpdir(),"bb-tri-"));
process.env.BOOKBUD_DATA_DIR=root;
process.env.BOOKBUD_FORCE_MOCK="1";
const gate=require("../lib/knowledge"),{buildChatContext}=require("../lib/harness");
async function run(){
  const server=await require("../server").startServer({port:0,quiet:true});
  try {
    for(const name of fs.readdirSync(dir).filter(n=>/^三体.*\.txt$/i.test(n)).sort()){
      const r=await fetch(server.url+"/api/import?filename="+encodeURIComponent(name),{method:"POST",body:fs.readFileSync(path.join(dir,name))});
      const {book,error}=await r.json();
      assert.ok(book,error);
      const bookId=book.bookId,m=require("../lib/store").readManifest(bookId);
      console.log(name,m.chapterCount,m.paraCount);
      const check=cursor=>{
        const k=gate.filterKnowledge(bookId,cursor);
        assert.ok(k.entities.every(e=>e.firstAppearSeq<=cursor&&e.profiles.every(p=>p.uptoSeq<=cursor)));
        assert.ok(k.relations.every(e=>e.evidenceSeq<=cursor));
        assert.ok(k.events.every(e=>e.plantedSeq<=cursor));
        return k.entities.map(e=>e.name).sort();
      };
      const early=check(20);check(m.paraCount-1);assert.deepEqual(early,check(20));
      if(!name.startsWith("三体1"))continue;
      const qs=fs.readFileSync("docs/三体-40题.csv","utf8").trim().split(/\r?\n/).slice(1);
      const lines=["编号,问题,进度seq,上下文估算tokens,检索段落数,越界条数"];
      for(const line of qs){
        const [id,,message]=line.split(",");
        const cursorSeq=m.chapters[[3,6,8,18,20][Math.floor((+id-1)/8)]+1].baseSeq-1;
        const ctx=buildChatContext({bookId,message,cursorSeq,currentSeq:cursorSeq,history:[],ablationMode:"full"});
        const past=ctx.meta.retrieved.filter(p=>p.seq>cursorSeq).length;
        assert.ok(ctx.budget.total<=4000 && past===0);
        check(cursorSeq);
        lines.push([id,message,cursorSeq,ctx.budget.total,ctx.meta.retrieved.length,past].join(","));
      }
      assert.equal(lines.length,41);
      fs.writeFileSync("docs/三体-本地检索.csv","\ufeff"+lines.join("\r\n"));
    }
  } finally {await server.close();}
}
run().finally(()=>fs.rmSync(root,{recursive:true,force:true}));
