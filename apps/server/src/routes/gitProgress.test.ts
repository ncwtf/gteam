import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { query } from '../db';
import { setupRoutes } from './index';

jest.mock('../db', () => ({
  query: jest.fn(),
  getClient: jest.fn()
}));

jest.mock('../websocket', () => ({
  broadcastEvent: jest.fn(),
  setupWebSocket: jest.fn()
}));

const mockQuery = query as jest.MockedFunction<typeof query>;

const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PROJECT = '11111111-1111-4111-8111-111111111111';
const TEAM = '22222222-2222-4222-8222-222222222222';
const token = jwt.sign({ userId: USER, email: 'a@example.com' }, 'dev-secret-change-in-production');

function listen(app: express.Express) {
  return new Promise<http.Server>((resolve) => {
    const server = app.listen(0, () => resolve(server));
  });
}

async function call(server: http.Server, body: Record<string, unknown>) {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  const response = await fetch(`http://127.0.0.1:${address.port}/api/git/progress`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

describe('没有需求 ID 的 Git 提交', () => {
  let server: http.Server;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    setupRoutes(app);
    server = await listen(app);
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });

  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockImplementation(async (text: string) => {
      if (String(text).includes('revoked_tokens')) return { rows: [] } as any;
      if (String(text).includes('token_valid_after')) return { rows: [{ token_valid_after: null }] } as any;
      if (text.includes('FROM project_repos')) {
        return { rows: [{ id: PROJECT }] } as any;
      }
      if (text.includes('FROM projects p') && text.includes('team_members')) {
        return { rows: [{ team_id: TEAM, member_id: USER, is_admin: false, role: '产品' }] } as any;
      }
      if (text.startsWith('INSERT INTO git_progress')) {
        return { rows: [{ id: 'progress-1', project_id: PROJECT, requirement_id: null }] } as any;
      }
      if (text.includes('SELECT team_id FROM projects')) {
        return { rows: [{ team_id: TEAM }] } as any;
      }
      throw new Error(`未模拟的 SQL: ${text}`);
    });
  });

  it('按仓库地址挂到唯一的项目组', async () => {
    const response = await call(server, {
      branch: 'main',
      repoPath: '/work/gteam',
      commitHash: 'abc',
      commitMessage: '记一笔'
    });
    expect(response.status).toBe(200);
    const insert = mockQuery.mock.calls.find(([sql]) => String(sql).startsWith('INSERT INTO git_progress'));
    expect(insert?.[1]).toEqual([null, PROJECT, USER, 'main', '/work/gteam', 'abc', '记一笔']);
  });

  it('地址对不上且没有项目组时返回 400，不写入', async () => {
    mockQuery.mockImplementation(async (text: string) => {
      if (String(text).includes('revoked_tokens')) return { rows: [] } as any;
      if (String(text).includes('token_valid_after')) return { rows: [{ token_valid_after: null }] } as any;
      if (text.includes('FROM project_repos')) return { rows: [] } as any;
      throw new Error(`未模拟的 SQL: ${text}`);
    });
    const response = await call(server, {
      branch: 'main',
      repoPath: '/work/other',
      commitHash: 'abc'
    });
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ success: false, error: '缺少项目组' });
    expect(mockQuery.mock.calls.some(([sql]) => String(sql).startsWith('INSERT'))).toBe(false);
  });

  it('指定项目组时即使没有需求也写入', async () => {
    const response = await call(server, {
      projectId: PROJECT,
      branch: 'main',
      repoPath: '/work/local',
      commitHash: 'def',
      commitMessage: '本地提交'
    });
    expect(response.status).toBe(200);
    const insert = mockQuery.mock.calls.find(([sql]) => String(sql).startsWith('INSERT INTO git_progress'));
    expect(insert?.[1]?.[0]).toBeNull();
    expect(insert?.[1]?.[1]).toBe(PROJECT);
  });
});
