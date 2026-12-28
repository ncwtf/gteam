#!/usr/bin/env bash
# GTeam 服务端一键安装（全新 Ubuntu/Debian 服务器，systemd 方式直接运行 node）
#
#   curl -fsSL https://raw.githubusercontent.com/ncwtf/gteam/main/scripts/install-server.sh | sudo bash -s -- --yes
#   或在源码目录：sudo bash scripts/install-server.sh [--yes] [选项]
#
# 已用 docker compose 部署的服务器（如 s5）不需要本脚本，直接安装 scripts/gteam-server 即可，见 deploy/SERVER_INSTALL.md。
#
# 会做：安装 git/curl/openssl/Node.js/pnpm/PostgreSQL -> 克隆或更新源码 -> 创建数据库和用户 ->
#       生成 .env（随机 JWT_SECRET 和数据库密码，绝不使用固定密钥）-> 构建 -> 启动时自动迁移 ->
#       创建并启用 gteam-server.service -> 安装 /usr/local/bin/gteam-server -> 健康检查。
# 不会做：不删除已有数据库、上传文件或 .env；已有 .env 时原样沿用。
set -Eeuo pipefail

APP_DIR="/opt/gteam"
REPO_URL="https://github.com/ncwtf/gteam.git"
REF=""
PORT=3000
WS_PORT=3001
SERVER_URL=""
RUN_USER="gteam"
DB_NAME="gteam"
DB_USER="gteam"
YES=0
NODE_MAJOR=22

usage() {
  cat <<USAGE
GTeam 服务端一键安装（systemd 方式）

用法：sudo bash scripts/install-server.sh [选项]

  --dir DIR            安装目录（默认 /opt/gteam）
  --repo URL           源码仓库（默认 https://github.com/ncwtf/gteam.git）
  --ref REF            安装的版本（默认最新正式版 vX.Y.Z，不含 beta）
  --port PORT          HTTP 端口（默认 3000）
  --ws-port PORT       WebSocket 端口（默认 3001）
  --server-url URL     对外访问地址（用于邀请链接），默认 http://<主机名>:PORT
  --user USER          运行服务的系统用户（默认 gteam）
  --yes, -y            非交互，全部使用默认值或给定参数
  -h, --help           显示帮助
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) APP_DIR="$2"; shift 2 ;;
    --repo) REPO_URL="$2"; shift 2 ;;
    --ref) REF="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --ws-port) WS_PORT="$2"; shift 2 ;;
    --server-url) SERVER_URL="$2"; shift 2 ;;
    --user) RUN_USER="$2"; shift 2 ;;
    -y|--yes) YES=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数：$1" >&2; usage; exit 1 ;;
  esac
done

log() { printf '[install-server] %s\n' "$*"; }
die() { printf '[install-server] 错误：%s\n' "$*" >&2; exit 1; }

[[ $(id -u) -eq 0 ]] || die "请用 root 或 sudo 运行"
command -v apt-get >/dev/null || die "目前只支持 Ubuntu/Debian（需要 apt-get）"

if [[ $YES -eq 0 && -t 0 ]]; then
  read -r -p "安装目录 [$APP_DIR]: " a || true; APP_DIR="${a:-$APP_DIR}"
  read -r -p "HTTP 端口 [$PORT]: " a || true; PORT="${a:-$PORT}"
  read -r -p "对外访问地址 [${SERVER_URL:-自动}]: " a || true; SERVER_URL="${a:-$SERVER_URL}"
fi
[[ -n "$SERVER_URL" ]] || SERVER_URL="http://$(hostname -f 2>/dev/null || hostname):$PORT"

rand_hex() { openssl rand -hex 32 2>/dev/null || head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }

export DEBIAN_FRONTEND=noninteractive
log "1/8 安装基础依赖"
apt-get update -qq
apt-get install -y -qq git curl ca-certificates openssl gnupg >/dev/null

if ! command -v node >/dev/null || [[ "$(node -p 'process.versions.node.split(".")[0]')" -lt 18 ]]; then
  log "安装 Node.js $NODE_MAJOR"
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi
if ! command -v pnpm >/dev/null; then
  corepack enable >/dev/null 2>&1 || npm install -g corepack >/dev/null
  corepack prepare pnpm@8.15.0 --activate >/dev/null 2>&1 || npm install -g pnpm@8.15.0 >/dev/null
fi
log "node $(node -v)，pnpm $(pnpm -v)"

if ! command -v psql >/dev/null; then
  log "安装 PostgreSQL"
  apt-get install -y -qq postgresql >/dev/null
fi
systemctl enable --now postgresql >/dev/null 2>&1 || true

id "$RUN_USER" >/dev/null 2>&1 || useradd --system --create-home --shell /usr/sbin/nologin "$RUN_USER"

log "2/8 准备源码 $APP_DIR"
if [[ -d "$APP_DIR/.git" ]]; then
  git -C "$APP_DIR" fetch --quiet --tags origin
else
  if [[ -e "$APP_DIR" && -n "$(ls -A "$APP_DIR" 2>/dev/null)" ]]; then die "$APP_DIR 已存在且不是 git 仓库，请换一个 --dir"; fi
  git clone --quiet "$REPO_URL" "$APP_DIR"
  git -C "$APP_DIR" fetch --quiet --tags origin
fi
if [[ -z "$REF" ]]; then
  REF="$(git -C "$APP_DIR" tag -l 'v*' | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n1)"
  [[ -n "$REF" ]] || REF="origin/main"
fi
git -C "$APP_DIR" checkout --quiet --detach "$REF"
log "版本：$REF（$(git -C "$APP_DIR" rev-parse --short=7 HEAD)）"

log "3/8 数据库"
ENV_FILE="$APP_DIR/.env"
if [[ -f "$ENV_FILE" ]]; then
  log "已有 $ENV_FILE，原样沿用（不修改、不打印）"
else
  DB_PASS="$(rand_hex)"
  if ! sudo -u postgres psql -Atc "SELECT 1 FROM pg_roles WHERE rolname='$DB_USER'" | grep -q 1; then
    sudo -u postgres psql -qc "CREATE ROLE \"$DB_USER\" LOGIN PASSWORD '$DB_PASS'"
  else
    die "数据库用户 $DB_USER 已存在，但 $ENV_FILE 不存在。为避免改掉现有密码，请先手动准备 .env（含 DATABASE_URL 和 JWT_SECRET）后重跑"
  fi
  if ! sudo -u postgres psql -Atc "SELECT 1 FROM pg_database WHERE datname='$DB_NAME'" | grep -q 1; then
    sudo -u postgres createdb -O "$DB_USER" "$DB_NAME"
  fi
  umask 077
  cat > "$ENV_FILE" <<ENV
NODE_ENV=production
PORT=$PORT
WS_PORT=$WS_PORT
DATABASE_URL=postgresql://$DB_USER:$DB_PASS@127.0.0.1:5432/$DB_NAME
JWT_SECRET=$(rand_hex)
JWT_EXPIRES_IN=7d
SERVER_URL=$SERVER_URL
GTEAM_DATA_DIR=$APP_DIR/data
ENV
  umask 022
  log "已生成 $ENV_FILE（随机 JWT_SECRET 与数据库密码）"
fi
mkdir -p "$APP_DIR/data"
chown -R "$RUN_USER":"$RUN_USER" "$APP_DIR"
chmod 600 "$ENV_FILE"

log "4/8 安装依赖并构建"
cd "$APP_DIR"
sudo -u "$RUN_USER" -H pnpm install --frozen-lockfile --filter "@gteam/server..."
sudo -u "$RUN_USER" -H pnpm --filter "@gteam/server..." build

log "5/8 创建 systemd 服务"
cat > /etc/systemd/system/gteam-server.service <<UNIT
[Unit]
Description=GTeam server
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
Type=simple
User=$RUN_USER
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$(command -v node) apps/server/dist/index.js
Restart=on-failure
RestartSec=5
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable gteam-server.service >/dev/null
systemctl restart gteam-server.service

log "6/8 安装 gteam-server 管理命令"
install -m 755 "$APP_DIR/scripts/gteam-server" /usr/local/bin/gteam-server
mkdir -p /etc/gteam-server /var/lib/gteam-server /var/backups/gteam
chmod 700 /var/backups/gteam
cat > /etc/gteam-server/config <<CFG
# gteam-server 配置（由 scripts/install-server.sh 生成，不含密钥）
MODE=systemd
APP_DIR=$APP_DIR
RUN_USER=$RUN_USER
SYSTEMD_UNIT=gteam-server.service
HEALTH_URL=http://127.0.0.1:$PORT/health
HEALTH_TIMEOUT=60
BACKUP_DIR=/var/backups/gteam
STATE_DIR=/var/lib/gteam-server
GIT_REMOTE=$REPO_URL
CFG
chmod 644 /etc/gteam-server/config

log "7/8 健康检查（数据库迁移在服务启动时自动执行）"
ok=0
for _ in $(seq 1 30); do
  if curl -fsS -m 5 "http://127.0.0.1:$PORT/health" 2>/dev/null | grep -q '"status":"ok"'; then ok=1; break; fi
  sleep 2
done
if [[ $ok -ne 1 ]]; then
  journalctl -u gteam-server.service -n 40 --no-pager || true
  die "服务启动后健康检查未通过"
fi

log "8/8 完成"
curl -fsS "http://127.0.0.1:$PORT/health"; echo
cat <<DONE

GTeam 服务端已安装并启动：http://127.0.0.1:$PORT
对外访问请在前面配置 HTTPS 反向代理（nginx/caddy），并把 SERVER_URL 改成 https 地址。
常用命令：
  gteam-server status
  gteam-server update            # 升级到最新正式版
  gteam-server rollback
  gteam-server backup
  gteam-server logs -f
  gteam-server auto-update enable --interval daily
DONE
