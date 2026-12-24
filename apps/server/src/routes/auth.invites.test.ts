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
  disconnectByToken: jest.fn(),
  disconnectUser: jest.fn(),
  getOnlineWebSocketCount: jest.fn(() => 0),
  pushToUsers: jest.fn(),
  setupWebSocket: jest.fn(),
  setRunnerHandlers: jest.fn()
}));

const mockQuery = query as jest.MockedFunction<typeof query>;

const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MEMBER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TEAM_ID = '11111111-1111-4111-8111-111111111111';
const INVITE_ID_1 = '99999999-9999-4999-8999-999999999991';

const adminToken = jwt.sign({ userId: ADMIN_ID, email: 'admin@example.com' }, 'dev-secret-change-in-production');
const memberToken = jwt.sign({ userId: MEMBER_ID, email: 'member@example.com' }, 'dev-secret-change-in-production');

let invites: any[] = [];
let server: http.Server;
let baseUrl = '';

async function reqJson(method: string, reqPath: string, token?: string, body?: unknown) {
  const url = new URL(reqPath, baseUrl);
  const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : undefined;
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode || 0, body: text ? JSON.parse(text) : null });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function interpret(sql: string, params: any[] = []) {
  const text = sql.replace(/\s+/g, ' ').trim();
  if (text.includes('revoked_tokens')) return { rows: [] };
  if (text.includes('token_valid_after')) return { rows: [{ token_valid_after: null }] };
  if (text.includes('FROM system_settings')) return { rows: [] };

  if (text.startsWith('SELECT 1 FROM team_members tm WHERE tm.user_id = $1 AND tm.is_owner = TRUE')) {
    return { rows: params[0] === ADMIN_ID ? [{ '?column?': 1 }] : [] };
  }
  if (text.startsWith('SELECT is_admin FROM team_members WHERE team_id = $1 AND user_id = $2')) {
    return { rows: [{ is_admin: params[1] === ADMIN_ID }] };
  }
  if (text.startsWith('SELECT id, name, created_at FROM teams ORDER BY')) {
    return { rows: [{ id: TEAM_ID, name: 'GTeam Core', created_at: new Date('2026-01-01T00:00:00Z') }] };
  }
  if (text.startsWith('SELECT id, name FROM teams WHERE id = $1')) {
    return { rows: params[0] === TEAM_ID ? [{ id: TEAM_ID, name: 'GTeam Core' }] : [] };
  }
  if (text.startsWith('SELECT name FROM teams WHERE id = $1')) {
    return { rows: [{ name: 'GTeam Core' }] };
  }
  if (text.startsWith('INSERT INTO invites')) {
    const row = {
      id: INVITE_ID_1,
      team_id: params[0],
      code: params[1],
      created_by: params[2],
      expires_at: params[3],
      max_uses: params[4],
      current_uses: 0,
      created_at: new Date('2026-12-24T08:00:00Z'),
      team_name: 'GTeam Core',
      created_by_name: 'Admin'
    };
    invites.unshift(row);
    return { rows: [row] };
  }
  if (text.startsWith('SELECT i.*, t.name AS team_name, u.name AS created_by_name FROM invites i')) {
    const list = params.length > 0 ? invites.filter((i) => i.team_id === params[0]) : invites;
    return { rows: list };
  }
  if (text.startsWith('SELECT id, team_id FROM invites WHERE id = $1')) {
    const found = invites.find((i) => i.id === params[0]);
    return { rows: found ? [{ id: found.id, team_id: found.team_id }] : [] };
  }
  if (text.startsWith('DELETE FROM invites WHERE id = $1')) {
    const idx = invites.findIndex((i) => i.id === params[0]);
    if (idx === -1) return { rows: [] };
    const [removed] = invites.splice(idx, 1);
    return { rows: [{ id: removed.id }] };
  }
  throw new Error(`未模拟的 SQL: ${text}`);
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  setupRoutes(app);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  invites = [];
  mockQuery.mockReset();
  mockQuery.mockImplementation(interpret as any);
});

describe('#32/#33 团队邀请管理接口（/api/auth/invites 与 /api/admin/invites）', () => {
  it('团队管理员可创建、列出与撤销邀请码，普通成员 403', async () => {
    const denied = await reqJson('GET', `/api/auth/invites?teamId=${TEAM_ID}`, memberToken);
    expect(denied.status).toBe(403);

    const created = await reqJson('POST', '/api/auth/create-invite', adminToken, {
      teamId: TEAM_ID,
      expiresInDays: 7,
      maxUses: 10
    });
    expect(created.status).toBe(200);
    expect(created.body.data.teamName).toBe('GTeam Core');
    expect(created.body.data.isActive).toBe(true);
    expect(created.body.data.inviteUrl).toContain('gteam://join?');

    const listed = await reqJson('GET', `/api/auth/invites?teamId=${TEAM_ID}`, adminToken);
    expect(listed.status).toBe(200);
    expect(listed.body.data).toHaveLength(1);
    expect(listed.body.data[0].id).toBe(INVITE_ID_1);

    const memberDel = await reqJson('DELETE', `/api/auth/invites/${INVITE_ID_1}`, memberToken);
    expect(memberDel.status).toBe(403);

    const adminDel = await reqJson('DELETE', `/api/auth/invites/${INVITE_ID_1}`, adminToken);
    expect(adminDel.status).toBe(200);
    expect(adminDel.body.data).toEqual({ id: INVITE_ID_1, deleted: true });

    const afterDel = await reqJson('GET', `/api/auth/invites?teamId=${TEAM_ID}`, adminToken);
    expect(afterDel.body.data).toHaveLength(0);
  });

  it('系统管理员可通过 /api/admin/invites 查看、生成并撤销团队邀请码', async () => {
    const created = await reqJson('POST', '/api/admin/invites', adminToken, {
      teamId: TEAM_ID,
      expiresInDays: 3,
      maxUses: 5
    });
    expect(created.status).toBe(200);
    expect(created.body.data.maxUses).toBe(5);

    const listed = await reqJson('GET', '/api/admin/invites', adminToken);
    expect(listed.status).toBe(200);
    expect(listed.body.data.teams).toEqual([{ id: TEAM_ID, name: 'GTeam Core' }]);
    expect(listed.body.data.invites).toHaveLength(1);

    const del = await reqJson('DELETE', `/api/admin/invites/${INVITE_ID_1}`, adminToken);
    expect(del.status).toBe(200);
    expect(del.body.data.deleted).toBe(true);
  });
});
