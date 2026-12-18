#!/usr/bin/env node
// Electron 桌面壳启动验收（无需真实 Electron 二进制）：
// 用最小 electron 模块桩（app/BrowserWindow）在进程内 require electron/main.js，
// 验证：1) 启动时自动拉起本地服务并等待 /health 就绪；2) 打开无地址栏窗口并 loadURL /reading/；
// 3) 窗口全部关闭时干净关闭本地服务并退出。
// 最后用真实子进程再验证 `node server.js` 可直接独立运行。
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("module");
const { spawn } = require("child_process");

const ROOT = path.join(__dirname, "..");

async function testElectronShell() {
  // 独立数据目录，避免污染 data/
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bookbud-electron-"));
  for (const sub of ["books", "knowledge", "memory"]) fs.cpSync(path.join(ROOT, "data", sub), path.join(TMP, sub), { recursive: true });
  process.env.BOOKBUD_DATA_DIR = TMP;
  const TEST_PORT = 18099;
  process.env.READING_PORT = String(TEST_PORT);

  const state = { appReady: null, windows: [], whenReadyCalls: 0, quitCalled: 0 };
  let appHandlers = {};
  const fakeApp = {
    isPackaged: false,
    getPath: () => TMP,
    whenReady: () => { state.whenReadyCalls += 1; return new Promise((res) => { state.appReady = res; }); },
    quit: () => { state.quitCalled += 1; for (const h of appHandlers["window-all-closed"] || []) h(); },
    on: (event, handler) => { (appHandlers[event] = appHandlers[event] || []).push(handler); },
  };
  class FakeBrowserWindow {
    constructor(opts) {
      this.opts = opts;
      this.loadedUrl = null;
      this.handlers = {};
      this.webContents = {
        setWindowOpenHandler: () => {},
      };
      this._menuVisible = true;
      state.windows.push(this);
    }
    static getAllWindows() { return state.windows.filter((w) => !w.closed); }
    setMenuBarVisibility(v) { this._menuVisible = v; }
    once(evt, cb) { if (evt === "ready-to-show") setTimeout(cb, 10); }
    on(evt, cb) { (this.handlers[evt] = this.handlers[evt] || []).push(cb); }
    loadURL(url) { this.loadedUrl = url; return Promise.resolve(); }
    show() { this.shown = true; }
    setMenu() {}
  }
  FakeBrowserWindow.getAllWindows = () => state.windows.filter((w) => !w.closed);

  const fakeElectron = { app: fakeApp, BrowserWindow: FakeBrowserWindow, shell: { openExternal: () => {} } };
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") return fakeElectron;
    return origLoad.apply(this, arguments);
  };

  let mainExports;
  try {
    mainExports = require(path.join(ROOT, "electron", "main.js"));
  } finally {
    Module._load = origLoad;
  }
  // 触发 app ready
  assert.ok(state.appReady, "应调用 app.whenReady()");
  state.appReady();
  // 等待服务启动 + /health 就绪 + 窗口创建
  const start = Date.now();
  while (!state.windows.length && Date.now() - start < 8000) await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(state.windows.length, 1, "应创建一个桌面窗口");
  assert.strictEqual(state.quitCalled, 0, "此时不应退出");
  assert.ok(state.windows[0].opts.width >= 1200, "窗口应足够宽");
  assert.ok(state.windows[0].shown, "窗口应展示（ready-to-show）");
  assert.strictEqual(state.windows[0].opts.autoHideMenuBar, true, "应隐藏地址栏菜单");
  assert.strictEqual(state.windows[0].opts.webPreferences.nodeIntegration, false, "关闭 nodeIntegration");
  assert.strictEqual(state.windows[0].opts.webPreferences.contextIsolation, true, "开启 contextIsolation");
  const url = state.windows[0].loadedUrl;
  assert.ok(url && url.endsWith("/reading/"), `应加载 /reading/：${url}`);
  // 验证本地服务确实在监听 /health
  const r = await fetch(`http://127.0.0.1:${TEST_PORT}/health`);
  assert.strictEqual(r.status, 200);
  const health = await r.json();
  assert.strictEqual(health.ok, true);
  // 窗口全部关闭 → 干净关闭本地服务并退出
  state.windows[0].closed = true;
  for (const h of appHandlers["window-all-closed"] || []) h();
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(state.quitCalled >= 1, "窗口关闭后应调用 app.quit()");
  // 验证服务已关闭（端口应拒绝连接）
  await new Promise((r) => setTimeout(r, 400));
  let stillUp = false;
  try { const rr = await fetch(`http://127.0.0.1:${TEST_PORT}/health`); stillUp = rr.status === 200; } catch { stillUp = false; }
  assert.strictEqual(stillUp, false, "退出后本地服务应已关闭");
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  console.log("  ✓ Electron 壳进程内：自动拉起本地服务 -> /health 就绪 -> 无地址栏窗口加载 /reading/ -> 退出干净关闭服务");
}

function waitHealth(port, timeoutMs) {
  const start = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      fetch(`http://127.0.0.1:${port}/health`).then(async (r) => {
        if (r.ok && (await r.json()).ok) return resolve(true);
        if (Date.now() - start > timeoutMs) return resolve(false);
        setTimeout(tick, 120);
      }).catch(() => {
        if (Date.now() - start > timeoutMs) return resolve(false);
        setTimeout(tick, 120);
      });
    };
    tick();
  });
}

async function testStandaloneServer() {
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "bookbud-srv-"));
  for (const sub of ["books", "knowledge", "memory"]) fs.cpSync(path.join(ROOT, "data", sub), path.join(TMP, sub), { recursive: true });
  const PORT = 18098;
  const child = spawn(process.execPath, [path.join(ROOT, "server.js")], {
    env: { ...process.env, READING_PORT: String(PORT), BOOKBUD_DATA_DIR: TMP },
    stdio: "ignore",
    windowsHide: true,
  });
  try {
    const ok = await waitHealth(PORT, 6000);
    assert.ok(ok, "node server.js 应可直接独立运行并监听 READING_PORT");
    const html = await fetch(`http://127.0.0.1:${PORT}/reading/`);
    assert.strictEqual(html.status, 200);
    console.log("  ✓ node server.js 独立子进程启动：/health 与 /reading/ 均返回 200（READING_PORT 可覆盖）");
  } finally {
    try { child.kill(); } catch { /* ignore */ }
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

(async () => {
  console.log("\n[Electron] 桌面壳与独立服务启动验收");
  let failed = 0;
  try {
    await testElectronShell();
  } catch (error) {
    failed += 1;
    console.log("  ✗ Electron 壳验收失败：", error && error.stack || error);
  }
  try {
    await testStandaloneServer();
  } catch (error) {
    failed += 1;
    console.log("  ✗ 独立服务启动失败：", error && error.stack || error);
  }
  if (failed) { console.log(`\n  Electron 验收失败 ${failed} 项`); process.exit(1); }
  console.log(`\n  Electron 验收通过`);
  process.exit(0);
})();
