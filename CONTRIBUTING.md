# 贡献

## 拉取请求

用简体中文写 PR 说明。面向用户的变化放在 `## 更新说明` 里；这一节会在发版时写进 Release 正文。没有用户能感知的变化时，写「无用户可见变化」。

## 发布桌面端

合并到 `main` 只跑持续集成：测试、服务端镜像检查，以及 Linux 桌面构建。版本号不会自动增加，也不会发布 GitHub Release。

发布由人手动触发，流水线仍会：

- 读取最新的 `vX.Y.Z` 标签，把补丁号加一，写进桌面端的版本号
- 构建 macOS（Intel 和 Apple 芯片）、Windows、Linux 四个安装包
- 汇总自上一正式版以来所有已合并 PR 的「更新说明」
- 创建 Release，并上传自动更新用的 `latest.json`

### 自动更新（latest.json 与签名）

客户端检查更新读 `https://github.com/ncwtf/gteam/releases/latest/download/latest.json`，也就是「最新正式 Release」里的 `latest.json`。所以：

- 每个正式 Release 都必须带 `latest.json`，以及它引用的四个更新包（macOS 两个 `.app.tar.gz`、Windows `-setup.exe`、Linux `.AppImage`）和各自的 `.sig`。缺一个，客户端就会提示「未找到更新信息」。
- `.sig` 由打包时的私钥（仓库 Secret `TAURI_SIGNING_PRIVATE_KEY`，密码在 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`）生成，客户端用 `tauri.conf.json` 里的公钥验证。私钥只放在 CI，不进仓库、不进聊天、不进日志。
- macOS 包在打包时就由 Tauri 做 ad-hoc 签名（`bundle.macOS.signingIdentity = "-"`），`.app.tar.gz` 和它的 `.sig` 是在签名之后生成的。**不要**在拿到产物后再本地重新签名/重新压缩：压缩包一变，`.sig` 就对不上，客户端会报「签名校验失败」，而重新生成 `.sig` 需要私钥。
- 发布前可以离线检查：`node .github/scripts/verify-updater.mjs --latest latest.json --assets release-assets --config apps/desktop/src-tauri/tauri.conf.json --version vX.Y.Z`（只用公钥）。

在 GitHub 上：Actions → CI → Run workflow → 分支选 `main`。

命令行：

```bash
gh workflow run ci.yml --ref main
```

推送一个已经存在的 `v*` 标签会按这个标签再发布一次，不会在这个版本号上再加一。日常发版用上面的手动运行即可。
