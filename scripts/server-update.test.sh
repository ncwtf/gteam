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
  ps\ -a\ -q*) echo cid123 ;;
  inspect\ -f*com.docker.compose.project.working_dir*) echo "$DEPLOY" ;;
  inspect\ -f*com.docker.compose.project.config_files*) echo "$DEPLOY/docker-compose.yml" ;;
  inspect\ -f*com.docker.compose.project.environment_file*) echo "$DEPLOY/app.env" ;;
  inspect\ -f*com.docker.compose.project\ *|inspect\ -f*com.docker.compose.project\"*) echo demo ;;
  inspect\ -f*HostConfig.PortBindings*) echo 18000 ;;
  inspect\ -f\ \{\{.Image\}\}*) echo sha256:old ;;
  inspect\ -f\ \{\{.Config.Image\}\}*) echo gteam-server:old ;;
  compose*ps*) echo postgres; echo server ;;
esac
exit 0
FAKE
printf '#!/usr/bin/env bash\necho 200\n' > "$TMP/bin/curl"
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
echo "server-update.test.sh: OK"
