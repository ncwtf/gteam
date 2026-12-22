import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { MemberRole } from '@gteam/shared';
import { query } from '../db';
import { setupRoutes } from './index';
import { normalizeRolePromptRole } from '../rolePrompt';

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
const OUTSIDER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TEAM = '22222222-2222-4222-8222-222222222222';
const PROJECT = '11111111-1111-4111-8111-111111111111';
const MISSING = '99999999-9999-4999-8999-999999999999';
const FOLDER = '44444444-4444-4444-8444-444444444444';
const NESTED = '45454545-4545-4545-8545-454545454545';
const TEXT_DOC = '55555555-5555-4555-8555-555555555555';
const FILE_DOC = '66666666-6666-4666-8666-666666666666';
const AUTHORED = '77777777-7777-4777-8777-777777777777';

const token = jwt.sign({ userId: USER, email: 'owner@example.com' }, 'dev-secret-change-in-production');
const outsiderToken = jwt.sign({ userId: OUTSIDER, email: 'out@example.com' }, 'dev-secret-change-in-production');

type Row = Record<string, any>;

const db = {
  teams: [] as Row[],
  projects: [] as Row[],
  members: [] as Row[],
  folders: [] as Row[],
  documents: [] as Row[]
};

function resetDb() {
  db.teams = [{ id: TEAM, name: '编程小队' }];
  db.projects = [{ id: PROJECT, team_id: TEAM, name: '桌面端' }];
  db.members = [{ team_id: TEAM, user_id: USER, is_admin: true, role: '产品' }];
  db.folders = [];
  db.documents = [];
}

function seedLibrary() {
  db.folders = [
    {
      id: FOLDER,
      project_id: PROJECT,
      name: '资料',
      parent_type: 'project',
      parent_id: null,
      stage: null,
      created_at: new Date('2024-01-01T00:00:00.000Z'),
      updated_at: new Date('2024-01-02T00:00:00.000Z')
    },
    {
      id: NESTED,
      project_id: PROJECT,
      name: '截图',
      parent_type: 'folder',
      parent_id: FOLDER,
      stage: null,
      created_at: new Date('2024-01-03T00:00:00.000Z'),
      updated_at: new Date('2024-01-04T00:00:00.000Z')
    }
  ];
  db.documents = [
    {
      id: TEXT_DOC,
      project_id: PROJECT,
      title: '说明.md',
      kind: 'text',
      file_name: null,
      parent_type: 'folder',
      parent_id: FOLDER,
      parent_stage: null,
      file_size: null,
      author_id: null,
      updated_at: new Date('2024-01-05T00:00:00.000Z')
    },
    {
      id: FILE_DOC,
      project_id: PROJECT,
      title: '封面',
      kind: 'file',
      file_name: 'cover.png',
      parent_type: 'folder',
      parent_id: NESTED,
      parent_stage: null,
      file_size: 2048,
      author_id: null,
      updated_at: new Date('2024-01-06T00:00:00.000Z')
    },
    {
      id: AUTHORED,
      project_id: PROJECT,
      title: '不应出现的发布文档',
      kind: 'text',
      file_name: null,
      parent_type: null,
      parent_id: null,
      parent_stage: null,
      file_size: null,
      author_id: USER,
      updated_at: new Date('2024-01-07T00:00:00.000Z')
    }
  ];
}

async function interpret(sql: string, params: any[] = []) {
  const text = sql.replace(/\s+/g, ' ').trim();
  if (text.includes('revoked_tokens')) return { rows: [] };
  if (String(text).includes('token_valid_after')) return { rows: [{ token_valid_after: null }] };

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

  if (text.includes('AS project_name') && text.includes('AS team_name') && text.includes('JOIN teams')) {
    const project = db.projects.find((row) => row.id === params[0]);
    if (!project) return { rows: [] };
    const team = db.teams.find((row) => row.id === project.team_id);
    return { rows: [{ project_name: project.name, team_name: team?.name ?? null }] };
  }

  if (text.includes('FROM folders') && text.includes('WHERE project_id = $1')) {
    const rows = db.folders
      .filter((row) => row.project_id === params[0])
      .slice()
      .sort((a, b) => {
        const time = new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
        if (time !== 0) return time;
        return String(a.name).localeCompare(String(b.name));
      });
    return { rows };
  }

  if (text.includes('FROM documents') && text.includes('author_id IS NULL')) {
    const rows = db.documents
      .filter((row) => row.project_id === params[0] && !row.author_id)
      .slice()
      .sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime());
    return { rows };
  }

  throw new Error(`未模拟的查询: ${text}`);
}

async function call(method: string, path: string, auth?: string) {
  const url = new URL(path, baseUrl);
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method,
        headers: auth ? { Authorization: `Bearer ${auth}` } : {}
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
  mockQuery.mockImplementation(interpret as any);
});

describe('normalizeRolePromptRole', () => {
  it('能识别枚举值和英文别名，空值回落到其他', () => {
    expect(normalizeRolePromptRole(MemberRole.Frontend)).toBe('前端');
    expect(normalizeRolePromptRole('Frontend')).toBe('前端');
    expect(normalizeRolePromptRole('产品')).toBe('产品');
    expect(normalizeRolePromptRole('')).toBe('其他');
    expect(normalizeRolePromptRole(undefined)).toBe('其他');
    expect(normalizeRolePromptRole('自定义角色')).toBe('自定义角色');
  });
});

describe('GET /api/projects/:projectId/role-prompt', () => {
  it('未登录返回 401', async () => {
    const result = await call('GET', `/api/projects/${PROJECT}/role-prompt?role=前端`);
    expect(result.status).toBe(401);
    expect(result.body.success).toBe(false);
  });

  it('无效项目组 ID 返回 400', async () => {
    const result = await call('GET', '/api/projects/not-a-uuid/role-prompt?role=前端', token);
    expect(result.status).toBe(400);
    expect(result.body).toEqual({ success: false, error: '项目组 ID 无效' });
  });

  it('项目组不存在返回 404', async () => {
    const result = await call('GET', `/api/projects/${MISSING}/role-prompt?role=前端`, token);
    expect(result.status).toBe(404);
    expect(result.body).toEqual({ success: false, error: '项目组不存在' });
  });

  it('不是项目组成员返回 403', async () => {
    const result = await call('GET', `/api/projects/${PROJECT}/role-prompt?role=前端`, outsiderToken);
    expect(result.status).toBe(403);
    expect(result.body).toEqual({ success: false, error: '不是该项目组成员' });
  });

  it('返回服务端模板，桌面端可从 data.prompt 读取', async () => {
    const result = await call('GET', `/api/projects/${PROJECT}/role-prompt?role=${encodeURIComponent('前端')}`, token);
    expect(result.status).toBe(200);
    expect(result.body.success).toBe(true);
    expect(result.body.data).toEqual({ prompt: expect.any(String) });
    const prompt = result.body.data.prompt as string;
    expect(prompt).toMatch(/前端/);
    expect(prompt).toMatch(/团队「编程小队」/);
    expect(prompt).toMatch(/项目组「桌面端」/);
    expect(prompt).toMatch(/MCP/);
    expect(prompt).toMatch(/创建文档/);
    expect(prompt).toMatch(/创建目录/);
    expect(prompt).toMatch(/上传/);
    expect(prompt).toMatch(/AGENTS\.md/);
    expect(prompt).toMatch(/\.gitignore/);
    expect(prompt).toMatch(/软链接/);
    expect(prompt).toMatch(/不要覆盖已有的 AGENTS\.md/);
  });

  it('英文角色名会归一成共享枚举值', async () => {
    const result = await call('GET', `/api/projects/${PROJECT}/role-prompt?role=Frontend`, token);
    expect(result.status).toBe(200);
    expect(result.body.data.prompt).toMatch(/你是「前端」角色的协作助手/);
  });

  it('缺少或未知角色仍返回可用模板，不报错', async () => {
    const missing = await call('GET', `/api/projects/${PROJECT}/role-prompt`, token);
    expect(missing.status).toBe(200);
    expect(missing.body.success).toBe(true);
    expect(missing.body.data.prompt).toMatch(/你是「其他」角色的协作助手/);

    const unknown = await call('GET', `/api/projects/${PROJECT}/role-prompt?role=${encodeURIComponent('架构顾问')}`, token);
    expect(unknown.status).toBe(200);
    expect(unknown.body.data.prompt).toMatch(/你是「架构顾问」角色的协作助手/);
    expect(unknown.body.data.prompt).toMatch(/MCP/);
  });
});

describe('GET /api/projects/:projectId/sync-tree', () => {
  it('未登录返回 401', async () => {
    const result = await call('GET', `/api/projects/${PROJECT}/sync-tree`);
    expect(result.status).toBe(401);
    expect(result.body.success).toBe(false);
  });

  it('无效项目组 ID 返回 400', async () => {
    const result = await call('GET', '/api/projects/not-a-uuid/sync-tree', token);
    expect(result.status).toBe(400);
    expect(result.body).toEqual({ success: false, error: '项目组 ID 无效' });
  });

  it('项目组不存在返回 404', async () => {
    const result = await call('GET', `/api/projects/${MISSING}/sync-tree`, token);
    expect(result.status).toBe(404);
    expect(result.body).toEqual({ success: false, error: '项目组不存在' });
  });

  it('不是项目组成员返回 403', async () => {
    const result = await call('GET', `/api/projects/${PROJECT}/sync-tree`, outsiderToken);
    expect(result.status).toBe(403);
    expect(result.body).toEqual({ success: false, error: '不是该项目组成员' });
  });

  it('空项目组返回成功和空数组，而不是 404', async () => {
    const result = await call('GET', `/api/projects/${PROJECT}/sync-tree`, token);
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ success: true, data: [] });
  });

  it('返回文件夹和图书馆文档节点，不含带作者的发布文档', async () => {
    seedLibrary();
    const result = await call('GET', `/api/projects/${PROJECT}/sync-tree`, token);
    expect(result.status).toBe(200);
    expect(result.body.success).toBe(true);
    expect(Array.isArray(result.body.data)).toBe(true);

    const nodes = result.body.data as any[];
    const byId = new Map(nodes.map((node) => [node.id, node]));
    expect(byId.has(AUTHORED)).toBe(false);
    expect(nodes).toHaveLength(4);

    expect(byId.get(FOLDER)).toMatchObject({
      id: FOLDER,
      name: '资料',
      kind: 'folder',
      type: 'folder',
      parent: null,
      parentId: null,
      parentType: 'project',
      stage: null,
      updatedAt: '2024-01-02T00:00:00.000Z'
    });
    expect(byId.get(FOLDER).size).toBeUndefined();
    expect(byId.get(FOLDER).checksum).toBeUndefined();

    expect(byId.get(NESTED)).toMatchObject({
      id: NESTED,
      name: '截图',
      kind: 'folder',
      type: 'folder',
      parent: FOLDER,
      parentId: FOLDER,
      parentType: 'folder',
      updatedAt: '2024-01-04T00:00:00.000Z'
    });

    expect(byId.get(TEXT_DOC)).toMatchObject({
      id: TEXT_DOC,
      name: '说明.md',
      kind: 'text',
      type: 'text',
      parent: FOLDER,
      parentId: FOLDER,
      parentType: 'folder',
      stage: null,
      size: null,
      updatedAt: '2024-01-05T00:00:00.000Z'
    });
    expect(byId.get(TEXT_DOC).checksum).toBeUndefined();

    expect(byId.get(FILE_DOC)).toMatchObject({
      id: FILE_DOC,
      name: 'cover.png',
      kind: 'file',
      type: 'file',
      parent: NESTED,
      parentId: NESTED,
      parentType: 'folder',
      size: 2048,
      updatedAt: '2024-01-06T00:00:00.000Z'
    });
    expect(byId.get(FILE_DOC).checksum).toBeUndefined();
  });
});
