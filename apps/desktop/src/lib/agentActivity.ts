import axios from 'axios';
import type { TeamConnection } from '@gteam/shared';
import { getApiErrorMessage } from './apiError';

export type AgentActivityItem = {
  id: string;
  agentId: string;
  agentName: string;
  status: 'idle' | 'running' | 'waiting' | 'error' | string;
  summary: string;
  detail?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  updatedAt?: string | null;
};

export function normalizeAgentActivity(raw: unknown): AgentActivityItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const id = String(row.id ?? row.sessionId ?? row.session_id ?? '').trim();
  const agentId = String(row.agentId ?? row.agent_id ?? row.userId ?? row.user_id ?? '').trim();
  if (!id && !agentId) return null;
  const statusRaw = String(row.status ?? row.state ?? 'running').trim().toLowerCase();
  const summary = String(
    row.summary ?? row.title ?? row.action ?? row.currentTool ?? row.current_tool ?? ''
  ).trim();
  const nameSource = row.agentName ?? row.agent_name ?? row.name ?? (agentId || id);
  return {
    id: id || agentId,
    agentId: agentId || id,
    agentName: String(nameSource).trim() || agentId || id,
    status: statusRaw || 'running',
    summary: summary || '（无摘要）',
    detail: row.detail == null && row.message == null ? null : String(row.detail ?? row.message),
    projectId: row.projectId == null && row.project_id == null ? null : String(row.projectId ?? row.project_id),
    projectName:
      row.projectName == null && row.project_name == null
        ? null
        : String(row.projectName ?? row.project_name),
    updatedAt:
      row.updatedAt == null && row.updated_at == null ? null : String(row.updatedAt ?? row.updated_at)
  };
}

function activityPaths(connection: TeamConnection): string[] {
  const teamId = connection.teamId?.trim();
  const paths: string[] = [];
  if (teamId) {
    paths.push(`/api/agents/activity?teamId=${encodeURIComponent(teamId)}`);
  }
  paths.push('/api/agents/activity', '/api/mcp/sessions');
  return paths;
}

/**
 * 拉取代理动态：优先 GET /api/agents/activity，其次 GET /api/mcp/sessions（同一份数据）。
 */
export async function fetchAgentActivity(connection: TeamConnection): Promise<{
  items: AgentActivityItem[];
  unavailableReason?: string;
  source?: string;
}> {
  const base = connection.serverUrl.replace(/\/$/, '');
  const paths = activityPaths(connection);
  let saw404 = false;
  for (const path of paths) {
    try {
      const response = await axios.get(`${base}${path}`, {
        headers: { Authorization: `Bearer ${connection.token}` }
      });
      if (response.data?.success === false) {
        throw new Error(response.data.error || '加载代理动态失败');
      }
      const rows: unknown[] = Array.isArray(response.data?.data) ? response.data.data : [];
      return {
        items: rows.map(normalizeAgentActivity).filter((item): item is AgentActivityItem => item != null),
        source: path.split('?')[0]
      };
    } catch (err) {
      if (axios.isAxiosError(err) && err.response?.status === 404) {
        saw404 = true;
        continue;
      }
      if (err instanceof Error && !axios.isAxiosError(err)) throw err;
      throw new Error(getApiErrorMessage(err, '加载代理动态失败'));
    }
  }
  return {
    items: [],
    unavailableReason: saw404
      ? '服务端尚未提供代理动态接口（GET /api/agents/activity 或 /api/mcp/sessions）'
      : undefined
  };
}

export function activityStatusLabel(status: string): string {
  switch (status) {
    case 'idle':
      return '空闲';
    case 'running':
      return '进行中';
    case 'waiting':
      return '等待中';
    case 'error':
      return '出错';
    default:
      return status || '未知';
  }
}
