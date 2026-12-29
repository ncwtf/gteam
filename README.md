<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/svg/lockup-horizontal-on-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="brand/svg/lockup-horizontal-on-light.svg">
  <img alt="GTeam" src="brand/svg/lockup-horizontal-on-dark.svg" width="300">
</picture>

# GTeam

人和 AI 一起做项目的协作工具：**原生跨平台桌面客户端 + 自托管团队服务器 + 双模式 MCP**。

每个团队自己跑服务器，客户端可以同时连多个团队。项目群聊、个人 Bot、项目文档与知识库、需求、任务清单和 Git 进度都在团队里；Cursor、Claude Code、Codex 通过本地 stdio MCP 接入，ChatGPT Dot 通过远程 Streamable HTTP MCP 与事件推送接入。AI 按权限读写，密钥不写进仓库或配置文件。

## 界面预览

<table>
  <tr>
    <td width="50%"><img alt="GTeam 项目群聊与消息右键菜单" src="docs/images/desktop-chat.png"><br><sub>项目群聊 · 右键消息锁定对话、引用回复</sub></td>
    <td width="50%"><img alt="GTeam 主窗口中的项目文档与目录树" src="docs/images/desktop-docs.png"><br><sub>项目文档 · 收起目录、预览和编辑、引用到群聊</sub></td>
  </tr>
  <tr>
    <td width="50%"><img alt="GTeam 管理后台：ChatGPT Dot / MCP Events" src="docs/images/admin-mcp-events.png"><br><sub>管理后台：ChatGPT Dot / MCP Events 接入与订阅监控</sub></td>
    <td width="50%"><img alt="GTeam 管理后台：项目组管理" src="docs/images/admin-projects.png"><br><sub>管理后台：项目组与主题色</sub></td>
  </tr>
  <tr>
    <td width="50%"><img alt="GTeam 管理后台：Outgoing Webhook 推送" src="docs/images/admin-webhooks.png"><br><sub>管理后台：面向账号与个人 Bot 的 Outgoing Webhook</sub></td>
    <td width="50%"><img alt="GTeam 管理后台：团队邀请码" src="docs/images/admin-invites.png"><br><sub>管理后台：团队邀请码</sub></td>
  </tr>
</table>

> 截图均来自真实客户端与管理后台界面，数据为演示数据。

## 核心能力

### 原生桌面客户端

- **跨平台** — Windows / macOS / Linux 原生客户端（CPU 渲染，无需 WebView）；Windows 支持 WSL 侧 MCP
- **系统托盘与通知** — 托盘常驻、跨平台消息通知
- **多项目未读提醒** — 侧边栏按项目组显示未读，@我 / 回复我单独提醒
- **多团队 / 多服务器** — 一个客户端连接多个自托管团队，快速切换
- **快捷引用** — 消息与文档一键引用到群聊，点击引用跳转到原消息

### 项目群聊与个人 Bot 席位

- **项目群聊** — 每个项目组一个群聊，消息通过 WebSocket 实时同步
- **锁定对话** — 右键成员或 Bot 的消息，选择「锁定对话」。接下来发送的消息仍在群内可见，会自动提及对方。点击输入框上方的锁定标签即可解除
- **聊天字号** — 打开「设置 → 通用」，在「外观」中选择小、标准或大，查看实时预览
- **个人 Bot 席位** — 每位成员可拥有自己的个人 Bot；在群里 <code>@个人Bot</code> 唤醒，Bot 以自己的身份回复
- **引用回复** — 引用回复 Bot 的消息会回到对应 Bot，继续对话
- **媒体与附件** — 支持上传、预览、另存和粘贴截图。打开图片后用滚轮缩放、拖动查看细节、双击切换原图和适应窗口。左右方向键切图，Esc 关闭
- **Bot 任务 / 待我拍板** — Bot 任务与决策集中处理
- **Outgoing Webhook** — 群聊 @、引用回复、Bot 任务创建时推送到外部服务（支持账号与个人 Bot 绑定）

### 项目文档与知识库

- **在主窗口切换** — 点击顶栏「项目文档」，用「目录」显示或收起文件列表。「引用到群聊」会把文档标题插入聊天草稿，由你确认发送
- **多级目录树** — 文件夹与文档分层组织，支持搜索
- **拖拽移动** — 用鼠标拖拽移动文档与文件夹，也可通过菜单移动
- **复制文档路径** — 一键复制文档路径，方便贴给 AI 或同事
- **版本与新鲜度** — 文档更新后自动刷新，避免看到陈旧内容
- **多格式预览** — Markdown（含大纲）、代码高亮、Office、PDF、图片预览；支持上传文件、在线编辑与保存
- **分享** — 文档/文件夹可生成时效链接（只读或读写，最长 7 天）

### 双模式 MCP 接入

**本地 stdio MCP（`gteam-mcp`）** — 适配 Cursor、Claude Code、Codex 等 IDE：

- 轻量上下文与检索：按需搜索文档、分段读取，减少上下文占用
- 文档路径定位、只读与写入能力分离
- <code>gteam_doctor</code> 自检：排查配置、连接与凭据问题
- 多团队配置与鉴权隔离，错误信息按团队区分
- 令牌保存在系统凭据库，不进 <code>mcp.json</code>
- Windows 客户端启动时会检查运行中的 WSL 发行版，将 Cursor 里由 GTeam 配置的旧启动路径指向随客户端安装的 Linux 版 MCP。若先开 GTeam、后开 WSL，可在「设置 → MCP 与本机 Agent」点击「一键同步本机 MCP 路径」。如果 Cursor 仍未加载工具，在对应窗口重新加载 MCP。

**远程 Streamable HTTP `/mcp`** — 原生接入 ChatGPT Dot：

- OAuth 2.0 授权（动态客户端注册 + PKCE），细粒度选择项目组、个人 Bot 与权限范围
- MCP Events 订阅 <code>chat.mention</code>、<code>chat.reply</code>、<code>bot_task.created</code>
- 事件以 Standard Webhooks 签名推送，投递链路带防 SSRF 校验
- 仅真人消息触发事件，防止 Bot 自循环
- 详见 [ChatGPT Dot 原生 MCP 与事件接入指南](./docs/CHATGPT-DOT-MCP.md)

### Web 管理后台

访问 <code>https://&lt;你的域名&gt;/admin/</code>：

- 服务状态、系统参数、SMTP 与 AI 模型配置
- 用户 / 成员管理（新建、重置密码、删除成员）
- 团队邀请码（有效期、使用次数、复制邀请链接）
- 项目组管理（新建、编辑、主题色、归档）
- Outgoing Webhook 管理与测试推送
- **ChatGPT Dot / MCP Events**：显示远程 MCP 地址与接入步骤、订阅状态、最近投递记录，支持一键撤销订阅

### 项目协作

- **需求与阶段** — 按阶段推进，发布已完成版本；阶段待办按角色分发
- **任务清单 / 测试反馈** — 可放在项目组任意文件夹；支持状态、紧急程度、标签、图片；可分享链接
- **项目组归档** — 归档后按时间排序，显示名带日期前缀
- **仓库规则** — AI 可将仓库登记到项目组；用户在桌面「同意写入」后写入 <code>AGENTS.md</code> 等规则
- **交接草稿** — 根据本地 diff 与摘要生成交接文档草稿
- **Git 监控** — 跟踪本地或远程仓库提交进度
- **代理动态** — 已登记 AI 使用受限令牌上报活动

### 一键安装与升级服务端

- <code>scripts/install-server.sh</code> 全新服务器一键安装
- <code>gteam-server update</code> / <code>rollback</code> / <code>backup</code> 日常升级、回滚与备份
- 可选定时自动升级
- 详见 [服务端安装、升级与自动升级指南](./deploy/SERVER_INSTALL.md)

## 架构

```
桌面客户端 (原生 CPUI)
  ├── 团队 A ──► 自托管 Server A + PostgreSQL
  ├── 团队 B ──► 自托管 Server B + PostgreSQL
  └── MCP (gteam-mcp, stdio) ──► 按团队 JWT / AI 令牌调 REST

ChatGPT Dot ──► https://<域名>/mcp (Streamable HTTP + OAuth 2.0)
            ◄── MCP Events (Standard Webhooks 签名推送)

浏览器 ──► https://<域名>/admin/ (Web 管理后台)
```

### 仓库结构

```
gteam/
├── apps/
│   ├── server/        # 团队后端：REST + WebSocket + 远程 /mcp + 管理后台
│   ├── desktop-cpui/  # 原生桌面客户端
│   └── desktop/       # 早期 Tauri + React 客户端
├── packages/
│   ├── shared/        # 共享类型
│   └── mcp-server/    # 本地 stdio MCP（含 gteam-cred 凭据助手）
├── docs/              # SPEC、接入指南与截图
├── deploy/            # 服务端安装与升级说明
└── scripts/           # 安装、升级与部署脚本
```

### 名词

| 名称 | 含义 |
|------|------|
| 团队 | 一台自托管服务器上的组织空间 |
| 项目组 | 一组群聊、文档、需求与已登记 Git 仓库（界面里的「项目」） |
| 个人 Bot | 成员名下的 AI 席位，在群聊中以 `@xxx_bot` 被唤醒 |
| Git 项目 | 登记在项目组下的仓库地址，不托管源码 |
| 需求 | 按阶段推进的工作单元 |
| 全局文档 | 属于项目组、不挂在单个需求上的文档 |

## 快速开始

### 环境

- Node.js 18+
- pnpm 8+
- Rust（构建桌面端）
- Docker + Docker Compose（推荐部署服务器）
- PostgreSQL 16+

### 安装依赖

```bash
pnpm install
pnpm build
```

### 本地开发

```bash
# 数据库
docker-compose up postgres

# 后端（先复制 apps/server/.env.example → .env）
pnpm dev:server
# HTTP :3000  WebSocket :3001

# 原生桌面端
cd apps/desktop-cpui && cargo run
```

MCP 一般由**已安装的桌面客户端**在「设置 → IDE 连接」写入配置，使用随包的 `gteam-mcp`，本机不必再装 Node 跑 MCP。令牌只进系统凭据库。

## IDE / MCP

桌面端写入 IDE 配置后即可在 Cursor 等环境使用。也可用环境变量手工配置多团队（令牌仍建议走凭据库，不要把 token 写进仓库）：

- `GTEAM_TEAMS`：团队列表 JSON（`serverUrl`、`teamName` 等）
- `GTEAM_DEFAULT_TEAM`：默认团队
- `GTEAM_AGENT_NAME` / `GTEAM_AGENT_ID`：对准已登记 AI（可选）
- `GTEAM_CRED_HELPER`：凭据助手路径（桌面安装版会写好）

常用能力包括：列项目组与文档、搜索/读写文档、创建文件夹与上传、需求与待办、交接草稿、登记仓库与写入规则、分享任务清单的查看/勾选、问题与 Git 进度等。细节见 [packages/mcp-server/README.md](./packages/mcp-server/README.md) 与 [docs/SPEC.md](./docs/SPEC.md)。

### macOS：第一次打开与「无法验证」

macOS 版是 ad-hoc 签名、没有 Apple 公证，所以：

1. **第一次打开 GTeam** 时，系统会拦一次。请把 `gteam.app` 拖进「应用程序」，再到「系统设置 → 隐私与安全性」里点「仍要打开」，只需要允许这一次。
2. 之后 GTeam 每次启动都会检查**自己的** `gteam.app`（只处理这一个 App，不碰其他路径），发现 `com.apple.quarantine` 隔离标记就自动移除，相当于 `xattr -dr com.apple.quarantine /Applications/gteam.app`，并在 `~/Library/Logs/com.gteam.desktop/gteam.log` 记一行结果。移除后，Codex / Cursor / Claude Code 拉起 `gteam.app/Contents/MacOS/gteam-mcp` 就不会再被 Gatekeeper 拦住。
3. 如果自动移除失败（App 不在「应用程序」里、没有写权限、只读卷等），「设置 → IDE 连接」页会显示提示和命令（用你实际的安装路径）和「复制命令」按钮；一键配置之后如果检测到标记还在，也会警告。手动执行即可，然后重启 IDE：

```bash
xattr -dr com.apple.quarantine /Applications/gteam.app
```

没有拖进「应用程序」、直接在 dmg 或「下载」里运行时，macOS 会把 App 放到临时的只读路径运行；此时「一键配置」会拒绝写入并提示先拖进「应用程序」，避免把一个退出后就失效的路径写进配置。

**安全要点**

- 不要把 JWT / AI 令牌写进 git、`mcp.json` 或安装包
- AI 令牌范围受限，不能当普通用户 WebSocket 会话使用
- 仓库规则写入前必须经过桌面「同意写入」

## 部署团队服务器

### 一键安装

机器需已安装 Docker、Docker Compose 和 git：

```bash
curl -fsSL https://raw.githubusercontent.com/ncwtf/gteam/main/scripts/install.sh | bash
```

默认装到 `/opt/gteam`（非 root 为 `~/gteam`）。可指定端口与服务器 URL：

```bash
curl -fsSL https://raw.githubusercontent.com/ncwtf/gteam/main/scripts/install.sh | bash -s -- \
  --yes --http-port 8080 --ws-port 8081 --server-url http://your.server:8080
```

再次运行会更新代码并重启，沿用已有 `.env`。加 `--reinstall` 可重新配置。

### HTTPS（可选）

```bash
curl -fsSL https://raw.githubusercontent.com/ncwtf/gteam/main/scripts/install.sh | bash -s -- \
  --domain team.example.com --email you@example.com
```

需保证 80/443 可达。客户端填写 `https://team.example.com`，WebSocket 使用 `wss://…/ws`。

生产环境请更换 `JWT_SECRET`，不要把数据库端口暴露到公网，并做好备份。

### 一键升级、回滚与自动升级（`gteam-server`）

已部署好的服务端（Docker Compose 或 systemd 均可）可以使用 `gteam-server` 管理日常运维，详细说明见 [服务端安装、升级与自动升级指南](./deploy/SERVER_INSTALL.md)：

```bash
# 全新 Ubuntu/Debian 服务器一键安装（systemd 模式，自动装好 gteam-server）
curl -fsSL https://raw.githubusercontent.com/ncwtf/gteam/main/scripts/install-server.sh | sudo bash -s -- --yes

# 日常查看状态、一键升级、回滚与备份
gteam-server status
gteam-server update                 # 升级到最新正式版（先备份库，失败自动回滚）
gteam-server update v0.6.9          # 升级到指定版本
gteam-server rollback               # 回滚到上次升级前
gteam-server backup                 # 手动备份数据库
gteam-server logs -f                # 查看日志

# 按需开启定时自动升级（默认关闭）
sudo gteam-server auto-update enable --interval daily
gteam-server auto-update status
```

## 构建桌面应用

```bash
cd apps/desktop-cpui
cargo build --release
```

早期 Tauri 客户端位于 `apps/desktop/`，产物在 `apps/desktop/src-tauri/target/release/bundle/`。

发布配置里开了自动更新包（`createUpdaterArtifacts`），打包时需要更新签名私钥（环境变量 `TAURI_SIGNING_PRIVATE_KEY` 和 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`，只在 CI 里配置）。本机只想出安装包自测、没有这把私钥时：

```bash
pnpm tauri build --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

本机自测包不能用来发布，也不会被自动更新识别。

合并到 `main` 会跑检查与 Linux 构建，**不会**自动发版。发版请在 GitHub Actions 对 `main` 手动跑 **CI**（或 `gh workflow run ci.yml --ref main`），按仓库约定生成安装包与 `latest.json`。贡献说明见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## 测试

```bash
pnpm test
pnpm typecheck
pnpm lint
```

## 技术栈

- 后端：Node.js、Express、WebSocket、PostgreSQL
- 桌面：原生 Rust 客户端（CPUI）；早期版本为 Tauri 2 + React
- MCP：`@modelcontextprotocol/sdk`（本地 stdio）；服务端 Streamable HTTP `/mcp` + OAuth 2.0 + MCP Events
- 工具链：pnpm workspaces、Vite、Cargo、GitHub Actions

## 文档

- [开发说明 / SPEC](./docs/SPEC.md)
- [架构](./docs/ARCHITECTURE.md)
- [MCP](./packages/mcp-server/README.md)
- [ChatGPT Dot 原生 MCP 与事件接入](./docs/CHATGPT-DOT-MCP.md)
- [服务端安装、升级与自动升级](./deploy/SERVER_INSTALL.md)
- [服务端升级说明](./docs/SERVER-UPDATE.md)
- [路线图](./docs/ROADMAP.md)
- [原生桌面客户端](./apps/desktop-cpui/README.md)

## 许可证

双重许可，详见 [LICENSING.md](./LICENSING.md)：

- Apache-2.0：`apps/desktop/`、`packages/mcp-server/`、`packages/shared/`
- AGPL-3.0-only：`apps/server/`（商业许可可联系 [@ncwtf](https://github.com/ncwtf)）

**GTeam** 名称与标志为商标，不在上述开源许可范围内。
