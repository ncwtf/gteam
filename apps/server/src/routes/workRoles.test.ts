import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { query } from '../db';
import { setupRoutes } from './index';

jest.mock('../db', () => ({
  query: jest.fn(),
  getClient: jest.fn()
}));

const mockQuery = query as jest.MockedFunction<typeof query>;
const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TEAM = '33333333-3333-4333-8333-333333333333';
const SECRET = 'dev-secret-change-in-production';
const token = jwt.sign({ userId: USER, email: 'a@example.com' }, SECRET);

const roles: any[] = [];

async function call(method: string, path: string, body?: unknown) {
  const app = express();
  app.use(express.json());
  setupRoutes(app);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no port');
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = await res.json();
  // Node 18 的 fetch 会保持 keep-alive，server.close 要等空闲连接超时（约 5s）才回调，CI 上因此超时
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return { status: res.status, body: data as any };
}

beforeEach(() => {
  roles.length = 0;
  mockQuery.mockReset();
  mockQuery.mockImplementation(async (sql: string, params?: any[]) => {
    const text = sql.replace(/\s+/g, ' ').trim();
    if (text.includes('revoked_tokens')) return { rows: [] } as any;
    if (text.includes('FROM teams t') && text.includes('JOIN team_members')) {
      return { rows: [{ team_id: TEAM, is_admin: true, role: '产品' }] } as any;
    }
    if (text.includes('FROM team_work_roles') && text.includes('WHERE team_id')) {
      return { rows: roles.filter((r) => r.team_id === String(params?.[0])) } as any;
    }
    if (text.includes('INSERT INTO team_work_roles')) {
      const row = {
        id: cryptoRandom(),
        team_id: String(params?.[0]),
        name: String(params?.[1]),
        sort_order: Number(params?.[2] || 0),
        created_at: new Date()
      };
      const existing = roles.find((r) => r.team_id === row.team_id && r.name === row.name);
      if (existing) {
        existing.sort_order = row.sort_order;
        return { rows: [existing] } as any;
      }
      roles.push(row);
      return { rows: [row] } as any;
    }
    if (text.includes('UPDATE team_work_roles SET name')) {
      const name = String(params?.[0]);
      const roleId = String(params?.[1]);
      const teamId = String(params?.[2]);
      const row = roles.find((r) => r.id === roleId && r.team_id === teamId);
      if (!row) return { rows: [] } as any;
      if (roles.some((r) => r.team_id === teamId && r.name === name && r.id !== roleId)) {
        const err: any = new Error('duplicate');
        err.code = '23505';
        throw err;
      }
      row.name = name;
      if (params?.[3] !== undefined) row.sort_order = Number(params[3]);
      return { rows: [row] } as any;
    }
    if (text.includes('DELETE FROM team_work_roles')) {
      const roleId = String(params?.[0]);
      const teamId = String(params?.[1]);
      const idx = roles.findIndex((r) => r.id === roleId && r.team_id === teamId);
      if (idx < 0) return { rows: [] } as any;
      const [removed] = roles.splice(idx, 1);
      return { rows: [{ id: removed.id }] } as any;
    }
    if (text.includes('SELECT id FROM teams')) return { rows: [{ id: TEAM }] } as any;
    return { rows: [] } as any;
  });
});

function cryptoRandom() {
  return 'bbbbbbbb-bbbb-4bbb-8bbb-' + String(roles.length + 1).padStart(12, '0');
}

describe('团队工作角色 CRUD', () => {
  it('无自定义时返回默认角色；管理员可添加/重命名/删除', async () => {
    const listed = await call('GET', `/api/teams/${TEAM}/work-roles`);
    expect(listed.status).toBe(200);
    expect(listed.body.data.custom).toBe(false);
    expect(listed.body.data.roles.some((r: any) => r.name === '前端')).toBe(true);

    const created = await call('POST', `/api/teams/${TEAM}/work-roles`, { name: '测试' });
    expect(created.status).toBe(200);
    expect(created.body.data.name).toBe('测试');
    const roleId = created.body.data.id;
    expect(roleId).toBeTruthy();

    const renamed = await call('PUT', `/api/teams/${TEAM}/work-roles/${roleId}`, { name: '测试工程师' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.data.name).toBe('测试工程师');

    const deleted = await call('DELETE', `/api/teams/${TEAM}/work-roles/${roleId}`);
    expect(deleted.status).toBe(200);
    expect(deleted.body.data.id).toBe(roleId);
  });

  it('角色名不能是 Windows 保留名或含非法字符', async () => {
    const created = await call('POST', `/api/teams/${TEAM}/work-roles`, { name: '测试' });
    const roleId = created.body.data.id;
    for (const bad of ['CON', 'nul', 'Com1', 'LPT9.txt', 'a:b', '角色.']) {
      const r = await call('PUT', `/api/teams/${TEAM}/work-roles/${roleId}`, { name: bad });
      expect(r.status).toBe(400);
      const c = await call('POST', `/api/teams/${TEAM}/work-roles`, { name: bad });
      expect(c.status).toBe(400);
    }
  });
});
