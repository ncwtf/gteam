import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { MemberRole } from '@gteam/shared';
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
const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TEAM = '22222222-2222-4222-8222-222222222222';
const TEAM_B = '33333333-3333-4333-8333-333333333333';
const token = jwt.sign({ userId: USER, email: 'owner@example.com' }, 'dev-secret-change-in-production');

const membership = {
  id: TEAM,
  organization_id: null,
  name: '示例团队',
  description: null,
  created_at: new Date('2024-01-01T00:00:00.000Z'),
  updated_at: new Date('2024-01-01T00:00:00.000Z'),
  is_admin: true,
  role: '管理员'
};

async function interpret(sql: string, params: any[] = []) {
  const text = sql.replace(/\s+/g, ' ').trim();
  if (text.includes('revoked_tokens')) return { rows: [] };
  if (String(text).includes('token_valid_after')) return { rows: [{ token_valid_after: null }] };
  if (text.includes('FROM teams t') && text.includes('JOIN team_members tm') && text.includes('tm.user_id = $1')) {
    if (params[0] !== USER) return { rows: [] };
    if (text.includes('t.id = $2')) {
      return { rows: params[1] === TEAM ? [membership] : [] };
    }
    return { rows: [membership] };
  }
  if (text.startsWith('UPDATE team_members')) {
    if (params[2] !== USER || params[1] !== TEAM) return { rows: [] };
    return { rows: [{ role: params[0], is_admin: true, team_id: TEAM }] };
  }
  throw new Error(`未模拟的 SQL: ${text}`);
}

async function request(method: string, path: string, body?: unknown, auth?: string) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const url = new URL(path, baseUrl);
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...(auth ? { Authorization: `Bearer ${auth}` } : {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode || 0, body: text ? JSON.parse(text) : {} });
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
  mockQuery.mockReset();
  mockQuery.mockImplementation(interpret as any);
});

describe('GET/PUT /api/auth/member-role', () => {
  it('未登录不能读取或设置', async () => {
    const get = await request('GET', '/api/auth/member-role');
    expect(get.status).toBe(401);
    const put = await request('PUT', '/api/auth/member-role', { role: MemberRole.Product });
    expect(put.status).toBe(401);
  });

  it('返回当前账号在团队里保存的角色', async () => {
    const res = await request('GET', '/api/auth/member-role', undefined, token);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: { role: '管理员', teamId: TEAM, isAdmin: true }
    });
  });

  it('把工作角色写进当前账号的团队成员记录，且不改管理员权限', async () => {
    const res = await request('PUT', '/api/auth/member-role', { role: MemberRole.Frontend, teamId: TEAM }, token);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: { role: MemberRole.Frontend, teamId: TEAM, isAdmin: true }
    });
    const update = mockQuery.mock.calls.find((call) => String(call[0]).includes('UPDATE team_members'));
    expect(update?.[1]).toEqual([MemberRole.Frontend, TEAM, USER]);
  });

  it('拒绝把角色改成管理员或未知值', async () => {
    const admin = await request('PUT', '/api/auth/member-role', { role: '管理员' }, token);
    expect(admin.status).toBe(400);
    expect(admin.body.error).toMatch(/工作角色/);

    const unknown = await request('PUT', '/api/auth/member-role', { role: '超级用户' }, token);
    expect(unknown.status).toBe(400);
  });

  it('不是该团队成员时返回 404', async () => {
    const res = await request('PUT', '/api/auth/member-role', { role: MemberRole.UI, teamId: TEAM_B }, token);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('未找到团队');
    const update = mockQuery.mock.calls.find((call) => String(call[0]).includes('UPDATE team_members'));
    expect(update).toBeUndefined();
  });
});
