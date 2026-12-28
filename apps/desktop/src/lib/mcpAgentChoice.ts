/** 设置里为每个团队连接选择要对准 MCP 的已登记 AI。只存 agentId/agentName，不含令牌。 */
export const MCP_AGENT_CHOICE_STORAGE_KEY = 'gteam.mcpAgentChoice';

export type McpAgentChoice = {
  agentId: string;
  agentName: string;
};

export type McpAgentChoiceStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

function defaultStorage(): McpAgentChoiceStorage | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null;
  }
}

function resolveStorage(storage?: McpAgentChoiceStorage | null): McpAgentChoiceStorage | null {
  if (storage !== undefined) return storage;
  return defaultStorage();
}

export function normalizeMcpAgentChoice(raw: unknown): McpAgentChoice | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const agentId = String(row.agentId ?? row.agent_id ?? '').trim();
  const agentName = String(row.agentName ?? row.agent_name ?? '').trim();
  if (!agentId && !agentName) return null;
  return { agentId, agentName };
}

export function loadMcpAgentChoices(storage?: McpAgentChoiceStorage | null): Record<string, McpAgentChoice> {
  const store = resolveStorage(storage);
  if (!store) return {};
  try {
    const raw = store.getItem(MCP_AGENT_CHOICE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, McpAgentChoice> = {};
    for (const [connectionId, value] of Object.entries(parsed as Record<string, unknown>)) {
      const id = String(connectionId || '').trim();
      const choice = normalizeMcpAgentChoice(value);
      if (!id || !choice) continue;
      out[id] = choice;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveMcpAgentChoice(
  connectionId: string,
  choice: McpAgentChoice | null,
  storage?: McpAgentChoiceStorage | null,
): Record<string, McpAgentChoice> {
  const id = String(connectionId || '').trim();
  const all = loadMcpAgentChoices(storage);
  if (!id) return all;
  const normalized = choice ? normalizeMcpAgentChoice(choice) : null;
  if (!normalized) delete all[id];
  else all[id] = normalized;
  const store = resolveStorage(storage);
  if (store) {
    try {
      store.setItem(MCP_AGENT_CHOICE_STORAGE_KEY, JSON.stringify(all));
    } catch {
      // 测试环境或隐私模式可能没有可用存储。
    }
  }
  return all;
}
