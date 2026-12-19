# BookBud v5 交接文档（给主窗口）

更新时间：2026-12-20  
工作区：`C:\Users\i-ijv\Desktop\Study\projects\BookBud`  
分支：`v5`  
最新代码提交：`3b68b0c`（其后为测试报告与本文档的 docs 提交，HEAD 以 `git log` 为准）  
远端状态：本地提交，尚未 push。

## 一、本轮用户需求与结果

用户反馈：
1. 右侧「批注 → 书友」点击缓存的书友随评不能正确跳到评论位置/弹不出短评浮层。
2. 十几页才一处评论，要求恢复与队友合并前 v4 (`016e97c`) 的随评效果。

已完成：
- **整章随评扫描与整章缓存恢复**：`requestHighlights()` 重新以 `cursorSeq:maxSeq()` 请求整章；`lib/highlights.js` 按整章切片生成并缓存（`until` 写章末），旧版只扫章首的残缺缓存（`until < 章末`）会被忽略并整章重扫。恢复后每章最多 3 条整章精选随评，随正文进度逐段显示。
- **点击书友随评跳转修复**：去掉旧 `unlockSeq` 阻挡；`openFriendHighlight()` 先把被点中的随评写入所在章节并立即跳页/滚动，后台扫描回来后仍保留该条（同段同位置优先点击目标）；`refreshAnnos()` 校验当前书 id；`renderAnnoPane()` 重建列表时保留 `scrollTop`。
- **竖直滚动模式浮层修复**：点击随评后的跳转使用 `behavior:"instant"`，并用 `R.suppressHlScrollHide` 在 600ms 内阻止 scroll 监听和 `refreshCursorDependents()` 把浮层关掉；保护期内若目标已滚出已读范围（`hlPopSeq > cursorSeq`/锚点消失）立即关闭。
- **云端授权边界**：`/api/highlights` 只接受显式 `allowCloud:true`（默认禁止上传）；前端按 `window.BBManager ? Boolean(window.BBManager.allowed()) : true` 传入，其中 `allowed()` 表示全局协议已同意且当前书已启用 AI。未同意协议或当前书未启用 AI 时，使用完整本地 `mockScanChapter()` 整章生成并缓存，不上传正文、不弹窗。Chat / ai-reply / builder 仍保留原云端协议门禁。用户若希望得到 DeepSeek 写的随评，需要先在本书使用一次 AI 并同意协议，之后重新打开章节会重扫 Live 缓存。
- **同章防剧透**：扫描提示词禁止剧透该 seq 及同章后文；新增 `filterSafeHighlights()`，在生成写缓存、缓存读入（过滤旧缓存时重写）、接口返回、批注页 `listCachedHighlights()` 四处统一按每条随评自身 seq 做未来称呼黑名单过滤。
- **前序已完成改动（78f3678 及之前）**：右侧图谱面板滑条（顶部功能栏滑条已删）、图谱底部右侧当前章节、角色卡移除总览/一度/二度关系与关系变化且背景 `var(--panel)`、批注页合并书友随评等。

## 二、涉及文件

- `lib/highlights.js`：整章扫描/缓存兼容、旧残缺缓存重扫、统一安全过滤、Live 失败整章 Mock 兜底、允许云端判断。
- `server.js`：`/api/highlights` 透传 `allowCloud: body.allowCloud === true`；移除 highlights 的直接 403 门禁（改由 llm/highlights 层控制）。
- `web/reader.js`：`requestHighlights`、`openFriendHighlight`、`jumpToSeq`/`gotoSeqPage`/`showChapter` instant 选项、滚动浮层保护、`refreshCursorDependents` 保护、`refreshAnnos` 跨书校验、`renderAnnoPane` 滚动保持、`allowCloud` 传参。
- `web/reader.html` / `web/reader.css` / `web/atlas.js` / `web/atlas.css`：滑块迁移、顶部功能栏清理、角色卡精简与背景。
- `tests/acceptance.test.js`、`tests/ui.e2e.test.js`、`tests/atlas.electron.js`：新增整章/残缺缓存重扫、安全过滤一致性、allowCloud 默认禁止、滚动浮层保护与关闭、旧 unlockSeq 回归等用例。
- `docs/使用说明.md`、`docs/开发交接.md`、`docs/测试报告.md`：已同步更新。

## 三、验证结果

- `node tests/acceptance.test.js`：**83/83 通过**
- `node tests/ui.e2e.test.js`：**53/53 通过**
- `node tests/builder.test.js`：通过
- `node tests/builder-window.test.js`：通过
- `node tests/manager.test.js`：通过
- `node tests/manager.integration.test.js`：通过
- `node tests/electron.smoke.test.js`：通过
- 真实 Electron 图谱测试 `tests/atlas.electron.js`：PASS（含展开/滑条实时图谱/进度上限/底部章节/人物卡精简/背景同侧栏/批注页等）
- 用户真实 AppData 的临时只读副本 + Mock 实测（未修改用户数据）：
  - 点击旧缓存 `hl_1_3_15_58`，约 77ms 打开 `#hl-pop` `seq 3`，跳转到《序章》第 1/15 页并保留目标荧光笔；
  - 触发 scroll 事件、等待后台整章扫描返回后浮层仍保持打开；
  - 旧残缺缓存 `ch_1.json` 被整章重扫，写入 `mode:"mock", until:129, count:3`（原 until=12）。
- 最终打包版独立启动 smoke：`/health` 返回 `ok:true, version:5.0.0, mode:offline`。

### Codex 复核

已通过 Orca 主窗口 Codex 会话做只读代码审查，共三轮：
1. 第一轮指出整章剧透、按书授权回归、滚动浮层消失、后台合并/刷新竞态等，均已修复。
2. 第二轮指出批注列表绕过安全过滤、保护期内进度刷新仍会关浮层、allowCloud 默认允许，均已修复并补测试。
3. 第三轮指出保护期内进度回退且锚点消失时未关浮层，已由 `3b68b0c` 修复；Codex 最终回复：**“复核通过，可以交接。”**

## 四、交付物

- 最终可执行目录：`dist/v5-final/win-unpacked/BookBud V5.exe`
- 最新 Windows ZIP：`dist/v5/BookBud-v5-Windows-x64.zip`（99,556,317 字节，SHA-256 `E4E9B8264EA9B8EE3FCCF07C4C72AD6F2D2D2DFA706B57462A1610491734D0DF`，解压后 236,605,614 字节）
- 桌面临时交付：`C:\Users\i-ijv\Desktop\BookBud-v5-Windows-x64\`（已覆盖为最终版）及 `C:\Users\i-ijv\Desktop\BookBud-v5-Windows-x64.zip`
- 源码包：`dist/v5/BookBud-v5-source.zip`（更新到 HEAD 后生成）
- 旧 `dist/v5/win-unpacked`、`dist/v5-latest`、`dist/v5-current`、`dist/v5-release` 因 app.asar 被 Harness 进程占用未覆盖，均是历史构建，不要当作最新版。
- 用户真实数据目录 `C:\Users\i-ijv\AppData\Roaming\bookbud-v5\data` 未被修改；新桌面版启动后会按其实际数据继续运行。

## 五、备注 / 后续

- 用户当前数据没有 `consent.json`，因此本版打开章节时随评会先用本地 Mock 整章生成；若用户要 Live 模型随评，需在本书主动使用 AI 并同意上传协议（或在设置/知识库授权）后重开章节。若产品上希望自动随评也弹协议或自动启用本书，需要和用户确认，不要擅自放宽按书授权。
- 构建/测试期间有旧版 `app.asar` 文件句柄被 Harness 进程占用，故最终输出在 `dist/v5-final`；确认无程序占用后可清理历史构建目录。
- 代码当前未 push 远端；主窗口如需发布，请先复核 git 状态再 push。
