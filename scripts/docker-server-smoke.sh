#!/usr/bin/env bash
# 服务端镜像最小冒烟：不需要外部 registry 凭据，也不需要数据库。
# 检查镜像存在、入口命令/工作目录符合预期，并确认镜像里的服务端入口文件存在且能被 node 加载解析。
# 用法：scripts/docker-server-smoke.sh [镜像名，默认 gteam-server:ci]
set -euo pipefail

image="${1:-gteam-server:ci}"

docker image inspect "$image" >/dev/null 2>&1 || { echo "镜像不存在：$image" >&2; exit 1; }

cmd="$(docker image inspect -f '{{json .Config.Cmd}}' "$image")"
workdir="$(docker image inspect -f '{{.Config.WorkingDir}}' "$image")"
user="$(docker image inspect -f '{{.Config.User}}' "$image")"
echo "Cmd=$cmd WorkingDir=$workdir User=${user:-<默认 root>}"

case "$cmd" in
  *'apps/server/dist/index.js'*) ;;
  *) echo "入口命令不符合预期，应运行 apps/server/dist/index.js，实际：$cmd" >&2; exit 1 ;;
esac

if [ "$workdir" != "/app" ]; then
  echo "工作目录不符合预期，应为 /app，实际：$workdir" >&2
  exit 1
fi

# 入口文件必须存在；--check 只做语法/加载检查，不真正启动服务，因此不依赖数据库。
docker run --rm --network none --entrypoint sh "$image" -c '
  set -e
  test -f apps/server/dist/index.js || { echo "镜像里缺少 apps/server/dist/index.js" >&2; exit 1; }
  node --check apps/server/dist/index.js
  echo "运行用户: $(id -u):$(id -g) ($(id -un))"
  node --version
'

echo "服务端镜像冒烟通过：$image"
