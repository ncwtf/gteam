import { MemberRole } from '@gteam/shared';

const ROLE_VALUES = new Set<string>(Object.values(MemberRole));

const ROLE_ALIASES: Record<string, MemberRole> = {
  product: MemberRole.Product,
  [MemberRole.Product.toLowerCase()]: MemberRole.Product,
  ui: MemberRole.UI,
  [MemberRole.UI.toLowerCase()]: MemberRole.UI,
  backend: MemberRole.Backend,
  [MemberRole.Backend.toLowerCase()]: MemberRole.Backend,
  frontend: MemberRole.Frontend,
  [MemberRole.Frontend.toLowerCase()]: MemberRole.Frontend,
  fullstack: MemberRole.FullStack,
  'full-stack': MemberRole.FullStack,
  [MemberRole.FullStack.toLowerCase()]: MemberRole.FullStack,
  other: MemberRole.Other,
  [MemberRole.Other.toLowerCase()]: MemberRole.Other
};

/** 把查询参数归一成 MemberRole 的值；空值用「其他」，未知但非空的角色名原样保留。 */
export function normalizeRolePromptRole(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return MemberRole.Other;
  if (ROLE_VALUES.has(text)) return text;
  return ROLE_ALIASES[text.toLowerCase()] ?? text;
}

/** 与桌面端 `buildRoleInitialPrompt` 对齐的服务端模板。 */
export function buildRoleInitialPrompt(
  role: string,
  options?: { teamName?: string | null; projectName?: string | null }
): string {
  const roleName = (role || MemberRole.Other).trim() || MemberRole.Other;
  const team = options?.teamName?.trim();
  const project = options?.projectName?.trim();
  const scope = [team ? `团队「${team}」` : null, project ? `项目组「${project}」` : null]
    .filter(Boolean)
    .join('、');
  const where = scope ? `你正在协助 ${scope}。` : '你正在协助一个 gteam 项目组。';

  return [
    `你是「${roleName}」角色的协作助手。${where}`,
    '请把下面这些约定当作初始规则，在这次对话里一直遵守。',
    '',
    '1. 使用团队 MCP 工具完成团队侧操作：创建文档、创建目录、把文件上传到指定目录。不要只在本地新建文件或文件夹，却不写入团队文档库。',
    '2. 新建的文档和目录要放到项目组里约定的目录，先查看现有目录结构再动手，不要在仓库根目录或随意位置堆文件。',
    '3. 上传文件时指定目标目录（对应团队里的文件夹），不要默认传到根目录。',
    '4. 如果本地 Git 仓库需要引用团队约定，请在项目根目录创建指向团队 AGENTS.md 的软链接，并在 .gitignore 中排除该软链接，以及团队规则要求忽略的文件。不要把约定文件当成仓库源文件提交。',
    '5. 不要覆盖已有的 AGENTS.md、CLAUDE.md、.cursorrules 里的原有内容；如需补充，只追加尚未存在的约定。',
    '6. 修改或发布团队文档前，先阅读相关文档和目录，再做最小必要改动。',
    '7. 回答和产出时保持该角色的职责范围，不确定的地方先问，不要编造团队里不存在的目录或文档。',
    '',
    `当前角色：${roleName}`
  ].join('\n');
}
