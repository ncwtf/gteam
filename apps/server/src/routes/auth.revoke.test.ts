import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { query } from '../db';
import { setupRoutes } from './index';
import { signUserToken } from './auth';

jest.mock('../db', () => ({
  query: jest.fn(),
  getClient: jest.fn()
}));

jest.mock('../websocket', () => ({
  broadcastEvent: jest.fn(),
  pushToUsers: jest.fn(),
  setupWebSocket: jest.fn()
}));

const mockQuery = query as jest.MockedFunction<typeof query>;
const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SECRET = 'dev-secret-change-in-production';

const revoked = new Map<string, { expires_at: Date; user_id: string | null }>();

async function interpret(sql: string, params: any[] = []) {
  const text = sql.replace(/\s+/g, ' ').trim();
  if (text.includes('token_valid_after')) return { rows: [{ token_valid_after: null }] };
  if (text.startsWith('SELECT 1 FROM revoked_tokens')) {
    const row = revoked.get(params[0]);
    if (row && row.expires_at.getTime() > Date.now()) return { rows: [{ '?column?': 1 }] };
    return { rows: [] };
  }
  if (text.startsWith('INSERT INTO revoked_tokens')) {
    if (!revoked.has(params[0])) {
      revoked.set(params[0], { user_id: params[1] ?? null, expires_at: new Date(params[2]) });
    }
    return { rows: [] };
  }
  if (text.startsWith('DELETE FROM revoked_tokens')) {
    for (const [hash, row] of revoked) {
      if (row.expires_at.getTime() <= Date.now()) revoked.delete(hash);
    }
    return { rows: [] };
  }
  if (text.startsWith('SELECT id, email, name, created_at FROM users')) {
    return { rows: [{ id: USER, email: 'owner@example.com', name: '产品同学', created_at: new Date() }] };
  }
  throw new Error(`未模拟的 SQL: ${text}`);
}

async function call(method: string, path: string, auth?: string) {
  const url = new URL(path, baseUrl);
  return new Promise<{ status: number; body: any; raw: string }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method,
        headers: auth ? { Authorization: `Bearer ${auth}` } : {}
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let body: any = {};
          try { body = raw ? JSON.parse(raw) : {}; } catch { body = { raw }; }
          resolve({ status: res.statusCode || 0, body, raw });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

let baseUrl = '';
let server: http.Server;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  setupRoutes(app);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('测试服务器没有端口');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  if (!server) return;
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
});

beforeEach(() => {
  revoked.clear();
  mockQuery.mockImplementation(interpret as any);
});

describe('POST /api/auth/revoke', () => {
  it('作废当前令牌，其他令牌仍可用，重复作废也成功', async () => {
    const legacy = jwt.sign({ userId: USER, email: 'owner@example.com' }, SECRET, { expiresIn: '1h' });
    const other = jwt.sign({ userId: USER, email: 'owner@example.com' }, SECRET, { expiresIn: '2h', jwtid: 'other-token' });
    const minted = signUserToken({ id: USER, email: 'owner@example.com' });
    expect(jwt.decode(minted)).toEqual(expect.objectContaining({ jti: expect.any(String) }));
    expect(jwt.decode(legacy)).not.toHaveProperty('jti');

    const first = await call('GET', '/api/auth/me', legacy);
    expect(first.status).toBe(200);

    const revokedRes = await call('POST', '/api/auth/revoke', legacy);
    expect(revokedRes.status).toBe(200);
    expect(revokedRes.body).toEqual({ success: true, data: { revoked: true } });
    expect(JSON.stringify(revokedRes.body)).not.toContain(legacy);
    expect(revokedRes.raw).not.toContain(legacy);

    const after = await call('GET', '/api/auth/me', legacy);
    expect(after.status).toBe(401);
    expect(after.body.error).toBe('令牌已作废');

    const still = await call('GET', '/api/auth/me', other);
    expect(still.status).toBe(200);

    const again = await call('POST', '/api/auth/revoke', legacy);
    expect(again.status).toBe(200);
    expect(again.body.data.revoked).toBe(true);

    const mintedOk = await call('GET', '/api/auth/me', minted);
    expect(mintedOk.status).toBe(200);
    const mintedRevoke = await call('POST', '/api/auth/revoke', minted);
    expect(mintedRevoke.status).toBe(200);
    const mintedAfter = await call('GET', '/api/auth/me', minted);
    expect(mintedAfter.status).toBe(401);

    const missing = await call('POST', '/api/auth/revoke');
    expect(missing.status).toBe(401);
    const invalid = await call('POST', '/api/auth/revoke', 'not-a-jwt');
    expect(invalid.status).toBe(401);
    expect(invalid.body.error).toBe('令牌无效');
  });
});
