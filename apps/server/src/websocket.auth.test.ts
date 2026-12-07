import http from 'http';
import jwt from 'jsonwebtoken';
import { WebSocketServer, WebSocket } from 'ws';
import { WSEventType } from '@gteam/shared';
import { signAgentToken } from './routes/auth';
import { broadcastEvent, setupWebSocket } from './websocket';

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
const HUMAN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const AGENT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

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
        reject(new Error('等待套接字消息超时'));
      }
    }, 15);
  });
}

async function openSocket(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const messages: any[] = [];
  let closed = false;
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.on('message', (data) => {
    messages.push(JSON.parse(data.toString()));
  });
  ws.on('close', () => {
    closed = true;
  });
  return {
    ws,
    messages,
    isClosed: () => closed || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING
  };
}

describe('WebSocket 拒绝 AI MCP 令牌', () => {
  let server: http.Server;
  let port = 0;

  beforeAll(async () => {
    server = http.createServer();
    setupWebSocket(new WebSocketServer({ server }));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('测试服务器没有端口');
    port = address.port;
  });

  afterAll(async () => {
    if (!server) return;
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }, 10000);

  it('agent_mcp 令牌认证失败并断开，收不到团队事件', async () => {
    const agent = await openSocket(port);
    const human = await openSocket(port);
    const agentToken = signAgentToken(
      { id: AGENT, email: 'agent-1@agents.gteam.invalid' },
      { issuedBy: HUMAN }
    );
    const humanToken = jwt.sign(
      { userId: HUMAN, email: 'owner@example.com' },
      'dev-secret-change-in-production'
    );

    agent.ws.send(JSON.stringify({ type: 'auth', token: agentToken }));
    human.ws.send(JSON.stringify({ type: 'auth', token: humanToken }));

    await waitFor(() => agent.messages.some((item) => item.type === 'auth_error') && agent.isClosed());
    await waitFor(() => human.messages.some((item) => item.type === 'auth_success'));

    expect(agent.messages.some((item) => item.type === 'auth_success')).toBe(false);
    expect(agent.messages.find((item) => item.type === 'auth_error')?.error).toContain('不能连接 WebSocket');

    const mark = agent.messages.length;
    broadcastEvent({
      type: WSEventType.DocumentPublished,
      teamId: TEAM,
      payload: { summary: '不应发给 AI 令牌' },
      timestamp: new Date(),
      userId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    });
    await waitFor(() => human.messages.some((item) => item.type === WSEventType.DocumentPublished));
    expect(agent.messages.slice(mark)).toEqual([]);

    agent.ws.close();
    human.ws.close();
    await waitFor(() => agent.isClosed() && human.isClosed());
  });
});
