import http from 'http';
import jwt from 'jsonwebtoken';
import { getClient, query } from '../db';
import { createApp } from '../index';
import * as mailer from '../mailer';
import * as websocket from '../websocket';

jest.mock('../db', () => ({
  query: jest.fn(),
  getClient: jest.fn(),
  checkDatabaseHealth: jest.fn(async () => ({ ok: true, latencyMs: 3 }))
}));

jest.mock('../mailer', () => {
  const actual = jest.requireActual('../mailer');
  return {
    ...actual,
    sendSmtpTestEmail: jest.fn(async () => undefined)
  };
});

jest.mock('../websocket', () => ({
  broadcastEvent: jest.fn(),
  pushToUsers: jest.fn(),
  disconnectByToken: jest.fn(() => 0),
  disconnectUser: jest.fn(() => 1),
  removeUserFromTeamSockets: jest.fn(() => 0),
  removeTeamFromAllSockets: jest.fn(() => 0),
  getOnlineWebSocketCount: jest.fn(() => 4),
  setupWebSocket: jest.fn(),
  closeAllWebSockets: jest.fn(async () => undefined)
}));

const mockQuery = query as jest.MockedFunction<typeof query>;
const mockGetClient = getClient as jest.MockedFunction<typeof getClient>;
const mockSendTest = mailer.sendSmtpTestEmail as jest.MockedFunction<typeof mailer.sendSmtpTestEmail>;
const mockDisconnectUser = websocket.disconnectUser as jest.MockedFunction<typeof websocket.disconnectUser>;

const SECRET = 'dev-secret-change-in-production';
const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_ID = '22222222-2222-4222-8222-222222222222';
const MEMBER_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_OWNER_ID = '44444444-4444-4444-8444-444444444444';
const AI_ID = '55555555-5555-4555-8555-555555555555';

const ownerToken = jwt.sign({ userId: OWNER_ID, email: 'owner@example.com' }, SECRET);
const adminToken = jwt.sign({ userId: ADMIN_ID, email: 'admin@example.com' }, SECRET);
const agentToken = jwt.sign(
  { userId: OWNER_ID, email: 'owner@example.com', kind: 'agent', tokenType: 'agent_mcp', scopes: ['docs'] },
  SECRET
);

async function request(method: string, path: string, token?: string, body?: unknown) {
  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no port');
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return { status: res.status, headers: res.headers, body: json };
}

describe('/api/admin routes & /admin static page', () => {
  const settingsStore = new Map<string, string>();
  const txCalls: Array<{ sql: string; params?: any[] }> = [];

  beforeEach(() => {
    settingsStore.clear();
    txCalls.length = 0;
    mockQuery.mockReset();
    mockGetClient.mockReset();
    mockSendTest.mockReset();
    mockSendTest.mockResolvedValue(undefined);
    mockDisconnectUser.mockClear();

    mockQuery.mockImplementation(async (sql: string, params?: any[]) => {
      const text = sql.replace(/\s+/g, ' ').trim();
      if (text.includes('revoked_tokens')) return { rows: [] } as any;
      if (text.includes('FROM team_members tm WHERE tm.user_id = $1 AND tm.is_owner = TRUE')) {
        return { rows: params?.[0] === OWNER_ID ? [{ '?column?': 1 }] : [] } as any;
      }
      if (text.includes('FROM system_settings')) {
        return {
          rows: Array.from(settingsStore.entries()).map(([key, value]) => ({ key, value }))
        } as any;
      }
      if (text.includes('AS teams') && text.includes('AS documents')) {
        return { rows: [{ teams: 2, users: 5, documents: 18 }] } as any;
      }
      if (text.startsWith('SELECT COUNT(*)::int AS total FROM users')) {
        return { rows: [{ total: 2 }] } as any;
      }
      if (text.includes('FROM users u LEFT JOIN team_members')) {
        return {
          rows: [
            {
              id: MEMBER_ID,
              email: 'member@example.com',
              name: '普通成员',
              kind: 'human',
              created_at: new Date('2026-12-01T00:00:00Z'),
              is_owner: false,
              is_admin: false,
              teams: []
            },
            {
              id: AI_ID,
              email: 'ai@example.com',
              name: 'AI 助手',
              kind: 'agent',
              created_at: new Date('2026-12-02T00:00:00Z'),
              is_owner: false,
              is_admin: false,
              teams: []
            }
          ]
        } as any;
      }
      return { rows: [] } as any;
    });

    mockGetClient.mockImplementation(async () => ({
      query: async (sql: string, params?: any[]) => {
        const text = sql.replace(/\s+/g, ' ').trim();
        txCalls.push({ sql: text, params });
        if (text.startsWith('INSERT INTO system_settings')) {
          settingsStore.set(String(params?.[0]), String(params?.[1]));
        } else if (text.startsWith('DELETE FROM system_settings')) {
          settingsStore.delete(String(params?.[0]));
        } else if (text.includes('FROM users u LEFT JOIN team_members tm ON tm.user_id = u.id WHERE u.id = $1')) {
          const uid = String(params?.[0]);
          if (uid === MEMBER_ID) {
            return { rows: [{ id: MEMBER_ID, email: 'm@example.com', name: '成员', kind: 'human', is_owner: false }] };
          }
          if (uid === OTHER_OWNER_ID) {
            return { rows: [{ id: OTHER_OWNER_ID, email: 'o2@example.com', name: '另一所有者', kind: 'human', is_owner: true }] };
          }
          if (uid === AI_ID) {
            return { rows: [{ id: AI_ID, email: 'ai@example.com', name: 'AI', kind: 'agent', is_owner: false }] };
          }
          return { rows: [] };
        }
        return { rows: [] };
      },
      release: jest.fn()
    }) as any);
  });

  test('rejects non-owner team admin and agent tokens', async () => {
    const resAdmin = await request('GET', '/api/admin/status', adminToken);
    expect(resAdmin.status).toBe(403);

    const resAgent = await request('GET', '/api/admin/status', agentToken);
    expect(resAgent.status).toBe(403);
  });

  test('GET /api/admin/status returns health, wsConnections and counts for owner', async () => {
    const res = await request('GET', '/api/admin/status', ownerToken);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.wsConnections).toBe(4);
    expect(res.body.data.counts).toEqual({ teams: 2, users: 5, documents: 18 });
  });

  test('PUT & GET /api/admin/settings encrypts smtp password and masks it on read', async () => {
    const putRes = await request('PUT', '/api/admin/settings', ownerToken, {
      smtp: { host: 'smtp.test.local', port: 587, secure: false, user: 'u', pass: 'top-secret', from: 'u@test.local' },
      general: { allowPublicRegistration: false, resetCodeTtlMinutes: 12 }
    });
    expect(putRes.status).toBe(200);
    expect(putRes.body.data.smtp.hasPassword).toBe(true);
    expect(putRes.body.data.smtp.pass).toBeUndefined();
    expect(putRes.headers.get('cache-control')).toBe('no-store');

    const getRes = await request('GET', '/api/admin/settings', ownerToken);
    expect(getRes.status).toBe(200);
    expect(getRes.body.data.smtp.host).toBe('smtp.test.local');
    expect(getRes.body.data.smtp.hasPassword).toBe(true);
    expect(getRes.body.data.general.resetCodeTtlMinutes).toBe(12);
  });

  test('POST /api/admin/settings/smtp/test validates recipient and sends test email', async () => {
    const bad = await request('POST', '/api/admin/settings/smtp/test', ownerToken, { to: 'not-an-email' });
    expect(bad.status).toBe(400);

    const ok = await request('POST', '/api/admin/settings/smtp/test', ownerToken, { to: 'ops@example.com' });
    expect(ok.status).toBe(200);
    expect(mockSendTest).toHaveBeenCalledWith('ops@example.com');
  });

  test('GET /api/admin/users returns users with canResetPassword flag and no password_hash', async () => {
    const res = await request('GET', '/api/admin/users', ownerToken);
    expect(res.status).toBe(200);
    expect(res.body.data.total).toBe(2);
    expect(res.body.data.users[0].canResetPassword).toBe(true);
    expect(res.body.data.users[1].canResetPassword).toBe(false);
    expect(res.body.data.users[0].password_hash).toBeUndefined();
  });

  test('POST /api/admin/users/:userId/reset-password generates temp password, updates token_valid_after, disconnects WS, and protects owner/AI', async () => {
    const ok = await request('POST', `/api/admin/users/${MEMBER_ID}/reset-password`, ownerToken, {});
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(typeof ok.body.data.temporaryPassword).toBe('string');
    expect(ok.body.data.temporaryPassword.length).toBe(16);
    expect(txCalls.some((c) => c.sql.includes('token_valid_after = CURRENT_TIMESTAMP'))).toBe(true);
    expect(txCalls.some((c) => c.sql.includes('UPDATE password_reset_codes'))).toBe(true);
    expect(mockDisconnectUser).toHaveBeenCalledWith(MEMBER_ID, '密码已重置');

    const aiRes = await request('POST', `/api/admin/users/${AI_ID}/reset-password`, ownerToken, {});
    expect(aiRes.status).toBe(400);

    const otherOwnerRes = await request('POST', `/api/admin/users/${OTHER_OWNER_ID}/reset-password`, ownerToken, {});
    expect(otherOwnerRes.status).toBe(403);
  });


  test('PUT /api/admin/projects/:projectId generates $1..$n placeholders (never bare numbers)', async () => {
    const PROJECT_ID = '66666666-6666-4666-8666-666666666666';
    const updates: Array<{ sql: string; params?: any[] }> = [];
    const base = mockQuery.getMockImplementation()!;
    mockQuery.mockImplementation(async (sql: any, params?: any[]) => {
      const text = String(sql).replace(/\s+/g, ' ').trim();
      if (text.startsWith('UPDATE projects SET')) {
        updates.push({ sql: text, params });
        return {
          rows: [{
            id: PROJECT_ID,
            team_id: '77777777-7777-4777-8777-777777777777',
            name: params?.[0],
            description: params?.[1],
            accent_color: params?.[2],
            created_at: new Date('2026-12-01T00:00:00Z'),
            updated_at: new Date('2026-12-25T00:00:00Z')
          }]
        } as any;
      }
      return base(sql, params);
    });

    const res = await request('PUT', `/api/admin/projects/${PROJECT_ID}`, ownerToken, {
      name: '改名项目',
      description: '新描述',
      accentColor: '#0891b2'
    });
    expect(res.status).toBe(200);
    expect(updates).toHaveLength(1);
    const { sql, params } = updates[0];
    expect(sql).toBe(
      'UPDATE projects SET name = $1, description = $2, accent_color = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $4 RETURNING *'
    );
    // 每个占位符都必须带 $，不能出现 "name = 1" 这类裸数字
    expect(sql).not.toMatch(/=\s*\d+(\s|,|$)/);
    const placeholders = Array.from(sql.matchAll(/\$(\d+)/g)).map((m) => Number(m[1]));
    expect(placeholders).toEqual([1, 2, 3, 4]);
    expect(params).toEqual(['改名项目', '新描述', '#0891B2', PROJECT_ID]);

    // 只改一个字段时，WHERE 的占位符编号要跟着参数个数走
    updates.length = 0;
    const single = await request('PUT', `/api/admin/projects/${PROJECT_ID}`, ownerToken, { description: '只改描述' });
    expect(single.status).toBe(200);
    expect(updates[0].sql).toBe(
      'UPDATE projects SET description = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING *'
    );
    expect(updates[0].sql).not.toMatch(/=\s*\d+(\s|,|$)/);
    expect(updates[0].params).toEqual(['只改描述', PROJECT_ID]);
  });

  test('GET /admin serves static admin page with strict security headers', async () => {
    const res = await request('GET', '/admin');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });
});
