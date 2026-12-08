import type { AxiosInstance } from 'axios';
import { httpErrorStatus } from './taskListApi';

export type SharePermission = 'read' | 'write';

export type LibraryShare = {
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
    token: String(data.token),
    url: String(data.url),
    expiresAt: String(data.expiresAt),
    permission: (data.permission === 'write' ? 'write' : 'read') as SharePermission
  };
}
