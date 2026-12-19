# 知识库引擎交接

本版将 novel2graph 的逐章抽取、导入和合并流程移植到 Electron 自带的 Node.js。书籍由 BookBud 导入，唯一进度坐标是正文的段落 seq。目录位置按 1 起算，素材中的 index 与磁盘章节编号按 0 起算。

## 使用与样例

从主设置打开知识库管理。知识库与伴读共用 lib/llm.js 的一套模型配置；首次开启云解析或使用其他 AI 功能时通过 /api/consent 确认云端上传协议，协议绑定 baseUrl，服务地址变更或清空密钥后自动失效。服务需兼容 /chat/completions 和 JSON 对象输出。默认记录服务的 usage，缺失时按文本长度估算。金额统一按每百万输入 2 元、输出 8 元的示例单价折算，不读取供应商账单。凭据保存在本机 data/config.json 的明文配置中，请勿分享整个数据目录。

原交付中的《剑来》内部样例单独保存在 private/剑来-45章.json，未提交 Git，不随安装包分发。先导入对应原书（bb28ed18a），再在知识库设置中导入 JSON。导入前确认版本，替换后旧任务停止跟读。45 份 raw 对应目录索引 2 至 46，前两项补空，状态显示已处理 47 项。此文件包含原著细节，阅读前请避免打开查看。其他书可导出各自的 v5 JSON，格式为 {version,bookId,raw,edits}。导入接受从索引 0、1、2 开始的连续 raw 数组封装为 {raw}。导入前校验索引与已有标题。旧 entities/relations/events 已经丢失时间线，不能逆向恢复，须使用逐章 raw。

## 任务与数据

server.js 将 POST /api/builder 交给 lib/builder.js 的 handle。jobs 列出已有任务，status 返回指定书状态和目标估计。start 和 resume 需要 consent 为 true，并且全局上传协议已通过。随读模式由 plan(j, m, cursorSeq) 计算：从已确认进度之后按完整段落最多累计 2,000 字，可跨章但不拆分段落；单段本身超过 2,000 字时不会自动预取该段。auto 仅对已开启 follow 的正常任务生效，传入新的 cursorSeq，跳跃超过处理位置时拒绝；单次追加不足 800 字且新增预取达到 500 字时视为跳读，避免反复触发计费。pause 与 cancel 中止网络请求，cancel 额外关闭跟读。恢复时保留已完成段落，未完成的一段可能再次产生费用。重启遇到 running 或 queued 状态统一改为 paused，不主动弹窗。进程内只处理一本书，候选书排队。correct 从指定 cursorSeq 修正实体显示名。export 与 import 用于主动备份与恢复。

每次请求发送当前尚未解析的完整段落窗口（已读内容补齐到当前进度，向前最多预取进度之后 2,000 字），以及最多 8 个未解决伏笔的摘要；窗口可以跨章，剩余内容会在后续请求继续发送。增量文件位于 extraction/<bookId>/<generation>/<part>.json，包含原始抽取和按段落窗口生成的 delta；job.json 记录 parts、throughSeq 与 targetSeq。先落盘当前窗口，再原子替换 job.json 中的进度。导入先构造新一代，再切换指针，旧代不会自动回收。窗口超过模型上下文或服务不支持 JSON 时会暂停并记录错误，用户可换模型后继续。任务失败、关闭或取消不能保证供应商停止计费。旧 config 独立的 extraction/model.json 已不再读取。

## 阅读快照

lib/builder-graph.js 的 delta 在原文定位实体。project 只合并当前进度允许的称呼。新版 identities 需同一原文证据包含两个称呼，旧 aliases 仅自动识别特定自报姓名句。未经证实的指代保持独立，因此同一人可能暂有重复节点。名字首次出现与身份揭晓可能相隔多章。关系缺少同时含称呼和标签的引文时推迟至章末，变更时关闭旧区间。事件与伏笔分开，回收需事件明确关联未决伏笔 ID。含未证实名称的整条摘要或事件会被暂扣。此策略可能漏掉真实事件，同名歧义和模型推断仍需人工校核。

snapshot(bookId,cursorSeq) 返回仅供后端的快照，futureNames 只用于黑名单，前端仅通过 lib/knowledge.js 取数据。导出文件包含完整未来内容，请勿用于问答上下文。阅读快照本地合并不调用模型，内存缓存最多三本书的章节增量。长书每次快照仍需遍历已构建的记录。

## 验证

执行 node tests/builder.test.js 与 node tests/builder-window.test.js。脚本在临时目录中模拟云端返回，检查身份揭晓前后、关系变更、伏笔回收、提前姓名抑制、排队、重启暂停、恢复、取消、导出、2,000 字预取窗口、跨章增量与上传协议，不消耗模型费用。
