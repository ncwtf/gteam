# 待 Hunter 确认的 CI 改动（补丁）

`.github/workflows/ci.yml` 的改动需要 Hunter 点头，且推送 workflow 文件需要带 `workflow` 权限的令牌，所以这里只放补丁，不直接改 workflow。

确认后在仓库根目录执行（用有 workflow 权限的账号提交）：

```bash
git apply docs/ci-proposals/0001-updater-latest-json.patch
```

| 补丁 | 作用 |
| --- | --- |
| `0001-updater-latest-json.patch` | macOS 打包后核对 ad-hoc 签名和更新包；Release 里先生成并验签 `latest.json` 再发布（不再「先发布、后补 latest.json」） |
