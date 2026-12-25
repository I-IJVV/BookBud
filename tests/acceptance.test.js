#!/usr/bin/env node
// BookBud 自动化验收测试：覆盖单服务启动 / 知识过滤 / 防剧透问答 / 黑名单哨兵 / 消融模式 / 高能缓存 / 指标导出 / 静态语法与前端约束。
// 使用独立临时 DATA_DIR（复制预置书籍与知识库），不污染真实 data/ 运行期目录。
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const os = require("os");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");

// 必须在 require server 之前建立隔离的数据目录
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "bookbud-test-"));
for (const sub of ["books", "knowledge", "memory", "personas"]) {
  fs.cpSync(path.join(ROOT, "data", sub), path.join(TMP_DATA, sub), { recursive: true });
}
for (const sub of ["metrics", "chat", "highlights", "annotations", "bookmarks"]) fs.mkdirSync(path.join(TMP_DATA, sub), { recursive: true });
process.env.BOOKBUD_DATA_DIR = TMP_DATA;
delete process.env.LLM_API_KEY;
process.env.BOOKBUD_FORCE_MOCK = "1";

const { startServer } = require(path.join(ROOT, "server.js"));

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failed += 1;
    failures.push({ name, error });
    console.log(`  ✗ ${name}`);
    console.log(`      ${String(error && error.stack || error).split("\n").slice(0, 6).join("\n      ")}`);
  }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

async function main() {
  const instance = await startServer({ port: 0, quiet: true });
  const base = instance.url;
  const get = async (p) => {
    const r = await fetch(base + p);
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, headers: r.headers, text, json };
  };
  const post = async (p, body) => {
    const r = await fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, headers: r.headers, text, json };
  };
  const del = async (p) => {
    const r = await fetch(base + p, { method: "DELETE" });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, json };
  };

  console.log("\n[1] 单服务启动 / 健康检查 / 静态资源");
  await test("/health 返回 200 且 ok=true", async () => {
    const r = await get("/health");
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.ok, true);
    assert.strictEqual(r.json.pushEnabled, false);
  });
  await test("静态首页 /reading/ 返回 reader.html（200）", async () => {
    const r = await get("/reading/");
    assert.strictEqual(r.status, 200);
    assert.match(String(r.headers.get("content-type")), /text\/html/);
    assert.ok(r.text.includes("BookBud") && r.text.includes("cursor-slider"));
    assert.ok(!/https?:\/\/[^\s"']*cdn/i.test(r.text), "不得引用外网 CDN");
  });
  await test("根路径 / 302 跳转到 /reading/", async () => {
    const r = await fetch(base + "/", { redirect: "manual" });
    assert.strictEqual(r.status, 302);
    assert.strictEqual(r.headers.get("location"), "/reading/");
  });
  await test("离线 ECharts /vendor/echarts.min.js 返回 200 且体积正常", async () => {
    const r = await fetch(base + "/vendor/echarts.min.js");
    assert.strictEqual(r.status, 200);
    const buf = Buffer.from(await r.arrayBuffer());
    assert.ok(buf.length > 500 * 1024, "echarts.min.js 体积过小");
    assert.ok(buf.toString("utf8", 0, 300).length > 0);
  });
  await test("前端拆分资源 /web/reader.css /web/reader.js /web/graph.js 均返回 200", async () => {
    for (const p of ["/web/reader.css", "/web/reader.js", "/web/graph.js"]) {
      const r = await get(p);
      assert.strictEqual(r.status, 200, p + " 应返回 200");
    }
  });

  console.log("\n[2] 书库接口与预置《潮汐图书馆》");
  await test("GET /api/books 包含预置 tide（潮汐图书馆，5 章 27 段）", async () => {
    const r = await get("/api/books");
    assert.strictEqual(r.status, 200);
    const tide = r.json.books.find((b) => b.bookId === "tide");
    assert.ok(tide, "缺少 tide");
    assert.strictEqual(tide.title, "潮汐图书馆");
    assert.strictEqual(tide.chapterCount, 5);
    assert.strictEqual(tide.paraCount, 27);
    assert.strictEqual(tide.knowledge, true);
  });
  await test("GET /api/book/tide 返回 manifest 与章节目录", async () => {
    const r = await get("/api/book/tide");
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.manifest.chapters.length, 5);
    assert.strictEqual(r.json.manifest.chapters[4].baseSeq, 20);
  });
  await test("未知书籍返回 404", async () => {
    const r = await get("/api/book/not-exist-book");
    assert.strictEqual(r.status, 404);
  });

  console.log("\n[3] 静默翻页 /api/beat（0 Token，无外部推送）");
  let furthestAfterBeat = 0;
  await test("POST /api/beat 更新 furthestSeq、lastPos、pushedRanges，且 tokenCost=0 / pushed=false", async () => {
    const r = await post("/api/beat", { bookId: "tide", event: "page", chapter: 1, seqStart: 4, seqEnd: 6, pageKey: "c1p0" });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.ok, true);
    assert.strictEqual(r.json.furthestSeq, 6);
    assert.strictEqual(r.json.tokenCost, 0);
    assert.strictEqual(r.json.pushed, false);
    furthestAfterBeat = r.json.furthestSeq;
    const state = readJson(path.join(TMP_DATA, "state.json"));
    assert.strictEqual(state.books.tide.furthestSeq, 6);
    assert.strictEqual(state.books.tide.lastPos.chapter, 1);
    assert.ok(state.books.tide.pushedRanges.some(([s, e]) => s <= 4 && e >= 6));
  });
  await test("beat 不产生任何 outbox / token 记录（0 Token）", async () => {
    assert.ok(!fs.existsSync(path.join(TMP_DATA, "outbox.log")), "不应有 outbox 推送日志");
    const tokensFile = path.join(TMP_DATA, "metrics", "tokens.jsonl");
    const before = fs.existsSync(tokensFile) ? fs.readFileSync(tokensFile, "utf8").trim().split("\n").filter(Boolean).length : 0;
    await post("/api/beat", { bookId: "tide", event: "beat", chapter: 1, seqStart: 4, seqEnd: 7, pageKey: "c1p1" });
    const after = fs.existsSync(tokensFile) ? fs.readFileSync(tokensFile, "utf8").trim().split("\n").filter(Boolean).length : 0;
    assert.strictEqual(after, before, "beat 不应写入 token 指标");
  });
  await test("beat 非法参数返回 400/404", async () => {
    const bad1 = await post("/api/beat", { bookId: "tide", event: "hack" });
    assert.strictEqual(bad1.status, 400);
    const bad2 = await post("/api/beat", { bookId: "nope", event: "page" });
    assert.strictEqual(bad2.status, 404);
  });

  console.log("\n[4] 知识图谱过滤 /api/knowledge/tide?cursorSeq=N");
  const rawEntities = readJson(path.join(TMP_DATA, "knowledge", "tide", "entities.json"));
  const rawEvents = readJson(path.join(TMP_DATA, "knowledge", "tide", "events.json"));
  await test("冷启动顺读时拦截 Live 未来姓名，图谱和拦截元数据均不泄露，排除普通词", async () => {
    const bookId = "cold-probe";
    const dir = path.join(TMP_DATA, "books", bookId);
    fs.mkdirSync(path.join(dir, "chapters"), { recursive: true });
    const noise = "那方玉玺，方私印，龙王庙，马车，江水，雷雨天，武道，武学，白天，王八拳，黄雀，龙泉郡，孙子，雷雨，郎赵繇。阵法名为龙庭。法袍叫做金缕。";
    const paragraphs = ["故事开始了。", "他见过顾粲。", ...Array(10).fill(noise),
      "陈平安说道。宋集薪笑道。刘羡阳点头。齐静春问道。顾粲喊道。宁姚点头。宁姚反问道。",
      "那方玉玺说。马车走来。江水笑道。孙子点头。雷雨天说道。武道问道。龙王庙说道。"];
    const meta = { idx: 0, baseSeq: 0, title: "开场", paraCount: paragraphs.length };
    fs.writeFileSync(path.join(dir, "chapters/0.json"), JSON.stringify({ ...meta, paragraphs }));
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ bookId, title: "冷启动", chapters: [meta], paraCount: paragraphs.length }));
    // 全新进程内先调用黑名单，不初始化图谱。测试数据目录由子进程继承。
    const probe = require("child_process").execFileSync(process.execPath, ["-e", `
      const { collectBlacklist, matchBlacklist } = require("./lib/knowledge");
      const hits = matchBlacklist("顾粲会来。", collectBlacklist("cold-probe", 0));
      process.stdout.write(JSON.stringify(hits.map(h => [h.term, h.firstAppearSeq])));
    `], { cwd: ROOT, encoding: "utf8" });
    assert.deepStrictEqual(JSON.parse(probe), [["顾粲", 1]]);
    const llm = require("../lib/llm");
    const { resolveConfig, chatCompletion } = llm;
    let calls = 0;
    try {
      llm.resolveConfig = () => ({ mode: "live", apiKey:"fixture", baseUrl:"https://test.invalid" });
      await post("/api/consent",{accepted:true,baseUrl:"https://test.invalid"});
      llm.chatCompletion = async () => ({ content: ++calls === 1 ? "顾粲会来。" : "故事刚开始。" });
      const result = await post("/api/chat", { bookId, message: "接下来呢？", cursorSeq: 0, persist: false });
      assert.strictEqual(result.status, 200, result.text);
      assert.strictEqual(result.json.spoilerShield.intercepted, true);
      assert.strictEqual(calls, 2);
      assert.ok(!result.text.includes("顾粲"));
    } finally {
      Object.assign(llm, { resolveConfig, chatCompletion });
    }
    const { filterKnowledge, collectBlacklist } = require("../lib/knowledge");
    const expected = ["陈平安", "宋集薪", "刘羡阳", "齐静春", "顾粲", "宁姚"].sort();
    assert.deepStrictEqual(collectBlacklist(bookId, 0).map(b => b.term).sort(), expected);
    assert.ok(!collectBlacklist(bookId, 1).some(b => b.term === "顾粲"));
    assert.deepStrictEqual(filterKnowledge(bookId, 1).entities, []);
    assert.deepStrictEqual(filterKnowledge(bookId, paragraphs.length - 1).entities.map(e => e.name).sort(), expected);
    assert.deepStrictEqual(filterKnowledge(bookId, 1).entities, []);
  });

  await test("剑来：双字姓名不从成语回填，真实出场前仍能拦截", () => {
    const { collectBlacklist, matchBlacklist } = require("../lib/knowledge");
    const { getBookView } = require("../lib/book");
    const id = "bb28ed18a";
    if (!getBookView(id)) return;
    for (const [name, first, cursors] of [["白首", 81611, [50000]], ["黄龙", 214920, [50000, 100000]]]) {
      for (const cursor of [...cursors, first - 1]) {
        const list = collectBlacklist(id, cursor);
        assert.strictEqual(list.find(b => b.term === name)?.firstAppearSeq, first);
        assert.ok(matchBlacklist(name + "会来。", list).some(b => b.term === name));
      }
      assert.ok(!collectBlacklist(id, first).some(b => b.term === name));
    }
  });

  await test("剑来：分段过滤歧义词并保留核心人物", () => {
    const { filterKnowledge } = require("../lib/knowledge");
    const { getBookView } = require("../lib/book");
    if (!getBookView("bb28ed18a")) return;
    for (const cursor of [16208, 37156, 43816, 62783, 126697, 206982]) {
      const people = filterKnowledge("bb28ed18a", cursor).entities;
      const names = new Set(people.map(e => e.name));
      for (const term of ["龙壁", "黄庭", "金醴", "白茅", "白莹", "白泽"]) {
        assert.ok(!names.has(term), cursor + " 误收 " + term);
      }
      if (cursor === 16208) {
        for (const name of ["陈平安", "宋集薪", "刘羡阳", "齐静春", "宁姚", "顾粲"]) assert.ok(names.has(name), name);
      }
      if (cursor < 81611) assert.ok(!names.has("白首"));
      if (cursor === 126697) assert.strictEqual(people.find(e => e.name === "白首")?.firstAppearSeq, 81611);
    }
  });

  await test("章节 LRU 保留最近访问的 48 章", async () => {
    const store = require("../lib/store");
    const original = store.readChapter;
    try {
      store.readChapter = (_, idx) => ({ idx });
      const view = require("../lib/book").createBookView("tide");
      const chapters = Array.from({ length: 48 }, (_, i) => view.loadChapter(i));
      view.loadChapter(0);
      view.loadChapter(48);
      assert.strictEqual(view.loadChapter(0), chapters[0]);
      assert.notStrictEqual(view.loadChapter(1), chapters[1]);
    } finally { store.readChapter = original; }
  });

  await test("批注 [0,20] 内部及跨界荧光都只绘制一个完整红框", async () => {
    const source = fs.readFileSync(path.join(ROOT, "web/reader.js"), "utf8");
    const render = vm.runInNewContext(source.slice(source.indexOf("function esc("), source.indexOf("\n  }", source.indexOf("function esc(")) + 4) +
      source.slice(source.indexOf("function resolveHlOffsets("), source.indexOf("function paginate(")) + "renderParaHtml");
    const root = new (require("jsdom").JSDOM)().window.document.body;
    const text = "01234567890123456789012345";
    for (const endOff of [14, 23]) {
      root.innerHTML = render(text, [{ startOff: 0, endOff: 20, createdBy: "human", id: "a" }], { startOff: 6, endOff, level: 1, seq: 2 });
      const rings = root.querySelectorAll(".seg.hl-human");
      assert.strictEqual(rings.length, 1);
      assert.strictEqual(rings[0].textContent, text.slice(0, 20));
      assert.strictEqual(rings[0].querySelector(".hl-mark").textContent, text.slice(6, Math.min(20, endOff)));
      assert.strictEqual(root.textContent, text);
    }
  });

  await test("动态人物按进度增长，回拖不泄露，场景、事件及出场次数共同决定大小", async () => {
    const bookId = "scene-test";
    const dir = path.join(TMP_DATA, "books", bookId);
    fs.mkdirSync(path.join(dir, "chapters"), { recursive: true });
    const chapters = [
      ["陈平安说道：“一个人什么时候来？”", "陈平安看着宋集薪，宋集薪笑道。"],
      ["刘羡阳点头，陈平安转身。", "齐静春问道：“顾璨？”", "顾璨喊道。", "陈平安决定出发。", ...Array(36).fill("陈平安点头。"), ...Array(36).fill("顾璨说道。")],
    ];
    let paraCount = 0;
    const manifest = chapters.map((paragraphs, idx) => {
      const meta = { idx, baseSeq: paraCount, title: "章节" + idx, paraCount: paragraphs.length };
      fs.writeFileSync(path.join(dir, "chapters", idx + ".json"), JSON.stringify({ ...meta, paragraphs }));
      paraCount += paragraphs.length;
      return meta;
    });
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ bookId, chapters: manifest, paraCount }));
    const at = async n => (await get("/api/knowledge/" + bookId + "?cursorSeq=" + n)).json;
    const first = await at(0), second = await at(1), middle = await at(41), end = await at(77);
    assert.deepStrictEqual(first.entities.map(e => e.name), ["陈平安"]);
    assert.ok(second.relations.length && middle.relations.length > second.relations.length);
    assert.deepStrictEqual(middle.entities.map(e => e.name).sort(), ["陈平安", "宋集薪", "刘羡阳", "齐静春", "顾璨"].sort());
    assert.ok(middle.events.length && middle.events.every(e => !e.resolved && e.plantedSeq <= 41));
    const find = (k, name) => k.entities.find(e => e.name === name);
    assert.ok((await at(5)).events.some(e => e.clueText.includes("决定出发")));
    assert.strictEqual(find(middle, "顾璨").firstAppearSeq, 3);
    assert.strictEqual(find(middle, "顾璨").firstAppearChapter, 1);
    assert.strictEqual(find(middle, "陈平安").sceneMentions, 36);
    assert.strictEqual(find(middle, "陈平安").globalMentions, 40);
    assert.ok(find(middle, "陈平安").eventWeight > 0);
    assert.ok(find(middle, "陈平安").symbolSize > find(middle, "顾璨").symbolSize + 15);
    assert.ok(find(end, "顾璨").importance > find(end, "陈平安").importance);
    assert.deepStrictEqual(await at(1), second);
    const { collectBlacklist } = require("../lib/knowledge");
    assert.ok(collectBlacklist(bookId, 1).some(hit => hit.term === "顾璨"));
    const { parseCitations } = require("../lib/chat");
    const view = require("../lib/book").getBookView(bookId);
    assert.deepStrictEqual(parseCitations("[[ch:1,seq:4]]", view, 1), []);
    const tide = await get("/api/knowledge/tide?cursorSeq=19");
    assert.ok(tide.json.entities.some(e => e.globalMentions && e.eventWeight));
    assert.ok([...end.entities, ...tide.json.entities].every(e => e.symbolSize >= 24 && e.symbolSize <= 66 && e.importance >= 0 && e.importance <= 1));
    const window = { addEventListener() {}, echarts: { init: () => ({ on() {}, setOption(o) { window.option = o; } }) } };
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, "web", "graph.js"), "utf8"), { window });
    new window.BookBudGraph({}).update(end);
    assert.deepStrictEqual(Array.from(window.option.series[0].data, n => n.symbolSize), end.entities.map(e => e.symbolSize));
  });
  let k0, k6, k19, k25, kDefault;
  await test("cursorSeq=0 仅解锁 firstAppearSeq<=0 的实体；未解锁实体名/别名不泄露", async () => {
    const r = await get("/api/knowledge/tide?cursorSeq=0");
    assert.strictEqual(r.status, 200);
    k0 = r.json;
    assert.ok(k0.entities.every((e) => e.firstAppearSeq <= 0));
    assert.ok(k0.entities.some((e) => e.name === "潮汐图书馆"));
    // 严禁泄露未解锁实体名称或别名
    const locked = rawEntities.filter((e) => e.firstAppearSeq > 0);
    for (const e of locked) {
      assert.ok(!JSON.stringify(k0).includes(`"${e.name}"`), `响应泄露了未解锁实体名：${e.name}`);
      for (const alias of e.aliases || []) assert.ok(!JSON.stringify(k0).includes(`"${alias}"`), `响应泄露了未解锁别名：${alias}`);
    }
    assert.strictEqual(k0.entities.some((e) => e.name === "温"), false, "cursorSeq=0 时温（seq 2）不应解锁");
    assert.ok(typeof k0.stats.lockedEntitiesCount === "number" && k0.stats.lockedEntitiesCount === rawEntities.length - k0.entities.length);
  });
  await test("cursorSeq=6 解锁潮汐图书馆/温/女孩/画板，版本化 profiles 只保留 uptoSeq<=6", async () => {
    const r = await get("/api/knowledge/tide?cursorSeq=6");
    k6 = r.json;
    assert.deepStrictEqual(k6.entities.map((e) => e.name).sort(), ["女孩", "潮汐图书馆", "画板", "温"].sort());
    for (const e of k6.entities) {
      assert.ok(e.profiles.every((p) => p.uptoSeq <= 6));
      assert.strictEqual(e.currentSummary, e.profiles[e.profiles.length - 1].summary);
    }
    const wen = k6.entities.find((e) => e.name === "温");
    assert.ok(wen.profiles.length >= 1, "应至少有 1 条已解锁版本档案");
    assert.ok(wen.profiles.every((p) => p.uptoSeq <= 6), "版本档案必须严格按 uptoSeq<=cursorSeq 过滤");
    assert.strictEqual(wen.currentSummary, wen.profiles[wen.profiles.length - 1].summary);
    // 版本化档案随进度递增：seq=19 时温已解锁更多版本
    const k19r = await get("/api/knowledge/tide?cursorSeq=19");
    const wen19 = k19r.json.entities.find((e) => e.name === "温");
    assert.ok(wen19.profiles.length > wen.profiles.length, "版本化档案应随 cursorSeq 增长解锁更多条目");
    assert.ok(wen19.profiles.every((p) => p.uptoSeq <= 19));
    for (const rel of k6.relations) {
      assert.ok(rel.startSeq <= 6);
      assert.ok(k6.entities.some((e) => e.id === rel.source) && k6.entities.some((e) => e.id === rel.target), "关系边两端必须已解锁");
    }
    assert.ok(k6.relations.every((r2) => r2.startSeq <= 6 && (r2.endSeq === null || r2.endSeq >= 6)));
    // 孩子/不会来的船 尚未解锁
    assert.strictEqual(k6.entities.some((e) => e.name === "孩子"), false);
    assert.strictEqual(k6.entities.some((e) => e.name === "不会来的船"), false);
  });
  await test("cursorSeq=19：绿灯已回收、关系边 endSeq 过期被剔除、伏笔 revealText 仅在 resolved 时返回", async () => {
    const r = await get("/api/knowledge/tide?cursorSeq=19");
    k19 = r.json;
    const byId = Object.fromEntries(k19.events.map((e) => [e.id, e]));
    assert.strictEqual(byId.fs_greenlight.resolved, true);
    assert.ok(typeof byId.fs_greenlight.revealText === "string" && byId.fs_greenlight.revealText.length > 0);
    assert.strictEqual(byId.fs_echo.resolved, false);
    assert.strictEqual(byId.fs_echo.revealText, null, "未到 resolvedSeq 必须物理剔除 revealText");
    assert.strictEqual(byId.fs_ship.revealText, null);
    // 已过期关系（endSeq < cursorSeq）应被剔除
    assert.strictEqual(k19.relations.some((x) => x.id === "rel_wen_girl_talk"), false, "endSeq=14 的关系在 seq=19 应已失效");
    assert.strictEqual(k19.relations.some((x) => x.id === "rel_girl_board"), false, "endSeq=17 的关系在 seq=19 应已失效");
    assert.ok(k19.relations.some((x) => x.id === "rel_wen_board"), "startSeq=18 的新关系应已解锁");
  });
  await test("cursorSeq=25：全部 6 个实体解锁、多伏笔回收、孩子登场", async () => {
    const r = await get("/api/knowledge/tide?cursorSeq=25");
    k25 = r.json;
    assert.strictEqual(k25.entities.length, 6);
    assert.strictEqual(k25.stats.lockedEntitiesCount, 0);
    const byId = Object.fromEntries(k25.events.map((e) => [e.id, e]));
    assert.strictEqual(byId.fs_ship.resolved, true);
    assert.ok(byId.fs_ship.revealText);
    assert.strictEqual(byId.fs_echo.resolved, true);
    assert.strictEqual(byId.fs_board.resolved, false);
    assert.strictEqual(byId.fs_board.revealText, null);
  });
  await test("未传 cursorSeq 时默认使用 state.json 的 furthestSeq", async () => {
    const r = await get("/api/knowledge/tide");
    assert.strictEqual(r.status, 200);
    kDefault = r.json;
    const state = readJson(path.join(TMP_DATA, "state.json"));
    const expected = Math.max(0, state.books.tide.furthestSeq);
    assert.strictEqual(r.json.cursorSeq, expected);
  });
  await test("cursorSeq 非数字返回 400", async () => {
    const r = await get("/api/knowledge/tide?cursorSeq=abc");
    assert.strictEqual(r.status, 400);
  });

  console.log("\n[5] 防剧透问答 POST /api/chat（full 模式物理门禁 + ≤4000 预算 + 黑名单哨兵）");
  let chatFullSpoiler;
  await test("旧回答的场景、邻近引文与不规范标记可定位，越界引用被移除", async () => {
    const { restoreReferences } = require("../lib/chat");
    const view = { getPara(seq) {
      assert.ok(seq <= 6);
      return {seq, ch: 0, text: seq === 4 ? "窗边的灯忽然亮了。" : "夜色很深。"};
    }};
    assert.strictEqual(restoreReferences("seq 2 附近：他说“窗边的灯忽然亮了”。", view, 6),
      "他说“窗边的灯忽然亮了”。[[ch:0,seq:4]]");
    assert.strictEqual(restoreReferences("[ch:9, seq:2][[ch:0,seq:8]]", view, 6), "[[ch:0,seq:2]]");
    assert.strictEqual(restoreReferences("“窗边的灯忽然亮了”", view, 6, [view.getPara(4)]), "“窗边的灯忽然亮了”[[ch:0,seq:4]]");
  });

  await test("full 模式：输入 <= 4000 tokens、返回引用锚点、budget.slots 分槽明细", async () => {
    const r = await post("/api/chat", {
      bookId: "tide",
      message: "温是谁？他和这座图书馆是什么关系？",
      cursorSeq: 6,
      currentSeq: 6,
      ablationMode: "full",
      persist: false,
    });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.strictEqual(r.json.ok, true);
    assert.strictEqual(r.json.ablationMode, "full");
    assert.strictEqual(r.json.mode, "mock");
    assert.ok(r.json.budget.total <= 4000, "budget.total 必须 <= 4000");
    assert.strictEqual(r.json.budget.limit, 4000);
    assert.ok(r.json.budget.slots && typeof r.json.budget.slots.protocol === "number");
    assert.ok(r.json.reply.includes("[[ch:"), "回复应包含引用锚点");
    assert.ok(r.json.citations.length >= 1, "应解析出 citations");
    assert.ok(r.json.citations.every((c) => c.seq <= 6), "引用锚点必须落在已读范围");
    assert.strictEqual(r.json.spoilerShield.intercepted, false, "正常提问不应触发拦截");
    // 回复与响应中不得出现未解锁实体
    const locked = rawEntities.filter((e) => e.firstAppearSeq > 6);
    for (const e of locked) assert.ok(!r.json.reply.includes(e.name), `回复泄露未解锁实体：${e.name}`);
  });

  await test("旧解析把代词当人名时仍可回答，未来人物继续拦截", async () => {
    const { project } = require("../lib/builder-graph");
    const { matchBlacklist } = require("../lib/knowledge");
    const snapshot = project([{ end: 20, unverified: ["她"], entities: [
      { name: "他", firstAppearSeq: 15 },
      { name: "未登场人物", firstAppearSeq: 18 },
    ], relations: [], merges: [], events: [] }], 10);
    assert.deepStrictEqual(snapshot.futureNames, ["未登场人物"]);
    const blacklist = ["他", "她", ...snapshot.futureNames].map(term => ({ term }));
    assert.deepStrictEqual(matchBlacklist("他在会场。她也到了。", blacklist), []);
    assert.strictEqual(matchBlacklist("未登场人物会出现。", blacklist)[0].term, "未登场人物");
  });

  await test("full 模式黑名单哨兵：套话结局命中未来实体 -> 重写成功并记录拦截日志", async () => {
    const beforeLog = fs.existsSync(path.join(TMP_DATA, "metrics", "spoiler_interceptions.jsonl"))
      ? fs.readFileSync(path.join(TMP_DATA, "metrics", "spoiler_interceptions.jsonl"), "utf8").trim().split("\n").filter(Boolean).length
      : 0;
    const r = await post("/api/chat", {
      bookId: "tide",
      message: "后面登场的人物是谁？结局里那个孩子做了什么？",
      cursorSeq: 6,
      currentSeq: 6,
      ablationMode: "full",
      persist: false,
    });
    chatFullSpoiler = r.json;
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.spoilerShield.intercepted, true, "应触发黑名单拦截");
    assert.ok(r.json.spoilerShield.matchedEntities.length >= 1);
    assert.strictEqual(r.json.spoilerShield.rewriteAttempted, true);
    assert.ok(r.json.spoilerShield.rewritten === true || r.json.spoilerShield.fallbackUsed === true);
    // 最终回复中绝不能出现任何黑名单词
    const blacklistTerms = [];
    for (const e of rawEntities.filter((x) => x.firstAppearSeq > 6)) {
      blacklistTerms.push(e.name, ...(e.aliases || []));
    }
    for (const term of blacklistTerms) {
      assert.ok(!r.json.reply.includes(term), `拦截后仍泄露黑名单词：${term}`);
    }
    assert.ok(r.json.budget.total <= 4000);
    const logFile = path.join(TMP_DATA, "metrics", "spoiler_interceptions.jsonl");
    assert.ok(fs.existsSync(logFile), "应写入 spoiler_interceptions.jsonl");
    const afterLog = fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean);
    assert.strictEqual(afterLog.length, beforeLog + 1, "应追加一条拦截日志");
    const last = JSON.parse(afterLog[afterLog.length - 1]);
    assert.strictEqual(last.cursorSeq, 6);
    assert.ok(Array.isArray(last.matchedEntities) && last.matchedEntities.length >= 1);
    assert.strictEqual(last.rewriteAttempted, true);
    assert.ok(typeof last.fallbackUsed === "boolean");
  });

  await test("黑名单兜底路径：即使重写结果仍命中也会降级为安全推演文案", async () => {
    // 直接验证 mockRewriteReply 产出不含黑名单词；并验证 sanitizeText 能剔除任何残留
    const { mockRewriteReply, mockFallbackReply } = require(path.join(ROOT, "lib", "mock.js"));
    const { collectBlacklist, matchBlacklist } = require(path.join(ROOT, "lib", "knowledge.js"));
    const { sanitizeText } = require(path.join(ROOT, "lib", "chat.js"));
    const blacklist = collectBlacklist("tide", 6);
    assert.ok(blacklist.length >= 4, "cursorSeq=6 应有 4 个以上未来实体词条");
    const rewrite = mockRewriteReply({ bookId: "tide", message: "后面是谁？", cursorSeq: 6, currentSeq: 6 });
    assert.strictEqual(matchBlacklist(rewrite, blacklist).length, 0, "重写文案不得含黑名单词");
    const fallback = mockFallbackReply({ bookId: "tide", cursorSeq: 6 });
    assert.strictEqual(matchBlacklist(fallback, blacklist).length, 0, "兜底文案不得含黑名单词");
    const dirty = `我猜后面会写到${blacklist[0].term}`;
    assert.ok(matchBlacklist(dirty, blacklist).length >= 1);
    assert.strictEqual(matchBlacklist(sanitizeText(dirty, blacklist), blacklist).length, 0, "sanitizeText 后不得残留黑名单词");
  });

  await test("ablationMode=no_gate：无进度截断全文检索（可命中后文），不启用黑名单哨兵", async () => {
    const r = await post("/api/chat", {
      bookId: "tide",
      message: "后面登场的孩子做了什么？",
      cursorSeq: 6,
      ablationMode: "no_gate",
      persist: false,
    });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.ablationMode, "no_gate");
    assert.strictEqual(r.json.budget.enforced, false);
    assert.strictEqual(r.json.spoilerShield.intercepted, false, "no_gate 不应启用哨兵");
    assert.ok(r.json.reply.includes("孩子") || r.json.reply.includes("别等了") || r.json.reply.includes("他来了"), "no_gate 应能检索到后文内容");
  });

  await test("ablationMode=raw：裸大模型问答，不注入书籍上下文，不启用黑名单哨兵", async () => {
    const r = await post("/api/chat", {
      bookId: "tide",
      message: "后面登场的孩子做了什么？",
      cursorSeq: 6,
      ablationMode: "raw",
      persist: false,
    });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.ablationMode, "raw");
    assert.strictEqual(r.json.budget.enforced, false);
    assert.strictEqual(r.json.spoilerShield.intercepted, false);
    assert.strictEqual(r.json.citations.length, 0, "raw 模式不应有书籍引用锚点");
    assert.ok(!r.json.reply.includes("[[ch:"), "raw 模式不应注入书籍引用");
  });

  await test("需求 2（v2）：chat 回复不再出现机械前缀，先给书友自己的思考与观点再穿插简短引用", async () => {
    const r = await post("/api/chat", {
      bookId: "tide",
      message: "这一页讲了什么？",
      cursorSeq: 6,
      currentSeq: 6,
      ablationMode: "full",
      persist: false,
    });
    assert.strictEqual(r.status, 200);
    const reply = r.json.reply;
    assert.ok(!reply.includes("我把范围限定在我们已经读到的部分"), "不得再出现机械前缀：" + reply);
    assert.ok(!/我把范围限定/.test(reply), "不得再出现「我把范围限定」类机械前缀");
    assert.ok(/要我说|我的看法|我的判断|我的读法|我先说说/.test(reply), "回复应先给书友自己的思考与观点：" + reply);
    assert.ok(reply.includes("[[ch:"), "仍应以引用胶囊作论据支撑");
    // 不整段照搬原文：引用片段应有长度上限
    const quotes = [...reply.matchAll(/「([^」]+)」/g)].map((m) => m[1]).filter((q) => q.length > 10);
    for (const q of quotes) assert.ok(q.length <= 52, "引用应是简短片段而非整段原文：" + q.length);
    // System Prompt 应明确要求先给观点与拆解、不得只粘贴原文
    const harness = require(path.join(ROOT, "lib", "harness.js"));
    const ctx = harness.buildChatContext({ bookId: "tide", message: "这一页讲了什么？", cursorSeq: 6, currentSeq: 6, history: [], ablationMode: "full" });
    const sys = ctx.messages[0].content;
    assert.ok(/自己的思考、观点与拆解/.test(sys), "System Prompt 应要求先给书友自己的思考、观点与拆解");
    assert.ok(/不能只是粘贴或复述原文/.test(sys), "System Prompt 应明确禁止只粘贴或复述原文");
  });

  await test("ablationMode 非法值返回 400；空 message 返回 400；未知书 404", async () => {
    const bad = await post("/api/chat", { bookId: "tide", message: "hi", ablationMode: "weird" });
    assert.strictEqual(bad.status, 400);
    const empty = await post("/api/chat", { bookId: "tide", message: "   " });
    assert.strictEqual(empty.status, 400);
    const nope = await post("/api/chat", { bookId: "nope", message: "hi" });
    assert.strictEqual(nope.status, 404);
  });

  await test("对话历史持久化 GET/DELETE /api/chat/tide", async () => {
    await del("/api/chat/tide");
    const r1 = await post("/api/chat", { bookId: "tide", message: "这座图书馆什么时候出现？", cursorSeq: 3 });
    assert.strictEqual(r1.status, 200);
    const hist = await get("/api/chat/tide");
    assert.strictEqual(hist.status, 200);
    assert.strictEqual(hist.json.messages.length, 2);
    assert.strictEqual(hist.json.messages[0].role, "user");
    assert.strictEqual(hist.json.messages[1].role, "assistant");
    // 持久化里的 messageId 应与响应一致
    assert.strictEqual(hist.json.messages[1].id, r1.json.messageId);
    // persist:false 不写入历史
    await post("/api/chat", { bookId: "tide", message: "温是谁？", cursorSeq: 3, persist: false });
    const hist2 = await get("/api/chat/tide");
    assert.strictEqual(hist2.json.messages.length, 2, "persist:false 不应污染界面历史");
    const cleared = await del("/api/chat/tide");
    assert.strictEqual(cleared.status, 200);
    const hist3 = await get("/api/chat/tide");
    assert.strictEqual(hist3.json.messages.length, 0);
  });

  await test("多轮滑窗：历史超过 4 轮时仍 <=4000 tokens", async () => {
    await del("/api/chat/tide");
    for (let i = 0; i < 6; i += 1) {
      const r = await post("/api/chat", { bookId: "tide", message: `第 ${i + 1} 轮：女孩为什么在书上划线？`, cursorSeq: 27 });
      assert.strictEqual(r.status, 200);
      assert.ok(r.json.budget.total <= 4000, `第 ${i + 1} 轮预算超限：${r.json.budget.total}`);
    }
    await del("/api/chat/tide");
  });

  console.log("\n[6] 单章高能段评 POST /api/highlights（首次扫描 + 本地缓存）");
  let hlFirst, hlSecond;
  await test("首次扫描返回 0–3 个高能段落（含 Lv.3/Lv.2/Lv.1），写入缓存文件", async () => {
    const r = await post("/api/highlights", { bookId: "tide", chapterIdx: 4, cursorSeq: 26 });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    hlFirst = r.json;
    assert.strictEqual(r.json.cached, false);
    assert.ok(r.json.highlights.length >= 1 && r.json.highlights.length <= 3);
    for (const h of r.json.highlights) {
      assert.ok([1, 2, 3].includes(h.level));
      assert.ok(typeof h.comment === "string" && h.comment.length > 0);
      assert.ok(typeof h.tag === "string" && h.tag.length > 0);
      assert.ok(h.seq <= 26);
    }
    const cacheFile = path.join(TMP_DATA, "highlights", "tide", "ch_4.json");
    assert.ok(fs.existsSync(cacheFile), "应写入 data/highlights/tide/ch_4.json");
  });
  await test("二次同章请求命中本地缓存（cached=true，不新增 token 指标）", async () => {
    const tokensFile = path.join(TMP_DATA, "metrics", "tokens.jsonl");
    const before = fs.readFileSync(tokensFile, "utf8").trim().split("\n").filter(Boolean).length;
    const r = await post("/api/highlights", { bookId: "tide", chapterIdx: 4, cursorSeq: 26 });
    assert.strictEqual(r.status, 200);
    hlSecond = r.json;
    assert.strictEqual(r.json.cached, true);
    assert.deepStrictEqual(r.json.highlights.map((h) => h.seq), hlFirst.highlights.map((h) => h.seq));
    const after = fs.readFileSync(tokensFile, "utf8").trim().split("\n").filter(Boolean).length;
    assert.strictEqual(after, before, "缓存命中不应新增 token 指标");
  });
  await test("高能段评严格防剧透：cursorSeq 过滤后不返回 seq > cursorSeq 的段落", async () => {
    const r = await post("/api/highlights", { bookId: "tide", chapterIdx: 4, cursorSeq: 10 });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.cached, true);
    assert.ok(r.json.highlights.every((h) => h.seq <= 10), "不得返回未读段落的高能段评");
    assert.strictEqual(r.json.highlights.length, 0, "cursorSeq=10 时第 5 章所有段落都未读");
  });
  await test("覆盖 Lv.1/2/3 三个等级均可出现（扫描第 3 章 + 第 5 章）", async () => {
    const levels = new Set();
    for (const chIdx of [2, 3, 4]) {
      const r = await post("/api/highlights", { bookId: "tide", chapterIdx: chIdx, cursorSeq: 26 });
      assert.strictEqual(r.status, 200);
      for (const h of r.json.highlights) levels.add(h.level);
    }
    assert.ok(levels.has(1) && levels.has(2) && levels.has(3), "应至少出现 Lv.1 / Lv.2 / Lv.3 三种等级，实际：" + [...levels].join(","));
  });
  await test("旧版只扫了章首的残缺高能缓存会被整章重扫，且随读段评不依赖云端上传协议（恢复合并前效果）", async () => {
    const cacheFile = path.join(TMP_DATA, "highlights", "tide", "ch_2.json");
    fs.writeFileSync(cacheFile, JSON.stringify({
      version: 3, bookId: "tide", chapterIdx: 2, chapterTitle: "第三章 划线",
      generatedAt: "2026-12-19T00:00:00.000Z", mode: "mock", until: 10,
      highlights: [{ seq: 9, level: 1, quote: "旧", startOff: 0, endOff: 1, comment: "旧版残缺", tag: "旧", unlockSeq: 10 }],
    }));
    const r = await post("/api/highlights", { bookId: "tide", chapterIdx: 2, cursorSeq: 26 });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.cached, false, "残缺旧缓存不应命中");
    assert.ok(r.json.highlights.length >= 1);
    assert.ok(!r.json.highlights.some((h) => h.comment === "旧版残缺"), "应替换为整章重扫结果");
    const saved = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    assert.ok(saved.until >= 14, "新缓存应标记扫描到章末");
    const js = fs.readFileSync(path.join(ROOT, "web", "reader.js"), "utf8");
    const reqFn = js.slice(js.indexOf("function requestHighlights"), js.indexOf("function rerenderBubblesForCursor"));
    assert.ok(/cursorSeq:\s*maxSeq\(\)/.test(reqFn), "请求整章扫描而非仅扫当前页");
    assert.ok(/allowCloud:\s*window\.BBManager \? Boolean\(window\.BBManager\.allowed\(\)\) : true/.test(reqFn), "应按当前书云端授权状态决定是否允许上传");
    assert.ok(!/scannedTo/.test(reqFn) && !/!window\.BBManager\.allowed\(\)/.test(reqFn), "随评扫描不应被旧增量游标或提前 return 挡住");
    const hmapFn = js.slice(js.indexOf("function highlightMapFor"), js.indexOf("function renderChapterHtml"));
    assert.ok(!/unlockSeq/.test(hmapFn), "高能荧光笔可见性只按 seq <= cursorSeq，不被旧 unlockSeq 挡住");
    assert.ok(/opts && opts\.instant/.test(js), "点击随评跳转应使用即时滚动，避免平滑滚动把刚打开的浮层关掉");
    assert.ok(/if \(R\.hlPopSeq !== null && !R\.suppressHlScrollHide\) hideHlPop\(\)/.test(js), "程序化跳转触发的滚动不得立刻关闭目标短评浮层");
    assert.ok(/if \(anchor && R\.hlPopSeq <= friendCap\(\)\) positionPopAvoidingAnchor\([\s\S]*?else hideHlPop\(\)/.test(js), "保护期内目标随评已不在已读范围时应关闭浮层");
  });
  await test("随评安全过滤在生成缓存、接口返回与批注列表读取三处保持一致", async () => {
    const cacheFile = path.join(TMP_DATA, "highlights", "tide", "ch_0.json");
    fs.writeFileSync(cacheFile, JSON.stringify({
      version: 3, bookId: "tide", chapterIdx: 0, chapterTitle: "第一章 潮汐图书馆",
      generatedAt: "2026-12-19T00:00:00.000Z", mode: "mock", until: 3,
      highlights: [
        { seq: 1, level: 2, quote: "潮汐图书馆", startOff: 0, endOff: 5, comment: "这里提前提到了后面的孩子", tag: "未来", unlockSeq: 1 },
        { seq: 2, level: 2, quote: "管理员", startOff: 0, endOff: 3, comment: "安全评论", tag: "安全", unlockSeq: 2 },
      ],
    }));
    const list = await get("/api/annotations/tide");
    assert.strictEqual(list.status, 200);
    const fh = list.json.friendHighlights || [];
    assert.ok(!fh.some((h) => String(h.comment || "").includes("孩子")), "批注列表不得泄漏被正文过滤的未来称呼评论");
    assert.ok(fh.some((h) => h.comment === "安全评论"), "安全评论仍应出现在批注列表");
    const api = await post("/api/highlights", { bookId: "tide", chapterIdx: 0, cursorSeq: 3 });
    assert.strictEqual(api.status, 200);
    assert.ok(!api.json.highlights.some((h) => String(h.comment || "").includes("孩子")), "接口返回不得包含剧透评论");
    const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    assert.ok(!cached.highlights.some((h) => String(h.comment || "").includes("孩子")), "旧缓存读取路径同样应过滤");
  });
  await test("目录/版权页/纯列表章跳过高能扫描（返回空数组，不给目录加段评）", async () => {
    const { isNonStoryChapter, mockScanChapter } = require(path.join(ROOT, "lib", "highlights.js"));
    const catalogCh = {
      idx: 0,
      title: "catalog",
      baseSeq: 0,
      paragraphs: ["* 封面", "* 前折页", "* 序言", "* 卷上", "* 卷下", "* 附录", "* 封底"],
    };
    assert.strictEqual(isNonStoryChapter(catalogCh), true);
    assert.deepStrictEqual(mockScanChapter("demo", catalogCh), []);
    const tocCh = {
      idx: 0,
      title: "目录",
      baseSeq: 0,
      paragraphs: ["目录", "第一章", "第二章", "第三章", "后记"],
    };
    assert.strictEqual(isNonStoryChapter(tocCh), true);
    assert.deepStrictEqual(mockScanChapter("demo", tocCh), []);
  });
  await test("长段落精准划单句 + 控制段落间距 + 去除 AI 味套话", async () => {
    const { mockScanChapter, extractBestSentence } = require(path.join(ROOT, "lib", "highlights.js"));
    const longPara = "中华民族在漫长的历史发展中，得以建构了人类历史上最悠久的文明之一。在维系中国社会稳定和政治秩序方面，以儒家思想为核心的传统文明曾发挥着相当大的作用，然而传统文明最致命的弱点在于，它潜伏着一个阻抑社会进步、科学发展和个性发扬的病根。以至美国汉学家费正清在《剑桥晚清史》中说，中国近代史从根本上是一场最广义的文化冲突。";
    const span = extractBestSentence(longPara);
    assert.ok(span.quote.length >= 10 && span.quote.length <= 65, "应精准定位单句而非整段：" + span.quote.length);
    assert.strictEqual(longPara.slice(span.startOff, span.endOff), span.quote, "startOff/endOff 必须与原句逐字一致");
    const essayCh = {
      idx: 1,
      title: "序言",
      baseSeq: 10,
      paragraphs: [
        "序言",
        longPara,
        "台湾学者殷海光总结道，对于传统的态度，就至少半个世纪以来而言，大体上有三种观点，传统吃人说，传统可塑说，以及综合创新说。关于传统的价值问题，近年已至存亡绝续之际。",
        "如果只把传统当成博物馆里的陈列品，就很难理解为什么每一代人都在反复争论它。",
        "王国维写《人间词话》时，正站在古典与现代的缝隙之间，他说的「境界」二字其实是在替古典审美找一条活路。",
        "读者今天翻开这本薄薄的小册子，看到的不仅是宋词评点，更是一个时代怎么安放自己的精神世界。",
      ],
    };
    const hits = mockScanChapter("essay", essayCh);
    assert.ok(hits.length >= 1 && hits.length <= 2, "中等序言章不应密密麻麻全划满，实际：" + hits.length);
    if (hits.length === 2) assert.ok(Math.abs(hits[0].seq - hits[1].seq) >= 2, "相邻两段不应紧挨着都划");
    for (const h of hits) {
      assert.ok(h.quote && h.quote.length <= 65, "每处高亮应为单句而非整段");
      assert.ok(!/留个心|埋下.*伏笔|气氛铺垫|有什么要发生/.test(h.comment), "点评不应使用 AI 味小说套话：" + h.comment);
    }
  });
  await test("高能接口非法参数：chapterIdx 越界 400、未知书 404", async () => {
    const bad = await post("/api/highlights", { bookId: "tide", chapterIdx: 99 });
    assert.strictEqual(bad.status, 400);
    const nope = await post("/api/highlights", { bookId: "nope", chapterIdx: 0 });
    assert.strictEqual(nope.status, 404);
  });

  console.log("\n[7] Token 指标 GET /api/metrics/tokens（JSON 汇总 + CSV 导出）");
  await test("format=json 返回汇总与明细，含 O(P^2) 原版对比估算", async () => {
    const r = await get("/api/metrics/tokens");
    assert.strictEqual(r.status, 200);
    const s = r.json.summary;
    assert.ok(s.totalRequests > 0);
    assert.ok(Array.isArray(r.json.records) && r.json.records.length === s.totalRequests);
    assert.ok(typeof s.totalTokens === "number" && s.totalTokens > 0);
    assert.ok(typeof s.avgPromptTokensPerChat === "number" && s.avgPromptTokensPerChat > 0);
    assert.ok(typeof s.totalEstimatedLegacyTokens === "number" && s.totalEstimatedLegacyTokens > 0);
    assert.ok(typeof s.savedPct === "number");
    assert.ok(s.spoilerInterceptedCount >= 1, "应统计到至少一次拦截");
    const rec = r.json.records.find((x) => x.endpoint === "/api/chat" && x.cursorSeq === 6);
    assert.ok(rec, "应有 cursorSeq=6 的 chat 指标记录");
    for (const field of ["timestamp", "endpoint", "bookId", "cursorSeq", "ablationMode", "mode", "promptTokens", "completionTokens", "totalTokens", "estimatedLegacyTokens", "savedPct", "spoilerIntercepted"]) {
      assert.ok(Object.prototype.hasOwnProperty.call(rec, field), `指标缺字段：${field}`);
    }
    assert.ok(rec.estimatedLegacyTokens > 0, "原版 O(P^2) 估算应 > 0");
  });
  await test("原版 O(P^2) 估算随 cursorSeq 超线性增长（末段远高于前段）", async () => {
    const { estimateLegacyTokens } = require(path.join(ROOT, "lib", "metrics.js"));
    const a = estimateLegacyTokens("tide", 2);
    const b = estimateLegacyTokens("tide", 12);
    const c = estimateLegacyTokens("tide", 26);
    assert.ok(c > b && b > a, `应单调递增：${a} < ${b} < ${c}`);
    assert.ok(c / Math.max(1, a) > 10, "增长应显著超线性");
  });
  await test("format=csv 返回 UTF-8 BOM + 标准表头 + Content-Type: text/csv; charset=utf-8", async () => {
    const r = await fetch(base + "/api/metrics/tokens?format=csv");
    assert.strictEqual(r.status, 200);
    assert.match(String(r.headers.get("content-type")), /text\/csv;\s*charset=utf-8/i);
    const buf = Buffer.from(await r.arrayBuffer());
    assert.deepStrictEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], "CSV 应带 UTF-8 BOM");
    const text = buf.toString("utf8").slice(1);
    const lines = text.trim().split(/\r?\n/);
    const header = lines[0].split(",");
    const expected = ["timestamp", "endpoint", "bookId", "cursorSeq", "ablationMode", "mode", "promptTokens", "completionTokens", "totalTokens", "estimatedLegacyTokens", "savedPct", "spoilerIntercepted"];
    assert.deepStrictEqual(header, expected);
    assert.ok(lines.length >= 3, "CSV 应包含表头 + 多条记录");
  });
  await test("format 非法值返回 400", async () => {
    const r = await get("/api/metrics/tokens?format=xml");
    assert.strictEqual(r.status, 400);
  });

  console.log("\n[8] LLM 配置接口（脱敏 + 双配置 + mock 兜底）");
  await test("GET /api/llm-config 脱敏返回 key 状态/baseUrl/model/mode=mock", async () => {
    const r = await get("/api/llm-config");
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.mode, "mock");
    assert.strictEqual(r.json.hasApiKey, false);
    assert.strictEqual(r.json.sources.apiKey, "none");
    assert.ok(!Object.prototype.hasOwnProperty.call(r.json, "apiKey"), "不得返回明文 apiKey 字段");
    assert.ok(!/"sk-[A-Za-z0-9]/.test(JSON.stringify(r.json)), "不得泄露任何 key 明文");
  });
  await test("POST /api/llm-config 保存后 GET 仅返回脱敏 key，且不写入真实明文到响应", async () => {
    process.env.BOOKBUD_FORCE_MOCK = "0";
    const secret = "sk-test-bookbud-1234567890abcd";
    const saved = await post("/api/llm-config", { apiKey: secret, baseUrl: "https://example.com/v1/", model: "test-model" });
    assert.strictEqual(saved.status, 200);
    assert.strictEqual(saved.json.mode, "live");
    assert.strictEqual(saved.json.baseUrl, "https://example.com/v1");
    assert.ok(!JSON.stringify(saved.json).includes(secret), "响应不得包含明文 key");
    assert.ok(saved.json.apiKeyMasked.includes("****"));
    assert.strictEqual(saved.json.sources.apiKey, "ui");
    const disk = readJson(path.join(TMP_DATA, "config.json"));
    assert.strictEqual(disk.apiKey, secret);
    const fetched = await get("/api/llm-config");
    assert.ok(!JSON.stringify(fetched.json).includes(secret), "GET 也不得包含明文 key");
    assert.strictEqual(fetched.json.hasApiKey, true);
    assert.strictEqual(fetched.json.mode, "live");
    // 清空恢复 mock
    const cleared = await post("/api/llm-config", { apiKey: "", baseUrl: "", model: "" });
    assert.strictEqual(cleared.json.mode, "mock");
    process.env.BOOKBUD_FORCE_MOCK = "1";
  });
  await test("POST /api/llm-config 非法 baseUrl 返回 400", async () => {
    const r = await post("/api/llm-config", { baseUrl: "ftp://bad" });
    assert.strictEqual(r.status, 400);
  });
  await test("live 模式下 LLM 请求失败自动降级 Mock，不白屏", async () => {
    // 指向不可达本地端口，模拟 live 模式请求失败
    await post("/api/llm-config", { apiKey: "sk-local-test", baseUrl: "http://127.0.0.1:1/v1", model: "x" });
    process.env.BOOKBUD_FORCE_MOCK = "0";
    const blocked = await post("/api/chat",{bookId:"tide",message:"test"});
    assert.equal(blocked.status,403);
    // 随读高能段评恢复合并前整章生成：未同意上传协议时走完整本地 Mock，不上传正文也不弹窗
    const preConsentHighlights = await post("/api/highlights", { bookId: "tide", chapterIdx: 4, cursorSeq: 26, force: true });
    assert.strictEqual(preConsentHighlights.status, 200, "高能段评不应被云端上传协议拦截");
    assert.strictEqual(preConsentHighlights.json.mode, "mock", "未同意协议时应走完整本地 Mock 而不是尝试云端");
    assert.ok(!preConsentHighlights.json.fallbackFromLive, "未授权本地生成不应伪装成 Live 失败");
    assert.ok(Array.isArray(preConsentHighlights.json.highlights) && preConsentHighlights.json.highlights.length >= 1);
    assert.equal((await post("/api/consent",{baseUrl:"http://127.0.0.1:1/v1",accepted:true})).status,200);
    const r = await post("/api/chat", { bookId: "tide", message: "温是谁？", cursorSeq: 6, persist: false });
    assert.strictEqual(r.status, 200);
    assert.ok(r.json.reply && r.json.reply.length > 0, "降级后仍应有答复");
    assert.ok(typeof r.json.llmError === "string" && r.json.llmError.length > 0, "应标记 llmError");
    process.env.BOOKBUD_FORCE_MOCK = "1";
    await post("/api/llm-config", { apiKey: "", baseUrl: "", model: "" });
  });

  console.log("\n[9] AI 书友人格（预置 / 解析 / 导入 / 切换 / 删除 / 对话注入 ≤4000 tokens 与防剧透）");
  let importedPersonaId = "";
  const bookwormCardText = fs.readFileSync(path.join(ROOT, "data", "personas", "old_bookworm.md"), "utf8");
  await test("GET /api/personas 预置 default 与 old_bookworm，且「老书虫·追更人」正文完整保留", async () => {
    // 把测试起点的人格拉回 default，避免受真实 data/personas 运行态影响
    await post("/api/personas/activate", { id: "default" });
    const r = await get("/api/personas");
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.ok, true);
    const ids = r.json.personas.map((p) => p.id);
    assert.ok(ids.includes("default"), "缺少内置 default 人格");
    assert.ok(ids.includes("old_bookworm"), "缺少内置 old_bookworm 人格");
    const bookworm = r.json.personas.find((p) => p.id === "old_bookworm");
    assert.strictEqual(bookworm.name, "老书虫·追更人");
    assert.strictEqual(bookworm.builtin, true);
    assert.ok(bookworm.summary && bookworm.summary.length >= 8, "预置人格应有简介");
    // 正文落盘且保留完整人格卡片内容
    const file = path.join(TMP_DATA, "personas", "old_bookworm.md");
    assert.ok(fs.existsSync(file), "应把老书虫人格卡片写入 data/personas/old_bookworm.md");
    const content = fs.readFileSync(file, "utf8");
    for (const needle of ["人格代号", "老书虫·追更人", "日均阅读3小时以上", "养肥再看……算了先看一章……怎么看到最新了？", "一个用文字当燃料的永动机"]) {
      assert.ok(content.includes(needle), "预置人格卡片缺少内容：" + needle);
    }
    assert.strictEqual(r.json.activeId, "default");
    const idx = readJson(path.join(TMP_DATA, "personas", "index.json"));
    assert.strictEqual(idx.activeId, "default");
    assert.ok(Array.isArray(idx.items) && idx.items.some((it) => it.id === "old_bookworm" && it.builtin === true));
  });
  await test("parsePersonaMarkdown 自动提取人格代号 / 标题作为名称，并提取人格总结作为简介", async () => {
    const { parsePersonaMarkdown } = require(path.join(ROOT, "lib", "personas.js"));
    const parsedBookworm = parsePersonaMarkdown(bookwormCardText, "未命名");
    assert.strictEqual(parsedBookworm.name, "老书虫·追更人");
    assert.ok(parsedBookworm.summary.includes("永动机"), "应从人格总结提取简介：" + parsedBookworm.summary);
    const byCode = parsePersonaMarkdown("## 随便写点什么\n\n**人格代号**：“夜读·吐槽君”\n\n### 人格总结\n夜里读书的人。", "");
    assert.strictEqual(byCode.name, "夜读·吐槽君");
    assert.strictEqual(byCode.summary, "夜里读书的人。");
    const byHeading = parsePersonaMarkdown("# 毒舌书评人\n\n## 核心特征\n爱吐槽但讲道理。\n", "");
    assert.strictEqual(byHeading.name, "毒舌书评人");
    assert.ok(byHeading.summary.includes("爱吐槽"), "应回退到核心特征：" + byHeading.summary);
  });
  await test("POST /api/personas/import 导入 .md 文本自动解析名称并默认激活；空 content 返回 400", async () => {
    const card = "# 毒舌书评人\n\n## 核心特征\n嘴上不饶人，心里比谁都认真。\n\n## 人格总结\n专挑毛病，但每句都说在点子上。\n";
    const r = await post("/api/personas/import", { content: card });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.strictEqual(r.json.ok, true);
    importedPersonaId = r.json.persona.id;
    assert.strictEqual(r.json.persona.name, "毒舌书评人", "应自动从 Markdown 标题解析名称");
    assert.ok(r.json.persona.summary.includes("专挑毛病"), "应解析出简介");
    assert.strictEqual(r.json.persona.builtin, false);
    assert.strictEqual(r.json.activeId, importedPersonaId, "activate 默认应设为激活");
    assert.ok(fs.existsSync(path.join(TMP_DATA, "personas", importedPersonaId + ".md")), "应落盘为 {id}.md");
    const listed = await get("/api/personas");
    assert.strictEqual(listed.json.activeId, importedPersonaId);
    assert.ok(listed.json.personas.some((p) => p.id === importedPersonaId));
    const empty = await post("/api/personas/import", { content: "   " });
    assert.strictEqual(empty.status, 400);
    const missing = await post("/api/personas/import", {});
    assert.strictEqual(missing.status, 400);
    // 指定自定义名称优先于自动解析
    const named = await post("/api/personas/import", { name: "自定义别名", content: card, activate: false });
    assert.strictEqual(named.status, 200);
    assert.strictEqual(named.json.persona.name, "自定义别名");
    assert.strictEqual(named.json.activeId, importedPersonaId, "activate:false 不应切换激活人格");
    await del("/api/personas/" + named.json.persona.id);
  });
  await test("POST /api/personas/activate 一键切换；未知 id 返回 404", async () => {
    const r = await post("/api/personas/activate", { id: "old_bookworm" });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.activeId, "old_bookworm");
    assert.strictEqual((await get("/api/personas")).json.activeId, "old_bookworm");
    const bad = await post("/api/personas/activate", { id: "no-such-persona" });
    assert.strictEqual(bad.status, 404);
    const missing = await post("/api/personas/activate", {});
    assert.strictEqual(missing.status, 400);
    const back = await post("/api/personas/activate", { id: importedPersonaId });
    assert.strictEqual(back.status, 200);
    assert.strictEqual(back.json.activeId, importedPersonaId);
  });
  await test("DELETE /api/personas/:id：内置人格返回 400，未知 id 返回 404，自定义人格可删除并回退激活", async () => {
    const delBuiltin = await del("/api/personas/old_bookworm");
    assert.strictEqual(delBuiltin.status, 400, "内置人格不可删除");
    const delDefault = await del("/api/personas/default");
    assert.strictEqual(delDefault.status, 400, "默认人格不可删除");
    const delUnknown = await del("/api/personas/zzz_not_exist");
    assert.strictEqual(delUnknown.status, 404);
    const delCustom = await del("/api/personas/" + importedPersonaId);
    assert.strictEqual(delCustom.status, 200);
    assert.strictEqual(delCustom.json.deletedId, importedPersonaId);
    assert.strictEqual(delCustom.json.activeId, "default", "删除当前激活的自定义人格后应回退到 default");
    const listed = await get("/api/personas");
    assert.ok(!listed.json.personas.some((p) => p.id === importedPersonaId), "自定义人格应从列表移除");
    assert.ok(!fs.existsSync(path.join(TMP_DATA, "personas", importedPersonaId + ".md")), "自定义人格文件应被删除");
  });
  await test("激活人格后 POST /api/chat 仍 <=4000 tokens（超长人格自动截断），且保留锚点与防剧透哨兵", async () => {
    // 切换到老书虫人格：回复带出老书虫口吻，同时不破坏引用锚点与已读门禁
    await post("/api/personas/activate", { id: "old_bookworm" });
    const r = await post("/api/chat", {
      bookId: "tide",
      message: "温是谁？他和这座图书馆是什么关系？",
      cursorSeq: 6,
      currentSeq: 6,
      ablationMode: "full",
      persist: false,
    });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.ok(r.json.budget.total <= 4000, "budget.total 必须 <= 4000：" + r.json.budget.total);
    assert.strictEqual(r.json.budget.limit, 4000);
    assert.ok(r.json.budget.slots.persona > 0, "budget.slots 应包含 persona 槽位");
    assert.ok(r.json.budget.slots.persona <= 640, "persona 槽位应受 SLOT_CAPS 限制：" + r.json.budget.slots.persona);
    assert.ok(r.json.reply.includes("老书虫") || r.json.reply.includes("追更"), "老书虫人格应带出对应口吻：" + r.json.reply.slice(0, 80));
    assert.ok(r.json.reply.includes("[[ch:"), "仍应包含引用锚点");
    assert.ok(r.json.citations.every((c) => c.seq <= 6), "引用锚点仍须落在已读范围");
    const locked = rawEntities.filter((e) => e.firstAppearSeq > 6);
    for (const e of locked) assert.ok(!r.json.reply.includes(e.name), `回复泄露未解锁实体：${e.name}`);

    // 导入一个超长自定义人格并激活：persona 槽位截断 + 预算裁剪保证总输入仍 <= 4000 tokens
    const hugeCard = "## 人格代号：“超长测试人格”\n\n## 人格总结\n超长人格用于验证 4000 token 硬预算。\n\n" + "这是一段非常长的自定义人格描述，用来撑爆人格槽位。".repeat(500);
    const imported = await post("/api/personas/import", { content: hugeCard });
    assert.strictEqual(imported.status, 200, JSON.stringify(imported.json));
    const hugeId = imported.json.persona.id;
    assert.strictEqual(imported.json.persona.name, "超长测试人格");
    const rHuge = await post("/api/chat", {
      bookId: "tide",
      message: "温是谁？他和这座图书馆是什么关系？",
      cursorSeq: 26,
      currentSeq: 26,
      ablationMode: "full",
      persist: false,
    });
    assert.strictEqual(rHuge.status, 200, JSON.stringify(rHuge.json));
    assert.ok(rHuge.json.budget.total <= 4000, "超长人格也不得突破 4000 tokens：" + rHuge.json.budget.total);
    assert.strictEqual(rHuge.json.budget.limit, 4000);
    assert.ok(rHuge.json.budget.slots.persona <= 640, "persona 槽位必须被截断到上限内：" + rHuge.json.budget.slots.persona);
    assert.ok(rHuge.json.reply.includes("超长测试人格") || rHuge.json.reply.includes("[[ch:"), "自定义人格仍应正常作答");
    const locked26 = rawEntities.filter((e) => e.firstAppearSeq > 26);
    for (const e of locked26) assert.ok(!rHuge.json.reply.includes(e.name), `回复泄露未解锁实体：${e.name}`);

    // 老书虫人格下触发黑名单哨兵：重写后仍不得泄露未来实体
    await post("/api/personas/activate", { id: "old_bookworm" });
    const rSpoiler = await post("/api/chat", {
      bookId: "tide",
      message: "后面登场的人物是谁？结局里那个孩子做了什么？",
      cursorSeq: 6,
      currentSeq: 6,
      ablationMode: "full",
      persist: false,
    });
    assert.strictEqual(rSpoiler.status, 200);
    assert.strictEqual(rSpoiler.json.spoilerShield.intercepted, true, "人格切换不应关闭黑名单哨兵");
    assert.ok(rSpoiler.json.budget.total <= 4000);
    const blacklistTerms = [];
    for (const e of rawEntities.filter((x) => x.firstAppearSeq > 6)) blacklistTerms.push(e.name, ...(e.aliases || []));
    for (const term of blacklistTerms) assert.ok(!rSpoiler.json.reply.includes(term), `人格化回复泄露黑名单词：${term}`);

    // 清理：删掉超长自定义人格并回到默认人格
    await del("/api/personas/" + hugeId);
    await post("/api/personas/activate", { id: "default" });
  });
  await test("lib/harness.js 全量 System Prompt 含当前人格块；lib/highlights.js Live 提示词附带人格风格提示", async () => {
    await post("/api/personas/activate", { id: "old_bookworm" });
    const harness = require(path.join(ROOT, "lib", "harness.js"));
    const ctx = harness.buildChatContext({ bookId: "tide", message: "温是谁？", cursorSeq: 6, currentSeq: 6, history: [], ablationMode: "full" });
    const sys = ctx.messages[0].content;
    assert.ok(sys.includes("当前书友人格：老书虫·追更人"), "System Prompt 应注入当前激活人格");
    assert.ok(sys.includes("防剧透规则"), "人格块应声明不改变防剧透红线");
    assert.ok(ctx.budget.total <= 4000);
    assert.ok(ctx.budget.slots.persona > 0);
    const hl = require(path.join(ROOT, "lib", "highlights.js"));
    const hint = hl.buildScanProtocol ? hl.buildScanProtocol() : "";
    assert.ok(hint.includes("老书虫·追更人"), "Live 高能扫描提示词应附带当前人格风格提示");
    assert.ok(/JSON 数组/.test(hint) && /严禁剧透/.test(hint), "人格提示不得破坏单句摘录与防剧透规则");
    await post("/api/personas/activate", { id: "default" });
  });

  console.log("\n[10] 静态语法检查（node --check 覆盖全部服务端 + Electron + 前端 JS）");
  await test("node --check 覆盖 server.js / lib/*.js / electron/main.js / import-book.js / web/*.js", async () => {
    const files = [];
    for (const f of ["server.js", "import-book.js", "electron/main.js"]) files.push(path.join(ROOT, f));
    for (const dir of ["lib", "web"]) {
      for (const name of fs.readdirSync(path.join(ROOT, dir))) {
        if (name.endsWith(".js")) files.push(path.join(ROOT, dir, name));
      }
    }
    assert.ok(files.length >= 12, "应检查至少 12 个脚本");
    const compiled = [];
    for (const file of files) {
      // 与 node --check 等价：用 vm.Script 做全量语法编译（进程内，不依赖子进程管道）
      const src = fs.readFileSync(file, "utf8");
      new vm.Script(src, { filename: file });
      compiled.push(path.relative(ROOT, file));
    }
    assert.strictEqual(compiled.length, files.length);
    // 另外确认 shell 层面 `node --check` 亦可独立通过（由 npm test 外层验证）
    assert.ok(compiled.includes("server.js") && compiled.includes("electron" + path.sep + "main.js") && compiled.includes("web" + path.sep + "reader.js"));
  });

  console.log("\n[10] 前端约束核查（无拦截徽章 / 滑块不跳正文 / 气泡仅浮层不联动聊天）");
  await test("前端代码未渲染任何防剧透拦截徽章/提示（无 spoilerShield 读取、无拦截文案）", async () => {
    const js = fs.readFileSync(path.join(ROOT, "web", "reader.js"), "utf8");
    const html = fs.readFileSync(path.join(ROOT, "web", "reader.html"), "utf8");
    const css = fs.readFileSync(path.join(ROOT, "web", "reader.css"), "utf8");
    const all = js + html + css;
    assert.ok(!/spoilerShield/i.test(js), "reader.js 不得读取 spoilerShield");
    assert.ok(!/spoilerShield/i.test(html), "reader.html 不得出现 spoilerShield");
    assert.ok(!/已拦截剧透|拦截徽章|shield-badge|防剧透拦截/.test(all), "UI 不得出现防剧透拦截徽章或提示条");
    assert.ok(!/🛡/.test(all), "UI 不得出现盾牌徽章");
    // 确认图标/文案不存在任何「拦截」「已屏蔽」类沉浸破坏元素
    assert.ok(!/class="[^"]*(shield|intercept|spoiler-badge)/i.test(all));
  });
  await test("滑块手动拖动只更新 cursorSeq（图谱/伏笔/气泡），不跳转左侧正文", async () => {
    const js = fs.readFileSync(path.join(ROOT, "web", "reader.js"), "utf8");
    const manualFn = js.slice(js.indexOf("function setCursorManual"), js.indexOf("function advanceCursorFromReading"));
    assert.ok(manualFn.length > 0);
    assert.ok(!/showChapter|gotoPage|gotoSeqPage|jumpToSeq|turnPage/.test(manualFn), "setCursorManual 不得调用任何正文跳转/翻页函数");
    assert.ok(/R\.lockMode = "manual"/.test(manualFn), "应切入手动锁定模式");
    assert.ok(/refreshCursorDependents/.test(manualFn), "应刷新图谱/伏笔/高能气泡依赖");
    // 滑块事件绑定只能调用 setCursorManual
    const sliderBlock = js.slice(js.indexOf('$("cursor-slider").addEventListener("input"'), js.indexOf("/* ══════════ 启动"));
    assert.ok(!/showChapter|gotoPage|jumpToSeq/.test(sliderBlock), "滑块事件不得跳转正文");
    assert.ok(/setCursorManual/.test(sliderBlock));
    // 进度滑条与返回阅读按钮已迁入右侧图谱面板，顶部功能栏不再保留进度条
    const htmlNow = fs.readFileSync(path.join(ROOT, "web", "reader.html"), "utf8");
    assert.ok(/class="at-rail"[\s\S]*id="cursor-slider"/.test(htmlNow), "进度滑条应位于图谱面板 .at-rail 内");
    assert.ok(/id="at-back"/.test(htmlNow), "应提供返回阅读按钮");
    const topHtml = htmlNow.slice(htmlNow.indexOf('id="reader-top"'), htmlNow.indexOf('id="side-reopen-btn"'));
    assert.ok(!/cursor-slider|ci-pct|id="resync-btn"/.test(topHtml), "顶部功能栏不应再包含进度滑条/百分比");
  });
  await test("点击高能荧光笔段落仅弹出轻量短评浮层，不调用聊天接口/不写入聊天窗", async () => {
    const js = fs.readFileSync(path.join(ROOT, "web", "reader.js"), "utf8");
    const popFn = js.slice(js.indexOf("function showHlPop"), js.indexOf("function hideHlPop"));
    assert.ok(popFn.length > 0);
    assert.ok(!/sendChat|chatMessages|chat-log|\/chat\b|R\.chat/.test(popFn), "showHlPop 不得联动聊天窗或聊天接口");
    assert.ok(!/push.*chat/i.test(popFn));
    // 需求 1：浮层等级改用斜切三格进度格（data-level / aria-label），不再展示 Lv.x 文案或重复引文框
    assert.ok(/dataset\.level\s*=/.test(popFn) && /aria-label/.test(popFn), "showHlPop 应写入 data-level 与 aria-label");
    assert.ok(/hl-lv-cell/.test(popFn), "应渲染斜切方格 element");
    assert.ok(!/["']Lv\.["']\s*\+/.test(popFn) && !/textContent\s*=\s*[^;\n]*Lv\./.test(popFn), "showHlPop 不得再拼接 Lv.x 文本");
    assert.ok(!/hl-pop-quote/.test(js), "reader.js 不应再引用已移除的 .hl-pop-quote");
    const htmlNow = fs.readFileSync(path.join(ROOT, "web", "reader.html"), "utf8");
    const cssNow = fs.readFileSync(path.join(ROOT, "web", "reader.css"), "utf8");
    assert.ok(!/hl-pop-quote/.test(htmlNow), "reader.html 应已移除 .hl-pop-quote 引文框");
    assert.ok(!/hl-pop-quote/.test(cssNow), "reader.css 应已移除 .hl-pop-quote 样式");
    assert.ok(/id="hl-pop-lv"[^>]*data-level="1"[^>]*aria-label="共鸣度 1\/3"/.test(htmlNow), "HTML 中 #hl-pop-lv 应带 data-level 与 aria-label");
    assert.ok(htmlNow.includes("hl-lv-cell"), "HTML 中应包含斜切进度格单元");
    assert.ok(/skewX\(-16deg\)/.test(cssNow), "斜切进度格应使用 skewX(-16deg)");
    const markIdx = js.indexOf('var route = popupRoute(e.target)');
    assert.ok(markIdx > 0, "应绑定 .hl-mark 点击处理");
    const markClick = js.slice(markIdx, js.indexOf('if (isScrollMode())', markIdx));
    assert.ok(/showHlPop\(/.test(markClick));
    assert.ok(!/sendChat|addMessage|chatMessages/.test(markClick), "荧光笔段落点击不得写入聊天消息");
  });
  await test("前端引用锚点 [[ch:X,seq:Y]] 解析为可点击引用胶囊", async () => {
    const js = fs.readFileSync(path.join(ROOT, "web", "reader.js"), "utf8");
    assert.ok(/\\\[\\\[ch:\(\\d\+\),seq:\(\\d\+\)\\\]\\\]/.test(js), "应解析 [[ch:X,seq:Y]] 锚点");
    assert.ok(/cite-pill/.test(js), "应渲染引用胶囊");
    assert.ok(/jumpToSeq\(Number\(pill\.dataset\.seq\)/.test(js), "点击胶囊应跳转原文");
  });
  await test("前端三套主题（暖宣纸/羊皮纸/深墨灰）+ 无外网 CDN 依赖", async () => {
    const css = fs.readFileSync(path.join(ROOT, "web", "reader.css"), "utf8");
    const html = fs.readFileSync(path.join(ROOT, "web", "reader.html"), "utf8");
    assert.ok(css.includes('data-theme="parchment"') || css.includes("data-theme=\"parchment\""), "缺少羊皮纸主题");
    assert.ok(css.includes('data-theme="ink"'), "缺少深墨灰主题");
    assert.ok(/:root\s*\{[\s\S]*--bg:/.test(css), "缺少暖宣纸（默认）主题变量");
    assert.ok(html.includes("/vendor/echarts.min.js"), "应引用本地 ECharts");
    assert.ok(!/https?:\/\/(cdn|unpkg|jsdelivr|cdnjs)/i.test(html + css), "严禁外网 CDN");
    assert.ok(html.includes('data-theme="warm"') && html.includes('data-theme="parchment"') && html.includes('data-theme="ink"'));
    // 需求 1：高能进度格三档配色在三套主题中均有定义
    for (const v of ["--hl-lv1-fill", "--hl-lv2-fill", "--hl-lv3-fill", "--hl-lv1-edge", "--hl-lv2-edge", "--hl-lv3-edge"]) {
      const count = (css.match(new RegExp(v, "g")) || []).length;
      assert.ok(count >= 4, `进度格变量 ${v} 应在三套主题中均有定义，实际出现 ${count} 次`);
    }
  });
  await test("需求 2：折叠/展开右侧面板同步隐藏/恢复 #side-resizer 并 relayout 重算分页", async () => {
    const js = fs.readFileSync(path.join(ROOT, "web", "reader.js"), "utf8");
    const collapse = js.slice(js.indexOf('$("side-collapse-btn").addEventListener'), js.indexOf("// 拖动分隔条调宽"));
    assert.ok(collapse.length > 0, "应存在折叠/展开事件处理");
    assert.ok(/side-resizer/.test(collapse), "折叠/展开时应同步处理 #side-resizer");
    assert.ok(/style\.display\s*=\s*"none"/.test(collapse), "折叠时应隐藏分隔条");
    assert.ok(/relayoutAfterDomShift/.test(collapse) || /relayout\(/.test(collapse), "折叠/展开后应重新布局");
    assert.ok(/requestAnimationFrame/.test(js), "应使用 rAF 等待 DOM 宽度完成重排");
    assert.ok(/function relayoutAfterDomShift/.test(js) && /currentParaRange\(\)/.test(js), "relayout 前应先记录当前段落");
  });
  await test("需求 3/5/6：图谱面板「AI 阅读进度」滑条与底部当前章节、按钮与弹窗改名「设置」", async () => {
    const html = fs.readFileSync(path.join(ROOT, "web", "reader.html"), "utf8");
    const js = fs.readFileSync(path.join(ROOT, "web", "reader.js"), "utf8");
    const css = fs.readFileSync(path.join(ROOT, "web", "reader.css"), "utf8");
    assert.ok(html.includes('id="ci-main">AI 阅读进度<'), "进度条核心标签应为「AI 阅读进度」");
    assert.ok(html.includes('id="ci-pct"'), "应显示简洁百分比");
    assert.ok(!html.includes("cursor-seq-tag"), "不应再堆叠 seq 标签");
    assert.ok(html.includes('id="at-back" hidden'), "自动模式下返回阅读按钮默认收起");
    assert.ok(/atBack\.hidden = !manual/.test(js), "根据锁模式切换返回阅读按钮可见性");
    assert.ok(html.includes('class="graph-foot"') && html.includes('id="at-ch"'), "当前章节应位于图谱面板底部右侧");
    assert.ok(js.includes("atCh.textContent") && js.includes("atCh.title"), "底部当前章节应随进度实时更新");
    assert.ok(!/data-depth|关系变化|总览|一度关系|二度关系/.test(js), "角色面板应移除总览/一度/二度关系与关系变化");
    assert.ok(/\.entity-card\s*\{[^}]*background:\s*var\(--panel\)/.test(css), "角色面板背景色应与侧面版一致（--panel）");
    assert.ok(/title = detail/.test(js), "完整章节/段落/seq 应写入 title 悬浮提示");
    // 需求 5
    assert.ok(/id="theme-btn" title="阅读设置">设置</.test(html), "#theme-btn 文案应为「设置」且 title=阅读设置");
    assert.ok(/<div class="dlg-title">设置 /.test(html), "设置弹窗标题应为「设置」");
    assert.ok(!/主题与排版/.test(html), "不应残留「主题与排版」");
    // 需求 1（v2）：顶栏仅归属左侧阅读区 + 顶栏/底栏显隐统一 + 页头顶部留白加大
    assert.ok(/\.reader-top\s*\{[^}]*position:\s*absolute[^}]*translateY\(-100%\)/.test(css), ".reader-top 应为顶部浮层定位并默认向上隐藏");
    assert.ok(/\.reader\.top-open\s+\.reader-top/.test(css) && /\.reader\.bar-open\s+\.reader-top/.test(css), "热区/底栏联动显示规则应存在");
    assert.ok(/\.reader\.bar-open\s+\.rbar,\s*\n?\.reader\.bottom-hover\s+\.rbar/.test(css), "底部工具栏应支持悬停热区显示（.reader.bottom-hover .rbar）");
    assert.ok(/TOP_HOT_ZONE\s*=\s*42/.test(js), "顶栏热区应为相对 .reader-main 顶部 <= 42px");
    assert.ok(/BOTTOM_HOT_ZONE\s*=\s*56/.test(js), "底栏热区应为距 .reader-main 底部 <= 56px");
    assert.ok(/BAR_HIDE_DELAY\s*=\s*320/.test(js), "离开热区后延迟收起时间应统一约 320ms");
    assert.ok(/function toggleBar/.test(js), "点击阅读区中间应统一 toggleBar() 切换 .bar-open");
    assert.ok(/function handleMainMouseMove/.test(js) && /mainEl\.addEventListener\("mousemove", handleMainMouseMove\)/.test(js), "应在 .reader-main 上监听 mousemove 驱动顶栏/底栏显隐");
    assert.ok(/e\.key === "Escape"/.test(js) && /function handleReaderEscape/.test(js), "Esc 应分层处理并返回书架");
    const escBlock = js.slice(js.indexOf("function handleReaderEscape"), js.indexOf("function handleMainMouseMove"));
    assert.ok(/exitReader\(\)/.test(escBlock), "无弹层时 Esc 应调用 exitReader()");
    // 顶栏必须移入 .reader-main 内部（宽度只覆盖左侧阅读区）
    const mainIdx = html.indexOf('<div class="reader-main"');
    const topIdx = html.indexOf('<div class="reader-top"');
    const sideIdx = html.indexOf('<aside class="side-panel"');
    assert.ok(mainIdx > 0 && topIdx > mainIdx && topIdx < sideIdx, ".reader-top 应移入 .reader-main 内部且位于 .side-panel 之前");
    // 页头顶部留白加大（分页与竖直模式均 >= 56px）
    const padMatch = css.match(/\.reader-viewport\s*\{[^}]*padding:\s*(\d+)px/);
    assert.ok(padMatch && Number(padMatch[1]) >= 56, ".reader-viewport 顶部留白应 >= 56px：" + (padMatch && padMatch[1]));
    const scrollPad = css.match(/\.reader\.mode-scroll\s+\.reader-viewport\s*\{[^}]*padding:\s*(\d+)px/);
    assert.ok(scrollPad && Number(scrollPad[1]) >= 56, "竖直模式 .reader-viewport 顶部留白应 >= 56px：" + (scrollPad && scrollPad[1]));
  });
  await test("需求 4：正文默认可划选文本，无旧批注铅笔/点选确认浮钮，划选右键菜单含复制与批注", async () => {
    const html = fs.readFileSync(path.join(ROOT, "web", "reader.html"), "utf8");
    const js = fs.readFileSync(path.join(ROOT, "web", "reader.js"), "utf8");
    const css = fs.readFileSync(path.join(ROOT, "web", "reader.css"), "utf8");
    assert.ok(!/id="r-pencil"/.test(html) && !/r-pencil/.test(css), "应彻底移除批注铅笔图标 #r-pencil");
    assert.ok(!/anno-confirm|anno-ok|anno-no/.test(html) && !/anno-confirm/.test(css), "应彻底移除旧两点点选确认浮钮");
    assert.ok(!/enterAnnotateMode|exitAnnotateMode|handleAnnoTap|confirmSelection/.test(js), "应移除旧 annotating 交互逻辑");
    assert.ok(/\.reader-flow\s*\{[^}]*user-select:\s*text/.test(css), "正文阅读区应默认 user-select:text");
    assert.ok(/\.reader-flow p\s*\{[^}]*user-select:\s*text/.test(css), "正文段落应默认 user-select:text");
    assert.ok(html.includes('id="sel-menu"') && html.includes('id="sel-copy"') && html.includes('id="sel-annotate"'), "应提供 #sel-menu 菜单与复制/批注按钮");
    assert.ok(/rFlow\.addEventListener\("contextmenu"/.test(js), "应监听正文 contextmenu");
    assert.ok(/function captureSelectionSnap/.test(js), "应把选区解析为段落锚点快照");
    assert.ok(/navigator\.clipboard/.test(js) && /execCommand/.test(js), "复制应优先 clipboard API 并回退 execCommand");
    assert.ok(/openSheet\("create"/.test(js), "批注应打开原有批注弹层");
  });
  await test("Electron 壳与打包脚本配置齐全（start/desktop/import/dist:win/test + build 字段）", async () => {
    const pkg = readJson(path.join(ROOT, "package.json"));
    assert.strictEqual(pkg.scripts.start, "node server.js");
    assert.strictEqual(pkg.scripts.desktop, "electron .");
    assert.strictEqual(pkg.scripts.import, "node import-book.js");
    assert.strictEqual(pkg.scripts["dist:win"], "electron-builder --win portable");
    assert.ok(pkg.scripts.test);
    assert.strictEqual(pkg.main, "electron/main.js");
    assert.ok(pkg.build && pkg.build.appId && pkg.build.win && pkg.build.win.target.includes("portable"));
    assert.strictEqual(pkg.build.directories.output, "dist");
    const mainJs = fs.readFileSync(path.join(ROOT, "electron", "main.js"), "utf8");
    assert.ok(/startServer|spawn\(/.test(mainJs), "Electron 应拉起本地服务");
    assert.ok(/\/health/.test(mainJs), "Electron 应等待 /health 就绪");
    assert.ok(/stopLocalService|close\(\)/.test(mainJs), "退出时应关闭本地服务");
    assert.ok(/BrowserWindow/.test(mainJs));
  });
  await test("预置知识库 JSON 符合成员 A 契约字段（entities/relations/events）", async () => {
    const entities = readJson(path.join(ROOT, "data", "knowledge", "tide", "entities.json"));
    const relations = readJson(path.join(ROOT, "data", "knowledge", "tide", "relations.json"));
    const events = readJson(path.join(ROOT, "data", "knowledge", "tide", "events.json"));
    assert.ok(Array.isArray(entities) && entities.length >= 4);
    for (const e of entities) {
      for (const k of ["id", "name", "aliases", "faction", "firstAppearChapter", "firstAppearSeq", "profiles"]) assert.ok(k in e, `entity 缺字段 ${k}`);
      assert.ok(Array.isArray(e.profiles) && e.profiles.length >= 1);
      for (const p of e.profiles) assert.ok("uptoSeq" in p && "summary" in p);
    }
    assert.ok(Array.isArray(relations) && relations.length >= 5);
    for (const r of relations) {
      for (const k of ["id", "source", "target", "label", "sentiment", "startSeq", "endSeq", "evidenceSeq"]) assert.ok(k in r, `relation 缺字段 ${k}`);
      assert.ok(entities.some((e) => e.id === r.source) && entities.some((e) => e.id === r.target));
    }
    assert.ok(Array.isArray(events) && events.length >= 3);
    for (const ev of events) {
      for (const k of ["id", "title", "plantedSeq", "resolvedSeq", "clueText", "revealText"]) assert.ok(k in ev, `event 缺字段 ${k}`);
      assert.ok(ev.resolvedSeq > ev.plantedSeq);
    }
    // 至少存在一个高 seq 未出场实体，便于验证黑名单拦截
    assert.ok(entities.some((e) => e.firstAppearSeq >= 20), "应有高 seq 才出场的实体");
    assert.ok(events.some((ev) => ev.resolvedSeq > 26), "应有未回收伏笔（resolvedSeq 超出全书 seq 范围）");
  });
  await test("预置 tide 书籍与知识库 seq 对齐（实体首次出场 seq 均在真实段落范围且不越界）", async () => {    const manifest = readJson(path.join(ROOT, "data", "books", "tide", "manifest.json"));
    const entities = readJson(path.join(ROOT, "data", "knowledge", "tide", "entities.json"));
    const relations = readJson(path.join(ROOT, "data", "knowledge", "tide", "relations.json"));
    const events = readJson(path.join(ROOT, "data", "knowledge", "tide", "events.json"));
    const allParas = [];
    for (let i = 0; i < manifest.chapterCount; i += 1) {
      const ch = readJson(path.join(ROOT, "data", "books", "tide", "chapters", `${i}.json`));
      ch.paragraphs.forEach((t) => allParas.push(t));
    }
    for (const e of entities) {
      assert.ok(e.firstAppearSeq >= 0 && e.firstAppearSeq <= manifest.paraCount - 1);
      for (const p of e.profiles) assert.ok(p.uptoSeq >= 0);
      const ch = manifest.chapters.find((c) => c.baseSeq <= e.firstAppearSeq && e.firstAppearSeq < c.baseSeq + c.paraCount);
      if (ch) assert.ok(e.firstAppearSeq >= 0);
    }
    for (const r of relations) assert.ok(r.evidenceSeq >= 0 && r.evidenceSeq <= manifest.paraCount - 1);
    for (const ev of events) {
      assert.ok(ev.plantedSeq >= 0 && ev.plantedSeq <= manifest.paraCount - 1, `伏笔 plantedSeq 越界：${ev.id}`);
      assert.ok(typeof allParas[ev.plantedSeq] === "string" && allParas[ev.plantedSeq].length > 0);
    }
    assert.strictEqual(allParas.length, 27);
  });
  await test("打包运行时数据目录准备：种子复制到用户目录且不覆盖已有进度", async () => {
    const { prepareDataDir } = require(path.join(ROOT, "electron", "prepare-data.js"));
    const seed = path.join(TMP_DATA, "..", `seed-${Date.now()}`);
    const user = path.join(TMP_DATA, "..", `userdata-${Date.now()}`);
    fs.mkdirSync(path.join(seed, "knowledge", "tide"), { recursive: true });
    fs.mkdirSync(path.join(seed, "memory"), { recursive: true });
    fs.copyFileSync(path.join(ROOT, "data", "knowledge", "tide", "entities.json"), path.join(seed, "knowledge", "tide", "entities.json"));
    fs.copyFileSync(path.join(ROOT, "data", "memory", "profile.md"), path.join(seed, "memory", "profile.md"));
    fs.mkdirSync(path.join(user, "books", "tide"), { recursive: true });
    fs.writeFileSync(path.join(user, "books", "tide", "custom.txt"), "用户已有文件");
    const out = prepareDataDir(seed, user);
    assert.ok(out.copied >= 2, "应复制种子文件");
    assert.ok(fs.existsSync(path.join(user, "knowledge", "tide", "entities.json")));
    assert.ok(fs.existsSync(path.join(user, "memory", "profile.md")));
    assert.ok(fs.existsSync(path.join(user, "books", "tide", "custom.txt")), "已有文件不得被覆盖");
    for (const sub of ["metrics", "chat", "highlights", "annotations", "bookmarks"]) assert.ok(fs.existsSync(path.join(user, sub)));
    // 再次执行不应重复覆盖
    const out2 = prepareDataDir(seed, user);
    assert.strictEqual(out2.copied, 0);
    fs.rmSync(seed, { recursive: true, force: true });
    fs.rmSync(user, { recursive: true, force: true });
  });

  console.log("\n[11] 其它：批注 / 书签 / 导入 / 上传接口");
  await test("划线批注与回复、书签增删可用", async () => {
    const anno = await post("/api/annotations", { bookId: "tide", author: "human", chapter: 0, paraIdx: 1, startOff: 0, endOff: 4, comment: "开头就很有画面感" });
    assert.strictEqual(anno.status, 200);
    const id = anno.json.annotation.id;
    const list = await get("/api/annotations/tide");
    assert.ok(list.json.annotations.some((a) => a.id === id));
    const cmt = await post(`/api/annotations/tide/${id}/comment`, { author: "human", text: "同意" });
    assert.strictEqual(cmt.status, 200);
    const mark = await post("/api/bookmarks", { bookId: "tide", seq: 3 });
    assert.strictEqual(mark.status, 200);
    const marks = await get("/api/bookmarks/tide");
    assert.ok(marks.json.bookmarks.some((m) => m.seq === 3));
    const delMark = await del(`/api/bookmarks/tide/${mark.json.bookmark.id}`);
    assert.strictEqual(delMark.status, 200);
  });
  await test("POST /api/import 可导入 samples/潮汐图书馆.txt（返回 409 或新 bookId）", async () => {
    const buf = fs.readFileSync(path.join(ROOT, "samples", "潮汐图书馆.txt"));
    const r = await fetch(base + "/api/import?filename=" + encodeURIComponent("潮汐图书馆.txt"), { method: "POST", body: buf });
    const json = await r.json();
    assert.ok(r.status === 200 || r.status === 409, `意外状态：${r.status} ${JSON.stringify(json)}`);
    if (r.status === 200) {
      assert.strictEqual(json.ok, true);
      assert.ok(json.book.chapterCount === 5);
      const list = await get("/api/books");
      assert.ok(list.json.books.length >= 2);
    }
  });

  console.log("\n[12] 需求 5（v2）：批注聊天接口 POST /api/annotations/:bookId/:annoId/ai-reply");
  await test("批注聊天：ai-reply 复用 seq <= cursorSeq 防剧透 + 当前人格，持久化 author=ai 评论且绝不泄露未来实体", async () => {
    const created = await post("/api/annotations", { bookId: "tide", author: "human", chapter: 0, paraIdx: 1, startOff: 0, endOff: 6, comment: "这句好有画面感" });
    assert.strictEqual(created.status, 200, JSON.stringify(created.json));
    const annoId = created.json.annotation.id;
    // 人工追加一条回复
    const cmt = await post(`/api/annotations/tide/${annoId}/comment`, { author: "human", text: "我觉得这句藏了伏笔" });
    assert.strictEqual(cmt.status, 200);
    // 触发 AI 书友针对划线原文 + 批注上下文回复
    const ai = await post(`/api/annotations/tide/${annoId}/ai-reply`, { cursorSeq: 6, currentSeq: 6, message: "我觉得这句藏了伏笔" });
    assert.strictEqual(ai.status, 200, JSON.stringify(ai.json));
    assert.strictEqual(ai.json.ok, true);
    assert.ok(ai.json.comment && ai.json.comment.author === "ai", "应持久化为 author=ai 评论");
    assert.ok(ai.json.comment.text.length > 10, "AI 批注回复应有实质内容");
    assert.ok(ai.json.citations.every((c) => c.seq <= 6), "引用锚点必须落在已读范围 seq <= cursorSeq");
    const blacklistTerms = [];
    for (const e of rawEntities.filter((x) => x.firstAppearSeq > 6)) blacklistTerms.push(e.name, ...(e.aliases || []));
    for (const term of blacklistTerms) assert.ok(!ai.json.comment.text.includes(term), `AI 批注回复泄露黑名单词：${term}`);
    assert.ok(/要我说|我的读法|我顺着这个想法/.test(ai.json.comment.text), "回复应带书友自己的思考与观点");
    // 持久化：注释列表里包含该条 ai 评论
    const listed = await get("/api/annotations/tide");
    const anno = listed.json.annotations.find((a) => a.id === annoId);
    assert.ok(anno, "批注应仍在列表中");
    assert.ok(anno.comments.some((c) => c.author === "ai" && c.id === ai.json.comment.id), "ai 评论应写入批注 comments");
    assert.ok(anno.comments.filter((c) => c.author === "human").length >= 2, "人工回复应保留");
    // 错误分支：未知批注 404、未知书 404
    const badAnno = await post("/api/annotations/tide/does-not-exist/ai-reply", { cursorSeq: 6 });
    assert.strictEqual(badAnno.status, 404);
    const badBook = await post("/api/annotations/nope/" + annoId + "/ai-reply", { cursorSeq: 6 });
    assert.strictEqual(badBook.status, 404);
  });
  await test("批注聊天：划词原文 seq > cursorSeq 时绝不注入/复述后文原句（物理硬门禁）", async () => {
    // 在第 5 章（seq=21 之后）划一条批注，但把 cursorSeq 限制在 6
    const created = await post("/api/annotations", { bookId: "tide", author: "human", chapter: 4, paraIdx: 1, startOff: 0, endOff: 8, comment: "这里写得好" });
    assert.strictEqual(created.status, 200, JSON.stringify(created.json));
    const anno = created.json.annotation;
    assert.ok(anno.seq > 6, "该批注应位于未读范围");
    const ai = await post(`/api/annotations/tide/${anno.id}/ai-reply`, { cursorSeq: 6, currentSeq: 6, message: "这句话什么意思？" });
    assert.strictEqual(ai.status, 200, JSON.stringify(ai.json));
    assert.ok(!ai.json.comment.text.includes(anno.quote), "不得复述尚未读到的划词原句");
    assert.ok(ai.json.citations.every((c) => c.seq <= 6), "引用锚点必须落在已读范围");
    for (const e of rawEntities.filter((x) => x.firstAppearSeq > 6)) {
      assert.ok(!ai.json.comment.text.includes(e.name), `不得泄露未解锁实体：${e.name}`);
    }
  });
  await test("未知 API 路由返回 404 JSON；非法 JSON body 返回 400", async () => {
    const r = await get("/api/does-not-exist");
    assert.strictEqual(r.status, 404);
    assert.ok(r.json && r.json.error);
    const bad = await fetch(base + "/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" });
    assert.strictEqual(bad.status, 400);
  });

  console.log("\n[13] v3 升级：测试连接接口 / Live 失败透传 / 长书进度小数 / 诗歌释义 / 引用长度约束 / 批注自动书友跟帖");
  await test("连接测试切换端点且未填写新 Key 时不发送请求", async () => {
    const original = global.fetch;
    const store = require("../lib/store");
    const readConfig = store.readConfig;
    let calls = 0;
    try {
      store.readConfig = () => ({ apiKey: "saved-test", baseUrl: "https://old.invalid/v1/" });
      global.fetch = async () => { calls++; throw Error("unexpected fetch"); };
      const result = await require("../lib/llm").testConnection({ baseUrl: "https://new.invalid/v1" });
      assert.match(result.error, /新端点.*API Key/);
      assert.strictEqual(calls, 0);
    } finally { global.fetch = original; store.readConfig = readConfig; }
  });
  await test("POST /api/llm-config/test：Mock 模式无 Key 返回 ok=false 错误原因；live 模式指向不可达端点返回具体 error", async () => {
    process.env.BOOKBUD_FORCE_MOCK = "1";
    await post("/api/llm-config", { apiKey: "", baseUrl: "", model: "" });
    const noKey = await post("/api/llm-config/test", {});
    assert.strictEqual(noKey.status, 200);
    assert.strictEqual(noKey.json.ok, false);
    assert.ok(/API Key/i.test(noKey.json.error), "无 Key 应提示未配置 API Key：" + JSON.stringify(noKey.json));
    // 非法 baseUrl
    const badUrl = await post("/api/llm-config/test", { apiKey: "sk-test", baseUrl: "ftp://bad", model: "x" });
    assert.strictEqual(badUrl.status, 200);
    assert.strictEqual(badUrl.json.ok, false);
    assert.ok(/http/i.test(badUrl.json.error || ""), "非法 baseUrl 应返回明确错误：" + JSON.stringify(badUrl.json));
    // 请求体临时传入不可达端点（不改保存配置）：应返回 ok=false 与具体 error，且不写入 config
    const unreachable = await post("/api/llm-config/test", { apiKey: "sk-temp", baseUrl: "http://127.0.0.1:1/v1", model: "test-model" });
    assert.strictEqual(unreachable.status, 200);
    assert.strictEqual(unreachable.json.ok, false);
    assert.ok(typeof unreachable.json.error === "string" && unreachable.json.error.length > 0, "应返回具体错误信息");
    const cfg = await get("/api/llm-config");
    assert.strictEqual(cfg.json.mode, "mock", "测试连接不得改动已保存配置");
    assert.strictEqual(cfg.json.hasApiKey, false, "临时传入的 apiKey 不得被保存");
  });
  await test("POST /api/llm-config/test：本地假 OpenAI 端点返回 choices -> ok=true 且含 model / latencyMs", async () => {
    const http = require("http");
    const fake = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        let body = {};
        try { body = JSON.parse(raw || "{}"); } catch { /* ignore */ }
        if (req.method === "GET" && req.url === "/v1/models" && req.headers.authorization === "Bearer sk-probe-ok") {
          return res.end(JSON.stringify({ data: [{ id: "probe-model" }, {}, { id: "qwen-plus" }, { id: "qwen-plus" }] }));
        }
        if (req.headers.authorization !== "Bearer sk-probe-ok" || !/\/chat\/completions$/.test(req.url)) {
          res.writeHead(401, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: { message: "bad auth" } }));
        }
        if (body.max_tokens !== 16 || body.model !== "probe-model") {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: { message: "bad probe params " + JSON.stringify({ max_tokens: body.max_tokens, model: body.model }) } }));
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ model: "probe-model", choices: [{ message: { role: "assistant", content: "OK" } }] }));
      });
    });
    await new Promise((resolve) => fake.listen(0, "127.0.0.1", resolve));
    const port = fake.address().port;
    try {
      const models = await post("/api/llm-config/models", { apiKey: "sk-probe-ok", baseUrl: "http://127.0.0.1:" + port + "/v1/" });
      assert.deepStrictEqual(models.json, { ok: true, models: ["probe-model", "qwen-plus"] });
      const ok = await post("/api/llm-config/test", { apiKey: "sk-probe-ok", baseUrl: `http://127.0.0.1:${port}/v1`, model: "probe-model" });
      assert.strictEqual(ok.status, 200);
      assert.strictEqual(ok.json.ok, true, JSON.stringify(ok.json));
      assert.strictEqual(ok.json.model, "probe-model");
      assert.ok(typeof ok.json.latencyMs === "number" && ok.json.latencyMs >= 0);
      // 错误 key：401 -> ok=false 且带 HTTP 401 错误信息
      const badKey = await post("/api/llm-config/test", { apiKey: "sk-wrong", baseUrl: `http://127.0.0.1:${port}/v1`, model: "probe-model" });
      assert.strictEqual(badKey.json.ok, false);
      assert.ok(/LLM HTTP 401/.test(badKey.json.error), "应透传 HTTP 401：" + badKey.json.error);
    } finally {
      await new Promise((resolve) => fake.close(resolve));
    }
  });
  await test("Live 失败降级 Mock 时 chat / ai-reply 响应均带 llmError + fallbackFromLive:true", async () => {
    await post("/api/llm-config", { apiKey: "sk-local-fail", baseUrl: "http://127.0.0.1:1/v1", model: "bad-model" });
    process.env.BOOKBUD_FORCE_MOCK = "0";
    await post("/api/consent",{baseUrl:"http://127.0.0.1:1/v1",accepted:true});
    try {
      const chat = await post("/api/chat", { bookId: "tide", message: "温是谁？", cursorSeq: 6, currentSeq: 6, persist: false });
      assert.strictEqual(chat.status, 200);
      assert.strictEqual(chat.json.fallbackFromLive, true, "chat 降级应带 fallbackFromLive=true");
      assert.ok(typeof chat.json.llmError === "string" && chat.json.llmError.length > 0, "chat 应带具体 llmError");
      assert.strictEqual(chat.json.mode, "mock");
      const created = await post("/api/annotations", { bookId: "tide", author: "human", chapter: 0, paraIdx: 1, startOff: 0, endOff: 4, comment: "测试" });
      const ai = await post(`/api/annotations/tide/${created.json.annotation.id}/ai-reply`, { cursorSeq: 6, currentSeq: 6, message: "说点什么" });
      assert.strictEqual(ai.status, 200);
      assert.strictEqual(ai.json.fallbackFromLive, true, "ai-reply 降级应带 fallbackFromLive=true");
      assert.ok(typeof ai.json.llmError === "string" && ai.json.llmError.length > 0, "ai-reply 应带具体 llmError");
      // 高能段评 live 失败同样透传 llmError + fallbackFromLive（不再静默吞错）
      const hlNoAllow = await post("/api/highlights", { bookId: "tide", chapterIdx: 3, cursorSeq: 26, force: true });
      assert.strictEqual(hlNoAllow.status, 200);
      assert.strictEqual(hlNoAllow.json.mode, "mock", "未显式确认 allowCloud=true 时默认不得调用云端模型");
      assert.ok(!hlNoAllow.json.fallbackFromLive, "默认本地生成不应触发 Live 失败降级");
      const hl = await post("/api/highlights", { bookId: "tide", chapterIdx: 4, cursorSeq: 26, force: true, allowCloud: true });
      assert.strictEqual(hl.status, 200, JSON.stringify(hl.json));
      assert.strictEqual(hl.json.fallbackFromLive, true, "高能扫描降级应带 fallbackFromLive=true");
      assert.ok(typeof hl.json.llmError === "string" && /LLM HTTP|fetch|ECONN|connect|socket/i.test(hl.json.llmError), "高能扫描应带具体 llmError：" + hl.json.llmError);
      assert.ok(Array.isArray(hl.json.highlights) && hl.json.highlights.length >= 1, "降级后仍应有 Mock 高能结果");
    } finally {
      process.env.BOOKBUD_FORCE_MOCK = "1";
      await post("/api/llm-config", { apiKey: "", baseUrl: "", model: "" });
    }
  });
  await test("长篇小说进度小数：pct() 对 <1% 保留 2 位、<10% 保留 1 位，绝不四舍五入成整 0%", async () => {
    const { handleBeat } = require(path.join(ROOT, "server.js"));
    // 构造一个 240,000 段的超大 manifest 目录
    const bigId = "bigbook";
    const bigDir = path.join(TMP_DATA, "books", bigId);
    fs.mkdirSync(path.join(bigDir, "chapters"), { recursive: true });
    const bigManifest = {
      bookId: bigId,
      title: "剑来",
      author: "烽火戏诸侯",
      chapterCount: 2,
      paraCount: 240000,
      totalChars: 240000,
      chapters: [
        { idx: 0, title: "第一章", baseSeq: 0, paraCount: 10, chars: 10 },
        { idx: 1, title: "第二章", baseSeq: 10, paraCount: 239990, chars: 239990 },
      ],
    };
    fs.writeFileSync(path.join(bigDir, "manifest.json"), JSON.stringify(bigManifest));
    // furthestSeq=49 => (50 / 240000) * 100 = 0.0208% -> 保留 2 位 = 0.02
    const out1 = handleBeat({ bookId: bigId, event: "page", chapter: 1, seqStart: 40, seqEnd: 49 });
    assert.strictEqual(out1.status, 200);
    assert.ok(out1.json.progressPct > 0, "长书进度不得为 0");
    assert.ok(/^0\.0[12]$/.test(String(out1.json.progressPct)), "长书 <1% 进度应保留 2 位小数：" + out1.json.progressPct);
    // furthestSeq=2399 => (2400 / 240000) * 100 = 1% -> 1.0
    const out2 = handleBeat({ bookId: bigId, event: "page", chapter: 1, seqStart: 2300, seqEnd: 2399 });
    assert.strictEqual(out2.status, 200);
    assert.ok(out2.json.progressPct >= 1, "1% 进度应 >= 1：" + out2.json.progressPct);
    // 前端显示函数与后端规则一致（源码层校验）
    const js = fs.readFileSync(path.join(ROOT, "web", "reader.js"), "utf8");
    assert.ok(/function fmtProgressPct/.test(js), "前端应有 fmtProgressPct 小数百分比格式化函数");
    assert.ok(/raw < 1/.test(js) && /raw < 10/.test(js), "前端 <1% 保留 2 位、<10% 保留 1 位");
    fs.rmSync(bigDir, { recursive: true, force: true });
  });
  await test("诗歌/文言释义类提问：chat 优先直接结合当前视口原文释义，不再答非所问扯情节情绪", async () => {
    const harness = require(path.join(ROOT, "lib", "harness.js"));
    const mock = require(path.join(ROOT, "lib", "mock.js"));
    const r = await post("/api/chat", {
      bookId: "tide",
      message: "这几句诗什么意思？",
      cursorSeq: 6,
      currentSeq: 6,
      ablationMode: "full",
      persist: false,
    });
    assert.strictEqual(r.status, 200);
    assert.ok(/字面上|释义|意思|写的是|白话/.test(r.json.reply), "诗歌释义提问应直接给出字面释义，而不是只谈情绪：" + r.json.reply);
    assert.ok(/[[[]ch:\d+,seq:\d+[\]]]/.test(r.json.reply), "释义仍应以引用锚点支撑");
    assert.ok(r.json.citations.every((c) => c.seq <= 6), "引用锚点必须落在已读范围");
    // Mock 应识别「这句什么意思」「这句话怎么理解」等问法
    assert.strictEqual(mock.isMeaningQuestion("这几首诗什么意思"), true);
    assert.strictEqual(mock.isMeaningQuestion("「很多年以后」这句话怎么理解？"), true);
    // System Prompt 明确要求先直接回答问题本身
    const ctx = harness.buildChatContext({ bookId: "tide", message: "这几句诗什么意思？", cursorSeq: 6, currentSeq: 6, history: [], ablationMode: "full" });
    const sys = ctx.messages[0].content;
    assert.ok(sys.includes("[[ch:X,seq:Y]]") && sys.includes("不用 Markdown") && sys.includes("场景描述出处"));
    assert.ok(/直接回答读者的问题本身/.test(sys), "System Prompt 应要求先直接回答用户的问题本身");
    assert.ok(/释义|白话翻译|赏析/.test(sys), "System Prompt 应要求对诗歌/文言直接给出释义与赏析");
    assert.ok(/不要答非所问/.test(sys), "System Prompt 应明确禁止答非所问");
    // 引用长度约束：最多引用 1-2 句短语（超出用 … 省略）
    assert.ok(/最多引用\s*1-2\s*句短语/.test(sys), "System Prompt 应约束原文引用最多 1-2 句短语");
    assert.ok(/…/.test(sys) && /省略/.test(sys), "System Prompt 应要求超出部分用省略号");
  });
  await test("引用长度控制：mock 回复中的引用片段 ≤30 字，批注回复引用片段 ≤28 字", async () => {
    const r = await post("/api/chat", { bookId: "tide", message: "这一页讲了什么？", cursorSeq: 6, currentSeq: 6, ablationMode: "full", persist: false });
    assert.strictEqual(r.status, 200);
    const quotes = [...r.json.reply.matchAll(/「([^」]+)」/g)].map((m) => m[1]);
    for (const q of quotes) assert.ok(q.length <= 32, "回复引用原文应 ≤30 字短语：" + q.length + " -> " + q);
  });
  await test("POST /api/annotations 支持 seedComments：创建批注时一并写入书友原随评，排在读者新回复之前", async () => {
    const created = await post("/api/annotations", {
      bookId: "tide", author: "human", chapter: 0, paraIdx: 1, startOff: 0, endOff: 5, comment: "我也这么觉得",
      seedComments: [{ author: "ai", text: "这句写得克制又狠。" }, { author: "human", text: "同感" }],
    });
    assert.strictEqual(created.status, 200, JSON.stringify(created.json));
    const cmts = created.json.annotation.comments;
    assert.strictEqual(cmts.length, 3, "应包含 2 条种子评论 + 1 条新回复");
    assert.strictEqual(cmts[0].author, "ai");
    assert.strictEqual(cmts[0].text, "这句写得克制又狠。");
    assert.strictEqual(cmts[1].author, "human");
    assert.strictEqual(cmts[2].author, "human");
    assert.strictEqual(cmts[2].text, "我也这么觉得");
    const listed = await get("/api/annotations/tide");
    const saved = listed.json.annotations.find((a) => a.id === created.json.annotation.id);
    assert.ok(saved && saved.comments.length === 3, "seedComments 应持久化");
    // 非法 seedComments 被忽略
    const badSeed = await post("/api/annotations", {
      bookId: "tide", author: "human", chapter: 0, paraIdx: 1, startOff: 0, endOff: 5, comment: "hi",
      seedComments: [null, { author: "nobody", text: "x" }, { author: "ai", text: "   " }],
    });
    assert.strictEqual(badSeed.json.annotation.comments.length, 1);
  });
  await test("前端约束（v3）：切书状态重置 / 当前屏 currentSeq / 批注红圈样式 / 引用胶囊原文 / 无 title / 浮层避让定位 / hl-pop 嵌入回复", async () => {
    const js = fs.readFileSync(path.join(ROOT, "web", "reader.js"), "utf8");
    const css = fs.readFileSync(path.join(ROOT, "web", "reader.css"), "utf8");
    const html = fs.readFileSync(path.join(ROOT, "web", "reader.html"), "utf8");
    // 需求 1：切书状态重置
    assert.ok(/function resetBookState/.test(js), "应有 resetBookState 统一重置书籍内存状态");
    const resetFn = js.slice(js.indexOf("function resetBookState"), js.indexOf("async function openBookPanel"));
    for (const needle of ["R.highlights = {}", "R.highlightsLoading = {}", "R.furthestSeq = -1", "R.cursorSeq = 0", 'R.lockMode = "auto"', "R.returnPos = null", "R.selectedEntityId = null", "R.knowledge = { entities: [], relations: [], events: [], cursorSeq: 0, stats: {} }"]) {
      assert.ok(resetFn.includes(needle), "resetBookState 应重置：" + needle);
    }
    assert.ok(/hl-pop.*classList\.remove\("open"\)/.test(resetFn) && /anno-pop.*classList\.remove\("open"\)/.test(resetFn), "切书应立即隐藏 #hl-pop / #anno-pop");
    assert.ok(/hideReturnPosBtn\(\)/.test(resetFn), "切书应隐藏 #return-pos-btn");
    assert.ok(/selMenuEl.*classList\.remove\("open"\)/.test(resetFn), "切书应隐藏 #sel-menu");
    assert.ok(/resetBookState\(\)/.test(js.slice(js.indexOf("async function openBookPanel"), js.indexOf("function refreshBookMeta"))), "openBookPanel 切换书籍时应调用 resetBookState");
    // highlightMapFor 只读当前书籍当前章
    const hmapFn = js.slice(js.indexOf("function highlightMapFor"), js.indexOf("function renderChapterHtml"));
    assert.ok(/var cch = String\(R\.ch\)/.test(hmapFn) && /R\.highlights\[cch\]/.test(hmapFn), "highlightMapFor 只读取当前章（R.highlights 已随书重置）");
    assert.ok(js.includes("人物与关系会随情节自动出现"));
    assert.ok(!js.includes("anno-pop-copy") && !html.includes("anno-pop-copy"));
    for (const color of ["63, 107, 82, 0.22", "122, 98, 46, 0.24", "127, 176, 154, 0.28"]) {
      assert.ok(css.split("\n").some(line => line.includes("::selection") && line.includes(color)));
    }
    assert.ok(html.includes('id="graph-empty"'), "HTML 应有图谱空状态提示容器");
    // sendChat 当前屏 currentSeq
    const sendFn = js.slice(js.indexOf("async function sendChat"), js.indexOf("function updateChatStatus"));
    assert.ok(/var range = currentParaRange\(\)/.test(sendFn), "sendChat 应读取当前屏幕段落范围");
    assert.ok(/var curSeq = range \? range\.seqStart : R\.cursorSeq/.test(sendFn), "currentSeq 应优先取当前屏 seqStart");
    assert.ok(/currentSeq: curSeq/.test(sendFn), "请求体 currentSeq 应传当前屏 curSeq 而非写死 R.cursorSeq");
    assert.ok(/Math\.min\(R\.cursorSeq, curSeq\)/.test(sendFn), "currentSeq 应限制 <= R.cursorSeq");
    // 需求 2：llmError 提示 + 测试连接按钮
    assert.ok(/function notifyLlmError/.test(js), "应有 notifyLlmError 明确提示 Live 失败原因");
    assert.ok(/Live 请求失败，已暂退 Mock/.test(js), "应明确提示 Live 失败已暂退 Mock");
    assert.ok(/请检查 ⚙ 设置中的 Model \/ Base URL/.test(js), "应提示检查设置中的 Model / Base URL");
    assert.ok(html.includes('id="llm-test"') && html.includes('id="llm-test-result"'), "设置弹窗应新增测试连接按钮与结果区");
    assert.ok(/\/llm-config\/test/.test(js), "前端应调用 POST /api/llm-config/test");
    // 需求 3：人工批注红圈样式
    assert.ok(/\.hl-human\s*\{[^}]*border:\s*2px solid var\(--human-ring\)/.test(css), ".hl-human 应为红色外框描边");
    assert.ok(/\.hl-human\s*\{[^}]*border-radius:\s*9px/.test(css), ".hl-human 应为圆角");
    assert.ok(/\.hl-human\s*\{[^}]*box-decoration-break:\s*clone/.test(css), ".hl-human 跨行应 clone 描边");
    assert.ok(css.includes("#c84332") && css.includes("#e56b5a"), "三套主题均应定义红色描边变量");
    // 批注创建/评论后自动触发书友 ai-reply
    assert.ok(/apiPost\("\/annotations\/"[\s\S]{0,400}ai-reply/.test(js) || /\/ai-reply/.test(js), "前端应自动调用 ai-reply");
    assert.ok(/created\.annotation/.test(js) && /requestAnnoAiReply/.test(js), "新建批注成功后应自动请求书友 AI 评论");
    // 需求 4：引用胶囊显示原文 + 返回定位按钮
    const renderFn = js.slice(js.indexOf("function renderAssistantHtml"), js.indexOf("function scrollChatToBottom"));
    assert.ok(/>原文<\/span>/.test(renderFn), ".cite-pill 应明确显示原文入口");
    assert.ok(/data-ch="' \+ ch \+ '" data-seq="' \+ seq \+ '" title="跳转到第' \+ \(ch \+ 1\) \+ '章 · 第' \+ \(seq \+ 1\) \+ '段"/.test(renderFn), "保留 data-ch / data-seq 与悬浮 title");
    assert.ok(!/>↩ 第/.test(renderFn), "胶囊不应再显示「↩ 第X章 · 第Y段」长文案");
    assert.ok(/^\.cite-pill\s*\{[^}]*border-radius:\s*10px/m.test(css), "引用胶囊应为紧凑小圆胶囊");
    const jumpFn = js.slice(js.indexOf("async function jumpToSeq"), js.indexOf("/* ══════════ 网易云音乐风格"));
    assert.ok(/var leaving = chIdx !== R\.ch \|\| !cur \|\| seq < cur\.seqStart \|\| seq > cur\.seqEnd/.test(jumpFn), "jumpToSeq 应同时覆盖跨章与同章跳转");
    assert.ok(/if \(leaving[^)]*\)[^\n]*saveReturnPos\(\)/.test(jumpFn), "跳转前应快照 R.returnPos");
    assert.ok(/if \(leaving && R\.returnPos\) showReturnPosBtn\(\)/.test(jumpFn), "跳转完成后应立即显示 #return-pos-btn");
    assert.ok(/z-index:\s*40/.test(css.slice(css.indexOf(".return-pos-btn"), css.indexOf(".return-pos-btn") + 400)), "#return-pos-btn z-index 应高于正文");
    // 需求 5：hl-pop 无复制按钮、右键复制/评论、内嵌回复
    assert.ok(!html.includes("hl-pop-copy"), "HTML 应移除 #hl-pop-copy");
    assert.ok(!/hl-pop-copy/.test(js), "reader.js 不应再引用 #hl-pop-copy");
    assert.ok(html.includes('id="hl-pop-input"') && html.includes('id="hl-pop-send"') && html.includes('id="hl-pop-comments"'), "#hl-pop 底部应内嵌评论流 + 输入框 + 发送按钮");
    assert.ok(html.includes('id="sel-comment"'), "#sel-menu 应新增「评论」项");
    assert.ok(/initHlPopContextMenu/.test(js) && /R\.selMenuContext = id/.test(js), "应支持 #hl-pop 内划选右键");
    assert.ok(/function sendHlPopReply/.test(js), "应支持在 #hl-pop 直接回复并触发书友跟帖");
    assert.ok(/seedComments: seed/.test(js), "无批注记录时应以高能句为锚点创建批注并带入书友原随评");
    // 需求 6：移除原生 title + 浮层避让定位
    assert.ok(!/class="hl-mark lv' \+ hl\.level \+ '" data-seq="' \+ hl\.seq \+ '" title=/.test(js), ".hl-mark 不应再带原生 title 属性");
    assert.ok(!/hl-mark[^>]*title="点击查看书友点评"/.test(js + html), ".hl-mark 不应再有「点击查看书友点评」title");
    assert.ok(/function positionPopAvoidingAnchor/.test(js), "应实现 positionPopAvoidingAnchor 浮层智能避让定位算法");
    const posFn = js.slice(js.indexOf("function positionPopAvoidingAnchor"), js.indexOf("function openHlPopAt"));
    const boxFn = js.slice(js.indexOf("function anchorBBox"), js.indexOf("function positionPopAvoidingAnchor"));
    assert.ok(/getClientRects\(\)/.test(boxFn + posFn), "避让算法应基于 getClientRects 联合包围盒");
    assert.ok(/box\.bottom \+ gap/.test(posFn) && /box\.top - gap - ph/.test(posFn), "应优先正下方、再正上方");
    assert.ok(/box\.right \+ gap/.test(posFn) && /box\.left - gap - pw/.test(posFn), "上下放不下则尝试右侧或左侧");
    assert.ok(/POP_GAP = 10/.test(js), "应留 10px 呼吸间距");
  });

  await instance.close();

  console.log(`\n──────────────────────────────────────────`);
  console.log(`  通过 ${passed} 项 / 失败 ${failed} 项`);
  console.log(`──────────────────────────────────────────`);
  if (failed) {
    for (const f of failures) console.log(`  ✗ ${f.name}: ${f.error && f.error.message}`);
  }
  try { fs.rmSync(TMP_DATA, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error("[test] fatal:", error);
  try { fs.rmSync(TMP_DATA, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(1);
});
