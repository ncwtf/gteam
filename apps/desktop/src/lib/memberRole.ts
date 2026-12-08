import axios from 'axios';
import { MemberRole, type TeamConnection } from '@gteam/shared';
import { getApiErrorMessage } from './apiError';

export const WORK_ROLES: MemberRole[] = [
  MemberRole.Product,
  MemberRole.UI,
  MemberRole.Backend,
  MemberRole.Frontend,
  MemberRole.FullStack,
  MemberRole.Other
];

/**
 * 读取当前连接对应团队里「我」的工作角色。
 * 优先 connection 上已有字段；否则走 team-info（同服多团队时只返回最早加入的团队）。
 */
export async function fetchMyWorkRole(connection: TeamConnection): Promise<string | null> {
  const existing = (connection as TeamConnection & { role?: string | null }).role;
  if (typeof existing === 'string' && existing.trim()) return existing.trim();
  const base = connection.serverUrl.replace(/\/$/, '');
  try {
    const response = await axios.get(`${base}/api/auth/team-info`, {
      headers: { Authorization: `Bearer ${connection.token}` }
    });
    const role = response.data?.data?.role;
    return typeof role === 'string' && role.trim() ? role.trim() : null;
  } catch {
    return null;
  }
}

/**
 * 设置当前登录用户在团队里的工作角色（不是管理员权限）。
 * 约定：PUT /api/auth/member-role  body `{ role, teamId? }`
 * 若服务端尚未提供该接口，会抛出明确错误，供 UI 展示；MCP 侧由霍金另做查询/设置工具。
 */
export async function setMyWorkRole(
  connection: TeamConnection,
  role: string
): Promise<{ role: string }> {
  const next = role.trim();
  if (!next) throw new Error('请选择角色');
  const base = connection.serverUrl.replace(/\/$/, '');
  try {
    const response = await axios.put(
      `${base}/api/auth/member-role`,
      { role: next, teamId: connection.teamId || undefined },
      { headers: { Authorization: `Bearer ${connection.token}` } }
    );
    if (response.data?.success === false) {
      throw new Error(response.data.error || '设置角色失败');
    }
    const saved = response.data?.data?.role;
    return { role: typeof saved === 'string' && saved.trim() ? saved.trim() : next };
  } catch (err) {
    if (axios.isAxiosError(err)) {
      const status = err.response?.status;
      if (status === 404) {
        throw new Error('服务端尚未提供设置工作角色的接口（PUT /api/auth/member-role），需霍金补齐并与账号一起保存');
      }
      throw new Error(getApiErrorMessage(err, '设置角色失败'));
    }
    throw err;
  }
}

export type TeamWorkRole = {
  id: string | null;
  teamId: string;
  name: string;
  sortOrder: number;
  createdAt?: string | null;
};

export async function fetchTeamWorkRoles(connection: TeamConnection): Promise<TeamWorkRole[]> {
  const base = connection.serverUrl.replace(/\/$/, '');
  const teamId = connection.teamId;
  if (!teamId) return WORK_ROLES.map((name, index) => ({ id: null, teamId: '', name, sortOrder: index }));
  try {
    const response = await axios.get(`${base}/api/teams/${teamId}/work-roles`, {
      headers: { Authorization: `Bearer ${connection.token}` }
    });
    const roles = response.data?.data?.roles;
    if (!Array.isArray(roles) || roles.length === 0) {
      return WORK_ROLES.map((name, index) => ({ id: null, teamId, name, sortOrder: index }));
    }
    return roles.map((row: any, index: number) => ({
      id: row.id == null ? null : String(row.id),
      teamId: String(row.teamId || teamId),
      name: String(row.name || ''),
      sortOrder: Number(row.sortOrder ?? index),
      createdAt: row.createdAt ?? null
    })).filter((row: TeamWorkRole) => row.name);
  } catch {
    return WORK_ROLES.map((name, index) => ({ id: null, teamId, name, sortOrder: index }));
  }
}

export async function createTeamWorkRole(
  connection: TeamConnection,
  name: string,
  sortOrder = 0
): Promise<TeamWorkRole> {
  const base = connection.serverUrl.replace(/\/$/, '');
  const teamId = connection.teamId;
  if (!teamId) throw new Error('缺少团队 ID');
  const response = await axios.post(
    `${base}/api/teams/${teamId}/work-roles`,
    { name, sortOrder },
    { headers: { Authorization: `Bearer ${connection.token}` } }
  );
  if (response.data?.success === false) throw new Error(response.data.error || '添加角色失败');
  const row = response.data?.data || {};
  return {
    id: row.id == null ? null : String(row.id),
    teamId: String(row.teamId || teamId),
    name: String(row.name || name),
    sortOrder: Number(row.sortOrder ?? sortOrder),
    createdAt: row.createdAt ?? null
  };
}

export async function updateTeamWorkRole(
  connection: TeamConnection,
  roleId: string,
  name: string,
  sortOrder?: number
): Promise<TeamWorkRole> {
  const base = connection.serverUrl.replace(/\/$/, '');
  const teamId = connection.teamId;
  if (!teamId) throw new Error('缺少团队 ID');
  const body: Record<string, unknown> = { name };
  if (typeof sortOrder === 'number') body.sortOrder = sortOrder;
  const response = await axios.put(
    `${base}/api/teams/${teamId}/work-roles/${roleId}`,
    body,
    { headers: { Authorization: `Bearer ${connection.token}` } }
  );
  if (response.data?.success === false) throw new Error(response.data.error || '更新角色失败');
  const row = response.data?.data || {};
  return {
    id: row.id == null ? null : String(row.id),
    teamId: String(row.teamId || teamId),
    name: String(row.name || name),
    sortOrder: Number(row.sortOrder ?? 0),
    createdAt: row.createdAt ?? null
  };
}

export async function deleteTeamWorkRole(connection: TeamConnection, roleId: string): Promise<void> {
  const base = connection.serverUrl.replace(/\/$/, '');
  const teamId = connection.teamId;
  if (!teamId) throw new Error('缺少团队 ID');
  const response = await axios.delete(`${base}/api/teams/${teamId}/work-roles/${roleId}`, {
    headers: { Authorization: `Bearer ${connection.token}` }
  });
  if (response.data?.success === false) throw new Error(response.data.error || '删除角色失败');
}
