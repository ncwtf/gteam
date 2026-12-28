<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/svg/lockup-horizontal-on-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="brand/svg/lockup-horizontal-on-light.svg">
  <img alt="GTeam" src="brand/svg/lockup-horizontal-on-dark.svg" width="300">
</picture>

# GTeam

人和 AI 一起做项目的协作工具：跨平台桌面客户端 + 自托管团队服务器 + MCP。

每个团队自己跑服务器，客户端可以同时连多个团队。文档、需求、任务清单和 Git 进度都在团队里，AI 通过 MCP 按权限读写，不把密钥写进仓库或配置文件。

## 核心能力

- **多团队客户端** — 一个桌面应用连接多个自托管团队，侧边栏切换
- **项目组与文档** — 项目组下管理全局文档、需求、阶段文档与文件夹；支持本地双向同步
- **需求与阶段** — 按阶段推进，发布已完成版本；阶段待办按角色分发
- **任务清单 / 测试反馈** — 可放在项目组任意文件夹；支持状态、紧急程度、标签、图片；可分享链接（只读勾选或读写）
- **时效分享** — 文档/文件夹可生成时效链接（只读或读写，最长 7 天），可续期且 URL 不变；分享响应附带外部可调 API 说明
- **项目组归档** — 归档后按时间排序，显示名带年月日前缀，不改本名
- **MCP 集成** — Cursor 等 IDE；桌面一键写入 IDE 配置；令牌在系统凭据库，不进 `mcp.json`
- **仓库规则** — AI 可将仓库登记到项目组；用户在桌面「同意写入」后写入 `AGENTS.md` 等规则（不强制先建需求或交接草稿）
- **交接草稿** — `create_draft` 根据本地 diff 与摘要生成交接文档草稿
- **Git 监控** — 跟踪本地或远程仓库提交进度
- **代理动态** — 已登记 AI 使用受限令牌上报活动（不能用密码登录冒充 AI）
- **跨平台** — Windows / macOS / Linux；Windows 支持 WSL 侧 MCP；系统托盘

## 架构

```
桌面客户端 (Tauri + React)
  ├── 团队 A ──► 自托管 Server A + PostgreSQL
  ├── 团队 B ──► 自托管 Server B + PostgreSQL
  └── MCP (gteam-mcp) ──► 按团队 JWT / AI 令牌调 REST
```

### 仓库结构

```
gteam/
├── apps/
│   ├── server/     # 团队后端：REST + WebSocket
│   └── desktop/    # 桌面客户端
├── packages/
│   ├── shared/     # 共享类型
│   └── mcp-server/ # MCP（含 gteam-cred 凭据助手）
├── docs/           # SPEC 与说明
└── scripts/        # 安装与部署脚本
```

### 名词

| 名称 | 含义 |
|------|------|
| 团队 | 一台自托管服务器上的组织空间 |
| 项目组 | 一组需求、文档与已登记 Git 仓库（界面里的「项目」） |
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

# 桌面端
pnpm dev:desktop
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
cd apps/desktop
pnpm tauri build
```

产物在 `apps/desktop/src-tauri/target/release/bundle/`。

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
- 桌面：Tauri 2、React、TypeScript、Zustand
- MCP：`@modelcontextprotocol/sdk`
- 工具链：pnpm workspaces、Vite、Cargo、GitHub Actions

## 文档

- [开发说明 / SPEC](./docs/SPEC.md)
- [API](./docs/API.md)
- [MCP](./packages/mcp-server/README.md)
- [路线图](./docs/ROADMAP.md)
- [权限](./docs/PERMISSIONS.md)
- [服务端安装、升级与自动升级](./deploy/SERVER_INSTALL.md)

## 许可证

双重许可，详见 [LICENSING.md](./LICENSING.md)：

- Apache-2.0：`apps/desktop/`、`packages/mcp-server/`、`packages/shared/`
- AGPL-3.0-only：`apps/server/`（商业许可可联系 [@ncwtf](https://github.com/ncwtf)）

**GTeam** 名称与标志为商标，不在上述开源许可范围内。
