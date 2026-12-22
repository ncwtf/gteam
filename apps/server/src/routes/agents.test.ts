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
const AGENT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OUTSIDER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const MEMBER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const TEAM = '11111111-1111-4111-8111-111111111111';
const PROJECT = '22222222-2222-4222-8222-222222222222';
const SESSION = '33333333-3333-4333-8333-333333333333';
const ISSUE = '44444444-4444-4444-8444-444444444444';

const token = jwt.sign({ userId: USER, email: 'owner@example.com' }, 'dev-secret-change-in-production');
const outsiderToken = jwt.sign({ userId: OUTSIDER, email: 'out@example.com' }, 'dev-secret-change-in-production');
const memberToken = jwt.sign({ userId: MEMBER, email: 'member@example.com' }, 'dev-secret-change-in-production');
const agentToken = jwt.sign({ userId: AGENT, email: 'agent-1@agents.gteam.invalid' }, 'dev-secret-change-in-production');

type Row = Record<string, any>;

const db = {
  users: [] as Row[],
  members: [] as Row[],
  teams: [] as Row[],
  projects: [] as Row[],
  sessions: [] as Row[],
  issues: [] as Row[]
};

function resetDb() {
  db.users = [
    { id: USER, email: 'owner@example.com', name: '产品同学', kind: 'human' },
    { id: AGENT, email: 'agent-1@agents.gteam.invalid', name: 'Hunter 的 AI', kind: 'agent' },
    { id: OUTSIDER, email: 'out@example.com', name: '外人', kind: 'human' },
    { id: MEMBER, email: 'member@example.com', name: '普通成员', kind: 'human' }
  ];
  db.members = [
    { team_id: TEAM, user_id: USER, role: MemberRole.Product, is_admin: true },
    { team_id: TEAM, user_id: AGENT, role: MemberRole.Other, is_admin: false },
    { team_id: TEAM, user_id: MEMBER, role: MemberRole.Frontend, is_admin: false }
  ];
  db.teams = [{ id: TEAM, name: '示例团队', created_at: new Date('2024-01-01T00:00:00.000Z') }];
  db.projects = [{ id: PROJECT, team_id: TEAM, name: '标签管理' }];
  db.sessions = [];
  db.issues = [];
}

function textOf(sql: string) {
  return sql.replace(/\s+/g, ' ').trim();
}

async function interpret(sql: string, params: any[] = []) {
  const text = textOf(sql);

  if (text.includes('FROM revoked_tokens')) return { rows: [] };
  if (text.includes('token_valid_after')) return { rows: [{ token_valid_after: null }] };

  if (text.includes('FROM teams t') && text.includes('JOIN team_members tm') && text.includes('tm.user_id = $2') && text.includes('t.id = $1')) {
    const member = db.members.find((row) => row.team_id === params[0] && row.user_id === params[1]);
    if (!member) return { rows: [] };
    return { rows: [{ team_id: member.team_id, is_admin: member.is_admin, role: member.role }] };
  }

  if (text.startsWith('SELECT id FROM teams WHERE id')) {
    const team = db.teams.find((row) => row.id === params[0]);
    return { rows: team ? [{ id: team.id }] : [] };
  }

  if (text.includes('FROM teams t') && text.includes('JOIN team_members tm') && text.includes('tm.user_id = $1')) {
    return {
      rows: db.members
        .filter((row) => row.user_id === params[0])
        .map((row) => ({ team_id: row.team_id, is_admin: row.is_admin, role: row.role }))
    };
  }

  if (text.includes('FROM team_members tm') && text.includes('JOIN users u') && text.includes("u.kind = 'agent'") && text.includes('ANY($1')) {
    const teamIds: string[] = params[0] || [];
    return {
      rows: db.members
        .filter((row) => teamIds.includes(row.team_id))
        .map((row) => {
          const user = db.users.find((item) => item.id === row.user_id);
          return { user_id: row.user_id, role: row.role, is_admin: row.is_admin, name: user?.name, kind: user?.kind };
        })
        .filter((row) => row.kind === 'agent')
        .sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh'))
    };
  }

  if (text.includes('FROM team_members tm') && text.includes('JOIN users u') && text.includes("u.kind = 'agent'") && text.includes('lower(u.name)')) {
    const member = db.members.find((row) => {
      if (row.team_id !== params[0]) return false;
      const user = db.users.find((item) => item.id === row.user_id);
      return user?.kind === 'agent' && String(user.name).toLowerCase() === String(params[1]).toLowerCase();
    });
    if (!member) return { rows: [] };
    const user = db.users.find((item) => item.id === member.user_id)!;
    if (text.includes('SELECT u.id, u.email, u.name')) {
      return { rows: [{ id: user.id, email: user.email, name: user.name }] };
    }
    if (text.includes('SELECT u.id')) return { rows: [{ id: user.id }] };
    return { rows: [{ user_id: member.user_id, role: member.role, is_admin: member.is_admin, name: user.name, kind: user.kind }] };
  }

  if (text.includes('FROM team_members tm') && text.includes('JOIN users u') && text.includes("u.kind = 'agent'") && text.includes('tm.user_id = $2')) {
    const member = db.members.find((row) => row.team_id === params[0] && row.user_id === params[1]);
    const user = db.users.find((item) => item.id === params[1]);
    if (!member || user?.kind !== 'agent') return { rows: [] };
    if (text.includes('u.email')) {
      return { rows: [{ id: user.id, email: user.email, name: user.name }] };
    }
    return { rows: [{ id: user.id }] };
  }

  if (text.startsWith('SELECT id, kind FROM users WHERE id')) {
    const user = db.users.find((row) => row.id === params[0]);
    return { rows: user ? [{ id: user.id, kind: user.kind }] : [] };
  }

  if (text.includes('FROM team_members tm') && text.includes('JOIN users u') && text.includes('tm.team_id = $1')) {
    return {
      rows: db.members
        .filter((row) => row.team_id === params[0])
        .map((row) => {
          const user = db.users.find((item) => item.id === row.user_id);
          return { user_id: row.user_id, role: row.role, is_admin: row.is_admin, name: user?.name, kind: user?.kind };
        })
        .sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh'))
    };
  }

  if (text.includes('FROM agent_sessions s')) {
    const teamIds: string[] = params[0] || [];
    return {
      rows: db.sessions
        .filter((row) => teamIds.includes(row.team_id))
        .sort((a, b) => +b.updated_at - +a.updated_at)
        .slice(0, 50)
        .map((row) => ({
          ...row,
          agent_name: db.users.find((user) => user.id === row.agent_id)?.name,
          project_name: db.projects.find((project) => project.id === row.project_id)?.name ?? null
        }))
    };
  }

  if (text.startsWith('INSERT INTO users')) {
    const row = { id: params[0], email: params[1], password_hash: params[2], name: params[3], kind: params[4] };
    db.users.push(row);
    return { rows: [row] };
  }

  if (text.startsWith('INSERT INTO team_members')) {
    const row = { team_id: params[0], user_id: params[1], role: params[2], is_admin: false };
    db.members.push(row);
    return { rows: [row] };
  }

  if (text.startsWith('UPDATE team_members SET role')) {
    const member = db.members.find((row) => row.team_id === params[1] && row.user_id === params[2]);
    if (!member) return { rows: [] };
    member.role = params[0];
    return { rows: [member] };
  }

  if (text.startsWith('INSERT INTO agent_sessions')) {
    const row = {
      id: SESSION,
      agent_id: params[0],
      team_id: params[1],
      project_id: params[2],
      status: params[3],
      summary: params[4],
      detail: params[5],
      updated_at: new Date('2026-12-07T05:00:00.000Z')
    };
    db.sessions.push(row);
    return { rows: [row] };
  }

  if (text.startsWith('SELECT id FROM agent_sessions')) {
    const rows = db.sessions
      .filter((row) => row.agent_id === params[0] && row.team_id === params[1])
      .sort((a, b) => +b.updated_at - +a.updated_at);
    return { rows: rows[0] ? [{ id: rows[0].id }] : [] };
  }

  if (text.startsWith('UPDATE agent_sessions')) {
    const byId = text.includes('WHERE id = $5 AND agent_id')
      ? db.sessions.find((row) => row.id === params[4] && row.agent_id === params[5] && row.team_id === params[6])
      : db.sessions.find((row) => row.id === params[4]);
    if (!byId) return { rows: [] };
    byId.status = params[0];
    byId.summary = params[1];
    byId.detail = params[2];
    byId.project_id = params[3];
    byId.updated_at = new Date('2026-12-07T05:10:00.000Z');
    return { rows: [byId] };
  }

  if (text.startsWith('SELECT name FROM users WHERE id')) {
    const user = db.users.find((row) => row.id === params[0]);
    return { rows: user ? [{ name: user.name }] : [] };
  }

  if (text.startsWith('SELECT name FROM projects WHERE id')) {
    const project = db.projects.find((row) => row.id === params[0]);
    return { rows: project ? [{ name: project.name }] : [] };
  }

  if (text.startsWith('SELECT id FROM projects WHERE id = $1 AND team_id')) {
    const project = db.projects.find((row) => row.id === params[0] && row.team_id === params[1]);
    return { rows: project ? [{ id: project.id }] : [] };
  }

  if (text.includes('FROM projects p') && text.includes('LEFT JOIN team_members') && text.includes('WHERE p.id = $1')) {
    const project = db.projects.find((row) => row.id === params[0]);
    if (!project) return { rows: [] };
    const member = db.members.find((row) => row.team_id === project.team_id && row.user_id === params[1]);
    return {
      rows: [{
        team_id: project.team_id,
        member_id: member?.user_id ?? null,
        is_admin: member ? member.is_admin : null,
        role: member?.role ?? null
      }]
    };
  }

  if (text.includes('FROM projects p') && text.includes('JOIN team_members tm') && text.includes('tm.user_id = $2')) {
    const project = db.projects.find((row) => row.id === params[0]);
    const member = project ? db.members.find((row) => row.team_id === project.team_id && row.user_id === params[1]) : undefined;
    if (!project || !member) return { rows: [] };
    return { rows: [{ ...project, is_admin: member.is_admin }] };
  }

  if (text.includes('FROM team_members tm') && text.includes('JOIN projects p') && text.includes('tm.user_id = $2')) {
    const project = db.projects.find((row) => row.id === params[0]);
    const member = project ? db.members.find((row) => row.team_id === project.team_id && row.user_id === params[1]) : undefined;
    return { rows: member ? [{ user_id: member.user_id }] : [] };
  }

  if (text.startsWith('SELECT team_id FROM projects WHERE id')) {
    const project = db.projects.find((row) => row.id === params[0]);
    return { rows: project ? [{ team_id: project.team_id }] : [] };
  }

  if (text.startsWith('INSERT INTO issues')) {
    const row = {
      id: ISSUE,
      project_id: params[0],
      requirement_id: params[1],
      title: params[2],
      description: params[3],
      priority: params[4],
      status: 'open',
      created_by: params[5],
      created_by_ai: params[6],
      assigned_to: params[7],
      created_at: new Date('2026-12-07T05:00:00.000Z'),
      updated_at: new Date('2026-12-07T05:00:00.000Z')
    };
    db.issues.push(row);
    return { rows: [row] };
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
  resetDb();
  mockQuery.mockReset();
  mockQuery.mockImplementation(interpret as any);
});

describe('AI 成员与代理动态', () => {
  it('未登录不能访问', async () => {
    const res = await request('GET', '/api/agents');
    expect(res.status).toBe(401);
  });

  it('列出正式 AI 成员，并带 isAgent、kind 和 mention 字段', async () => {
    const res = await request('GET', '/api/agents', undefined, token);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      expect.objectContaining({
        userId: AGENT,
        name: 'Hunter 的 AI',
        isAgent: true,
        kind: 'agent',
        mention: '@Hunter的AI',
        canBeMentioned: true,
        canBeAssigned: true,
        role: MemberRole.Other,
        isAdmin: false
      })
    ]);

    const byTeam = await request('GET', `/api/teams/${TEAM}/agents`, undefined, token);
    expect(byTeam.status).toBe(200);
    expect(byTeam.body.data[0].userId).toBe(AGENT);
  });

  it('非成员不能看团队里的 AI', async () => {
    const res = await request('GET', `/api/teams/${TEAM}/agents`, undefined, outsiderToken);
    expect(res.status).toBe(403);
  });

  it('管理员登记同名 AI 会复用已有成员', async () => {
    const created = await request('POST', '/api/agents', { name: 'Cursor', role: MemberRole.Frontend, teamId: TEAM }, token);
    expect(created.status).toBe(200);
    expect(created.body.data.isAgent).toBe(true);
    expect(created.body.data.kind).toBe('agent');
    expect(created.body.data.role).toBe(MemberRole.Frontend);
    const id = created.body.data.userId;
    expect(id).not.toBe(AGENT);

    const again = await request('POST', '/api/agents', { name: 'cursor', teamId: TEAM }, token);
    expect(again.status).toBe(200);
    expect(again.body.data.userId).toBe(id);
  });

  it('普通成员不能登记 AI', async () => {
    const res = await request('POST', '/api/agents', { name: '别人的 AI', teamId: TEAM }, memberToken);
    expect(res.status).toBe(403);
    expect(res.body.error).toContain('管理员');
  });

  it('成员列表带上 AI 标记和 @ 字段', async () => {
    const res = await request('GET', `/api/projects/${PROJECT}/members`, undefined, token);
    expect(res.status).toBe(200);
    const agent = res.body.data.find((row: { userId: string }) => row.userId === AGENT);
    const human = res.body.data.find((row: { userId: string }) => row.userId === USER);
    expect(agent).toMatchObject({ isAgent: true, kind: 'agent', mention: '@Hunter的AI' });
    expect(human).toMatchObject({ isAgent: false, kind: 'human', mention: '@产品同学' });
  });

  it('AI 只能上报自己的动态，人类不能代写', async () => {
    const forbidden = await request('POST', '/api/agents/activity', {
      agentId: AGENT,
      teamId: TEAM,
      projectId: PROJECT,
      status: 'running',
      summary: 'list_global_docs'
    }, token);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error).toContain('自己的会话');

    const asOther = await request('POST', '/api/agents/activity', {
      agentId: USER,
      teamId: TEAM,
      summary: '冒充'
    }, agentToken);
    expect(asOther.status).toBe(403);

    const posted = await request('POST', '/api/agents/activity', {
      teamId: TEAM,
      projectId: PROJECT,
      status: 'running',
      summary: 'list_global_docs'
    }, agentToken);
    expect(posted.status).toBe(200);
    expect(posted.body.data).toMatchObject({
      id: SESSION,
      agentId: AGENT,
      agentName: 'Hunter 的 AI',
      status: 'running',
      summary: 'list_global_docs',
      projectId: PROJECT,
      projectName: '标签管理'
    });

    const activity = await request('GET', '/api/agents/activity', undefined, token);
    expect(activity.status).toBe(200);
    expect(activity.body.data).toHaveLength(1);
    expect(activity.body.data[0].summary).toBe('list_global_docs');

    const sessions = await request('GET', '/api/mcp/sessions', undefined, token);
    expect(sessions.status).toBe(200);
    expect(sessions.body.data[0].id).toBe(SESSION);
  });

  it('仅管理员可为已登记 AI 签发范围令牌，普通成员/AI/外人不能', async () => {
    const minted = await request('POST', '/api/agents/token', { name: 'Hunter 的 AI', teamId: TEAM }, token);
    expect(minted.status).toBe(200);
    expect(minted.body.data.agentId).toBe(AGENT);
    expect(minted.body.data.name).toBe('Hunter 的 AI');
    expect(typeof minted.body.data.token).toBe('string');
    expect(minted.body.data.token.length).toBeGreaterThan(20);
    expect(minted.body.data.expiresIn).toBeTruthy();

    const payload = jwt.verify(minted.body.data.token, 'dev-secret-change-in-production') as {
      userId: string;
      kind?: string;
      issuedBy?: string;
      tokenType?: string;
      scopes?: string[];
    };
    expect(payload.userId).toBe(AGENT);
    expect(payload.kind).toBe('agent');
    expect(payload.issuedBy).toBe(USER);
    expect(payload.tokenType).toBe('agent_mcp');
    expect(payload.scopes).toEqual(['docs', 'activity']);

    const byMember = await request('POST', '/api/agents/token', { agentId: AGENT, teamId: TEAM }, memberToken);
    expect(byMember.status).toBe(403);
    expect(byMember.body.error).toContain('管理员');

    const asAgent = await request('POST', '/api/agents/token', { agentId: AGENT, teamId: TEAM }, agentToken);
    expect(asAgent.status).toBe(403);

    const outsider = await request('POST', '/api/agents/token', { agentId: AGENT, teamId: TEAM }, outsiderToken);
    expect(outsider.status).toBe(403);

    const missing = await request('POST', '/api/agents/token', { name: '不存在', teamId: TEAM }, token);
    expect(missing.status).toBe(404);
  });

  it('签发的 AI 令牌可上报动态，名单外接口一律 403', async () => {
    const minted = await request('POST', '/api/agents/token', { agentId: AGENT, teamId: TEAM }, token);
    expect(minted.status).toBe(200);
    const agentScoped = minted.body.data.token;

    const posted = await request('POST', '/api/agents/activity', {
      teamId: TEAM,
      projectId: PROJECT,
      status: 'running',
      summary: 'heartbeat'
    }, agentScoped);
    expect(posted.status).toBe(200);
    expect(posted.body.data.agentId).toBe(AGENT);
    expect(posted.body.data.summary).toBe('heartbeat');

    const resign = await request('POST', '/api/agents/token', { agentId: AGENT, teamId: TEAM }, agentScoped);
    expect(resign.status).toBe(403);

    const register = await request('POST', '/api/agents', { name: '黑客 AI', teamId: TEAM }, agentScoped);
    expect(register.status).toBe(403);

    const listAgents = await request('GET', '/api/agents', undefined, agentScoped);
    expect(listAgents.status).toBe(403);
    expect(listAgents.body.error).toContain('无权');

    const role = await request('PUT', '/api/auth/member-role', { role: '后端', teamId: TEAM }, agentScoped);
    expect(role.status).toBe(403);

    const issues = await request('GET', `/api/projects/${PROJECT}/requirements`, undefined, agentScoped);
    expect(issues.status).toBe(403);
  });

  it('创建问题可以直接指定负责人，包括 AI 成员', async () => {
    const res = await request('POST', '/api/issues', {
      projectId: PROJECT,
      title: '补接口',
      description: '把 assignedTo 一次带上',
      assignedTo: AGENT
    }, token);
    expect(res.status).toBe(200);
    expect(res.body.data.assignedTo).toBe(AGENT);
    expect(db.issues[0].assigned_to).toBe(AGENT);

    const bad = await request('POST', '/api/issues', {
      projectId: PROJECT,
      title: '不能分给外人',
      description: '校验成员',
      assignedTo: OUTSIDER
    }, token);
    expect(bad.status).toBe(400);
    expect(bad.body.error).toContain('负责人');
  });
});
