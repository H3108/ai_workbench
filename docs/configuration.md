# 配置与使用

[项目首页](../README.md) · [运行与部署](operations.md)

## 模型连接

进入「模型设置」，选择 ChatGPT 账号、OpenAI API Key 或第三方 API，保存后点击「验证模型连接」。成功后打开 Codex，失败时查看「连接诊断」。这是模型凭据配置，与工作台实例登录相互独立。

- ChatGPT 设备码登录需在账号或组织安全设置中启用设备授权。[认证说明](https://developers.openai.com/codex/auth/)
- 第三方 API 填写兼容 Responses API 的 Base URL（如 https://api.example.com/v1）和 API Key，点击「获取模型列表」选择默认模型，也可手动输入模型 ID 和附加模型。
- 连接验证会发起一次模型请求。更换接口、模型或凭据后可新建对话使用新配置。

## 环境变量

复制 [.env.example](../.env.example) 为 .env 或设置环境变量。

| 变量 | 用途 |
| --- | --- |
| HOST / PORT | 本机默认 127.0.0.1:7878。Linux systemd 模板内部使用 127.0.0.1:8787，代理入口可使用其他端口 |
| AI_WORKBENCH_PASSWORD | 实例密码，公网及外部账号集成至少 12 字符 |
| AI_WORKBENCH_ACCESS_TOKEN | 可选实例访问令牌 |
| AI_WORKBENCH_HEALTH_TOKEN | 可选健康检查令牌。携带 `Authorization: Bearer <令牌>` 访问 `/api/healthz`，适合外部监控。未配置时仍可使用实例登录或本机回环访问。 |
| AI_WORKBENCH_STATE_DIR | 实例数据目录，默认 .workbench/ |
| AI_WORKBENCH_CODEX_HOME | 可选 Codex 状态目录，默认实例目录下的 codex/ |
| AI_WORKBENCH_PROJECT_DIR | 可选默认项目绝对路径，留空启用无项目模式 |
| AI_WORKBENCH_PROJECT_ROOTS | 可选已有项目根目录，Linux 用冒号、Windows 用分号分隔 |
| AI_WORKBENCH_ATTACHMENT_DIR | 附件持久目录，默认应用下的 tmp/ |
| AI_WORKBENCH_WATCH_FRONTEND | 开发脚本自动设为 1，启用前端热更新。常规部署留空。 |
| AI_WORKBENCH_SSH_TARGET / AI_WORKBENCH_SSH_PORT | 桌面连接目标与端口，SSH 默认 22 |
| AI_WORKBENCH_PUBLIC_ORIGIN | 公网 HTTPS 工作台地址，用于账号回调与机器人链接 |
| AI_WORKBENCH_MOCK_CLOUD | 本地模拟云账号，设为 1 时使用回环地址且留空公网地址，并配置实例密码或令牌 |
| AI_WORKBENCH_MOCK_CLOUD_LAN_ORIGIN | 模拟 VPS 的局域网 HTTP 地址。启用模拟云账号后，可通过本机反向代理使用演示账号登录此地址。 |
| AI_WORKBENCH_PAUSED_BOTS | 在当前实例暂停接收的机器人平台，使用 `feishu,dingtalk` 逗号分隔 |
| AI_WORKBENCH_NODE | 可选终端 Worker 的 Node.js 可执行文件 |
| AI_WORKBENCH_BROWSER_EXECUTABLE | 可选服务器 Chromium 或 Chrome 可执行文件的绝对路径，未设置时自动检查已安装浏览器 |
| AI_WORKBENCH_COMPUTER_DISPLAY | 可选 Linux X11 桌面显示地址，例如 `:99`，需要 `xdotool` 和 ImageMagick `import` |
| AI_WORKBENCH_BROWSER_ALLOWED_ORIGINS | 可选浏览器域名白名单，使用空格、分号或逗号分隔完整 origin |
| AI_WORKBENCH_BROWSER_MAX_SESSIONS / AI_WORKBENCH_RUNTIME_TIMEOUT_MS | 浏览器会话上限和单次运行超时，默认 4 个会话、90 秒 |
| AI_WORKBENCH_MEMORY_LIMIT_MB | 可选内存资源配置（MiB）。默认根据物理内存及 Linux cgroup 上限自动确定，用于调整 RPC、终端数量、缓存及缩略图并发。 |
| AI_WORKBENCH_CPU_LIMIT | 可选 CPU 核数资源配置，默认读取可用核心及 Linux cgroup CPU 配额，进一步约束 RPC 与缩略图并发。 |
| AI_WORKBENCH_NTFY_TOPIC / AI_WORKBENCH_NTFY_URL | 可选任务完成通知主题及服务地址 |

新部署使用 `AI_WORKBENCH_` 前缀。密码、访问令牌、终端 Node 路径和 ntfy 设置兼容旧的 `CODEX_WEBUI_` 前缀，详见[环境变量读取](../server/workbench/environment.ts)。迁移时按表核对其余变量。

项目根目录示例可以写成 `AI_WORKBENCH_PROJECT_ROOTS=/srv/repos:/home/vps/projects`。网页 Codex 的项目选择器会读取这些根目录，项目页中的 Project roots 会显示当前允许的目录。修改环境变量后需要重启服务，新的目录才会进入选择器。

本机回环地址允许免密访问的条件由 [实例鉴权](../server/auth/routes.ts) 决定。公网部署必须设置至少 12 个字符的实例密码，或设置访问令牌，并通过 HTTPS 反向代理使用专用低权限服务账号。`AI_WORKBENCH_PUBLIC_ORIGIN` 必须是以 `/` 结尾的 HTTPS origin。

## 项目与桌面连接

- 普通实例的新聊天默认无项目，首次执行时创建独立工作目录。已配置固定项目的实例使用该项目，从项目入口创建会话时关联所选项目。
- 可打开已有文件夹、新建项目和添加源目录，第一个源目录用于新会话。移除项目保留源文件。
- 支持公开 GitHub、GitLab.com、Gitee、Bitbucket.org HTTPS 仓库克隆。私有仓库可先在服务器使用已授权 Git 客户端克隆。
- 项目目录必须存在且在许可范围内，建议将代码目录和实例数据分开，例如 /srv/repos 与 /var/lib/ai-workbench。服务校验真实路径和目录链接，不会把 Linux `/` 作为可浏览的默认项目根目录。
- 未配置 `AI_WORKBENCH_PROJECT_ROOTS` 时，服务只提供默认项目、服务用户 home、开发源码目录和实例 `projects/` 等受控根目录。需要从 VPS 选择其他位置时，显式配置绝对路径白名单，Linux 使用冒号分隔，Windows 使用分号分隔。
- 设置 SSH 目标后，工作台桌面客户端弹框展示连接信息。需要共享 Codex 会话时，使服务与 SSH 客户端使用同一 Codex Home。[Codex SSH](https://developers.openai.com/codex/remote-connections/) · [Claude Desktop SSH](https://code.claude.com/docs/en/desktop-ssh)

终端启动目录受工作区校验，运行权限属于服务账号。终端 Worker 只继承必要的系统和 Shell 环境变量，项目环境可通过 Shell 单独配置。

## 浏览器与电脑操作

- 浏览器 Agent 使用服务器上的独立 Chromium 会话。可导航、查看网页结构和截图、点击、输入、滚动、切换标签页及关闭会话。网页预览仍可直接打开站点。
- 浏览器 Agent 仅接受 HTTP 和 HTTPS 地址，并拦截常见云元数据地址，避免把服务器凭据暴露给模型。需要访问内部开发服务时仍可使用受控的本机或内网地址。
- 电脑操作支持已配置的 Linux X11 桌面，允许截图、点击、输入、按键和滚动。VPS 可为服务账号配置专用 Xvfb 或其他 X11 会话。
- 新建 Codex 会话时自动注册可用的操作工具。执行操作前，在聊天中选择允许或拒绝。浏览器画面在右侧 Browser 面板的 Agent 浏览器模式查看，电脑截图在会话摘要的电脑操作区域查看。
- 浏览器运行环境缺失或桌面无法连接时，界面显示不可用。已有会话需要新建会话才能加载新增的动态工具。浏览器会话在空闲 15 分钟后释放，服务重启会关闭运行环境中的会话。
- 运行操作元数据保存在实例的 `runtime.sqlite`，页面刷新后可恢复最近 50 条操作记录。截图保留在运行时内存中，服务重启后需要重新执行操作生成新截图。

## 实例登录

实例账号与模型凭据各自管理。生产或公司测试实例使用实例密码登录，绑定第三方账号后也可以使用飞书或钉钉登录。云账号按钮只用于本机模拟云账号，不代表真实 ChatGPT 订阅授权。

1. 配置 HTTPS 地址及密码后，从右上角头像打开「第三方登录设置」。
2. 在飞书或钉钉开放平台创建自建应用，登记弹窗展示的回调地址，发布并授权所有者使用。
3. 填写飞书 App ID、App Secret 或钉钉 Client ID、Client Secret，再发起授权并绑定所有者。之后可在登录页直接使用绑定账号。
4. 解除绑定会撤销该账号会话，移除应用同时清理应用配置。退出登录撤销当前会话及相关实时连接，同源标签页回到登录页。

[飞书开放平台](https://open.feishu.cn/app) · [钉钉开放平台](https://open-dev.dingtalk.com/)

本地演示使用 `bun run start:demo`。未配置密码、令牌、公网地址时，开发模式也可启用演示账号。可用 `AI_WORKBENCH_MOCK_CLOUD=0` 关闭。显式启用模拟云账号时仍需配置实例密码或访问令牌，且只能监听回环地址。真实飞书和钉钉 OAuth 需要可从浏览器访问的 HTTPS 回调，模拟云账号不会替代这一步。

## 机器人集成

同一个飞书应用只让一个工作台建立长连接。多台同时连接可能分流消息，导致绑定指令进入其他实例。可以在不负责接收的实例设置 `AI_WORKBENCH_PAUSED_BOTS=feishu` 并重启，保留机器人凭据、绑定和记录。多个平台用逗号分隔。恢复前先暂停另一台的同一机器人，再移除本机配置并重启。Windows 开发机可以将此项写入 `.env.local`，不要同步到模拟 VPS。模拟 VPS 是当前飞书接收端，Windows 实例保持暂停。

1. 模型验证通过后进入「机器人集成」，填写机器人应用凭据。飞书启用长连接并订阅 im.message.receive_v1，钉钉启用 Stream 模式，授予接收和发送消息权限。
2. 连接成功后生成绑定指令，在 10 分钟内将最新的整条指令私聊发送给机器人，收到「已绑定所有者」后再发送「帮助」验证。重新生成会使旧指令失效。将机器人加入群，按管理群聊弹框的指令 @ 机器人，再确认群绑定。
3. 在私聊或已绑定群提交任务。群内需 @ 机器人。普通消息创建新对话，可选登记项目，留空使用独立目录。配置固定默认项目时使用该项目。
4. 结果及审批提示返回原聊天，任务可在工作台任务记录查找。配置公网地址后可提供对话链接。

| 指令 | 用途 |
| --- | --- |
| 帮助 | 查看可用命令 |
| 查看 #12.2 / 取消 #12.2 | 查询或取消对话 #12 的第 2 轮任务 |
| 继续 #12 请补充测试 | 沿用原对话和目录。也可写 `继续 #12.2 请补充测试` |
| 项目 | 查看当前执行目录及可用项目 |
| 切换项目 完整路径 / 切换项目 无项目 | 修改后续任务目录 |
| 批准 审批码 / 拒绝 审批码 | 普通命令审批 |
| 回答 审批码 答案 | 简单非保密提问 |
| 获取文件 项目内路径 | 获取需登录的下载链接 |
| 订阅通知 / 取消订阅 | 自动化结果及服务状态订阅 |
| 确认已结束 #12.2 | 连续核对失败时，确认对话 #12 的第 2 轮实际结束后解除队列阻塞 |

「最近对话」按最近活动展示 5 个对话，展开可查每个对话最近 10 轮。对话编号沿用首次任务编号，每轮使用 `对话 #12 · 第 2 轮` 展示。发送 `继续 #12 补充测试` 或 `继续 #12.2 补充测试` 都会接着该对话执行，查询和取消使用 `查看 #12.2` 或 `取消 #12.2`。后台仍为每轮保留独立任务记录，完整记录可从「查看全部对话」进入。

确认已结束只解除占用，不能终止实际进程。复杂审批和表单在原 Codex 对话处理。入队任务保留当时的执行目录。私聊图片和文件单个最大 25 MiB，平台需要资源读取授权。语音消息需转换为文字。

[飞书消息接收](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive) · [钉钉 Stream](https://open-dingtalk.github.io/developerpedia/docs/learn/stream/overview/)

## 数据位置与附件

实例目录包含 Codex 状态、模型配置、账号和机器人数据库、调度库、提交回执、附件生命周期数据库以及 projects/ 和 standalone/。附件可单独配置持久目录。

单次上传及本地图片上限为 25 MiB，普通文件下载上限 512 MiB。草稿附件默认保留 7 天，移除后保留 1 天，活跃草稿会续期。服务定期回收过期草稿，已提交与历史附件保留。实例状态、外部项目和附件备份见 [运行与部署](operations.md#备份与恢复)。
