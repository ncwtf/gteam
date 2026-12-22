import http from 'http';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { getClient, query } from '../db';
import { createApp } from '../index';
import * as websocket from '../websocket';

jest.mock('../db', () => ({
  query: jest.fn(),
  getClient: jest.fn(),
  checkDatabaseHealth: jest.fn(async () => ({ ok: true, latencyMs: 1 }))
}));

jest.mock('../websocket', () => ({
  broadcastEvent: jest.fn(),
  pushToUsers: jest.fn(),
  disconnectByToken: jest.fn(() => 0),
  disconnectUser: jest.fn(() => 1),
  removeUserFromTeamSockets: jest.fn(() => 0),
  removeTeamFromAllSockets: jest.fn(() => 0),
  getOnlineWebSocketCount: jest.fn(() => 0),
  setupWebSocket: jest.fn(),
  closeAllWebSockets: jest.fn(async () => undefined)
}));

const mockQuery = query as jest.MockedFunction<typeof query>;
const mockGetClient = getClient as jest.MockedFunction<typeof getClient>;
const mockDisconnectUser = websocket.disconnectUser as jest.MockedFunction<typeof websocket.disconnectUser>;

const SECRET = 'dev-secret-change-in-production';
const TEAM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_TEAM = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OWNER = '11111111-1111-4111-8111-111111111111';
const ADMIN = '22222222-2222-4222-8222-222222222222';
const MEMBER = '33333333-3333-4333-8333-333333333333';
const AI = '55555555-5555-4555-8555-555555555555';
const OUTSIDER = '66666666-6666-4666-8666-666666666666';

const token = (id: string) => jwt.sign({ userId: id, email: `${id}@example.com` }, SECRET);

type Member = { team_id: string; user_id: string; is_admin: boolean; is_owner: boolean };
const db = {
  teams: [TEAM, OTHER_TEAM],
  users: [
    { id: OWNER, kind: 'human', name: 'Owner', password_hash: 'x', token_valid_after: null as Date | null },
    { id: ADMIN, kind: 'human', name: 'Admin', password_hash: 'x', token_valid_after: null as Date | null },
    { id: MEMBER, kind: 'human', name: 'Member', password_hash: 'x', token_valid_after: null as Date | null },
    { id: AI, kind: 'agent', name: 'Bot', password_hash: 'x', token_valid_after: null as Date | null },
    { id: OUTSIDER, kind: 'human', name: 'Out', password_hash: 'x', token_valid_after: null as Date | null }
  ],
  members: [
    { team_id: TEAM, user_id: OWNER, is_admin: true, is_owner: true },
    { team_id: TEAM, user_id: ADMIN, is_admin: true, is_owner: false },
    { team_id: TEAM, user_id: MEMBER, is_admin: false, is_owner: false },
    { team_id: TEAM, user_id: AI, is_admin: false, is_owner: false },
    { team_id: OTHER_TEAM, user_id: OUTSIDER, is_admin: true, is_owner: true }
  ] as Member[],
  codesInvalidated: [] as string[]
};

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

async function exec(sql: string, params: any[] = []): Promise<any> {
  const text = norm(sql);
  if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(text)) return { rows: [] };
  if (text.includes('revoked_tokens')) return { rows: [] };
  if (text.startsWith('SELECT token_valid_after FROM users WHERE id = $1')) return { rows: [{ token_valid_after: null }] };
  if (text.startsWith('SELECT is_admin, is_owner FROM team_members WHERE team_id = $1 AND user_id = $2')) {
    return { rows: db.members.filter((m) => m.team_id === params[0] && m.user_id === params[1]) };
  }
  if (text.startsWith('SELECT id FROM teams WHERE id = $1')) {
    return { rows: db.teams.includes(params[0]) ? [{ id: params[0] }] : [] };
  }
  if (text.includes('FROM team_members tm JOIN users u') && text.includes('FOR UPDATE OF tm')) {
    const m = db.members.find((x) => x.team_id === params[0] && x.user_id === params[1]);
    if (!m) return { rows: [] };
    const u = db.users.find((x) => x.id === m.user_id)!;
    return { rows: [{ is_owner: m.is_owner, kind: u.kind }] };
  }
  if (text.startsWith('UPDATE users SET password_hash = $1')) {
    db.users.filter((u) => u.id === params[1]).forEach((u) => {
      u.password_hash = params[0];
      u.token_valid_after = new Date();
    });
    return { rows: [] };
  }
  if (text.startsWith('UPDATE password_reset_codes')) {
    db.codesInvalidated.push(params[0]);
    return { rows: [] };
  }
  if (text.includes('FROM teams t JOIN team_members tm')) {
    const m = db.members.find((x) => x.team_id === params[0] && x.user_id === params[1]);
    return { rows: m ? [{ team_id: m.team_id, is_admin: m.is_admin, role: null }] : [] };
  }
  if (text.includes('FROM team_members tm JOIN users u') && text.includes('ORDER BY u.name')) {
    return {
      rows: db.members
        .filter((m) => m.team_id === params[0])
        .map((m) => {
          const u = db.users.find((x) => x.id === m.user_id)!;
          return { user_id: u.id, role: null, is_admin: m.is_admin, is_owner: m.is_owner, name: u.name, kind: u.kind };
        })
    };
  }
  throw new Error(`未模拟的 SQL: ${text}`);
}

let server: http.Server;
let base = '';

async function call(method: string, path: string, userId: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token(userId)}` },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  return { status: res.status, headers: res.headers, body: (await res.json().catch(() => ({}))) as any };
}

const reset = (team: string, target: string) => `/api/teams/${team}/members/${target}/reset-password`;

beforeAll(async () => {
  server = http.createServer(createApp());
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no port');
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  db.users.forEach((u) => {
    u.password_hash = 'x';
    u.token_valid_after = null;
  });
  db.codesInvalidated = [];
  mockDisconnectUser.mockClear();
  mockQuery.mockImplementation(((sql: string, params?: any[]) => exec(sql, params)) as any);
  mockGetClient.mockImplementation(
    (async () => ({ query: (sql: string, params?: any[]) => exec(sql, params), release: jest.fn() })) as any
  );
});

describe('POST /api/teams/:teamId/members/:userId/reset-password', () => {
  test('非管理员 403', async () => {
    const res = await call('POST', reset(TEAM, OWNER), MEMBER, {});
    expect(res.status).toBe(403);
    expect(mockDisconnectUser).not.toHaveBeenCalled();
  });

  test('跨团队：其他团队管理员不能操作本团队；目标不在本团队 404', async () => {
    expect((await call('POST', reset(TEAM, MEMBER), OUTSIDER, {})).status).toBe(403);
    expect((await call('POST', reset(TEAM, OUTSIDER), ADMIN, {})).status).toBe(404);
  });

  test('AI 成员 400', async () => {
    const res = await call('POST', reset(TEAM, AI), ADMIN, {});
    expect(res.status).toBe(400);
  });

  test('团队所有者受保护：其他管理员 403；所有者本人可重置自己', async () => {
    expect((await call('POST', reset(TEAM, OWNER), ADMIN, {})).status).toBe(403);
    expect((await call('POST', reset(TEAM, OWNER), OWNER, { newPassword: 'owner-new-pass' })).status).toBe(200);
  });

  test('自定义密码生效，写 token_valid_after，作废未用验证码并断开 WS', async () => {
    const res = await call('POST', reset(TEAM, MEMBER), ADMIN, { newPassword: 'custom-pass-1' });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.body.data).toEqual({ userId: MEMBER });
    const u = db.users.find((x) => x.id === MEMBER)!;
    expect(await bcrypt.compare('custom-pass-1', u.password_hash)).toBe(true);
    expect(u.token_valid_after).toBeInstanceOf(Date);
    expect(db.codesInvalidated).toContain(MEMBER);
    expect(mockDisconnectUser).toHaveBeenCalledWith(MEMBER, '密码已重置');
  });

  test('不传密码时生成一次性随机密码并只返回一次，no-store', async () => {
    const res = await call('POST', reset(TEAM, MEMBER), ADMIN, {});
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const temp = res.body.data.temporaryPassword;
    expect(typeof temp).toBe('string');
    expect(temp.length).toBe(16);
    const u = db.users.find((x) => x.id === MEMBER)!;
    expect(await bcrypt.compare(temp, u.password_hash)).toBe(true);
    expect(mockDisconnectUser).toHaveBeenCalledWith(MEMBER, '密码已重置');
  });

  test('自定义密码过短 / 过长 400', async () => {
    expect((await call('POST', reset(TEAM, MEMBER), ADMIN, { newPassword: 'short' })).status).toBe(400);
    expect((await call('POST', reset(TEAM, MEMBER), ADMIN, { newPassword: 'a'.repeat(129) })).status).toBe(400);
  });
});

describe('GET /api/teams/:teamId/members', () => {
  test('返回 isOwner 与按查看者计算的 canResetPassword', async () => {
    const asAdmin = await call('GET', `/api/teams/${TEAM}/members`, ADMIN);
    expect(asAdmin.status).toBe(200);
    const byId = (rows: any[], id: string) => rows.find((r) => r.userId === id);
    expect(byId(asAdmin.body.data, OWNER)).toMatchObject({ isOwner: true, canResetPassword: false });
    expect(byId(asAdmin.body.data, MEMBER)).toMatchObject({ isOwner: false, canResetPassword: true });
    expect(byId(asAdmin.body.data, AI).canResetPassword).toBe(false);

    const asOwner = await call('GET', `/api/teams/${TEAM}/members`, OWNER);
    expect(byId(asOwner.body.data, OWNER).canResetPassword).toBe(true);

    const asMember = await call('GET', `/api/teams/${TEAM}/members`, MEMBER);
    expect(asMember.body.data.every((r: any) => r.canResetPassword === false)).toBe(true);
  });
});
