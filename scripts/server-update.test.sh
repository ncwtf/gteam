#!/usr/bin/env bash
# 用假 docker/curl 检查 server-update.sh：演练不改动任何东西、绝不调用 down/-v、拒绝删数据参数。
# 真实端到端（构建、备份、重建、健康检查失败自动回滚）见 docs/SERVER-UPDATE.md 的「测试记录」。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin" "$TMP/deploy"
: > "$TMP/deploy/docker-compose.yml"; : > "$TMP/deploy/app.env"
export DOCKER_LOG="$TMP/docker.log" DEPLOY="$TMP/deploy"
cat > "$TMP/bin/docker" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$DOCKER_LOG"
case "$*" in
  "compose version") exit 0 ;;
  ps\ -q*) [[ "${FAKE_NO_CONTAINER:-0}" == 1 ]] || echo cid123 ;;
  inspect\ -f*com.docker.compose.project.working_dir*) echo "$DEPLOY" ;;
  inspect\ -f*com.docker.compose.project.config_files*) echo "$DEPLOY/docker-compose.yml" ;;
  inspect\ -f*com.docker.compose.project.environment_file*) echo "$DEPLOY/app.env" ;;
  inspect\ -f*com.docker.compose.project\ *|inspect\ -f*com.docker.compose.project\"*) echo demo ;;
  inspect\ -f*HostConfig.PortBindings*) echo 18000 ;;
  inspect\ -f\ \{\{.Image\}\}*) echo sha256:old ;;
  inspect\ -f\ \{\{.Config.Image\}\}*) echo "${FAKE_IMAGE:-gteam-server:old}" ;;
  compose*ps*) echo postgres; echo server ;;
esac
exit 0
FAKE
cat > "$TMP/bin/curl" <<'FAKECURL'
#!/usr/bin/env bash
if [[ "$*" == *-w* ]]; then echo 200; else printf '%s' "${FAKE_HEALTH:-{\"status\":\"ok\",\"timestamp\":\"2026-12-10T00:00:00.000Z\"}}"; fi
FAKECURL
chmod +x "$TMP/bin/"*
export PATH="$TMP/bin:$PATH"

out="$(bash "$ROOT/scripts/server-update.sh" --project demo --image gteam-server:new --dry-run 2>&1)"
grep -q "演练（--dry-run" <<<"$out" || { echo "FAIL: 演练结果"; echo "$out"; exit 1; }
grep -q "健康检查       : http://127.0.0.1:18000/health" <<<"$out" || { echo "FAIL: 健康检查地址"; exit 1; }
if grep -Eq "(^| )(down|rm|tag|build|pull)( |$)|compose .* up|--volumes| -v( |$)" "$DOCKER_LOG"; then
  echo "FAIL: 演练时调用了修改性的 docker 命令："; cat "$DOCKER_LOG"; exit 1
fi
[[ ! -e "$DEPLOY/docker-compose.server-image.yml" ]] || { echo "FAIL: 演练写了覆盖文件"; exit 1; }
# 脚本源码里不允许出现 down / -v
if grep -En "compose[^#]*( down| -v |--volumes)" "$ROOT/scripts/server-update.sh" | grep -v "拒绝\|不会执行\|绝不"; then
  echo "FAIL: 脚本里出现 down/-v"; exit 1
fi
grep -q 'down|rm|kill|-v|--volumes' "$ROOT/scripts/server-update.sh" || { echo "FAIL: 缺少安全保护"; exit 1; }

fail() { echo "FAIL: $*"; exit 1; }
snapshot() { find "$TMP/deploy" -mindepth 1 -printf '%P\n' | sort; }
expect_refused() {
  local label="$1"; shift
  local before after out rc
  before="$(snapshot)"; : > "$DOCKER_LOG"
  set +e; out="$(bash "$ROOT/scripts/server-update.sh" "$@" 2>&1)"; rc=$?; set -e
  [[ $rc -ne 0 ]] || fail "$label：应当拒绝，却成功了：$out"
  after="$(snapshot)"
  [[ "$before" == "$after" ]] || fail "$label：拒绝时写了文件：$(comm -13 <(echo "$before") <(echo "$after"))"
  if grep -Eq "(^| )tag( |$)|compose .* (up|exec)|(^| )(build|pull)( |$)" "$DOCKER_LOG"; then fail "$label：拒绝时调用了修改性 docker 命令：$(cat "$DOCKER_LOG")"; fi
  echo "  ok: $label"
}

# 缺少 --project
expect_refused "缺少 --project" --image gteam-server:new -y
expect_refused "缺少 --project（演练）" --image gteam-server:new --dry-run

# 诱饵项目：服务名叫 server，但镜像是 postgres，/health 也不是 gteam 格式
FAKE_IMAGE=postgres:16-alpine FAKE_HEALTH='<html>postgres</html>' expect_refused "诱饵项目（非 gteam 镜像 + 非 gteam /health）" --project mkrev-decoy --image gteam-server:new -y

# 镜像名像 gteam-server 但其实不是（前缀相同不算）
FAKE_IMAGE=gteam-server-fake:1 FAKE_HEALTH='' expect_refused "镜像名 gteam-server-fake" --project decoy2 --image gteam-server:new -y

# 项目里没有运行中的 server 容器
FAKE_NO_CONTAINER=1 expect_refused "项目里没有运行中的 server" --project nope --image gteam-server:new -y

# --source 等于部署目录 / 在部署目录里
git init -q "$TMP/deploy" && git -C "$TMP/deploy" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
mkdir -p "$TMP/deploy/src" && git init -q "$TMP/deploy/src" && git -C "$TMP/deploy/src" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
expect_refused "--source 等于部署目录" --project demo --ref main --source "$TMP/deploy" -y
expect_refused "--source 在部署目录里" --project demo --ref main --source "$TMP/deploy/src" -y

# 镜像不是 gteam-server，但 /health 是 gteam 格式（例如自定义镜像名）→ 放行（演练）
out="$(FAKE_IMAGE=registry.local/custom:1 bash "$ROOT/scripts/server-update.sh" --project demo --image gteam-server:new --dry-run 2>&1)" || fail "health 格式正确时应放行：$out"
grep -q "/health 通过" <<<"$out" || fail "应显示 health 核验通过：$out"
echo "  ok: 镜像名不同但 /health 是 gteam 格式 → 放行"

# 交互模式下回答「不」：不应建 backups 目录、不应留锁文件、不调用修改性命令
expect_refused "交互确认时取消" --project demo --image gteam-server:new < <(echo no)
[[ ! -e "$DEPLOY/backups" ]] || fail "取消后仍留下了 backups 目录"
# 演练同样不建 backups
bash "$ROOT/scripts/server-update.sh" --project demo --image gteam-server:new --dry-run >/dev/null 2>&1 || fail "演练失败"
[[ ! -e "$DEPLOY/backups" ]] || fail "演练留下了 backups 目录"
echo "  ok: 取消 / 演练都不留 backups 目录和锁文件"

echo "server-update.test.sh: OK"
