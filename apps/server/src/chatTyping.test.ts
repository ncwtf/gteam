import express from 'express';
import http from 'http';
import jwt from 'jsonwebtoken';
import { WebSocketServer, WebSocket } from 'ws';
import { WSEventType } from '@gteam/shared';

jest.mock('./db', () => ({
  query: jest.fn()
}));

jest.mock('./tokenRevocation', () => ({
  isTokenRevoked: jest.fn().mockResolvedValue(false)
}));

jest.mock('./passwordReset', () => ({
  isTokenInvalidatedByPasswordChange: jest.fn().mockResolvedValue(false)
}));

jest.mock('./access', () => ({
  loadProjectAccess: jest.fn(),
  sendAccessError: jest.fn((res: any, result: any) =>
    res.status(result.status || 403).json({ success: false, error: result.error || '无权访问' })
  )
}));

import { query } from './db';
import { loadProjectAccess } from './access';
import { getJwtSecret } from './config';
import {
  clearTypingForSocket,
  clearTypingOnMessageSent,
  clearTypingState,
  getTypingActors,
  humanTypingActorKey,
  resetTypingState,
  resolveTypingTtlMs,
  sanitizeTypingStatusText,
  setTypingBroadcastHook,
  setTypingState
} from './chatTyping';
import { setupWebSocket, closeAllWebSockets } from './websocket';
import chatRouter from './routes/chat';
import { callRemoteMcpTool, REMOTE_MCP_TOOLS } from './mcp/remoteTools';

const mockedQuery = query as jest.Mock;
const mockedLoadProjectAccess = loadProjectAccess as jest.Mock;

const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const TEAM_ID = '22222222-2222-4222-8222-222222222222';
const USER_1 = '33333333-3333-4333-8333-333333333333';
const USER_2 = '44444444-4444-4444-8444-444444444444';
const SEAT_1 = '55555555-5555-4555-8555-555555555555';
const MSG_1 = '66666666-6666-4666-8666-666666666666';

function makeAuthHeader(userId: string): string {
  return `Bearer ${jwt.sign({ userId }, getJwtSecret(), { expiresIn: '1h' })}`;
}

async function createTestHttpServer() {
  const app = express();
  app.use(express.json());
  app.use('/api/projects', (req: any, _res, next) => {
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer ')) {
      try {
        req.user = jwt.verify(auth.slice(7), getJwtSecret());
      } catch {
        // ignore
      }
    }
    next();
  }, chatRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

describe('chatTyping core store', () => {
  beforeEach(() => {
    resetTypingState();
    jest.useRealTimers();
  });

  afterEach(() => {
    resetTypingState();
    jest.useRealTimers();
  });

  it('sets, refreshes, expires by TTL, and clears typing state with broadcasts', () => {
    jest.useFakeTimers();
    const events: any[] = [];
    setTypingBroadcastHook((evt) => events.push(evt));

    const { actor, actors } = setTypingState({
      projectId: PROJECT_ID,
      teamId: TEAM_ID,
      userId: USER_1,
      displayName: '张三',
      isAgent: false,
      ttlMs: 5_000,
      socketId: 101
    });

    expect(actor.actorKey).toBe(humanTypingActorKey(USER_1));
    expect(actor.isAgent).toBe(false);
    expect(actors).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe(WSEventType.ChatTypingUpdated);

    // Expire after TTL
    jest.advanceTimersByTime(5_100);
    expect(getTypingActors(PROJECT_ID)).toEqual([]);
    expect(events).toHaveLength(2);
    expect(events[1].payload.actors).toEqual([]);
  });

  it('keeps human and personal AI/Agent actors distinct and clears each independently on message sent', () => {
    setTypingBroadcastHook(() => {});
    setTypingState({
      projectId: PROJECT_ID,
      teamId: TEAM_ID,
      userId: USER_1,
      displayName: '张三',
      isAgent: false,
      ttlMs: 7_000
    });
    setTypingState({
      projectId: PROJECT_ID,
      teamId: TEAM_ID,
      userId: USER_1,
      displayName: '张三_bot',
      isAgent: true,
      agentSeatId: SEAT_1,
      statusText: '正在思考回复...',
      ttlMs: 45_000
    });

    const both = getTypingActors(PROJECT_ID);
    expect(both).toHaveLength(2);
    expect(both[0].isAgent).toBe(true);
    expect(both[1].isAgent).toBe(false);

    // Sending human message clears only human typing
    clearTypingOnMessageSent({
      projectId: PROJECT_ID,
      teamId: TEAM_ID,
      userId: USER_1,
      senderType: 'user'
    });
    const afterHuman = getTypingActors(PROJECT_ID);
    expect(afterHuman).toHaveLength(1);
    expect(afterHuman[0].isAgent).toBe(true);

    // Sending agent message clears agent typing
    clearTypingOnMessageSent({
      projectId: PROJECT_ID,
      teamId: TEAM_ID,
      userId: USER_1,
      senderType: 'agent',
      agentSeatId: SEAT_1
    });
    expect(getTypingActors(PROJECT_ID)).toEqual([]);
  });

  it('clears typing when socket disconnects', () => {
    setTypingBroadcastHook(() => {});
    setTypingState({
      projectId: PROJECT_ID,
      teamId: TEAM_ID,
      userId: USER_1,
      displayName: '张三',
      isAgent: false,
      ttlMs: 7_000,
      socketId: 77
    });
    expect(getTypingActors(PROJECT_ID)).toHaveLength(1);
    clearTypingForSocket(77);
    expect(getTypingActors(PROJECT_ID)).toEqual([]);
  });

  it('sanitizes statusText and clamps TTL bounds for human vs agent', () => {
    expect(sanitizeTypingStatusText('  正在\n整理\t方案  ')).toBe('正在 整理 方案');
    expect(sanitizeTypingStatusText('a'.repeat(100))?.length).toBe(80);
    expect(resolveTypingTtlMs(false, 999)).toBe(15_000);
    expect(resolveTypingTtlMs(false, 1)).toBe(3_000);
    expect(resolveTypingTtlMs(true, 999)).toBe(120_000);
    expect(resolveTypingTtlMs(true, 1)).toBe(5_000);
    expect(resolveTypingTtlMs(true, undefined)).toBe(45_000);
  });
});

describe('chatTyping HTTP API + message auto-clear', () => {
  let srv: Awaited<ReturnType<typeof createTestHttpServer>>;

  beforeAll(async () => {
    srv = await createTestHttpServer();
  });

  afterAll(async () => {
    await srv.close();
  });

  beforeEach(() => {
    resetTypingState();
    mockedQuery.mockReset();
    mockedLoadProjectAccess.mockReset();
    mockedLoadProjectAccess.mockResolvedValue({
      ok: true,
      access: { projectId: PROJECT_ID, teamId: TEAM_ID, isAdmin: false }
    });
  });

  it('rejects unauthorized project access with 403', async () => {
    mockedLoadProjectAccess.mockResolvedValueOnce({
      ok: false,
      status: 403,
      error: '无权访问该项目'
    });
    const res = await fetch(`${srv.baseUrl}/api/projects/${PROJECT_ID}/chat/typing`, {
      headers: { Authorization: makeAuthHeader(USER_2) }
    });
    expect(res.status).toBe(403);
  });

  it('sets, queries, and clears AI/Agent replying status via HTTP', async () => {
    mockedQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM project_agent_seats')) {
        return {
          rows: [
            {
              id: SEAT_1,
              project_id: PROJECT_ID,
              owner_user_id: USER_1,
              display_name: 'C语言_bot',
              handle: 'c_bot'
            }
          ]
        };
      }
      return { rows: [] };
    });

    const postRes = await fetch(`${srv.baseUrl}/api/projects/${PROJECT_ID}/chat/typing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: makeAuthHeader(USER_1)
      },
      body: JSON.stringify({
        active: true,
        isAgent: true,
        botId: SEAT_1,
        statusText: '正在检索项目文档...',
        ttlSeconds: 60,
        replyToMessageId: MSG_1
      })
    });
    expect(postRes.status).toBe(200);
    const postJson: any = await postRes.json();
    expect(postJson.success).toBe(true);
    expect(postJson.data.actor.isAgent).toBe(true);
    expect(postJson.data.actor.displayName).toBe('C语言_bot');
    expect(postJson.data.actor.statusText).toBe('正在检索项目文档...');

    const getRes = await fetch(`${srv.baseUrl}/api/projects/${PROJECT_ID}/chat/typing`, {
      headers: { Authorization: makeAuthHeader(USER_1) }
    });
    expect(getRes.status).toBe(200);
    const getJson: any = await getRes.json();
    expect(getJson.data.actors).toHaveLength(1);
    expect(getJson.data.actors[0].agentSeatId).toBe(SEAT_1);

    // Also included in GET /chat/messages snapshot
    const msgListRes = await fetch(`${srv.baseUrl}/api/projects/${PROJECT_ID}/chat/messages`, {
      headers: { Authorization: makeAuthHeader(USER_1) }
    });
    expect(msgListRes.status).toBe(200);
    const msgListJson: any = await msgListRes.json();
    expect(msgListJson.data.typingActors).toHaveLength(1);

    // Clear via active: false
    const clearRes = await fetch(`${srv.baseUrl}/api/projects/${PROJECT_ID}/chat/typing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: makeAuthHeader(USER_1)
      },
      body: JSON.stringify({ active: false, isAgent: true, botId: SEAT_1 })
    });
    expect(clearRes.status).toBe(200);
    const clearJson: any = await clearRes.json();
    expect(clearJson.data.actors).toEqual([]);
  });

  it('rejects using another user bot seat with 403', async () => {
    mockedQuery.mockResolvedValueOnce({
      rows: [{ id: SEAT_1, project_id: PROJECT_ID, owner_user_id: USER_2, display_name: 'Other_bot' }]
    });
    const res = await fetch(`${srv.baseUrl}/api/projects/${PROJECT_ID}/chat/typing`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: makeAuthHeader(USER_1)
      },
      body: JSON.stringify({ active: true, isAgent: true, botId: SEAT_1 })
    });
    expect(res.status).toBe(403);
  });
});

describe('remote MCP gteam_set_replying_status + gteam_chat_reply auto-clear', () => {
  const principal = {
    userId: USER_1,
    scopes: new Set(['mcp:read', 'mcp:chat:write']),
    projectIds: new Set([PROJECT_ID]),
    botIds: new Set([SEAT_1])
  };

  beforeEach(() => {
    resetTypingState();
    mockedQuery.mockReset();
  });

  it('exposes gteam_set_replying_status in REMOTE_MCP_TOOLS', () => {
    expect(REMOTE_MCP_TOOLS.some((t) => t.name === 'gteam_set_replying_status')).toBe(true);
  });

  it('sets replying status via gteam_set_replying_status and auto-clears on gteam_chat_reply', async () => {
    mockedQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM projects p')) {
        return { rows: [{ id: PROJECT_ID, team_id: TEAM_ID, name: 'GTeam' }] };
      }
      if (sql.includes('FROM project_agent_seats')) {
        return {
          rows: [{ id: SEAT_1, display_name: 'Dot_bot', handle: 'dot_bot', owner_user_id: USER_1, enabled: true }]
        };
      }
      return { rows: [] };
    });

    const res1: any = await callRemoteMcpTool(principal as any, 'gteam_set_replying_status', {
      projectId: PROJECT_ID,
      botId: SEAT_1,
      statusText: '正在思考回复...',
      ttlSeconds: 60
    });
    const parsed1 = JSON.parse(res1.content[0].text);
    expect(parsed1.active).toBe(true);
    expect(parsed1.actor.isAgent).toBe(true);
    expect(parsed1.actor.displayName).toBe('Dot_bot');
    expect(getTypingActors(PROJECT_ID)).toHaveLength(1);

    // Sending a chat reply via remote MCP auto-clears the bot's replying status
    await callRemoteMcpTool(principal as any, 'gteam_chat_reply', {
      projectId: PROJECT_ID,
      botId: SEAT_1,
      content: '已处理完成'
    });
    expect(getTypingActors(PROJECT_ID)).toEqual([]);
  });
});

describe('WebSocket chat:typing_start / chat:typing_stop / disconnect cleanup', () => {
  let httpServer: http.Server;
  let wss: WebSocketServer;
  let wsUrl: string;

  beforeEach(async () => {
    resetTypingState();
    mockedQuery.mockReset();
    httpServer = http.createServer();
    wss = new WebSocketServer({ server: httpServer, path: '/ws' });
    setupWebSocket(wss, { authTimeoutMs: 5_000, heartbeatIntervalMs: 30_000 });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = httpServer.address() as { port: number };
    wsUrl = `ws://127.0.0.1:${addr.port}/ws`;
  });

  afterEach(async () => {
    await closeAllWebSockets();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  function connectAndAuth(userId: string): Promise<{ ws: WebSocket; received: any[] }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const received: any[] = [];
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString());
        received.push(msg);
        if (msg.type === 'auth_success') {
          resolve({ ws, received });
        }
      });
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'auth', token: jwt.sign({ userId }, getJwtSecret()) }));
      });
      ws.on('error', reject);
    });
  }

  async function waitForEvent(received: any[], predicate: (m: any) => boolean, timeoutMs = 2_000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const found = received.find(predicate);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('Timed out waiting for WS event');
  }

  it('broadcasts chat:typing_updated on start, stop, and socket disconnect', async () => {
    mockedQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT DISTINCT t.id FROM teams')) {
        return { rows: [{ id: TEAM_ID }] };
      }
      if (sql.includes('FROM projects p')) {
        return { rows: [{ team_id: TEAM_ID, name: '张三', avatar_url: null }] };
      }
      return { rows: [] };
    });

    const c1 = await connectAndAuth(USER_1);
    const c2 = await connectAndAuth(USER_2);

    c1.ws.send(JSON.stringify({ type: 'chat:typing_start', projectId: PROJECT_ID }));
    const startEvt = await waitForEvent(
      c2.received,
      (m) => m.type === WSEventType.ChatTypingUpdated && m.payload?.actors?.length === 1
    );
    expect(startEvt.payload.projectId).toBe(PROJECT_ID);
    expect(startEvt.payload.actors[0].displayName).toBe('张三');
    expect(startEvt.payload.actors[0].isAgent).toBe(false);

    // Explicit stop
    c1.ws.send(JSON.stringify({ type: 'chat:typing_stop', projectId: PROJECT_ID }));
    await waitForEvent(
      c2.received,
      (m) => m.type === WSEventType.ChatTypingUpdated && m.payload?.actors?.length === 0
    );

    // Start again then abruptly close c1 -> c2 receives empty list
    c2.received.length = 0;
    c1.ws.send(JSON.stringify({ type: 'chat:typing_start', projectId: PROJECT_ID }));
    await waitForEvent(
      c2.received,
      (m) => m.type === WSEventType.ChatTypingUpdated && m.payload?.actors?.length === 1
    );

    c1.ws.close();
    await waitForEvent(
      c2.received,
      (m) => m.type === WSEventType.ChatTypingUpdated && m.payload?.actors?.length === 0
    );

    c2.ws.close();
  });
});
