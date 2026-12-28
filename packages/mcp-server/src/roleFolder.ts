import type { AxiosInstance } from 'axios';

/**
 * AI 通过 MCP 新建文件/文件夹、又没指定放哪时，默认放进「项目组根目录下与自己工作角色同名的文件夹」，
 * 文件夹不存在就自动创建。调用方显式给了 parentType/parentId（包括 parentType=project）时完全照办。
 * 角色为空或仍是加入时的占位角色（其他/管理员）时不改位置，只在结果里提示先 set_my_role。
 */
export const PLACEHOLDER_ROLES = new Set(['其他', '管理员']);

export type RoleFolderPlacement =
  | { applied: true; role: string; folderId: string; folderName: string; created: boolean }
  | { applied: false; reason: string };

function hasText(value: unknown): boolean {
  return value != null && String(value).trim() !== '';
}

export function wantsDefaultPlacement(args: { parentType?: unknown; parentId?: unknown; stage?: unknown }): boolean {
  return !hasText(args.parentType) && !hasText(args.parentId) && !hasText(args.stage);
}

export async function resolveRoleFolder(api: AxiosInstance, projectId: string): Promise<RoleFolderPlacement> {
  let teamId = '';
  try {
    const project = await api.get(`/api/projects/${projectId}`);
    teamId = String(project.data?.data?.teamId ?? '').trim();
  } catch {
    teamId = '';
  }
  const roleResponse = await api.get(`/api/auth/member-role${teamId ? `?teamId=${encodeURIComponent(teamId)}` : ''}`);
  const role = String(roleResponse.data?.data?.role ?? '').trim();
  if (!role || PLACEHOLDER_ROLES.has(role)) {
    return { applied: false, reason: role ? `当前角色是「${role}」（加入时的默认值），未放进角色目录；可先 set_my_role 选角色` : '还没选工作角色，未放进角色目录；可先 set_my_role 选角色' };
  }
  const folders = await api.get(`/api/projects/${projectId}/folders?parentType=project`);
  const list: any[] = Array.isArray(folders.data?.data) ? folders.data.data : [];
  const found = list.find((folder) => String(folder?.name ?? '') === role && (folder?.parentId == null || folder?.parentId === ''));
  if (found?.id) {
    return { applied: true, role, folderId: String(found.id), folderName: role, created: false };
  }
  try {
    const created = await api.post(`/api/projects/${projectId}/folders`, { name: role, parentType: 'project' });
    const folder = created.data?.data;
    if (!folder?.id) throw new Error('创建角色目录失败');
    return { applied: true, role, folderId: String(folder.id), folderName: role, created: true };
  } catch (error: any) {
    // 并发时别人刚建好：再查一次
    if (error?.response?.status === 409) {
      const again = await api.get(`/api/projects/${projectId}/folders?parentType=project`);
      const hit = (Array.isArray(again.data?.data) ? again.data.data : []).find((folder: any) => String(folder?.name ?? '') === role);
      if (hit?.id) return { applied: true, role, folderId: String(hit.id), folderName: role, created: false };
    }
    throw error;
  }
}

/**
 * 没指定位置时套用角色目录；返回要合并进请求的父级字段和说明。
 * 角色目录本身（文件夹名就是角色名）不会再套一层。
 */
export async function defaultParentForRole(
  api: AxiosInstance,
  args: { projectId: string; parentType?: unknown; parentId?: unknown; stage?: unknown; useRoleFolder?: unknown },
  options: { folderName?: string } = {}
): Promise<{ parent: { parentType?: string; parentId?: string }; placement: RoleFolderPlacement | null }> {
  if (args.useRoleFolder === false || !wantsDefaultPlacement(args)) return { parent: {}, placement: null };
  try {
    const placement = await resolveRoleFolder(api, args.projectId);
    if (!placement.applied) return { parent: {}, placement };
    if (options.folderName && options.folderName.trim() === placement.folderName) {
      return { parent: {}, placement: { applied: false, reason: '要建的就是角色目录本身，放在项目组根目录' } };
    }
    return { parent: { parentType: 'folder', parentId: placement.folderId }, placement };
  } catch (error: any) {
    return { parent: {}, placement: { applied: false, reason: `查角色目录失败，放在项目组根目录：${error?.message || error}` } };
  }
}
