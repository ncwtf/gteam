import crypto from 'crypto';
import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { query } from '../db';
import { setupRoutes } from './index';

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
const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SECRET = 'dev-secret-change-in-production';
const tokenA = jwt.sign({ userId: USER_A, email: 'a@example.com' }, SECRET);
const tokenB = jwt.sign({ userId: USER_B, email: 'b@example.com' }, SECRET);

type ListRow = { markdown: string; updated_at: Date };
type ShareRow = { id: string; user_id: string; token_hash: string; expires_at: Date; created_at: Date };

const lists = new Map<string, ListRow>();
const shares: ShareRow[] = [];

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

async function interpret(sql: string, params: any[] = []) {
  const text = sql.replace(/\s+/g, ' ').trim();
  if (text.includes('revoked_tokens')) return { rows: [] };

  if (text.startsWith('SELECT markdown FROM user_task_lists WHERE user_id')) {
    const row = lists.get(params[0]);
    return { rows: row ? [{ markdown: row.markdown }] : [] };
  }

  if (text.startsWith('INSERT INTO user_task_lists')) {
    lists.set(params[0], { markdown: params[1], updated_at: new Date() });
    return { rows: [] };
  }

  if (text.startsWith('INSERT INTO user_task_list_shares')) {
    shares.push({
      id: crypto.randomUUID(),
      user_id: params[0],
      token_hash: params[1],
      expires_at: new Date(params[2]),
      created_at: new Date()
    });
    return { rows: [] };
  }

  if (text.startsWith('SELECT user_id, expires_at FROM user_task_list_shares WHERE token_hash')) {
    const row = shares.find((item) => item.token_hash === params[0]);
    return { rows: row ? [{ user_id: row.user_id, expires_at: row.expires_at }] : [] };
  }

  throw new Error(`未模拟的 SQL: ${text}`);
}

async function call(
  method: string,
  path: string,
  options: { auth?: string; body?: unknown; headers?: Record<string, string> } = {}
) {
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  const url = new URL(path, baseUrl);
  return new Promise<{ status: number; body: any; raw: string }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers: {
          ...(payload
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
          ...(options.auth ? { Authorization: `Bearer ${options.auth}` } : {}),
          ...(options.headers || {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let body: any = {};
          try {
            body = raw ? JSON.parse(raw) : {};
          } catch {
            body = { raw };
          }
          resolve({ status: res.statusCode || 0, body, raw });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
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
  lists.clear();
  shares.length = 0;
  mockQuery.mockImplementation(interpret as any);
});

describe('个人任务清单 /api/task-lists', () => {
  it('GET /me 未登录返回 401', async () => {
    const res = await call('GET', '/api/task-lists/me');
    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
  });

  it('GET /me 已登录无记录时返回 200 且 markdown 非字符串（不覆盖本地）', async () => {
    const res = await call('GET', '/api/task-lists/me', { auth: tokenA });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(typeof res.body.data?.markdown === 'string').toBe(false);
    expect(res.body.data.markdown).toBeNull();
  });

  it('PUT /me 后 GET 能读回 markdown', async () => {
    const markdown = '## 0.2.10\n\n- [ ] 写接口\n';
    const put = await call('PUT', '/api/task-lists/me', { auth: tokenA, body: { markdown } });
    expect(put.status).toBe(200);
    expect(put.body.data.markdown).toBe(markdown);

    const get = await call('GET', '/api/task-lists/me', { auth: tokenA });
    expect(get.status).toBe(200);
    expect(get.body.data.markdown).toBe(markdown);
  });

  it('用户 A 不能通过 /me 读到用户 B 的清单', async () => {
    await call('PUT', '/api/task-lists/me', { auth: tokenB, body: { markdown: '## B\n\n- [ ] secret\n' } });
    const res = await call('GET', '/api/task-lists/me', { auth: tokenA });
    expect(res.status).toBe(200);
    expect(res.body.data.markdown).toBeNull();
  });

  it('POST /me/shares 返回 token、url、expiresAt；拒绝非法 expiresInSeconds', async () => {
    const created = await call('POST', '/api/task-lists/me/shares', {
      auth: tokenA,
      body: { expiresInSeconds: 3600 },
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'team.example.com' }
    });
    expect(created.status).toBe(200);
    expect(created.body.success).toBe(true);
    const data = created.body.data;
    expect(typeof data.token).toBe('string');
    expect(data.token.length).toBeGreaterThan(20);
    expect(data.url).toBe(`https://team.example.com/api/task-lists/shares/${data.token}`);
    expect(data.url).toContain('/api/task-lists/shares/');
    expect(data.url).toContain(data.token);
    expect(typeof data.expiresAt).toBe('string');
    expect(data.expiresAt.endsWith('Z')).toBe(true);
    expect(created.raw).not.toContain(hashToken(data.token));

    const badZero = await call('POST', '/api/task-lists/me/shares', {
      auth: tokenA,
      body: { expiresInSeconds: 0 }
    });
    expect(badZero.status).toBe(400);

    const badFloat = await call('POST', '/api/task-lists/me/shares', {
      auth: tokenA,
      body: { expiresInSeconds: 1.5 }
    });
    expect(badFloat.status).toBe(400);

    const badTooLong = await call('POST', '/api/task-lists/me/shares', {
      auth: tokenA,
      body: { expiresInSeconds: 604801 }
    });
    expect(badTooLong.status).toBe(400);
  });

  it('分享 GET 无需登录；错误令牌 404；过期 410', async () => {
    await call('PUT', '/api/task-lists/me', {
      auth: tokenA,
      body: { markdown: '## 待办\n\n- [ ] 一项\n' }
    });
    const created = await call('POST', '/api/task-lists/me/shares', {
      auth: tokenA,
      body: { expiresInSeconds: 86400 }
    });
    const shareToken = created.body.data.token;

    const ok = await call('GET', `/api/task-lists/shares/${shareToken}`);
    expect(ok.status).toBe(200);
    expect(ok.body.data.markdown).toContain('- [ ] 一项');
    expect(typeof ok.body.data.expiresAt).toBe('string');

    const missing = await call('GET', '/api/task-lists/shares/not-a-real-token');
    expect(missing.status).toBe(404);

    shares[0].expires_at = new Date(Date.now() - 1000);
    const expired = await call('GET', `/api/task-lists/shares/${shareToken}`);
    expect(expired.status).toBe(410);
    expect(expired.body.success).toBe(false);
  });

  it('POST items 无需登录可勾选；非任务行 400 且不改原文', async () => {
    const markdown = '## 待办\n\n- [ ] 第一项\n说明行\n';
    await call('PUT', '/api/task-lists/me', { auth: tokenA, body: { markdown } });
    const created = await call('POST', '/api/task-lists/me/shares', {
      auth: tokenA,
      body: { expiresInSeconds: 3600 }
    });
    const shareToken = created.body.data.token;

    const toggled = await call('POST', `/api/task-lists/shares/${shareToken}/items`, {
      body: { line: 2, checked: true }
    });
    expect(toggled.status).toBe(200);
    expect(toggled.body.data.markdown).toContain('- [x] 第一项');

    const before = lists.get(USER_A)!.markdown;
    const bad = await call('POST', `/api/task-lists/shares/${shareToken}/items`, {
      body: { line: 3 }
    });
    expect(bad.status).toBe(400);
    expect(lists.get(USER_A)!.markdown).toBe(before);
  });

  it('分享路径不允许未认证整篇 PUT', async () => {
    const created = await call('POST', '/api/task-lists/me/shares', {
      auth: tokenA,
      body: { expiresInSeconds: 3600 }
    });
    const shareToken = created.body.data.token;
    const put = await call('PUT', `/api/task-lists/shares/${shareToken}`, {
      body: { markdown: 'hijack' }
    });
    expect([404, 405]).toContain(put.status);
  });
});
