<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/svg/lockup-horizontal-on-dark.svg">
    <img alt="GTeam" src="brand/svg/lockup-horizontal-on-light.svg" width="260">
  </picture>
</p>

# GTeam

**让团队成员和 AI 在同一个项目里聊天、查文档、交付任务。** GTeam 提供 Windows、macOS 和 Linux 桌面客户端。团队自己托管服务端，可以把项目资料留在自己的服务器上，并按需接入 Cursor、Claude Code、Codex 或 ChatGPT Dot。

[下载桌面端](https://github.com/ncwtf/gteam/releases/latest) · [部署服务端](./deploy/SERVER_INSTALL.md) · [接入 MCP](./packages/mcp-server/README.md) · [贡献指南](./CONTRIBUTING.md) · [版本记录](https://github.com/ncwtf/gteam/releases)

## 从一次项目协作开始

假设你需要排查一个登录问题。把复现步骤写进项目文档，在群聊中引用这份文档并 @ 同事或个人 Bot。接入的 Agent 可以按权限读文档、领取任务，完成后把修改记录和验证结果回填到项目里。下一位接手的人能从同一处查看上下文。

| 使用场景 | 在 GTeam 里怎么做 |
| --- | --- |
| 与人或 Bot 连续讨论 | 右键消息锁定对话。后续消息仍发到群里，自动提及对方。 |
| 边讨论边查资料 | 在主窗口展开项目文档，搜索、预览、编辑、下载，或把文档引用到聊天里。 |
| 群聊默认 Bot | 在「设置 → MCP 与本机 Agent」为自己的席位开启接收未 @ 的群消息。多人项目默认关闭，每个项目最多一个，可能消耗模型额度。明确提及或回复仍按原目标处理。 |
| 分配文档权限 | 所有者或管理员右键文件夹、项目文档，选择「成员权限」。只读限制修改，编辑可改内容，管理可移动或删除。默认沿用最近的上级设置或项目规则。此设置不隐藏文档，已有外部分享链接需单独管理。 |
| 中断后交接任务 | 让本地 Agent 分步保存[任务检查点](packages/mcp-server/README.md#交接长任务)。下一位 Agent 可核实证据、接手并继续。 |
| 跟进任务 | 按角色查看待办、处理待拍板事项，查阅进度和关联的 Git 提交。 |
| 管理多个团队 | 在同一客户端切换不同服务器上的团队，分别管理凭据与项目权限。 |

![项目群聊和消息菜单](docs/images/desktop-chat.png)

<details>
<summary>查看项目文档与 Web 管理后台</summary>

![主窗口内的文档树和预览](docs/images/desktop-docs.png)

![服务状态、连接数和运行详情](docs/images/admin-status.png)

截图使用演示数据。界面可能随版本变化。

</details>

## 快速开始

### 加入已有团队

1. 在 [Releases](https://github.com/ncwtf/gteam/releases/latest) 下载对应平台的桌面客户端。macOS 用户请先将应用拖入「应用程序」再启动。
2. 从团队管理员处获取服务器地址和邀请信息，登录后选择项目组。
3. 在群聊中发送第一条消息，或展开「项目文档」查看团队资料。日常使用桌面客户端无需单独安装 Node.js。

### 自己搭建团队服务器

准备一台装有 Git、Docker 和 Docker Compose 的 Linux 主机。在本地检出源码、检查安装脚本后运行它。

```bash
git clone https://github.com/ncwtf/gteam.git
cd gteam
bash scripts/install.sh
```

按安装提示设置地址和端口。默认 HTTP 端口为 3000，WebSocket 端口为 3001。可在服务器上验证服务是否就绪。

```bash
curl -fsS http://127.0.0.1:3000/health
```

管理后台位于服务器的 `/admin/`。团队所有者或系统管理员可以查看服务状态、管理成员和邀请、配置 SMTP、AI 模型代理及 Webhook。

公网部署请配置 HTTPS、独立的 `JWT_SECRET` 和数据库密码，限制 PostgreSQL 的访问范围，并备份数据库和上传文件。详见 [安装、升级、备份与回滚](./deploy/SERVER_INSTALL.md) 和 [服务端升级说明](./docs/SERVER-UPDATE.md)。

### 接入 AI 助手

| 入口 | 连接方式 | 起点 |
| --- | --- | --- |
| Cursor、Claude Code、Codex | 本地 stdio MCP | 登录桌面端，打开「设置 → MCP 与本机 Agent」，按提示配置目标工具并重新加载 MCP。 |
| ChatGPT Dot | 远程 Streamable HTTP | 按 [Dot 接入指南](./docs/CHATGPT-DOT-MCP.md) 配置 HTTPS、OAuth 授权与事件订阅。 |

第一次使用本地 MCP，可以让 Agent 执行下面的只读检查。

> 调用 gteam_doctor 检查团队连接，再用 gteam_context 列出我能访问的项目。先不要修改内容或发送消息。

桌面端使用系统凭据库保存令牌。请勿把令牌写入仓库、公开日志或示例配置。使用外部 AI 服务时，注意哪些项目内容会发送给模型提供方。

<details>
<summary>Windows 上的 Cursor 连接 WSL 后找不到 GTeam 工具</summary>

先确认桌面端已登录目标团队。Windows 客户端启动时会检查正在运行的 WSL 发行版，并修复 Cursor 配置里 GTeam 的旧启动路径。如果先开了客户端再启动 WSL，在「设置 → MCP 与本机 Agent」点击「一键同步本机 MCP 路径」，然后在对应的 Cursor 窗口重新加载 MCP。

</details>

### 版本兼容

本文描述 `main` 分支。使用群聊默认 Bot、成员权限和任务检查点需要同步升级服务端、客户端和本地 MCP。已发布功能以 [正式版说明](https://github.com/ncwtf/gteam/releases/latest) 为准。使用 v0.6.13 的成员在线状态和 Bot 独立头像时，请同时升级团队服务端。在线状态表示账号有活跃的 WebSocket 连接。个人 Bot 使用账号身份时仍显示账号头像。

## 本地开发

建议使用 Node.js 22、pnpm 8.15、PostgreSQL 16 和支持 Rust 2024 edition 的稳定版工具链。以下命令从仓库根目录执行。

```bash
pnpm install --frozen-lockfile
pnpm --filter @gteam/shared build
docker compose up -d postgres
cp apps/server/.env.example apps/server/.env
# 编辑 apps/server/.env，确认数据库地址并设置本地 JWT_SECRET
pnpm dev:server
```

另开一个终端启动原生桌面端。Linux 的系统依赖见 [桌面端开发说明](./apps/desktop-cpui/README.md)。

```bash
cargo run --locked --manifest-path apps/desktop-cpui/Cargo.toml
```

### 验证修改

```bash
pnpm typecheck
pnpm test
cargo test --locked --manifest-path apps/desktop-cpui/Cargo.toml
```

部分测试会创建符号链接。在 Windows 上，建议在支持符号链接的环境或 WSL 中运行 Node.js 测试。

### 代码与文档

| 目录 | 用途 |
| --- | --- |
| [apps/desktop-cpui](./apps/desktop-cpui/) | Rust 原生客户端、聊天与文档界面 |
| [apps/server](./apps/server/) | REST、WebSocket、远程 MCP、管理后台和 PostgreSQL 迁移 |
| [packages/mcp-server](./packages/mcp-server/) | 本地 MCP 工具、贴图、Bot 头像和连接诊断 |
| [packages/shared](./packages/shared/) | 共享类型和协议 |
| [tools/gteam-cred](./tools/gteam-cred/) | 本机凭据助手 |
| [apps/desktop](./apps/desktop/) | 早期 Tauri 客户端及部分共用打包资源 |

进一步阅读 [架构设计](./docs/ARCHITECTURE.md)、[协作规范](./docs/SPEC.md) 和 [路线图](./docs/ROADMAP.md)。

## 参与贡献

欢迎通过 [Issues](https://github.com/ncwtf/gteam/issues) 提交复现步骤、预期行为和系统版本。提交截图或日志前请移除个人信息、令牌与团队私有内容。提交 Pull Request 时，请按 [贡献指南](./CONTRIBUTING.md) 写明用户能感知的变化和验证方法。

## 许可证

不同组件采用不同许可，详见 [LICENSING.md](./LICENSING.md)。

| 组件 | 许可 |
| --- | --- |
| 原生桌面端 | [GPL-3.0-or-later](./apps/desktop-cpui/LICENSE) |
| 团队服务端 | [AGPL-3.0-only](./apps/server/LICENSE) |
| 早期 Tauri 客户端、本地 MCP、共享库 | [Apache-2.0](./LICENSE) |

GTeam 名称与标志有单独的[品牌使用说明](./brand/README.md)。
