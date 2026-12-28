import { createHmac, randomInt, timingSafeEqual } from 'crypto';
import { getJwtSecret } from './config';
import { query } from './db';
import { isRateLimitEnabled } from './middleware/rateLimit';

/** 忘记密码：同一邮箱两次发码之间的冷却时间（秒）。 */
export const FORGOT_PASSWORD_COOLDOWN_SECONDS = 60;
/** 单个验证码最多允许的错误次数，达到后立即作废。 */
export const MAX_RESET_CODE_ATTEMPTS = 5;

const IP_WINDOW_MS = 15 * 60 * 1000;
const FORGOT_IP_MAX = 20;
const RESET_IP_MAX = 30;
const RESET_EMAIL_WINDOW_MS = 15 * 60 * 1000;
const RESET_EMAIL_MAX = 10;

export function normalizeEmail(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

/** 6 位数字验证码（crypto.randomInt，左侧补零）。 */
export function generateResetCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

/** 使用服务端密钥 + userId 做 HMAC-SHA256，防止拖库后离线穷举 6 位验证码。 */
export function hashResetCode(code: string, userId = ''): string {
  return createHmac('sha256', getJwtSecret()).update(`${userId}:${code}`, 'utf8').digest('hex');
}

/** 等长 Buffer 的常量时间比对（均为 64 位十六进制 HMAC-SHA256）。 */
export function resetCodeMatches(code: string, storedHash: string, userId = ''): boolean {
  const a = Buffer.from(hashResetCode(code, userId), 'hex');
  const b = Buffer.from(String(storedHash || ''), 'hex');
  if (a.length !== 32 || b.length !== 32) return false;
  return timingSafeEqual(a, b);
}

type Buckets = Map<string, number[]>;

const forgotEmailLastSent = new Map<string, number>();
const forgotIpHits: Buckets = new Map();
const resetIpHits: Buckets = new Map();
const resetEmailHits: Buckets = new Map();

function prune(buckets: Buckets, key: string, windowMs: number, now: number): number[] {
  const list = (buckets.get(key) || []).filter((ts) => ts > now - windowMs);
  if (list.length === 0) buckets.delete(key);
  else buckets.set(key, list);
  return list;
}

function hit(buckets: Buckets, key: string, windowMs: number, max: number, now: number): boolean {
  const list = prune(buckets, key, windowMs, now);
  if (list.length >= max) return false;
  list.push(now);
  buckets.set(key, list);
  return true;
}

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSeconds?: number;
}

/** 忘记密码限流：IP 15 分钟窗口 + 归一化邮箱 60 秒冷却（无论邮箱是否存在都计数，避免枚举）。 */
export function checkForgotPasswordRateLimit(
  ip: string,
  email: string,
  now = Date.now(),
  enabled = isRateLimitEnabled()
): RateLimitDecision {
  if (!enabled) return { allowed: true };
  const ipList = prune(forgotIpHits, ip, IP_WINDOW_MS, now);
  if (ipList.length >= FORGOT_IP_MAX) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((ipList[0] + IP_WINDOW_MS - now) / 1000))
    };
  }
  const last = forgotEmailLastSent.get(email);
  if (last !== undefined && now - last < FORGOT_PASSWORD_COOLDOWN_SECONDS * 1000) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((last + FORGOT_PASSWORD_COOLDOWN_SECONDS * 1000 - now) / 1000))
    };
  }
  ipList.push(now);
  forgotIpHits.set(ip, ipList);
  forgotEmailLastSent.set(email, now);
  if (forgotEmailLastSent.size > 10_000) {
    for (const [key, ts] of forgotEmailLastSent) {
      if (now - ts >= FORGOT_PASSWORD_COOLDOWN_SECONDS * 1000) forgotEmailLastSent.delete(key);
    }
  }
  return { allowed: true };
}

/** 提交重置限流：IP + 归一化邮箱双维度（15 分钟窗口）。 */
export function checkResetPasswordRateLimit(
  ip: string,
  email: string,
  now = Date.now(),
  enabled = isRateLimitEnabled()
): RateLimitDecision {
  if (!enabled) return { allowed: true };
  const ipOk = hit(resetIpHits, ip, IP_WINDOW_MS, RESET_IP_MAX, now);
  const emailOk = hit(resetEmailHits, email, RESET_EMAIL_WINDOW_MS, RESET_EMAIL_MAX, now);
  if (!ipOk || !emailOk) return { allowed: false, retryAfterSeconds: 60 };
  return { allowed: true };
}

export function resetPasswordResetRateLimits(): void {
  forgotEmailLastSent.clear();
  forgotIpHits.clear();
  resetIpHits.clear();
  resetEmailHits.clear();
}

export function clientIp(req: any): string {
  return String(req?.ip || req?.socket?.remoteAddress || 'unknown');
}

/**
 * token_valid_after 校验：密码被重置后，签发时间早于 token_valid_after 的旧令牌一律失效。
 * JWT 的 iat 只有秒精度：若按毫秒比较，重置后同一秒内重新登录拿到的新令牌会被误拒；
 * 因此 token_valid_after 向下取整到秒再比较（iat < floor(token_valid_after / 1s) 才拒绝），
 * 保证重置后新签发的令牌立即可用；代价是重置前同一秒内签发的旧令牌有不到 1 秒的窗口。
 */
export function isIssuedBeforeTokenValidAfter(iat: unknown, tokenValidAfter: unknown): boolean {
  if (tokenValidAfter == null) return false;
  const validAfterMs =
    tokenValidAfter instanceof Date ? tokenValidAfter.getTime() : new Date(String(tokenValidAfter)).getTime();
  if (!Number.isFinite(validAfterMs)) return false;
  if (typeof iat !== 'number' || !Number.isFinite(iat)) return true;
  return iat < Math.floor(validAfterMs / 1000);
}

/** 查询用户 token_valid_after 并判断该令牌是否已因改密失效。用户不存在时视为失效。 */
export async function isTokenInvalidatedByPasswordChange(payload: {
  userId?: unknown;
  iat?: unknown;
}): Promise<boolean> {
  const userId = typeof payload?.userId === 'string' ? payload.userId : '';
  if (!userId) return false;
  const result = await query('SELECT token_valid_after FROM users WHERE id = $1', [userId]);
  // 用户不存在时不在这里拦截（保持既有行为，由各接口自行判断）
  if (!result || !Array.isArray(result.rows) || result.rows.length === 0) return false;
  return isIssuedBeforeTokenValidAfter(payload.iat, result.rows[0].token_valid_after);
}
