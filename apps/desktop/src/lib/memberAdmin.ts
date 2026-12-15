import axios from 'axios';
import type { TeamConnection } from '@gteam/shared';
import { getApiErrorMessage } from './apiError';
import { normalizeTeamMember, type TeamMemberInfo } from './teamMembers';

/** team:updated 事件里表示「有成员的管理员身份变了」的标记。 */
export function isMemberAdminEvent(payload: unknown): boolean {
  return Boolean(payload && typeof payload === 'object' && (payload as { reason?: unknown }).reason === 'member-admin');
}

/** 当前登录用户是不是这个团队的管理员（连接上缓存的 isAdmin，由 team-info 刷新）。 */
export function canManageMemberAdmins(connection: Pick<TeamConnection, 'isAdmin'>): boolean {
  return connection.isAdmin === true;
}

/**
 * 某个成员那一行要不要显示「设为管理员 / 取消管理员」按钮。
 * 只有管理员看得到；AI 成员不能当管理员（已经是管理员的 AI 允许被取消）。
 */
export function adminToggleFor(
  connection: Pick<TeamConnection, 'isAdmin'>,
  member: Pick<TeamMemberInfo, 'isAdmin' | 'isAgent'>
): { show: boolean; nextIsAdmin: boolean; label: string } {
  if (!canManageMemberAdmins(connection)) return { show: false, nextIsAdmin: false, label: '' };
  if (member.isAdmin) return { show: true, nextIsAdmin: false, label: '取消管理员' };
  if (member.isAgent) return { show: false, nextIsAdmin: true, label: '' };
  return { show: true, nextIsAdmin: true, label: '设为管理员' };
}

/** 团队管理员设置 / 取消某个成员的管理员身份。服务端会校验权限、跨团队和「最后一名管理员」。 */
export async function setMemberAdmin(
  connection: TeamConnection,
  userId: string,
  isAdmin: boolean
): Promise<{ isAdmin: boolean; changed: boolean }> {
  const teamId = connection.teamId?.trim();
  if (!teamId) throw new Error('还不知道团队 ID，请稍后重试');
  const base = connection.serverUrl.replace(/\/$/, '');
  try {
    const response = await axios.put(
      `${base}/api/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}/admin`,
      { isAdmin },
      { headers: { Authorization: `Bearer ${connection.token}` } }
    );
    if (response.data?.success === false) throw new Error(response.data.error || '修改管理员身份失败');
    return { isAdmin: Boolean(response.data?.data?.isAdmin), changed: response.data?.data?.changed !== false };
  } catch (err) {
    if (err instanceof Error && !axios.isAxiosError(err)) throw err;
    throw new Error(getApiErrorMessage(err, '修改管理员身份失败'));
  }
}

/**
 * 团队成员列表：GET /api/teams/:teamId/members（本版本服务端新增）。
 * 服务端没有这个接口（404）时返回 null，调用方退回按项目组取成员的旧方式。
 */
export async function fetchTeamMembers(connection: TeamConnection): Promise<TeamMemberInfo[] | null> {
  const teamId = connection.teamId?.trim();
  if (!teamId) return null;
  const base = connection.serverUrl.replace(/\/$/, '');
  try {
    const response = await axios.get(`${base}/api/teams/${encodeURIComponent(teamId)}/members`, {
      headers: { Authorization: `Bearer ${connection.token}` }
    });
    if (response.data?.success === false) {
      throw new Error(response.data.error || '加载成员失败');
    }
    const rows: unknown[] = Array.isArray(response.data?.data) ? response.data.data : [];
    return rows.map(normalizeTeamMember).filter((item): item is TeamMemberInfo => item != null);
  } catch (err) {
    if (axios.isAxiosError(err) && err.response?.status === 404) return null;
    if (err instanceof Error && !axios.isAxiosError(err)) throw err;
    throw new Error(getApiErrorMessage(err, '加载成员失败'));
  }
}
