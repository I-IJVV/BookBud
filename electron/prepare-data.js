// 打包运行时的数据目录准备（纯 Node，无 electron 依赖，便于自动化测试）：
// 便携版首次运行时，把随包附带的预置种子（books / knowledge / memory）复制到可写的用户数据目录，
// 避免写入只读的 app.asar / 安装目录；已存在的文件不覆盖（保留用户进度）。
const fs = require("fs");
const path = require("path");

const SEED_SUBDIRS = ["books", "knowledge", "memory", "personas"];
const RUNTIME_SUBDIRS = ["metrics", "chat", "highlights", "annotations", "bookmarks"];

function copyMissing(srcDir, dstDir) {
  if (!fs.existsSync(srcDir)) return 0;
  let copied = 0;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copied += copyMissing(src, dst);
    } else if (!fs.existsSync(dst)) {
      fs.copyFileSync(src, dst);
      copied += 1;
    }
  }
  return copied;
}

// seedsDir: 随包附带的只读种子目录（如 process.resourcesPath/data）
// userDataDir: 可写的用户数据目录（如 app.getPath("userData")/data）
function prepareDataDir(seedsDir, userDataDir) {
  fs.mkdirSync(userDataDir, { recursive: true });
  let copied = 0;
  for (const sub of SEED_SUBDIRS) copied += copyMissing(path.join(seedsDir, sub), path.join(userDataDir, sub));
  // 只接收随书发布的缓存，不能从 extraction 根目录带入模型设置。
  const presets = path.join(seedsDir, "presets");
  if (fs.existsSync(presets)) for (const entry of fs.readdirSync(presets, {withFileTypes:true})) {
    const id = entry.name;
    if (!entry.isDirectory() || !/^[\w-]+$/.test(id) || !fs.existsSync(path.join(userDataDir,"books",id,"manifest.json"))) continue;
    const target = path.join(userDataDir,"extraction",id);
    if (!fs.existsSync(path.join(target,"job.json"))) {
      const src = path.join(presets,id,"extraction");
      const job = path.join(src,"job.json");
      if (fs.existsSync(job)) {
        const {generation} = JSON.parse(fs.readFileSync(job,"utf8"));
        if (/^[\w-]+$/.test(generation) && fs.existsSync(path.join(src,generation))) {
          copied += copyMissing(path.join(src,generation),path.join(target,generation));
          fs.copyFileSync(job,path.join(target,"job.json"));
          copied++;
        }
      }
    }
    copied += copyMissing(path.join(presets,id,"highlights"),path.join(userDataDir,"highlights",id));
  }
  for (const sub of RUNTIME_SUBDIRS) fs.mkdirSync(path.join(userDataDir, sub), { recursive: true });
  // 打包运行时也保证 personas 目录存在（即使旧安装目录缺种子，首次读取时会由 lib/personas.js 自动补齐内置人格）
  fs.mkdirSync(path.join(userDataDir, "personas"), { recursive: true });
  return { dataDir: userDataDir, copied };
}

module.exports = { prepareDataDir, copyMissing, SEED_SUBDIRS, RUNTIME_SUBDIRS };
