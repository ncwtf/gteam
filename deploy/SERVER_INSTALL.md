# GTeam 服务端安装、升级与自动升级

这套脚本覆盖服务端的完整生命周期：

| 场景 | 用法 |
| --- | --- |
| 全新 Ubuntu/Debian 服务器首次安装（systemd 直接运行 node） | `scripts/install-server.sh` |
| 已用 docker compose 部署的服务器（例如 s5）接入管理命令 | 安装 `scripts/gteam-server` 并写配置 |
| 日常升级 / 回滚 / 备份 / 查看状态和日志 | `gteam-server` |
| 自动升级到最新正式版 | `gteam-server auto-update enable` |

所有操作都不会删除数据库、上传文件或 `.env`，也不会执行 `docker compose down`、`rm`、`-v`。

## 1. 全新服务器一键安装

```bash
curl -fsSL https://raw.githubusercontent.com/ncwtf/gteam/main/scripts/install-server.sh | sudo bash -s -- --yes
```

或者先克隆仓库：

```bash
git clone https://github.com/ncwtf/gteam.git
cd gteam
sudo bash scripts/install-server.sh            # 交互式，直接回车使用默认值
sudo bash scripts/install-server.sh --yes --port 3000 --server-url https://team.example.com
```

脚本会：

1. 安装 git、curl、openssl，缺少时安装 Node.js 22、pnpm 8 和 PostgreSQL。
2. 克隆源码到 `/opt/gteam`（`--dir` 可改），默认检出最新正式版 `vX.Y.Z`（不含 `-beta`），也可用 `--ref` 指定。
3. 创建数据库用户和数据库 `gteam`；如果 `.env` 不存在，生成随机 `JWT_SECRET` 和随机数据库密码写入 `.env`（权限 600）。已有 `.env` 原样沿用。如果数据库用户已存在但没有 `.env`，脚本会停止，不会改掉现有密码。
4. 安装依赖并构建服务端。
5. 创建并启用 `gteam-server.service`，以系统用户 `gteam` 运行。数据库迁移在服务启动时自动、幂等执行。
6. 安装 `/usr/local/bin/gteam-server`，写入 `/etc/gteam-server/config`。
7. 健康检查 `/health`。

服务默认监听 3000/3001。对外提供 HTTPS 时，请在前面配置 nginx 或 Caddy 反向代理，并把 `.env` 里的 `SERVER_URL` 改成 https 地址后 `sudo systemctl restart gteam-server`。

已有的 docker compose 安装方式仍使用 `scripts/install.sh`，两者可以并存。

## 2. 已有 docker compose 部署接入（以 s5 为例）

```bash
sudo install -m 755 scripts/gteam-server /usr/local/bin/gteam-server
sudo mkdir -p /etc/gteam-server /var/lib/gteam-server
sudo chown ubuntu /var/lib/gteam-server
sudo tee /etc/gteam-server/config >/dev/null <<'CFG'
MODE=docker
COMPOSE_PROJECT=gteam
DEPLOY_DIR=/home/ubuntu/gteam-build-d05c218-3000
SOURCE_DIR=/home/ubuntu/gteam-server-src
BACKUP_DIR=/home/ubuntu/gteam-backups
STATE_DIR=/var/lib/gteam-server
HEALTH_URL=http://127.0.0.1:18000/health
HEALTH_TIMEOUT=90
# s5 的 Docker 默认 DNS（222.172.200.68）在构建容器里解析不了 npm 源，改用 overlay 构建并指定 DNS
BUILD_IMAGE=overlay
DOCKER_DNS="223.5.5.5 119.29.29.29"
COREPACK_NPM_REGISTRY=https://registry.npmmirror.com
NPM_REGISTRY=https://registry.npmmirror.com
CFG
gteam-server status
```

compose 项目名、部署目录、compose 文件和 env 文件默认从正在运行的 server 容器标签读取，env 文件只沿用、不修改、不打印。

## 3. gteam-server 命令

```bash
gteam-server status                 # 当前版本、commit、服务状态、健康检查、自动升级状态
gteam-server update                 # 升级到最新正式版 vX.Y.Z（不含 beta）
gteam-server update v0.6.9          # 升级到指定 tag / 分支 / commit
gteam-server update --dry-run       # 只显示会升级到哪个版本
gteam-server update --force         # 即使已是目标版本也重新构建部署
gteam-server rollback               # 回到上次升级前的版本
gteam-server rollback v0.6.6        # 回到指定版本
gteam-server backup                 # 立即备份数据库
gteam-server logs -f                # 查看日志
gteam-server auto-update status
```

`update` 的流程：

1. 联网获取标签，确定目标版本；如果当前已经是目标 commit，直接提示无需升级（除非 `--force`）。
2. 记录当前版本到状态目录。
3. 用 `pg_dump -Fc` 做带时间戳的数据库备份并校验，备份失败立即中止，运行中的服务不动。
4. 检出目标版本并构建。docker 模式构建 `gteam-server:<版本>-<commit>` 镜像；systemd 模式在安装目录里 `pnpm install` + `pnpm build`。构建失败时运行中的服务不动。
5. 只重建 server（docker 模式 `--no-deps --force-recreate server`，postgres 不动）或重启 systemd 服务。迁移在启动时自动执行。
6. 轮询健康检查（要求 HTTP 200、`status=ok`、`db=ok`，并核对 commit）。
7. 失败时自动切回升级前的镜像或代码并重启，再做健康检查。退出码：0 成功；2 失败但已自动回滚；3 回滚后仍不健康。

回滚只更换程序版本，不会自动恢复数据库。迁移都是增量的（新增表、列、索引），旧版本可以继续使用新库。确需恢复数据时，请人工评估后用备份 `pg_restore`。

## 4. 自动升级

```bash
sudo gteam-server auto-update enable --interval daily     # 每天 04:00 左右
sudo gteam-server auto-update enable --interval hourly
sudo gteam-server auto-update enable --interval 'Sun *-*-* 03:30:00'
gteam-server auto-update status
sudo gteam-server auto-update disable
```

启用后会安装 `gteam-server-autoupdate.timer` 和 `gteam-server-autoupdate.service`，定时执行 `gteam-server update --yes`，只升级到最新正式版，同样先备份、失败自动回滚。默认不启用，需要管理员主动打开。查看自动升级日志：`journalctl -u gteam-server-autoupdate.service`。

## 5. 配置文件

`/etc/gteam-server/config`（可用环境变量 `GTEAM_SERVER_CONFIG` 指定其他路径），内容为 KEY=VALUE，不包含任何密钥。

| 键 | 说明 |
| --- | --- |
| `MODE` | `docker` 或 `systemd` |
| `COMPOSE_PROJECT` | docker 模式的 compose 项目名，默认 `gteam` |
| `DEPLOY_DIR` / `ENV_FILE` | docker 部署目录和 env 文件，默认同容器标签 |
| `SOURCE_DIR` | docker 模式下用于构建的源码目录 |
| `APP_DIR` / `RUN_USER` / `SYSTEMD_UNIT` | systemd 模式的安装目录、运行用户、服务名 |
| `BACKUP_DIR` / `STATE_DIR` | 备份目录和状态目录 |
| `HEALTH_URL` / `HEALTH_TIMEOUT` | 健康检查地址和超时秒数 |
| `GIT_REMOTE` | 源码远端，默认 `https://github.com/ncwtf/gteam.git` |
| `BUILD_IMAGE` | docker 模式构建方式：`docker`（默认，docker build）或 `overlay`（在当前镜像上覆盖构建产物） |
| `NPM_REGISTRY` | 可选，构建时使用的 npm 镜像 |
