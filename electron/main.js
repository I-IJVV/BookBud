// Electron 桌面壳：单实例锁 + 进程内零延迟拉起本地 Node 服务（失败回退空闲端口/子进程），
// 立即展示纸感窗口，关闭/退出时干净关闭本地服务；明确以普通用户权限（asInvoker）运行。
const { app, BrowserWindow, shell } = require("electron");
const path = require("path");
if (app.isPackaged) process.env.BOOKBUD_RELEASE = "1";
const http = require("http");
const fs = require("fs");
const os = require("os");
const { spawn } = require("child_process");
const { prepareDataDir } = require("./prepare-data");

// 赠阅包使用独立资料目录，首次启动不继承本机开发版的密钥、授权或阅读进度。
const giftEdition = app.isPackaged && fs.existsSync(path.join(process.resourcesPath,"data","presets"));
if (giftEdition) {
  const profile = path.join(app.getPath("appData"),"bookbud-v5-gift");
  fs.mkdirSync(profile,{recursive:true});
  app.setPath("userData",profile);
  app.setPath("sessionData",profile);
}

const DEFAULT_PORT = Number(process.env.READING_PORT || (giftEdition ? 18015 : 18005));
const HOST = "127.0.0.1";

let mainWindow = null;
let serviceInstance = null;
let childProcess = null;
let quitting = false;

// 单实例锁：避免用户连续双击开出多个进程争抢端口；已有窗口时直接前置显示
const gotLock = typeof app.requestSingleInstanceLock === "function" ? app.requestSingleInstanceLock() : true;
if (!gotLock) {
  app.quit();
} else if (typeof app.on === "function") {
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
}

// 打包运行时：把预置种子复制到可写的用户数据目录，并通过 BOOKBUD_DATA_DIR 告诉后端；
// 即使 userData 不可写，也自动回退到用户临时目录，绝不写入只读的 app.asar 或需要管理员权限的目录。
function configureDataDir() {
  if (!app.isPackaged) return;
  const seedsDir = path.join(process.resourcesPath, "data");
  const candidates = [];
  try { candidates.push(path.join(app.getPath("userData"), "data")); } catch { /* ignore */ }
  candidates.push(path.join(os.tmpdir(), giftEdition ? "BookBud-v5-gift-data" : "BookBud-v5-data"));
  for (const targetDir of candidates) {
    try {
      const out = prepareDataDir(seedsDir, targetDir);
      process.env.BOOKBUD_DATA_DIR = out.dataDir;
      return;
    } catch (error) {
      console.warn("[electron] prepareDataDir failed for", targetDir, error && error.message);
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pingHealth(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const req = http.get({ host: HOST, port, path: "/health", timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        try {
          const json = JSON.parse(body);
          resolve(Boolean(res.statusCode === 200 && json && json.ok));
        } catch {
          resolve(false);
        }
      });
    });
    req.on("timeout", () => { req.destroy(); resolve(false); });
    req.on("error", () => resolve(false));
  });
}

async function waitForHealth(port, attempts = 60, intervalMs = 250) {
  for (let i = 0; i < attempts; i += 1) {
    if (await pingHealth(port)) return true;
    await sleep(intervalMs);
  }
  return false;
}

// 优先直接进程内 startServer()，跳过 Windows 上对未监听端口 pingHealth 带来的 1-2 秒 TCP 超时等待；
// 仅在端口已被占用（EADDRINUSE）时检查是否为已有 BookBud 服务，或自动改用空闲端口（port: 0）。
async function startLocalService(port) {
  const serverPath = path.join(__dirname, "..", "server.js");
  try {
    const mod = require(serverPath);
    try {
      const instance = await mod.startServer({ port, host: HOST, quiet: true });
      serviceInstance = instance;
      return { url: instance.url, port: instance.port, owned: true, ready: true };
    } catch (err) {
      if (err && err.code === "EADDRINUSE") {
        if (!giftEdition && await pingHealth(port, 400)) {
          return { url: `http://${HOST}:${port}`, port, owned: false, ready: true };
        }
        const instance = await mod.startServer({ port: 0, host: HOST, quiet: true });
        serviceInstance = instance;
        return { url: instance.url, port: instance.port, owned: true, ready: true };
      }
      throw err;
    }
  } catch (error) {
    // 进程内启动失败 → 回退子进程方式
    console.warn("[electron] in-process server failed, falling back to child process:", error && error.message);
  }
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", READING_PORT: String(port) },
    stdio: "ignore",
    windowsHide: true,
  });
  childProcess = child;
  child.on("exit", () => { if (childProcess === child) childProcess = null; });
  return { url: `http://${HOST}:${port}`, port, owned: true, ready: false };
}

async function stopLocalService() {
  if (childProcess) {
    try { childProcess.kill(); } catch { /* ignore */ }
    childProcess = null;
  }
  if (serviceInstance) {
    try { await serviceInstance.close(); } catch { /* ignore */ }
    serviceInstance = null;
  }
}

function createWindow(url) {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1080,
    minHeight: 700,
    backgroundColor: "#f5efe2",
    title: "BookBud · 纸感伴读",
    autoHideMenuBar: true,
    show: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  // 无浏览器地址栏：只保留应用窗口本身，立即展示纸感窗口减少冷启动等待感
  mainWindow.setMenuBarVisibility(false);
  mainWindow.show();
  mainWindow.once("ready-to-show", () => { if (mainWindow) mainWindow.show(); });
  mainWindow.on("closed", () => { mainWindow = null; });
  // 外链（如有）交给系统浏览器，不在应用窗口内导航走丢
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:\/\//i.test(target) && !target.startsWith(url)) shell.openExternal(target);
    return { action: "deny" };
  });
  mainWindow.loadURL(url).catch((error) => {
    console.error("[electron] loadURL failed:", error && error.message);
  });
}

if (gotLock) {
  app.whenReady().then(async () => {
    configureDataDir();
    try {
      const started = await startLocalService(DEFAULT_PORT);
      if (!started.ready) {
        const ready = await waitForHealth(started.port);
        if (!ready) throw new Error(`local service did not become healthy on port ${started.port}`);
      }
      createWindow(`${started.url}/reading/`);
    } catch (error) {
      console.error("[electron] startup failed:", error);
      createWindow(`data:text/html;charset=utf-8,${encodeURIComponent(
        `<html><body style="font-family:sans-serif;padding:40px;background:#f5efe2;color:#3a3328"><h2>BookBud 启动失败</h2><p>${String(error && error.message || error)}</p></body></html>`
      )}`);
    }
  });
}

app.on("window-all-closed", async () => {
  if (quitting) return;
  quitting = true;
  await stopLocalService();
  app.quit();
});

app.on("before-quit", () => {
  quitting = true;
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0 && !quitting) {
    app.whenReady().then(async () => {
      const ready = await waitForHealth(DEFAULT_PORT);
      if (ready) createWindow(`http://${HOST}:${DEFAULT_PORT}/reading/`);
    });
  }
});

process.on("exit", () => {
  if (serviceInstance) {
    try { serviceInstance.close(); } catch { /* ignore */ }
  }
  if (childProcess) {
    try { childProcess.kill(); } catch { /* ignore */ }
  }
});
