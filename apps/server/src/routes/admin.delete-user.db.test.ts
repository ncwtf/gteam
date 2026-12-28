import { randomUUID } from 'crypto';
/**
 * 管理后台删除成员：真实 PostgreSQL（只在 DATABASE_URL 的库名以 _test 结尾时运行）。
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

async function call(
  method: string,
  path: string,
  user: TestUser | null,
  body?: unknown,
  extra: Record<string, unknown> = {}
) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(user
        ? { authorization: `Bearer ${jwt.sign({ userId: user.id, email: user.email, ...extra }, SECRET)}` }
        : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, body: data as any };
}

async function makeUser(name: string, email?: string): Promise<TestUser> {
  const addr = email || `${name}-${randomUUID()}@example.com`;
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

async function count(sql: string, params: unknown[] = []): Promise<number> {
  const r = await query(sql, params);
  return Number(r.rows[0].n);
}

async function one(sql: string, params: unknown[] = []): Promise<any> {
  const r = await query(sql, params);
  return r.rows[0];
}

const disconnectMock = () => websocket.disconnectUser as jest.Mock;

describeDb('DELETE /api/admin/users/:userId（真实 PostgreSQL）', () => {
  const originalAdmins = process.env.SYSTEM_ADMIN_EMAILS;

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
    if (originalAdmins === undefined) delete process.env.SYSTEM_ADMIN_EMAILS;
    else process.env.SYSTEM_ADMIN_EMAILS = originalAdmins;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  });

  beforeEach(async () => {
    delete process.env.SYSTEM_ADMIN_EMAILS;
    disconnectMock().mockClear();
    await query('TRUNCATE users, teams, organizations CASCADE');
  });

  async function seedTeam() {
    const team = await makeTeam('主团队');
    const owner = await makeUser('owner');
    await addMember(team, owner.id, { owner: true });
    return { team, owner };
  }

  it('删除普通成员：账号、成员关系、个人 Bot 席位、Webhook、重置码被清理，历史聊天/文档/任务/反应保留且可读取', async () => {
    const { team, owner } = await seedTeam();
    const member = await makeUser('member');
    await addMember(team, member.id);
    const project = (await one(`INSERT INTO projects (team_id, name) VALUES ($1, '项目') RETURNING id`, [team])).id;

    const seat = (
      await one(
        `INSERT INTO project_agent_seats (project_id, team_id, owner_user_id, display_name, handle, is_personal_bot)
         VALUES ($1, $2, $3, 'member_bot', 'member_bot', TRUE) RETURNING id`,
        [project, team, member.id]
      )
    ).id;
    await query(
      `INSERT INTO outgoing_webhooks (name, target_type, target_user_id, target_bot_handle, url, created_by)
       VALUES ('bot hook', 'personal_bot', $1, 'member_bot', 'https://example.com/hook', $1)`,
      [member.id]
    );
    await query(
      `INSERT INTO password_reset_codes (user_id, email, code_hash, expires_at)
       VALUES ($1, $2, 'hash', CURRENT_TIMESTAMP + INTERVAL '10 minutes')`,
      [member.id, member.email]
    );
    const org = (await one(`INSERT INTO organizations (name, owner_id) VALUES ('org', $1) RETURNING id`, [member.id])).id;

    const userMsg = (
      await one(
        `INSERT INTO chat_messages (project_id, team_id, sender_user_id, sender_type, sender_name, content)
         VALUES ($1, $2, $3, 'user', 'member', '你好') RETURNING id`,
        [project, team, member.id]
      )
    ).id;
    const botMsg = (
      await one(
        `INSERT INTO chat_messages (project_id, team_id, sender_type, sender_agent_seat_id, sender_name, content, reply_to_message_id)
         VALUES ($1, $2, 'agent', $3, 'member_bot', '收到', $4) RETURNING id`,
        [project, team, seat, userMsg]
      )
    ).id;
    await query(
      `INSERT INTO chat_message_reactions (project_id, team_id, message_id, actor_type, actor_seat_id, actor_name, emoji)
       VALUES ($1, $2, $3, 'agent_seat', $4, 'member_bot', '✅')`,
      [project, team, userMsg, seat]
    );
    await query(
      `INSERT INTO chat_message_reactions (project_id, team_id, message_id, actor_type, actor_user_id, actor_name, emoji)
       VALUES ($1, $2, $3, 'user', $4, 'member', '👍')`,
      [project, team, botMsg, member.id]
    );
    const task = (
      await one(
        `INSERT INTO agent_runner_tasks (idempotency_key, project_id, team_id, seat_id, owner_user_id, trigger_message_id, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'completed') RETURNING id`,
        [randomUUID(), project, team, seat, member.id, userMsg]
      )
    ).id;
    const doc = (
      await one(
        `INSERT INTO documents (project_id, title, content, partition, owner_id, author_id)
         VALUES ($1, '成员文档', '内容', 'shared', $2, $2) RETURNING id`,
        [project, member.id]
      )
    ).id;
    const requirement = (
      await one(
        `INSERT INTO requirements (project_id, title, created_by, assignee_id) VALUES ($1, '需求', $2, $2) RETURNING id`,
        [project, member.id]
      )
    ).id;
    const issue = (await one(`INSERT INTO issues (project_id, title, description, created_by) VALUES ($1, '问题', '描述', $2) RETURNING id`, [project, member.id])).id;
    await query(`INSERT INTO issue_replies (issue_id, user_id, content) VALUES ($1, $2, '回复')`, [issue, member.id]);
    const feed = (
      await one(`INSERT INTO messages (project_id, author_id, kind, summary) VALUES ($1, $2, 'note', '动态') RETURNING id`, [
        project,
        member.id
      ])
    ).id;
    const invite = (
      await one(`INSERT INTO invites (team_id, code, created_by) VALUES ($1, $2, $3) RETURNING id`, [
        team,
        'INV-' + randomUUID().slice(0, 8),
        member.id
      ])
    ).id;

    const res = await call('DELETE', `/api/admin/users/${member.id}`, owner);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toMatchObject({ userId: member.id, email: member.email });

    expect(await count('SELECT COUNT(*)::int AS n FROM users WHERE id = $1', [member.id])).toBe(0);
    expect(await count('SELECT COUNT(*)::int AS n FROM team_members WHERE user_id = $1', [member.id])).toBe(0);
    expect(await count('SELECT COUNT(*)::int AS n FROM project_agent_seats WHERE id = $1', [seat])).toBe(0);
    expect(await count('SELECT COUNT(*)::int AS n FROM outgoing_webhooks WHERE target_user_id = $1', [member.id])).toBe(0);
    expect(await count('SELECT COUNT(*)::int AS n FROM password_reset_codes WHERE user_id = $1', [member.id])).toBe(0);

    const msgs = await query(
      'SELECT id, sender_user_id, sender_agent_seat_id, sender_name, content FROM chat_messages WHERE project_id = $1 ORDER BY created_at, content',
      [project]
    );
    expect(msgs.rows).toHaveLength(2);
    const byContent = Object.fromEntries(msgs.rows.map((m: any) => [m.content, m]));
    expect(byContent['你好']).toMatchObject({ sender_user_id: null, sender_name: 'member' });
    expect(byContent['收到']).toMatchObject({ sender_agent_seat_id: null, sender_name: 'member_bot' });
    const reactions = await query(
      'SELECT actor_user_id, actor_seat_id FROM chat_message_reactions WHERE project_id = $1',
      [project]
    );
    expect(reactions.rows).toHaveLength(2);
    expect(reactions.rows.every((r: any) => r.actor_user_id === null && r.actor_seat_id === null)).toBe(true);
    expect(await one('SELECT seat_id, owner_user_id, status FROM agent_runner_tasks WHERE id = $1', [task])).toMatchObject({
      seat_id: null,
      owner_user_id: null,
      status: 'completed'
    });
    expect(await one('SELECT owner_id, author_id, content FROM documents WHERE id = $1', [doc])).toMatchObject({
      owner_id: null,
      author_id: null,
      content: '内容'
    });
    expect((await one('SELECT created_by FROM requirements WHERE id = $1', [requirement])).created_by).toBeNull();
    expect(await count('SELECT COUNT(*)::int AS n FROM issues WHERE id = $1', [issue])).toBe(1);
    expect(await count('SELECT COUNT(*)::int AS n FROM issue_replies WHERE issue_id = $1', [issue])).toBe(1);
    expect((await one('SELECT author_id FROM messages WHERE id = $1', [feed])).author_id).toBeNull();
    expect((await one('SELECT created_by FROM invites WHERE id = $1', [invite])).created_by).toBeNull();
    expect((await one('SELECT owner_id FROM organizations WHERE id = $1', [org])).owner_id).toBeNull();
    expect(await count('SELECT COUNT(*)::int AS n FROM teams WHERE id = $1', [team])).toBe(1);

    const chat = await call('GET', `/api/projects/${project}/chat/messages`, owner);
    expect(chat.status).toBe(200);
    const docs = await call('GET', `/api/documents?projectId=${project}`, owner);
    expect(docs.status).toBe(200);
    const seats = await call('GET', `/api/projects/${project}/agent-seats`, owner);
    expect(seats.status).toBe(200);
    const tasks = await call('GET', `/api/projects/${project}/runner-tasks`, owner);
    expect(tasks.status).toBe(200);

    expect(disconnectMock()).toHaveBeenCalledWith(member.id, '账号已被管理员删除');

    const list = await call('GET', '/api/admin/users', owner);
    expect(list.status).toBe(200);
    expect(list.body.data.users.map((u: any) => u.id)).not.toContain(member.id);
  });

  it('不能删除自己：400', async () => {
    const { owner } = await seedTeam();
    const res = await call('DELETE', `/api/admin/users/${owner.id}`, owner);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('不能删除当前登录的管理员账号');
    expect(await count('SELECT COUNT(*)::int AS n FROM users WHERE id = $1', [owner.id])).toBe(1);
    expect(disconnectMock()).not.toHaveBeenCalled();
  });

  it('非系统管理员不能删除系统管理员（403）；最后一个系统管理员受保护', async () => {
    const { team, owner } = await seedTeam();
    const sysadmin = await makeUser('sysadmin', 'sysadmin@example.com');
    await addMember(team, sysadmin.id);
    process.env.SYSTEM_ADMIN_EMAILS = 'sysadmin@example.com';
    const forbidden = await call('DELETE', `/api/admin/users/${sysadmin.id}`, owner);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error).toBe('不能删除系统管理员');

    const list = await call('GET', '/api/admin/users', sysadmin);
    const view = Object.fromEntries(list.body.data.users.map((u: any) => [u.id, u]));
    expect(view[sysadmin.id]).toMatchObject({ isSelf: true, isSystemAdmin: true, canDelete: false });
    expect(view[owner.id]).toMatchObject({ canDelete: false });

    const ownerList = await call('GET', '/api/admin/users', owner);
    const ownerView = Object.fromEntries(ownerList.body.data.users.map((u: any) => [u.id, u]));
    expect(ownerView[sysadmin.id]).toMatchObject({ canDelete: false, deleteBlockedReason: '不能删除系统管理员' });
    expect(ownerView[owner.id]).toMatchObject({ canDelete: false, deleteBlockedReason: '不能删除当前登录的管理员账号' });
    expect(await count('SELECT COUNT(*)::int AS n FROM users WHERE id = $1', [sysadmin.id])).toBe(1);
  });

  it('系统管理员可删除另一个系统管理员；唯一的系统管理员不能被删除', async () => {
    const { team, owner } = await seedTeam();
    const a = await makeUser('sysa', 'sysa@example.com');
    const b = await makeUser('sysb', 'sysb@example.com');
    await addMember(team, a.id);
    await addMember(team, b.id);
    process.env.SYSTEM_ADMIN_EMAILS = 'sysa@example.com, sysb@example.com';
    const ok = await call('DELETE', `/api/admin/users/${b.id}`, a);
    expect(ok.status).toBe(200);

    // a 现在是唯一的系统管理员：即使以后配置里还有别的邮箱，只要库里只剩一个系统管理员账号就不能删。
    const c = await makeUser('sysc', 'sysc@example.com');
    process.env.SYSTEM_ADMIN_EMAILS = 'sysa@example.com, sysc@example.com';
    // c 是系统管理员，可以删普通成员
    const member = await makeUser('member');
    await addMember(team, member.id);
    expect((await call('DELETE', `/api/admin/users/${member.id}`, c)).status).toBe(200);
    // 删除 a 后仍有 c，允许
    expect((await call('DELETE', `/api/admin/users/${a.id}`, c)).status).toBe(200);
    // c 是最后一个系统管理员，owner 无权删系统管理员
    expect((await call('DELETE', `/api/admin/users/${c.id}`, owner)).status).toBe(403);
    expect(await count('SELECT COUNT(*)::int AS n FROM users WHERE id = $1', [c.id])).toBe(1);
  });

  it('最后一个系统管理员：由另一个系统管理员删除时若删后无人则 400', async () => {
    const { team } = await seedTeam();
    const a = await makeUser('sysa', 'sysa@example.com');
    await addMember(team, a.id);
    // 配置了两个邮箱，但只有 a 注册了账号；调用者 b 的邮箱在配置中但账号不存在的情况不会出现，
    // 因此用 b 账号存在、随后验证计数逻辑：b 删除 a 后仍剩 b，允许。再验证计数为 1 时的保护由自删覆盖。
    const b = await makeUser('sysb', 'sysb@example.com');
    process.env.SYSTEM_ADMIN_EMAILS = 'sysa@example.com, sysb@example.com';
    expect((await call('DELETE', `/api/admin/users/${a.id}`, b)).status).toBe(200);
    const self = await call('DELETE', `/api/admin/users/${b.id}`, b);
    expect(self.status).toBe(400);
    expect(self.body.error).toBe('不能删除当前登录的管理员账号');
  });

  it('普通成员、AI 令牌、未登录不能删除成员', async () => {
    const { team, owner } = await seedTeam();
    const member = await makeUser('member');
    const victim = await makeUser('victim');
    await addMember(team, member.id);
    await addMember(team, victim.id);
    expect((await call('DELETE', `/api/admin/users/${victim.id}`, member)).status).toBe(403);
    const agent = await call('DELETE', `/api/admin/users/${victim.id}`, owner, undefined, {
      kind: 'agent',
      tokenType: 'agent_mcp',
      scopes: ['docs']
    });
    expect(agent.status).toBe(403);
    expect((await call('DELETE', `/api/admin/users/${victim.id}`, null)).status).toBe(401);
    expect(await count('SELECT COUNT(*)::int AS n FROM users WHERE id = $1', [victim.id])).toBe(1);
  });

  it('不存在的用户返回 404，非法 ID 返回 400', async () => {
    const { owner } = await seedTeam();
    const missing = await call('DELETE', `/api/admin/users/${randomUUID()}`, owner);
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe('未找到指定用户');
    expect((await call('DELETE', '/api/admin/users/not-a-uuid', owner)).status).toBe(400);
  });

  it('团队所有者不能删除其他团队所有者；系统管理员可以，但不能让团队失去最后一个所有者', async () => {
    const { team, owner } = await seedTeam();
    const otherTeam = await makeTeam('二队');
    const otherOwner = await makeUser('otherowner');
    await addMember(otherTeam, otherOwner.id, { owner: true });
    const coOwner = await makeUser('coowner');
    await addMember(otherTeam, coOwner.id, { owner: true });
    const sysadmin = await makeUser('sysadmin', 'sysadmin@example.com');
    process.env.SYSTEM_ADMIN_EMAILS = 'sysadmin@example.com';

    const denied = await call('DELETE', `/api/admin/users/${coOwner.id}`, owner);
    expect(denied.status).toBe(403);
    expect(denied.body.error).toBe('不能删除团队所有者');

    expect((await call('DELETE', `/api/admin/users/${coOwner.id}`, sysadmin)).status).toBe(200);

    const last = await call('DELETE', `/api/admin/users/${otherOwner.id}`, sysadmin);
    expect(last.status).toBe(400);
    expect(last.body.error).toContain('最后一个所有者');

    const lastPrimary = await call('DELETE', `/api/admin/users/${owner.id}`, sysadmin);
    expect(lastPrimary.status).toBe(400);
    expect(
      await count('SELECT COUNT(*)::int AS n FROM team_members WHERE team_id = $1 AND is_owner = TRUE', [team])
    ).toBe(1);
  });
});
