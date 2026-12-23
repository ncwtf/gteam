import type { NextFunction, Request, RequestHandler, Response } from 'express';

export interface RateLimitOptions {
  windowMs: number;
  max: number;
  keyPrefix: string;
  message?: string;
  /** 可选自定义开关；未传时遵循 DISABLE_RATE_LIMIT 与测试环境默认行为。 */
  enabled?: () => boolean;
  /** 可选自定义限流 key（如按已登录用户 ID）；返回空/未传时回退到客户端 IP。 */
  keyGenerator?: (req: Request) => string | undefined | null;
}

interface Bucket {
  timestamps: number[];
}

export interface RateLimiterMiddleware extends RequestHandler {
  reset: () => void;
}

const MAX_TRACKED_KEYS = 10_000;

export function isRateLimitEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.DISABLE_RATE_LIMIT === 'true' || env.DISABLE_RATE_LIMIT === '1') {
    return false;
  }
  if (env.NODE_ENV === 'test' && env.ENABLE_RATE_LIMIT_IN_TEST !== 'true') {
    return false;
  }
  return true;
}

function resolveClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  if (Array.isArray(forwarded) && forwarded[0]) {
    return forwarded[0].split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

/**
 * 轻量内存滑动窗口限流中间件，零外部依赖。
 */
export function createRateLimiter(options: RateLimitOptions): RateLimiterMiddleware {
  const buckets = new Map<string, Bucket>();
  const { windowMs, max, keyPrefix, message = '请求过于频繁，请稍后再试' } = options;

  const cleanup = () => {
    const cutoff = Date.now() - windowMs;
    for (const [key, bucket] of buckets) {
      bucket.timestamps = bucket.timestamps.filter((ts) => ts > cutoff);
      if (bucket.timestamps.length === 0) {
        buckets.delete(key);
      }
    }
  };

  const timer = setInterval(cleanup, Math.max(windowMs, 30_000));
  timer.unref?.();

  const middleware = ((req: Request, res: Response, next: NextFunction) => {
    const active = options.enabled ? options.enabled() : isRateLimitEnabled();
    if (!active) {
      next();
      return;
    }

    const now = Date.now();
    const cutoff = now - windowMs;
    const customKey = options.keyGenerator?.(req);
    const key = `${keyPrefix}:${customKey || resolveClientIp(req)}`;

    let bucket = buckets.get(key);
    if (!bucket) {
      if (buckets.size >= MAX_TRACKED_KEYS) {
        cleanup();
      }
      if (buckets.size >= MAX_TRACKED_KEYS) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) buckets.delete(oldestKey);
      }
      bucket = { timestamps: [] };
      buckets.set(key, bucket);
    }

    bucket.timestamps = bucket.timestamps.filter((ts) => ts > cutoff);

    if (bucket.timestamps.length >= max) {
      const oldest = bucket.timestamps[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.setHeader('X-RateLimit-Limit', String(max));
      res.setHeader('X-RateLimit-Remaining', '0');
      res.status(429).json({
        success: false,
        error: message
      });
      return;
    }

    bucket.timestamps.push(now);
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, max - bucket.timestamps.length)));
    next();
  }) as RateLimiterMiddleware;

  middleware.reset = () => {
    buckets.clear();
  };

  return middleware;
}
