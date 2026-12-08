import type { AxiosInstance } from 'axios';

export type TaskListShare = {
  token: string;
  url: string;
  expiresAt: string;
};

export type TaskListShareListItem = TaskListShare & {
  kind: 'document' | 'user';
  targetType: 'document' | 'user';
  targetId: string;
  name: string;
  permission: 'read' | 'write';
  expired?: boolean;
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
  return { token: String(data.token), url: String(data.url), expiresAt: String(data.expiresAt) };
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
  return { token: String(data.token), url: String(data.url), expiresAt: String(data.expiresAt) };
}

export async function listTaskListShares(api: AxiosInstance): Promise<TaskListShareListItem[]> {
  const response = await api.get('/api/task-lists/shares');
  if (response.data?.success === false) throw new Error(response.data.error || '读取分享列表失败');
  const rows = Array.isArray(response.data?.data) ? response.data.data : [];
  return rows.map((row: any) => ({
    kind: row.kind === 'user' ? 'user' : 'document',
    token: String(row.token),
    url: String(row.url),
    expiresAt: String(row.expiresAt),
    targetType: row.targetType === 'user' ? 'user' : 'document',
    targetId: String(row.targetId || ''),
    name: String(row.name || ''),
    permission: row.permission === 'read' ? 'read' : 'write',
    expired: Boolean(row.expired)
  }));
}
