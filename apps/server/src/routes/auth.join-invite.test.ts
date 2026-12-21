import express from 'express';
import http from 'http';
import { getClient, query } from '../db';
import { setupRoutes } from './index';

jest.mock('../db', () => ({
  query: jest.fn(),
  getClient: jest.fn()
}));

jest.mock('../websocket', () => ({
  broadcastEvent: jest.fn(),
  pushToUsers: jest.fn(),
  setupWebSocket: jest.fn(),
  disconnectByToken: jest.fn()
}));

const mockQuery = query as jest.MockedFunction<typeof query>;
const mockGetClient = getClient as jest.MockedFunction<typeof getClient>;

const INVITE_ID = '11111111-1111-4111-8111-111111111111';
const TEAM_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';

function postJson(port: number, path: string, payload: Record<string, unknown>) {
  const data = JSON.stringify(payload);
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data)
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8'))
          });
        });
      }
    );
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

describe('POST /api/auth/join-invite 事务与原子扣减', () => {
  let server: http.Server;
  let port = 0;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    setupRoutes(app);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('missing port');
    port = addr.port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('并发下原子 UPDATE invites 扣减失败时回滚事务并返回 400，不插入 team_members', async () => {
    const inviteRow = {
      id: INVITE_ID,
      team_id: TEAM_ID,
      code: 'race-code',
      max_uses: 1,
      current_uses: 0,
      expires_at: null
    };

    mockQuery.mockImplementation(async (sql: string) => {
      const text = sql.replace(/\s+/g, ' ').trim();
      if (text.startsWith('SELECT * FROM invites')) return { rows: [inviteRow] } as any;
      if (text.startsWith('SELECT * FROM users')) return { rows: [] } as any;
      throw new Error(`unexpected query: ${text}`);
    });

    const txSql: string[] = [];
    const release = jest.fn();
    mockGetClient.mockResolvedValue({
      query: jest.fn(async (sql: string) => {
        const text = sql.replace(/\s+/g, ' ').trim();
        txSql.push(text);
        if (text === 'BEGIN' || text === 'ROLLBACK' || text === 'COMMIT') return { rows: [] };
        if (text.startsWith('SELECT * FROM invites')) return { rows: [inviteRow] };
        if (text.startsWith('SELECT * FROM users')) return { rows: [] };
        if (text.startsWith('INSERT INTO users')) {
          return { rows: [{ id: USER_ID, email: 'new@example.com', name: 'New', created_at: new Date() }] };
        }
        if (text.startsWith('SELECT * FROM team_members')) return { rows: [] };
        if (text.startsWith('UPDATE invites SET current_uses = current_uses + 1')) {
          // 模拟并发竞争：另一个事务已抢先用完最后一个名额
          return { rows: [] };
        }
        throw new Error(`unexpected tx sql: ${text}`);
      }),
      release
    } as any);

    const res = await postJson(port, '/api/auth/join-invite', {
      inviteCode: 'race-code',
      email: 'new@example.com',
      password: 'password123',
      name: 'New'
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('上限');
    expect(txSql).toContain('BEGIN');
    expect(txSql).toContain('ROLLBACK');
    expect(txSql).not.toContain('COMMIT');
    expect(txSql.some((s) => s.startsWith('INSERT INTO team_members'))).toBe(false);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('正常加入在事务内先原子扣减邀请码再插入成员并提交', async () => {
    const inviteRow = {
      id: INVITE_ID,
      team_id: TEAM_ID,
      code: 'ok-code',
      max_uses: 5,
      current_uses: 1,
      expires_at: null
    };

    mockQuery.mockImplementation(async (sql: string) => {
      const text = sql.replace(/\s+/g, ' ').trim();
      if (text.startsWith('SELECT * FROM invites')) return { rows: [inviteRow] } as any;
      if (text.startsWith('SELECT * FROM users')) return { rows: [] } as any;
      throw new Error(`unexpected query: ${text}`);
    });

    const txSql: string[] = [];
    const release = jest.fn();
    mockGetClient.mockResolvedValue({
      query: jest.fn(async (sql: string) => {
        const text = sql.replace(/\s+/g, ' ').trim();
        txSql.push(text);
        if (text === 'BEGIN' || text === 'ROLLBACK' || text === 'COMMIT') return { rows: [] };
        if (text.startsWith('SELECT * FROM invites')) return { rows: [inviteRow] };
        if (text.startsWith('SELECT * FROM users')) return { rows: [] };
        if (text.startsWith('INSERT INTO users')) {
          return { rows: [{ id: USER_ID, email: 'ok@example.com', name: 'Ok', created_at: new Date() }] };
        }
        if (text.startsWith('SELECT * FROM team_members')) return { rows: [] };
        if (text.startsWith('UPDATE invites SET current_uses = current_uses + 1')) {
          return { rows: [{ ...inviteRow, current_uses: 2 }] };
        }
        if (text.startsWith('INSERT INTO team_members')) return { rows: [] };
        if (text.startsWith('SELECT name FROM teams')) return { rows: [{ name: 'Alpha' }] };
        throw new Error(`unexpected tx sql: ${text}`);
      }),
      release
    } as any);

    const res = await postJson(port, '/api/auth/join-invite', {
      inviteCode: 'ok-code',
      email: 'ok@example.com',
      password: 'password123',
      name: 'Ok'
    });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.teamName).toBe('Alpha');
    expect(res.body.data.teamId).toBe(TEAM_ID);
    expect(txSql).toContain('COMMIT');
    const updateIdx = txSql.findIndex((s) => s.startsWith('UPDATE invites'));
    const insertMemberIdx = txSql.findIndex((s) => s.startsWith('INSERT INTO team_members'));
    expect(updateIdx).toBeGreaterThan(-1);
    expect(insertMemberIdx).toBeGreaterThan(updateIdx);
    expect(release).toHaveBeenCalledTimes(1);
  });
});
