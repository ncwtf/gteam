import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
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
const OUTSIDER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TEAM = '22222222-2222-4222-8222-222222222222';
const PROJECT = '11111111-1111-4111-8111-111111111111';
const MISSING = '99999999-9999-4999-8999-999999999999';
const token = jwt.sign({ userId: USER, email: 'owner@example.com' }, 'dev-secret-change-in-production');
const outsiderToken = jwt.sign({ userId: OUTSIDER, email: 'out@example.com' }, 'dev-secret-change-in-production');

const repo = {
  id: randomUUID(),
  project_id: PROJECT,
  name: 'gteam',
  git_url: 'https://github.com/ncwtf/gteam.git',
  created_at: new Date('2024-01-01T00:00:00.000Z')
};

async function interpret(sql: string, params: any[] = []) {
  const text = sql.replace(/\s+/g, ' ').trim();
  if (text.includes('revoked_tokens')) return { rows: [] };
  if (String(text).includes('token_valid_after')) return { rows: [{ token_valid_after: null }] };
  if (text.includes('FROM projects p') && text.includes('LEFT JOIN team_members')) {
    if (params[0] !== PROJECT) return { rows: [] };
    const member = params[1] === USER;
    return { rows: [{ team_id: TEAM, member_id: member ? USER : null, is_admin: member, role: member ? '产品' : null }] };
  }
  if (text.startsWith('SELECT * FROM project_repos')) {
    return { rows: params[0] === PROJECT ? [repo] : [] };
  }
  throw new Error(`未模拟的 SQL: ${text}`);
}

async function call(path: string, body: unknown, auth?: string) {
  const payload = JSON.stringify(body);
  const url = new URL(path, baseUrl);
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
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
    req.write(payload);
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
  mockQuery.mockImplementation(interpret as any);
});

describe('POST /api/projects/:projectId/repos/verify', () => {
  it('按规范化地址核对已登记仓库', async () => {
    const ok = await call(`/api/projects/${PROJECT}/repos/verify`, { git_url: 'git@github.com:ncwtf/gteam.git' }, token);
    expect(ok.status).toBe(200);
    expect(ok.body.success).toBe(true);
    expect(ok.body.data.matched).toBe(true);
    expect(ok.body.data.repo).toMatchObject({
      id: repo.id,
      projectId: PROJECT,
      name: 'gteam',
      gitUrl: 'https://github.com/ncwtf/gteam.git'
    });

    const missing = await call(`/api/projects/${PROJECT}/repos/verify`, { gitUrl: 'https://github.com/ncwtf/other.git' }, token);
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe('不是该项目组登记的仓库');

    const noField = await call(`/api/projects/${PROJECT}/repos/verify`, { name: 'gteam' }, token);
    expect(noField.status).toBe(400);

    const forbidden = await call(`/api/projects/${PROJECT}/repos/verify`, { gitUrl: repo.git_url }, outsiderToken);
    expect(forbidden.status).toBe(403);

    const unknown = await call(`/api/projects/${MISSING}/repos/verify`, { gitUrl: repo.git_url }, token);
    expect(unknown.status).toBe(404);
  });
});
