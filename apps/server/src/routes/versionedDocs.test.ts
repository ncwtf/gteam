import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import { WSEventType } from '@gteam/shared';
import { query, getClient } from '../db';
import { broadcastEvent, pushToUsers } from '../websocket';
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
const mockBroadcast = broadcastEvent as jest.MockedFunction<typeof broadcastEvent>;
const mockPush = pushToUsers as jest.MockedFunction<typeof pushToUsers>;

const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const BACKEND = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const OUTSIDER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TEAM = '22222222-2222-4222-8222-222222222222';
const PROJECT = '11111111-1111-4111-8111-111111111111';
const MISSING = '99999999-9999-4999-8999-999999999999';

const token = jwt.sign({ userId: USER, email: 'owner@example.com' }, 'dev-secret-change-in-production');
const otherToken = jwt.sign({ userId: OTHER, email: 'other@example.com' }, 'dev-secret-change-in-production');
const backendToken = jwt.sign({ userId: BACKEND, email: 'backend@example.com' }, 'dev-secret-change-in-production');
const outsiderToken = jwt.sign({ userId: OUTSIDER, email: 'out@example.com' }, 'dev-secret-change-in-production');

type Row = Record<string, any>;

const db = {
  projects: [] as Row[],
  members: [] as Row[],
  requirements: [] as Row[],
  repos: [] as Row[],
  documents: [] as Row[],
  versions: [] as Row[],
  todos: [] as Row[],
  users: [] as Row[],
  subscriptions: [] as Row[],
  messages: [] as Row[],
  notifications: [] as Row[]
};

function resetDb() {
  db.projects = [{ id: PROJECT, team_id: TEAM, name: '苏商E家' }];
  db.members = [
    { team_id: TEAM, user_id: USER, is_admin: true, role: '产品' },
    { team_id: TEAM, user_id: OTHER, is_admin: false, role: 'UI' },
    { team_id: TEAM, user_id: BACKEND, is_admin: false, role: '后端' }
  ];
  db.requirements = [];
  db.repos = [];
  db.documents = [];
  db.versions = [];
  db.todos = [];
  db.users = [
    { id: USER, name: '产品同学', email: 'owner@example.com' },
    { id: OTHER, name: '界面同学', email: 'other@example.com' },
    { id: BACKEND, name: '后端同学', email: 'backend@example.com' },
    { id: OUTSIDER, name: '外人', email: 'out@example.com' }
  ];
  db.subscriptions = [];
  db.messages = [];
  db.notifications = [];
}

function withAuthor(row: Row, text: string): Row {
  if (!text.includes('JOIN users') || !text.includes('author_email')) return row;
  const user = db.users.find((item) => item.id === row.author_id);
  return {
    ...row,
    author_name: user?.name ?? null,
    author_email: user?.email ?? null
  };
}

function insertVersion(text: string, params: any[] = []) {
  const drafting = text.includes("'drafting'");
  const completed = text.includes("'completed'");
  const version = text.includes(', 1,') ? 1 : params[1];
  const summary = text.includes(', 1,') ? params[1] : params[2];
  const body = text.includes(', 1,') ? params[2] : params[3];
  const unverified = completed ? params[4] : null;
  const needs = completed ? params[5] : null;
  const status = completed ? 'completed' : drafting ? 'drafting' : params[2];
  if (status === 'drafting' && db.versions.some((row) => row.document_id === params[0] && row.status === 'drafting')) {
    const error: any = new Error('duplicate draft');
    error.code = '23505';
    throw error;
  }
  const row = {
    id: randomUUID(),
    document_id: params[0],
    version,
    status,
    summary,
    body,
    unverified,
    needs_confirmation: needs,
    created_at: new Date(),
    updated_at: new Date()
  };
  db.versions.push(row);
  return row;
}

async function interpret(sql: string, params: any[] = []) {
  const text = sql.replace(/\s+/g, ' ').trim();
  if (text.includes('revoked_tokens')) return { rows: [] };
  if (String(text).includes('token_valid_after')) return { rows: [{ token_valid_after: null }] };
  if (/^(BEGIN|COMMIT|ROLLBACK)/i.test(text)) return { rows: [] };

  if (text.startsWith('SELECT id, name, team_id FROM projects WHERE id')) {
    const project = db.projects.find((row) => row.id === params[0]);
    return { rows: project ? [project] : [] };
  }
  if (text.startsWith('SELECT name FROM users WHERE id')) {
    const user = db.users.find((row) => row.id === params[0]);
    return { rows: user ? [{ name: user.name }] : [] };
  }
  if (text.startsWith('SELECT title FROM requirements WHERE id')) {
    const requirement = db.requirements.find((row) => row.id === params[0]);
    return { rows: requirement ? [{ title: requirement.title }] : [] };
  }
  if (text.startsWith('INSERT INTO messages')) {
    const row = {
      id: randomUUID(),
      project_id: params[0],
      author_id: params[1],
      kind: text.includes("'note'") ? 'note' : 'publish',
      requirement_id: params[2],
      document_version_id: text.includes("'note'") ? null : params[3],
      summary: text.includes("'note'") ? params[3] : params[4],
      created_at: new Date()
    };
    db.messages.push(row);
    return { rows: [row] };
  }
  if (text.startsWith('SELECT * FROM subscriptions WHERE project_id = $1 AND subscriber_id')) {
    return {
      rows: db.subscriptions.filter((row) => row.project_id === params[0] && row.subscriber_id === params[1])
    };
  }
  if (text.startsWith('SELECT * FROM subscriptions WHERE project_id')) {
    return { rows: db.subscriptions.filter((row) => row.project_id === params[0]) };
  }
  if (text.startsWith('INSERT INTO subscriptions')) {
    const row = {
      id: randomUUID(),
      project_id: params[0],
      subscriber_id: params[1],
      target_user_id: params[2],
      target_role: params[3],
      requirement_id: params[4],
      created_at: new Date()
    };
    db.subscriptions.push(row);
    return { rows: [row] };
  }
  if (text.startsWith('DELETE FROM subscriptions')) {
    const index = db.subscriptions.findIndex((row) => row.id === params[0] && row.subscriber_id === params[1]);
    if (index < 0) return { rows: [] };
    const [row] = db.subscriptions.splice(index, 1);
    return { rows: [{ id: row.id }] };
  }
  if (text.startsWith('INSERT INTO notifications')) {
    const row = {
      id: randomUUID(),
      message_id: params[0],
      user_id: params[1],
      read_at: null
    };
    db.notifications.push(row);
    return { rows: [{ id: row.id }] };
  }
  if (text.startsWith('UPDATE notifications')) {
    const row = db.notifications.find((item) => item.id === params[0] && item.user_id === params[1]);
    if (!row) return { rows: [] };
    row.read_at = new Date();
    return { rows: [{ ...row }] };
  }
  if (text.includes('FROM notifications n')) {
    const rows = db.notifications
      .filter((row) => !params[0] || row.user_id === params[0] || row.id === params[0])
      .map((row) => {
        const message = db.messages.find((item) => item.id === row.message_id);
        const project = db.projects.find((item) => item.id === message?.project_id);
        const author = db.users.find((item) => item.id === message?.author_id);
        const member = db.members.find((item) => item.user_id === message?.author_id && item.team_id === project?.team_id);
        const requirement = db.requirements.find((item) => item.id === message?.requirement_id);
        const version = db.versions.find((item) => item.id === message?.document_version_id);
        const document = version ? db.documents.find((item) => item.id === version.document_id) : undefined;
        return {
          id: row.id,
          user_id: row.user_id,
          read_at: row.read_at,
          project_id: message?.project_id,
          author_id: message?.author_id,
          kind: message?.kind,
          requirement_id: message?.requirement_id,
          document_version_id: message?.document_version_id,
          summary: message?.summary,
          created_at: message?.created_at,
          project_name: project?.name,
          author_name: author?.name,
          author_role: member?.role ?? null,
          requirement_title: requirement?.title ?? null,
          stage: document?.stage ?? null,
          version_number: version?.version ?? null
        };
      })
      .filter((row) => text.includes('WHERE n.id = $1') ? row.id === params[0] : row.user_id === params[0]);
    return { rows };
  }
  if (text.includes('FROM team_members tm') && text.includes('JOIN users')) {
    return {
      rows: db.members
        .filter((row) => row.team_id === params[0])
        .map((row) => ({
          user_id: row.user_id,
          role: row.role,
          is_admin: row.is_admin,
          name: db.users.find((user) => user.id === row.user_id)?.name ?? ''
        }))
    };
  }

  if (text.includes('FROM projects p') && text.includes('LEFT JOIN team_members')) {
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

  if (text.includes('FROM team_members WHERE team_id')) {
    const member = db.members.find((row) => row.team_id === params[0] && row.user_id === params[1]);
    return { rows: member ? [member] : [] };
  }

  if (text.startsWith('SELECT * FROM project_repos')) {
    const rows = db.repos
      .filter((row) => row.project_id === params[0])
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    return { rows };
  }
  if (text.startsWith('INSERT INTO project_repos')) {
    const row = {
      id: randomUUID(),
      project_id: params[0],
      name: params[1],
      git_url: params[2],
      created_at: new Date()
    };
    db.repos.push(row);
    return { rows: [row] };
  }

  if (text.startsWith('INSERT INTO requirements')) {
    const row = {
      id: randomUUID(),
      project_id: params[0],
      title: params[1],
      description: params[2] ?? '',
      stages: JSON.parse(params[3]),
      created_by: params[4],
      git_branch: null,
      status: 'pending',
      created_at: new Date(),
      updated_at: new Date()
    };
    db.requirements.push(row);
    return { rows: [row] };
  }
  if (text.startsWith('SELECT * FROM requirements WHERE project_id')) {
    return { rows: db.requirements.filter((row) => row.project_id === params[0]) };
  }
  if (text.startsWith('SELECT id FROM requirements')) {
    return { rows: db.requirements.filter((row) => row.id === params[0] && row.project_id === params[1]).map((row) => ({ id: row.id })) };
  }
  if (text.startsWith('SELECT stages FROM requirements WHERE id')) {
    const row = db.requirements.find((item) => item.id === params[0]);
    return { rows: row ? [{ stages: row.stages }] : [] };
  }
  if (text.startsWith('SELECT * FROM requirements WHERE id')) {
    return { rows: db.requirements.filter((row) => row.id === params[0] && row.project_id === params[1]) };
  }
  if (text.startsWith('UPDATE requirements')) {
    const row = db.requirements.find((item) => item.id === params[3] && item.project_id === params[4]);
    if (!row) return { rows: [] };
    row.title = params[0];
    row.description = params[1];
    row.stages = JSON.parse(params[2]);
    row.updated_at = new Date();
    return { rows: [row] };
  }

  if (text.includes('SELECT v.id') && text.includes("v.status = 'completed'")) {
    const hit = db.documents.some((doc) => (
      doc.requirement_id === params[0]
      && doc.stage === params[1]
      && db.versions.some((version) => version.document_id === doc.id && version.status === 'completed')
    ));
    return { rows: hit ? [{ id: 'completed' }] : [] };
  }
  if (text.includes('SELECT DISTINCT d.stage')) {
    const blocked = new Set<string>();
    for (const doc of db.documents) {
      if (doc.requirement_id !== params[0] || !params[1].includes(doc.stage)) continue;
      const published = db.versions.some((version) => (
        version.document_id === doc.id && (version.status === 'completed' || version.status === 'superseded')
      ));
      if (published) blocked.add(doc.stage);
    }
    return { rows: [...blocked].map((stage) => ({ stage })) };
  }
  if (text.startsWith('UPDATE documents SET stage')) {
    for (const doc of db.documents) {
      if (doc.requirement_id === params[1] && doc.stage === params[2]) doc.stage = params[0];
    }
    return { rows: [] };
  }

  if (text.includes('requirement_id IS NULL') && text.includes('stage IS NULL') && !text.includes('requirement_id = $2')) {
    return {
      rows: db.documents
        .filter((row) => (
          row.project_id === params[0] && row.author_id && row.requirement_id == null && row.stage == null
        ))
        .map((row) => withAuthor(row, text))
    };
  }
  if (text.includes('author_id IS NOT NULL') && text.includes('d.project_id = $1') && !text.includes('requirement_id')) {
    return {
      rows: db.documents
        .filter((row) => row.project_id === params[0] && row.author_id)
        .map((row) => withAuthor(row, text))
    };
  }
  if (text.includes('author_id IS NOT NULL') && text.includes('requirement_id = $2')) {
    return {
      rows: db.documents
        .filter((row) => (
          row.project_id === params[0]
          && row.author_id
          && row.requirement_id === params[1]
          && (params[2] == null || row.stage === params[2])
        ))
        .map((row) => withAuthor(row, text))
    };
  }
  if (text.includes('document_id = ANY')) {
    const ids = new Set(params[0] as string[]);
    return {
      rows: db.versions
        .filter((row) => ids.has(row.document_id))
        .sort((a, b) => a.version - b.version)
    };
  }

  if (text.startsWith('SELECT id FROM documents WHERE id')) {
    return { rows: db.documents.filter((row) => row.id === params[0] && row.author_id).map((row) => ({ id: row.id })) };
  }
  if (
    text.includes('JOIN users')
    && text.includes('d.id = $1')
    && text.includes('author_id IS NOT NULL')
    && !text.includes('INSERT INTO documents')
  ) {
    return {
      rows: db.documents
        .filter((row) => row.id === params[0] && row.author_id)
        .map((row) => withAuthor(row, text))
    };
  }
  if (text.includes('INSERT INTO documents')) {
    const row = {
      id: randomUUID(),
      project_id: params[0],
      title: params[1],
      content: null,
      partition: null,
      owner_id: params[2],
      author_id: params[2],
      requirement_id: params[3],
      stage: params[4],
      role: params[5],
      created_at: new Date(),
      updated_at: new Date()
    };
    db.documents.push(row);
    return { rows: [withAuthor(row, text)] };
  }
  if (text.startsWith('UPDATE documents SET title')) {
    const row = db.documents.find((item) => item.id === params[1]);
    if (row) row.title = params[0];
    return { rows: row ? [row] : [] };
  }
  if (text.startsWith('UPDATE documents SET updated_at')) {
    return { rows: [] };
  }
  if (text.includes('FROM documents d') && text.includes('JOIN projects')) {
    const doc = db.documents.find((row) => row.id === params[0]);
    if (!doc) return { rows: [] };
    const project = db.projects.find((row) => row.id === doc.project_id);
    return { rows: [{ ...doc, team_id: project?.team_id }] };
  }
  if (text.includes('SELECT * FROM documents d WHERE d.id')) {
    const doc = db.documents.find((row) => row.id === params[0]);
    return { rows: doc ? [doc] : [] };
  }
  if (text.startsWith('UPDATE documents SET')) {
    const row = db.documents.find((item) => item.id === params[params.length - 1]);
    return { rows: row ? [{ ...row, content: params[0] }] : [] };
  }

  if (text.startsWith('SELECT * FROM document_versions WHERE document_id = $1')) {
    return {
      rows: db.versions
        .filter((row) => row.document_id === params[0])
        .sort((a, b) => a.version - b.version)
    };
  }
  if (text.startsWith('INSERT INTO document_versions')) {
    return { rows: [insertVersion(text, params)] };
  }
  if (text.startsWith('UPDATE document_versions') && text.includes("status = 'abandoned'")) {
    const cutoff = new Date(String(params[0]));
    for (const row of db.versions) {
      if (row.status === 'drafting' && new Date(row.updated_at).getTime() < cutoff.getTime()) {
        row.status = 'abandoned';
        row.updated_at = new Date();
      }
    }
    return { rows: [] };
  }
  if (text.startsWith('UPDATE document_versions') && text.includes("status = 'drafting'")) {
    const row = db.versions.find((item) => item.id === params[4] && item.status === 'drafting');
    if (!row) return { rows: [] };
    row.summary = params[0];
    row.body = params[1];
    row.unverified = params[2];
    row.needs_confirmation = params[3];
    row.updated_at = new Date();
    return { rows: [{ ...row }] };
  }
  if (text.startsWith('INSERT INTO stage_todos')) {
    const row = {
      id: randomUUID(),
      requirement_id: params[0],
      stage: params[1],
      role: params[2],
      source_version_id: params[3],
      status: 'open',
      created_at: new Date(),
      updated_at: new Date()
    };
    db.todos.push(row);
    return { rows: [row] };
  }
  if (text.startsWith('UPDATE stage_todos') && text.includes("status = 'done'")) {
    for (const row of db.todos) {
      if (row.requirement_id === params[0] && row.stage === params[1] && row.status === 'open') {
        row.status = 'done';
        row.updated_at = new Date();
      }
    }
    return { rows: [] };
  }
  if (text.startsWith('UPDATE stage_todos') && text.includes('SET stage')) {
    for (const row of db.todos) {
      if (row.requirement_id === params[2] && row.stage === params[3]) {
        row.stage = params[0];
        row.role = params[1];
        row.updated_at = new Date();
      }
    }
    return { rows: [] };
  }
  if (text.startsWith('UPDATE stage_todos') && text.includes('SET role')) {
    for (const row of db.todos) {
      if (row.requirement_id === params[1] && row.stage === params[2]) {
        row.role = params[0];
        row.updated_at = new Date();
      }
    }
    return { rows: [] };
  }
  if (text.startsWith('DELETE FROM stage_todos')) {
    db.todos = db.todos.filter((row) => !(
      row.requirement_id === params[0] && row.stage === params[1] && row.status === 'open'
    ));
    return { rows: [] };
  }
  if (text.includes('FROM stage_todos t')) {
    const rows = db.todos
      .map((row, index) => ({ row, index }))
      .filter(({ row }) => row.status === 'open' && row.role === params[1])
      .filter(({ row }) => {
        const requirement = db.requirements.find((item) => item.id === row.requirement_id);
        return requirement && requirement.project_id === params[0];
      })
      .sort((a, b) => a.row.created_at - b.row.created_at || a.index - b.index)
      .map(({ row }) => {
        const requirement = db.requirements.find((item) => item.id === row.requirement_id);
        const version = db.versions.find((item) => item.id === row.source_version_id);
        const document = version ? db.documents.find((item) => item.id === version.document_id) : undefined;
        return {
          ...row,
          requirement_title: requirement?.title ?? '',
          source_version_number: version?.version ?? null,
          source_summary: version?.summary ?? null,
          source_status: version?.status ?? null,
          source_document_id: version?.document_id ?? null,
          source_document_title: document?.title ?? ''
        };
      });
    return { rows };
  }

  if (text.startsWith('UPDATE document_versions') && text.includes("status = 'superseded'")) {
    for (const row of db.versions) {
      if (row.document_id === params[0] && row.status === 'completed') {
        row.status = 'superseded';
        row.updated_at = new Date();
      }
    }
    return { rows: [] };
  }

  if (text.includes('folders') || text.includes('parent_stage')) return { rows: [] };

  throw new Error(`未模拟的 SQL: ${text}`);
}

async function call(method: string, path: string, body?: unknown, auth?: string) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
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
          let parsed: any = {};
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch {
            parsed = { raw: text };
          }
          resolve({ status: res.statusCode || 0, body: parsed });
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
  mockBroadcast.mockClear();
  mockPush.mockClear();
  mockQuery.mockImplementation(interpret as any);
  (getClient as jest.Mock).mockImplementation(async () => ({
    query: interpret,
    release() {}
  }));
});

const publishFields = {
  unverified: '没有跑端到端',
  needsConfirmation: '请确认接口字段'
};

function publishBody(extra: Record<string, unknown> = {}) {
  return { ...publishFields, ...extra };
}

async function createRequirement(stages?: unknown) {
  return call('POST', `/api/projects/${PROJECT}/requirements`, {
    title: '现代企业制度',
    description: '一次要做完的事情',
    ...(stages === undefined ? {} : { stages })
  }, token);
}

describe('项目组 Git 登记、需求阶段和发布版本', () => {
  it('无效令牌返回 401', async () => {
    const res = await call('GET', `/api/projects/${PROJECT}/repos`, undefined, 'not-a-token');
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ success: false, error: '令牌无效' });
  });

  it('非成员 403，项目组不存在 404', async () => {
    const denied = await call('GET', `/api/projects/${PROJECT}/repos`, undefined, outsiderToken);
    expect(denied.status).toBe(403);
    expect(denied.body.error).toBe('不是该项目组成员');

    const missing = await call('GET', `/api/projects/${MISSING}/repos`, undefined, token);
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe('项目组不存在');
  });

  it('只登记仓库名称和地址', async () => {
    const missing = await call('POST', `/api/projects/${PROJECT}/repos`, { name: '前端' }, token);
    expect(missing.status).toBe(400);

    const created = await call('POST', `/api/projects/${PROJECT}/repos`, {
      name: '前端仓库',
      gitUrl: 'https://example.com/web.git'
    }, token);
    expect(created.status).toBe(200);
    expect(created.body.data).toMatchObject({
      projectId: PROJECT,
      name: '前端仓库',
      gitUrl: 'https://example.com/web.git'
    });

    const listed = await call('GET', `/api/projects/${PROJECT}/repos`, undefined, token);
    expect(listed.body.data).toHaveLength(1);
    expect(listed.body.data[0].gitUrl).toBe('https://example.com/web.git');
  });

  it('新建需求带上默认的四段对象，并拒绝字符串数组', async () => {
    const created = await createRequirement();
    expect(created.status).toBe(200);
    expect(created.body.data.stages).toEqual([
      { name: '产品原型', role: '产品' },
      { name: 'UI设计', role: 'UI' },
      { name: '后端接口', role: '后端' },
      { name: '前端开发', role: '前端' }
    ]);

    const strings = await createRequirement(['产品原型', 'UI设计']);
    expect(strings.status).toBe(400);
    expect(strings.body.error).toContain('名称和角色');
  });

  it('发布新建已完成版本，旧的已完成改为被替换，默认列表不返回草稿', async () => {
    const requirement = await createRequirement();
    const requirementId = requirement.body.data.id as string;

    const draft = await call('POST', '/api/docs', {
      projectId: PROJECT,
      requirementId,
      stage: '产品原型',
      title: '原型说明'
    }, token);
    expect(draft.status).toBe(200);
    expect(draft.body.data.draft.status).toBe('drafting');
    expect(draft.body.data.draft.version).toBe(1);
    expect(draft.body.data.version).toBeNull();
    expect(String(draft.body.data.draft.body)).toContain('没验证什么');
    const documentId = draft.body.data.id as string;

    const forbidden = await call('POST', `/api/docs/${documentId}/publish`, { summary: '别人发布' }, otherToken);
    expect(forbidden.status).toBe(403);
    expect(db.versions.some((row) => row.status === 'completed')).toBe(false);

    const hidden = await call(
      'GET',
      `/api/projects/${PROJECT}/docs?scope=requirement&requirementId=${requirementId}`,
      undefined,
      token
    );
    expect(hidden.status).toBe(200);
    expect(hidden.body.data).toEqual([]);

    const published = await call('POST', `/api/docs/${documentId}/publish`, publishBody({
      summary: '第一版'
    }), token);
    expect(published.status).toBe(200);
    expect(published.body.data.version).toMatchObject({
      version: 2,
      status: 'completed',
      summary: '第一版',
      unverified: '没有跑端到端',
      needsConfirmation: '请确认接口字段'
    });
    expect(db.versions.find((row) => row.version === 1)?.status).toBe('drafting');
    expect(db.versions.filter((row) => row.status === 'completed')).toHaveLength(1);

    const again = await call('POST', `/api/docs/${documentId}/publish`, publishBody(), token);
    expect(again.status).toBe(200);
    expect(again.body.data.version.version).toBe(3);
    expect(again.body.data.version.status).toBe('completed');
    expect(db.versions.find((row) => row.version === 2)?.status).toBe('superseded');
    expect(db.versions.find((row) => row.version === 1)?.status).toBe('drafting');

    const reading = await call(
      'GET',
      `/api/projects/${PROJECT}/docs?scope=requirement&requirementId=${requirementId}&stage=${encodeURIComponent('产品原型')}`,
      undefined,
      otherToken
    );
    expect(reading.body.data).toHaveLength(1);
    expect(reading.body.data[0].version).toMatchObject({ version: 3, status: 'completed' });
    expect(reading.body.data[0].draft).toBeUndefined();

    const withFlag = await call(
      'GET',
      `/api/projects/${PROJECT}/docs?scope=requirement&requirementId=${requirementId}&includeDrafts=1`,
      undefined,
      otherToken
    );
    expect(withFlag.body.data[0].draft).toBeUndefined();

    const authorFlag = await call(
      'GET',
      `/api/projects/${PROJECT}/docs?scope=requirement&requirementId=${requirementId}&includeDrafts=1`,
      undefined,
      token
    );
    expect(authorFlag.body.data[0].draft.status).toBe('drafting');
    expect(authorFlag.body.data[0].version.status).toBe('completed');

    const latest = await call('GET', `/api/docs/${documentId}`, undefined, otherToken);
    expect(latest.body.data.version.version).toBe(3);
    expect(latest.body.data.draft).toBeUndefined();

    const old = await call('GET', `/api/docs/${documentId}?version=2`, undefined, otherToken);
    expect(old.body.data.version).toMatchObject({ version: 2, status: 'superseded' });

    const draftVersion = await call('GET', `/api/docs/${documentId}?version=1`, undefined, otherToken);
    expect(draftVersion.status).toBe(404);

    const duplicate = await call('POST', '/api/docs', { documentId, projectId: PROJECT }, token);
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error).toBe('该文档已有草稿');
  });

  it('旧文档接口不能把未发布修改写成已完成版本', async () => {
    const requirement = await createRequirement();
    const draft = await call('POST', '/api/docs', {
      projectId: PROJECT,
      requirementId: requirement.body.data.id,
      stage: 'UI设计',
      title: '界面'
    }, token);
    const documentId = draft.body.data.id as string;
    const before = db.versions.map((row) => ({ version: row.version, status: row.status }));

    const legacy = await call('PUT', `/api/documents/${documentId}`, { content: '直接改正文' }, token);
    expect(legacy.status).toBe(404);
    expect(db.versions.map((row) => ({ version: row.version, status: row.status }))).toEqual(before);
    expect(db.versions.some((row) => row.status === 'completed')).toBe(false);
  });

  it('已有已完成文档的阶段不能删除，改名会跟着文档走', async () => {
    const requirement = await createRequirement();
    const requirementId = requirement.body.data.id as string;
    const draft = await call('POST', '/api/docs', {
      projectId: PROJECT,
      requirementId,
      stage: '产品原型',
      title: '原型'
    }, token);
    await call('POST', `/api/docs/${draft.body.data.id}/publish`, publishBody({ unverified: '已经看过主路径' }), token);

    const removed = await call('PUT', `/api/projects/${PROJECT}/requirements/${requirementId}`, {
      stages: [
        { name: 'UI设计', role: 'UI' },
        { name: '后端接口', role: '后端' },
        { name: '前端开发', role: '前端' }
      ]
    }, token);
    expect(removed.status).toBe(409);
    expect(removed.body.error).toContain('产品原型');

    const renamed = await call('PUT', `/api/projects/${PROJECT}/requirements/${requirementId}`, {
      stages: [
        { name: '产品方案', role: '产品', previousName: '产品原型' },
        { name: 'UI设计', role: 'UI' },
        { name: '后端接口', role: '后端' },
        { name: '前端开发', role: '前端' }
      ]
    }, token);
    expect(renamed.status).toBe(200);
    expect(renamed.body.data.stages[0]).toEqual({ name: '产品方案', role: '产品' });
    expect(db.documents[0].stage).toBe('产品方案');
  });

  it('全局文档不挂需求和阶段', async () => {
    const created = await call('POST', '/api/docs', {
      projectId: PROJECT,
      title: '术语'
    }, token);
    expect(created.status).toBe(200);
    expect(created.body.data.requirementId).toBeNull();
    expect(created.body.data.stage).toBeNull();
    await call('POST', `/api/docs/${created.body.data.id}/publish`, publishBody({ summary: '术语表' }), token);

    const docs = await call('GET', `/api/projects/${PROJECT}/docs?scope=global`, undefined, token);
    expect(docs.body.data).toHaveLength(1);
    expect(docs.body.data[0].version.status).toBe('completed');
    expect(docs.body.data[0].draft).toBeUndefined();
  });

  it('发布后为下一阶段写入待办，本阶段发布后标成完成', async () => {
    const requirement = await createRequirement();
    const requirementId = requirement.body.data.id as string;

    const before = await call('GET', `/api/projects/${PROJECT}/todos`, undefined, otherToken);
    expect(before.status).toBe(200);
    expect(before.body.data).toEqual([]);

    const draft = await call('POST', '/api/docs', {
      projectId: PROJECT,
      requirementId,
      stage: '产品原型',
      title: '原型说明'
    }, token);
    const published = await call('POST', `/api/docs/${draft.body.data.id}/publish`, publishBody({
      summary: '第一版'
    }), token);
    expect(published.status).toBe(200);
    const source = published.body.data.version;

    const productTodos = await call('GET', `/api/projects/${PROJECT}/todos`, undefined, token);
    expect(productTodos.body.data).toEqual([]);

    const uiTodos = await call('GET', `/api/projects/${PROJECT}/todos`, undefined, otherToken);
    expect(uiTodos.body.data).toHaveLength(1);
    expect(uiTodos.body.data[0]).toMatchObject({
      requirementId,
      requirementTitle: '现代企业制度',
      stage: 'UI设计',
      role: 'UI',
      status: 'open',
      sourceVersionId: source.id,
      sourceDocumentId: draft.body.data.id,
      sourceDocumentTitle: '原型说明',
      sourceVersion: source.version,
      sourceSummary: '第一版',
      sourceStatus: 'completed'
    });
    expect(db.todos.some((row) => row.stage === '产品原型')).toBe(false);

    const outsider = await call('GET', `/api/projects/${PROJECT}/todos`, undefined, outsiderToken);
    expect(outsider.status).toBe(403);
    const missing = await call('GET', `/api/projects/${MISSING}/todos`, undefined, token);
    expect(missing.status).toBe(404);

    const globalDraft = await call('POST', '/api/docs', { projectId: PROJECT, title: '术语' }, token);
    const globalPublished = await call('POST', `/api/docs/${globalDraft.body.data.id}/publish`, publishBody({
      summary: '术语表'
    }), token);
    expect(globalPublished.status).toBe(200);
    expect(db.todos).toHaveLength(1);

    const uiDraft = await call('POST', '/api/docs', {
      projectId: PROJECT,
      requirementId,
      stage: 'UI设计',
      title: '界面'
    }, token);
    const uiPublished = await call('POST', `/api/docs/${uiDraft.body.data.id}/publish`, publishBody({
      summary: '界面第一版'
    }), token);
    expect(uiPublished.status).toBe(200);
    expect(db.todos.find((row) => row.stage === 'UI设计')?.status).toBe('done');
    const uiAfter = await call('GET', `/api/projects/${PROJECT}/todos`, undefined, otherToken);
    expect(uiAfter.body.data).toEqual([]);
    const backendTodos = await call('GET', `/api/projects/${PROJECT}/todos`, undefined, backendToken);
    expect(backendTodos.body.data).toHaveLength(1);
    expect(backendTodos.body.data[0]).toMatchObject({
      stage: '后端接口',
      role: '后端',
      status: 'open',
      sourceVersionId: uiPublished.body.data.version.id,
      sourceDocumentTitle: '界面',
      sourceSummary: '界面第一版'
    });
  });

  it('上一阶段没有已完成版本时，不为这一阶段产生待办', async () => {
    const requirement = await createRequirement();
    const requirementId = requirement.body.data.id as string;
    const draft = await call('POST', '/api/docs', {
      projectId: PROJECT,
      requirementId,
      stage: 'UI设计',
      title: '先做界面'
    }, token);
    const published = await call('POST', `/api/docs/${draft.body.data.id}/publish`, publishBody({ summary: '界面' }), token);
    expect(published.status).toBe(200);
    expect(db.todos.some((row) => row.stage === 'UI设计')).toBe(false);
    expect(db.todos).toHaveLength(1);
    expect(db.todos[0]).toMatchObject({ stage: '后端接口', role: '后端', status: 'open' });
    const uiTodos = await call('GET', `/api/projects/${PROJECT}/todos`, undefined, otherToken);
    expect(uiTodos.body.data).toEqual([]);
  });

  it('阶段改名后待办跟着角色走，删掉阶段会清掉未完成待办', async () => {
    const requirement = await createRequirement();
    const requirementId = requirement.body.data.id as string;
    const draft = await call('POST', '/api/docs', {
      projectId: PROJECT,
      requirementId,
      stage: '产品原型',
      title: '原型'
    }, token);
    await call('POST', `/api/docs/${draft.body.data.id}/publish`, publishBody({ summary: '原型' }), token);
    expect(db.todos[0].stage).toBe('UI设计');

    const renamed = await call('PUT', `/api/projects/${PROJECT}/requirements/${requirementId}`, {
      stages: [
        { name: '产品原型', role: '产品' },
        { name: '界面', role: '交互', previousName: 'UI设计' },
        { name: '后端接口', role: '后端' },
        { name: '前端开发', role: '前端' }
      ]
    }, token);
    expect(renamed.status).toBe(200);
    expect(db.todos[0]).toMatchObject({ stage: '界面', role: '交互', status: 'open' });
    const uiTodos = await call('GET', `/api/projects/${PROJECT}/todos`, undefined, otherToken);
    expect(uiTodos.body.data).toEqual([]);

    const removed = await call('PUT', `/api/projects/${PROJECT}/requirements/${requirementId}`, {
      stages: [
        { name: '产品原型', role: '产品' },
        { name: '后端接口', role: '后端' },
        { name: '前端开发', role: '前端' }
      ]
    }, token);
    expect(removed.status).toBe(200);
    expect(db.todos.some((row) => row.status === 'open')).toBe(false);
  });

  it('没验证什么或需要确认的点为空、只写占位时拒绝发布', async () => {
    const requirement = await createRequirement();
    const draft = await call('POST', '/api/docs', {
      projectId: PROJECT,
      requirementId: requirement.body.data.id,
      stage: '产品原型',
      title: '原型'
    }, token);
    const placeholders = await call('POST', `/api/docs/${draft.body.data.id}/publish`, {
      unverified: '无',
      needsConfirmation: 'TODO'
    }, token);
    expect(placeholders.status).toBe(400);
    const oneBlank = await call('POST', `/api/docs/${draft.body.data.id}/publish`, {
      unverified: '看过主路径',
      needsConfirmation: '待填写'
    }, token);
    expect(oneBlank.status).toBe(400);
    const empty = await call('POST', `/api/docs/${draft.body.data.id}/publish`, {}, token);
    expect(empty.status).toBe(400);
    expect(db.versions.some((row) => row.status === 'completed')).toBe(false);
    expect(db.messages).toHaveLength(0);
    expect(db.todos).toHaveLength(0);
    const ok = await call('POST', `/api/docs/${draft.body.data.id}/publish`, publishBody(), token);
    expect(ok.status).toBe(200);
    expect(db.versions.some((row) => row.status === 'completed')).toBe(true);
  });

  it('发布只提醒订阅的人，作者自己和角色订阅的短提醒不会混进来', async () => {
    const requirement = await createRequirement();
    const requirementId = requirement.body.data.id as string;
    const subscribed = await call('POST', `/api/projects/${PROJECT}/subscriptions`, {
      targetUserId: USER
    }, otherToken);
    expect(subscribed.status).toBe(200);
    const roleSub = await call('POST', `/api/projects/${PROJECT}/subscriptions`, {
      targetRole: '产品',
      requirementId
    }, backendToken);
    expect(roleSub.status).toBe(200);

    const draft = await call('POST', '/api/docs', {
      projectId: PROJECT,
      requirementId,
      stage: '产品原型',
      title: '原型说明'
    }, token);
    const published = await call('POST', `/api/docs/${draft.body.data.id}/publish`, publishBody({
      summary: '第一版'
    }), token);
    expect(published.status).toBe(200);
    expect(published.body.data.authorName).toBe('产品同学');
    expect(published.body.data.authorEmail).toBe('owner@example.com');
    expect(db.messages.filter((row) => row.kind === 'publish')).toHaveLength(1);
    expect(db.notifications.map((row) => row.user_id).sort()).toEqual([BACKEND, OTHER].sort());
    expect(db.notifications.some((row) => row.user_id === USER)).toBe(false);
    const publishedEvents = mockBroadcast.mock.calls.filter((call) => call[0]?.type === WSEventType.DocumentPublished);
    expect(publishedEvents).toHaveLength(1);
    expect(publishedEvents[0][0].userId).toBe(USER);
    expect(publishedEvents[0][1]).toEqual({ excludeUserId: USER });
    expect(mockPush.mock.calls.length).toBeGreaterThan(0);
    for (const call of mockPush.mock.calls) {
      expect(call[0]).not.toContain(USER);
      expect(call[1]?.type).not.toBe(WSEventType.DocumentPublished);
    }

    const uiNotes = await call('GET', '/api/notifications', undefined, otherToken);
    expect(uiNotes.status).toBe(200);
    expect(uiNotes.body.data).toHaveLength(1);
    expect(uiNotes.body.data[0].authorName).toBe('产品同学');
    expect(uiNotes.body.data[0].requirementTitle).toBe('现代企业制度');
    expect(uiNotes.body.data[0].readAt).toBeNull();
    const authorNotes = await call('GET', '/api/notifications', undefined, token);
    expect(authorNotes.body.data).toEqual([]);

    const read = await call('POST', `/api/notifications/${uiNotes.body.data[0].id}/read`, {}, otherToken);
    expect(read.status).toBe(200);
    expect(read.body.data.readAt).toBeTruthy();

    const note = await call('POST', `/api/projects/${PROJECT}/messages`, {
      summary: '看一下术语',
      requirementId
    }, token);
    expect(note.status).toBe(200);
    const afterNote = await call('GET', '/api/notifications?unread=1', undefined, otherToken);
    expect(afterNote.body.data.some((item: { summary: string }) => item.summary === '看一下术语')).toBe(true);
    const backendNotes = await call('GET', '/api/notifications', undefined, backendToken);
    expect(backendNotes.body.data.every((item: { kind: string }) => item.kind === 'publish')).toBe(true);

    const removed = await call('DELETE', `/api/subscriptions/${subscribed.body.data.id}`, undefined, otherToken);
    expect(removed.status).toBe(200);
    const missing = await call('DELETE', `/api/subscriptions/${subscribed.body.data.id}`, undefined, otherToken);
    expect(missing.status).toBe(404);
  });

  it('超过 24 小时没更新的草稿会作废，之后可以再写一份', async () => {
    const created = await call('POST', '/api/docs', {
      projectId: PROJECT,
      title: '术语表'
    }, token);
    expect(created.status).toBe(200);
    const documentId = created.body.data.id as string;
    const draft = db.versions.find((row) => row.document_id === documentId && row.status === 'drafting');
    expect(draft).toBeTruthy();
    draft!.updated_at = new Date(Date.now() - 25 * 60 * 60 * 1000);

    const read = await call('GET', `/api/docs/${documentId}`, undefined, token);
    expect(read.status).toBe(404);
    expect(db.versions.find((row) => row.id === draft!.id)?.status).toBe('abandoned');

    const again = await call('POST', '/api/docs', {
      documentId,
      title: '术语表'
    }, token);
    expect(again.status).toBe(200);
    expect(again.body.data.draft.status).toBe('drafting');
    expect(db.versions.filter((row) => row.document_id === documentId && row.status === 'drafting')).toHaveLength(1);
  });

  it('文档载荷带上作者昵称和邮箱，空昵称不编造', async () => {
    const created = await call('POST', '/api/docs', {
      projectId: PROJECT,
      title: '术语'
    }, token);
    expect(created.status).toBe(200);
    expect(created.body.data).toMatchObject({
      authorId: USER,
      authorName: '产品同学',
      authorEmail: 'owner@example.com'
    });
    const documentId = created.body.data.id as string;

    const patched = await call('PATCH', `/api/docs/${documentId}`, { summary: '先改一版' }, token);
    expect(patched.status).toBe(200);
    expect(patched.body.data.authorName).toBe('产品同学');
    expect(patched.body.data.authorEmail).toBe('owner@example.com');

    const authorRead = await call('GET', `/api/docs/${documentId}?includeDrafts=1`, undefined, token);
    expect(authorRead.status).toBe(200);
    expect(authorRead.body.data.authorName).toBe('产品同学');
    expect(authorRead.body.data.authorEmail).toBe('owner@example.com');

    const published = await call('POST', `/api/docs/${documentId}/publish`, publishBody({ summary: '术语表' }), token);
    expect(published.status).toBe(200);
    expect(published.body.data.authorName).toBe('产品同学');
    expect(published.body.data.authorEmail).toBe('owner@example.com');

    const listed = await call('GET', `/api/projects/${PROJECT}/docs?scope=global`, undefined, otherToken);
    expect(listed.status).toBe(200);
    expect(listed.body.data[0]).toMatchObject({
      authorId: USER,
      authorName: '产品同学',
      authorEmail: 'owner@example.com'
    });

    const author = db.users.find((item) => item.id === USER);
    author!.name = '   ';
    const blank = await call('GET', `/api/docs/${documentId}`, undefined, otherToken);
    expect(blank.status).toBe(200);
    expect(blank.body.data.authorName).toBeNull();
    expect(blank.body.data.authorEmail).toBe('owner@example.com');
    expect(JSON.stringify(blank.body.data)).not.toContain('作者');

    author!.email = '';
    const noEmail = await call('GET', `/api/docs/${documentId}`, undefined, otherToken);
    expect(noEmail.body.data.authorName).toBeNull();
    expect(noEmail.body.data.authorEmail).toBeNull();
  });

  it('scope=all 列出全局和需求文档，不必带 requirementId', async () => {
    const requirement = await createRequirement();
    const requirementId = requirement.body.data.id as string;
    const globalDraft = await call('POST', '/api/docs', { projectId: PROJECT, title: '术语表' }, token);
    await call('POST', `/api/docs/${globalDraft.body.data.id}/publish`, publishBody({ summary: '全局术语' }), token);
    const reqDraft = await call('POST', '/api/docs', {
      projectId: PROJECT,
      requirementId,
      stage: '产品原型',
      title: '原型说明'
    }, token);
    await call('POST', `/api/docs/${reqDraft.body.data.id}/publish`, publishBody({
      summary: '原型正文',
      body: '包含登录流程'
    }), token);

    const missing = await call('GET', `/api/projects/${PROJECT}/docs`, undefined, token);
    expect(missing.status).toBe(400);
    expect(missing.body.error).toBe('缺少必要字段');

    const invalid = await call('GET', `/api/projects/${PROJECT}/docs?scope=everything`, undefined, token);
    expect(invalid.status).toBe(400);

    const all = await call('GET', `/api/projects/${PROJECT}/docs?scope=all`, undefined, token);
    expect(all.status).toBe(200);
    expect(all.body.data.map((row: any) => row.title).sort()).toEqual(['原型说明', '术语表']);

    const byTitle = await call('GET', `/api/projects/${PROJECT}/docs?scope=all&q=${encodeURIComponent('术语')}`, undefined, token);
    expect(byTitle.body.data).toHaveLength(1);
    expect(byTitle.body.data[0].title).toBe('术语表');

    const byBody = await call('GET', `/api/projects/${PROJECT}/docs?scope=requirement&requirementId=${requirementId}&q=${encodeURIComponent('登录流程')}`, undefined, token);
    expect(byBody.status).toBe(200);
    expect(byBody.body.data).toHaveLength(1);
    expect(byBody.body.data[0].title).toBe('原型说明');

    const none = await call('GET', `/api/projects/${PROJECT}/docs?scope=global&q=no-such`, undefined, token);
    expect(none.body.data).toEqual([]);
  });
});
