import axios from 'axios';
import type { TeamConnection } from '@gteam/shared';
import { getApiErrorMessage } from './apiError';

/** 项目组成员。服务端若返回 AI 标记字段会映射到 isAgent。 */
export type TeamMemberInfo = {
  userId: string;
  name: string;
  role: string | null;
  isAdmin: boolean;
  /** 连进来的 AI 正式成员；服务端未提供标记时为 false */
  isAgent: boolean;
  /** 原始 kind（若有）：human | agent | ai 等 */
  kind: string | null;
};

export function normalizeTeamMember(raw: unknown): TeamMemberInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const userId = String(row.userId ?? row.user_id ?? '').trim();
  if (!userId) return null;
  const name = String(row.name ?? row.userName ?? row.user_name ?? userId).trim() || userId;
  const roleRaw = row.role;
  const role = roleRaw == null || String(roleRaw).trim() === '' ? null : String(roleRaw).trim();
  const kindRaw = row.kind ?? row.memberKind ?? row.member_kind ?? row.type;
  const kind = kindRaw == null ? null : String(kindRaw).trim().toLowerCase() || null;
  const flagged =
    row.isAgent === true ||
    row.is_agent === true ||
    row.isAi === true ||
    row.is_ai === true ||
    row.isBot === true ||
    row.is_bot === true ||
    kind === 'agent' ||
    kind === 'ai' ||
    kind === 'bot';
  return {
    userId,
    name,
    role,
    isAdmin: Boolean(row.isAdmin ?? row.is_admin),
    isAgent: flagged,
    kind
  };
}

export function mentionToken(member: Pick<TeamMemberInfo, 'name' | 'userId'>): string {
  const label = (member.name || member.userId).replace(/\s+/g, '');
  return `@${label}`;
}

/** 在正文光标处插入 @成员；无选区信息时追加到末尾。 */
export function insertMention(text: string, member: TeamMemberInfo, cursor?: number | null): string {
  const token = `${mentionToken(member)} `;
  if (cursor == null || cursor < 0 || cursor > text.length) {
    const needsSpace = text.length > 0 && !/\s$/.test(text);
    return `${text}${needsSpace ? ' ' : ''}${token}`;
  }
  return `${text.slice(0, cursor)}${token}${text.slice(cursor)}`;
}

export async function fetchProjectMembers(
  connection: TeamConnection,
  projectId: string
): Promise<TeamMemberInfo[]> {
  const base = connection.serverUrl.replace(/\/$/, '');
  try {
    const response = await axios.get(`${base}/api/projects/${projectId}/members`, {
      headers: { Authorization: `Bearer ${connection.token}` }
    });
    if (response.data?.success === false) {
      throw new Error(response.data.error || '加载成员失败');
    }
    const rows: unknown[] = Array.isArray(response.data?.data) ? response.data.data : [];
    return rows.map(normalizeTeamMember).filter((item): item is TeamMemberInfo => item != null);
  } catch (err) {
    if (err instanceof Error && !axios.isAxiosError(err)) throw err;
    throw new Error(getApiErrorMessage(err, '加载成员失败'));
  }
}

/**
 * 列出「可作为正式成员的已连接 AI」。
 * 约定（待霍金实现）：GET /api/agents 或 /api/teams/:teamId/agents
 * 返回前仍合并进成员列表展示；404 时返回空并带上缺口说明。
 */
export async function fetchConnectedAgents(connection: TeamConnection): Promise<{
  agents: TeamMemberInfo[];
  unavailableReason?: string;
}> {
  const base = connection.serverUrl.replace(/\/$/, '');
  const paths = [
    '/api/agents',
    connection.teamId ? `/api/teams/${connection.teamId}/agents` : null
  ].filter(Boolean) as string[];
  let last404 = false;
  for (const path of paths) {
    try {
      const response = await axios.get(`${base}${path}`, {
        headers: { Authorization: `Bearer ${connection.token}` }
      });
      if (response.data?.success === false) {
        throw new Error(response.data.error || '加载 AI 成员失败');
      }
      const rows: unknown[] = Array.isArray(response.data?.data) ? response.data.data : [];
      const agents = rows
        .map(normalizeTeamMember)
        .filter((item): item is TeamMemberInfo => item != null)
        .map((item) => ({ ...item, isAgent: true, kind: item.kind || 'agent' }));
      return { agents };
    } catch (err) {
      if (axios.isAxiosError(err) && err.response?.status === 404) {
        last404 = true;
        continue;
      }
      if (err instanceof Error && !axios.isAxiosError(err)) throw err;
      throw new Error(getApiErrorMessage(err, '加载 AI 成员失败'));
    }
  }
  return {
    agents: [],
    unavailableReason: last404
      ? '服务端尚未提供 AI 成员列表接口（GET /api/agents 或 /api/teams/:teamId/agents）'
      : undefined
  };
}

export function mergeMembersWithAgents(
  members: TeamMemberInfo[],
  agents: TeamMemberInfo[]
): TeamMemberInfo[] {
  const byId = new Map<string, TeamMemberInfo>();
  for (const member of members) byId.set(member.userId, member);
  for (const agent of agents) {
    const existing = byId.get(agent.userId);
    if (existing) {
      byId.set(agent.userId, { ...existing, isAgent: true, kind: existing.kind || agent.kind || 'agent' });
    } else {
      byId.set(agent.userId, agent);
    }
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh'));
}
