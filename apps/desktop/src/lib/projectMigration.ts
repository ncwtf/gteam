import axios from 'axios';
import { normalizeServerUrl, type Project, type TeamConnection } from '@gteam/shared';
import { getApiErrorMessage } from './apiError';

export type MigrationTarget = {
  connectionId: string;
  teamId: string;
  teamName: string;
  serverUrl: string;
};

export function sameServer(a: string, b: string): boolean {
  return normalizeServerUrl(a).toLowerCase() === normalizeServerUrl(b).toLowerCase();
}

/** 只列出同一台服务器上、已在本客户端添加的其他空间。没有列出团队的接口，不能凭空给出别的空间。 */
export function migrationTargets(
  connections: TeamConnection[],
  current: TeamConnection,
  currentTeamId: string | null | undefined
): MigrationTarget[] {
  const seen = new Set<string>();
  const targets: MigrationTarget[] = [];
  for (const connection of connections) {
    if (connection.id === current.id) continue;
    if (!sameServer(connection.serverUrl, current.serverUrl)) continue;
    const teamId = connection.teamId?.trim();
    if (!teamId) continue;
    if (currentTeamId && teamId === currentTeamId) continue;
    if (seen.has(teamId)) continue;
    seen.add(teamId);
    targets.push({
      connectionId: connection.id,
      teamId,
      teamName: connection.teamName || teamId,
      serverUrl: connection.serverUrl
    });
  }
  return targets;
}

/** 当前连接有 teamId 时，只显示属于这个空间的项目组。没有 teamId 时保持原列表，避免把项目组藏掉。 */
export function projectsForSpace(projects: Project[], connectionTeamId: string | null | undefined): Project[] {
  const teamId = connectionTeamId?.trim();
  if (!teamId) return projects;
  return projects.filter((project) => !project.teamId || project.teamId === teamId);
}

export function migrateErrorMessage(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const status = err.response?.status;
    const server = getApiErrorMessage(err, '');
    if (status === 400 && server.includes('不能迁移到当前空间')) return '不能迁移到当前空间';
    if (status === 403) return server || '需要管理员权限';
    if (status === 404) return server || '目标空间不存在';
    if (status === 409) return server || '目标空间已有同名项目组';
    if (server) return server;
  }
  return getApiErrorMessage(err, '迁移项目组失败');
}

export async function migrateProject(
  connection: TeamConnection,
  projectId: string,
  targetTeamId: string
): Promise<Project> {
  const base = connection.serverUrl.replace(/\/$/, '');
  try {
    const response = await axios.post(
      `${base}/api/projects/${projectId}/migrate`,
      { teamId: targetTeamId },
      { headers: { Authorization: `Bearer ${connection.token}` } }
    );
    if (response.data?.success === false) {
      throw new Error(response.data.error || '迁移项目组失败');
    }
    const data = response.data?.data;
    if (!data?.id) throw new Error('迁移成功但未返回项目组');
    return {
      id: String(data.id),
      teamId: data.teamId ?? data.team_id,
      name: data.name ?? '',
      description: data.description ?? undefined,
      gitRepoUrl: data.gitRepoUrl ?? data.git_repo_url ?? undefined,
      linkedProjectIds: data.linkedProjectIds ?? data.linked_project_ids ?? undefined,
      createdAt: data.createdAt ?? data.created_at,
      updatedAt: data.updatedAt ?? data.updated_at
    };
  } catch (err) {
    if (err instanceof Error && !axios.isAxiosError(err)) throw err;
    throw new Error(migrateErrorMessage(err));
  }
}

export async function resolveConnectionTeam(
  connection: TeamConnection
): Promise<{ teamId: string; teamName: string; isAdmin?: boolean } | null> {
  if (connection.teamId?.trim()) {
    return {
      teamId: connection.teamId.trim(),
      teamName: connection.teamName,
      isAdmin: connection.isAdmin
    };
  }
  const base = connection.serverUrl.replace(/\/$/, '');
  try {
    const response = await axios.get(`${base}/api/auth/team-info`, {
      headers: { Authorization: `Bearer ${connection.token}` }
    });
    const data = response.data?.data;
    if (!data?.id) return null;
    return {
      teamId: String(data.id),
      teamName: data.name || connection.teamName,
      isAdmin: typeof data.isAdmin === 'boolean' ? data.isAdmin : connection.isAdmin
    };
  } catch {
    return null;
  }
}
