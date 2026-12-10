#!/usr/bin/env bash
# gteam 服务端一键更新（只更新 server 容器，保留数据库/上传卷与 env 文件，失败自动回滚）
# 用法与说明见 docs/SERVER-UPDATE.md，或运行：scripts/server-update.sh --help
#
# 安全约束（脚本内强制）：
#   - 绝不执行 docker compose down / rm / -v / --volumes，绝不删除任何卷或数据
#   - 更新前必做数据库备份（pg_dump -Fc，带日期的文件），备份失败即中止
#   - 只重建 server 一个服务（--no-deps），postgres 等其它容器不动
#   - 健康检查超时/失败自动切回更新前的镜像
set -Eeuo pipefail

VERSION=1
SCRIPT_NAME="$(basename "$0")"

# ---------- 参数 ----------
PROJECT=""
DEPLOY_DIR=""
COMPOSE_FILES=()
ENV_FILE=""
SERVICE="server"
DB_SERVICE="postgres"
REF=""
SOURCE_DIR=""
REMOTE="origin"
IMAGE=""
IMAGE_REPO="gteam-server"
PULL=0
HEALTH_URL=""
HEALTH_TIMEOUT=120
BACKUP_DIR=""
SKIP_BACKUP=0
DRY_RUN=0
ASSUME_YES=0

usage() {
  cat <<'USAGE'
gteam 服务端更新脚本

两种来源（二选一）：
  --ref <git 引用>        从源码构建：在 --source 目录 git fetch 后检出该引用（分支/tag/commit），docker build 出新镜像
      --source <目录>     源码 checkout 目录（默认：本脚本所在仓库根目录；不能是部署目录或在其里面）
      --remote <远端>     git fetch 的远端，可以是 origin、URL 或 git bundle 文件路径（默认 origin）
  --image <镜像:tag>      直接使用已有镜像（本地已 docker load/build 好的；加 --pull 则先 docker pull）

部署定位（不填时自动从正在运行的 server 容器的 compose 标签读取）：
  --project <名称>        docker compose 项目名（-p），必填；脚本会核验目标是 gteam 服务端
  --dir <目录>            部署目录（compose 文件所在目录）
  -f, --compose-file <f>  compose 文件（可多次）
  --env-file <f>          compose 的 env 文件（原样沿用，不改、不打印内容）
  --service <名称>        要更新的服务（默认 server）
  --db-service <名称>     数据库服务（默认 postgres）
  --image-repo <名称>     构建出的镜像名（默认 gteam-server）

健康检查与备份：
  --health-url <url>      默认取 server 容器 3000 端口映射：http://127.0.0.1:<端口>/health
  --health-timeout <秒>   默认 120
  --backup-dir <目录>     默认 <部署目录>/backups
  --skip-backup           跳过备份（不建议，仅限测试）

其它：
  --dry-run               只打印计划与将执行的命令，不做任何修改
  -y, --yes               不再交互确认
  -h, --help              显示帮助

退出码：0 更新成功；2 新版本健康检查失败但已自动回滚成功；3 回滚也失败（需人工处理）；1 其它错误（未改动运行中的服务）
USAGE
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --project) PROJECT="$2"; shift 2 ;;
    --dir) DEPLOY_DIR="$2"; shift 2 ;;
    -f|--compose-file) COMPOSE_FILES+=("$2"); shift 2 ;;
    --env-file) ENV_FILE="$2"; shift 2 ;;
    --service) SERVICE="$2"; shift 2 ;;
    --db-service) DB_SERVICE="$2"; shift 2 ;;
    --ref) REF="$2"; shift 2 ;;
    --source) SOURCE_DIR="$2"; shift 2 ;;
    --remote) REMOTE="$2"; shift 2 ;;
    --image) IMAGE="$2"; shift 2 ;;
    --image-repo) IMAGE_REPO="$2"; shift 2 ;;
    --pull) PULL=1; shift ;;
    --health-url) HEALTH_URL="$2"; shift 2 ;;
    --health-timeout) HEALTH_TIMEOUT="$2"; shift 2 ;;
    --backup-dir) BACKUP_DIR="$2"; shift 2 ;;
    --skip-backup) SKIP_BACKUP=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -y|--yes) ASSUME_YES=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数：$1（--help 查看用法）" >&2; exit 1 ;;
  esac
done

TS="$(date +%Y%m%d-%H%M%S)"
trap 'rc=$?; printf "[%s] 错误：第 %s 行命令失败（退出码 %s）：%s\n" "$(date +%H:%M:%S)" "$LINENO" "$rc" "$BASH_COMMAND" >&2' ERR
log()  { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }
warn() { printf '[%s] 警告：%s\n' "$(date +%H:%M:%S)" "$*" >&2; }
die()  { printf '[%s] 错误：%s\n' "$(date +%H:%M:%S)" "$*" >&2; exit 1; }

if [[ -n "$REF" && -n "$IMAGE" ]]; then die "--ref 与 --image 只能二选一"; fi
if [[ -z "$REF" && -z "$IMAGE" ]]; then usage; die "请指定 --ref 或 --image"; fi
[[ "$HEALTH_TIMEOUT" =~ ^[0-9]+$ ]] || die "--health-timeout 必须是秒数"

# 必须显式指定项目：s5 等机器上同一 compose 服务名 server 可能属于别的项目（Harbor、测试项目等）
[[ -n "$PROJECT" ]] || die "必须用 --project 显式指定要更新的 compose 项目名（例如 --project gteam），不会自动挑选容器"

command -v docker >/dev/null || die "未找到 docker"
docker compose version >/dev/null 2>&1 || die "需要 docker compose v2（docker compose 子命令）"
command -v curl >/dev/null || die "未找到 curl"

# ---------- 定位部署（优先读运行中容器的 compose 标签） ----------
label_of() { docker inspect -f "{{ index .Config.Labels \"$2\" }}" "$1" 2>/dev/null || true; }

find_running_container() {
  docker ps -q --filter "label=com.docker.compose.service=$SERVICE" --filter "label=com.docker.compose.project=$PROJECT" | head -n 2
}

CIDS="$(find_running_container)"
if [[ "$(printf '%s\n' "$CIDS" | sed '/^$/d' | wc -l)" -gt 1 ]]; then
  die "项目 $PROJECT 里找到多个 $SERVICE 容器，已中止"
fi
CID="$(printf '%s' "$CIDS" | head -n1)"
[[ -n "$CID" ]] || die "项目 $PROJECT 里没找到正在运行的 $SERVICE 容器（请确认 --project 拼写；停着的容器不更新）。本脚本只用于更新已部署的服务，首次安装请用 scripts/install.sh"

LABELED_PROJECT="$(label_of "$CID" com.docker.compose.project)"
[[ "$LABELED_PROJECT" == "$PROJECT" ]] || die "容器所属项目「$LABELED_PROJECT」与 --project「$PROJECT」不一致，已中止"
[[ -n "$DEPLOY_DIR" ]] || DEPLOY_DIR="$(label_of "$CID" com.docker.compose.project.working_dir)"
if [[ ${#COMPOSE_FILES[@]} -eq 0 ]]; then
  IFS=',' read -r -a COMPOSE_FILES <<< "$(label_of "$CID" com.docker.compose.project.config_files)"
fi
if [[ -z "$ENV_FILE" ]]; then
  ENV_FILE="$(label_of "$CID" com.docker.compose.project.environment_file)"
fi
[[ -d "$DEPLOY_DIR" ]] || die "部署目录不存在：$DEPLOY_DIR"
OVERRIDE_FILE="$DEPLOY_DIR/docker-compose.server-image.yml"

# 已有的「镜像固定」覆盖文件不在 config_files 里时补上（上次用本脚本更新过）
BASE_COMPOSE_FILES=()
for f in "${COMPOSE_FILES[@]}"; do
  [[ -z "$f" ]] && continue
  [[ "$(basename "$f")" == "docker-compose.server-image.yml" ]] && continue
  [[ "$f" = /* ]] || f="$DEPLOY_DIR/$f"
  [[ -f "$f" ]] || die "compose 文件不存在：$f"
  BASE_COMPOSE_FILES+=("$f")
done
[[ ${#BASE_COMPOSE_FILES[@]} -gt 0 ]] || die "没有可用的 compose 文件，请用 -f 指定"
if [[ -n "$ENV_FILE" ]]; then
  [[ "$ENV_FILE" = /* ]] || ENV_FILE="$DEPLOY_DIR/$ENV_FILE"
  [[ -f "$ENV_FILE" ]] || die "env 文件不存在：$ENV_FILE"
fi
[[ -n "$BACKUP_DIR" ]] || BACKUP_DIR="$DEPLOY_DIR/backups"

compose_args() {
  local args=(-p "$PROJECT" --project-directory "$DEPLOY_DIR")
  [[ -n "$ENV_FILE" ]] && args+=(--env-file "$ENV_FILE")
  for f in "${BASE_COMPOSE_FILES[@]}"; do args+=(-f "$f"); done
  [[ -f "$OVERRIDE_FILE" ]] && args+=(-f "$OVERRIDE_FILE")
  printf '%s\0' "${args[@]}"
}

# 所有 compose 调用都经过这里：硬性拒绝任何可能删数据的子命令/参数
dc() {
  local a
  for a in "$@"; do
    case "$a" in
      down|rm|kill|-v|--volumes|--remove-orphans|-V|--renew-anon-volumes|prune)
        die "安全保护：拒绝执行 docker compose ... $a" ;;
    esac
  done
  local args=()
  while IFS= read -r -d '' x; do args+=("$x"); done < <(compose_args)
  docker compose "${args[@]}" "$@"
}

run() {
  if [[ $DRY_RUN -eq 1 ]]; then printf '  [dry-run] %s\n' "$*"; return 0; fi
  "$@"
}

# ---------- 当前状态 ----------
OLD_IMAGE_ID="$(docker inspect -f '{{.Image}}' "$CID")"
OLD_IMAGE_REF="$(docker inspect -f '{{.Config.Image}}' "$CID")"

if [[ -z "$HEALTH_URL" ]]; then
  # 读容器的端口绑定配置（容器在重启/已停止时也能读到）
  HOST_PORT="$(docker inspect -f '{{ with index .HostConfig.PortBindings "3000/tcp" }}{{ (index . 0).HostPort }}{{ end }}' "$CID" 2>/dev/null || true)"
  [[ -n "$HOST_PORT" ]] && HEALTH_URL="http://127.0.0.1:$HOST_PORT/health"
fi

# ---------- 核验：目标确实是 gteam 服务端（在任何写入之前：不写锁文件、备份、覆盖文件，不打标签） ----------
real_path() { realpath -m -- "$1"; }

image_repo_of() {
  # "registry:5000/ns/gteam-server:tag" -> "gteam-server"；"sha256:..." -> 原样
  local ref="$1" name
  [[ "$ref" == sha256:* ]] && { echo "$ref"; return; }
  name="${ref%@*}"
  local last="${name##*/}"
  [[ "$last" == *:* ]] && name="${name%:*}"
  echo "${name##*/}"
}

OLD_IMAGE_REPO="$(image_repo_of "$OLD_IMAGE_REF")"
HEALTH_BODY=""
[[ -n "$HEALTH_URL" ]] && HEALTH_BODY="$(curl -sk --max-time 8 "$HEALTH_URL" 2>/dev/null || true)"
IMAGE_OK=0; HEALTH_OK=0
[[ "$OLD_IMAGE_REPO" == "gteam-server" ]] && IMAGE_OK=1
if printf '%s' "$HEALTH_BODY" | grep -Eq '"status"[[:space:]]*:[[:space:]]*"ok"' && printf '%s' "$HEALTH_BODY" | grep -Eq '"timestamp"[[:space:]]*:'; then HEALTH_OK=1; fi
if [[ $IMAGE_OK -eq 0 && $HEALTH_OK -eq 0 ]]; then
  die "目标核验失败：项目 $PROJECT 的 $SERVICE 容器不像 gteam 服务端（镜像 $OLD_IMAGE_REF 的仓库名不是 gteam-server，且 ${HEALTH_URL:-容器没有 3000 端口映射} 没返回 gteam 格式 {status:ok,timestamp}）。未做任何修改"
fi
# 核验通过后才要求有健康检查地址（后面更新完要靠它判断是否回滚）
[[ -n "$HEALTH_URL" ]] || die "无法从容器端口映射推断健康检查地址，请用 --health-url 指定（未做任何修改）"
IMAGE_CHECK="$( [[ $IMAGE_OK -eq 1 ]] && echo "通过（镜像仓库名 gteam-server）" || echo "未通过（镜像 $OLD_IMAGE_REF）")"
HEALTH_CHECK_RESULT="$( [[ $HEALTH_OK -eq 1 ]] && echo "通过（$HEALTH_URL 返回 gteam 格式）" || echo "未通过（$HEALTH_URL 无 gteam 格式响应；服务可能没起来，按镜像判断）")"
VERIFY_RESULT="镜像 $IMAGE_CHECK；/health $HEALTH_CHECK_RESULT"

# 源码目录不能是部署目录或在其里面：脚本会在源码目录 git checkout --detach，不能动到部署目录
if [[ -n "$REF" ]]; then
  [[ -n "$SOURCE_DIR" ]] || SOURCE_DIR="$(cd "$(dirname "$0")/.." && pwd)"
  git -C "$SOURCE_DIR" rev-parse --git-dir >/dev/null 2>&1 || die "--source 不是 git 仓库：$SOURCE_DIR"
  SRC_REAL="$(real_path "$SOURCE_DIR")"
  DEPLOY_REAL="$(real_path "$DEPLOY_DIR")"
  if [[ "$SRC_REAL" == "$DEPLOY_REAL" || "$SRC_REAL" == "$DEPLOY_REAL"/* || "$DEPLOY_REAL" == "$SRC_REAL"/* ]]; then
    die "--source（$SRC_REAL）与部署目录（$DEPLOY_REAL）相同或互相包含，拒绝在部署目录里 git checkout；请用单独的源码目录，或改用 --image"
  fi
  [[ -f "$SOURCE_DIR/apps/server/Dockerfile" ]] || die "源码目录里没有 apps/server/Dockerfile：$SOURCE_DIR"
fi

dc config -q >/dev/null || die "compose 配置校验失败"
dc ps --status running --services 2>/dev/null | grep -qx "$DB_SERVICE" || die "数据库服务 $DB_SERVICE 未在运行，无法备份"

# 核验全部通过后定回滚标签名；备份目录和锁在用户确认之后才建
[[ -n "$BACKUP_DIR" ]] || BACKUP_DIR="$DEPLOY_DIR/backups"
ROLLBACK_TAG="$IMAGE_REPO:rollback-$TS"
LOCK_FILE="$BACKUP_DIR/.server-update.lock"

cat <<PLAN
========== gteam 服务端更新计划 ==========
项目           : $PROJECT
部署目录       : $DEPLOY_DIR
compose 文件   : ${BASE_COMPOSE_FILES[*]}$( [[ -f "$OVERRIDE_FILE" ]] && printf ' + %s' "$OVERRIDE_FILE")
env 文件       : ${ENV_FILE:-（无）}（沿用，不修改）
更新服务       : $SERVICE（--no-deps，其它容器不动）
当前镜像       : $OLD_IMAGE_REF ($OLD_IMAGE_ID)
回滚标签       : $ROLLBACK_TAG
目标核验       : $VERIFY_RESULT
新版本来源     : $( [[ -n "$REF" ]] && echo "源码 $SOURCE_DIR @ $REF（远端 $REMOTE）" || echo "镜像 $IMAGE" )
数据库备份     : $( [[ $SKIP_BACKUP -eq 1 ]] && echo "跳过（--skip-backup）" || echo "$BACKUP_DIR/${PROJECT}-db-$TS.dump（pg_dump -Fc）" )
健康检查       : $HEALTH_URL（超时 ${HEALTH_TIMEOUT}s，失败自动回滚）
不会执行       : down / rm / -v / 删除卷 / 清数据
==========================================
PLAN

if [[ $DRY_RUN -eq 0 && $ASSUME_YES -eq 0 ]]; then
  read -r -p "确认执行？输入 yes 继续：" answer
  [[ "$answer" == "yes" ]] || die "已取消"
fi

# 用户确认之后才写文件：建备份目录并拿锁（取消或演练都不会留下目录和锁文件）。
# 锁用 flock，进程退出即释放；锁文件本身留着是正常的，下次更新复用。
if [[ $DRY_RUN -eq 0 ]]; then
  mkdir -p "$BACKUP_DIR"
  chmod 700 "$BACKUP_DIR" 2>/dev/null || true
  if command -v flock >/dev/null; then
    exec 9>"$LOCK_FILE"
    flock -n 9 || die "另一个更新正在进行（$LOCK_FILE）"
  fi
fi


# ---------- 1. 准备新镜像 ----------
NEW_IMAGE=""
NEW_REV=""
if [[ -n "$REF" ]]; then
  log "1/5 拉取代码：git fetch $REMOTE $REF"
  run git -C "$SOURCE_DIR" fetch "$REMOTE" "$REF" || die "git fetch 失败"
  if [[ $DRY_RUN -eq 1 ]]; then
    NEW_REV="<FETCH_HEAD>"
  else
    NEW_REV="$(git -C "$SOURCE_DIR" rev-parse FETCH_HEAD)"
    if [[ -n "$(git -C "$SOURCE_DIR" status --porcelain --untracked-files=no)" ]]; then
      die "源码目录有未提交的改动，拒绝检出：$SOURCE_DIR"
    fi
    git -C "$SOURCE_DIR" checkout -q --detach "$NEW_REV"
  fi
  if [[ $DRY_RUN -eq 1 ]]; then NEW_IMAGE="$IMAGE_REPO:<commit前12位>"; else NEW_IMAGE="$IMAGE_REPO:${NEW_REV:0:12}"; fi
  log "    构建镜像 $NEW_IMAGE（commit $NEW_REV）"
  run docker build -f "$SOURCE_DIR/apps/server/Dockerfile" -t "$NEW_IMAGE" \
    --label "org.opencontainers.image.revision=$NEW_REV" "$SOURCE_DIR" || die "镜像构建失败（运行中的服务未改动）"
else
  NEW_IMAGE="$IMAGE"
  if [[ $PULL -eq 1 ]]; then
    log "1/5 拉取镜像 $NEW_IMAGE"
    run docker pull "$NEW_IMAGE" || die "docker pull 失败（运行中的服务未改动）"
  else
    log "1/5 使用本地镜像 $NEW_IMAGE"
    [[ $DRY_RUN -eq 1 ]] || docker image inspect "$NEW_IMAGE" >/dev/null 2>&1 || die "本地没有镜像 $NEW_IMAGE（可加 --pull）"
  fi
fi

# ---------- 2. 给旧镜像打回滚标签 ----------
log "2/5 旧镜像打回滚标签：$ROLLBACK_TAG"
run docker tag "$OLD_IMAGE_ID" "$ROLLBACK_TAG"

# ---------- 3. 备份数据库 ----------
BACKUP_FILE=""
if [[ $SKIP_BACKUP -eq 1 ]]; then
  warn "3/5 已跳过数据库备份（--skip-backup）"
else
  BACKUP_FILE="$BACKUP_DIR/${PROJECT}-db-$TS.dump"
  log "3/5 备份数据库到 $BACKUP_FILE"
  if [[ $DRY_RUN -eq 1 ]]; then
    printf '  [dry-run] docker compose exec -T %s sh -c '\''pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc'\'' > %s\n' "$DB_SERVICE" "$BACKUP_FILE"
  else
    ( umask 077; dc exec -T "$DB_SERVICE" sh -c 'pg_dump -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-${POSTGRES_USER:-postgres}}" -Fc' > "$BACKUP_FILE.part" ) \
      || { rm -f "$BACKUP_FILE.part"; die "数据库备份失败，已中止（运行中的服务未改动）"; }
    [[ "$(head -c 5 "$BACKUP_FILE.part")" == "PGDMP" ]] || { rm -f "$BACKUP_FILE.part"; die "备份文件格式不对，已中止"; }
    TOC_LINES="$(dc exec -T "$DB_SERVICE" pg_restore -l < "$BACKUP_FILE.part" | grep -vc '^;' || true)"
    [[ "${TOC_LINES:-0}" -gt 0 ]] || { rm -f "$BACKUP_FILE.part"; die "备份文件校验失败（pg_restore -l 为空），已中止"; }
    mv "$BACKUP_FILE.part" "$BACKUP_FILE"
    log "    备份完成：$(du -h "$BACKUP_FILE" | cut -f1)，$TOC_LINES 个对象"
  fi
fi

# ---------- 4. 只重建 server ----------
write_override() {
  local image="$1"
  if [[ $DRY_RUN -eq 1 ]]; then printf '  [dry-run] 写入 %s：services.%s.image=%s\n' "$OVERRIDE_FILE" "$SERVICE" "$image"; return; fi
  cat > "$OVERRIDE_FILE.tmp" <<YAML
# 由 scripts/server-update.sh 生成：固定 $SERVICE 使用的镜像。手动执行 docker compose 时请同时带上本文件（-f）。
# 更新时间：$(date '+%Y-%m-%d %H:%M:%S %Z')
services:
  $SERVICE:
    image: $image
    pull_policy: never
YAML
  mv "$OVERRIDE_FILE.tmp" "$OVERRIDE_FILE"
}

recreate() {
  if [[ $DRY_RUN -eq 1 ]]; then printf '  [dry-run] docker compose -p %s ... up -d --no-deps --no-build --force-recreate %s\n' "$PROJECT" "$SERVICE"; return 0; fi
  dc up -d --no-deps --no-build --force-recreate "$SERVICE"
}

health_check() {
  local deadline=$(( $(date +%s) + HEALTH_TIMEOUT )) code
  [[ $DRY_RUN -eq 1 ]] && { printf '  [dry-run] 轮询 %s 直到 HTTP 200（最多 %ss）\n' "$HEALTH_URL" "$HEALTH_TIMEOUT"; return 0; }
  while (( $(date +%s) < deadline )); do
    code="$(curl -sk -o /dev/null -w '%{http_code}' --max-time 5 "$HEALTH_URL" || true)"
    if [[ "$code" == "200" ]]; then return 0; fi
    sleep 3
  done
  return 1
}

PREV_OVERRIDE=""
[[ -f "$OVERRIDE_FILE" ]] && PREV_OVERRIDE="$(cat "$OVERRIDE_FILE")"

log "4/5 只重建 $SERVICE（镜像 $NEW_IMAGE，卷与 env 文件保持不变）"
write_override "$NEW_IMAGE"
UP_OK=1
recreate || UP_OK=0

# ---------- 5. 健康检查 / 自动回滚 ----------
RESULT="成功"
[[ $DRY_RUN -eq 1 ]] && RESULT="演练（--dry-run，未做任何修改）"
EXIT_CODE=0
if [[ $UP_OK -eq 1 ]] && { log "5/5 健康检查 $HEALTH_URL（最多 ${HEALTH_TIMEOUT}s）"; health_check; }; then
  log "    健康检查通过"
else
  warn "新版本启动或健康检查失败，最近日志："
  dc logs --tail 40 "$SERVICE" >&2 || true
  warn "自动回滚到 $ROLLBACK_TAG"
  write_override "$ROLLBACK_TAG"
  if recreate && health_check; then
    RESULT="失败，已自动回滚到更新前版本"
    EXIT_CODE=2
  else
    RESULT="失败，且回滚后健康检查也未通过，需要人工处理"
    EXIT_CODE=3
  fi
fi

NEW_CID="$(find_running_container | head -n1)"
RUNNING_IMAGE="$( [[ -n "$NEW_CID" ]] && docker inspect -f '{{.Config.Image}}' "$NEW_CID" || echo '?')"

cat <<SUMMARY

========== 更新结果：$RESULT ==========
项目 / 服务    : $PROJECT / $SERVICE
更新前镜像     : $OLD_IMAGE_REF（回滚标签 $ROLLBACK_TAG）
目标镜像       : $NEW_IMAGE${NEW_REV:+（commit $NEW_REV）}
当前运行镜像   : $RUNNING_IMAGE
数据库备份     : ${BACKUP_FILE:-（未备份）}
健康检查       : $HEALTH_URL
镜像固定文件   : $OVERRIDE_FILE
手动回滚       : $SCRIPT_NAME --project $PROJECT --image $ROLLBACK_TAG -y
数据库恢复     : 回滚镜像不会回退数据库结构/数据；如确需恢复，请先人工评估后用
                 pg_restore 从上述备份恢复（本脚本不会自动恢复或清空数据库）
======================================
SUMMARY
exit $EXIT_CODE
