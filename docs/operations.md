# 运行与部署

[项目首页](../README.md) · [配置与使用](configuration.md)

## 当前环境入口

| 环境 | 地址 | 作用 |
| --- | --- | --- |
| Windows 本地源码 | [http://127.0.0.1:7878](http://127.0.0.1:7878/) | 日常开发和本地功能验证 |
| 模拟 VPS 直连 | [http://127.0.0.1:18787](http://127.0.0.1:18787/) | Debian 虚拟机、systemd、Nginx 和 Linux 原生依赖验收 |
| 模拟 VPS 局域网代理 | [http://192.168.11.31:18887](http://192.168.11.31:18887/) | 同网段浏览器访问模拟公网入口，地址随宿主机局域网 IP 变化 |
| Linux 服务模板内部 | `127.0.0.1:8787` | systemd 服务监听地址，只应由反向代理访问 |

18787 和 18887 由 `D:\work\ai_workbench-vps\vps.ps1` 管理，并指向同一个模拟 VPS 实例。公司服务器用于正式测试，Windows 模拟 VPS 用于发布前 Linux 验证。云项目接入、镜像打包和正式发布属于后续阶段，不应把测试机数据制作进镜像。

## 任务记录

在 /tasks 按来源、状态、项目、描述和时间筛选。默认显示近 90 天和全部未结束任务，历史归档保留旧记录。同一项目的同一 Codex 对话只显示一行，按最近活动排序。搜索会匹配指令和任务记录中已保存的回复摘要。机器人消息使用 `对话 #1 · 第 2 轮` 展示，输入 `#1` 或 `对话 #1` 查找整段对话，输入 `#1.2` 查找指定轮次，输入 `任务 #2` 仍可精确定位旧式后台任务编号。多个对话同时命中时直接列出，每个对话显示最近的匹配片段。展开时定位到最近命中的一页，每页 10 轮，可翻看当前筛选范围内的上下文。取消和人工确认只影响选中的那一轮。运行状态按执行次数统计。

任务列表按今天、昨天、近 7 天和更早分组。快捷筛选和计数以对话的最近一轮为准，状态下拉框筛选各轮执行。每页可显示 20、50 或 100 个对话。打开对话后使用浏览器返回，可恢复原筛选、页码、展开记录和滚动位置。

服务端使用 SQLite FTS5 三元组索引搜索较长的关键词，短词使用子串匹配。运行 `bun tests/integration/task-volume.ts` 在临时数据库测试 1 万和 10 万条执行记录。

取消后等待 Codex 确认。连续三次核对失败时，先在原会话确认执行已结束，再使用「确认已结束」解除占用。此操作不能终止进程。待审批或输入的任务先处理请求。旧版缺少项目归属的任务保留并隔离，切换项目后原队列仍绑定入队目录。

## 运行状态

/monitoring 显示整机 CPU、内存、数据盘、任务及连接状态。页面可见时每 5 秒刷新，服务每分钟记录采样，保存 7 天。近 1 小时、24 小时、7 天分别按分钟、10 分钟、小时聚合。Codex 已连接指 App Server 可通信，模型状态另行显示。

## 自动化

1. 在 /automation 新建计划，填写允许范围内的项目、描述、时间及周期。
2. 默认只读、暂停、每日上限 24 次、超时 30 分钟。模型 ID 留空使用默认模型。时区使用创建时浏览器时区。
3. 可立即执行一次再启用。关闭浏览器后继续调度。暂停阻止后续触发，停止当前执行从任务记录操作。删除计划保留历史。
4. 服务重启后到期计划自动检查模型，连续三次验证失败后需手动核对。错过多个周期只补一次，手动执行不改变未来计划时间。
5. 同时只启动一个自动化，目标项目存在活动任务时等待。执行记录与下一次调度时间在事务中保存，提交结果不确定时先核对原执行。

保存重试使用同一 requestId 和参数。计划 ID、对话和轮次必须匹配，不能从其他执行推断取消结果。

## 接口

| 接口 | 用途 |
| --- | --- |
| GET /api/tasks | 分页筛选任务，支持 range、source、status、cwd、q、offset、scheduleId。默认按执行返回，`view=conversations` 按对话分页，`limit` 指定每页数量，`after` 或 `before` 指定相邻页边界执行 ID。`summary=1` 仅返回摘要，重复传入 `expand=<对话首轮执行 ID>` 加载指定对话。`turnOffset.<最新执行 ID>` 指定对话内偏移量 |
| GET /api/tasks/{id} | 执行记录 |
| POST /api/tasks/{id}/cancel 或 /resolve | 请求取消或人工确认结束 |
| GET /api/monitoring?hours=24 | 1、24、168 小时趋势 |
| GET /api/automation | 计划及就绪状态 |
| POST /api/automation | add、set-enabled、run、resolve、remove |
| GET /api/health、GET /api/metrics | 服务健康、运行时间、内存、连接、队列与重启指标 |

详见 [共享类型](../shared/operations.ts) 和 [路由](../server/operations/routes.ts)。

## Linux VPS 部署

需要 Bun、Node.js、Git 和 Codex CLI。请在目标 Linux 环境安装依赖，以匹配 node-pty 与 sharp 的原生模块。

```sh
bun install --frozen-lockfile
bun run build
bun dist/server.js
```

构建版需要 dist/、public/、依赖和包配置。部署示例见 [systemd 服务](../scripts/linux/ai-workbench.service)、[Nginx 代理](../scripts/linux/ai-workbench.nginx)。

### 可选浏览器与虚拟桌面

Debian VPS 的部署脚本会安装 Chromium 和专用 X11 桌面依赖。浏览器工具只需 Chromium。电脑操作需要正在运行的桌面显示、xdotool、wmctrl 和 ImageMagick。

```sh
sudo apt-get install --no-install-recommends chromium xvfb xauth xdotool imagemagick openbox wmctrl xterm
sudo install -D -m 755 scripts/linux/desktop-runtime.sh /usr/local/libexec/ai-workbench-desktop.sh
sudo install -m 644 scripts/linux/ai-workbench-desktop.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now ai-workbench-desktop
```

在 `/etc/ai-workbench/service.env` 设置 `AI_WORKBENCH_COMPUTER_DISPLAY=:99` 和 `XAUTHORITY=/run/ai-workbench-desktop/Xauthority`，然后重启 AI Workbench。虚拟桌面使用与工作台相同的服务账号，X11 仅监听本机套接字，认证文件只允许该账号读取。

| 路径 | 用途 |
| --- | --- |
| /opt/ai-workbench/current | 应用发布目录 |
| /var/lib/ai-workbench | 实例状态 |
| /var/lib/ai-workbench/attachments | 持久附件 |
| /etc/ai-workbench/service.env | 服务环境文件 |

模板监听 127.0.0.1:8787，由反向代理保留 Host、转发 WebSocket、关闭 SSE 缓冲。仓库中的 Nginx 模板是 HTTP 代理配置，生产环境需要在外层配置 HTTPS，并将 `AI_WORKBENCH_PUBLIC_ORIGIN` 设置为最终 HTTPS 地址。主服务异常退出后 systemd 重启，Codex 子进程失败由 Bun 退避恢复。

部署时整体发布 dist/，包括代码块清单、压缩资源及 `compressed-assets.json`。构建生成 Brotli/Gzip 浏览器脚本，其他资源按需异步压缩。增量构建保留最多 24 个旧版代码块供打开的网页使用。HTML、认证状态和业务 API 即时读取。Nginx 模板复用到 Bun 的连接，对 SSE 保持无缓冲，对文件上传关闭请求缓冲。正式域名的 HTTPS 入口建议启用 HTTP/2。

Codex 聊天列表按版本增量更新，并复用短时间内相同的读取。断线恢复时补发最近最多 256 条关键状态事件（2 MiB 预算），再通过聊天快照核对结果。后台标签页降低轮询频率，无活动会话的后台标签页可在另一可见标签页已连接时释放连接。

超过 1 MiB 的单文件及文件夹附件按 1 MiB 分块上传。重试前查询服务器已保存的偏移，文件夹校验清单后分段写入磁盘。HTTPS 环境下，在同一浏览器标签页重新选择同一文件或文件夹也能继续上传。未完成的上传会逐步清理，附件大小上限为 25 MiB。服务器使用 Sharp 生成最大边长 640 px 的图片缩略图，限制缓存和并发，打开预览时获取原图。

浏览器终端断线后保留原进程 120 秒，支持输出回放和重新连接。服务端最多保留 16 个终端会话，每个会话的回放缓冲最多 256 Ki 个 UTF-16 字符。登录会话失效、主动切换目录或超出保留时间会释放对应进程。

`/api/metrics` 提供最近 256 次非 SSE HTTP 响应处理耗时的 P95、请求/失败/中断计数、已知 Content-Length 的累计响应体字节量、WebSocket 建立次数、心跳超时数和最近一次往返延迟。实时事件数据量统计压缩前的广播负载，首次回复耗时统计轮次开始至首个文本增量。终端续接次数和工作台进程内存峰值可在运行状态页面查看。累计计数随服务重启归零。

资源配置按有效内存分为 1.5 GiB 及以下、3 GiB 及以下、更高三个档位。RPC 常规并发上限分别为 8、16、32，并根据可用 CPU 核数降低并发，等待队列上限为 32、64、128。提交消息与停止任务各有一次额外并发及独立等待队列，审批响应预留 stdin 缓冲容量。终端上限分别为 4、8、16。内存使用率达到 85% 时主动释放可重建缓存，回收间隔至少一分钟。运行状态显示有效 CPU 和内存、缓存回收、RPC 积压及磁盘分类占用。磁盘分类按五分钟异步采样并标注部分统计，文件日志占用包含应用日志目录。实际模型进程与任务消耗取决于工作负载。

SQLite 持久库启用 WAL 和 FULL 同步。每小时由独立进程尝试被动 checkpoint、查询规划优化及有限的增量空间回收。已有数据库可继续复用空闲页，新创建数据库支持增量回收。超过 30 天的成功或结果不明回执释放详细响应，保留编号、状态与指纹，以维持去重。服务关闭时停止接收新请求及调度，等待已收到的回执保存后关闭数据库，最长等待十秒。

```sh
sudo systemctl status ai-workbench
sudo journalctl -u ai-workbench --since '30 minutes ago'
sudo systemctl reset-failed ai-workbench
sudo systemctl restart ai-workbench
```

发布前核对活跃任务和计划，准备已验证版本及备份。发布包应包含 `dist/`、`public/`、锁文件和生产所需依赖，不包含 `.workbench/`、`.env`、Codex Home、附件或项目工作树。发布后依次检查 `/api/health`、登录与退出、模型状态、插件目录、WS/SSE、终端、当前项目和机器人状态。单实例切换可能短暂停服。

监控使用 `/api/healthz`。它始终要求实例鉴权，或要求 `AI_WORKBENCH_HEALTH_TOKEN` 对应的 Bearer 令牌。建议只把健康检查令牌配置给监控系统，不把令牌写入 URL。未配置令牌时，systemd 本机探针可以使用实例访问令牌访问该接口。

## 从 Windows 开发到公司服务器正式测试

所有产品修改都在 `D:\work\ai_workbench` 完成。模拟 VPS 只接收源码快照，在 Linux 使用锁定依赖并跳过第三方生命周期脚本，然后显式构建 `node-pty` 原生终端模块。Windows 上的模型授权、工作区、数据库和依赖目录不随代码上传。

1. 本地运行 `bun run check:docs`、`bun run check`、`bun run build`、`bun run test:unit`，按修改范围补充回归。
2. 在项目目录运行 `..\ai_workbench-vps\vps.ps1 start`。更新时，用 `git archive` 将已验收的提交导出到全新的空目录。确认目录内没有凭据、运行数据或项目文件后，将该目录的绝对路径赋给 `$snapshot`，执行 `..\ai_workbench-vps\vps.ps1 deploy -Source $snapshot`。省略 `-Source` 会读取开发工作区，可能带上其他会话未完成的代码。部署后按下表验证入口。
3. 验收后记录源码提交或快照校验值。公司服务器用于正式测试。使用同一份已验收源码和锁文件，按上方 Linux 模板配置 HTTPS、真实登录、独立模型凭据和备份。保持 `AI_WORKBENCH_MOCK_CLOUD=0`，不要复制模拟机服务配置和演示数据。部署后重新验证登录、模型、项目目录、任务、终端、插件和机器人连接。

正式测试通过后，后续再规划云项目集成、VPS 镜像打包与发布。测试机的账号、密钥、会话、项目文件及数据库不得进入镜像。

### 演示入口与验收

| 环境 | 地址 | 验证命令 |
| --- | --- | --- |
| Windows 本机演示 | [7878](http://127.0.0.1:7878/) | `bun run test:vps:preview --local --require-model` |
| 模拟 VPS 直连 | [18787](http://127.0.0.1:18787/) | `bun run test:vps:preview --require-model` |
| 局域网代理 | 宿主机私有 IPv4 和 18887 端口 | `bun run test:vps:preview --lan=<本机局域网 IPv4> --require-model` |

直连通过 SSH 转发到模拟机。局域网和直连共用同一个模拟实例。回环代理 `127.0.0.1:18887` 使用实例密码，局域网入口使用受限的模拟云账号。为局域网入口配置 `AI_WORKBENCH_MOCK_CLOUD_LAN_ORIGIN` 后，预填演示账号可直接登录。仅在可信网络开放，按需限制防火墙来源，公司测试环境关闭此项。局域网验收脚本仅在测试浏览器内直连，还需从同网段其他设备核对跨设备访问。

### 插件目录为空

在模型已就绪的模拟机上运行 `bun run test:vps:preview --require-model`，检查插件首屏和刷新后的列表。列表刷新成功只说明 Codex 可以读取目录，不能据此判断远端下载成功。

如果列表为空，先确认服务用户对实例的 `CODEX_HOME` 有读写权限。检查其 `.tmp/plugins.sha` 和 `.tmp/plugins/.agents/plugins/` 下的清单，以及 Codex 日志中的 `codex_core_plugins` 同步结果。GitHub 首页可访问时，仓库拉取仍可能超时，归档接口也可能限流。网络恢复后让 Codex 重新同步。需要离线恢复时，先核对目标版本与可信缓存版本、传输校验值及清单，避免复制整个 Codex 用户目录或覆盖已有插件。

## 备份与恢复

[SQLite 定时备份](../scripts/linux/ai-workbench-backup.timer) 每天北京时间 11:15–11:20 执行，保留最近 7 次成功快照。备份包括 IM、调度、账号、请求回执及附件生命周期数据库（存在时），分别校验数据库与 SHA-256。

```sh
sudo systemctl start ai-workbench-backup.service
sudo systemctl show ai-workbench-backup.service -p Result -p ConditionResult
systemctl list-timers ai-workbench-backup.timer
```

确认 Result=success、ConditionResult=yes。数据库快照位于 /var/backups/ai-workbench，在新目录进行恢复演练。

```sh
cd /opt/ai-workbench/current
snapshot=$(sudo find /var/backups/ai-workbench -mindepth 1 -maxdepth 1 -type d -name 'awb-[0-9]*' | sort | tail -1)
test -n "$snapshot" || exit 1
sudo /usr/local/bin/bun scripts/backup.ts verify "$snapshot"
sudo /usr/local/bin/bun scripts/backup.ts restore "$snapshot" /var/lib/ai-workbench/recovery-check
```

完整实例备份包含状态目录、凭据、Codex 会话、项目和环境文件。外部项目、Codex Home 或附件需附加绝对路径，工作树同时包含主仓库。先核对任务已结束并停止服务及外部写入。

```sh
(
  set -e
  cd /opt/ai-workbench/current
  sudo systemctl stop ai-workbench
  trap 'sudo systemctl start ai-workbench' EXIT
  sudo /usr/local/bin/bun scripts/backup.ts instance-backup \
    /var/lib/ai-workbench /var/backups/ai-workbench /etc/ai-workbench/service.env
)
```

将 snapshot 设为完整实例备份命令输出的快照路径，再进行校验和演练。

```sh
sudo /usr/local/bin/bun scripts/backup.ts instance-verify "$snapshot"
sudo /usr/local/bin/bun scripts/backup.ts instance-restore "$snapshot" /var/lib/ai-workbench-recovery-check
```

恢复拒绝覆盖已有目录。正式切换前停止主服务及备份定时器，保留现有数据库及 WAL 回退副本，核对路径、应用版本、账号撤销状态、IM 队列和计划，避免旧快照重放已执行任务。完整备份含敏感数据，应加密异地保存。

[备份脚本](../scripts/backup.ts)
