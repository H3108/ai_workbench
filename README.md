# 云开发工作台

面向单所有者、多项目的 AI 开发工作台。通过浏览器使用服务器上的 Codex、项目文件与终端，查看任务进度、管理计划和机器人连接。

浏览器连接工作台，Bun 服务在部署机器上调用 Codex CLI 的 App Server。TypeScript 前后端共享接口类型，SQLite 存储任务与计划。文件、终端和模型凭据都属于所连接的实例。

工作台登录保护实例访问，模型设置决定 Codex 使用的模型凭据。两者相互独立，飞书和钉钉登录属于实例账号集成。当前实现是模块化单体，适合单实例、单所有者和多项目部署。

## 快速启动

安装 Bun 1.4.x、Node.js、Git 和 Codex CLI，确保均可从 PATH 调用。Codex CLI 需要提供与项目兼容的 App Server 接口，验收环境使用过 0.177.4。

```sh
bun install --frozen-lockfile
bun run start
```

打开 [本地工作台](http://127.0.0.1:7878/)，完成模型设置与连接验证，再打开 Codex。可选择许可范围内的已有项目，也可直接开始独立对话。Linux 服务模板内部监听 8787 端口，Windows 模拟 VPS 通过 18787 和 18887 提供测试入口，详见[运行与部署](docs/operations.md)。

## 项目文档

| 文档 | 内容 |
| --- | --- |
| [架构与代码导航](docs/architecture.md) | 模块、通信、状态与数据流 |
| [配置与使用](docs/configuration.md) | 模型、登录、项目、SSH、机器人 |
| [运行与部署](docs/operations.md) | 任务、监控、自动化、VPS、备份 |
| [开发与验收](docs/development.md) | 开发命令、测试及维护流程 |
| [设计规范](docs/DESIGN.md) | 工作台与 Codex 的视觉和交互标准 |

## 开发与测试

```sh
bun run check
bun run check:docs
bun run test:unit
bun run build
bun run test:desktop --built
```

| 用途 | 命令 | 说明 |
| --- | --- | --- |
| 日常使用 | `bun run start` | 默认监听 127.0.0.1:7878。本机未配置凭据时可以直接访问 |
| 开发调试 | `bun run dev` | 监听源码改动，前端构建到 dist/dev/，适合临时开发实例 |
| 演示登录 | `bun run start:demo` | 仅适用于 127.0.0.1 且未配置密码、令牌和公网地址的本机实例 |

日常启动和演示启动使用默认 7878 端口。需要同时运行多个实例时，必须分别设置 PORT、AI_WORKBENCH_STATE_DIR、AI_WORKBENCH_ATTACHMENT_DIR 和模型状态目录，避免数据混用或同一个机器人应用重复接收消息。

## 目录导航

| 路径 | 职责 |
| --- | --- |
| [public/workbench/](public/workbench/) · [public/codex/](public/codex/) | 工作台管理界面与编程界面 |
| [server/](server/) · [shared/](shared/) | Bun 服务、领域模块与前后端契约 |
| [tests/](tests/) | unit 单测、integration 集成、e2e 场景、support 公共测试工具 |
| [scripts/](scripts/) · [docs/](docs/) | 构建、运维脚本与项目文档 |

配置模板见 [.env.example](.env.example)。默认实例数据位于 `.workbench/`，附件位于 `tmp/`。构建产物 `dist/` 与测试证据 `.artifacts/` 可重新生成，实例数据、附件、Codex Home 和凭据必须单独保护。

## 许可证

本项目采用 [MIT 许可证](LICENSE)。
