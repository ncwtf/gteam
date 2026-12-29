import http from 'http';
import {
  createCorsOptions,
  DEFAULT_DEV_JWT_SECRET,
  getServerVersion,
  resolveJwtSecret
} from './config';
import { getSqlSlowThresholdMs, shouldLogSql } from './db';
import { buildHealthResponse, createApp } from './index';

describe('config 安全基线与运行配置', () => {
  it('生产环境对缺失、默认占位或过短的 JWT_SECRET 直接抛错', () => {
    expect(() => resolveJwtSecret({ NODE_ENV: 'production' })).toThrow(/必须配置 JWT_SECRET/);
    expect(() =>
      resolveJwtSecret({ NODE_ENV: 'production', JWT_SECRET: DEFAULT_DEV_JWT_SECRET })
    ).toThrow(/默认占位/);
    expect(() =>
      resolveJwtSecret({ NODE_ENV: 'production', JWT_SECRET: 'change-this-in-production' })
    ).toThrow(/默认占位/);
    expect(() =>
      resolveJwtSecret({ NODE_ENV: 'production', JWT_SECRET: 'short-secret' })
    ).toThrow(/至少需要 16/);
    expect(
      resolveJwtSecret({ NODE_ENV: 'production', JWT_SECRET: 'a-very-strong-production-secret-1234' })
    ).toBe('a-very-strong-production-secret-1234');
  });

  it('非生产环境保持向后兼容', () => {
    expect(resolveJwtSecret({ NODE_ENV: 'development' })).toBe(DEFAULT_DEV_JWT_SECRET);
    expect(resolveJwtSecret({ NODE_ENV: 'test' })).toBe(DEFAULT_DEV_JWT_SECRET);
    expect(resolveJwtSecret({ NODE_ENV: 'development', JWT_SECRET: 'custom-dev' })).toBe('custom-dev');
  });

  it('CORS 未配置时兼容 Tauri 与本地开发来源且拒绝任意第三方域', async () => {
    const opts = createCorsOptions({});
    expect(opts.credentials).toBe(true);
    expect(typeof opts.origin).toBe('function');

    const check = (origin: string | undefined) =>
      new Promise<boolean>((resolve, reject) => {
        (opts.origin as any)(origin, (err: Error | null, allow?: boolean) => {
          if (err) reject(err);
          else resolve(Boolean(allow));
        });
      });

    expect(await check(undefined)).toBe(true);
    expect(await check('tauri://localhost')).toBe(true);
    expect(await check('http://tauri.localhost')).toBe(true);
    expect(await check('https://tauri.localhost')).toBe(true);
    expect(await check('http://localhost:1420')).toBe(true);
    expect(await check('http://127.0.0.1:3000')).toBe(true);
    expect(await check('https://evil.example.com')).toBe(false);
  });

  it('CORS 显式白名单与 * 处理不组合 credentials: true', async () => {
    const star = createCorsOptions({ CORS_ORIGIN: '*' });
    expect(star.origin).toBe('*');
    expect(star.credentials).toBe(false);

    const whitelist = createCorsOptions({ CORS_ORIGIN: 'https://a.example.com, https://b.example.com' });
    expect(whitelist.credentials).toBe(true);
    const check = (origin: string) =>
      new Promise<boolean>((resolve, reject) => {
        (whitelist.origin as any)(origin, (err: Error | null, allow?: boolean) => {
          if (err) reject(err);
          else resolve(Boolean(allow));
        });
      });
    expect(await check('https://a.example.com')).toBe(true);
    expect(await check('https://b.example.com')).toBe(true);
    expect(await check('https://c.example.com')).toBe(false);
  });

  it('SQL 日志默认仅记录慢查询，DEBUG_SQL=true 时全量记录', () => {
    expect(getSqlSlowThresholdMs({})).toBe(200);
    expect(getSqlSlowThresholdMs({ SQL_SLOW_MS: '50' })).toBe(50);
    expect(shouldLogSql(10, {})).toBe(false);
    expect(shouldLogSql(200, {})).toBe(true);
    expect(shouldLogSql(5, { DEBUG_SQL: 'true' })).toBe(true);
    expect(shouldLogSql(60, { SQL_SLOW_MS: '50' })).toBe(true);
  });

  it('/health 返回 DB 探活、版本、commit、能力与安全响应头，DB 异常返回 503', async () => {
    expect(getServerVersion()).toBe('0.6.12');

    const okRes = await buildHealthResponse({
      checkDb: async () => ({ ok: true, latencyMs: 3 }),
      env: { GIT_COMMIT: 'abc1234' }
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.body).toEqual(
      expect.objectContaining({
        status: 'ok',
        db: 'ok',
        version: '0.6.12',
        commit: 'abc1234',
        capabilities: { progress: true, shares: true, ws: true, remoteMcp: true, mcpEvents: true }
      })
    );

    const errRes = await buildHealthResponse({
      checkDb: async () => ({ ok: false, error: '连接超时' }),
      env: {}
    });
    expect(errRes.statusCode).toBe(503);
    expect(errRes.body).toEqual(
      expect.objectContaining({
        status: 'degraded',
        db: 'error',
        error: '连接超时',
        version: '0.6.12'
      })
    );

    const app = createApp({
      healthDeps: { checkDb: async () => ({ ok: true, latencyMs: 2 }), env: {} }
    });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('missing port');
      const response = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: any }>(
        (resolve, reject) => {
          http
            .get(`http://127.0.0.1:${addr.port}/health`, (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (c) => chunks.push(c));
              res.on('end', () => {
                resolve({
                  status: res.statusCode || 0,
                  headers: res.headers,
                  body: JSON.parse(Buffer.concat(chunks).toString('utf8'))
                });
              });
            })
            .on('error', reject);
        }
      );
      expect(response.status).toBe(200);
      expect(response.body.status).toBe('ok');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['x-frame-options']).toBe('SAMEORIGIN');
      expect(response.headers['referrer-policy']).toBe('no-referrer');
      expect(response.headers['x-powered-by']).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
