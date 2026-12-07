import axios, { type AxiosInstance } from 'axios';

export type TeamAgentTarget = {
  serverUrl: string;
  token: string;
  teamName?: string;
  agentId?: string;
  agentName?: string;
};

export type AgentSession = {
  token: string;
  agentId: string;
  name: string;
  teamId?: string;
  sessionId?: string;
  expiresAt: number;
};

export type AgentSessionStore = Map<string, AgentSession>;

const REFRESH_SKEW_MS = 60_000;

export function resolveAgentTarget(
  team: TeamAgentTarget,
  env: NodeJS.ProcessEnv = process.env
): { agentId?: string; agentName?: string } | null {
  const agentId = String(team.agentId || env.GTEAM_AGENT_ID || '').trim();
  const agentName = String(team.agentName || env.GTEAM_AGENT_NAME || '').trim();
  if (!agentId && !agentName) return null;
  return {
    ...(agentId ? { agentId } : {}),
    ...(agentName ? { agentName } : {})
  };
}

function expiresAtFromExpiresIn(expiresIn: unknown, now = Date.now()): number {
  if (typeof expiresIn === 'number' && Number.isFinite(expiresIn)) {
    return now + Math.max(0, expiresIn) * 1000;
  }
  const raw = String(expiresIn || '').trim();
  const match = /^(\d+)([smhd])$/i.exec(raw);
  if (!match) return now + 12 * 60 * 60 * 1000;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const mult = unit === 's' ? 1000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
  return now + amount * mult;
}

/** 用人类成员令牌为已登记 AI 签发会话令牌；结果只放内存，不写盘、不打日志。 */
export async function mintAgentSession(
  humanApi: AxiosInstance,
  target: { agentId?: string; agentName?: string; teamId?: string }
): Promise<AgentSession> {
  const body: Record<string, string> = {};
  if (target.agentId) body.agentId = target.agentId;
  if (target.agentName) body.name = target.agentName;
  if (target.teamId) body.teamId = target.teamId;
  const response = await humanApi.post('/api/agents/token', body);
  const data = response.data?.data || {};
  const token = String(data.token || '');
  const agentId = String(data.agentId || '');
  const name = String(data.name || target.agentName || '');
  if (!token || !agentId) {
    throw new Error('签发 AI 令牌失败：返回数据无效');
  }
  return {
    token,
    agentId,
    name,
    teamId: data.teamId ? String(data.teamId) : target.teamId,
    expiresAt: expiresAtFromExpiresIn(data.expiresIn)
  };
}

export function agentApiClient(baseURL: string, agentToken: string): AxiosInstance {
  return axios.create({
    baseURL,
    headers: {
      Authorization: `Bearer ${agentToken}`,
      'Content-Type': 'application/json'
    }
  });
}

export async function ensureAgentSession(
  store: AgentSessionStore,
  humanApi: AxiosInstance,
  team: TeamAgentTarget,
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now()
): Promise<AgentSession | null> {
  const target = resolveAgentTarget(team, env);
  if (!target) return null;
  const key = team.serverUrl;
  const cached = store.get(key);
  if (cached && cached.expiresAt - REFRESH_SKEW_MS > now) {
    const idOk = !target.agentId || cached.agentId === target.agentId;
    const nameOk = Boolean(target.agentId)
      || !target.agentName
      || cached.name.toLowerCase() === target.agentName.toLowerCase();
    if (idOk && nameOk) return cached;
  }
  const session = await mintAgentSession(humanApi, target);
  const previous = store.get(key);
  if (previous?.sessionId && previous.agentId === session.agentId) {
    session.sessionId = previous.sessionId;
  }
  store.set(key, session);
  return session;
}

export type HeartbeatArgs = {
  status?: string;
  summary: string;
  detail?: string | null;
  projectId?: string;
  teamId?: string;
};

/** 用 AI 自己的令牌上报/更新动态。失败由调用方吞掉，避免打断工具。 */
export async function postAgentHeartbeat(
  session: AgentSession,
  baseURL: string,
  args: HeartbeatArgs
): Promise<AgentSession> {
  const api = agentApiClient(baseURL, session.token);
  const body: Record<string, unknown> = {
    status: args.status || 'running',
    summary: args.summary,
    detail: args.detail ?? null
  };
  if (args.projectId) body.projectId = args.projectId;
  if (args.teamId || session.teamId) body.teamId = args.teamId || session.teamId;
  if (session.sessionId) body.sessionId = session.sessionId;
  const response = await api.post('/api/agents/activity', body);
  const data = response.data?.data || {};
  if (data.id) session.sessionId = String(data.id);
  return session;
}
