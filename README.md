# BookBud v5

面向 Windows x64 的本地阅读器。支持 TXT、EPUB，使用 Electron、Node.js 和离线 ECharts。发布包仅预置《潮汐图书馆》。旧版与新版使用不同的用户数据目录。

- [使用说明](docs/使用说明.md)
- [开发交接](docs/开发交接.md)
- [知识库引擎](docs/engine.md)
- [验收结果](docs/测试报告.md)

开发环境使用 Node 22 或 24。运行 npm ci 后执行 npm run desktop。npm start 仅启动本地服务，默认地址 http://127.0.0.1:18005/reading/ 。运行 npm test 检查 v4 基线功能，v5 新增检查见开发交接。

Windows 构建使用 npm run dist:win:zip。私有书籍、原始抽取、凭据和运行记录请保留在本机。
