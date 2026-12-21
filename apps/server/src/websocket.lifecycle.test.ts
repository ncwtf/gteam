import http from 'http';
import jwt from 'jsonwebtoken';
import { WebSocketServer, WebSocket } from 'ws';
import { WSEventType } from '@gteam/shared';
import {
  broadcastEvent,
  closeAllWebSockets,
  disconnectByToken,
  disconnectUser,
  removeUserFromTeamSockets,
  setupWebSocket
} from './websocket';

jest.mock('./db', () => ({
  query: jest.fn(async (text: string) => {
    if (String(text).includes('team_members')) {
      return { rows: [{ id: TEAM }] };
    }
    if (String(text).includes('revoked_tokens')) {
      return { rows: [] };
    }
    return { rows: [] };
  })
}));

const TEAM = '22222222-2222-4222-8222-222222222222';
const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SECRET = 'dev-secret-change-in-production';

function waitFor(predicate: () => boolean, timeout = 2000) {
  const start = Date.now();
  return new Promise<void>((resolve, reject) => {
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - start > timeout) {
        clearInterval(timer);
        reject(new Error('等待条件超时'));
      }
    }, 15);
  });
}

async function openSocket(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const messages: any[] = [];
  let closeCode: number | null = null;
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
  ws.on('close', (code) => {
    closeCode = code;
  });
  return {
    ws,
    messages,
    closeCode: () => closeCode,
    isClosed: () => closeCode !== null || ws.readyState === WebSocket.CLOSED
  };
}

describe('WebSocket 生命周期与权限同步', () => {
  let server: http.Server;
  let port = 0;

  beforeEach(async () => {
    server = http.createServer();
    setupWebSocket(new WebSocketServer({ server }), {
      authTimeoutMs: 120,
      heartbeatIntervalMs: 60_000
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing port');
    port = address.port;
  });

  afterEach(async () => {
    await closeAllWebSockets();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('未在超时时间内完成认证的连接会被主动关闭', async () => {
    const sock = await openSocket(port);
    await waitFor(() => sock.isClosed());
    expect(sock.closeCode()).toBe(4001);
    expect(sock.messages.some((m) => m.type === 'auth_error' && m.error === '认证超时')).toBe(true);
  });

  it('disconnectByToken 仅断开对应令牌的连接，不影响其他连接', async () => {
    const sockA = await openSocket(port);
    const sockB = await openSocket(port);
    const tokenA = jwt.sign({ userId: USER_A, email: 'a@example.com' }, SECRET, { jwtid: 't-a' });
    const tokenB = jwt.sign({ userId: USER_B, email: 'b@example.com' }, SECRET, { jwtid: 't-b' });

    sockA.ws.send(JSON.stringify({ type: 'auth', token: tokenA }));
    sockB.ws.send(JSON.stringify({ type: 'auth', token: tokenB }));
    await waitFor(
      () =>
        sockA.messages.some((m) => m.type === 'auth_success') &&
        sockB.messages.some((m) => m.type === 'auth_success')
    );

    expect(disconnectByToken(tokenA)).toBe(1);
    await waitFor(() => sockA.isClosed());
    expect(sockA.closeCode()).toBe(4002);
    expect(sockB.isClosed()).toBe(false);

    sockB.ws.close();
    await waitFor(() => sockB.isClosed());
  });

  it('removeUserFromTeamSockets 立即撤销团队广播权限，disconnectUser 主动断开连接', async () => {
    const sockA = await openSocket(port);
    const sockB = await openSocket(port);
    const tokenA = jwt.sign({ userId: USER_A, email: 'a@example.com' }, SECRET, { jwtid: 't-a2' });
    const tokenB = jwt.sign({ userId: USER_B, email: 'b@example.com' }, SECRET, { jwtid: 't-b2' });

    sockA.ws.send(JSON.stringify({ type: 'auth', token: tokenA }));
    sockB.ws.send(JSON.stringify({ type: 'auth', token: tokenB }));
    await waitFor(
      () =>
        sockA.messages.some((m) => m.type === 'auth_success') &&
        sockB.messages.some((m) => m.type === 'auth_success')
    );

    expect(removeUserFromTeamSockets(USER_A, TEAM)).toBe(1);
    const beforeA = sockA.messages.length;
    broadcastEvent({
      type: WSEventType.TeamUpdated,
      teamId: TEAM,
      payload: { reason: 'sync-test' },
      timestamp: new Date()
    });
    await waitFor(() => sockB.messages.some((m) => m.type === WSEventType.TeamUpdated));
    expect(sockA.messages.slice(beforeA)).toEqual([]);

    expect(disconnectUser(USER_B)).toBe(1);
    await waitFor(() => sockB.isClosed());
    expect(sockB.closeCode()).toBe(4003);
  });
});
