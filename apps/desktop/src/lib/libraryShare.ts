import type { AxiosInstance } from 'axios';
import { httpErrorStatus } from './taskListApi';

export type SharePermission = 'read' | 'write';

export type LibraryShare = {
  id?: string;
  token: string;
  url: string;
  expiresAt: string;
  permission: SharePermission;
};

export const SHARE_TTL_OPTIONS = [
  { label: '1 小时', seconds: 60 * 60 },
  { label: '24 小时', seconds: 60 * 60 * 24 },
  { label: '7 天', seconds: 60 * 60 * 24 * 7 }
];

export async function createLibraryShare(
  api: AxiosInstance,
  targetType: 'document' | 'folder',
  targetId: string,
  permission: SharePermission,
  expiresInSeconds: number
): Promise<LibraryShare> {
  const response = await api.post('/api/shares', { targetType, targetId, permission, expiresInSeconds });
  if (response.data?.success === false) throw new Error(response.data.error || '生成分享链接失败');
  const data = response.data?.data || {};
  if (!data.token || !data.url || !data.expiresAt) throw new Error('服务端没有返回完整的分享信息');
  return {
    id: data.id ? String(data.id) : undefined,
    token: String(data.token),
    url: String(data.url),
    expiresAt: String(data.expiresAt),
    permission: data.permission === 'write' ? 'write' : 'read'
  };
}

export function isShareApiMissing(error: unknown): boolean {
  const status = httpErrorStatus(error);
  return status === 404 || status === 501;
}

export const SHARE_API_MISSING_MESSAGE =
  '这份分享链接需要服务端提供按文件或文件夹生成时效令牌的接口。接口好了之后就可以生成只读或读写链接，有效期内外部不用预先登记。';

/** 创建弹框内仍可用本地保存的明文 token 续期（URL 不变）。 */
export async function renewLibraryShare(
  api: { patch: (url: string, body: unknown) => Promise<{ data: any }> },
  token: string,
  expiresInSeconds: number
): Promise<LibraryShare> {
  const response = await api.patch(`/api/shares/${encodeURIComponent(token)}/expiry`, {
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
    expiresAt: String(data.expiresAt),
    permission: (data.permission === 'write' ? 'write' : 'read') as SharePermission
  };
}

/** 管理列表按记录 id 续期：不取回明文 token，也不拼完整 URL。 */
export async function renewLibraryShareById(
  api: { patch: (url: string, body: unknown) => Promise<{ data: any }> },
  shareId: string,
  expiresInSeconds: number
): Promise<{ id: string; expiresAt: string; permission: SharePermission }> {
  const response = await api.patch(`/api/shares/id/${encodeURIComponent(shareId)}/expiry`, {
    expiresInSeconds
  });
  const data = response.data?.data ?? response.data;
  if (!data?.id || !data?.expiresAt) {
    throw new Error('服务端没有返回完整的续期信息');
  }
  return {
    id: String(data.id),
    expiresAt: String(data.expiresAt),
    permission: data.permission === 'write' ? 'write' : 'read'
  };
}

export type LibraryShareListItem = {
  id: string;
  targetType: 'document' | 'folder';
  targetId: string;
  name: string;
  permission: SharePermission;
  expiresAt: string;
  expired?: boolean;
  viewCount: number;
  lastViewedAt: string | null;
  /** 令牌前 6 位 + …，用来和手里的旧链接对上号；旧记录为 null */
  tokenHint?: string | null;
};

export async function listLibraryShares(api: AxiosInstance): Promise<LibraryShareListItem[]> {
  const response = await api.get('/api/shares');
  if (response.data?.success === false) throw new Error(response.data.error || '读取分享列表失败');
  const rows = Array.isArray(response.data?.data) ? response.data.data : [];
  return rows
    .map((row: any) => ({
      id: String(row.id || ''),
      expiresAt: String(row.expiresAt || ''),
      permission: (row.permission === 'write' ? 'write' : 'read') as SharePermission,
      targetType: (row.targetType === 'folder' ? 'folder' : 'document') as 'document' | 'folder',
      targetId: String(row.targetId || ''),
      name: String(row.name || ''),
      expired: Boolean(row.expired),
      viewCount: Number(row.viewCount ?? row.view_count ?? 0),
      lastViewedAt: row.lastViewedAt || row.last_viewed_at
        ? String(row.lastViewedAt || row.last_viewed_at)
        : null,
      tokenHint: row.tokenHint ? String(row.tokenHint) : null
    }))
    .filter((row: LibraryShareListItem) => row.id);
}

/** 按记录 id 修改权限（只读/读写）和/或有效期，链接地址不变。 */
export async function updateLibraryShareById(
  api: { patch: (url: string, body: unknown) => Promise<{ data: any }> },
  shareId: string,
  patch: { permission?: SharePermission; expiresInSeconds?: number }
): Promise<{ id: string; expiresAt: string; permission: SharePermission }> {
  const response = await api.patch(`/api/shares/id/${encodeURIComponent(shareId)}`, patch);
  const data = response.data?.data ?? response.data;
  if (!data?.id || !data?.expiresAt) throw new Error('服务端没有返回完整的分享信息');
  return {
    id: String(data.id),
    expiresAt: String(data.expiresAt),
    permission: data.permission === 'write' ? 'write' : 'read'
  };
}

/** 旧链接找不回时换发新链接（同一条记录、权限不变），旧链接立即失效。 */
export async function rotateLibraryShareById(
  api: { post: (url: string, body: unknown) => Promise<{ data: any }> },
  shareId: string,
  expiresInSeconds?: number
): Promise<LibraryShare> {
  const response = await api.post(
    `/api/shares/id/${encodeURIComponent(shareId)}/rotate`,
    expiresInSeconds ? { expiresInSeconds } : {}
  );
  const data = response.data?.data ?? response.data;
  if (!data?.token || !data?.url || !data?.expiresAt) throw new Error('服务端没有返回完整的分享信息');
  return {
    id: String(data.id),
    token: String(data.token),
    url: String(data.url),
    expiresAt: String(data.expiresAt),
    permission: data.permission === 'write' ? 'write' : 'read'
  };
}

export function sharePermissionLabel(permission: string): string {
  return permission === 'write' ? '读写（外部可改内容）' : '只读（外部只能看）';
}
