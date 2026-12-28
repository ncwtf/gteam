// 项目组缓存的来源（服务器地址 + 空间 + 登录令牌）：变了就要清缓存、重拉，旧响应丢弃
import type { TeamConnection } from '@gteam/shared';

/** 连接的服务器地址或空间（teamId）真的变了：项目组缓存不再可信 */
export function projectSourceChanged(
  before: Pick<TeamConnection, 'serverUrl' | 'teamId'>,
  updates: Partial<Pick<TeamConnection, 'serverUrl' | 'teamId'>>
): boolean {
  const norm = (url: string | undefined) => (url || '').trim().replace(/\/+$/, '').toLowerCase();
  if (updates.serverUrl !== undefined && norm(updates.serverUrl) !== norm(before.serverUrl)) return true;
  if (updates.teamId !== undefined && (updates.teamId || '') !== (before.teamId || '') && Boolean(before.teamId)) return true;
  return false;
}

/** App 据此决定何时重拉项目组；令牌只取长度和末 6 位做指纹（仅内存比较，不落盘不打印） */
export function projectReloadKey(connection: Pick<TeamConnection, 'id' | 'serverUrl' | 'teamId' | 'token'>): string {
  const token = connection.token || '';
  const fingerprint = token ? `${token.length}.${token.slice(-6)}` : '0';
  return `${connection.id}:${connection.serverUrl}:${connection.teamId || ''}:${fingerprint}`;
}

/** 发请求时的连接（地址+令牌）和收到响应时不一样：响应来自旧服务器/旧登录，丢弃 */
export function isStaleProjectsResponse(
  requested: Pick<TeamConnection, 'serverUrl' | 'token'>,
  current: Pick<TeamConnection, 'serverUrl' | 'token'> | undefined
): boolean {
  if (!current) return true;
  return current.serverUrl !== requested.serverUrl || current.token !== requested.token;
}

