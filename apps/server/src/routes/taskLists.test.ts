import crypto from 'crypto';
import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { query } from '../db';
import { setupRoutes } from './index';
import { broadcastEvent } from '../websocket';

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
const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PROJECT_A = '11111111-1111-4111-8111-111111111111';
const PROJECT_B = '22222222-2222-4222-8222-222222222222';
const TEAM_A = '33333333-3333-4333-8333-333333333333';
const TEAM_B = '44444444-4444-4444-8444-444444444444';
const DOC_A = '55555555-5555-4555-8555-555555555555';
const DOC_B = '66666666-6666-4666-8666-666666666666';
const DOC_FILE = '77777777-7777-4777-8777-777777777777';
const SECRET = 'dev-secret-change-in-production';
const tokenA = jwt.sign({ userId: USER_A, email: 'a@example.com' }, SECRET);
const tokenB = jwt.sign({ userId: USER_B, email: 'b@example.com' }, SECRET);

type ListRow = { markdown: string; updated_at: Date };
type ShareRow = {
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: Date;
  created_at: Date;
  view_count: number;
  last_viewed_at: Date | null;
};
type DocShareRow = {
  id: string;
  document_id: string;
  token_hash: string;
  expires_at: Date;
  created_at: Date;
  created_by?: string;
  view_count: number;
  last_viewed_at: Date | null;
};
type DocRow = {
  id: string;
  project_id: string;
  title: string;
  content: string;
  kind: string | null;
  file_name?: string;
  mime_type?: string;
  storage_path?: string;
  parent_type: string | null;
  author_id: string | null;
  owner_id: string;
  partition: string;
  metadata: string;
  created_at: Date;
  updated_at: Date;
};

const lists = new Map<string, ListRow>();
const shares: ShareRow[] = [];
const docShares: DocShareRow[] = [];
const documents = new Map<string, DocRow>();
const projectTeam = new Map<string, string>([
  [PROJECT_A, TEAM_A],
  [PROJECT_B, TEAM_B]
]);
const teamMembers = new Map<string, Set<string>>([
  [TEAM_A, new Set([USER_A])],
  [TEAM_B, new Set([USER_B])]
]);

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function seedDoc(partial: Partial<DocRow> & Pick<DocRow, 'id' | 'project_id' | 'content'>) {
  const row: DocRow = {
    id: partial.id,
    project_id: partial.project_id,
    title: partial.title ?? '任务清单',
    content: partial.content,
    kind: partial.kind === undefined ? 'text' : partial.kind,
    parent_type: partial.parent_type === undefined ? 'project' : partial.parent_type,
    author_id: partial.author_id ?? null,
    owner_id: partial.owner_id ?? USER_A,
    partition: partial.partition ?? 'collaborative',
    metadata: partial.metadata ?? '{}',
    created_at: partial.created_at ?? new Date(),
    updated_at: partial.updated_at ?? new Date()
  };
  documents.set(row.id, row);
  return row;
}

async function interpret(sql: string, params: any[] = []) {
  const text = sql.replace(/\s+/g, ' ').trim();
  if (text.startsWith('WITH RECURSIVE ancestry AS')) return { rows: [], rowCount: 0 };
  if (text.includes('revoked_tokens')) return { rows: [] };
  if (String(text).includes('token_valid_after')) return { rows: [{ token_valid_after: null }] };

  if (text.startsWith('SELECT markdown FROM user_task_lists WHERE user_id')) {
    const row = lists.get(params[0]);
    return { rows: row ? [{ markdown: row.markdown }] : [] };
  }

  if (text.startsWith('INSERT INTO user_task_lists')) {
    lists.set(params[0], { markdown: params[1], updated_at: new Date() });
    return { rows: [] };
  }

  if (text.startsWith('INSERT INTO user_task_list_shares')) {
    expect(text).not.toMatch(/token_hash,\s*token,/);
    const row = {
      id: crypto.randomUUID(),
      user_id: params[0],
      token_hash: params[1],
      expires_at: new Date(params[2]),
      created_at: new Date(),
      view_count: 0,
      last_viewed_at: null as Date | null
    };
    shares.push(row);
    return { rows: [row] };
  }

  if (
    text.startsWith('SELECT user_id, expires_at FROM user_task_list_shares WHERE token_hash')
    || text.startsWith('SELECT id, user_id, expires_at FROM user_task_list_shares WHERE token_hash')
  ) {
    const row = shares.find((item) => item.token_hash === params[0]);
    return {
      rows: row
        ? [{ id: row.id, user_id: row.user_id, expires_at: row.expires_at }]
        : []
    };
  }

  if (text.startsWith('INSERT INTO document_task_list_shares')) {
    expect(text).not.toMatch(/token_hash,\s*token,/);
    const row = {
      id: crypto.randomUUID(),
      document_id: params[0],
      token_hash: params[1],
      expires_at: new Date(params[2]),
      created_by: params[3],
      created_at: new Date(),
      view_count: 0,
      last_viewed_at: null as Date | null
    };
    docShares.push(row);
    return { rows: [row] };
  }

  if (
    text.startsWith('SELECT document_id, expires_at FROM document_task_list_shares WHERE token_hash')
    || text.startsWith('SELECT id, document_id, expires_at FROM document_task_list_shares WHERE token_hash')
  ) {
    const row = docShares.find((item) => item.token_hash === params[0]);
    return {
      rows: row
        ? [{ id: row.id, document_id: row.document_id, expires_at: row.expires_at }]
        : []
    };
  }

  if (text.startsWith('UPDATE document_task_list_shares SET expires_at') || (text.startsWith('UPDATE document_task_list_shares') && text.includes('SET expires_at'))) {
    const byId = text.includes('WHERE id');
    const row: any = docShares.find((item) => (byId ? item.id === params[1] : item.token_hash === params[1]));
    if (!row) return { rows: [] };
    row.expires_at = new Date(params[0]);
    return { rows: [{ id: row.id, expires_at: row.expires_at, document_id: row.document_id }] };
  }

  if (text.startsWith('UPDATE user_task_list_shares SET expires_at')) {
    const byId = text.includes('WHERE id');
    const row = shares.find((item) => (byId ? item.id === params[1] : item.token_hash === params[1]));
    if (!row) return { rows: [] };
    row.expires_at = new Date(params[0]);
    return { rows: [{ id: row.id, expires_at: row.expires_at, user_id: row.user_id }] };
  }

  if (text.includes('FROM document_task_list_shares s') && text.includes('created_by')) {
    return {
      rows: docShares
        .filter((item: any) => item.created_by === params[0])
        .map((item: any) => ({
          id: item.id,
          expires_at: item.expires_at,
          document_id: item.document_id,
          view_count: item.view_count || 0,
          last_viewed_at: item.last_viewed_at || null,
          title: documents.get(item.document_id)?.title || '测试反馈'
        }))
    };
  }

  if (
    text.startsWith('SELECT id, expires_at FROM user_task_list_shares')
    || text.startsWith('SELECT id, expires_at, view_count, last_viewed_at FROM user_task_list_shares')
  ) {
    return {
      rows: shares
        .filter((item) => item.user_id === params[0])
        .map((item) => ({
          id: item.id,
          expires_at: item.expires_at,
          view_count: item.view_count || 0,
          last_viewed_at: item.last_viewed_at || null
        }))
    };
  }

  if (text.includes('UPDATE document_task_list_shares') && text.includes('view_count')) {
    const row: any = docShares.find((item) => item.id === params[0]);
    if (!row) return { rows: [] };
    row.view_count = (row.view_count || 0) + 1;
    row.last_viewed_at = new Date();
    return { rows: [{ id: row.id }] };
  }

  if (text.includes('UPDATE user_task_list_shares') && text.includes('view_count')) {
    const row = shares.find((item) => item.id === params[0]);
    if (!row) return { rows: [] };
    row.view_count = (row.view_count || 0) + 1;
    row.last_viewed_at = new Date();
    return { rows: [{ id: row.id }] };
  }

  if (text.startsWith('SELECT id, document_id, created_by FROM document_task_list_shares WHERE id')) {
    const row: any = docShares.find((item) => item.id === params[0]);
    return { rows: row ? [row] : [] };
  }

  if (text.startsWith('SELECT id, user_id FROM user_task_list_shares WHERE id')) {
    const row = shares.find((item) => item.id === params[0]);
    return { rows: row ? [{ id: row.id, user_id: row.user_id }] : [] };
  }

  if (text.startsWith('SELECT * FROM documents d WHERE d.id')) {
    const row = documents.get(params[0]);
    return { rows: row ? [{ ...row }] : [] };
  }

  if (text.startsWith('UPDATE documents SET content') && text.includes('RETURNING *')) {
    const row = documents.get(params[1]);
    if (!row || row.author_id) return { rows: [] };
    row.content = params[0];
    row.updated_at = new Date();
    documents.set(row.id, row);
    return { rows: [{ ...row }] };
  }

  if (
    text.includes('FROM projects p') &&
    text.includes('LEFT JOIN team_members tm') &&
    text.includes('WHERE p.id')
  ) {
    const projectId = params[0];
    const userId = params[1];
    const teamId = projectTeam.get(projectId);
    if (!teamId) return { rows: [] };
    const member = teamMembers.get(teamId)?.has(userId) ?? false;
    return {
      rows: [
        {
          team_id: teamId,
          member_id: member ? userId : null,
          is_admin: false,
          role: member ? 'member' : null
        }
      ]
    };
  }

  if (text.startsWith('SELECT team_id FROM projects WHERE id')) {
    const teamId = projectTeam.get(params[0]);
    return { rows: teamId ? [{ team_id: teamId }] : [] };
  }

  throw new Error(`未模拟的 SQL: ${text}`);
}

async function call(
  method: string,
  path: string,
  options: { auth?: string; body?: unknown; headers?: Record<string, string> } = {}
) {
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  const url = new URL(path, baseUrl);
  return new Promise<{ status: number; body: any; raw: string }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers: {
          ...(payload
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
          ...(options.auth ? { Authorization: `Bearer ${options.auth}` } : {}),
          ...(options.headers || {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let body: any = {};
          try {
            body = raw ? JSON.parse(raw) : {};
          } catch {
            body = { raw };
          }
          resolve({ status: res.statusCode || 0, body, raw });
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
  lists.clear();
  shares.length = 0;
  docShares.length = 0;
  documents.clear();
  mockQuery.mockImplementation(interpret as any);
  mockBroadcast.mockClear();
  seedDoc({
    id: DOC_A,
    project_id: PROJECT_A,
    content: '## 待办\n\n- [ ] 文档A任务\n说明行\n',
    parent_type: 'project'
  });
  seedDoc({
    id: DOC_B,
    project_id: PROJECT_B,
    content: '## 待办\n\n- [ ] 文档B秘密\n',
    parent_type: 'project',
    owner_id: USER_B
  });
  seedDoc({
    id: DOC_FILE,
    project_id: PROJECT_A,
    content: '',
    kind: 'file',
    parent_type: 'project',
    title: '附件.bin'
  });
});

describe('个人任务清单 /api/task-lists', () => {
  it('GET /me 未登录返回 401', async () => {
    const res = await call('GET', '/api/task-lists/me');
    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
  });

  it('GET /me 已登录无记录时返回 200 且 markdown 非字符串（不覆盖本地）', async () => {
    const res = await call('GET', '/api/task-lists/me', { auth: tokenA });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(typeof res.body.data?.markdown === 'string').toBe(false);
    expect(res.body.data.markdown).toBeNull();
  });

  it('PUT /me 后 GET 能读回 markdown', async () => {
    const markdown = '## 0.2.10\n\n- [ ] 写接口\n';
    const put = await call('PUT', '/api/task-lists/me', { auth: tokenA, body: { markdown } });
    expect(put.status).toBe(200);
    expect(put.body.data.markdown).toBe(markdown);

    const get = await call('GET', '/api/task-lists/me', { auth: tokenA });
    expect(get.status).toBe(200);
    expect(get.body.data.markdown).toBe(markdown);
  });

  it('用户 A 不能通过 /me 读到用户 B 的清单', async () => {
    await call('PUT', '/api/task-lists/me', { auth: tokenB, body: { markdown: '## B\n\n- [ ] secret\n' } });
    const res = await call('GET', '/api/task-lists/me', { auth: tokenA });
    expect(res.status).toBe(200);
    expect(res.body.data.markdown).toBeNull();
  });

  it('POST /me/shares 返回 token、url、expiresAt；拒绝非法 expiresInSeconds', async () => {
    const created = await call('POST', '/api/task-lists/me/shares', {
      auth: tokenA,
      body: { expiresInSeconds: 3600 },
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'team.example.com' }
    });
    expect(created.status).toBe(200);
    expect(created.body.success).toBe(true);
    const data = created.body.data;
    expect(typeof data.token).toBe('string');
    expect(data.token.length).toBeGreaterThan(20);
    expect(data.url).toBe(`https://team.example.com/api/task-lists/shares/${data.token}`);
    expect(data.url).toContain('/api/task-lists/shares/');
    expect(data.url).toContain(data.token);
    expect(typeof data.expiresAt).toBe('string');
    expect(data.expiresAt.endsWith('Z')).toBe(true);
    expect(created.raw).not.toContain(hashToken(data.token));

    const badZero = await call('POST', '/api/task-lists/me/shares', {
      auth: tokenA,
      body: { expiresInSeconds: 0 }
    });
    expect(badZero.status).toBe(400);

    const badFloat = await call('POST', '/api/task-lists/me/shares', {
      auth: tokenA,
      body: { expiresInSeconds: 1.5 }
    });
    expect(badFloat.status).toBe(400);

    const badTooLong = await call('POST', '/api/task-lists/me/shares', {
      auth: tokenA,
      body: { expiresInSeconds: 604801 }
    });
    expect(badTooLong.status).toBe(400);
  });

  it('分享 GET 无需登录；错误令牌 404；过期 410', async () => {
    await call('PUT', '/api/task-lists/me', {
      auth: tokenA,
      body: { markdown: '## 待办\n\n- [ ] 一项\n' }
    });
    const created = await call('POST', '/api/task-lists/me/shares', {
      auth: tokenA,
      body: { expiresInSeconds: 86400 }
    });
    const shareToken = created.body.data.token;

    const ok = await call('GET', `/api/task-lists/shares/${shareToken}`);
    expect(ok.status).toBe(200);
    expect(ok.body.data.markdown).toContain('- [ ] 一项');
    expect(typeof ok.body.data.expiresAt).toBe('string');

    const missing = await call('GET', '/api/task-lists/shares/not-a-real-token');
    expect(missing.status).toBe(404);

    shares[0].expires_at = new Date(Date.now() - 1000);
    const expired = await call('GET', `/api/task-lists/shares/${shareToken}`);
    expect(expired.status).toBe(410);
    expect(expired.body.success).toBe(false);
  });

  it('POST items 无需登录可勾选；非任务行 400 且不改原文', async () => {
    const markdown = '## 待办\n\n- [ ] 第一项\n说明行\n';
    await call('PUT', '/api/task-lists/me', { auth: tokenA, body: { markdown } });
    const created = await call('POST', '/api/task-lists/me/shares', {
      auth: tokenA,
      body: { expiresInSeconds: 3600 }
    });
    const shareToken = created.body.data.token;

    const toggled = await call('POST', `/api/task-lists/shares/${shareToken}/items`, {
      body: { line: 2, checked: true }
    });
    expect(toggled.status).toBe(200);
    expect(toggled.body.data.markdown).toContain('- [x] 第一项');

    const before = lists.get(USER_A)!.markdown;
    const bad = await call('POST', `/api/task-lists/shares/${shareToken}/items`, {
      body: { line: 3 }
    });
    expect(bad.status).toBe(400);
    expect(lists.get(USER_A)!.markdown).toBe(before);
  });

  it('分享路径不允许未认证整篇 PUT', async () => {
    const created = await call('POST', '/api/task-lists/me/shares', {
      auth: tokenA,
      body: { expiresInSeconds: 3600 }
    });
    const shareToken = created.body.data.token;
    const put = await call('PUT', `/api/task-lists/shares/${shareToken}`, {
      body: { markdown: 'hijack' }
    });
    expect([404, 405]).toContain(put.status);
  });
});

describe('文档任务清单分享 /api/task-lists/:documentId/shares', () => {
  it('POST /:documentId/shares 未登录返回 401', async () => {
    const res = await call('POST', `/api/task-lists/${DOC_A}/shares`, {
      body: { expiresInSeconds: 3600 }
    });
    expect(res.status).toBe(401);
  });

  it('有写权限的成员可创建分享；返回 token、url、expiresAt', async () => {
    const created = await call('POST', `/api/task-lists/${DOC_A}/shares`, {
      auth: tokenA,
      body: { expiresInSeconds: 7200 },
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'team.example.com' }
    });
    expect(created.status).toBe(200);
    expect(created.body.success).toBe(true);
    const data = created.body.data;
    expect(typeof data.token).toBe('string');
    expect(data.token.length).toBeGreaterThan(20);
    expect(data.url).toBe(`https://team.example.com/api/task-lists/shares/${data.token}`);
    expect(typeof data.expiresAt).toBe('string');
    expect(data.expiresAt.endsWith('Z')).toBe(true);
  });

  it('非成员创建分享返回 403', async () => {
    const res = await call('POST', `/api/task-lists/${DOC_A}/shares`, {
      auth: tokenB,
      body: { expiresInSeconds: 3600 }
    });
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  });

  it('file 类型文档拒绝；无效 UUID 400；非法 expiresInSeconds 拒绝', async () => {
    const fileShare = await call('POST', `/api/task-lists/${DOC_FILE}/shares`, {
      auth: tokenA,
      body: { expiresInSeconds: 3600 }
    });
    expect(fileShare.status).toBe(400);

    const badId = await call('POST', '/api/task-lists/not-a-uuid/shares', {
      auth: tokenA,
      body: { expiresInSeconds: 3600 }
    });
    expect(badId.status).toBe(400);

    const badTtl = await call('POST', `/api/task-lists/${DOC_A}/shares`, {
      auth: tokenA,
      body: { expiresInSeconds: 0 }
    });
    expect(badTtl.status).toBe(400);
  });

  it('文档分享 GET 无需登录返回该文档内容；错误令牌 404；过期 410', async () => {
    const created = await call('POST', `/api/task-lists/${DOC_A}/shares`, {
      auth: tokenA,
      body: { expiresInSeconds: 3600 }
    });
    const shareToken = created.body.data.token;

    const ok = await call('GET', `/api/task-lists/shares/${shareToken}`);
    expect(ok.status).toBe(200);
    expect(ok.body.data.markdown).toContain('- [ ] 文档A任务');
    expect(typeof ok.body.data.expiresAt).toBe('string');

    const missing = await call('GET', '/api/task-lists/shares/doc-missing-token');
    expect(missing.status).toBe(404);

    docShares[0].expires_at = new Date(Date.now() - 1000);
    const expired = await call('GET', `/api/task-lists/shares/${shareToken}`);
    expect(expired.status).toBe(410);
  });

  it('文档分享 POST items 可勾选该文档；非任务行 400 且不改内容', async () => {
    const created = await call('POST', `/api/task-lists/${DOC_A}/shares`, {
      auth: tokenA,
      body: { expiresInSeconds: 3600 }
    });
    const shareToken = created.body.data.token;
    const before = documents.get(DOC_A)!.content;

    const toggled = await call('POST', `/api/task-lists/shares/${shareToken}/items`, {
      body: { line: 2, checked: true }
    });
    expect(toggled.status).toBe(200);
    expect(toggled.body.data.markdown).toContain('- [x] 文档A任务');
    expect(documents.get(DOC_A)!.content).toContain('- [x] 文档A任务');
    expect(mockBroadcast).toHaveBeenCalled();

    const bad = await call('POST', `/api/task-lists/shares/${shareToken}/items`, {
      body: { line: 3 }
    });
    expect(bad.status).toBe(400);
    expect(documents.get(DOC_A)!.content).toBe(toggled.body.data.markdown);
    expect(documents.get(DOC_A)!.content).not.toBe(before);
  });

  it('文档 A 的令牌不能读取或勾选文档 B', async () => {
    const createdA = await call('POST', `/api/task-lists/${DOC_A}/shares`, {
      auth: tokenA,
      body: { expiresInSeconds: 3600 }
    });
    const tokenDocA = createdA.body.data.token;
    const beforeB = documents.get(DOC_B)!.content;

    const get = await call('GET', `/api/task-lists/shares/${tokenDocA}`);
    expect(get.status).toBe(200);
    expect(get.body.data.markdown).toContain('文档A任务');
    expect(get.body.data.markdown).not.toContain('文档B秘密');

    const toggle = await call('POST', `/api/task-lists/shares/${tokenDocA}/items`, {
      body: { line: 2, checked: true }
    });
    expect(toggle.status).toBe(200);
    expect(documents.get(DOC_B)!.content).toBe(beforeB);
    expect(documents.get(DOC_A)!.content).toContain('- [x] 文档A任务');
  });

  it('文档分享路径仍不允许未认证整篇 PUT', async () => {
    const created = await call('POST', `/api/task-lists/${DOC_A}/shares`, {
      auth: tokenA,
      body: { expiresInSeconds: 3600 }
    });
    const shareToken = created.body.data.token;
    const put = await call('PUT', `/api/task-lists/shares/${shareToken}`, {
      body: { markdown: 'hijack-doc' }
    });
    expect([404, 405]).toContain(put.status);
    expect(documents.get(DOC_A)!.content).toContain('- [ ] 文档A任务');
  });

  it('个人 /me 分享与文档分享可并存且互不串读', async () => {
    await call('PUT', '/api/task-lists/me', {
      auth: tokenA,
      body: { markdown: '## 个人\n\n- [ ] 个人项\n' }
    });
    const personal = await call('POST', '/api/task-lists/me/shares', {
      auth: tokenA,
      body: { expiresInSeconds: 3600 }
    });
    const document = await call('POST', `/api/task-lists/${DOC_A}/shares`, {
      auth: tokenA,
      body: { expiresInSeconds: 3600 }
    });
    const personalToken = personal.body.data.token;
    const documentToken = document.body.data.token;

    const personalGet = await call('GET', `/api/task-lists/shares/${personalToken}`);
    expect(personalGet.body.data.markdown).toContain('个人项');
    expect(personalGet.body.data.markdown).not.toContain('文档A任务');

    const documentGet = await call('GET', `/api/task-lists/shares/${documentToken}`);
    expect(documentGet.body.data.markdown).toContain('文档A任务');
    expect(documentGet.body.data.markdown).not.toContain('个人项');
  });

  it('GET 分享带 api；PATCH 可延长过期且 token/url 不变', async () => {
    const created = await call('POST', `/api/task-lists/${DOC_A}/shares`, {
      auth: tokenA,
      body: { expiresInSeconds: 3600 }
    });
    const shareToken = created.body.data.token;
    const originalUrl = created.body.data.url;

    const opened = await call('GET', `/api/task-lists/shares/${shareToken}`);
    expect(opened.status).toBe(200);
    expect(opened.body.data.api.setItem.path).toContain(`/api/task-lists/shares/${shareToken}/items`);
    expect(opened.body.data.api.renew.method).toBe('PATCH');

    const renewed = await call('PATCH', `/api/task-lists/shares/${shareToken}`, {
      auth: tokenA,
      body: { expiresInSeconds: 7200 }
    });
    expect(renewed.status).toBe(200);
    expect(renewed.body.data.token).toBe(shareToken);
    expect(renewed.body.data.url).toBe(originalUrl);
    expect(new Date(renewed.body.data.expiresAt).getTime()).toBeGreaterThan(Date.now() + 7000 * 1000);

    const outsider = await call('PATCH', `/api/task-lists/shares/${shareToken}`, {
      auth: tokenB,
      body: { expiresInSeconds: 3600 }
    });
    expect(outsider.status).toBe(403);
  });
  it('任务清单分享列表与按 id 续期不回发明文 token', async () => {
    const created = await call('POST', `/api/task-lists/${DOC_A}/shares`, {
      auth: tokenA,
      body: { expiresInSeconds: 3600 },
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'team.example.com' }
    });
    expect(created.status).toBe(200);
    expect(created.body.data.id).toBeTruthy();
    expect(created.body.data.token).toBeTruthy();

    const listed = await call('GET', '/api/task-lists/shares', { auth: tokenA });
    expect(listed.status).toBe(200);
    expect(listed.body.data[0].id).toBe(created.body.data.id);
    expect(listed.body.data[0].viewCount).toBe(0);
    expect(listed.body.data[0].lastViewedAt).toBeNull();
    expect(listed.body.data[0].token).toBeUndefined();
    expect(listed.body.data[0].url).toBeUndefined();
    expect(JSON.stringify(listed.body)).not.toContain(created.body.data.token);

    const opened = await call('GET', `/api/task-lists/shares/${created.body.data.token}`);
    expect(opened.status).toBe(200);
    const listedAfter = await call('GET', '/api/task-lists/shares', { auth: tokenA });
    expect(listedAfter.body.data[0].viewCount).toBe(1);
    expect(listedAfter.body.data[0].lastViewedAt).toBeTruthy();

    const renewed = await call('PATCH', `/api/task-lists/shares/id/${created.body.data.id}`, {
      auth: tokenA,
      body: { expiresInSeconds: 7200 }
    });
    expect(renewed.status).toBe(200);
    expect(renewed.body.data.id).toBe(created.body.data.id);
    expect(renewed.body.data.token).toBeUndefined();
    expect(renewed.body.data.url).toBeUndefined();
  });

});

describe('任务清单分享图片出口 /api/task-lists/shares/:token/documents/:documentId/content', () => {
  const IMG = '88888888-8888-4888-8888-888888888888';
  const previousDataDir = process.env.GTEAM_DATA_DIR;
  let dataRoot = '';

  beforeAll(() => {
    dataRoot = mkdtempSync(path.join(tmpdir(), 'gteam-tasklist-share-'));
    process.env.GTEAM_DATA_DIR = dataRoot;
    mkdirSync(path.join(dataRoot, 'uploads'), { recursive: true });
    writeFileSync(
      path.join(dataRoot, 'uploads', 'payload'),
      '<html><body><script>alert(1)</script></body></html>',
      'utf8'
    );
  });

  afterAll(() => {
    if (previousDataDir === undefined) delete process.env.GTEAM_DATA_DIR;
    else process.env.GTEAM_DATA_DIR = previousDataDir;
    if (dataRoot) rmSync(dataRoot, { recursive: true, force: true });
  });

  const headersOf = async (url: string) => {
    const res = await fetch(new URL(url, baseUrl));
    await res.arrayBuffer();
    return { status: res.status, headers: res.headers };
  };

  it('text/xsl 落库（含不以 xsl 结尾的文件名）和 .xsl 扩展名的引用文件，响应 attachment + sandbox；png 仍 inline', async () => {
    const shared = documents.get(DOC_A)!;
    shared.content = `![img](/api/documents/${IMG}/content)\n`;
    documents.set(IMG, {
      ...shared,
      id: IMG,
      title: 'shot.png',
      content: '',
      kind: 'file',
      file_name: 'shot.png',
      mime_type: 'image/png',
      storage_path: 'uploads/payload'
    });

    const created = await call('POST', `/api/task-lists/${DOC_A}/shares`, {
      auth: tokenA,
      body: { expiresInSeconds: 3600 }
    });
    expect(created.status).toBe(200);
    const shareToken = created.body.data.token;
    const url = `/api/task-lists/shares/${shareToken}/documents/${IMG}/content`;

    const png = await headersOf(url);
    expect(png.status).toBe(200);
    expect(png.headers.get('content-disposition')).toMatch(/^inline;/);
    expect(png.headers.get('content-security-policy')).toBeNull();

    const image = documents.get(IMG)!;
    for (const legacy of [
      { file_name: 'payload.xsl', mime_type: 'text/xsl' },
      { file_name: 'payload', mime_type: 'text/xsl' },
      { file_name: 'payload.txt', mime_type: 'text/xsl' },
      { file_name: 'payload.xsl', mime_type: 'application/octet-stream' }
    ]) {
      image.file_name = legacy.file_name;
      image.title = legacy.file_name;
      image.mime_type = legacy.mime_type;
      const res = await headersOf(url);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-disposition')).toMatch(/^attachment;/);
      expect(res.headers.get('content-security-policy')).toBe('sandbox');
      expect(res.headers.get('content-type')).toBe(legacy.mime_type);
    }
  });
});
