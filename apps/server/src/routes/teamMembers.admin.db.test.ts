import { randomUUID } from 'crypto';
/**
 * 成员管理员设置：真实 PostgreSQL（只在 DATABASE_URL 的库名以 _test 结尾时运行）。
 * 运行：DATABASE_URL=postgres://gteam@127.0.0.1:55438/gteam_ma_test JWT_SECRET=dev-secret-change-in-production pnpm test
 */
import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import pool, { query, initDatabase } from '../db';
import { setupRoutes } from './index';
import * as websocket from '../websocket';

jest.mock('../websocket', () => ({
  broadcastEvent: jest.fn(),
  pushToUsers: jest.fn(),
  setupWebSocket: jest.fn()
}));

const dbName = (() => {
  try {
    return new URL(process.env.DATABASE_URL || '').pathname.replace(/^\//, '');
  } catch {
    return '';
  }
})();
const enabled = dbName.endsWith('_test');
const describeDb = enabled ? describe : describe.skip;

const SECRET = process.env.JWT_SECRET || 'dev-secret-change-in-production';
const tokenFor = (userId: string) => jwt.sign({ userId, email: `${userId}@example.com` }, SECRET);

let server: http.Server;
let base = '';

async function call(method: string, path: string, userId: string | null, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(userId ? { authorization: `Bearer ${tokenFor(userId)}` } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, body: data as any };
}

async function makeUser(name: string, kind = 'human'): Promise<string> {
  const r = await query(
    `INSERT INTO users (email, password_hash, name, kind) VALUES ($1, 'x', $2, $3) RETURNING id`,
    [`${name}-${randomUUID()}@example.com`, name, kind]
  );
  return r.rows[0].id;
}

async function makeTeam(name: string): Promise<string> {
  const r = await query('INSERT INTO teams (name) VALUES ($1) RETURNING id', [name]);
  return r.rows[0].id;
}

async function addMember(teamId: string, userId: string, isAdmin: boolean) {
  await query('INSERT INTO team_members (team_id, user_id, role, is_admin) VALUES ($1, $2, $3, $4)', [
    teamId,
    userId,
    '后端',
    isAdmin
  ]);
}

async function isAdmin(teamId: string, userId: string): Promise<boolean> {
  const r = await query('SELECT is_admin FROM team_members WHERE team_id = $1 AND user_id = $2', [teamId, userId]);
  return Boolean(r.rows[0]?.is_admin);
}

async function adminCount(teamId: string): Promise<number> {
  const r = await query('SELECT COUNT(*)::int AS n FROM team_members WHERE team_id = $1 AND is_admin = TRUE', [teamId]);
  return Number(r.rows[0].n);
}

const adminPath = (teamId: string, userId: string) => `/api/teams/${teamId}/members/${userId}/admin`;

describeDb('PUT /api/teams/:teamId/members/:userId/admin（真实 PostgreSQL）', () => {
  beforeAll(async () => {
    await initDatabase();
    const app = express();
    app.use(express.json());
    setupRoutes(app);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no port');
    base = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  });

  beforeEach(async () => {
    (websocket.broadcastEvent as jest.Mock).mockClear();
    await query('TRUNCATE team_members, teams, users CASCADE');
  });

  it('管理员把普通成员设为管理员；对方的管理员状态立即生效（不需要重新登录）', async () => {
    const team = await makeTeam('A');
    const admin = await makeUser('admin');
    const member = await makeUser('member');
    await addMember(team, admin, true);
    await addMember(team, member, false);

    // v0.6.6 起普通成员也能创建项目组
    const before = await call('POST', '/api/projects', member, { teamId: team, name: '项目一' });
    expect(before.status).toBe(200);

    const res = await call('PUT', adminPath(team, member), admin, { isAdmin: true });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ teamId: team, userId: member, isAdmin: true, changed: true });
    expect(await isAdmin(team, member)).toBe(true);

    const after = await call('POST', '/api/projects', member, { teamId: team, name: '项目二' });
    expect(after.status).toBe(200);

    // 实时事件：复用 team:updated，带 reason=member-admin
    const events = (websocket.broadcastEvent as jest.Mock).mock.calls
      .map((c) => c[0])
      .filter((e) => e.type === 'team:updated');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'team:updated',
      teamId: team,
      payload: { reason: 'member-admin', userId: member, isAdmin: true }
    });

    // 对方拉 team-info 能看到自己是管理员
    const info = await call('GET', `/api/auth/team-info?teamId=${team}`, member);
    expect(info.body.data.isAdmin).toBe(true);
  });

  it('管理员取消另一个管理员；被取消的人仍是普通成员，仍可创建项目组', async () => {
    const team = await makeTeam('A');
    const admin = await makeUser('admin');
    const other = await makeUser('other');
    await addMember(team, admin, true);
    await addMember(team, other, true);

    const res = await call('PUT', adminPath(team, other), admin, { isAdmin: false });
    expect(res.status).toBe(200);
    expect(res.body.data.isAdmin).toBe(false);
    expect(await isAdmin(team, other)).toBe(false);
    const create = await call('POST', '/api/projects', other, { teamId: team, name: 'x' });
    expect(create.status).toBe(200);
  });

  it('普通成员不能设置或取消管理员：403，数据不变', async () => {
    const team = await makeTeam('A');
    const admin = await makeUser('admin');
    const member = await makeUser('member');
    const third = await makeUser('third');
    await addMember(team, admin, true);
    await addMember(team, member, false);
    await addMember(team, third, false);

    expect((await call('PUT', adminPath(team, third), member, { isAdmin: true })).status).toBe(403);
    expect((await call('PUT', adminPath(team, admin), member, { isAdmin: false })).status).toBe(403);
    expect(await isAdmin(team, third)).toBe(false);
    expect(await isAdmin(team, admin)).toBe(true);
    expect((websocket.broadcastEvent as jest.Mock).mock.calls).toHaveLength(0);
  });

  it('没带令牌 401', async () => {
    const team = await makeTeam('A');
    const admin = await makeUser('admin');
    await addMember(team, admin, true);
    expect((await call('PUT', adminPath(team, admin), null, { isAdmin: false })).status).toBe(401);
  });

  it('跨团队：A 团队的管理员不能改 B 团队的成员；A 团队路径下指向 B 团队成员也 404', async () => {
    const teamA = await makeTeam('A');
    const teamB = await makeTeam('B');
    const adminA = await makeUser('adminA');
    const adminB = await makeUser('adminB');
    const memberB = await makeUser('memberB');
    await addMember(teamA, adminA, true);
    await addMember(teamB, adminB, true);
    await addMember(teamB, memberB, false);

    // 用 B 团队的路径
    const cross = await call('PUT', adminPath(teamB, memberB), adminA, { isAdmin: true });
    expect(cross.status).toBe(403);
    expect(cross.body.error).toContain('不是该团队成员');
    // 用 A 团队的路径，但目标是 B 团队的成员
    const wrongTarget = await call('PUT', adminPath(teamA, memberB), adminA, { isAdmin: true });
    expect(wrongTarget.status).toBe(404);
    expect(await isAdmin(teamB, memberB)).toBe(false);

    // 同一个人在 A 是管理员、在 B 是普通成员：在 B 里不能操作
    await addMember(teamB, adminA, false);
    const mixed = await call('PUT', adminPath(teamB, memberB), adminA, { isAdmin: true });
    expect(mixed.status).toBe(403);
    expect(await isAdmin(teamB, memberB)).toBe(false);
  });

  it('最后一名管理员不能被取消：自己取消自己也一样（409 last_admin）', async () => {
    const team = await makeTeam('A');
    const admin = await makeUser('admin');
    const member = await makeUser('member');
    await addMember(team, admin, true);
    await addMember(team, member, false);

    const self = await call('PUT', adminPath(team, admin), admin, { isAdmin: false });
    expect(self.status).toBe(409);
    expect(self.body.code).toBe('last_admin');
    expect(self.body.error).toContain('至少要保留一名管理员');
    expect(await adminCount(team)).toBe(1);

    // 有两名管理员时，自己取消自己可以
    await query('UPDATE team_members SET is_admin = TRUE WHERE team_id = $1 AND user_id = $2', [team, member]);
    const ok = await call('PUT', adminPath(team, admin), admin, { isAdmin: false });
    expect(ok.status).toBe(200);
    expect(await adminCount(team)).toBe(1);
    expect(await isAdmin(team, member)).toBe(true);
  });

  it('并发：两名管理员同时互相取消，只有一个成功，团队仍有一名管理员', async () => {
    for (let round = 0; round < 8; round += 1) {
      await query('TRUNCATE team_members, teams, users CASCADE');
      const team = await makeTeam('A');
      const a = await makeUser('a');
      const b = await makeUser('b');
      await addMember(team, a, true);
      await addMember(team, b, true);
      const [r1, r2] = await Promise.all([
        call('PUT', adminPath(team, b), a, { isAdmin: false }),
        call('PUT', adminPath(team, a), b, { isAdmin: false })
      ]);
      const statuses = [r1.status, r2.status].sort();
      expect(statuses).toEqual([200, 403]);
      expect(await adminCount(team)).toBe(1);
    }
  });

  it('并发：多名管理员同时各自取消自己，最后仍至少一名', async () => {
    const team = await makeTeam('A');
    const users: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const u = await makeUser(`u${i}`);
      users.push(u);
      await addMember(team, u, true);
    }
    const results = await Promise.all(users.map((u) => call('PUT', adminPath(team, u), u, { isAdmin: false })));
    const okCount = results.filter((r) => r.status === 200).length;
    expect(okCount).toBe(4);
    expect(await adminCount(team)).toBe(1);
  });

  it('重复设置同一状态：200 且 changed=false，不广播', async () => {
    const team = await makeTeam('A');
    const admin = await makeUser('admin');
    const member = await makeUser('member');
    await addMember(team, admin, true);
    await addMember(team, member, true);
    const res = await call('PUT', adminPath(team, member), admin, { isAdmin: true });
    expect(res.status).toBe(200);
    expect(res.body.data.changed).toBe(false);
    expect((websocket.broadcastEvent as jest.Mock).mock.calls).toHaveLength(0);
  });

  it('AI 成员不能被设为管理员；参数不对 400', async () => {
    const team = await makeTeam('A');
    const admin = await makeUser('admin');
    const bot = await makeUser('bot', 'agent');
    await addMember(team, admin, true);
    await addMember(team, bot, false);
    const res = await call('PUT', adminPath(team, bot), admin, { isAdmin: true });
    expect(res.status).toBe(400);
    expect(await isAdmin(team, bot)).toBe(false);

    expect((await call('PUT', adminPath(team, admin), admin, {})).status).toBe(400);
    expect((await call('PUT', adminPath(team, admin), admin, { isAdmin: 'yes' })).status).toBe(400);
    expect((await call('PUT', adminPath('not-a-uuid', admin), admin, { isAdmin: true })).status).toBe(400);
    expect((await call('PUT', adminPath(team, 'nope'), admin, { isAdmin: true })).status).toBe(400);
  });

  it('不改工作角色 role', async () => {
    const team = await makeTeam('A');
    const admin = await makeUser('admin');
    const member = await makeUser('member');
    await addMember(team, admin, true);
    await addMember(team, member, false);
    await call('PUT', adminPath(team, member), admin, { isAdmin: true });
    const r = await query('SELECT role FROM team_members WHERE team_id = $1 AND user_id = $2', [team, member]);
    expect(r.rows[0].role).toBe('后端');
  });

  it('确定性并发：外部事务先锁住团队行，两个取消请求都在等待；放锁后串行执行，只成功一个', async () => {
    const team = await makeTeam('A');
    const a = await makeUser('a');
    const b = await makeUser('b');
    await addMember(team, a, true);
    await addMember(team, b, true);

    const holder = await pool.connect();
    let settled = 0;
    let pending: Promise<any>[] = [];
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM teams WHERE id = $1 FOR UPDATE', [team]);
      pending = [
        call('PUT', adminPath(team, b), a, { isAdmin: false }).then((r) => { settled += 1; return r; }),
        call('PUT', adminPath(team, a), b, { isAdmin: false }).then((r) => { settled += 1; return r; })
      ];
      await new Promise((resolve) => setTimeout(resolve, 500));
      // 两个请求都卡在团队行锁上，谁也没改数据
      expect(settled).toBe(0);
      expect(await adminCount(team)).toBe(2);
    } finally {
      await holder.query('COMMIT');
      holder.release();
    }
    const results = await Promise.all(pending);
    expect(results.map((r) => r.status).sort()).toEqual([200, 403]);
    expect(await adminCount(team)).toBe(1);
  });

  it('GET /api/teams/:teamId/members：成员可读（含 isAdmin）；非成员 403；团队不存在 404', async () => {
    const team = await makeTeam('A');
    const other = await makeTeam('B');
    const admin = await makeUser('admin');
    const member = await makeUser('member');
    const outsider = await makeUser('outsider');
    await addMember(team, admin, true);
    await addMember(team, member, false);
    await addMember(other, outsider, true);

    const res = await call('GET', `/api/teams/${team}/members`, member);
    expect(res.status).toBe(200);
    const rows = res.body.data as any[];
    expect(rows.map((m) => [m.userId, m.isAdmin]).sort()).toEqual([[admin, true], [member, false]].sort());

    expect((await call('GET', `/api/teams/${team}/members`, outsider)).status).toBe(403);
    expect((await call('GET', `/api/teams/${randomUUID()}/members`, admin)).status).toBe(404);
    expect((await call('GET', '/api/teams/not-a-uuid/members', admin)).status).toBe(400);
    expect((await call('GET', `/api/teams/${team}/members`, null)).status).toBe(401);
  });
});
