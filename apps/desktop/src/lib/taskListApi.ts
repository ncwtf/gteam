import type { AxiosInstance } from 'axios';

export type TaskListShare = {
  id?: string;
  token: string;
  url: string;
  expiresAt: string;
};

export type TaskListShareListItem = {
  id: string;
  kind: 'document' | 'user';
  targetType: 'document' | 'user';
  targetId: string;
  name: string;
  permission: 'read' | 'write';
  expiresAt: string;
  expired?: boolean;
  viewCount: number;
  lastViewedAt: string | null;
};

export async function saveTaskListDocument(api: AxiosInstance, documentId: string, markdown: string): Promise<unknown> {
  const response = await api.put(`/api/documents/${documentId}`, { content: markdown });
  if (response.data?.success === false) throw new Error(response.data.error || '保存测试反馈失败');
  return response.data?.data;
}

export async function saveTaskListMetadata(api: AxiosInstance, documentId: string, metadata: Record<string, unknown>): Promise<unknown> {
  const response = await api.put(`/api/documents/${documentId}`, { metadata });
  if (response.data?.success === false) throw new Error(response.data.error || '保存测试反馈失败');
  return response.data?.data;
}

export async function createTaskListShare(
  api: AxiosInstance,
  documentId: string,
  expiresInSeconds: number
): Promise<TaskListShare> {
  const response = await api.post(`/api/task-lists/${documentId}/shares`, { expiresInSeconds });
  if (response.data?.success === false) throw new Error(response.data.error || '生成分享链接失败');
  const data = response.data?.data || {};
  if (!data.token || !data.url || !data.expiresAt) throw new Error('服务端没有返回完整的分享信息');
  return {
    id: data.id ? String(data.id) : undefined,
    token: String(data.token),
    url: String(data.url),
    expiresAt: String(data.expiresAt)
  };
}

export function httpErrorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const status = (error as { response?: { status?: unknown } }).response?.status;
  return typeof status === 'number' ? status : undefined;
}

export function isTaskListApiMissing(error: unknown): boolean {
  const status = httpErrorStatus(error);
  return status === 404 || status === 501;
}

export const TASK_LIST_API_MISSING_MESSAGE =
  '这份清单的分享链接需要服务端按文档提供接口。接口好了之后就可以生成时效链接，并用同一令牌通过 MCP 发给任意 AI。';

/** 创建弹框内仍可用本地保存的明文 token 续期。 */
export async function renewTaskListShare(
  api: { patch: (url: string, body: unknown) => Promise<{ data: any }> },
  token: string,
  expiresInSeconds: number
): Promise<TaskListShare> {
  const response = await api.patch(`/api/task-lists/shares/${encodeURIComponent(token)}`, {
    expiresInSeconds
  });
  const data = response.data?.data ?? response.data;
  if (!data?.token || !data?.url || !data?.expiresAt) {
    throw new Error('服务端没有返回完整的分享信息');
  }
  return {
    id: data.id ? String(data.id) : undefined,
    token: String(data.token),
    url: String(data.url),
    expiresAt: String(data.expiresAt)
  };
}

/** 管理列表按记录 id 续期：不取回明文 token。 */
export async function renewTaskListShareById(
  api: { patch: (url: string, body: unknown) => Promise<{ data: any }> },
  shareId: string,
  expiresInSeconds: number
): Promise<{ id: string; expiresAt: string }> {
  const response = await api.patch(`/api/task-lists/shares/id/${encodeURIComponent(shareId)}`, {
    expiresInSeconds
  });
  const data = response.data?.data ?? response.data;
  if (!data?.id || !data?.expiresAt) {
    throw new Error('服务端没有返回完整的续期信息');
  }
  return { id: String(data.id), expiresAt: String(data.expiresAt) };
}

export async function listTaskListShares(api: AxiosInstance): Promise<TaskListShareListItem[]> {
  const response = await api.get('/api/task-lists/shares');
  if (response.data?.success === false) throw new Error(response.data.error || '读取分享列表失败');
  const rows = Array.isArray(response.data?.data) ? response.data.data : [];
  return rows
    .map((row: any) => ({
      id: String(row.id || ''),
      kind: (row.kind === 'user' ? 'user' : 'document') as 'document' | 'user',
      expiresAt: String(row.expiresAt || ''),
      targetType: (row.targetType === 'user' ? 'user' : 'document') as 'document' | 'user',
      targetId: String(row.targetId || ''),
      name: String(row.name || ''),
      permission: (row.permission === 'read' ? 'read' : 'write') as 'read' | 'write',
      expired: Boolean(row.expired),
      viewCount: Number(row.viewCount ?? row.view_count ?? 0),
      lastViewedAt: row.lastViewedAt || row.last_viewed_at
        ? String(row.lastViewedAt || row.last_viewed_at)
        : null
    }))
    .filter((row: TaskListShareListItem) => row.id);
}
