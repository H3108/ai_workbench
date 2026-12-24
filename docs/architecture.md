# 架构与代码导航

[项目首页](../README.md) · [开发与验收](development.md)

一个 Bun 服务对应一个工作台实例和一位所有者，可管理多个项目。运行时源码使用 TypeScript，共用协议和任务规则，浏览器脚本由构建流程生成。Codex App Server 管理会话及模型执行，SQLite 持久化账号、机器人、任务中心、调度和提交回执。

工作台登录和模型授权分层处理。实例鉴权决定谁可以访问页面和 API，模型设置决定 Codex 使用的 ChatGPT、API Key 或第三方网关。飞书、钉钉是实例登录和任务入口，当前单实例仍以单所有者为边界。

## 运行架构

```mermaid
flowchart LR
  UI["工作台 / Codex 编程界面"] <-->|HTTP / WS / SSE| WEB["Bun HTTP 与鉴权"]
  WEB --> B["RPC 桥接 / 提交回执"]
  WEB --> O["任务中心 / 监控"]
  B --> T["Codex 任务服务"]
  IM["飞书 / 钉钉"] <--> I["IM 服务"]
  I --> T
  O --> S["自动化调度"]
  S --> T
  T <-->|stdio| A["Codex App Server"]
  A --> E["事件与审批"]
  E --> WEB
  E --> I
  E --> O
  I <--> DB["SQLite"]
  O <--> DB
  B <--> DB
  WEB <-->|终端 WS| P["Node PTY"]
```

## 代码导航

| 职责 | 入口 |
| --- | --- |
| 启动、服务装配、路由 | [server/index.ts](../server/index.ts) |
| 工作台及模型设置 | [public/workbench/](../public/workbench/) · [server/workbench/](../server/workbench/) |
| Codex 页面 | [public/codex/app.ts](../public/codex/app.ts) |
| 公共前端组件 | [public/common/](../public/common/) |
| RPC、事件、项目及调度 | [server/codex/](../server/codex/) |
| 登录、授权与账号 | [server/auth/](../server/auth/) · [server/accounts/](../server/accounts/) |
| 环境读取、实例锁与资源预算 | [server/workbench/environment.ts](../server/workbench/environment.ts) · [server/workbench/instance-lock.ts](../server/workbench/instance-lock.ts) · [server/workbench/resource-limits.ts](../server/workbench/resource-limits.ts) |
| 机器人、连接与队列 | [server/im/](../server/im/) |
| 文件、目录、附件 | [server/workspace/](../server/workspace/) |
| 历史、监控、运行记录 | [server/operations/](../server/operations/) |
| HTTP、实时通信、提交回执、资源 | [server/web/](../server/web/) |
| 代码审查与终端 | [server/review/](../server/review/) · [server/terminal/](../server/terminal/) |
| 协议、数据类型与状态规则 | [shared/](../shared/) |
| 构建、部署与测试 | [scripts/](../scripts/) · [tests/](../tests/) |

实例数据与源码分离。默认状态目录是 `.workbench/`，生产模板使用 `/var/lib/ai-workbench`，其中包含 Codex Home、账号、机器人、调度、提交回执和 SQLite 数据库。附件可放在独立的 `AI_WORKBENCH_ATTACHMENT_DIR`。项目源码、项目工作树和构建产物不应写入状态目录的私有子目录。

### Codex 前端模块

[app.ts](../public/codex/app.ts) 负责应用装配和启动，`index.html` 定义页面结构，`types.ts` 定义前端接口类型。

| 目录 | 职责 |
| --- | --- |
| [core/](../public/codex/core/) | 运行状态、传输、RPC 错误、通用交互逻辑、图标 |
| [composer/](../public/codex/composer/) | 草稿、消息发送、队列、输入补全和附件 |
| [conversation/](../public/codex/conversation/) | 会话列表和历史、消息渲染、事件同步、审批、活动和任务状态 |
| [projects/](../public/codex/projects/) | 项目管理和服务器目录选择 |
| [settings/](../public/codex/settings/) | 常规设置、外观、模型和集成配置 |
| [panels/](../public/codex/panels/) | 终端、浏览器预览、文件预览、代码审查和调度 |
| [styles/](../public/codex/styles/) | 界面基础样式和各组件的样式 |

样式由 [style.css](../public/codex/style.css) 按顺序引入，服务端合并后提供单一的 `/style.css`。组件的基础样式先加载，后续样式实现桌面版交互及主题布局。

应用入口装配各模块，页面事件及窗口交互由 [app-controls.ts](../public/codex/core/app-controls.ts) 注册，Codex 事件由 [notifications.ts](../public/codex/conversation/notifications.ts) 分发。输入框的草稿存储、提交回执和上传队列分别由 [composer-drafts.ts](../public/codex/composer/composer-drafts.ts)、[composer-delivery.ts](../public/codex/composer/composer-delivery.ts) 和 [composer-uploads.ts](../public/codex/composer/composer-uploads.ts) 管理。集成设置页复用同一个编辑器，MCP 配置与 Git、Hooks、工作树操作分别实现在 [mcp-settings.ts](../public/codex/settings/mcp-settings.ts) 和 [workspace-integrations.ts](../public/codex/settings/workspace-integrations.ts)。

模型选择与推理强度由 [models.ts](../public/codex/settings/models.ts) 管理，权限配置、权限列表及执行策略由 [permission-settings.ts](../public/codex/settings/permission-settings.ts) 管理。

### 公共前端组件

[public/common/](../public/common/) 提供工作台和 Codex 共用的登录导航、确认弹窗、表单校验、错误转换、品牌图标、请求标识及类型。国际化逻辑位于 [i18n.ts](../public/common/i18n.ts)，中文词条维护在 [zh-cn.ts](../public/common/i18n/zh-cn.ts)，DOM 文案同步由 [dom.ts](../public/common/i18n/dom.ts) 负责。工作台的设计变量位于 [workbench/styles/](../public/workbench/styles/)，静态资源位于 [assets/](../public/assets/)。

### 页面更新

- [工作台](../public/workbench/workbench.ts) 管理路由、模型连接操作和状态轮询。[模型表单](../public/workbench/model-form.ts) 管理输入项和模型列表，[模型状态](../public/workbench/model-status.ts) 根据连接状态渲染首页、设置与诊断。[桌面连接](../public/workbench/desktop-connection.ts) 管理 SSH 连接弹窗，[账号会话](../public/workbench/account-session.ts) 管理账号菜单、登录状态和退出操作。它们共用 [页面元素与消息助手](../public/workbench/workbench-view.ts)。
- [工作台后端](../server/workbench/service.ts) 协调登录、模型验证和连接状态。[第三方模型网关](../server/workbench/gateway.ts) 管理连接配置、持久化及模型目录缓存，[模型验证](../server/workbench/model-verification.ts) 管理临时验证会话、超时中断和事件识别，[设备码登录](../server/workbench/device-login.ts) 对授权错误进行诊断。
- [任务、自动化和监控](../public/workbench/operations.ts) 在切换页面时停止旧的请求和定时器。
- [侧栏](../public/codex/conversation/thread-sidebar.ts) 支持方向键、Home 和 End 导航。超过 20 条会话的折叠项目首次展开时才创建会话行，刷新时按会话或项目标识恢复键盘焦点。
- [历史查询](../server/operations/queries.ts) 按数据库版本缓存候选路径，每次请求重新检查路径权限。监控页的任务列表 P95 使用最近最多 128 次列表查询，包含搜索和分页，不含网络传输和浏览器渲染时间。样本数和耗时遵循 [HistoryListMetrics](../shared/operations.ts) 契约。
- [机器人设置](../public/workbench/im-settings.ts) 在页面可见时轮询，离开后清空未提交的密钥和绑定指令。按钮状态依据连接和绑定数据判断。
- [插件目录](../server/codex/integrations.ts) 由 Codex 返回。设置页区分没有可读目录、有效目录为空和部分加载失败，刷新时请求重新拉取。

## 任务与数据流

1. HTTP、WebSocket 与 SSE 使用同一实例鉴权。浏览器优先使用 WebSocket，失败后回退 HTTP 请求与 SSE 事件。
2. RPC 桥接校验允许的方法、参数和工作区。Codex 任务服务独立核对模型、目录、线程与轮次。网页、IM 和自动化复用执行器。
3. App Server 通过 stdio 返回响应及事件。事件路由验证线程归属，将任务状态、审批及审查差异同步给各入口。
4. 以 threadId 和 turnId 关联一次执行。任务可能排队、运行、等待审批、取消或进入终态。迟到事件及快照不能重新激活已结束轮次。
5. 浏览器用分页历史和状态读取校准漏掉的通知。提交回执按请求 ID 持久化，连接恢复后查询原结果，避免重复执行。审批答复只作用于当前待处理请求。
6. 自动化事务内领取计划并保存执行记录与下一触发时间。机器人按入队时工作目录执行，缺少可信结果时保留占用并退避核对。

实现入口见 [任务生命周期](../shared/task-lifecycle.ts)、[任务服务](../server/codex/tasks.ts)、[事件路由](../server/codex/events.ts)、[任务适配器](../server/codex/task-runner.ts) 和 [提交回执](../server/web/submissions.ts)。

### 后端业务模块

| 模块 | 职责 |
| --- | --- |
| [Codex 任务入口](../server/codex/tasks.ts) | RPC 许可校验、线程目录与执行权限、任务分发及审查记录 |
| [模型选择](../server/codex/model-provider.ts) | 第三方模型配置、线程服务商核对及推理强度适配 |
| [工作区 RPC](../server/codex/workspace-rpc.ts) | Skills、插件、MCP、Hooks、Git 与附件校验 |
| [会话快照](../server/codex/thread-snapshots.ts) | 合并历史轮次与实时执行记录，生成快照版本 |
| [实时记录读取](../server/codex/live-session-service.ts) · [日志解析](../server/codex/rollout-parser.ts) | 增量读取、缓存和日志事件转换 |
| [机器人服务](../server/im/service.ts) | 消息权限、执行队列、审批、重连和结果投递 |
| [机器人项目范围](../server/im/project-scope.ts) · [聊天指令](../server/im/chat-commands.ts) · [状态视图](../server/im/status.ts) | 项目路径与历史访问、常用指令、工作台状态数据 |
| [机器人存储](../server/im/store.ts) · [数据库迁移](../server/im/store-schema.ts) | SQLite 任务、连接、消息回执及版本迁移 |
| [任务历史](../server/operations/history.ts) · [历史数据库](../server/operations/history-schema.ts) · [状态恢复](../server/operations/history-recovery.ts) | 统一执行记录、取消、断线核对及人工确认 |
| [任务查询](../server/operations/queries.ts) · [会话索引](../server/operations/conversation-index.ts) · [索引搜索](../server/operations/task-search.ts) | 分页、会话分组及关键词查询 |
| [自动化调度](../server/codex/schedules.ts) · [调度规则](../server/operations/schedule-policy.ts) · [监控](../server/operations/monitor.ts) | 计划领取、执行恢复、时间规则及指标缓存 |
| [存储与资源](../server/operations/storage-usage.ts) · [数据库维护](../server/operations/database-maintenance.ts) · [资源限制](../server/workbench/resource-limits.ts) | 磁盘分类、SQLite 维护、缓存回收和并发预算 |
| [账号提供商](../server/accounts/providers/) · [账号服务](../server/accounts/service.ts) | 实例密码、模拟云账号、飞书和钉钉 OAuth 会话 |

### 任务记录的查询路径

[任务页面](../public/workbench/tasks.ts) 和 [分页与恢复](../public/workbench/task-paging.ts) 共用任务接口。列表只加载摘要，展开后按每页 10 轮读取详情。查询层重新核对项目权限，按目录和真实线程标识分组。尚未分配线程的机器人续聊沿用原对话编号。

会话索引只缓存记录标识及分组信息。网页和机器人数据库分别用 SQLite 触发器记录分组版本。新增、删除或更新项目、线程、状态、时间等分组字段会使缓存失效。只改指令或回复时，列表复用分组，重新读取可见正文并更新关键词匹配。查询仍会核对项目权限、筛选条件、时钟回退和归档边界。审批、取消和人工确认仍按单轮执行编号处理。

## 边界与资源

- 实例登录决定访问权限，模型登录决定任务凭据。模型验证状态独立保存。
- 浏览目录、执行目录与历史线程目录由服务端分别校验真实路径。普通无项目新聊天使用独立目录。
- 会话首次读取最近 20 轮，支持游标加载更早记录。文件搜索会取消过期请求，文本预览上限 512 KiB。
- 缓存按容量与时效失效。前台、后台及活动任务使用不同轮询间隔，重连时校准。终端和实时连接具有缓冲限制。
- 实例状态、用户项目和附件应独立于源码及构建目录。路径和 API 契约见 [配置](configuration.md) 与 [运行与部署](operations.md)。

保留模块化单体架构。模块之间通过构造函数注入、共享类型和任务生命周期协作，当前没有引入微服务、Redis 或 PostgreSQL。网页、机器人和调度任务共用 `shared/task-lifecycle.ts` 的状态转换规则，任务列表耗时通过 `/api/metrics` 的 `historyListP95Ms` 观察。后续接入云后台时处理实例身份、访问撤销和项目权限。接入第二个 Agent 时，按实际执行、取消、查询及审批协议提取共同接口，再决定是否需要新的适配器。
