import type { AxiosInstance } from 'axios';

export type TaskListShare = {
  token: string;
  url: string;
  expiresAt: string;
};

export async function loadRemoteTaskList(api: AxiosInstance): Promise<string | null> {
  const response = await api.get('/api/task-lists/me');
  if (response.data?.success === false) throw new Error(response.data.error || '加载任务清单失败');
  const markdown = response.data?.data?.markdown;
  return typeof markdown === 'string' ? markdown : null;
}

export async function saveRemoteTaskList(api: AxiosInstance, markdown: string): Promise<void> {
  const response = await api.put('/api/task-lists/me', { markdown });
  if (response.data?.success === false) throw new Error(response.data.error || '保存任务清单失败');
}

export async function createTaskListShare(
  api: AxiosInstance,
  expiresInSeconds: number
): Promise<TaskListShare> {
  const response = await api.post('/api/task-lists/me/shares', { expiresInSeconds });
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
  '分享和云端同步需要服务端接口，接口好了之后就可以生成时效链接，并用同一令牌通过 MCP 发给任意 AI。';
