import http from 'http';
import jwt from 'jsonwebtoken';
import { getClient, query } from '../db';
import { createApp } from '../index';

jest.mock('../db', () => ({
  query: jest.fn(),
  getClient: jest.fn()
}));

jest.mock('../websocket', () => ({
  broadcastEvent: jest.fn(),
  disconnectByToken: jest.fn(),
  disconnectUser: jest.fn(),
  getOnlineWebSocketCount: jest.fn(() => 0),
  pushToUsers: jest.fn(),
  setupWebSocket: jest.fn(),
  setRunnerHandlers: jest.fn()
}));

const mockQuery = query as jest.MockedFunction<typeof query>;
const mockGetClient = getClient as jest.MockedFunction<typeof getClient>;

const ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TEAM_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const DOC_ID = '33333333-3333-4333-8333-333333333333';
const NEW_USER_ID = '44444444-4444-4444-8444-444444444444';

const adminToken = jwt.sign({ userId: ADMIN_ID, email: 'admin@example.com' }, 'dev-secret-change-in-production');

let server: http.Server;
let baseUrl = '';
let lastDocSql = '';
let existingEmails: Set<string>;

async function reqJson(method: string, reqPath: string, token?: string, body?: unknown) {
  const url = new URL(reqPath, baseUrl);
  const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : undefined;
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: any }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: text ? JSON.parse(text) : null
          });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

beforeAll(async () => {
  const app = createApp({
    healthDeps: {
      checkDb: async () => ({ ok: true, latencyMs: 1 }),
    }
  });
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  lastDocSql = '';
  existingEmails = new Set(['admin@example.com']);
  mockQuery.mockReset();
  mockGetClient.mockReset();

  mockQuery.mockImplementation((async (sql: string, params: any[] = []) => {
    const text = sql.replace(/\s+/g, ' ').trim();
    if (text.includes('revoked_tokens')) return { rows: [] };
    if (text.includes('token_valid_after')) return { rows: [{ token_valid_after: null }] };
    if (text.startsWith('SELECT 1 FROM team_members tm WHERE tm.user_id = $1 AND tm.is_owner = TRUE')) {
      return { rows: params[0] === ADMIN_ID ? [{ '?column?': 1 }] : [] };
    }
    if (text.includes('FROM projects p') && text.includes('LEFT JOIN team_members tm')) {
      return { rows: [{ id: PROJECT_ID, team_id: TEAM_ID, member_id: ADMIN_ID, role: '开发', is_admin: true, is_owner: true }] };
    }
    if (text.includes('FROM documents d')) {
      lastDocSql = text;
      const omitsContent = text.includes("''::text AS content");
      return {
        rows: [
          {
            id: DOC_ID,
            project_id: PROJECT_ID,
            title: '长文档',
            content: omitsContent ? '' : '这是一篇非常长的正文内容',
            partition: 'spec',
            owner_id: ADMIN_ID,
            metadata: {},
            created_at: new Date('2026-12-24T08:00:00Z'),
            updated_at: new Date('2026-12-24T08:00:00Z'),
            kind: 'text',
            parent_type: 'project',
            parent_id: null,
            parent_stage: null,
            file_name: null,
            mime_type: null,
            file_size: null
          }
        ]
      };
    }
    throw new Error(`未模拟 SQL: ${text}`);
  }) as any);

  mockGetClient.mockImplementation((async () => ({
    query: async (sql: string, params: any[] = []) => {
      const text = sql.replace(/\s+/g, ' ').trim();
      if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') return { rows: [] };
      if (text.startsWith('SELECT id FROM users WHERE LOWER(email) = $1')) {
        return { rows: existingEmails.has(params[0]) ? [{ id: ADMIN_ID }] : [] };
      }
      if (text.startsWith('SELECT id, name FROM teams WHERE id = $1')) {
        return { rows: params[0] === TEAM_ID ? [{ id: TEAM_ID, name: 'GTeam Core' }] : [] };
      }
      if (text.startsWith('INSERT INTO users')) {
        existingEmails.add(params[0]);
        return {
          rows: [
            {
              id: NEW_USER_ID,
              email: params[0],
              name: params[2],
              created_at: new Date('2026-12-24T08:00:00Z')
            }
          ]
        };
      }
      if (text.startsWith('INSERT INTO team_members')) {
        return { rows: [] };
      }
      throw new Error(`未模拟事务 SQL: ${text}`);
    },
    release: jest.fn()
  })) as any);
});

describe('#34 与 #35 增量验证', () => {
  it('#34 GET /api/documents?includeContent=false 跳过 content 列，默认仍返回完整正文', async () => {
    const lite = await reqJson(
      'GET',
      `/api/documents?projectId=${PROJECT_ID}&includeContent=false`,
      adminToken
    );
    expect(lite.status).toBe(200);
    expect(lastDocSql).toContain("''::text AS content");
    expect(lite.body.data[0].title).toBe('长文档');
    expect(lite.body.data[0].content).toBe('');

    const full = await reqJson('GET', `/api/documents?projectId=${PROJECT_ID}`, adminToken);
    expect(full.status).toBe(200);
    expect(lastDocSql).toContain('SELECT DISTINCT d.*');
    expect(full.body.data[0].content).toBe('这是一篇非常长的正文内容');
  });

  it('#35 POST /api/admin/users 支持新建用户并自动生成临时密码，重复邮箱返回 409', async () => {
    const created = await reqJson('POST', '/api/admin/users', adminToken, {
      email: 'newbie@example.com',
      name: '新成员',
      teamId: TEAM_ID,
      role: '开发',
      isAdmin: false
    });
    expect(created.status).toBe(200);
    expect(created.body.data.user.email).toBe('newbie@example.com');
    expect(created.body.data.user.teams).toHaveLength(1);
    expect(typeof created.body.data.temporaryPassword).toBe('string');
    expect(created.body.data.temporaryPassword.length).toBe(16);

    const dup = await reqJson('POST', '/api/admin/users', adminToken, {
      email: 'newbie@example.com',
      name: '重复成员'
    });
    expect(dup.status).toBe(409);
  });

  it('#35 /api/health 返回 JSON 200，未知 /api/* 路径统一返回 JSON 404', async () => {
    const health = await reqJson('GET', '/api/health');
    expect(health.status).toBe(200);
    expect(health.body.status).toBe('ok');

    const notFound = await reqJson('GET', '/api/nonexistent-endpoint');
    expect(notFound.status).toBe(404);
    expect(String(notFound.headers['content-type'] || '')).toContain('application/json');
    expect(notFound.body).toEqual({ success: false, error: '接口不存在' });
  });
});
