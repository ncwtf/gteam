import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { WSEventType } from '@gteam/shared';
import { query } from '../db';
import { broadcastEvent } from '../websocket';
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

const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TEAM = '22222222-2222-4222-8222-222222222222';
const TARGET = '33333333-3333-4333-8333-333333333333';
const PROJECT = '11111111-1111-4111-8111-111111111111';
const OTHER_PROJECT = '14141414-1414-4141-8141-141414141414';
const MISSING = '99999999-9999-4999-8999-999999999999';

const token = jwt.sign({ userId: USER, email: 'owner@example.com' }, 'dev-secret-change-in-production');
const otherToken = jwt.sign({ userId: OTHER, email: 'other@example.com' }, 'dev-secret-change-in-production');

type Row = Record<string, any>;
const db = {
  teams: [] as Row[],
  projects: [] as Row[],
  members: [] as Row[]
};

function resetDb() {
  db.teams = [
    { id: TEAM, name: '空间甲' },
    { id: TARGET, name: '空间乙' }
  ];
  db.projects = [
    {
      id: PROJECT,
      team_id: TEAM,
      name: '苏商E家',
      description: '描述',
      git_repo_url: null,
      linked_project_ids: [],
      created_at: new Date('2024-01-01T00:00:00.000Z'),
      updated_at: new Date('2024-01-02T00:00:00.000Z')
    }
  ];
  db.members = [
    { team_id: TEAM, user_id: USER, is_admin: true },
    { team_id: TARGET, user_id: USER, is_admin: true },
    { team_id: TEAM, user_id: OTHER, is_admin: false },
    { team_id: TARGET, user_id: OTHER, is_admin: false }
  ];
}

async function interpret(sql: string, params: any[] = []) {
  const text = sql.replace(/\s+/g, ' ').trim();
  if (text.includes('revoked_tokens')) return { rows: [] };
  if (String(text).includes('token_valid_after')) return { rows: [{ token_valid_after: null }] };
  if (text.startsWith('SELECT * FROM projects WHERE id')) {
    const row = db.projects.find((item) => item.id === params[0]);
    return { rows: row ? [{ ...row }] : [] };
  }
  if (text.startsWith('SELECT is_admin FROM team_members')) {
    const row = db.members.find((item) => item.team_id === params[0] && item.user_id === params[1]);
    return { rows: row ? [{ is_admin: row.is_admin }] : [] };
  }
  if (text.startsWith('SELECT id FROM teams WHERE id')) {
    const row = db.teams.find((item) => item.id === params[0]);
    return { rows: row ? [{ id: row.id }] : [] };
  }
  if (text.startsWith('SELECT id FROM projects WHERE team_id = $1 AND name = $2')) {
    const row = db.projects.find((item) => (
      item.team_id === params[0] && item.name === params[1] && item.id !== params[2]
    ));
    return { rows: row ? [{ id: row.id }] : [] };
  }
  if (text.startsWith('UPDATE projects SET team_id')) {
    const row = db.projects.find((item) => item.id === params[1]);
    if (!row) return { rows: [] };
    row.team_id = params[0];
    row.updated_at = new Date();
    return { rows: [{ ...row }] };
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
          'Content-Type': 'application_json'.replace('_', '/'),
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
  resetDb();
  mockBroadcast.mockReset();
  mockQuery.mockImplementation(interpret as any);
});

describe('POST /api/projects/:id/migrate', () => {
  it('把项目组原地迁到目标空间，并向两边推送事件', async () => {
    const moved = await call(`/api/projects/${PROJECT}/migrate`, { team_id: TARGET }, token);
    expect(moved.status).toBe(200);
    expect(moved.body.data).toMatchObject({ id: PROJECT, teamId: TARGET, name: '苏商E家' });
    expect(db.projects[0].team_id).toBe(TARGET);
    const types = mockBroadcast.mock.calls.map((item) => [item[0].teamId, item[0].type]);
    expect(types).toEqual([
      [TEAM, WSEventType.ProjectDeleted],
      [TARGET, WSEventType.ProjectCreated]
    ]);
  });

  it('拒绝同空间、重名、以及缺少双边管理员权限', async () => {
    const same = await call(`/api/projects/${PROJECT}/migrate`, { teamId: TEAM }, token);
    expect(same.status).toBe(400);

    const member = await call(`/api/projects/${PROJECT}/migrate`, { teamId: TARGET }, otherToken);
    expect(member.status).toBe(403);

    db.projects.push({
      id: OTHER_PROJECT,
      team_id: TARGET,
      name: '苏商E家',
      description: null,
      git_repo_url: null,
      linked_project_ids: [],
      created_at: new Date(),
      updated_at: new Date()
    });
    const clash = await call(`/api/projects/${PROJECT}/migrate`, { teamId: TARGET }, token);
    expect(clash.status).toBe(409);
    expect(clash.body.error).toBe('目标空间已有同名项目组');
    expect(db.projects[0].team_id).toBe(TEAM);

    const missingTeam = await call(`/api/projects/${PROJECT}/migrate`, { teamId: MISSING }, token);
    expect(missingTeam.status).toBe(404);

    const missingProject = await call(`/api/projects/${MISSING}/migrate`, { teamId: TARGET }, token);
    expect(missingProject.status).toBe(404);

    const noBody = await call(`/api/projects/${PROJECT}/migrate`, {}, token);
    expect(noBody.status).toBe(400);

    db.members = db.members.filter((row) => !(row.team_id === TARGET && row.user_id === USER));
    const noTargetAdmin = await call(`/api/projects/${PROJECT}/migrate`, { teamId: TARGET }, token);
    expect(noTargetAdmin.status).toBe(403);
  });
});
