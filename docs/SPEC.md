# gteam 开发说明

本文给后续实现用。目标图：

- `docs/diagrams/gteam-target-architecture.drawio`
- `docs/diagrams/gteam-target-flow.drawio`

`docs/diagrams/gteam-user.drawio` 是讨论稿。`docs/ARCHITECTURE.md`、`docs/ROADMAP.md`、`gteam-architecture.drawio`、`gteam-current-flow.drawio` 描述旧结构，和本文冲突时按本文做。

## 1. 名词

软件里的「项目」是项目组。Git 仓库才是代码项目。需求是推进的单位。

| 名词 | 含义 | 例子 |
| --- | --- | --- |
| 项目组 | 一组需求和若干 Git 仓库 | 苏商E家 |
| Git 项目 | 登记在项目组下的仓库，只存地址，不托管源码 | 前端仓库、后端仓库 |
| 需求 | 一次要做完的事情，文档按需求隔离 | 现代企业制度 |
| 阶段 | 需求内部的顺序工作 | 产品原型、UI 设计、后端接口、前端开发 |
| 全局文档 | 属于项目组、不挂在单个需求上的已发布文档 | 术语、账号约定 |
| 草稿 | 某个用户还在写的版本，别人默认看不见 | 会话结束时自动生成的底稿 |
| 消息 | 一次发布或一条短提醒。正文仍在文档版本里 | 产品发布了原型第 2 版 |

## 2. 已确定的做法

已发布文档放在团队服务器上，这样多个 Git 仓库里的人和 agent 都能读到。源码和测试留在 Git。

| 议题 | 决定 |
| --- | --- |
| 文档放哪 | 项目组下分全局文档和需求文档。需求之间的文档互不覆盖 |
| 谁能看见草稿 | 只有作者。读者只读该文档最新的「已完成」版本 |
| 版本 | 发布产生新版本。已完成的旧版本不再修改。要改就再发一版 |
| 正在查看 | 不做这个状态，也不做查看锁。会话中断不能把文件锁死 |
| 正在编辑 | 只标在草稿上，表示内容还不准 |
| 交接从哪来 | MCP 用 git diff 和会话摘要生成草稿。人只补「没验证什么」和「需要确认的点」 |
| 规则从哪来 | MCP `ensure_repo_rules` 只预览将改文件；用户在对话中同意后由 `apply_repo_rules` 写入（`register_project_repo` 登记后也只返回预览）。向仓库追加 `AGENTS.md` / `CLAUDE.md` / `.cursorrules` 标记段与 `.gteam/`。不要求先建需求或先 create_draft。已有内容不覆盖，已有标记不重复写 |
| 消息 | 软件内置消息。发布文档时自动产生一条。用户单独订阅某些人或某个角色，只有订阅命中才提醒 |
| 问答文件夹 | 不做。下游要做的事写在发布内容里，并变成下一阶段的待办 |

## 3. 例子

项目组「苏商E家」下面有需求「现代企业制度」。这个需求按阶段推进：

1. 产品原型
2. UI 设计
3. 后端接口开发
4. 前端开发

产品把原型发布为已完成后，订阅了这个产品同事、或订阅了「产品」角色的人，在软件里收到提醒。UI 的待办出现。UI 只读这份已完成原型，不读产品的草稿。后端、前端同理，各自的文档独立版本，但同一需求下可以互相查看已完成版本。

「苏商E家」的全局文档所有需求都能读。它不代替需求文档，也不因为新需求而改版本。

## 4. 服务器上的目录

用户进入项目组时，保证下面这些位置存在。

```text
项目组/
  全局文档/
  需求/
    现代企业制度/
      产品原型/
      UI设计/
      后端接口/
      前端开发/
  用户/
    {用户}/
      草稿/
  Git项目/          # 只有仓库地址
```

角色目录存放已完成版本，发布后不可原地修改。用户目录只放草稿。同一角色有多个人时，每人的草稿分开，发布都进入该需求的同一阶段目录，用作者和版本区分。

阶段列表由需求自己保存，创建需求时带上默认四段，允许改名、增删和调序。删除已有已完成文档的阶段时拒绝。

## 5. 版本和状态

每份文档有多条版本。读者和 MCP 默认取版本号最大、状态为已完成的一条。指定版本号时读那一条。

| 状态 | 含义 |
| --- | --- |
| `drafting` | 正在编辑。内容不准，不出现在默认阅读列表 |
| `completed` | 已完成。可以阅读，不可改 |
| `abandoned` | 草稿作废 |
| `superseded` | 曾是已完成，已被同一文档的更新版本替换 |

发布时：新建一条 `completed`，版本号为该文档最大版本加 1。同一文档原先的 `completed` 改为 `superseded`。草稿超过 24 小时没有更新，改为 `abandoned`。

全局文档和需求文档用同一套版本规则。需求文档带 `requirement_id` 和 `stage`。全局文档这两项为空。

## 6. 需求怎样推动下一阶段

发布某个阶段的已完成版本后，若该需求还有下一阶段，就为下一阶段生成一条待办，接收角色对应该阶段。待办指向刚发布的版本。

上一阶段没有已完成版本时，下一阶段不产生待办。全局文档不产生阶段待办。

待办状态只用 `open`、`done`。该阶段发布自己的已完成版本后，对应待办改为 `done`。

## 7. 消息和订阅

消息存在服务器上。软件里有消息列表，并用本机通知提醒。

两条来源：

- `publish`：文档版本变为已完成时自动写入。内容包含项目组、需求或全局、阶段、作者、版本号、摘要。
- `note`：用户手写的短提醒，必须属于一个项目组，可以指向一个需求。不替代文档正文。

订阅是单独的，不默认接收整个项目组。

| 订阅 | 何时提醒 |
| --- | --- |
| 订阅某个用户 | 该用户发布文档，或发出短提醒 |
| 订阅某个角色 | 该角色的成员在这个项目组发布文档 |

订阅可以再限定一个需求。不限定则覆盖该项目组里这个人或这个角色的全部发布。

作者本人不因自己的发布收到提醒。一条消息对一个用户只提醒一次。已读状态记在提醒上，不改消息本身。

WebSocket 只把新提醒推给当时在线的桌面。离线用户下次打开软件时拉取未读提醒。连接表按套接字登记，关闭时只删除这一条。

## 8. MCP 和规则文件

MCP 使用该项目组所在服务器的 JWT，直接调 REST。令牌失效时返回：`令牌已失效，请在 gteam 客户端重新连接`。

对接代理动态时：人类令牌仍用于日常工具；通过 `GTEAM_AGENT_NAME` / `GTEAM_AGENT_ID`（或 `GTEAM_TEAMS` 项里的 `agentName` / `agentId`）对准已登记 AI 后，由管理员账号调用 `POST /api/agents/token` 换取带 `docs`/`activity` 范围的 AI 令牌；MCP 在工具调用时用该令牌 `POST /api/agents/activity` 上报心跳，也可用同一令牌按权限搜读写文档。

第一次成功调用某个 Git 仓库对应项目组的工具时，若仓库根目录的 `AGENTS.md`、`CLAUDE.md`、`.cursorrules` 中还没有下面的标记，就追加 `docs/templates/AGENTS.md` 的正文。文件不存在则创建。标记已存在则不动。

```text
<!-- gteam-rules -->
...规则...
<!-- /gteam-rules -->
```

工具：

| 工具 | 行为 |
| --- | --- |
| `list_global_docs` | 项目组的全局文档，默认每份只返回最新已完成版本 |
| `list_requirement_docs` | 参数 `requirementId`、可选 `stage`。同样默认只返回最新已完成版本 |
| `search_docs` | 按当前账号权限搜索。默认同时搜版本文档和图书馆文档；带 `partition` 时只搜图书馆对应分区。非项目组成员会被拒绝 |
| `read_doc` | 参数 `documentId`、可选 `version`。先读版本文档，不存在再读图书馆文档；图书馆空 content 时尽量拉正文，仍无则返回明确提示；读写受分区权限约束 |
| `write_doc` | 带 `partition` 时按分区权限创建或更新图书馆 Markdown 文本文档（kind=text）；不带则写版本草稿。本地 `.md` 文件上传 MIME（`.md`→`text/markdown`）在 `upload_file`。非成员或无写权限时服务端拒绝 |
| `list_my_todos` | 当前用户角色在该项目组中 `open` 的阶段待办 |
| `get_my_role` | 查询当前账号在团队里保存的工作角色 |
| `set_my_role` | 设置当前账号的工作角色并保存。不能用此工具给自己开管理员权限 |
| `ensure_repo_rules` | 预览当前仓库需要写入的 gteam-rules 文件清单与摘要，不写盘；请把摘要问用户 |
| `apply_repo_rules` | 用户对话同意后写入 `.gteam/AGENTS.md`、追加 AGENTS.md/CLAUDE.md/.cursorrules、更新 `.gitignore` |
| `create_draft` | 用当前仓库的 git diff 和调用方给的会话摘要生成草稿；可挂到指定需求和阶段，也可同时省略 `requirementId`/`stage` 写成项目组级草稿 |
| `publish` | 参数 `documentId`、`unverified`、`needsConfirmation`。两项都空则拒绝。成功后写消息并生成下一阶段待办 |
| `list_messages` | 当前用户收到的提醒 |

`create_draft` 在本机执行 git，不把仓库上传到服务器。摘要和 diff 路径列表写入草稿，正文用交接模板。`requirementId` 与 `stage` 需同时提供或同时省略。

## 9. 草稿正文

模板是 `docs/templates/handoff.md`。自动填「做了什么」和能从 diff 看出的「对下游的影响」。人必须补的只有：

- 没验证什么
- 需要确认的点

这两节只写「无」「TODO」「待填写」时，`publish` 拒绝。

## 10. 数据

沿用现有用户、登录和 JWT。软件里原来的 `projects` 改称项目组，表可以仍叫 `projects`，界面和文档称项目组。

新增或调整：

**project_repos**（Git 项目）

`id`，`project_id`，`name`，`git_url`

**requirements**

保留现有需求表时增加 `stages`，JSON 数组，按顺序保存阶段名。新建需求默认：

```json
["产品原型", "UI设计", "后端接口", "前端开发"]
```

**documents**

`id`，`project_id`，`requirement_id` 可空，`stage` 可空，`author_id`，`role`，`title`

**document_versions**

`id`，`document_id`，`version`，`status`，`summary`，`body`，`unverified`，`needs_confirmation`，`created_at`，`updated_at`

同一 `document_id` 的 `version` 唯一。同一文档同时最多一条 `drafting`。

**subscriptions**

`id`，`project_id`，`subscriber_id`，`target_user_id` 可空，`target_role` 可空，`requirement_id` 可空

`target_user_id` 和 `target_role` 至少有一个。

**messages**

`id`，`project_id`，`author_id`，`kind`（`publish` 或 `note`），`requirement_id` 可空，`document_version_id` 可空，`summary`，`created_at`

**notifications**

`id`，`message_id`，`user_id`，`read_at` 可空

唯一约束：`(message_id, user_id)`。

**stage_todos**

`id`，`requirement_id`，`stage`，`role`，`source_version_id`，`status`

角色和阶段的对应由需求的阶段顺序决定，默认四段依次对应产品、UI、后端、前端。阶段被改名后，用阶段在数组中的位置对应角色；自定义阶段必须带 `role`。默认四段写成对象更稳：

```json
[
  {"name": "产品原型", "role": "产品"},
  {"name": "UI设计", "role": "UI"},
  {"name": "后端接口", "role": "后端"},
  {"name": "前端开发", "role": "前端"}
]
```

## 11. HTTP

错误体保持 `{ success: false, error: string }`。401 令牌无效，403 不是该项目组成员，404 对象不存在，409 该文档已有草稿，400 缺字段或发布时两项必填为空。

- `GET /api/projects/:projectId/repos`
- `POST /api/projects/:projectId/repos`（同 git URL 已登记则幂等返回已有记录；https/ssh 归一化后相同视为同一仓库）
- `POST /api/projects/:projectId/repos/verify`
- MCP：`register_project_repo` 读本地 `git remote` 后核对或登记；`ensure_repo_rules` 只预览规则改动；`apply_repo_rules` 在用户对话确认后写入。`create_draft` 只做交接草稿。
- `GET /api/projects/:projectId/requirements`
- `POST /api/projects/:projectId/requirements`
- `GET /api/projects/:projectId/docs?scope=global|requirement&requirementId&stage`
- `GET /api/docs/:documentId?version=`
- `POST /api/docs` 创建草稿
- `POST /api/docs/:documentId/publish`
- `GET /api/projects/:projectId/todos`
- `GET /api/projects/:projectId/subscriptions`
- `POST /api/projects/:projectId/subscriptions`
- `DELETE /api/subscriptions/:id`
- `POST /api/projects/:projectId/messages` 只用于 `note`
- `GET /api/notifications`
- `POST /api/notifications/:id/read`
- `POST /api/feedback` 登录用户提交意见反馈。服务端用令牌在配置的私有仓库开 GitHub Issue，并打上 `user-feedback` 标签。令牌和仓库名只放服务端。目标仓库如果是公开的则拒绝提交。查看在该私有仓库 Issues 里筛这个标签，软件里不做列表。
- `GET /api/auth/member-role` 读取当前登录用户在团队里保存的工作角色。可选 `teamId`。
- `PUT /api/auth/member-role`（校验当前团队 `GET/POST/PUT/DELETE /api/teams/:teamId/work-roles` 可维护的角色列表；无自定义时用内置角色） 设置当前登录用户的工作角色，并写回该账号的团队成员记录。正文 `{ role, teamId? }`。角色只能是产品、UI、后端、前端、全栈、其他，不能用此接口给自己开管理员权限。
- `GET /api/projects/:projectId/members` 列出该项目组所在团队的正式成员。返回 `userId`、`name`、`role`、`isAdmin`，以及 `isAgent`、`kind`（`human` 或 `agent`）、`mention`（如 `@昵称`）、`canBeMentioned`、`canBeAssigned`。
- `GET /api/agents`、`GET /api/teams/:teamId/agents` 列出调用方可见的正式 AI 成员，字段与成员接口相同。`POST /api/agents` 仅该团队管理员可在指定团队登记或复用一个 AI 成员，正文 `{ name, teamId?, role? }`；普通成员返回 403。AI 成员的 `isAdmin` 恒为 false，也不能用密码登录。
- `POST /api/agents/token` 仅**该团队管理员**可为已登记 AI 签发短时 MCP 令牌（默认 12 小时，`AGENT_JWT_EXPIRES_IN`）。正文 `{ agentId? , name? , teamId? }`，至少提供其一。普通人类成员、AI 自身、外人一律 403。密码登录仍然拒绝 AI。
- 该令牌**不是**完整用户 JWT。payload 含 `userId`（AI）、`kind=agent`、`tokenType=agent_mcp`、`scopes=["docs","activity"]`、`issuedBy`（管理员）。认证层按**允许名单**放行：文档搜索/阅读/写入（`/api/projects/:id/docs`、`/api/docs`、`/api/documents` 的搜读写，仍走该 AI 的项目成员与分区权限），以及 `POST /api/agents/activity`。名单外任何接口一律 403（含再签发、登记 AI、改角色、问题、反馈等）。WebSocket 认证同样拒绝 `tokenType=agent_mcp`，连接失败，不能订阅或接收团队事件。
- `GET /api/agents/activity`、`GET /api/mcp/sessions` 列出这些 AI 当前在做什么。`POST /api/agents/activity` 只能由当前登录的 AI 成员上报或更新自己的会话：`agentId` 必须是自己（或省略视为自己），指定其他 AI 返回 403；正文还可含 `status`、`summary`、`detail`、`projectId`、`teamId`、`sessionId`。人类成员不能代写。MCP 在工具调用时用已签发的 AI 令牌做 heartbeat（`summary` 为工具名），令牌只留在进程内存，不写配置文件或日志。
- `POST /api/projects/:projectId/messages` 发送短提醒时，可带 `mentionedUserIds`；也会从正文里的 `@昵称` 解析提及，给被 @ 的成员写通知（含 AI）。
- `POST /api/issues` 创建问题时可直接传 `assignedTo`（须为该项目组成员，含 AI）。更新接口同样校验负责人属于该项目组。

`GET /api/docs` 不传 `includeDrafts=1` 时不返回 `drafting`。`includeDrafts` 只对作者和项目组管理员生效。

`GET /api/documents` 只返回调用方作为成员可见的图书馆文档，可用 `q` 按标题和正文检索，并用 `partition` 过滤；读写单份图书馆文档时按 personal/shared/collaborative 分区权限校验。

- `POST /api/projects/:id/archive` / `POST /api/projects/:id/unarchive` 归档或取消归档项目组（需项目写权限）。只写 `archivedAt`，不改本名。`GET /api/projects` 同时返回未归档与已归档项。
- `POST /api/shares` 登录用户为图书馆文档或用户文件夹生成临时分享：`{ targetType: 'document'|'folder', targetId, permission: 'read'|'write', expiresInSeconds }`（最长 7 天）。令牌只存哈希。返回 `{ token, url, expiresAt, permission }`。
- `GET /api/shares/:token` 免登录打开分享；文档分享返回文档与正文引用图片列表，文件夹分享返回该文件夹子树。
- 写权限额外提供：`PUT /api/shares/:token`（文档分享改正文/metadata）、`GET|PUT /api/shares/:token/documents/:documentId`、`GET /api/shares/:token/documents/:documentId/content`、`POST /api/shares/:token/documents`、`POST /api/shares/:token/upload`、`POST /api/shares/:token/folders`。
- `GET /api/documents/:id/content` 除 JWT 外可用 `?shareToken=` 或 `X-Share-Token`；仅当通用分享令牌覆盖该文档或其正文引用的同目录图片时放行。`GET /api/task-lists/shares/:token/documents/:documentId/content` 同理覆盖任务清单/测试反馈正文里的图片。

发布成功后的 WebSocket 事件：

- `document.published`
- `notification.created`

事件沿用 `type`、`teamId`、`projectId`、`payload`、`timestamp`、`userId`。`notification.created` 只推给订阅命中的在线用户。

## 12. 桌面

- 项目组下面先列需求。点进需求后按阶段看文档，默认每份文档只显示最新已完成版本。
- 全局文档单独入口。
- Git 项目只做登记和本机监控。提交仍可上报到某个需求，没有需求 ID 时挂在项目组上，不丢弃。
- 消息页列出收到的提醒，能按人、角色、需求筛选。
- 订阅在成员和角色上单独开关。
- 收到 `notification.created` 时发系统通知。标题用「{作者或角色} 更新了 {需求或全局文档}」。
- 桌面通知铃铛与未读角标只收 `notification.created`、`issue:created`、`issue:replied`、`document.published`（并过滤自己发布）。`document.updated` / `document.created`（含打开或勾选分享清单触发的事件）不进通知，避免误报刷屏。
- 设置页提供「意见反馈」。点开弹框收集标题和建议，提交到 `POST /api/feedback`。
- 打开本地同步目录时，先运行时授权该路径（拒绝盘符根/系统根），再用主窗口专用命令打开**已授权的目录**（Windows 用资源管理器，不把文件当程序执行）；不放宽 `shell.open` 的 URL 正则。扫描本地同步树时，读目录或读文件失败要报错并展示，不能当成空目录而漏推送。sync-tree 没有「全局文档 / 需求 / 阶段」节点，拼路径时要补上这些虚拟层；这些约定目录不能建成服务端文件夹。往这些虚拟目录下新建文件或文件夹时，父级要落在对应的全局文档、需求或阶段，不能落到项目组根。同步时若发现文件还在旧的项目组根路径，而服务端属于全局文档、需求或阶段，要把本地文件挪到约定路径，使磁盘路径与应用里的路径一致；不要把项目组根下本来属于根目录的文件显示或挪进「全局文档」。此前误建成的重复「全局文档」（以及同名需求、阶段）文件夹要在项目组里手动处理，不要自动删除：界面会把它们标成「重复，可手动删除」，并给出说明；先打开这个重复文件夹，把还要用的文件挪到同名的约定项里（或确认那边已经有了），再删除它。也不能再新建与约定目录同名的文件夹。本地同步和普通上传允许空文件，不要把空文件当成失败；超过大小限制的文件仍要拒绝。预览窗口里图片可以放大缩小，同一目录下可预览文件支持上一个/下一个（含方向键），切换时复用同一个预览窗口。设置里检查 WSL 时不要为了读配置而启动已停止的发行版；wsl.exe 调用要限时。一键配置必须给出明确的成功或失败。Windows 写入 IDE/MCP 时，若检测到 WSL，要把 Linux 版 gteam-mcp 和发行版里各 AI 工具的配置真正写好（不只 Cursor），界面只用一个小标签表示 WSL 是否已同步；服务地址写成 WSL 能解析的 IP，不只写 qkk.local；配置里不写令牌。拷进发行版时，要把带扩展前缀的 Windows 路径转成 WSL 能访问的 /mnt 路径，不能把 \\?\ 这种路径原样交给 cp。
- 测试反馈（显示名可再改）由原来的任务清单改来，仍和普通文档一样，可以在项目组、全局文档、需求、阶段和文件夹里各建多份，存在所在目录，不再是登录用户的一份总清单，也不从左侧树空白处打开。内容是 Markdown：写问题、粘贴图片，也可以用标题分组和 `* [ ]` / `- [ ]` / `* [x]`；源码和预览一起编辑，预览里勾选会改原文。任务组按名称自动排序；删除任务组要先确认，确认后再从原文里删掉。每条待办各自有状态（待处理 / 已修复 / 复测通过 / 复测不通过），写在 Markdown 行尾 `<!--gteam-status:…-->`；可选紧急程度和自定义标签也按每条待办写在行内（`<!--gteam-urgency:high-->`、`<!--gteam-tags:a,b-->`，放在状态注解前面，状态注解保持在行尾），旧文档 `metadata.urgency/tags` 不再在界面上显示。预览里缩进的子待办（如 `  * [ ]`）按层级缩进显示；普通 Markdown 预览也按缩进渲染嵌套列表。分享/MCP 勾选可按行带 status，不写整份文档 `status`。前端用 `POST /api/documents` 新建（`metadata.testFeedback: true` 且兼容旧的 `taskList: true`，项目组根要带 `parentType: 'project'`），用 `PUT /api/documents/:id` 保存正文和 metadata。粘贴的图片会先上传成同一目录的文件，再写入指向 `/api/documents/:id/content` 的 Markdown。分享仍可按每一份文档走 `POST /api/task-lists/:documentId/shares`；`GET /api/task-lists/shares/:token` 与 `POST /api/task-lists/shares/:token/items` 在有效期内给任意 AI 查看和改勾选，不必预先登记。`GET` 响应带 `api`（含 setItem/getImage/renew）。登录有权限用户可用 `PATCH /api/task-lists/shares/:token`（`expiresInSeconds`）延长或修改过期时间，URL 与 token 不变。分享令牌还应能读取正文里引用的图片。MCP 仍用 `get_shared_task_list` / `set_shared_task_item` 走同一分享令牌。原先 `GET/PUT /api/task-lists/me` 不再作为桌面入口；服务端仍保留 `GET/PUT /api/task-lists/me` 与 `POST /api/task-lists/me/shares` 供旧客户端。
- 项目组可以归档和取消归档。归档后的项目组按归档时间从新到旧排在「已归档」分组里，显示名以年月日为前缀（例如 `2026-12-07 原名称`），不改项目组本名。前端调用 `POST /api/projects/:id/archive` 与 `POST /api/projects/:id/unarchive`，列表里的项目带 `archivedAt`。
- 几乎所有用户文件夹和图书馆文件都可以生成临时分享链接：`POST /api/shares`，参数为 `targetType`（`document` 或 `folder`）、`targetId`、`permission`（`read` 或 `write`）、`expiresInSeconds`（最长 7 天）。`GET /api/shares/:token` 在有效期内给外部打开，不必预先登记；响应带 `api` 字段，写明更新/续期等路径，方便没有 MCP 的外部 AI 直接调。令牌只存哈希。读写权限的写入接口见 §11（`PUT /api/shares/:token` 等）。登录创建者可用 `PATCH /api/shares/:token/expiry` 在不改 URL/token 的前提下延长或修改过期时间（含已过期续期，最长仍 7 天）。`GET /api/shares`（需登录）列出当前用户创建的分享（含 token/url、目标、权限、过期）。约定目录（全局文档、需求、阶段）和项目组根不生成这种链接。本条不涉及企业知识库。
- 每个登录用户都能选择自己的工作角色（产品、UI、后端、前端、全栈、其他），保存在该账号的团队成员记录里。通过 MCP 连进来的 AI 用 `get_my_role` / `set_my_role` 做同样的事。这不是管理员权限。

## 13. 实现顺序

1. 项目组、Git 项目、需求阶段、文档版本、发布和默认阅读。
2. 阶段待办。
3. 订阅、消息、提醒和桌面通知。
4. MCP：列文档、读文档、登记仓库、预览并经对话确认后写入规则、生成交接草稿、发布。
5. 草稿超时作废，以及 Git 上报不再因为缺少需求 ID 而丢弃。

完成时至少满足：产品阶段发布后，订阅了该产品用户的桌面收到一条提醒；UI 角色看到一条指向该版本的待办；UI 的默认阅读列表里没有产品的草稿。

## 14. 本阶段不做

- 正在查看锁，以及把文档当成数据库事务。
- 共享目录里的问答文件。
- 服务器之间互调。
- 托管 Git 或浏览源码树。
- 企微、飞书。
- 另一套需求规格语言。

### 分享链接管理（2026-12-10 补）

- `GET /api/shares` 列表多返回 `tokenHint`（令牌前 6 位 + …，库里新增 `item_shares.token_prefix`；旧记录为 null），便于和手里的旧链接对上号。库里仍不存明文令牌。
- `PATCH /api/shares/id/:shareId`：按记录 id 修改 `permission`（read/write）和/或 `expiresInSeconds`，链接地址不变。
- `POST /api/shares/id/:shareId/rotate`：旧链接找不回时，为同一条记录换发新令牌（权限不变，可带 `expiresInSeconds`；原来已过期则默认 24 小时），返回新的完整 `url`，旧链接立即失效。
- 桌面端：顶部「我的分享」、分享弹框下方、测试反馈「已分享」都列出对应分享，可续期、改只读/读写、重新生成链接。
