import axios, { AxiosInstance } from 'axios';

const SHARE_PATH_RE = /\/api\/task-lists\/shares\/([^/?#]+)\/?/i;

export type SharedTaskListArgs = {
  token?: string;
  url?: string;
  team?: string;
};

export type SetSharedTaskItemArgs = SharedTaskListArgs & {
  line: number;
  checked?: boolean;
  /** 待办行状态；写入行内 <!--gteam-status:…-->，不写整份文档 metadata.status */
  status?: 'pending' | 'fixed' | 'retest_passed' | 'retest_failed';
};

export const getSharedTaskListTool = {
  name: 'get_shared_task_list',
  description: '用时效分享令牌查看一份任务清单文档，无需预先登记，过期作废',
  inputProperties: {
    token: { type: 'string', description: '分享令牌，或完整分享 URL' },
    url: { type: 'string', description: '完整分享 URL（也可只填 token）' },
    team: {
      type: 'string',
      description: '团队标识（serverUrl 或 teamName），不提供则使用默认团队；若传入完整 URL 则优先用该 URL 的 origin'
    }
  },
  required: [] as string[]
};

export const setSharedTaskItemTool = {
  name: 'set_shared_task_item',
  description: '用时效分享令牌勾选或取消一份任务清单文档中的一项，无需预先登记，过期作废',
  inputProperties: {
    token: { type: 'string', description: '分享令牌，或完整分享 URL' },
    url: { type: 'string', description: '完整分享 URL（也可只填 token）' },
    line: { type: 'number', description: '任务行号（从 0 开始，与桌面端一致）' },
    checked: { type: 'boolean', description: '设为已勾选或未勾选；省略则切换' },
    status: {
      type: 'string',
      description: '待办行状态：pending / fixed / retest_passed / retest_failed；写入该行注解，不写整份文档 status'
    },
    team: {
      type: 'string',
      description: '团队标识（serverUrl 或 teamName），不提供则使用默认团队；若传入完整 URL 则优先用该 URL 的 origin'
    }
  },
  required: ['line'] as string[]
};

export function extractShareToken(input: string): string | null {
  const value = String(input || '').trim();
  if (!value) return null;
  try {
    if (/^https?:\/\//i.test(value)) {
      const parsed = new URL(value);
      const match = parsed.pathname.match(SHARE_PATH_RE);
      return match ? decodeURIComponent(match[1]) : null;
    }
  } catch {
    return null;
  }
  const pathMatch = value.match(SHARE_PATH_RE);
  if (pathMatch) return decodeURIComponent(pathMatch[1]);
  return value;
}

export function extractShareOrigin(input: string): string | null {
  const value = String(input || '').trim();
  if (!/^https?:\/\//i.test(value)) return null;
  try {
    const parsed = new URL(value);
    if (!SHARE_PATH_RE.test(parsed.pathname)) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function resolveTokenAndOrigin(args: SharedTaskListArgs, fallbackBaseUrl?: string): {
  token: string;
  baseUrl: string;
} {
  const raw = String(args.url || args.token || '').trim();
  if (!raw) throw new Error('缺少分享令牌或 URL');
  const token = extractShareToken(raw);
  if (!token) throw new Error('无法从参数中解析分享令牌');
  const fromUrl = extractShareOrigin(raw);
  const baseUrl = (fromUrl || fallbackBaseUrl || '').replace(/\/$/, '');
  if (!baseUrl) throw new Error('缺少团队服务地址');
  return { token, baseUrl };
}

function publicClient(baseUrl: string): AxiosInstance {
  return axios.create({
    baseURL: baseUrl,
    headers: { 'Content-Type': 'application/json' },
    validateStatus: () => true
  });
}

function raiseShareError(status: number, error: unknown, fallback: string): never {
  const message =
    typeof error === 'string' && error.trim()
      ? error
      : fallback;
  const err = new Error(message) as Error & { response?: { status: number; data: { error: string } } };
  err.response = { status, data: { error: message } };
  throw err;
}

/** 仅请求公开分享路径；不附带用户 JWT。 */
export async function getSharedTaskList(
  args: SharedTaskListArgs,
  fallbackBaseUrl?: string
) {
  const { token, baseUrl } = resolveTokenAndOrigin(args, fallbackBaseUrl);
  const api = publicClient(baseUrl);
  const response = await api.get(`/api/task-lists/shares/${encodeURIComponent(token)}`);
  if (response.status === 410) {
    raiseShareError(410, response.data?.error, '分享已过期');
  }
  if (response.status === 404 || response.data?.success === false) {
    raiseShareError(response.status || 404, response.data?.error, '分享不存在');
  }
  if (response.status >= 400) {
    raiseShareError(response.status, response.data?.error, '读取分享任务清单失败');
  }
  return response.data?.data ?? response.data;
}

export async function setSharedTaskItem(
  args: SetSharedTaskItemArgs,
  fallbackBaseUrl?: string
) {
  if (typeof args.line !== 'number' || !Number.isInteger(args.line)) {
    throw new Error('line 必须是整数');
  }
  if (args.checked !== undefined && typeof args.checked !== 'boolean') {
    throw new Error('checked 必须是布尔值');
  }
  const allowed = new Set(['pending', 'fixed', 'retest_passed', 'retest_failed']);
  if (args.status !== undefined && !allowed.has(args.status)) {
    throw new Error('status 无效');
  }
  const { token, baseUrl } = resolveTokenAndOrigin(args, fallbackBaseUrl);
  const api = publicClient(baseUrl);
  const body: { line: number; checked?: boolean; status?: string } = { line: args.line };
  if (typeof args.checked === 'boolean') body.checked = args.checked;
  if (args.status) body.status = args.status;
  const response = await api.post(
    `/api/task-lists/shares/${encodeURIComponent(token)}/items`,
    body
  );
  if (response.status === 410) {
    raiseShareError(410, response.data?.error, '分享已过期');
  }
  if (response.status === 400) {
    raiseShareError(400, response.data?.error, '该行不是任务勾选行');
  }
  if (response.status === 404 || response.data?.success === false) {
    raiseShareError(response.status || 404, response.data?.error, '分享不存在');
  }
  if (response.status >= 400) {
    raiseShareError(response.status, response.data?.error, '更新任务勾选失败');
  }
  return response.data?.data ?? response.data;
}
