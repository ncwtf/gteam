import { createHash } from 'crypto';
import { query } from './db';
import { isUuid } from './http';

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function tokenExpiry(payload: { exp?: number } | null | undefined): Date {
  if (payload && typeof payload.exp === 'number' && Number.isFinite(payload.exp)) {
    return new Date(payload.exp * 1000);
  }
  return new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
}

export async function cleanupExpiredRevocations() {
  await query('DELETE FROM revoked_tokens WHERE expires_at <= CURRENT_TIMESTAMP');
}

export async function isTokenRevoked(token: string): Promise<boolean> {
  const result = await query(
    'SELECT 1 FROM revoked_tokens WHERE token_hash = $1 AND expires_at > CURRENT_TIMESTAMP LIMIT 1',
    [hashToken(token)]
  );
  return result.rows.length > 0;
}

export async function revokeToken(token: string, payload: { userId?: string; exp?: number } | null | undefined) {
  const userId = payload?.userId && isUuid(payload.userId) ? payload.userId : null;
  await query(
    `INSERT INTO revoked_tokens (token_hash, user_id, expires_at)
     VALUES ($1, $2, $3)
     ON CONFLICT (token_hash) DO NOTHING`,
    [hashToken(token), userId, tokenExpiry(payload)]
  );
  try {
    await cleanupExpiredRevocations();
  } catch (error) {
    console.error('清理过期作废令牌失败:', error);
  }
}
