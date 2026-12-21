import express from 'express';
import http from 'http';
import { createRateLimiter, isRateLimitEnabled } from './rateLimit';

function request(port: number, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: any }>((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: '/limited', method: 'POST', headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8'))
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

describe('rateLimit 中间件', () => {
  it('遵循环境变量开关', () => {
    expect(isRateLimitEnabled({ NODE_ENV: 'production' })).toBe(true);
    expect(isRateLimitEnabled({ NODE_ENV: 'production', DISABLE_RATE_LIMIT: 'true' })).toBe(false);
    expect(isRateLimitEnabled({ NODE_ENV: 'test' })).toBe(false);
    expect(isRateLimitEnabled({ NODE_ENV: 'test', ENABLE_RATE_LIMIT_IN_TEST: 'true' })).toBe(true);
  });

  it('超过窗口配额返回 429 并按 IP 隔离', async () => {
    const limiter = createRateLimiter({
      windowMs: 60_000,
      max: 2,
      keyPrefix: 'test:limit',
      message: '太快了',
      enabled: () => true
    });
    const app = express();
    app.post('/limited', limiter, (_req, res) => {
      res.json({ success: true });
    });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));

    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('missing port');

      const r1 = await request(addr.port, { 'x-forwarded-for': '10.0.0.1' });
      const r2 = await request(addr.port, { 'x-forwarded-for': '10.0.0.1' });
      const r3 = await request(addr.port, { 'x-forwarded-for': '10.0.0.1' });
      const otherIp = await request(addr.port, { 'x-forwarded-for': '10.0.0.2' });

      expect(r1.status).toBe(200);
      expect(r1.headers['x-ratelimit-remaining']).toBe('1');
      expect(r2.status).toBe(200);
      expect(r2.headers['x-ratelimit-remaining']).toBe('0');
      expect(r3.status).toBe(429);
      expect(r3.body).toEqual({ success: false, error: '太快了' });
      expect(Number(r3.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(otherIp.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
