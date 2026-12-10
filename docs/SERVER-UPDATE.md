# 服务端一键更新：scripts/server-update.sh

用于**已经用 docker compose 部署好的** gteam 服务端，在服务器上用一条命令升级 server。首次安装仍用 `scripts/install.sh`。

## 它会做什么（按顺序）

1. **准备新镜像**：`--ref <分支/tag/commit>` 时在源码目录 `git fetch` 并检出该版本，`docker build` 出 `gteam-server:<commit 前 12 位>`；或用 `--image <镜像>` 直接使用已有镜像（`--pull` 先拉取）。
2. **旧镜像打回滚标签**：当前运行的 server 镜像打成 `gteam-server:rollback-<时间>`。
3. **备份数据库**：`pg_dump -Fc` 到 `<部署目录>/backups/<项目>-db-<时间>.dump`（目录 700、文件 600），并用 `pg_restore -l` 校验；备份失败直接中止，不动运行中的服务。
4. **只重建 server**：写 `<部署目录>/docker-compose.server-image.yml` 固定 server 镜像，执行 `docker compose up -d --no-deps --no-build --force-recreate server`。postgres 等其它容器不重启，数据卷、上传卷、env 文件原样沿用。
5. **健康检查**：轮询 `/health`（默认取 server 容器 3000 端口映射：`http://127.0.0.1:<端口>/health`），超时（默认 120 秒）或启动失败 → 自动切回回滚标签镜像并再次检查。
6. **打印结果摘要**：前后镜像、备份文件、回滚命令。

退出码：`0` 成功；`2` 新版本失败但已自动回滚；`3` 回滚后仍不健康（需人工处理）；`1` 其它错误（此时运行中的服务未被改动）。

## 目标核验（防止动到别的项目）

- **必须显式写 `--project <项目名>`**，不写直接拒绝，不会自动挑一个叫 `server` 的容器。只在该项目里找**正在运行**的 `server` 容器，并核对容器的 compose 项目标签。
- 在任何写入之前核验目标是 gteam 服务端，满足其一即可：
  - 当前运行镜像的仓库名是 `gteam-server`（如 `gteam-server:d05c218-cors`）；
  - `/health` 返回 gteam 格式 `{"status":"ok","timestamp":...}`。
  两者都不满足就中止，不打回滚标签、不建备份目录、不写锁文件和覆盖文件。
- `--ref` 模式下，`--source` 不能是部署目录、在部署目录里，或包含部署目录（脚本会在源码目录 `git checkout --detach`）。
- 锁文件改放在备份目录里（`backups/.server-update.lock`）。备份目录和锁文件在你输入 yes（或带 `-y`）之后才创建；演练或回答「不」都不会留下它们。锁用 flock，进程退出即释放，锁文件本身留在目录里是正常的，下次更新复用。

## 绝不会做的事

- 不执行 `docker compose down`、`rm`、`-v/--volumes`、`--remove-orphans`（脚本内对所有 compose 调用做了硬性拦截）。
- 不删除、不清空任何卷或数据库；回滚只换镜像，**不会自动恢复数据库**。如确需回退数据，请人工评估后用备份 `pg_restore`。
- 不修改、不打印 env 文件内容。

## 常用命令

```bash
# 先演练（只打印计划，不做任何修改）
sudo scripts/server-update.sh --project gteam --ref main --dry-run

# 从源码某个分支/commit 构建并更新（服务器能访问 git 远端时）
sudo scripts/server-update.sh --project gteam --source /opt/gteam-src --ref v0.3.1

# 服务器访问不了 GitHub：在别处生成 git bundle 拷过来
git bundle create gteam.bundle <分支>            # 在能访问 GitHub 的机器上
sudo scripts/server-update.sh --project gteam --source /opt/gteam-src --remote /tmp/gteam.bundle --ref <分支>

# 用现成镜像（docker load / 镜像仓库）
sudo scripts/server-update.sh --project gteam --image gteam-server:abc123 -y

# 手动回滚到上次更新前
sudo scripts/server-update.sh --project gteam --image gteam-server:rollback-20261210-105549 -y
```

compose 项目名、compose 文件、env 文件、部署目录默认从正在运行的 server 容器的 compose 标签读取，与当初 `docker compose up` 时一致；也可用 `--dir`、`-f`、`--env-file` 显式指定。

**注意**：更新后 server 镜像由 `docker-compose.server-image.yml` 固定。以后手动执行 docker compose 时请带上它，例如
`docker compose -p gteam --env-file <env> -f docker-compose.yml -f docker-compose.server-image.yml ps`。

## 测试记录（2026-12-10，box 上独立 compose 项目，端口 28000/28001，与线上无关）

- 从 `a124dfe` 镜像 `--ref fix/batch1b-selfupdate-tz-20261210` 更新：构建、备份（72K，171 个对象）、只重建 server、健康检查通过；postgres 容器 ID、卷、env 文件不变，已有用户登录正常、时间值不变。
- `--image` 指向故意启动即退出的镜像、`--health-timeout 30`：健康检查失败 → 自动回滚到 `rollback-<时间>` 镜像 → 健康，退出码 2，数据不变。
- `scripts/server-update.test.sh`：假 docker 下验证演练不调用任何修改性命令、脚本中不存在 down/-v。
