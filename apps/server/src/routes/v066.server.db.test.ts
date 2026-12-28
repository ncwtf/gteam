import { randomUUID } from 'crypto';
/**
 * v0.6.6 服务端：实时同步（user:updated / project:* / user:left）与项目组、文件夹创建者归属。
 * 真实 PostgreSQL（只在 DATABASE_URL 的库名以 _test 结尾时运行）。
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
  disconnectUser: jest.fn(() => 1),
  disconnectByToken: jest.fn(() => 0),
  getOnlineWebSocketCount: jest.fn(() => 0),
  setupWebSocket: jest.fn()
}));

const dbName = (() => {
  try {
    return new URL(process.env.DATABASE_URL || '').pathname.replace(/^\//, '');
  } catch {
    return '';
  }
})();
const describeDb = dbName.endsWith('_test') ? describe : describe.skip;
const SECRET = process.env.JWT_SECRET || 'dev-secret-change-in-production';

let server: http.Server;
let base = '';

interface TestUser {
  id: string;
  email: string;
  name: string;
}

async function call(method: string, path: string, user: TestUser | null, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(user ? { authorization: `Bearer ${jwt.sign({ userId: user.id, email: user.email }, SECRET)}` } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, body: data as any };
}

async function uploadAvatar(user: TestUser) {
  // 1x1 PNG
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const form = new FormData();
  form.append('avatar', new Blob([png], { type: 'image/png' }), 'a.png');
  const res = await fetch(`${base}/api/auth/me/avatar`, {
    method: 'POST',
    headers: { authorization: `Bearer ${jwt.sign({ userId: user.id, email: user.email }, SECRET)}` },
    body: form
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, body: data as any };
}

async function makeUser(name: string): Promise<TestUser> {
  const addr = `${name}-${randomUUID()}@example.com`;
  const r = await query(
    `INSERT INTO users (email, password_hash, name, kind) VALUES ($1, 'x', $2, 'human') RETURNING id`,
    [addr, name]
  );
  return { id: r.rows[0].id, email: addr, name };
}

async function makeTeam(name: string): Promise<string> {
  const r = await query('INSERT INTO teams (name) VALUES ($1) RETURNING id', [name]);
  return r.rows[0].id;
}

async function addMember(teamId: string, userId: string, opts: { admin?: boolean; owner?: boolean } = {}) {
  await query(
    'INSERT INTO team_members (team_id, user_id, role, is_admin, is_owner) VALUES ($1, $2, $3, $4, $5)',
    [teamId, userId, '后端', Boolean(opts.admin || opts.owner), Boolean(opts.owner)]
  );
}

async function one(sql: string, params: unknown[] = []): Promise<any> {
  const r = await query(sql, params);
  return r.rows[0];
}

const events = () => (websocket.broadcastEvent as jest.Mock).mock.calls.map((c) => c[0]);
const eventsOf = (type: string) => events().filter((e) => e.type === type);
const clearEvents = () => (websocket.broadcastEvent as jest.Mock).mockClear();

describeDb('v0.6.6 服务端：实时同步与创建者归属（真实 PostgreSQL）', () => {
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
    clearEvents();
    await query('TRUNCATE users, teams, organizations CASCADE');
  });

  async function seed() {
    const team = await makeTeam('主团队');
    const owner = await makeUser('owner');
    const admin = await makeUser('admin');
    const alice = await makeUser('alice');
    const bob = await makeUser('bob');
    const outsider = await makeUser('outsider');
    await addMember(team, owner.id, { owner: true });
    await addMember(team, admin.id, { admin: true });
    await addMember(team, alice.id);
    await addMember(team, bob.id);
    return { team, owner, admin, alice, bob, outsider };
  }

  it('迁移 008 已记录，projects/folders 有 owner_id、access_mode，resource_permissions 表存在；重复执行迁移幂等', async () => {
    const mig = await one(`SELECT version FROM schema_migrations WHERE version = '20261225_008_project_folder_owner_and_permissions'`);
    expect(mig).toBeTruthy();
    const cols = await query(
      `SELECT table_name, column_name, column_default FROM information_schema.columns
       WHERE table_name IN ('projects', 'folders') AND column_name IN ('owner_id', 'access_mode')`
    );
    expect(cols.rows).toHaveLength(4);
    const rp = await one(`SELECT to_regclass('resource_permissions') AS t`);
    expect(rp.t).toBe('resource_permissions');
    const fk = await query(
      `SELECT c.conrelid::regclass::text AS tbl, c.confdeltype FROM pg_constraint c
       JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
       WHERE c.contype = 'f' AND c.conrelid IN ('projects'::regclass, 'folders'::regclass)
         AND c.confrelid = 'users'::regclass AND a.attname = 'owner_id'`
    );
    expect(fk.rows.map((r: any) => r.tbl).sort()).toEqual(['folders', 'projects']);
    expect(fk.rows.every((r: any) => r.confdeltype === 'n')).toBe(true);
    await expect(initDatabase()).resolves.not.toThrow();
  });

  it('普通成员可以创建项目组和文件夹，ownerId 为该成员；非成员不能创建项目组', async () => {
    const { team, alice, outsider } = await seed();
    const created = await call('POST', '/api/projects', alice, { teamId: team, name: '爱丽丝的项目' });
    expect(created.status).toBe(200);
    expect(created.body.data.ownerId).toBe(alice.id);
    expect(created.body.data.accessMode).toBe('team');
    const row = await one('SELECT owner_id FROM projects WHERE id = $1', [created.body.data.id]);
    expect(row.owner_id).toBe(alice.id);

    const folder = await call('POST', `/api/projects/${created.body.data.id}/folders`, alice, { name: '资料' });
    expect(folder.status).toBe(200);
    expect(folder.body.data.ownerId).toBe(alice.id);
    expect(folder.body.data.createdBy).toBe(alice.id);

    const listed = await call('GET', '/api/projects', alice);
    expect(listed.body.data.find((p: any) => p.id === created.body.data.id).ownerId).toBe(alice.id);
    const detail = await call('GET', `/api/projects/${created.body.data.id}`, alice);
    expect(detail.body.data.ownerId).toBe(alice.id);

    const denied = await call('POST', '/api/projects', outsider, { teamId: team, name: '外人项目' });
    expect(denied.status).toBe(403);
  });

  it('创建者可以修改/归档/删除自己的项目组；其他普通成员 403；团队管理员和所有者仍可以', async () => {
    const { alice, bob, admin, owner, team } = await seed();
    const p1 = (await call('POST', '/api/projects', alice, { teamId: team, name: 'P1' })).body.data;

    const bobEdit = await call('PUT', `/api/projects/${p1.id}`, bob, { name: 'bob 改' });
    expect(bobEdit.status).toBe(403);
    const bobDelete = await call('DELETE', `/api/projects/${p1.id}`, bob);
    expect(bobDelete.status).toBe(403);
    const bobArchive = await call('POST', `/api/projects/${p1.id}/archive`, bob);
    expect(bobArchive.status).toBe(403);

    const edit = await call('PUT', `/api/projects/${p1.id}`, alice, { name: 'P1 改名', accentColor: '#ff0000' });
    expect(edit.status).toBe(200);
    expect(edit.body.data.ownerId).toBe(alice.id);
    expect((await call('POST', `/api/projects/${p1.id}/archive`, alice)).status).toBe(200);
    expect((await call('POST', `/api/projects/${p1.id}/unarchive`, alice)).status).toBe(200);

    const adminEdit = await call('PUT', `/api/projects/${p1.id}`, admin, { description: '管理员改' });
    expect(adminEdit.status).toBe(200);
    expect((await call('DELETE', `/api/projects/${p1.id}`, owner)).status).toBe(200);

    const p2 = (await call('POST', '/api/projects', alice, { teamId: team, name: 'P2' })).body.data;
    expect((await call('DELETE', `/api/projects/${p2.id}`, alice)).status).toBe(200);
    const p3 = (await call('POST', '/api/projects', alice, { teamId: team, name: 'P3' })).body.data;
    expect((await call('DELETE', `/api/projects/${p3.id}`, admin)).status).toBe(200);
  });

  it('创建者可以修改/删除自己的文件夹；其他普通成员 403；团队管理员仍可以', async () => {
    const { alice, bob, admin, team } = await seed();
    const project = (await call('POST', '/api/projects', admin, { teamId: team, name: '共享项目' })).body.data;
    const f = (await call('POST', `/api/projects/${project.id}/folders`, alice, { name: '爱丽丝目录' })).body.data;
    expect(f.ownerId).toBe(alice.id);

    const bobRename = await call('PATCH', `/api/projects/${project.id}/folders/${f.id}`, bob, { name: 'bob 改' });
    expect(bobRename.status).toBe(403);
    const bobDelete = await call('DELETE', `/api/projects/${project.id}/folders/${f.id}`, bob);
    expect(bobDelete.status).toBe(403);

    const rename = await call('PATCH', `/api/projects/${project.id}/folders/${f.id}`, alice, { name: '爱丽丝改名' });
    expect(rename.status).toBe(200);
    expect(rename.body.data.ownerId).toBe(alice.id);

    const f2 = (await call('POST', `/api/projects/${project.id}/folders`, alice, { name: '第二个' })).body.data;
    expect((await call('DELETE', `/api/projects/${project.id}/folders/${f2.id}`, admin)).status).toBe(200);
    expect((await call('DELETE', `/api/projects/${project.id}/folders/${f.id}`, alice)).status).toBe(200);

    const list = await call('GET', `/api/projects/${project.id}/folders`, bob);
    expect(list.status).toBe(200);
  });

  it('修改昵称会同步个人 Bot 席位，并向用户所在的每个团队广播 user:updated', async () => {
    const { team, alice } = await seed();
    const team2 = await makeTeam('第二团队');
    await addMember(team2, alice.id);
    const project = (await one(`INSERT INTO projects (team_id, name) VALUES ($1, '项目') RETURNING id`, [team])).id;
    await query(
      `INSERT INTO project_agent_seats (project_id, team_id, owner_user_id, display_name, handle, is_personal_bot)
       VALUES ($1, $2, $3, 'alice_bot', 'alice_bot', TRUE)`,
      [project, team, alice.id]
    );
    clearEvents();

    const res = await call('PUT', '/api/auth/me', alice, { name: '通用小助手_Grokbot' });
    expect(res.status).toBe(200);
    const seat = await one('SELECT handle, display_name FROM project_agent_seats WHERE owner_user_id = $1', [alice.id]);
    expect(seat.handle).toBe('通用小助手_Grokbot_bot');
    expect(seat.display_name).toBe('通用小助手_Grokbot_bot');

    const updates = eventsOf('user:updated');
    expect(updates.map((e) => e.teamId).sort()).toEqual([team, team2].sort());
    const inTeam = updates.find((e) => e.teamId === team);
    expect(inTeam.payload).toMatchObject({
      id: alice.id,
      userId: alice.id,
      name: '通用小助手_Grokbot',
      email: alice.email,
      avatarUrl: null,
      role: '后端',
      reason: 'profile',
      personalBot: { handle: '通用小助手_Grokbot_bot', displayName: '通用小助手_Grokbot_bot' }
    });
  });

  it('上传和清除头像广播 user:updated，avatarUrl 随之变化', async () => {
    const { team, alice } = await seed();
    clearEvents();
    const up = await uploadAvatar(alice);
    expect(up.status).toBe(200);
    let updates = eventsOf('user:updated');
    expect(updates).toHaveLength(1);
    expect(updates[0].teamId).toBe(team);
    expect(updates[0].payload.reason).toBe('avatar');
    expect(String(updates[0].payload.avatarUrl)).toContain(`/api/auth/users/${alice.id}/avatar`);

    clearEvents();
    const del = await call('DELETE', '/api/auth/me/avatar', alice);
    expect(del.status).toBe(200);
    updates = eventsOf('user:updated');
    expect(updates).toHaveLength(1);
    expect(updates[0].payload.avatarUrl).toBeNull();
  });

  it('修改工作角色广播 user:updated（reason=role）', async () => {
    const { alice } = await seed();
    clearEvents();
    const res = await call('PUT', '/api/auth/member-role', alice, { role: '前端' });
    expect(res.status).toBe(200);
    const updates = eventsOf('user:updated');
    expect(updates).toHaveLength(1);
    expect(updates[0].payload).toMatchObject({ userId: alice.id, role: '前端', reason: 'role' });
  });

  it('客户端接口创建/更新/归档/删除项目组广播 project:created / project:updated / project:deleted', async () => {
    const { team, alice } = await seed();
    clearEvents();
    const created = await call('POST', '/api/projects', alice, { teamId: team, name: 'WS 项目' });
    const id = created.body.data.id;
    await call('PUT', `/api/projects/${id}`, alice, { accentColor: '#00ff00' });
    await call('POST', `/api/projects/${id}/archive`, alice);
    await call('POST', `/api/projects/${id}/unarchive`, alice);
    await call('DELETE', `/api/projects/${id}`, alice);

    expect(eventsOf('project:created')).toHaveLength(1);
    expect(eventsOf('project:created')[0]).toMatchObject({ teamId: team, projectId: id });
    expect(eventsOf('project:created')[0].payload.ownerId).toBe(alice.id);
    const updated = eventsOf('project:updated');
    expect(updated).toHaveLength(3);
    expect(updated[0].payload).toMatchObject({ id, accentColor: '#00FF00', ownerId: alice.id });
    expect(updated[1].payload.archivedAt).toBeTruthy();
    expect(updated[2].payload.archivedAt).toBeNull();
    const deleted = eventsOf('project:deleted');
    expect(deleted).toHaveLength(1);
    expect(deleted[0]).toMatchObject({ teamId: team, projectId: id, payload: { id, ownerId: alice.id } });
  });

  it('管理后台 /api/admin/projects 创建/更新广播 project:created / project:updated，ownerId 为操作管理员', async () => {
    const { team, owner } = await seed();
    clearEvents();
    const created = await call('POST', '/api/admin/projects', owner, { teamId: team, name: '后台项目' });
    expect(created.status).toBe(200);
    expect(created.body.data.ownerId).toBe(owner.id);
    const id = created.body.data.id;
    const updated = await call('PUT', `/api/admin/projects/${id}`, owner, { name: '后台改名', accentColor: '#123456' });
    expect(updated.status).toBe(200);

    const c = eventsOf('project:created');
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ teamId: team, projectId: id });
    expect(c[0].payload.ownerId).toBe(owner.id);
    const u = eventsOf('project:updated');
    expect(u).toHaveLength(1);
    expect(u[0].payload).toMatchObject({ id, name: '后台改名', accentColor: '#123456', ownerId: owner.id });
  });

  it('管理后台删除成员：向其原所在团队广播 user:left，其创建的项目组保留且 owner_id 置空', async () => {
    const { team, owner, alice } = await seed();
    const p = (await call('POST', '/api/projects', alice, { teamId: team, name: '留下的项目' })).body.data;
    clearEvents();
    const res = await call('DELETE', `/api/admin/users/${alice.id}`, owner);
    expect(res.status).toBe(200);
    const left = eventsOf('user:left');
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({
      teamId: team,
      payload: { id: alice.id, userId: alice.id, name: 'alice', reason: 'deleted' }
    });
    const row = await one('SELECT owner_id FROM projects WHERE id = $1', [p.id]);
    expect(row).toBeTruthy();
    expect(row.owner_id).toBeNull();
  });

  it('迁移回填：旧项目组归到团队最早所有者，旧文件夹归到 created_by', async () => {
    const { team, owner, alice } = await seed();
    const p = (await one(`INSERT INTO projects (team_id, name, owner_id) VALUES ($1, '旧项目', NULL) RETURNING id`, [team])).id;
    const f = (
      await one(
        `INSERT INTO folders (project_id, name, parent_type, created_by, owner_id)
         VALUES ($1, '旧目录', 'project', $2, NULL) RETURNING id`,
        [p, alice.id]
      )
    ).id;
    await initDatabase();
    expect((await one('SELECT owner_id FROM projects WHERE id = $1', [p])).owner_id).toBe(owner.id);
    expect((await one('SELECT owner_id FROM folders WHERE id = $1', [f])).owner_id).toBe(alice.id);
  });
});

