# BookBud · 纸感伴读（成员 B + 成员 C 交付）

基于 `read-along` 二次开发的防剧透伴读 MVP：**防剧透伴读 Agent 后端（成员 B）** + **PC 桌面阅读器 / 动态人物关系图谱 / Electron 桌面壳（成员 C）**。免打包原生前端 + 单 Node 服务 + 离线 ECharts，断网可 100% 演示。

## 一键运行

```bash
npm install          # 安装运行时依赖（echarts / adm-zip / fast-xml-parser / html-to-text）
npm start            # 启动单服务：http://127.0.0.1:18004/reading/
npm run desktop      # Electron 桌面窗口（自动拉起本地服务、等待 /health 后打开无地址栏窗口）
npm run import -- samples/潮汐图书馆.txt --id tide   # 命令行导入书籍（或书架右上角「＋ 导入」）
npm test             # 自动化验收：63 项后端/契约测试 + 37 项 jsdom 前端端到端测试 + Electron 壳冒烟
npm run dist:win     # 打包 Windows 便携版 exe 到 dist/
```

> 无 `LLM_API_KEY` 时自动进入 **Mock 演示模式**：`/api/chat` 与 `/api/highlights` 基于真实 `seq <= cursorSeq` 正文与知识库生成带 `[[ch:X,seq:Y]]` 引用的答复，并完整模拟「未来实体黑名单命中 → 静默重写 → 安全兜底」，**0 外网请求**。配置 Key 后自动切换 Live（可在聊天窗右上角 ⚙ 设置里填写 Base URL / API Key / Model，UI 配置写入 `data/config.json` 并优先于 `.env`）。

## 目录结构

```
server.js                 单 Node 服务：静态资源（/、/reading/、/web/*、/vendor/*）+ 全部 /api/*，导出 startServer()
electron/main.js          Electron 桌面壳（进程内拉起服务 / 子进程回退，/health 就绪后开窗，退出干净关闭）
electron/prepare-data.js  打包运行时把种子数据复制到用户可写目录
lib/store.js              本地 JSON 存储（书库/进度/知识库/聊天/高能缓存/指标/配置）
lib/knowledge.js          知识图谱与伏笔按 cursorSeq 严格过滤 + 未来实体黑名单收集/匹配
lib/harness.js            物理硬门禁 + 恒定 ≤4,000 token 预算组装器（full / no_gate / raw 消融模式）
lib/llm.js                OpenAI 兼容客户端（原生 fetch）+ 双配置来源 + 无 Key 自动 Mock 降级
lib/chat.js               /api/chat 编排 + 非流式整段校验黑名单哨兵（重写/兜底）+ 拦截日志
lib/highlights.js         /api/highlights 单章高能段评（3,500 字切片 + 磁盘缓存 + 严格防剧透）
lib/metrics.js            Token 指标记录、原版 O(P^2) 对比估算、JSON 汇总与 UTF-8 BOM CSV 导出
lib/mock.js               Mock 演示模式的高质量答复 / 无剧透悬念推演 / 安全兜底
lib/personas.js           AI 书友人格卡片库：预置 default / old_bookworm，Markdown 解析 / 导入 / 切换 / 删除
lib/tokens.js             保守 token 估算与截断
lib/epub.js / txt.js / import.js / book.js   书籍解析、导入与按需章节视图
web/reader.html + reader.css + reader.js + graph.js   免打包原生前端（纸感主题 / 认知进度锁 / 分屏面板 / ECharts 图谱）
vendor/echarts.min.js     离线 ECharts（来自 npm echarts，无任何外网 CDN）
data/books/tide/          预置示例书《潮汐图书馆》（5 章 27 段）
data/knowledge/tide/      贴合真实 seq 的 mock 知识库（entities / relations / events）
data/memory/              静态只读 profile.md / soul.md 模板槽位
data/personas/            AI 书友人格卡片：index.json + default.md + old_bookworm.md（缺失时自动初始化）
tests/                    acceptance.test.js（服务端/契约）+ ui.e2e.test.js（jsdom 前端端到端）
```

## 核心接口

| 接口 | 说明 |
|---|---|
| `GET /health` | 健康检查（300ms 内就绪，Electron 启动轮询） |
| `GET /api/books` · `GET /api/book/:id` · `GET /api/book/:id/chapter/:idx` | 书架、manifest、章节正文 |
| `POST /api/beat` | 静默翻页：只更新 `state.json` 的 `furthestSeq` / `lastPos` / `totalReadMs` / `pushedRanges`，**0 Token、无外部推送** |
| `GET /api/knowledge/:bookId?cursorSeq=N` | 严格按 `seq <= cursorSeq` 过滤实体/版本化档案/关系边/伏笔；未到 `resolvedSeq` 时物理剔除 `revealText`；**不泄露未解锁实体名/别名** |
| `POST /api/chat` | 防剧透多轮问答。入参 `{ bookId, message, cursorSeq?, currentSeq?, ablationMode?, persist? }`，返回 `{ ok, reply, citations, cursorSeq, ablationMode, mode, usage, budget, spoilerShield, messageId }` |
| `GET /api/chat/:bookId` · `DELETE /api/chat/:bookId` | 读取 / 清空本地聊天记录 |
| `POST /api/annotations/:bookId/:annoId/ai-reply` | 批注聊天：AI 书友针对「划词原文 + 该条批注上下文」回复一条防剧透评论（复用 `seq <= cursorSeq` 硬门禁 + 未来实体黑名单哨兵 + 当前激活人格），持久化为 `author: "ai"` 评论 |
| `POST /api/highlights` | 单章高能段评（首次扫描，二次同章命中缓存 `cached: true`，0 Token） |
| `GET /api/llm-config` · `POST /api/llm-config` | 脱敏读取 / 保存 LLM 配置（UI 配置优先于 `.env`，无 Key 自动 Mock） |
| `GET /api/personas` · `POST /api/personas/import` · `POST /api/personas/activate` · `DELETE /api/personas/:id` | AI 书友人格：预置 default / old_bookworm、导入 Markdown 卡片（自动解析名称/简介并默认激活）、一键切换、删除自定义人格（内置人格不可删，返回 400） |
| `GET /api/metrics/tokens?format=json\|csv` | 汇总统计 + 明细；CSV 带 UTF-8 BOM 与标准表头 |
| `GET /api/metrics/interceptions` | 黑名单拦截日志查询（成员 D 排查用） |
| `POST /api/annotations` · `GET /api/annotations/:id` · `POST /api/annotations/:id/:annoId/comment` | 双色划线批注与回复 |
| `GET/POST/DELETE /api/bookmarks` | 书签增删查 |
| `POST /api/import?filename=...` | 上传导入 EPUB / TXT |

### 消融模式（供成员 D）

- `ablationMode: "full"`（默认）：`seq <= cursorSeq` 物理硬门禁 + `<= 4,000` tokens 恒定预算 + 未来实体黑名单哨兵；
- `ablationMode: "no_gate"`：无进度截断的全文关键词 RAG（可命中后文），不启用哨兵；
- `ablationMode: "raw"`：裸大模型直接问答，不注入书籍门禁上下文，不启用哨兵。

### `spoilerShield` 字段（仅后端响应与日志可见，前端 UI 绝不渲染任何拦截徽章）

```json
{ "intercepted": true, "matchedEntities": [{"entityId":"ent_child","entityName":"孩子","matchedTerm":"孩子"}],
  "rewriteAttempted": true, "rewritten": true, "fallbackUsed": false }
```

命中时自动触发 1 次「无剧透悬念推演」重写；重写仍命中则降级安全兜底；每次拦截追加写入 `data/metrics/spoiler_interceptions.jsonl`。

## 配置（`.env.example` → `.env`，或桌面端 ⚙ 设置）

```ini
LLM_API_KEY=            # 留空 = Mock 演示模式
LLM_BASE_URL=https://api.deepseek.com/v1
LLM_MODEL=deepseek-chat
READING_PORT=18004
BOOKBUD_FORCE_MOCK=0
```

通用 OpenAI 兼容端点：DeepSeek / 通义千问 / 硅基流动 / OpenRouter / Gemini 兼容端点均可（`{baseUrl}/chat/completions`）。

## 前端特性（成员 C）

- **「设置」弹窗（原「主题」）**：三套护眼主题（暖宣纸默认 / 羊皮纸 / 深墨灰）、阅读模式（分页 / 竖直滚动）、字号、行距，本地记忆；中文宋体栈与 1.95 行距、2em 首行缩进的纸感排版。
- **顶部功能栏仅归属左侧阅读区**：`.reader-top` 位于 `.reader-main` 内部（`position: absolute; top: 0; left: 0; right: 0; z-index: 12`），宽度只覆盖左侧阅读区，绝不越界遮挡右侧 `.side-panel`（「人物关系图谱」「🎭 人格」「⚙ 设置」不受影响）；`.reader-viewport` 顶部留白加大到 62px（分页 / 竖直模式一致）。
- **顶部与底部功能栏显隐逻辑统一**：监听 `.reader-main` 的 `mousemove`——鼠标靠近阅读区顶部热区（相对 `.reader-main` 顶部 `<= 42px`）、悬停 `.reader-top` 或拖动 `#cursor-slider` 显示顶栏（`.reader.top-open`）；靠近底部热区（距 `.reader-main` 底部 `<= 56px`）或悬停 `.rbar` 显示底栏（`.reader.bottom-hover`）；移出热区且未点击锁定时延迟约 `320ms` 自动收起。点击阅读区中间区域统一 `toggleBar()` 切换 `.reader.bar-open`（顶栏与底栏同时显示 / 同时隐藏）。
- **顶部「AI 阅读进度」简洁进度条**：`AI 阅读进度` + 滑块 + 百分比，完整章节/段落/`seq` 收敛到 `title` 悬浮提示；自动跟随模式隐藏「恢复同步」，手动拖动后显示 `已锁定` 标记与醒目的「恢复同步」——**只刷新右侧图谱/伏笔、问答 `cursorSeq` 与高能荧光笔划可见性，不跳转左侧正文**。
- **AI 回复去机械前缀**：Mock 与 Prompt 均要求先给出书友自己的思考、观点与拆解（结合当前激活人格口吻），再自然穿插简短引用与 `[[ch:X,seq:Y]]` 胶囊作论据；彻底移除「我把范围限定在我们已经读到的部分：」等机械前缀。
- **网易云音乐风格「回到当前进度」定位按钮**：点击聊天引用胶囊或图谱人物「首次出场原文」跳转离开当前位置时记录 `R.returnPos`，左侧阅读区右下角浮现圆形纸感准星按钮 `#return-pos-btn`（hover 提示「回到刚才读到的位置」）；点击一键平滑跳回原章节与页码/滚动位置并自动隐藏；用户手动切回原位置或退出阅读器时自动清理。
- **拟人聊天节奏（2–3 秒）**：/api/chat 与批注 `/ai-reply` 发送后保留自然延迟，但等待期间**安静无任何「正在输入」占位气泡/文案**，时间到直接弹出书友回复；`targetDelay = 2000 + Math.random() * 1000` ms，若后端提前返回则 `await` 补足剩余时间再展示回复，真实 LLM 耗时超过则不额外等待。自动化测试可设置 `window.__BOOKBUD_FAST_CHAT__ = true` 将延迟降为 0ms。
- **自动后台高能段评**：切换章节静默调用 `/api/highlights`（本地缓存防重复）；仅对 `seq <= cursorSeq` 的命中段渲染荧光笔划；点击后弹出轻量短评浮层，用 **3 格斜切进度格**（`data-level=1|2|3` 分别点亮 1/2/3 格）替代 `Lv.x` 文本徽章，浮层不再重复摘录原句；**只弹浮层，不联动聊天窗**。鼠标移入 `.hl-mark`（约 100ms 防抖）直接弹出 `#hl-pop`，移入浮层保持打开、移出约 240ms 自动收起；随评文案可选可复制（`user-select: text`）并带小巧「复制」按钮。
- **人工批注浮层 `#anno-pop` + 批注聊天**：鼠标移入 `.seg` / `.bub` 直接弹出批注卡片（引文 + 全部评论记录），点击锁定、点击外部或 `Esc` 关闭；引文与评论均可选中复制并带「复制」按钮；卡片内嵌批注风格聊天区（同款纸感圆角卡片 + 单行输入框 + 发送 + 「同时问书友」勾选）——先 `POST /api/annotations/:bookId/:annoId/comment` 保存人工回复，再按勾选调用 `ai-reply` 让书友针对划词原文与批注上下文回应（同样 2–3 秒延迟、遵守 `seq <= cursorSeq`、前端绝不渲染拦截徽章）。
- **默认自由划选正文 + 右键菜单**：正文区域默认 `user-select: text`，拖选后右键弹出纸感菜单「复制 / 批注」（复制优先 `navigator.clipboard` 并回退 `execCommand`；批注走原有批注弹层并保存到 `/api/annotations`）。
- **`Esc` 分层处理**：先关弹窗 / 批注弹层 / 批注浮层 / 高能浮层 / 右键菜单 → 再关底栏 → 无弹层时返回书架。
- **折叠/展开右侧面板不再错版**：同步隐藏/恢复 `#side-resizer`，等 DOM 宽度完成重排后记录当前段落并 `relayout()` 重新计算列宽与分页。
- **右侧分屏面板（可折叠、可拖宽）**：
  - Tab 1 **AI 书友伴读窗**：多轮问答、发送/加载态、清空对话、⚙ LLM 配置弹窗（查看 Live/Mock 状态）；`[[ch:X,seq:Y]]` 解析为可点击暖光引用胶囊，点击左侧平滑跳章并高亮段落；**不渲染任何防剧透拦截徽章**；
  - 右侧面板顶部 **🎭 人格** 按钮打开人格弹窗：展示人格卡片列表（名称、简介、内置/自定义、「使用中」标记、一键切换、自定义可删除），支持选择 `.md` / `.txt` 文件或直接粘贴 Markdown 卡片文本导入并启用，聊天栏底部同时显示当前人格名称；打开时 `Esc` 优先关闭弹窗；
  - Tab 2 **动态人物关系图谱**：离线 ECharts Graph 随 `cursorSeq` 平滑增减已解锁节点与有效关系边；点击节点展示人物档案卡（姓名/别名/阵营/`currentSummary`/「首次出场原文」跳转）；下方可折叠「当前伏笔列表」（未揭晓仅 `clueText` + 「未揭晓」标签；达到 `resolvedSeq` 后金色高亮 `revealText` + 「已回收」标签）。
- 保留书架、EPUB/TXT 导入、分页阅读、双色划线批注、书签、目录。

## 验收证据

- `npm test`：**后端/契约 66 项 + 前端 jsdom 端到端 45 项 + Electron 壳冒烟，全部通过（0 失败）**；
- 已知限制：当前构建机沙箱禁止 Chrome/Electron 二进制下载（`ELECTRON_SKIP_BINARY_DOWNLOAD=1`），`npm run dist:win` 的 build 配置已就绪但 `.exe` 需在可联网机器上执行 `npm install` 后运行。
