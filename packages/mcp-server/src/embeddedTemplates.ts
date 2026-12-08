/** 打进 gteam-mcp 单文件程序，避免运行时再去读 docs/templates。 */
export const EMBEDDED_TEMPLATES: Record<string, string> = {
  'AGENTS.md': `<!-- gteam-rules -->

# gteam 阅读和发布

当前仓库登记在一个 gteam 项目组里。已完成的文档在服务器上，不在本仓库里。

首次接入：

1. 用 \`register_project_repo\` 把当前仓库登记到项目组（从本地 git remote 读取，https/ssh 归一化后比对）。
2. 用 \`ensure_repo_rules\` 预览将改哪些文件，把摘要问用户是否允许；用户同意后再用 \`apply_repo_rules\` 写入本段规则。不必先 \`create_draft\`，也不必先建需求。

开工时：

1. 用 MCP 读取这个需求上一阶段的最新已完成文档。
2. 读取项目组的全局文档。
3. 用 \`list_my_todos\` 看点名到本角色的待办。

收工时：

1. 用 \`create_draft\` 生成交接草稿。它会带上 git diff 和这次会话的摘要。\`create_draft\` 只做交接，不是写规则的前提。
2. 请人补上「没验证什么」和「需要确认的点」。这两项不能空。
3. 用 \`publish\` 发布。发布后的版本不能再改。

不要阅读别人的草稿。默认只读已完成版本。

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
