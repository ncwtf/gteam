import { randomUUID } from 'crypto';

import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import pool, { query, initDatabase } from '../db';
import { setupRoutes } from './index';
jest.setTimeout(30000);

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

async function call(method: string, path: string, userId: string | null, body?: unknown, agent = false) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(agent ? { 'X-GTeam-Agent': '1' } : {}),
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

describeDb('项目协作（真实 PostgreSQL）', () => {
  beforeAll(async () => {
    await initDatabase();
    const app = express();
    app.use(express.json());
    setupRoutes(app);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no port');
    base = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  });

  let owner: string, first: string, second: string, outsider: string, team: string, project: string, path: string;
  beforeEach(async () => {
    owner = await makeUser('Owner');
    first = await makeUser('First');
    second = await makeUser('Second');
    outsider = await makeUser('Outsider');
    team = await makeTeam('Collaboration');
    await addMember(team, owner, true);
    await addMember(team, first, false);
    await addMember(team, second, false);
    project = (await query("INSERT INTO projects(team_id,name) VALUES ($1,'Demo') RETURNING id", [team])).rows[0].id;
    path = '/api/projects/' + project;
  });
  afterEach(async () => {
    await query('DELETE FROM teams WHERE id=$1', [team]);
    await query('DELETE FROM users WHERE id=ANY($1::uuid[])', [[owner, first, second, outsider]]);
  });

  it('交接时仅一个成员能接手，保留历史，拒绝敏感字段和旧版本写入', async () => {
    const url = path + '/checkpoints';
    const snapshot = { title: '测试', next: '验证', evidence: 'build 102' };
    expect((await call('POST', url, owner, { snapshot: { ...snapshot, risks: 'password=example' } })).status).toBe(400);
    const created = await call('POST', url, owner, { snapshot, status: 'handoff' });
    expect(created.status).toBe(201);
    const { checkpointId, revision } = created.body.data;
    expect((await call('GET', url, outsider)).status).toBe(403);
    const results = await Promise.all([first, second].map(user =>
      call('POST', url, user, { checkpointId, revision, claim: true })));
    expect(results.map(r => r.status).sort()).toEqual([201, 409]);
    const winner = results.find(r => r.status === 201)!.body.data;
    expect(winner).toMatchObject({ ...snapshot, revision: 2, status: 'active' });
    expect((await call('POST', url, owner, { checkpointId, revision })).status).toBe(409);
    expect((await call('POST', url, owner, { checkpointId, revision: 2, claim: true })).status).toBe(403);
    expect((await call('POST', url, winner.userId, { checkpointId, revision: 2, status: 'done' })).status).toBe(201);
    expect((await call('GET', url, first)).body.data.items).toEqual([]);
    const history = await call('GET', url + '?history=true&checkpointId=' + checkpointId, second);
    expect(history.body.data.items.map((i: any) => i.revision)).toEqual([3, 2, 1]);
  });

  it('文件夹权限向下继承，单文档可覆盖，撤销后恢复继承', async () => {
    const folder = (await query(`INSERT INTO folders(project_id,name,parent_type,created_by,owner_id)
      VALUES($1,'Root','project',$2,$2) RETURNING id`, [project,owner])).rows[0].id;
    const child = (await query(`INSERT INTO folders(project_id,name,parent_type,parent_id,created_by,owner_id)
      VALUES($1,'Nested','folder',$3,$2,$2) RETURNING id`, [project,owner,folder])).rows[0].id;
    const doc = (await query(`INSERT INTO documents(project_id,title,content,partition,owner_id,parent_type,parent_id)
      VALUES($1,'Sample','','collaborative',$2,'folder',$3) RETURNING id`, [project,owner,child])).rows[0].id;
    const api = path + '/member-permissions/';
    const url = '/api/documents/' + doc;
    const grant = (permission: string) => call('PUT', api + 'document/' + doc, owner, { userId: first, permission });
    expect((await call('GET', api + 'folder/' + folder, first)).status).toBe(403);
    expect((await call('PUT', api + 'folder/' + folder, owner, { userId: outsider, permission: 'write' })).status).toBe(403);
    expect((await call('PUT', api + 'folder/' + folder, owner, { userId: first, permission: 'read' })).status).toBe(200);
    expect((await call('PUT', url, first, { content: 'denied' })).status).toBe(403);
    expect((await call('POST', path + '/folders', first, { parentType:'folder', parentId:child, name:'New' })).status).toBe(403);
    expect((await grant('write')).status).toBe(200);
    const share = (targetType: string, targetId: string) => call('POST', '/api/shares', first, {
      targetType, targetId, permission: 'write', expiresInSeconds: 3600
    });
    expect((await share('document', doc)).status).toBe(403);
    expect((await share('folder', folder)).status).toBe(403);
    expect((await call('PUT', url, first, { parentType: 'project' })).status).toBe(403);
    expect((await call('PUT', url, first, { content: 'allowed', partition: 'collaborative', parentType: 'folder', parentId: child })).status).toBe(200);
    expect((await call('PUT', url, first, { partition: 'personal' })).status).toBe(403);
    expect((await call('DELETE', url, first)).status).toBe(403);
    expect((await grant('inherit')).status).toBe(200);
    expect((await call('PUT', url, first, { content: 'denied' })).status).toBe(403);
    expect((await grant('read')).status).toBe(200);
    expect((await call('PUT', api + 'folder/' + folder, owner, { userId: first, permission: 'manage' })).status).toBe(200);
    expect((await call('DELETE', path + '/folders/' + folder, first)).status).toBe(403);
    expect((await share('folder', folder)).status).toBe(403);
    expect((await grant('manage')).status).toBe(200);
    expect((await call('DELETE', url, first)).status).toBe(200);
    expect((await query('SELECT * FROM resource_permissions WHERE resource_id=$1',[doc])).rowCount).toBe(0);
  });

  it('多人群聊只派发给主动开启的唯一默认 Bot，MCP 消息不触发，退组自动取消', async () => {
    const url = path + '/agent-seats';
    const enable = (user: string) => call('PUT', url + '/me/default', user, { enabled: true });
    const send = (agent = false) => call('POST', path + '/chat/messages', owner, { content: '当前项目进展如何' }, agent);
    const tasks = () => query('SELECT owner_user_id FROM agent_runner_tasks WHERE project_id=$1',[project]);
    expect((await call('GET', url, owner)).status).toBe(200);
    expect((await send()).status).toBeLessThan(300);
    expect((await tasks()).rowCount).toBe(0);
    expect((await enable(first)).status).toBe(200);
    expect((await enable(second)).status).toBe(409);
    expect((await send()).status).toBeLessThan(300);
    expect((await send(true)).status).toBeLessThan(300);
    expect((await tasks()).rows).toEqual([{ owner_user_id: first }]);
    await query('DELETE FROM team_members WHERE team_id=$1 AND user_id=$2', [team,first]);
    expect((await enable(second)).status).toBe(200);
  });
});
