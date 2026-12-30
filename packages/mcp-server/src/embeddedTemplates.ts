/** 打进 gteam-mcp 单文件程序，避免运行时再去读 docs/templates。 */
export const EMBEDDED_TEMPLATES: Record<string, string> = {
  'AGENTS.md': `<!-- gteam-rules -->

# gteam 协作与收工规则

当前仓库登记在一个 gteam 项目组里。团队共享文档与任务在服务器上，不在本仓库里。

## 工具集说明

- 推荐使用精简工具：\`gteam_context\`、\`gteam_chat_read\`、\`gteam_chat_send\`、\`gteam_docs_search\`、\`gteam_docs_read\`、\`gteam_docs_write\`、\`gteam_tasks\`、\`gteam_rules_sync\`、\`gteam_doctor\`。
- 旧版工具别名（\`get_project_context\`、\`search_docs\`、\`read_doc\`、\`write_doc\`、\`list_folders\`、\`list_my_todos\`、\`report_progress\`、\`doctor\` 等）始终保持兼容。

## 首次接入

1. 若连接或鉴权异常，先用 \`gteam_doctor\`（别名 \`doctor\`）自检本机环境与团队登录态（绝不把 Token 写入配置或仓库）。
2. 用 \`register_project_repo\` 把当前仓库登记到项目组（从本地 git remote 读取）。
3. 用 \`ensure_repo_rules\` 预览将改哪些文件，经用户同意后再用 \`apply_repo_rules\`（或 \`gteam_rules_sync\`）同步规则。

## 开工时（只读不计入领取）

1. 用 \`gteam_context\` / \`gteam_docs_search\`（或 \`get_project_context\` / \`search_docs\`）查看项目元数据与目录路径，再按需用 \`gteam_docs_read\` / \`read_doc\` 分段读取相关文档。
2. 用 \`list_my_todos\` 查看本角色待办。
3. **只读参考资料不会触发「待回填」**；只有明确决定领取并开始执行某任务时，才调用 \`report_progress(status="claimed" 或 "in_progress")\`（或 \`gteam_tasks(action="report_progress")\`）。

4. 对支持检查点的项目，长任务开始时用 gteam_tasks 的 checkpoints 查看未完成记录，接手时携带最新 checkpointId 和 revision 调用 resume。先核实证据和待授权项，每个里程碑用 checkpoint 更新进度，交接用 handoff，完结用 done。禁止记录凭据或重复执行已完成的外部操作。

## 默认收工（每次完成任务必须做）

1. 调用 \`report_progress\`（或 \`gteam_tasks(action="report_progress")\`）写入 \`status="done"\` 与 \`note\`（做了什么、提交号、改了哪些文件）；若受阻则写 \`status="blocked"\` 与原因。
2. 如需在项目群聊同步，调用 \`gteam_chat_send\` 简短说明结果。
3. 可选的**正式版本交接**（仅在需求阶段需要不可变版本归档且由人补全「没验证什么」「需要确认的点」时使用）：再用 \`create_draft\` 生成交接草稿、请人补齐后 \`publish\`。日常开发与整改无需走 \`create_draft\` / \`publish\`。

不要阅读别人的未发布草稿。默认只读已完成版本与项目共享文档。

<!-- /gteam-rules -->
`,
  'handoff.md': `# 交接

## 做了什么

由 git diff 和会话摘要生成。

## 对下游的影响

由改动文件推断。推断不了就留空，发布前由人看过。

## 没验证什么

待填写

## 需要确认的点

待填写

## 下游需要做什么

对应需求的下一阶段。没有下一阶段时写「无」。
`,
  'contract.md': `# 已停用

契约目录不再作为实现依据。文档分为项目组的全局文档和某个需求下的阶段文档。一次会话的底稿使用 \`handoff.md\`，发布后成为该需求阶段的一个不可变版本。
`
};
