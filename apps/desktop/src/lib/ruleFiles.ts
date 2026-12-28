// 角色教程「生成项目规则文件」：AGENTS.md（通用）+ .cursor/rules/gteam.mdc（Cursor），
// 内含收尾清单：开工先读上下文、收尾必须 report_progress 回填。

export const AGENTS_BLOCK_START = '<!-- gteam:rules:start（由 gteam 生成，可整体删除；不要手改标记行） -->';
export const AGENTS_BLOCK_END = '<!-- gteam:rules:end -->';
export const CURSOR_RULE_PATH = '.cursor/rules/gteam.mdc';
export const CURSOR_RULE_MARKER = '<!-- gteam:cursor-rule -->';

export interface RuleFileOptions {
  teamName?: string;
  projectName?: string;
}

/**
 * 角色名、团队名、项目组名会原样写进「所有成员的 AI 都会照做」的规则文件，
 * 所以必须是单行纯文本：不能带换行（否则能多塞几行指令）、HTML 注释记号（否则能提前结束或伪造 gteam 标记段）、
 * 反引号、Markdown 分隔线（否则能伪造 frontmatter 边界）。这里统一转义，不是拒绝。
 */
export function ruleLabel(raw: unknown, max = 60): string {
  const text = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/</g, '＜')
    .replace(/>/g, '＞')
    .replace(/`/g, "'")
    .replace(/-{3,}/g, '—')
    .replace(/gteam:(rules|cursor-rule)/gi, 'gteam-$1')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function buildWrapUpChecklist(role: string, options: RuleFileOptions = {}): string {
  const roleName = ruleLabel(role || '其他') || '其他';
  const team = ruleLabel(options.teamName);
  const project = ruleLabel(options.projectName);
  const scope = [team ? `团队「${team}」` : '', project ? `项目组「${project}」` : '']
    .filter(Boolean)
    .join('、');
  return [
    '## gteam 协作收尾清单（AI 必须遵守）',
    '',
    `角色：${roleName}${scope ? `；${scope}` : ''}。规则：领了任务、做完必须回填。`,
    '',
    '开工时（只读不计入领取）：',
    '1. 先用 gteam MCP 轻量化读上下文：`gteam_context` / `gteam_docs_search`（或旧别名 `get_project_context` / `search_docs` / `list_folders` / `list_my_todos`），再按需用 `gteam_docs_read` / `read_doc` 分段读取文档。只读参考材料不会触发「待回填」。',
    '2. 明确领取并准备动手处理某条目时，调用 `report_progress`（或 `gteam_tasks action=report_progress`，status=`claimed` 或 `in_progress`）。连接异常先调用 `gteam_doctor`（别名 `doctor`）自检。',
    '',
    '收尾时（默认方式，每次结束对话、提交或交付前都要做）：',
    '3. 调用 `report_progress`（status=`done`，note 写清做了什么、分支/提交号、改了哪些文件）；做不下去用 `blocked` 写原因。`create_draft` / `publish` 仅用于正式需求阶段版本交接，不作为日常收工必需步骤。',
    '4. 确认返回 `ok: true`（它会读回校验）；失败就重试或如实告诉用户，不要假装已回填。',
    '5. 回填写在项目组共享的「AI 进度回填」协作文档里（带行号时也会写在该条目下面）；不要把私有草稿当回填。',
    '6. 不覆盖别人的内容：团队文档只追加、先读后改；本文件以外的 AGENTS.md / CLAUDE.md / .cursorrules 原有内容保持不动。'
  ].join('\n');
}

export function buildAgentsMdBlock(role: string, options: RuleFileOptions = {}): string {
  return [
    AGENTS_BLOCK_START,
    buildWrapUpChecklist(role, options),
    '',
    '### 角色约定',
    '',
    `- 你是「${ruleLabel(role || '其他') || '其他'}」角色的协作助手，产出保持该角色职责；不确定先问，不编造团队里不存在的目录或文档。`,
    '- 团队侧的文档、目录、上传都用 gteam MCP 工具完成，放到项目组约定的目录（先 `list_folders` 看结构），不要只在本地新建。',
    '- 改团队文档前先读相关文档，做最小必要改动。',
    AGENTS_BLOCK_END
  ].join('\n');
}

/** 已有 AGENTS.md：只替换 gteam 标记之间的内容，别的原样保留；没有标记就追加到末尾 */
export function mergeAgentsMd(existing: string | null | undefined, block: string): string {
  const text = existing ?? '';
  const start = text.indexOf(AGENTS_BLOCK_START);
  const end = start >= 0 ? text.indexOf(AGENTS_BLOCK_END, start) : -1;
  if (start >= 0 && end > start) {
    return text.slice(0, start) + block + text.slice(end + AGENTS_BLOCK_END.length);
  }
  if (!text.trim()) return `# AGENTS.md\n\n${block}\n`;
  return `${text.replace(/\s*$/, '')}\n\n${block}\n`;
}

export function buildCursorRule(role: string, options: RuleFileOptions = {}): string {
  return [
    '---',
    'description: gteam 协作规则——开工先读上下文，收尾必须 report_progress 回填',
    'alwaysApply: true',
    '---',
    CURSOR_RULE_MARKER,
    '',
    buildWrapUpChecklist(role, options),
    ''
  ].join('\n');
}

/** .cursor/rules/gteam.mdc 是 gteam 自己的文件；已存在但不是 gteam 生成的就不覆盖 */
export function canWriteCursorRule(existing: string | null | undefined): boolean {
  return existing == null || existing.trim() === '' || existing.includes(CURSOR_RULE_MARKER);
}

/** 复制给 AI：让 IDE 里的 AI 自己在项目根目录建/更新这两个文件 */
export function buildRuleFilesPrompt(role: string, options: RuleFileOptions = {}): string {
  return [
    '请在当前代码仓库根目录建立 gteam 项目规则文件（之后每次对话都按它执行）：',
    '',
    `1. AGENTS.md：如果已存在，只追加/替换 \`${AGENTS_BLOCK_START.slice(0, 22)}…\` 与 \`${AGENTS_BLOCK_END}\` 之间的内容，其余原有内容一字不改；不存在就新建。内容如下：`,
    '',
    '```markdown',
    buildAgentsMdBlock(role, options),
    '```',
    '',
    `2. ${CURSOR_RULE_PATH}：新建（已存在且不是 gteam 生成的就不要覆盖，先问我）。内容如下：`,
    '',
    '```markdown',
    buildCursorRule(role, options).trimEnd(),
    '```',
    '',
    '建好后按其中「开工时」两步读上下文；本次对话结束前按「收尾时」回填。'
  ].join('\n');
}
