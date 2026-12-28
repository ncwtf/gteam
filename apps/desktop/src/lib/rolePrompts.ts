import { MemberRole } from '@gteam/shared';

export const ROLE_PROMPT_ROLES: MemberRole[] = [
  MemberRole.Product,
  MemberRole.UI,
  MemberRole.Backend,
  MemberRole.Frontend,
  MemberRole.FullStack,
  MemberRole.Other
];

export function buildRoleInitialPrompt(role: string, options?: { teamName?: string; projectName?: string }): string {
  const roleName = (role || '其他').trim() || '其他';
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

export function rolePromptFilename(role: string): string {
  return `${(role || '其他').trim() || '其他'}-初始提示词.txt`;
}


export function extractRolePromptText(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const body = payload as { success?: boolean; error?: unknown; data?: unknown; prompt?: unknown; text?: unknown; content?: unknown };
  if (body.success === false) return null;
  const candidates: unknown[] = [body.data];
  if (body.data && typeof body.data === 'object') {
    const data = body.data as { prompt?: unknown; text?: unknown; content?: unknown };
    candidates.push(data.prompt, data.text, data.content);
  }
  candidates.push(body.prompt, body.text, body.content);
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

export async function fetchRoleInitialPrompt(
  request: (path: string) => Promise<{ data?: unknown }>,
  projectId: string,
  role: string,
  fallbackOptions?: { teamName?: string; projectName?: string }
): Promise<{ text: string; source: 'server' | 'local' }> {
  try {
    const response = await request(`/api/projects/${encodeURIComponent(projectId)}/role-prompt?role=${encodeURIComponent(role)}`);
    const text = extractRolePromptText(response.data);
    if (text) return { text, source: 'server' };
  } catch {
    // 接口尚未上线或暂时不可用时，用本地模板。
  }
  return { text: buildRoleInitialPrompt(role, fallbackOptions), source: 'local' };
}
