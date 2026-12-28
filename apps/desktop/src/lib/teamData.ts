import { TeamConnection } from '@gteam/shared';
import { getApiErrorMessage } from './apiError';
import { createApiClient, useStore } from '../store';
import { isStaleProjectsResponse } from './projectSource';
export { projectReloadKey, isStaleProjectsResponse, projectSourceChanged } from './projectSource';

export async function reloadProjects(connection: TeamConnection): Promise<void> {
  if (!connection.token) return;
  const latest = () => useStore.getState().connections.find((item) => item.id === connection.id);
  // 用 store 里最新的连接发请求（调用方可能拿着改地址前的旧对象）
  const target = latest() || connection;
  if (!target.token) return;
  try {
    const api = createApiClient(target);
    const response = await api.get('/api/projects');
    if (isStaleProjectsResponse(target, latest())) return;
    if (response.data?.success === false) {
      useStore.getState().setProjectsError(connection.id, response.data.error || '加载项目组失败');
      return;
    }
    useStore.getState().setProjects(connection.id, response.data?.data || []);
  } catch (error) {
    if (isStaleProjectsResponse(target, latest())) return;
    useStore.getState().setProjectsError(connection.id, getApiErrorMessage(error, '加载项目组失败'));
  }
}

/** 从服务端拉团队信息，团队名/管理员身份变了就更新本地连接（以前只在加入时缓存一次团队名）。 */
export async function refreshTeamInfo(connection: TeamConnection): Promise<void> {
  if (!connection.token) return;
  try {
    const api = createApiClient(connection);
    const response = await api.get('/api/auth/team-info', {
      params: connection.teamId ? { teamId: connection.teamId } : undefined
    });
    const data = response.data?.data;
    if (!data || response.data?.success === false) return;
    const updates = teamInfoUpdates(connection, data);
    if (updates) useStore.getState().updateConnection(connection.id, updates);
  } catch {
    // 离线/旧服务端：保留本地缓存的团队名
  }
}

export function teamInfoUpdates(
  connection: Pick<TeamConnection, 'teamName' | 'teamId' | 'isAdmin'>,
  data: { id?: unknown; name?: unknown; isAdmin?: unknown }
): Partial<TeamConnection> | null {
  const updates: Partial<TeamConnection> = {};
  const name = typeof data.name === 'string' ? data.name.trim() : '';
  if (name && name !== connection.teamName) updates.teamName = name;
  if (typeof data.id === 'string' && data.id && !connection.teamId) updates.teamId = data.id;
  if (typeof data.isAdmin === 'boolean' && data.isAdmin !== connection.isAdmin) updates.isAdmin = data.isAdmin;
  return Object.keys(updates).length > 0 ? updates : null;
}

/** 团队管理员改团队名称。 */
export async function renameTeam(connection: TeamConnection, name: string): Promise<string> {
  const api = createApiClient(connection);
  const response = await api.put('/api/auth/team', {
    name,
    ...(connection.teamId ? { teamId: connection.teamId } : {})
  });
  if (response.data?.success === false) throw new Error(response.data.error || '修改团队名称失败');
  const saved = String(response.data?.data?.name || name).trim();
  useStore.getState().updateConnection(connection.id, { teamName: saved });
  return saved;
}
