import axios from 'axios';
import type { TeamConnection } from '@gteam/shared';
import { getApiErrorMessage } from './apiError';

/** 项目组成员；对接服务端 mapTeamMember（含 isAgent / kind / mention）。 */
export type TeamMemberInfo = {
  userId: string;
  name: string;
  role: string | null;
  isAdmin: boolean;
  isOwner?: boolean;
  canResetPassword?: boolean;
  /** 正式 AI 成员 */
  isAgent: boolean;
  /** human | agent | ai | bot 等 */
  kind: string | null;
  /** 服务端给出的 @ 标签，如 @CodeBot */
  mention: string;
  canBeMentioned: boolean;
  canBeAssigned: boolean;
};

export function mentionTokenForName(name: string, userId?: string): string {
  const label = String(name || '').replace(/\s+/g, '') || String(userId || '');
  return label ? `@${label}` : '';
}

export function isAgentKind(kind: unknown): boolean {
  const value = String(kind || '').trim().toLowerCase();
  return value === 'agent' || value === 'ai' || value === 'bot';
}

export function normalizeTeamMember(raw: unknown): TeamMemberInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const userId = String(row.userId ?? row.user_id ?? row.id ?? '').trim();
  if (!userId) return null;
  const name = String(row.name ?? row.userName ?? row.user_name ?? userId).trim() || userId;
  const roleRaw = row.role;
  const role = roleRaw == null || String(roleRaw).trim() === '' ? null : String(roleRaw).trim();
  const kindRaw = row.kind ?? row.memberKind ?? row.member_kind ?? row.type;
  const kindNormalized = kindRaw == null || String(kindRaw).trim() === ''
    ? 'human'
    : String(kindRaw).trim().toLowerCase();
  const isAgent =
    row.isAgent === true ||
    row.is_agent === true ||
    row.isAi === true ||
    row.is_ai === true ||
    row.isBot === true ||
    row.is_bot === true ||
    isAgentKind(kindNormalized);
  const kind = isAgent ? (isAgentKind(kindNormalized) ? kindNormalized : 'agent') : 'human';
  const mentionRaw = row.mention == null ? '' : String(row.mention).trim();
  const mention = mentionRaw || mentionTokenForName(name, userId);
  return {
    userId,
    name,
    role,
    isAdmin: Boolean(row.isAdmin ?? row.is_admin),
    ...(row.isOwner !== undefined || row.is_owner !== undefined
      ? { isOwner: Boolean(row.isOwner ?? row.is_owner) }
      : {}),
    ...(typeof row.canResetPassword === "boolean" || typeof row.can_reset_password === "boolean"
      ? {
          canResetPassword:
            typeof row.canResetPassword === "boolean"
              ? row.canResetPassword
              : Boolean(row.can_reset_password)
        }
      : {}),
    isAgent,
    kind,
    mention,
    canBeMentioned: row.canBeMentioned !== false && row.can_be_mentioned !== false,
    canBeAssigned: row.canBeAssigned !== false && row.can_be_assigned !== false
  };
}

export function mentionToken(member: Pick<TeamMemberInfo, 'mention' | 'name' | 'userId'>): string {
  if (member.mention && member.mention.trim()) {
    return member.mention.startsWith('@') ? member.mention : `@${member.mention}`;
  }
  return mentionTokenForName(member.name, member.userId);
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

/** 从正文 @标签与显式 userId 收集正式 mentionedUserIds（对齐服务端 resolveMentionedUserIds）。 */
export function collectMentionedUserIds(
  text: string,
  members: TeamMemberInfo[],
  explicitIds: string[] = []
): string[] {
  const resolved: string[] = [];
  const seen = new Set<string>();
  const add = (id: string) => {
    if (!id || seen.has(id)) return;
    if (!members.some((member) => member.userId === id && member.canBeMentioned !== false)) return;
    seen.add(id);
    resolved.push(id);
  };
  for (const id of explicitIds) add(String(id || '').trim());

  const labels: string[] = [];
  const labelSeen = new Set<string>();
  const re = /@([^\s@]+)/g;
  let match: RegExpExecArray | null;
  const source = String(text || '');
  while ((match = re.exec(source)) !== null) {
    const label = match[1].trim();
    if (!label || labelSeen.has(label)) continue;
    labelSeen.add(label);
    labels.push(label);
  }
  if (labels.length === 0) return resolved;

  const byLabel = new Map<string, string>();
  for (const member of members) {
    const token = mentionToken(member).replace(/^@/, '');
    if (token && !byLabel.has(token)) byLabel.set(token, member.userId);
    if (!byLabel.has(member.userId)) byLabel.set(member.userId, member.userId);
  }
  for (const label of labels) {
    const id = byLabel.get(label);
    if (id) add(id);
  }
  return resolved;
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

function agentListPaths(connection: TeamConnection): string[] {
  const teamId = connection.teamId?.trim();
  const paths: string[] = [];
  if (teamId) {
    paths.push(`/api/agents?teamId=${encodeURIComponent(teamId)}`);
    paths.push(`/api/teams/${encodeURIComponent(teamId)}/agents`);
  }
  paths.push('/api/agents');
  return paths;
}

/**
 * 列出正式 AI 成员：GET /api/agents、/api/teams/:teamId/agents。
 * 404 时返回空并带缺口说明（兼容旧服务端）。
 */
export async function fetchConnectedAgents(connection: TeamConnection): Promise<{
  agents: TeamMemberInfo[];
  unavailableReason?: string;
}> {
  const base = connection.serverUrl.replace(/\/$/, '');
  const paths = agentListPaths(connection);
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
        .map((item) => ({
          ...item,
          isAgent: true,
          kind: item.kind && isAgentKind(item.kind) ? item.kind : 'agent'
        }));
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

/** 只有团队管理员可以登记 AI（与即将收紧的 POST /api/agents 一致）。未标明 isAdmin 视为无权。 */
export function canRegisterTeamAgent(connection: Pick<TeamConnection, 'isAdmin'>): boolean {
  return connection.isAdmin === true;
}

/** 登记或复用 AI 正式成员：POST /api/agents（仅管理员） */
export async function registerAgentMember(
  connection: TeamConnection,
  input: { name: string; role?: string | null; teamId?: string | null }
): Promise<TeamMemberInfo> {
  if (!canRegisterTeamAgent(connection)) {
    throw new Error('只有管理员可以登记 AI 成员');
  }
  const base = connection.serverUrl.replace(/\/$/, '');
  const teamId = (input.teamId || connection.teamId || '').trim();
  try {
    const response = await axios.post(
      `${base}/api/agents`,
      {
        name: input.name.trim(),
        ...(input.role ? { role: input.role } : {}),
        ...(teamId ? { teamId } : {})
      },
      { headers: { Authorization: `Bearer ${connection.token}` } }
    );
    if (response.data?.success === false) {
      throw new Error(response.data.error || '登记 AI 成员失败');
    }
    const member = normalizeTeamMember(response.data?.data);
    if (!member) throw new Error('登记 AI 成员失败：返回数据无效');
    return { ...member, isAgent: true, kind: member.kind || 'agent' };
  } catch (err) {
    if (err instanceof Error && !axios.isAxiosError(err)) throw err;
    throw new Error(getApiErrorMessage(err, '登记 AI 成员失败'));
  }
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
      byId.set(agent.userId, {
        ...existing,
        isAgent: true,
        kind: existing.kind && isAgentKind(existing.kind) ? existing.kind : agent.kind || 'agent',
        mention: existing.mention || agent.mention,
        canBeMentioned: existing.canBeMentioned !== false,
        canBeAssigned: existing.canBeAssigned !== false
      });
    } else {
      byId.set(agent.userId, agent);
    }
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh'));
}
