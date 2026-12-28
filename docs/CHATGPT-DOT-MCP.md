# GTeam 远程 MCP 与 ChatGPT Dot 原生事件接入指南

本文档说明如何部署与配置 GTeam 服务端，使 **ChatGPT Dot** 通过标准 **Streamable HTTP MCP（`/mcp`）**、**OAuth 2.0（含动态客户端注册 + PKCE S256）** 与 **MCP Events（Standard Webhooks）** 接入 GTeam 项目群聊与文档。

现有本地 IDE 的 stdio MCP（`packages/mcp-server`）保持 100% 兼容，无需更改配置。

---

## 1. 架构与能力概览

```
GTeam 群聊 @个人Bot / 引用回复 Bot / 新建 Bot 任务
  → bot_events 持久化（仅人类触发，防止自循环与跨 Bot 乒乓）
  → MCP Events 订阅过滤（严格按 projectId + botId + eventName）
  → Standard Webhooks 签名 + 防 SSRF 安全 HTTPS 投递（<= 256 KiB）
  → ChatGPT Dot 唤醒
  → 通过 OAuth 2.0 授权的远程 MCP 工具（POST /mcp）读上下文 / 查文档 / 以 Bot 身份回复原群聊
```

### 服务端公开端点

| 路径 | 说明 |
| --- | --- |
| `GET /.well-known/oauth-protected-resource` | RFC 9728 受保护资源元数据（`resource: <PUBLIC_BASE_URL>/mcp`） |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 OAuth 授权服务器元数据 |
| `POST /oauth/register` | RFC 7591 动态客户端注册（ChatGPT 自定义 MCP 必需） |
| `GET / POST /oauth/authorize` | 授权码 + PKCE S256 登录与细粒度授权页（可选项目组、个人 Bot、Scope） |
| `POST /oauth/token` | 换取 / 刷新 Access Token（仅存 SHA-256 哈希） |
| `POST /oauth/revoke` | RFC 7009 令牌撤销 |
| `POST /mcp` | Streamable HTTP MCP 端点（`tools/*` 与 `events/list`、`events/subscribe`、`events/unsubscribe`） |

### 远程 MCP 工具隔离与权限 Scope

远程 `/mcp` 仅暴露云端安全工具，**绝不暴露**桌面凭据助手、本地文件系统或本地 Git 仓库操作工具：

- `mcp:read`：`gteam_list_authorized_scope`、`gteam_get_project_context`、`gteam_search_docs`、`gteam_read_doc`、`gteam_chat_list`、`gteam_list_tasks`
- `mcp:docs:write`：`gteam_create_doc`、`gteam_update_doc`
- `mcp:chat:write`：`gteam_chat_reply`（严格绑定已授权个人 Bot，支持 `subscriptionId + eventId` 去重）
- `mcp:tasks:write`：`gteam_report_progress`
- `mcp:events`：`events/list`、`events/subscribe`、`events/unsubscribe`（支持 `chat.mention`、`chat.reply`、`bot_task.created`）

---

## 2. 服务端部署与 HTTPS 反向代理配置

ChatGPT 远程 MCP 与 MCP Events 回调要求服务端具备**公网可访问的 HTTPS 域名**，并且服务端自身需要能访问公网 HTTPS 回调地址。

### 环境变量

```env
NODE_ENV=production
JWT_SECRET=<至少32位随机强密钥>
PUBLIC_BASE_URL=https://gteam.example.com
DATABASE_URL=postgresql://gteam:gteam@postgres:5432/gteam
```

> 说明：`PUBLIC_BASE_URL` 也可在管理后台「系统参数 → 对外访问地址」中配置。`signing_secret` 使用基于 `JWT_SECRET` 派生的 AES-256-GCM 密钥加密落库。

可选：若服务器无法直接访问 ChatGPT 的事件回调地址，可为 MCP Events 的回调验证与事件推送单独配置出站 HTTPS 代理：

```env
# 优先使用 MCP_EVENTS_HTTPS_PROXY；未设置时回退到 HTTPS_PROXY。留空则直连。
MCP_EVENTS_HTTPS_PROXY=http://proxy.example.com:8080
```

代理只影响服务端主动发出的事件回调。目标回调仍必须是公网 `https://` 地址，私网、回环和云元数据地址仍会被拒绝；经代理转发时仍校验证书与目标主机名。代理地址里的用户名和密码不会写入日志。

### Nginx 反向代理示例

```nginx
server {
    listen 443 ssl http2;
    server_name gteam.example.com;

    ssl_certificate     /etc/letsencrypt/live/gteam.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/gteam.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }

    location /ws {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
    }
}
```

### 数据库迁移

服务端启动时 `initDatabase()` 会自动执行幂等迁移 `20261228_010_mcp_remote_and_events`，新建 6 张表（`mcp_oauth_clients`、`mcp_oauth_codes`、`mcp_oauth_tokens`、`mcp_event_subscriptions`、`mcp_event_deliveries`、`mcp_event_reply_dedup`），不影响既有数据。

---

## 3. ChatGPT Dot 接入步骤

1. 在 GTeam 管理后台 `https://<域名>/admin/` → **ChatGPT Dot / MCP Events** 确认已显示真实 HTTPS MCP URL（`https://<域名>/mcp`）。
2. 打开 ChatGPT → 插件设置 → **添加自定义 MCP 服务器** → 粘贴 `https://<域名>/mcp`，鉴权方式选择 **OAuth**。
3. 在弹出的 GTeam 授权页使用个人 GTeam 账号登录，精确勾选：
   - 要授权的 **项目组**
   - 要授权的 **个人 Bot 席位**（用于监听与发言）
   - 最小必要 **Scopes**（如 `mcp:read mcp:chat:write mcp:events`）
4. 安装完成后，在插件详情确认可发现工具与 `chat.mention` / `chat.reply` / `bot_task.created` 事件。
5. 在 ChatGPT Dot 中为指定项目组和个人 Bot 开启事件监听；之后在 GTeam 群聊中 `@个人Bot` 或引用回复 Bot 消息即可唤醒 Dot 并以 Bot 身份自动回复。

---

## 4. 安全与联调验收清单

- [ ] `GET /.well-known/oauth-protected-resource` 与 `GET /.well-known/oauth-authorization-server` 返回正确 HTTPS URL。
- [ ] 未携带 Token 请求 `POST /mcp` 返回 `401` 且携带 `WWW-Authenticate: Bearer resource_metadata="..."`。
- [ ] OAuth 动态注册 + PKCE S256 授权成功；越权项目、越权 Bot、缺失 Scope、已过期或已撤销 Token 均被拒绝。
- [ ] `events/subscribe` 完成单次签名 challenge 验证；恶意回调（HTTP、内网/环回/链路本地 IP、IPv6 ULA、3xx 重定向、超 256 KiB）均返回 `-32015 CallbackEndpointError` 且不激活订阅。
- [ ] 群聊 `@Bot` 与引用回复 Bot 消息可触发 Standard Webhooks 签名投递（`webhook-id` / `webhook-timestamp` / `webhook-signature` / `X-MCP-Subscription-Id`），Dot 以 Bot 身份回复且不产生自循环或跨 Bot 乒乓循环。
- [ ] `events/unsubscribe` 与管理后台「撤销订阅」立即停止后续投递。
