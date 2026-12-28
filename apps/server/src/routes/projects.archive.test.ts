import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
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
const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PROJECT = '11111111-1111-4111-8111-111111111111';
const TEAM = '33333333-3333-4333-8333-333333333333';
const SECRET = 'dev-secret-change-in-production';
const adminToken = jwt.sign({ userId: USER, email: 'a@example.com' }, SECRET);

let archivedAt: Date | null = null;

function projectRow() {
  return {
    id: PROJECT,
    team_id: TEAM,
    name: '演示项目',
    description: null,
    git_repo_url: null,
    created_at: new Date('2026-01-01T00:00:00Z'),
    updated_at: new Date('2026-01-02T00:00:00Z'),
    archived_at: archivedAt
  };
}

async function call(method: string, path: string, auth?: string) {
  const app = express();
  app.use(express.json());
  setupRoutes(app);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no port');
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: auth ? { authorization: `Bearer ${auth}` } : undefined
  });
  const body: any = await res.json().catch(() => ({}));
  // Node 18 的 fetch 会保持 keep-alive，server.close 要等空闲连接超时（约 5s）才回调，CI 上因此超时
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return { status: res.status, body };
}

beforeEach(() => {
  archivedAt = null;
  mockQuery.mockReset();
  mockQuery.mockImplementation(async (sql: string) => {
    const text = sql.replace(/\s+/g, ' ').trim();
    if (text.includes('revoked_tokens')) return { rows: [] } as any;
    if (String(text).includes('token_valid_after')) return { rows: [{ token_valid_after: null }] } as any;
    if (text.includes('SELECT p.*, tm.is_admin')) {
      return { rows: [{ ...projectRow(), is_admin: true }] } as any;
    }
    if (text.includes('SELECT * FROM projects WHERE id')) {
      return { rows: [projectRow()] } as any;
    }
    if (text.includes('SET archived_at = CURRENT_TIMESTAMP')) {
      archivedAt = new Date('2026-12-07T08:00:00Z');
      return { rows: [projectRow()] } as any;
    }
    if (text.includes('SET archived_at = NULL')) {
      archivedAt = null;
      return { rows: [projectRow()] } as any;
    }
    if (text.includes('SELECT DISTINCT p.*')) {
      return { rows: [projectRow()] } as any;
    }
    throw new Error(`未模拟的 SQL: ${text}`);
  });
});

describe('项目组归档', () => {
  it('archive / unarchive 只写 archivedAt，不改本名', async () => {
    const archived = await call('POST', `/api/projects/${PROJECT}/archive`, adminToken);
    expect(archived.status).toBe(200);
    expect(archived.body.data.name).toBe('演示项目');
    expect(archived.body.data.archivedAt).toBeTruthy();

    const again = await call('POST', `/api/projects/${PROJECT}/archive`, adminToken);
    expect(again.status).toBe(409);

    const listed = await call('GET', '/api/projects', adminToken);
    expect(listed.status).toBe(200);
    expect(listed.body.data[0].name).toBe('演示项目');
    expect(listed.body.data[0].archivedAt).toBeTruthy();

    const restored = await call('POST', `/api/projects/${PROJECT}/unarchive`, adminToken);
    expect(restored.status).toBe(200);
    expect(restored.body.data.archivedAt).toBeNull();
    expect(restored.body.data.name).toBe('演示项目');
  });
});
