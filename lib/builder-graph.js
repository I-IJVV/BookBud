// novel2graph raw -> chapter deltas. Every fact is dated locally, never by model offsets.
const {createHash}=require("node:crypto");
const idFor=name=>"k_"+createHash("sha256").update(name).digest("hex").slice(0,16);
const str=(v,n=180)=>typeof v==="string"?v.trim().slice(0,n):"";
const list=v=>Array.isArray(v)?v.filter(x=>x&&typeof x==="object").slice(0,250):[];
const fields=["summary","identity","faction","strength","personality"];
// 模型有时把指代词当成人名。它们没有独立身份，不能参与实体匹配。
const isPronoun = value => /^(?:我|你|您|他|她|它|咱|俺)(?:们)?$|^(?:自己|本人|此人|对方|彼此|大家|众人|某人)$/.test(value);
function eventEvidenceSeq(event, paragraphs, baseSeq) {
  const normalize = text => String(text || "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const quote = normalize(event.evidence);
  const summary = normalize(event.clueText);
  const phrases = new Set();
  for (let i = 0; i < summary.length - 2; i++) phrases.add(summary.slice(i, i + 3));
  const ranked = paragraphs.map((text, index) => {
    const line = normalize(text);
    const score = quote.length >= 6 && line.includes(quote) ? 10000 :
      [...phrases].filter(phrase => line.includes(phrase)).length;
    return { index, score };
  }).sort((a, b) => b.score - a.score);
  const [best, second] = ranked;
  return best && best.score >= 3 && best.score > (second?.score || 0) ? baseSeq + best.index : null;
}
function delta(raw,chapter){
  const {paragraphs:p,baseSeq:b,idx}=chapter, end=b+p.length-1;
  const entities=new Map(), relations=[], events=[], merges=[], unverified=new Set();
  function locate(term){
    if(!term)return -1;
    const i=p.findIndex(s=>s.includes(term));
    return i<0?-1:b+i;
  }
  function add(term){
    const name=str(term,40);
    if (isPronoun(name)) return;
    const seq=locate(name);
    if(seq<0){if(name.length>=2)unverified.add(name);return;}
    if(!entities.has(name)){
      const mentions=[];
      p.forEach((line,i)=>{if(line.includes(name))mentions.push(i+b);});
      entities.set(name,{name,firstAppearSeq:seq,firstAppearChapter:idx,profile:{},mentions});
    }
    return entities.get(name);
  }
  for(const row of [...list(raw.new_characters),...list(raw.character_updates)]){
    const e=add(row.name);
    if(!e)continue;
    // Legacy aliases alone do not establish identity. Require an explicit self-introduction.
    for(const alias of Array.isArray(row.aliases)?row.aliases.slice(0,20):[]){
      if(typeof alias!=="string"||alias.length<3||alias===e.name)continue;
      const i=p.findIndex(line=>line.includes(alias)&&line.includes("我叫"+e.name)
        &&line.indexOf(alias)<line.indexOf("我叫"+e.name));
      if(i>=0&&add(alias))merges.push({alias,name:e.name,at:b+i});
    }
    if(["item","group","person"].includes(row.kind))e.kind=row.kind;
    for(const k of fields){
      const val=str(row[k]||(k==="summary"?row.role:""));
      if(val)e.profile[k]=val;
    }
  }
  for(const row of list(raw.identities)){
    const quote=str(row.evidence),at=locate(quote);
    if(at<0||!quote.includes(row.name)||!quote.includes(row.alias))continue;
    const a=add(row.alias),n=add(row.name);
    if(a&&n&&a!==n)merges.push({alias:a.name,name:n.name,at});
  }
  for(const row of list(raw.relations)){
    const a=add(row.a),c=add(row.b);
    if(!a||!c||a===c||!str(row.type))continue;
    const quote=str(row.evidence), at=locate(quote);
    const seq=at>=0&&quote.includes(a.name)&&quote.includes(c.name)&&quote.includes(row.type)?at:end;
    relations.push({a:a.name,b:c.name,label:str(row.type,40),directed:row.directed===true,
      sentiment:["warm","tense"].includes(row.sentiment)?row.sentiment:"neutral",startSeq:seq,evidenceSeq:seq});
  }
  for(const row of [...list(raw.events),...list(raw.clues).map(x=>({...x,kind:"clue"}))]){
    const text=str(row.summary);
    if(!text)continue;
    const participants=Array.isArray(row.characters)?row.characters.slice(0,30).map(add).filter(Boolean).map(x=>x.name):[];
    events.push({id:"ev_"+(chapter.eventKey??idx)+"_"+events.length,kind:row.kind==="clue"?"clue":"event",
      title:text.slice(0,18),clueText:text,plantedSeq:end,participants,resolve:str(row.resolve,60),
      evidenceSeq:eventEvidenceSeq({evidence:row.evidence,clueText:text},p,b)});
  }
  relations.sort((x,y)=>x.startSeq-y.startSeq);
  merges.sort((x,y)=>x.at-y.at);
  return {end,entities:[...entities.values()],relations,events,merges,unverified:[...unverified]};
}

function project(deltas,cursor,edits=[]){
  const byName=new Map(),future=new Set(),groups=new Map(),links=new Map(),events=[],relations=[];
  for(const d of deltas){
    for(const term of d.unverified||[])if(!isPronoun(term))future.add(term);
    for(const row of d.entities){
      if(isPronoun(row.name))continue;
      if(row.firstAppearSeq>cursor){future.add(row.name);continue;}
      if(!byName.has(row.name)){
        const e={id:idFor(row.name),firstAppearSeq:row.firstAppearSeq,firstAppearChapter:row.firstAppearChapter,
          name:row.name,aliases:[],profiles:[],kind:"person",faction:""};
        groups.set(e.id,e);byName.set(row.name,e);
      }
      const e=byName.get(row.name);
      for(const seq of row.mentions||[row.firstAppearSeq]){
        if(seq>cursor)break;
        e.globalMentions=(e.globalMentions||0)+1;
        if(seq>cursor-36)e.sceneMentions=(e.sceneMentions||0)+1;
        e.lastAppearSeq=Math.max(e.lastAppearSeq??0,seq);
      }
      if(d.end>cursor)continue;
      e.kind=row.kind||e.kind;
      if(Object.keys(row.profile).length){
        const profile={...e.profiles.at(-1),...row.profile,uptoSeq:d.end};
        e.profiles.push(profile);
        e.faction=profile.faction||"";
      }
    }
    for(const m of d.merges){
      if(m.at>cursor)continue;
      const a=byName.get(m.alias),n=byName.get(m.name);
      if(!a||!n||a===n)continue;
      const primary=a.firstAppearSeq<=n.firstAppearSeq?a:n,other=primary===a?n:a;
      primary.aliases=[...new Set([a.name,...a.aliases,n.name,...n.aliases])].filter(x=>x!==m.name);
      primary.name=m.name;
      primary.globalMentions=(a.globalMentions||0)+(n.globalMentions||0);
      primary.sceneMentions=(a.sceneMentions||0)+(n.sceneMentions||0);
      primary.lastAppearSeq=Math.max(a.lastAppearSeq,n.lastAppearSeq);
      primary.profiles=[...a.profiles,...n.profiles].sort((x,y)=>x.uptoSeq-y.uptoSeq);
      primary.faction=n.faction||a.faction;
      for(const key of [m.name,...primary.aliases])byName.set(key,primary);
      groups.delete(other.id);
    }
  }
  for(const name of byName.keys())future.delete(name);
  // Even an earlier summary can contain an inferred identity. Suppress the entire
  // field, including its shortened title, until its names have textual support.
  const terms=[...future].filter(t=>t.length>=2);
  const hidden=terms.length?new RegExp(terms.map(t=>t.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")).join("|")):null;
  if(hidden)for(const e of groups.values()){
    e.profiles=e.profiles.map(profile=>{
      for(const k of fields)if(profile[k]&&hidden.test(profile[k]))delete profile[k];
      return profile;
    });
    if(hidden.test(e.faction))e.faction="";
  }
  const clues=new Map();
  for(const d of deltas){
    for(const row of d.relations){
      if(row.startSeq>cursor||hidden?.test(row.label))continue;
      const source=byName.get(row.a)?.id,target=byName.get(row.b)?.id;
      if(!source||!target||source===target)continue;
      const key=(row.directed?[source,target]:[source,target].sort()).join(row.directed?">":"=");
      const prev=links.get(key);
      if(prev&&prev.label===row.label&&prev.sentiment===row.sentiment)continue;
      if(prev)prev.endSeq=row.startSeq-1;
      const {a,b,...rest}=row;
      const r={...rest,id:"kr_"+relations.length,source,target,endSeq:null};
      relations.push(r);links.set(key,r);
    }
    if(d.end>cursor)continue;
    for(const row of d.events){
      if(hidden?.test(row.clueText))continue;
      const {resolve,...rest}=row;
      const e={...rest,resolvedSeq:null,revealText:"",participants:[...new Set(row.participants.map(x=>byName.get(x)?.id).filter(Boolean))]};
      if(e.kind==="clue")clues.set(e.id,e);
      const old=clues.get(resolve);
      if(old&&old!==e&&!old.resolvedSeq){old.resolvedSeq=d.end;old.revealText=e.clueText;old.revealEvidenceSeq=e.evidenceSeq;}
      events.push(e);
    }
  }
  for(const edit of edits){
    const e=groups.get(edit.id);
    if(e&&edit.cursorSeq<=cursor)e.name=edit.name;
  }
  return {entities:[...groups.values()],relations,events,exists:true,hasEntitiesFile:true,coverageSeq:deltas.at(-1)?.end??-1,futureNames:[...future]};
}
module.exports={delta,project,isPronoun,eventEvidenceSeq};
