# 待 Hunter 确认的 CI 改动（补丁）

`.github/workflows/ci.yml` 的改动需要 Hunter 点头，且推送 workflow 文件需要带 `workflow` 权限的令牌，所以这里只放补丁，不直接改 workflow。

确认后在仓库根目录执行（用有 workflow 权限的账号提交）：

```bash
git apply docs/ci-proposals/0001-updater-latest-json.patch
git apply docs/ci-proposals/0002-node-22.patch   # 可选，先 0001 再 0002 也能依次应用
git apply docs/ci-proposals/0003-release-title-gteam.patch   # 可选，必须在 0001 之后应用
```

| 补丁 | 作用 |
| --- | --- |
| `0001-updater-latest-json.patch` | macOS 打包后核对 ad-hoc 签名和更新包；Release 里先生成并验签 `latest.json` 再发布（不再「先发布、后补 latest.json」） |
| `0002-node-22.patch` | CI 的 Node 从 18 升到 22（与服务端 Dockerfile 的 node:22 一致），`.nvmrc` 同步。桌面端测试已能在 Node 18 上通过（测试加了 crypto/CustomEvent 的 polyfill），所以这个升级不阻塞发版，只是对齐版本 |
| `0003-release-title-gteam.patch` | 新建 Release 的标题从 `gteam v…` 改成 `GTeam v…`（产品显示名；ci.yml 里唯一一处用户可见的产品名）。已发布的 Release 标题不会被改动 |
