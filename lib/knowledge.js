// 知识图谱与伏笔的进度过滤（成员 A 数据契约 → 成员 B 门禁 → 成员 C 图谱）
const store = require("./store");
const { getBookView } = require("./book");

function clampCursor(cursorSeq, paraCount) {
  const n = Number(cursorSeq);
  if (!Number.isFinite(n)) return 0;
  const max = Math.max(0, (Number(paraCount) || 1) - 1);
  return Math.max(0, Math.min(max, Math.floor(n)));
}

// 默认 cursorSeq：未传时取该书 state.json 的 furthestSeq（-1 按 0 处理）
function resolveCursor(bookId, cursorSeq, manifest) {
  if (cursorSeq !== undefined && cursorSeq !== null && cursorSeq !== "" && Number.isFinite(Number(cursorSeq))) {
    return clampCursor(cursorSeq, manifest ? manifest.paraCount : 0);
  }
  const state = store.readState();
  const bs = store.bookState(state, bookId);
  return clampCursor(Math.max(0, bs.furthestSeq), manifest ? manifest.paraCount : 0);
}

// 以导入版本的 view 为弱键。每个进度桶只缓存精确游标的快照，
// 共享倒排表按需增长，回读时对出场和确认姓名的语境都做截断。
const indexes = new WeakMap();
const surnames = /[刘赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦许何吕张孔曹严华金魏陶姜谢邹喻柏窦章苏潘葛范彭郎鲁韦马苗方任袁柳鲍史唐费雷贺倪汤滕罗郝安常傅齐康伍余顾孟黄萧尹姚邵汪祁毛禹狄戴宋庞熊纪舒屈项祝董梁杜阮蓝闵席季贾江郭梅林钟徐邱骆高夏蔡田樊胡凌霍虞万卢莫房解丁邓洪包左石崔龚程邢裴陆荣翁荀甄叶白蒲卓赖乔谭申冉牛温庄柴阎连向易廖文曾关聂岳宁池楚肖龙黎段武穆邝]/g;
const stop = /任何|谢谢|安慰|石子|左手|高人|关门|牛弹琴|仙子|爷爷|姐姐|关心|严格|常人|易见|长大|氏$|虽然|点头|摇头|转身|抬头|轻声|高声|温声|连忙|何况|许多|顾自|向前|曾经|高高|解释|何必|石头|石板|黄纸|白眼|龙窑|龙脉|王朝|关系|安静|文钱|张符|左右|何人|何时|武夫|江湖|金丹|金身|文字|金色|文庙|关键|万年|高低|白衣|家$|道长$|山主$|师$|头$|[的了着过是有一不在这那就他她我你它也都还又把被要会到说问和与为个只很才将让从对给去于而之但没能得如似看听笑叫嘛啊吗呢吧喊]|先生|少年|时候|什么|年轻|老人|老头|师父|师傅|夫人|姑娘|公子|大人|小姐|老爷|孩子|掌柜|师兄|师弟|师姐|师妹|小子|大哥|叔叔|小镇|书院|读书|天下|自己|原本|知道|突然|自然|大概|地方|心中|如此|东西|百姓|当年|眼前|如今/;
const action = /^(?:轻声|低声|忽然|突然|好奇|微微|缓缓|笑着|连忙|大声|悄悄)?(?:说道|笑道|问道|答道|喊道|开口|转身|点头|摇头|皱眉|看着|望着|看向|望向|遇见|遇到|发现|决定|救下|离开|出发|走向|走来|走进|走出|起身|站起|抬头|低头|回头|放下|拿起|伸手|愣了|叹气|叹息|道(?=[：:“])|[叹答说笑问喊](?=[：:“，。！？了着]))/;
const intro = /(?:名叫|自称|徒弟|好友|喊住)$/;
const personIntro = /(?:少年|少女|男子|女子|老人|老者|孩子|小孩|姑娘|公子|书生|剑修|剑仙|修士|弟子|徒弟|朋友|好友|他|她|我|此人)，?(?:名为|叫做)$/;
const personRole = /^的(?:少年|少女|男子|女子|老人|老者|姑娘|书生|剑修|剑仙|修士|弟子)/;
// 本书的歧义词不影响其他书的同名人物。
const excludedNames = new Map([["bb28ed18a", new Set(["龙壁", "黄庭", "金醴", "白茅", "白莹", "白泽"])]]);
const invalidName = /^郎|氏|何谓|连坐|方所|宁肯|方肯|方先|方追|方争|文以载|白刃|陈旧|少女|温柔|高兴|高呼|高僧|张嘴|莫怕|何须|解惑|齐声|齐齐|胡乱|连声|陆续|方便|连连|解决|向下|文士|文臣|武官|安稳|高处|白猿|白雀|白忙|高明|郡守|太守|城隍|郎中|府主|宗主|施主|大爷|管事|舵主|老哥|老祖|道友|宫主|船主|兄弟|山君|供奉|首席|掌教|厨子|隐官|县令|判官|小友|天君|仙君|山长|盟主|某人|山神|[们府渡]$|白天|黄雀|孙子|老弟|老兄|老爷|老汉|青年|道人|道士|教书|马车|雷雨|武道|武学|江水|王八|龙王|玉玺|私印|郎赵|皇帝|将军|老者|夫子|弟子|掌门|城主|神仙|剑仙|长老|汉子|女子|男子|丫头|婆婆|妇人|小孩|小姑|老大|老二|前辈|后辈|师叔|师伯|小师|师尊|小哥|王爷|[庙郡县镇村山江河海湖水天雨雷雪风云车船剑刀拳印玺道学法术阁楼殿宫院巷街桥塔书纸笔墨砚瓷城州峰寺观宗派门国路亭堂树花石鸟鱼年日月夜]$/;
const glued = /[知多玩讪愣狞此分询越论疑合修直劝追哀苦冷骂嬉气讥怒别皮嗤自干唉坐哭坏凝喟感答推朗反点说笑看问道听走来去拿伸转摇抬低回望轻微缓忽突大连正便却再已先才竟刚站起皱随接忍开忙很只也就更又都还仍则向对跟将把并与和所时曾让能想会要被等着了地得从如在不没是有可好真一二三四五六七八九十上下左右前后]$/;
const subjectStart = /[，。！？：、“”「」；\s和与跟对向让给被找问喊请但而]$/;
const boundary = /^[，。！？：、“”「」；\s]|^$/;

function countThrough(list, seq) {
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid] <= seq) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// 只用明确语境确认姓名。普通提及仅参与已确认人物的出场统计。
function discoverNames(text, seq, found, excluded) {
  surnames.lastIndex = 0;
  let match;
  while ((match = surnames.exec(text))) {
    const pos = match.index;
    const before = text.slice(Math.max(0, pos - 3), pos);
    const introduced = intro.test(before) || (/(?:名为|叫做)$/.test(before) &&
      personIntro.test(text.slice(Math.max(0, pos - 5), pos)));
    if (before && !subjectStart.test(before) && !introduced) continue;
    for (const len of [2, 3]) {
      const after = text.slice(pos + len, pos + len + 8);
      if (!action.test(after) && !(introduced && (boundary.test(after) || personRole.test(after)))) continue;
      const name = text.slice(pos, pos + len);
      if (name.length !== len || /[^\u4e00-\u9fff]/.test(name) || stop.test(name) ||
          excluded?.has(name) || invalidName.test(name) || (len === 3 && glued.test(name))) continue;
      if (!found.has(name)) found.set(name, seq);
      break;
    }
  }
}

// 强语境之前，双字名仅回填独立称呼或宾语，避免把成语和长词中的子串当成出场。
function isMention(text, pos, name, candidate, seq) {
  if (name.length !== 2) return true;
  const before = text.slice(Math.max(0, pos - 3), pos);
  const after = text.slice(pos + 2, pos + 4);
  if (name === "白首" && /^(?:如新|偕老|不负)/.test(after)) return false;
  if (name === "黄龙" && (/直捣$/.test(before) || /^(?:袍|纹|三关)/.test(after))) return false;
  const strong = typeof candidate === "number" ? candidate : candidate.strong;
  return seq >= strong || (boundary.test(after) &&
    (!before || subjectStart.test(before) || /(?:见过|遇见|遇到|叫|认识|看见|看到|喊住)$/.test(before)));
}

// 批量匹配已确认姓名，保留同段重复出现的次数。
function scanMentions(view, from, to, names, visit) {
  if (!names.size || from >= to) return;
  const pattern = new RegExp(Array.from(names.keys()).sort((a, b) => b.length - a.length).join("|"), "g");
  for (let seq = from; seq < to; seq++) {
    const text = view.getPara(seq)?.text || "";
    let match;
    while ((match = pattern.exec(text))) {
      const name = match[0];
      if (isMention(text, match.index, name, names.get(name), seq)) visit(name, seq);
      pattern.lastIndex = match.index + 1;
    }
  }
}

// 与图谱分离，按导入版本只缓存人名和首次提及的段号。
const futureIndexes = new WeakMap();
function futureNames(view) {
  if (futureIndexes.has(view)) return futureIndexes.get(view);
  const names = new Map();
  const end = view.manifest.paraCount;
  const excluded = excludedNames.get(view.bookId);
  for (let seq = 0; seq < end; seq++) discoverNames(view.getPara(seq)?.text || "", seq, names, excluded);
  scanMentions(view, 0, end, names, (name, seq) => {
    if (seq < names.get(name)) names.set(name, seq);
  });
  futureIndexes.set(view, names);
  return names;
}

function extendIndex(index, view, cursor) {
  if (index.next > cursor) return;
  const added = new Map();
  const excluded = excludedNames.get(view.bookId);
  for (let seq = index.next; seq <= cursor; seq++) {
    discoverNames(view.getPara(seq)?.text || "", seq, added, excluded);
  }
  for (const [name, strong] of added) {
    if (index.candidates.has(name)) added.delete(name);
    else index.candidates.set(name, { strong, hits: [] });
  }
  const record = (name, seq) => index.candidates.get(name).hits.push(seq);
  scanMentions(view, 0, index.next, added, record);
  scanMentions(view, index.next, cursor + 1, index.candidates, record);
  index.next = cursor + 1;
}

function excerpt(view, seq, name) {
  const text = view.getPara(seq).text;
  const start = Math.max(0, text.indexOf(name) - 16);
  return (start ? "…" : "") + text.slice(start, start + 68) + (text.length > start + 68 ? "…" : "");
}

function extractDynamicKnowledge(view, cursorSeq) {
  const cursor = clampCursor(cursorSeq, view.manifest.paraCount);
  let index = indexes.get(view);
  if (!index) {
    index = { next: 0, candidates: new Map(), buckets: new Map() };
    indexes.set(view, index);
  }
  const bucket = Math.floor(cursor / 128);
  const cached = index.buckets.get(bucket);
  if (cached?.cursor === cursor) return cached.data;
  extendIndex(index, view, cursor);
  const ranked = [];
  for (const [name, row] of index.candidates) {
    if (row.strong > cursor) continue;
    const total = countThrough(row.hits, cursor);
    if (!total) continue;
    const scene = total - countThrough(row.hits, cursor - 36);
    ranked.push({ name, total, scene, hits: row.hits, rank: Math.log1p(total) + 2 * Math.log1p(scene) });
  }
  ranked.sort((a, b) => b.rank - a.rank);
  const people = [];
  for (const person of ranked) {
    if (people.some(p => p.name.startsWith(person.name) || person.name.startsWith(p.name))) continue;
    people.push(person);
    if (people.length === 64) break;
  }
  const entities = people.map(({ name, hits, total, scene }) => {
    const first = hits[0], last = hits[total - 1];
    const summary = "初登场：" + excerpt(view, first, name) + (last === first ? "" : "\n最近：" + excerpt(view, last, name));
    return { name, id: "person_" + name, firstAppearSeq: first, firstAppearChapter: view.getPara(first).ch,
      lastAppearSeq:last, currentSummary: summary, profiles: [{ uptoSeq: last, summary }], globalMentions: total, sceneMentions: scene };
  });
  const relations = [], events = [];
  for (let seq = cursor; seq >= Math.max(0, cursor - 35); seq--) {
    const text = view.getPara(seq)?.text || "";
    const action = text.match(/决定|答应|约定|发现|得知|揭开|告别|离开|重逢|相遇|救下|交给|赠给|遇见|受伤|失踪|拜师|立誓|出发/);
    if (!action) continue;
    const involved = entities.filter(e => text.includes(e.name));
    if (!involved.length) continue;
    events.push({ id: "action_" + seq, title: involved.map(e => e.name).join("、") + " · " + action[0],
      plantedSeq: seq, clueText: excerpt(view, seq, action[0]), participants: involved.map(e => e.id) });
  }
  for (let i = 0; i < people.length; i++) {
    const a = people[i];
    for (let j = i + 1; j < people.length; j++) {
      const b = people[j];
      let x = 0, y = 0;
      while (x < a.total && y < b.total) {
        const left = a.hits[x], right = b.hits[y];
        if (Math.abs(left - right) <= 1) {
          const seq = Math.max(left, right);
          const [source, target] = [entities[i].id, entities[j].id].sort();
          const id = source + "_" + target;
          relations.push({ id, source, target, label: left === right ? "同段出现" : "相邻出场", startSeq: seq, evidenceSeq: seq });
          if (left === right) events.push({ id: "scene_" + id, title: a.name + "与" + b.name + "首次同段出现",
            plantedSeq: seq, clueText: excerpt(view, seq, a.name), participants: [source, target] });
          break;
        }
        if (left < right) x++; else y++;
      }
    }
  }
  events.sort((a, b) => b.plantedSeq - a.plantedSeq);
  const data = { exists: true, dynamic: true, entities, relations, events: events.slice(0, 24) };
  if (index.buckets.size >= 32) index.buckets.delete(index.buckets.keys().next().value);
  index.buckets.set(bucket, { cursor, data });
  return data;
}

const staticMentions = new WeakMap();
function scoreEntities(view, cursor, entities, relations, events, data) {
  const weights = new Map(entities.map(e => [e.id, 0]));
  for (const r of relations) {
    for (const id of [r.source, r.target]) weights.set(id, weights.get(id) + 1);
  }
  const participants = new Map(data.events.map(ev => [ev.id, ev.participants]));
  const scores = entities.map(e => {
    const terms = [e.name, ...e.aliases].filter(Boolean).sort((a, b) => b.length - a.length);
    if (!data.dynamic && data.coverageSeq==null && view && terms.length) {
      if (!staticMentions.has(view)) staticMentions.set(view, new Map());
      const cache = staticMentions.get(view);
      const key = JSON.stringify(terms);
      if (!cache.has(key)) cache.set(key, { next: 0, hits: [] });
      const row = cache.get(key);
      const pattern = new RegExp(terms.map(t => t.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&")).join("|"), "g");
      for (; row.next <= cursor; row.next++) {
        const matches = view.getPara(row.next)?.text.match(pattern) || [];
        for (let i = 0; i < matches.length; i++) row.hits.push(row.next);
      }
      e.globalMentions = countThrough(row.hits, cursor);
      e.lastAppearSeq = row.hits[e.globalMentions - 1] ?? e.firstAppearSeq;
      e.sceneMentions = e.globalMentions - countThrough(row.hits, cursor - 36);
    }
    e.eventWeight = weights.get(e.id);
    for (const event of events) {
      if (event.resolved || (data.dynamic && event.plantedSeq < cursor - 35)) continue;
      if (participants.get(event.id)?.includes(e.id) || terms.some(t => (event.title + event.clueText).includes(t))) e.eventWeight++;
    }
    return Math.log1p(e.globalMentions) + 2.8 * Math.log1p(e.sceneMentions) + 0.8 * Math.log1p(e.eventWeight);
  });
  const max = Math.max(1, ...scores);
  entities.forEach((e, i) => {
    e.importance = Number((scores[i] / max).toFixed(4));
    e.symbolSize = 24 + Math.round(42 * e.importance);
  });
}

function supplement(data, local) {
  const names = new Map();
  for (const e of data.entities) for (const n of [e.name,...(e.aliases||[])]) names.set(n,e.id);
  const ids = new Map(local.entities.map(e=>[e.id,names.get(e.name)||e.id]));
  const newer = s=>s>data.coverageSeq;
  const added = local.entities.filter(e=>!names.has(e.name) && newer(e.lastAppearSeq));
  const valid = new Set([...added,...data.entities].map(e=>e.id));
  const map = id=>ids.get(id);
  const relations = local.relations.filter(r=>newer(r.startSeq)).map(r=>({...r,source:map(r.source),target:map(r.target)}))
    .filter(r=>valid.has(r.source)&&valid.has(r.target)&&r.source!==r.target);
  const events = local.events.filter(e=>newer(e.plantedSeq)).map(e=>({...e,kind:'event',participants:e.participants.map(map).filter(id=>valid.has(id))}));
  const latest = new Map(local.entities.filter(e=>newer(e.lastAppearSeq)).map(e=>[map(e.id),e]));
  const combined = data.entities.map(e=>{
    const seen=latest.get(e.id);
    return seen ? {...e,lastAppearSeq:seen.lastAppearSeq,sceneMentions:seen.sceneMentions,globalMentions:Math.max(e.globalMentions||0,seen.globalMentions)} : e;
  });
  return {...data,entities:combined.concat(added),relations:data.relations.concat(relations),events:data.events.concat(events)};
}

function filterKnowledge(bookId, cursorSeq, raw) {
  let data = raw || store.readKnowledgeRaw(bookId);
  const view = getBookView(bookId);
  const cursor = view ? clampCursor(cursorSeq, view.manifest.paraCount) : Math.max(0, Math.floor(Number(cursorSeq) || 0));
  const built = view && require('./builder').snapshot(bookId,cursor);
  if (built) data = cursor > built.coverageSeq ? supplement(built,extractDynamicKnowledge(view,cursor)) : built;
  if (view && (data.hasEntitiesFile === false || (!data.exists && !data.entities.length))) {
    data = extractDynamicKnowledge(view, cursor);
  }

  const entities = [];
  for (const e of data.entities) {
    if (!e || typeof e !== "object") continue;
    if (!Number.isFinite(Number(e.firstAppearSeq)) || Number(e.firstAppearSeq) > cursor) continue;
    const profiles = (Array.isArray(e.profiles) ? e.profiles : [])
      .filter((p) => p && Number.isFinite(Number(p.uptoSeq)) && Number(p.uptoSeq) <= cursor)
      .map((p) => ({ identity:p.identity, personality:p.personality, faction:p.faction, strength:p.strength, uptoSeq: Number(p.uptoSeq), evidenceSeq:p.evidenceSeq, summary: String(p.summary || "") }))
      .sort((a, b) => a.uptoSeq - b.uptoSeq);
    entities.push({
      id: e.id,
      name: e.name, kind:e.kind||"person", lastAppearSeq:e.lastAppearSeq<=cursor?e.lastAppearSeq:e.firstAppearSeq,
      aliases: Array.isArray(e.aliases) ? e.aliases.slice() : [],
      faction: e.faction || "",
      firstAppearChapter: e.firstAppearChapter,
      firstAppearSeq: Number(e.firstAppearSeq),
      profiles,
      currentSummary: profiles.length ? profiles[profiles.length - 1].summary : "",
      globalMentions: e.globalMentions || 0,
      sceneMentions: e.sceneMentions || 0,
      unlocked: true,
    });
  }
  const unlockedIds = new Set(entities.map((e) => e.id));

  const relations = data.relations
    .filter((r) => {
      if (!r || Number(r.evidenceSeq) > cursor) return false;
      if (!Number.isFinite(Number(r.startSeq)) || Number(r.startSeq) > cursor) return false;
      if (r.endSeq !== null && r.endSeq !== undefined && Number(r.endSeq) < cursor) return false;
      return unlockedIds.has(r.source) && unlockedIds.has(r.target);
    })
    .map((r) => ({
      id: r.id,
      source: r.source,
      target: r.target,
      directed:!!r.directed, label: r.label || "",
      sentiment: r.sentiment || "neutral",
      startSeq: Number(r.startSeq),
      endSeq: r.endSeq > cursor || r.endSeq === null || r.endSeq === undefined ? null : Number(r.endSeq),
      evidenceSeq: Number(r.evidenceSeq),
    }));

  const events = data.events
    .filter((ev) => ev && Number.isFinite(Number(ev.plantedSeq)) && Number(ev.plantedSeq) <= cursor)
    .map((ev) => {
      const resolvedSeq = ev.resolvedSeq == null ? NaN : Number(ev.resolvedSeq);
      const resolved = Number.isFinite(resolvedSeq) && cursor >= resolvedSeq;
      return {
        id: ev.id, kind:ev.kind||(data.dynamic?"event":"clue"), participants:(ev.participants||[]).filter(id=>unlockedIds.has(id)),
        title: ev.title || "",
        plantedSeq: Number(ev.plantedSeq),
        evidenceSeq: ev.evidenceSeq === undefined ? Number(ev.plantedSeq) : ev.evidenceSeq,
        revealEvidenceSeq: resolved ? (ev.revealEvidenceSeq === undefined ? resolvedSeq : ev.revealEvidenceSeq) : null,
        resolvedSeq: Number.isFinite(resolvedSeq) ? resolvedSeq : null,
        clueText: String(ev.clueText || ""),
        // 未到 resolvedSeq 时物理剔除 revealText，绝不下发
        revealText: resolved ? String(ev.revealText || "") : null,
        resolved,
      };
    })
    .sort((a, b) => a.plantedSeq - b.plantedSeq);

  scoreEntities(view, cursor, entities, relations, events, data);
  return {
    cursorSeq: cursor,
    entities,
    relations,
    events,
    relationHistory: data.relations.filter(r=>r.endSeq!=null && r.endSeq<cursor && r.startSeq<=cursor && r.evidenceSeq<=cursor && unlockedIds.has(r.source)&&unlockedIds.has(r.target))
      .map(({source,target,label,startSeq,endSeq,directed,evidenceSeq})=>({source,target,label,startSeq,endSeq,directed,evidenceSeq})),
    stats: {
      cursorSeq: cursor,
      totalEntities: data.entities.length,
      unlockedEntities: entities.length,
      lockedEntitiesCount: Math.max(0, data.entities.length - entities.length),
      totalRelations: data.relations.length,
      unlockedRelations: relations.length,
      totalEvents: data.events.length,
      plantedEvents: events.length,
      resolvedEvents: events.filter((e) => e.resolved).length,
      dynamic: Boolean(data.dynamic),
      hasKnowledge: Boolean(data.exists),
    },
  };
}

// 未来实体黑名单：firstAppearSeq > cursorSeq 的实体 name 与 aliases（仅内部使用，绝不返回前端）
const { isPronoun } = require("./builder-graph");

function collectBlacklist(bookId, cursorSeq, raw) {
  const data = raw || store.readKnowledgeRaw(bookId);
  const cursor = Math.max(0, Math.floor(Number(cursorSeq) || 0));
  const built = require('./builder').snapshot(bookId,cursor);
  const terms = (built?.futureNames||[]).map(term=>({term,entityName:term,firstAppearSeq:cursor+1}));
  const seen = new Set();
  if (built || data.hasEntitiesFile === false || (!data.exists && !data.entities.length)) {
    const view = getBookView(bookId);
    if (!view) return [];
    for (const [name, firstAppearSeq] of futureNames(view)) {
      if (firstAppearSeq > cursor) terms.push({ term: name, entityId: "person_" + name, entityName: name, firstAppearSeq });
    }
    return terms;
  }
  for (const e of data.entities) {
    if (!e || typeof e !== "object") continue;
    if (!Number.isFinite(Number(e.firstAppearSeq)) || Number(e.firstAppearSeq) <= cursor) continue;
    const candidates = [e.name, ...(Array.isArray(e.aliases) ? e.aliases : [])];
    for (const c of candidates) {
      const term = String(c || "").trim();
      if (!term || isPronoun(term) || seen.has(term)) continue;
      seen.add(term);
      terms.push({ term, entityId: e.id, entityName: e.name, firstAppearSeq: Number(e.firstAppearSeq) });
    }
  }
  return terms;
}

// 在文本中做字符串匹配，返回命中的黑名单词条（按长度倒序去重）
function matchBlacklist(text, blacklist) {
  const s = String(text || "");
  if (!s) return [];
  const hits = [];
  const seen = new Set();
  const sorted = blacklist.slice().sort((a, b) => b.term.length - a.term.length);
  for (const item of sorted) {
    if (!item.term || isPronoun(item.term)) continue;
    if (s.includes(item.term) && !seen.has(item.term)) {
      seen.add(item.term);
      hits.push(item);
    }
  }
  return hits;
}

module.exports = { extractDynamicKnowledge, clampCursor, resolveCursor, filterKnowledge, collectBlacklist, matchBlacklist };
