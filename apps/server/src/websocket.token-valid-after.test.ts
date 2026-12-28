import http from 'http';
import jwt from 'jsonwebtoken';
import { WebSocketServer, WebSocket } from 'ws';
import { query } from './db';
import { setupWebSocket } from './websocket';

jest.mock('./db', () => ({
  query: jest.fn()
}));

const mockQuery = query as jest.MockedFunction<typeof query>;
const TEAM = '22222222-2222-4222-8222-222222222222';
const HUMAN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SECRET = 'dev-secret-change-in-production';

let tokenValidAfter: Date | null = null;

function waitFor(predicate: () => boolean, timeout = 2000) {
  const start = Date.now();
  return new Promise<void>((resolve, reject) => {
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - start > timeout) {
        clearInterval(timer);
        reject(new Error('等待套接字消息超时'));
      }
    }, 15);
  });
}

const openClients: WebSocket[] = [];

async function authWith(port: number, token: string) {
  openClients.push(null as any);
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  openClients[openClients.length - 1] = ws;
  const messages: any[] = [];
  let closed = false;
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
  ws.on('close', () => (closed = true));
  ws.send(JSON.stringify({ type: 'auth', token }));
  await waitFor(() => messages.some((m) => m.type === 'auth_success' || m.type === 'auth_error'));
  return { ws, messages, isClosed: () => closed };
}

describe('WebSocket auth 校验 token_valid_after', () => {
  let server: http.Server;
  let port = 0;

  beforeAll(async () => {
    mockQuery.mockImplementation((async (sql: string) => {
      const text = String(sql);
      if (text.includes('token_valid_after')) return { rows: [{ token_valid_after: tokenValidAfter }] };
      if (text.includes('team_members')) return { rows: [{ id: TEAM }] };
      return { rows: [] };
    }) as any);
    server = http.createServer();
    setupWebSocket(new WebSocketServer({ server }));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    port = address.port;
  });

  afterAll(async () => {
    for (const ws of openClients) {
      if (ws && ws.readyState !== WebSocket.CLOSED) ws.terminate();
    }
    await new Promise((r) => setTimeout(r, 50));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('密码重置前签发的旧令牌被拒绝并断开', async () => {
    const old = jwt.sign({ userId: HUMAN, email: 'h@example.com' }, SECRET);
    tokenValidAfter = new Date(Date.now() + 5000);
    const s = await authWith(port, old);
    expect(s.messages.find((m) => m.type === 'auth_error')?.error).toContain('密码已变更');
    await waitFor(() => s.isClosed());
    expect(s.messages.some((m) => m.type === 'auth_success')).toBe(false);
  });

  it('密码重置后（同一秒内）新签发的令牌可以认证', async () => {
    tokenValidAfter = new Date();
    const fresh = jwt.sign({ userId: HUMAN, email: 'h@example.com' }, SECRET);
    const s = await authWith(port, fresh);
    expect(s.messages.some((m) => m.type === 'auth_success')).toBe(true);
    s.ws.close();
  });

  it('未设置 token_valid_after 时正常认证', async () => {
    tokenValidAfter = null;
    const t = jwt.sign({ userId: HUMAN, email: 'h@example.com' }, SECRET);
    const s = await authWith(port, t);
    expect(s.messages.some((m) => m.type === 'auth_success')).toBe(true);
    s.ws.close();
  });
});
