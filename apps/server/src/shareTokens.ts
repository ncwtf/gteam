import crypto from 'crypto';
import { Request } from 'express';

export const MAX_SHARE_SECONDS = 7 * 24 * 60 * 60;

export type SharePermission = 'read' | 'write';

export function requestOrigin(req: Request): string {
  const xfProto = req.get('x-forwarded-proto');
  const xfHost = req.get('x-forwarded-host');
  const protocol =
    (typeof xfProto === 'string' && xfProto.split(',')[0].trim()) || req.protocol || 'http';
  const host =
    (typeof xfHost === 'string' && xfHost.split(',')[0].trim()) || req.get('host') || 'localhost';
  return `${protocol}://${host}`;
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function mintShareToken(): { token: string; tokenHash: string } {
  const token = crypto.randomBytes(32).toString('base64url');
  return { token, tokenHash: hashToken(token) };
}

/** 列表里用来认链接的令牌前缀（6 位，不足以还原令牌）。 */
export function tokenPrefix(token: string): string {
  return String(token || '').slice(0, 6);
}

export function parseExpiresInSeconds(
  value: unknown
): { ok: true; seconds: number } | { ok: false; error: string } {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return { ok: false, error: 'expiresInSeconds 必须是正整数' };
  }
  if (value <= 0) {
    return { ok: false, error: 'expiresInSeconds 必须大于 0' };
  }
  if (value > MAX_SHARE_SECONDS) {
    return { ok: false, error: 'expiresInSeconds 不能超过 7 天' };
  }
  return { ok: true, seconds: value };
}

export function parseSharePermission(
  value: unknown
): { ok: true; permission: SharePermission } | { ok: false; error: string } {
  if (value === undefined || value === null || value === '') {
    return { ok: true, permission: 'read' };
  }
  if (value === 'read' || value === 'write') {
    return { ok: true, permission: value };
  }
  return { ok: false, error: 'permission 只能是 read 或 write' };
}

export function isExpired(expiresAt: Date | string): boolean {
  return new Date(expiresAt).getTime() <= Date.now();
}
