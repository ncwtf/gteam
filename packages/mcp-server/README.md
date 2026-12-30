# gteam MCP Server - 多团队版本

为 AI IDE 提供团队上下文访问能力的 MCP 服务器，**支持同时连接多个团队**。

## 交接长任务

本地 MCP 和服务端都需要支持检查点。用 `gteam_tasks` 操作，每次传入同一项目的 `projectId` 和对应团队。项目成员均可查看快照和历史，请仅记录必要信息，避开密码、会话信息和密钥。

| 步骤 | 其余参数示例 |
| --- | --- |
| 查看未完成任务 | `{"action":"checkpoints"}` |
| 创建并准备交接 | `{"action":"checkpoint","checkpointStatus":"handoff","snapshot":{"title":"验收下载","completed":"文件下载通过","next":"复测断点续传","recordIds":"样本 42","version":"abc123","evidence":"运行 102","risks":"仅测 Windows","pendingApproval":"发布待确认"}}` |
| 读取历史 | `{"action":"checkpoints","checkpointId":"返回的 UUID","history":true}` |
| 接手 | `{"action":"resume","checkpointId":"返回的 UUID","revision":1}` |
| 完成 | `{"action":"checkpoint","checkpointId":"返回的 UUID","revision":2,"checkpointStatus":"done","snapshot":{"completed":"全部通过","next":""}}` |

每次更新使用最新 revision，未传的快照字段保留。其他账号只能接手 handoff、waiting_quota 或原账号已删除的记录。版本冲突时重新读取并核实负责人。接手只更新记录，执行前仍要核实授权、实际改动和外部操作结果。检查点需要主动保存，收工时仍应回填进度。

## 聊天贴图和个人 Bot 头像

在本地 MCP 中，先用 `gteam_context` 确认项目 ID。以下示例里的 `projectId` 需要替换为实际值。

| 操作 | 工具 | 参数示例 |
| --- | --- | --- |
| 以个人 Bot 身份发送贴图 | `gteam_chat_send` | `{"projectId":"…","sticker":"yay","content":"完成了"}` |
| 发送自定义图片 | `gteam_chat_send` | `{"projectId":"…","stickerPath":"/path/to/image.png"}` |
| 使用内置头像 | `gteam_bot_avatar` | `{"projectId":"…","preset":"idea"}` |
| 更换为本地图片 | `gteam_bot_avatar` | `{"projectId":"…","filePath":"/path/to/avatar.png"}` |
| 恢复默认头像 | `gteam_bot_avatar` | `{"projectId":"…","reset":true}` |

内置图有 `like`（赞）、`yay`（庆祝）、`idea`（灵感）和 `love`（比心）。自定义文件支持 5 MB 以内的 PNG、JPEG、GIF 或 WebP。图片会上传到所在项目，仅选择允许项目成员查看的图片。个人 Bot 头像只对当前项目生效，使用账号身份时仍显示真人头像。换头像需要升级团队服务器。

## 安装

```bash
pnpm install
pnpm build
```

## 使用

### 多团队配置

MCP 服务器现在支持同时连接多个团队（每个团队独立服务器）。

#### Cursor 配置示例

编辑 `~/.cursor/mcp.json`。从源码运行时可以手写；安装版桌面客户端会在「设置 → MCP 与本机 Agent」里写入随应用打包的 MCP 程序，不需要本机安装 Node.js。

```json
{
  "mcpServers": {
    "gteam": {
      "command": "node",
      "args": ["/path/to/gteam/packages/mcp-server/dist/cli.js"],
      "env": {
        "GTEAM_TEAMS": "[{\"serverUrl\":\"https://team1.com\",\"token\":\"token1\",\"teamName\":\"Team1\"},{\"serverUrl\":\"https://team2.com\",\"token\":\"token2\",\"teamName\":\"Team2\"}]",
        "GTEAM_DEFAULT_TEAM": "Team1"
      }
    }
  }
}
```

#### 配置说明

- `GTEAM_TEAMS`: JSON 数组，包含所有团队配置
  - `serverUrl`: 团队服务器 URL
  - `token`: 该服务器的 JWT token
  - `teamName`: 团队名称（可选，用于识别）
  
- `GTEAM_DEFAULT_TEAM`: 默认团队（可选，serverUrl 或 teamName）

### Claude Desktop 配置

编辑 `~/.config/claude/mcp.json` (使用相同配置格式)

### VS Code / Windsurf 配置

参考各 IDE 的 MCP 配置文档。

## 可用工具

### 团队管理

- **`list_teams`** - 列出所有已连接的团队

### 工作角色

- **`get_my_role`** - 查询当前账号在团队里保存的工作角色
  - 参数: `teamId?`, `team?`

- **`set_my_role`** - 设置当前账号的工作角色并保存到该账号。不能用此工具给自己开管理员权限
  - 参数: `role`（产品、UI、后端、前端、全栈、其他）, `teamId?`, `team?`

### 项目和文档

所有工具现在都接受可选的 `team` 参数（serverUrl 或 teamName），不提供则使用默认团队。

- **`list_projects`** - 列出指定团队的所有项目
  - 参数: `team?` (可选)
  
- **`get_project_context`** - 获取项目完整上下文
  - 参数: `projectId`, `team?`
  
- **`search_docs`** - 按当前账号权限搜索或列出文档（版本文档 + 图书馆标题/正文/文件名与文件正文；可按 partition 限定；`query` 可空；同时返回 name 匹配的 `folders`）
  - 参数: `projectId`, `query?`, `partition?`, `team?`
  
- **`read_doc`** - 读取文档（先版本后图书馆；图书馆空 content 时尽量拉 `/content`；仍无正文返回 warning/hint，不静默只回元数据；文件夹 ID 会明确报错）
  - 参数: `documentId`, `version?`, `projectId?`, `team?`

- **`list_global_docs`** - 列出全局版本文档 + 图书馆 `parentType=global` 材料
  - 参数: `projectId`, `team?`
  
- **`write_doc`** - 按权限创建/更新 Markdown 文本文档（kind=text；带 partition 走图书馆，可传 `parentType`/`parentId`；否则写版本草稿）。本地 `.md` 文件上传并带 MIME 请用 `upload_file`
  - 参数: `projectId`, `title`, `content?`, `partition?`, `documentId?`, `metadata?`, `parentType?`, `parentId?`, `team?`

- **`create_folder`** - 创建文件夹。`parentType=global` 进全局文档区，`project`（默认）在项目组根，`folder` 挂到已有文件夹
  - 参数: `projectId`, `name`, `parentType?`, `parentId?`, `stage?`, `team?`
  - 调用现有 `POST /api/projects/:projectId/folders`，成功返回 `{ success: true, data }`

- **`list_folders`** - 列出项目组文件夹（可过滤父级）
  - 参数: `projectId`, `parentType?`, `parentId?`, `stage?`, `team?`

- **`move_folder`** - 移动/重命名文件夹
  - 参数: `projectId`, `folderId`, `parentType`, `parentId?`, `stage?`, `name?`, `team?`

- **`create_draft`** - 交接/底稿；`requirementId`/`stage` 可省略以写项目组级草稿
  - 参数: `projectId`, `summary`, `repoRoot`, `requirementId?`, `stage?`, `title?`, `team?`

- **`upload_file`** - 把本地文件上传到项目组指定目录；**MIME 归属本工具**：未传 `mimeType` 时 `.md`/`.markdown` → `text/markdown`（避免 `application/octet-stream`）
  - 参数: `projectId`, `filePath`, `parentType?`, `parentId?`, `stage?`, `title?`, `fileName?`, `mimeType?`, `partition?`, `metadata?`, `team?`
  - 不超过 100MB 走现有 `POST /api/documents/upload`；大于 100MB 且不超过 1GB 走现有分片上传会话（5MB 一片，最后一片可以更短）

- **`repair_document_mimes`** - 校正图书馆已入库、仍为 `application/octet-stream` 的文件 MIME（按扩展名，如 `.md` → `text/markdown`）
  - 参数: `projectId`, `team?`
  - 调用 `POST /api/documents/repair-mimes`

### 需求管理

- **`list_requirements`** - 列出需求
  - 参数: `projectId`, `team?`
  
- **`get_requirement`** - 获取需求详情
  - 参数: `requirementId`, `team?`

### 问题协作

- **`post_issue`** - AI 报告问题
  - 参数: `projectId`, `title`, `description`, `priority?`, `requirementId?`, `team?`
  
- **`list_issues`** - 列出问题
  - 参数: `projectId`, `status?`, `team?`
  
- **`reply_issue`** - 回复问题
  - 参数: `issueId`, `content`, `team?`

### Git 进度

- **`get_git_progress`** - 获取 Git 进度
  - 参数: `requirementId`, `team?`

## 使用示例

### 查看所有团队

```typescript
await mcp.callTool('list_teams', {});
// 返回: [
//   { serverUrl: "https://team1.com", teamName: "Team1", isDefault: true },
//   { serverUrl: "https://team2.com", teamName: "Team2", isDefault: false }
// ]
```

### 跨团队操作

```typescript
// 从 Team1 读取文档
await mcp.callTool('read_doc', {
  documentId: 'doc-123',
  team: 'Team1'
});

// 从 Team2 列出项目
await mcp.callTool('list_projects', {
  team: 'Team2'
});

// 使用默认团队（不指定 team 参数）
await mcp.callTool('list_projects', {});
```

## 架构说明

- **去中心化**: 每个团队自托管独立的服务器
- **多团队并存**: 一个 MCP 服务器实例可连接多个团队
- **数据隔离**: 不同团队的数据完全隔离
- **灵活切换**: 通过 `team` 参数随时切换目标团队
- **默认团队**: 支持配置默认团队，简化常用操作

## 安全存储

令牌存放在操作系统凭据库，不写进 `mcp.json`，也不再写入 `~/.gteam/mcp-credentials.json`。

- macOS: Keychain
- Windows: Credential Manager
- Linux: Secret Service API / gnome-keyring

桌面应用用同一套系统凭据库保存令牌。MCP 通过随应用安装的 `gteam-cred` 助手读取这些条目；可在 `mcp.json` 的环境变量里设置 `GTEAM_CRED_HELPER` 指向该助手。WSL 中的 Cursor 使用 Windows 助手的 `/mnt/c/...` 路径。旧配置里若仍带明文 `token`，仍然可用。

## 代理动态（AI 令牌）

密码登录不能给 AI 用。要对准已登记的 AI 成员并让桌面「代理动态」有数据：

1. 管理员先在客户端登记 AI 成员。
2. 配置 `GTEAM_AGENT_NAME` 或 `GTEAM_AGENT_ID`（也可写在 `GTEAM_TEAMS` 的 `agentName` / `agentId` 字段）。
3. 用**管理员**人类令牌调用 `POST /api/agents/token` 换取短时 AI JWT（`tokenType=agent_mcp`，`scopes=docs,activity`），仅存内存。
4. 每次工具调用用该 JWT 向 `POST /api/agents/activity` 上报心跳；也可用它按该 AI 权限搜读写文档。名单外接口会被服务端拒绝。

令牌不要写入 git、mcp.json 或日志。普通成员不能签发。

