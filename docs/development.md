# 开发与验收

[项目首页](../README.md) · [架构](architecture.md) · [设计规范](DESIGN.md)

## 开发与构建

在根目录安装依赖并执行开发命令。开发模式监听前端及后端变更，普通启动使用 bun run start。

| 命令 | 用途 |
| --- | --- |
| bun run dev | 本地开发，前端产物位于 dist/dev/ |
| bun run check | 前后端 TypeScript 严格检查、资源清单和构建检查 |
| bun run build | 生成 dist/server.js、app.bundle.js、auth-bootstrap.js、workbench.js、按需加载的代码块及其清单、terminal-worker.js |
| bun run test:unit | 单元测试 |
| bun run test:integration | 隔离真实 App Server 与本机模拟模型 |
| bun run test:desktop --built | 构建版桌面、工作台、插件、日常对话及响应式回归，包含固定项目与无项目模式 |
| bun run test:multi-project | 多项目、目录边界及独立对话 |
| bun run test:accounts | 登录与账号集成 |
| bun run test:vps:preview | 本机模拟 VPS 的登录、管理页面、模型入口和退出 |
| bun run test:workbench / bun run test:im | 模型配置或机器人单测 |

浏览器测试使用 Playwright，通过 PLAYWRIGHT_EXECUTABLE_PATH 指定浏览器，也可安装 Chromium。截图与日志保存在 .artifacts/。

### 推荐回归顺序

从源码目录执行以下命令可以完成一轮本地基线回归。`test:desktop --built` 会先生成最新的 `dist/`，再创建隔离实例，避免新 HTML 和旧脚本混用。它不会占用日常 7878 服务。

```sh
bun run check:docs
bun run check
bun run test:unit
bun run test:integration
bun run test:desktop --built
```

需要验证模拟 VPS 时，按[运维说明](operations.md)部署已验收提交的源码快照，再执行 `bun run test:vps:preview --require-model`。预览会检查登录前和退出后的指标访问限制、已登录时的任务列表 P95、插件刷新和模型就绪状态，不提交模型任务。

## 开发规范

- 前后端 TypeScript 严格检查，共享模块保持平台无关。外部 JSON 先验证再使用，新增 RPC 同步检查允许列表、目录边界、状态及错误码。
- 入口组装业务模块，依赖和回调沿现有边界传递。复用任务生命周期、权限校验及 HTTP 响应处理。
- 异步请求校验当前对象及版本，防止旧结果覆盖新状态。写入操作使用可恢复的回执或幂等编号，结果不明时先查询。
- 新增页面资源同步更新静态白名单和构建清单。独立浏览器模块的导入使用 .js 后缀。
- 按 [设计规范](DESIGN.md) 维护浅深主题、文案、键盘、响应式与状态反馈。跨页面同类问题优先修改共用组件。
- 实例状态、凭据、附件和测试产物放在源码之外。保留已有用户改动，测试用临时项目、独立状态及本机模拟模型。

## 定向回归

先完成 check、build 和 test:unit，再运行影响范围对应的场景。

| 范围 | tests/e2e/ 文件 |
| --- | --- |
| 发送、停止、队列、异常回执 | composer-submit-state.e2e.mjs、composer-queue.e2e.mjs、audit-regressions.e2e.mjs |
| 模型、项目、登录 | custom-model-selection.e2e.mjs、multi-project.e2e.mjs、password-login.e2e.mjs、workbench-ui.e2e.mjs |
| 运行页面与服务恢复 | operations.e2e.mjs、schedule-restart.e2e.mjs、feishu-task.e2e.mjs |
| 工具与文件 | goal-mcp.e2e.mjs、file-download.e2e.mjs、terminal-native.e2e.mjs |

优先运行下表中的隔离场景。测试自动分配本机端口并使用临时状态目录。构建版场景先运行 `bun run build`。

| 目的 | 命令 |
| --- | --- |
| 任务筛选、分页、计划和监控 | `bun tests/e2e/operations.e2e.mjs --built` |
| 无项目输入、移动触控和已登记项目布局 | `bun tests/e2e/project-modes.e2e.mjs --built`，使用隔离实例和模拟模型自动准备对话 |
| 飞书模拟收发和重启续聊 | `bun tests/e2e/feishu-task.e2e.mjs --built` |
| 热更新 | `bun tests/e2e/dev-watch.e2e.mjs`，在临时源码副本里修改文件 |
| 文档链接、运行命令与配置模板 | `bun run check:docs` |

`bun run test:browser` 和 `bun run test:e2e` 由 [test-suite.ts](../scripts/test-suite.ts) 管理，其中部分场景使用外部实例，可能提交任务或写入文件。通过 `AI_WORKBENCH_TEST_URL` 指定专用测试实例。未设置该变量或其旧名称时，套件会停止，避免误用日常工作台。只做本地桌面回归时使用 `bun run test:desktop --built`，无需预先启动服务。

默认 e2e 中的 `approval-e2e` 需要测试模型返回真实工具调用。纯文本模拟模型无法生成审批请求，因此这一个场景不能以纯文本 fixture 判定失败。审批批准和拒绝应使用支持工具调用的独立 fixture 单独验证，并在验收证据中记录模型类型。真实模型、飞书和钉钉测试不得使用日常实例或真实凭据。

查询性能基准使用 `bun run test:performance`。它会在临时数据库中测量 5 万条历史记录、1 万和 10 万条任务的首次列表、重复列表、深分页和搜索耗时。资源限制及重启恢复结合监控、连接计数和临时数据库验证。

执行 `bun tests/e2e/wan-performance.e2e.mjs --built` 模拟 180ms 延迟及 5Mbps 下载带宽，检查首屏、重复访问的实际传输量、压缩、快照缓存、WebSocket/SSE 事件订阅和恢复、终端续接、公式按需加载、缩略图及单文件和文件夹续传。需先构建，测试使用独立实例和本机模拟模型。

设置 `AI_WORKBENCH_MEMORY_LIMIT_MB=1024` 可在同一场景核对低内存资源配置、缓存预算和 RPC 指标。测试还覆盖长命令输出按需展开、大差异逐批渲染和折叠后的 DOM 释放。

`tests/unit/performance-sync.test.ts` 验证聊天列表差异更新、并发读取复用及关键事件恢复。`tests/unit/file-search.test.ts` 验证超过原 5000 项限制的文件搜索。目录浏览每页最多 500 项，默认 200 项；搜索索引扫描最多 150000 项。

`bun tests/integration/workspace-volume.ts` 创建隔离的 10 万文件目录，测量冷、热文件搜索。`bun tests/integration/soak.mjs 259200` 使用独立实例及模拟模型执行 72 小时持续测试，兼有 Codex 子进程崩溃和工作台重启恢复验证，每分钟输出指标并生成 24 小时检查记录。短时冒烟测试可将秒数设为 75。资源配置环境变量可模拟 1 核 1 GiB、2 核 2 GiB 档位，实际资源上限需在对应 Linux 实例验证。

### Linux 实例验收

运行 `bun run test:vps:preview` 可在本机 18787 端口检查模拟 VPS 的登录、页面导航和退出。模型就绪时还会检查插件列表和刷新结果。使用 `--require-model` 可让模型未就绪时的检查返回非零退出码。使用 `--password` 时通过临时进程环境变量 `WORKBENCH_TEST_PASSWORD` 传入实例密码。该测试不提交模型任务。

集成测试、桌面、运营页面、飞书任务与调度恢复共用 [waitForAppServer](../tests/support/app-server.ts) 等待测试服务启动。该检查仅确认 HTTP 和 Codex 进程就绪。

1. 对同一份源码执行 `bun run check:docs`、`bun run check`、`bun run build` 和 `bun run test:unit`。需要行覆盖数据时执行 `bun test --coverage --coverage-reporter=lcov --coverage-dir=.artifacts/coverage ./tests/unit`。报告只包含测试进程加载并统计的文件。终端子进程及浏览器需另做功能验证。
2. 在测试机连续运行三次 `bun run test:integration`，记录每次 HTTP 和 Codex 都就绪的耗时。冷启动单独等待最多 60 秒。超时先区分进程退出、HTTP 未监听和 Codex 未就绪，保留业务操作各自的超时时间。
3. 对本地模拟 VPS 的直连和代理入口并发运行 `node tests/e2e/vps.e2e.mjs 300`。通过测试进程环境注入临时的 `WORKBENCH_TEST_PASSWORD`，结束后移除。检查请求失败数、P95、重启次数以及终端和长连接是否释放。短时压力测试无法代替长时间稳定性验证。
4. 用独立状态目录和模拟模型运行浏览器回归。核对配置页的模型和推理强度与输入框同步，测试浏览器地址校验、登录切换与退出。API Key 模式访问个人资料或用量时应返回通用设置，ChatGPT 账号分支用模拟数据验证展示。真实 OAuth 回调和模型调用单独记录。

测试证据统一保存到 `.artifacts/qa/`，包括运行命令、源码版本或快照校验值、日志、截图和失败复现步骤。测试开始前记录 `git status --short` 与 HEAD，测试结束后再次记录，避免覆盖其他开发会话的未提交改动。测试只使用临时状态目录和临时工作区。
