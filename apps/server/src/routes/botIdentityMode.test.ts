import express from 'express';
import http from 'http';
import jwt from 'jsonwebtoken';
import { query } from '../db';
import { broadcastEvent } from '../websocket';
import { recordBotEvent } from '../botEvents';
import { dispatchChatOutgoingWebhooks } from '../outgoingWebhooks';
import { avatarUrlForUser } from '../avatars';
import chatRouter from './chat';
import meBotWebhooksRouter from './meBotWebhooks';
import { callRemoteMcpTool } from '../mcp/remoteTools';

jest.mock('../db', () => ({
  query: jest.fn(),
  pool: { connect: jest.fn() }
}));

jest.mock('../websocket', () => ({
  broadcastEvent: jest.fn(),
  pushToUsers: jest.fn(),
  isRunnerOnline: jest.fn(() => false),
  sendToLatestRunner: jest.fn(() => false),
  setRunnerHandlers: jest.fn()
}));

jest.mock('../botEvents', () => ({
  recordBotEvent: jest.fn(async () => ({ id: 'evt-1' }))
}));

jest.mock('../outgoingWebhooks', () => ({
  dispatchBotTaskCreatedWebhooks: jest.fn(async () => {}),
  dispatchChatOutgoingWebhooks: jest.fn(async () => {}),
  buildSecretMask: jest.fn(() => ''),
  encryptWebhookSecret: jest.fn(() => ''),
  mapOutgoingWebhookRow: jest.fn((r: any) => r),
  normalizeWebhookEvents: jest.fn(() => []),
  sendTestOutgoingWebhook: jest.fn(async () => ({ ok: true })),
  validateWebhookUrl: jest.fn(() => ({ ok: true }))
}));

jest.mock('../mcp/events', () => ({
  ...jest.requireActual('../mcp/events'),
  dispatchMcpEventsForChatMessage: jest.fn(async () => {}),
  revokeMcpEventSubscription: jest.fn(async () => {})
}));

const mockedQuery = query as unknown as jest.Mock;
const mockedBroadcast = broadcastEvent as unknown as jest.Mock;
const mockedRecordBotEvent = recordBotEvent as unknown as jest.Mock;
const mockedDispatchWebhook = dispatchChatOutgoingWebhooks as unknown as jest.Mock;

const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-in-production';

const TEAM_ID = '11111111-1111-4111-8111-111111111111';
const PROJ_ID = '22222222-2222-4222-8222-222222222222';
const USER_C_ID = '33333333-3333-4333-8333-333333333333';
const USER_PEER_ID = '44444444-4444-4444-8444-444444444444';
const USER_OUTSIDER_ID = '55555555-5555-4555-8555-555555555555';
const SEAT_C_ID = '66666666-6666-4666-8666-666666666666';

function signToken(userId: string, name: string, email: string) {
  return jwt.sign({ userId, name, email }, JWT_SECRET);
}

interface MockState {
  users: Map<string, any>;
  seats: Map<string, any>;
  messages: any[];
  tasks: any[];
}

function createState(): MockState {
  const users = new Map<string, any>();
  users.set(USER_C_ID, {
    id: USER_C_ID,
    name: 'C语言',
    email: 'c@example.com',
    kind: 'human',
    avatar_storage_key: 'avatars/user-c.png',
    avatar_updated_at: '2026-12-28T10:00:00.000Z',
    bot_display_identity_mode: 'bot'
  });
  users.set(USER_PEER_ID, {
    id: USER_PEER_ID,
    name: '小明',
    email: 'ming@example.com',
    kind: 'human',
    avatar_storage_key: null,
    avatar_updated_at: null,
    bot_display_identity_mode: 'bot'
  });
  const seats = new Map<string, any>();
  seats.set(SEAT_C_ID, {
    id: SEAT_C_ID,
    project_id: PROJ_ID,
    team_id: TEAM_ID,
    owner_user_id: USER_C_ID,
    display_name: 'C语言_bot',
    handle: 'C语言_bot',
    role_label: '全栈',
    runner_mode: 'builtin_readonly',
    adapter_name: null,
    enabled: true,
    is_personal_bot: true,
    display_identity_mode: 'bot',
    created_at: '2026-12-28T09:00:00.000Z',
    updated_at: '2026-12-28T09:00:00.000Z'
  });
  return { users, seats, messages: [], tasks: [] };
}

function installDbMock(state: MockState) {
  mockedQuery.mockImplementation(async (sql: string, params: any[] = []) => {
    const q = sql.replace(/\s+/g, ' ').trim();

    // Token revocation check
    if (q.includes('token_valid_after') && q.includes('FROM users')) {
      return { rows: [{ token_valid_after: null }] };
    }

    // Project access check
    if (q.includes('FROM projects p') && q.includes('team_members')) {
      const [projectId, userId] = params;
      if (projectId !== PROJ_ID) return { rows: [] };
      if (userId === USER_C_ID || userId === USER_PEER_ID) {
        return {
          rows: [{
            team_id: TEAM_ID,
            member_id: userId,
            is_admin: userId === USER_C_ID,
            role: '全栈'
          }]
        };
      }
      return { rows: [{ team_id: TEAM_ID, member_id: null, is_admin: false, role: null }] };
    }

    // team_members lookup for ensureProjectPersonalBots / userEvents
    if (q.includes('FROM team_members tm') && q.includes('JOIN users u')) {
      return {
        rows: Array.from(state.users.values()).map((u) => ({
          id: u.id,
          name: u.name,
          email: u.email,
          bot_display_identity_mode: u.bot_display_identity_mode,
          role: '全栈'
        }))
      };
    }
    if (q.includes('FROM team_members tm WHERE tm.user_id = $1')) {
      const uid = String(params[0]);
      if (uid === USER_C_ID || uid === USER_PEER_ID) {
        return { rows: [{ team_id: TEAM_ID, role: '全栈', is_admin: uid === USER_C_ID, is_owner: uid === USER_C_ID }] };
      }
      return { rows: [] };
    }

    // Users updates / selects
    if (q.startsWith('UPDATE users SET bot_display_identity_mode = $1')) {
      const u = state.users.get(String(params[1]));
      if (u) u.bot_display_identity_mode = String(params[0]);
      return { rows: [] };
    }
    if (q.includes('FROM users WHERE id = ANY($1::uuid[])')) {
      const ids: string[] = params[0] || [];
      return { rows: ids.map((id) => state.users.get(String(id))).filter(Boolean) };
    }
    if (q.includes('FROM users WHERE id = $1')) {
      const u = state.users.get(String(params[0]));
      return { rows: u ? [u] : [] };
    }

    // Seats updates / inserts / selects
    if (q.startsWith('UPDATE project_agent_seats SET display_identity_mode = $1')) {
      const [mode, ownerId] = params;
      for (const s of state.seats.values()) {
        if (s.owner_user_id === String(ownerId) && s.is_personal_bot) {
          s.display_identity_mode = String(mode);
        }
      }
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO project_agent_seats') && q.includes('RETURNING *')) {
      const [projectId, teamId, ownerUserId, displayName, roleLabel, runnerMode, enabled, adapterName, hasAdapter, displayIdentityMode, hasIdentityMode] = params;
      let existing = Array.from(state.seats.values()).find(
        (s) => s.project_id === projectId && s.owner_user_id === ownerUserId
      );
      if (existing) {
        existing.display_name = displayName;
        existing.role_label = roleLabel;
        existing.runner_mode = runnerMode;
        existing.enabled = enabled;
        if (hasAdapter) existing.adapter_name = adapterName;
        if (hasIdentityMode) existing.display_identity_mode = displayIdentityMode;
      } else {
        existing = {
          id: '77777777-7777-4777-8777-777777777777',
          project_id: projectId,
          team_id: teamId,
          owner_user_id: ownerUserId,
          display_name: displayName,
          handle: displayName,
          role_label: roleLabel,
          runner_mode: runnerMode,
          adapter_name: adapterName,
          enabled,
          is_personal_bot: true,
          display_identity_mode: displayIdentityMode,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        };
        state.seats.set(existing.id, existing);
      }
      return { rows: [{ ...existing }] };
    }
    if (q.startsWith('INSERT INTO project_agent_seats')) {
      return { rows: [] };
    }
    if (q.includes('FROM project_agent_seats s LEFT JOIN users u ON u.id = s.owner_user_id WHERE s.project_id = $1')) {
      const list = Array.from(state.seats.values())
        .filter((s) => s.project_id === params[0])
        .map((s) => {
          const u = state.users.get(s.owner_user_id);
          return {
            ...s,
            owner_name: u?.name ?? null,
            owner_email: u?.email ?? null,
            owner_avatar_storage_key: u?.avatar_storage_key ?? null,
            owner_avatar_updated_at: u?.avatar_updated_at ?? null
          };
        });
      return { rows: list };
    }
    if (q.includes('FROM project_agent_seats WHERE project_id = $1 AND id = ANY($2::uuid[])')) {
      const ids: string[] = params[1] || [];
      return {
        rows: ids
          .map((id) => state.seats.get(String(id)))
          .filter((s) => s && s.project_id === params[0])
          .map((s) => ({ ...s }))
      };
    }
    if (q.includes('FROM project_agent_seats WHERE id = $1 AND project_id = $2 AND owner_user_id = $3 AND enabled = TRUE')) {
      const s = state.seats.get(String(params[0]));
      if (s && s.project_id === params[1] && s.owner_user_id === params[2] && s.enabled) {
        return { rows: [{ ...s }] };
      }
      return { rows: [] };
    }
    if (q.includes('FROM project_agent_seats WHERE id = $1 AND project_id = $2')) {
      const s = state.seats.get(String(params[0]));
      return { rows: s && s.project_id === params[1] ? [{ ...s }] : [] };
    }
    if (q.includes('FROM project_agent_seats WHERE project_id = $1 AND owner_user_id = $2')) {
      const list = Array.from(state.seats.values()).filter(
        (s) => s.project_id === params[0] && s.owner_user_id === params[1]
      );
      return { rows: list.map((s) => ({ ...s })) };
    }
    if (q.includes('FROM project_agent_seats WHERE project_id = $1 AND enabled = TRUE')) {
      const list = Array.from(state.seats.values()).filter(
        (s) => s.project_id === params[0] && s.enabled
      );
      return { rows: list.map((s) => ({ ...s })) };
    }
    if (q.includes('FROM project_agent_seats WHERE owner_user_id = $1')) {
      const list = Array.from(state.seats.values()).filter((s) => s.owner_user_id === params[0]);
      return { rows: list.map((s) => ({ ...s })) };
    }

    // Chat messages
    if (q.startsWith('INSERT INTO chat_messages')) {
      let row: any;
      if (q.includes("'agent'")) {
        row = {
          id: params[0],
          project_id: params[1],
          team_id: params[2],
          sender_user_id: params[3],
          sender_type: 'agent',
          sender_agent_seat_id: params[4],
          sender_name: params[5],
          content: params[6],
          message_kind: 'chat',
          reply_to_message_id: params[7],
          mentions_json: [],
          attachments_json: [],
          topics_json: [],
          root_thread_id: params[8],
          round: params[9],
          created_at: new Date().toISOString()
        };
      } else {
        row = {
          id: params[0],
          project_id: params[1],
          team_id: params[2],
          sender_user_id: params[3],
          sender_type: params[4],
          sender_agent_seat_id: params[5],
          sender_name: params[6],
          content: params[7],
          message_kind: params[8],
          reply_to_message_id: params[9],
          mentions_json: JSON.parse(params[10] || '[]'),
          attachments_json: JSON.parse(params[11] || '[]'),
          topics_json: [],
          root_thread_id: params[12],
          round: params[13],
          created_at: new Date().toISOString()
        };
      }
      state.messages.push(row);
      return { rows: [{ ...row }] };
    }
    if (q.includes('FROM chat_messages WHERE id = ANY($1::uuid[]) AND project_id = $2')) {
      const ids: string[] = params[0] || [];
      return {
        rows: state.messages.filter((m) => m.project_id === params[1] && ids.includes(String(m.id)))
      };
    }
    if (q.includes('FROM chat_messages WHERE id = $1 AND project_id = $2')) {
      const m = state.messages.find((x) => String(x.id) === String(params[0]) && x.project_id === params[1]);
      return { rows: m ? [{ ...m }] : [] };
    }
    if (q.includes('FROM chat_messages WHERE project_id = $1')) {
      const list = state.messages.filter((m) => m.project_id === params[0]);
      return { rows: [...list].reverse() };
    }

    // Reactions & Runner tasks
    if (q.includes('FROM chat_message_reactions') || q.startsWith('DELETE FROM chat_message_reactions') || q.startsWith('INSERT INTO chat_message_reactions')) {
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO agent_runner_tasks')) {
      const task = {
        id: '88888888-8888-4888-8888-' + String(state.tasks.length + 1).padStart(12, '0'),
        idempotency_key: params[0],
        project_id: params[1],
        team_id: params[2],
        seat_id: params[3],
        owner_user_id: params[4],
        trigger_message_id: params[5],
        reply_to_message_id: params[6],
        root_thread_id: params[7],
        round: params[8],
        status: 'queued',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      state.tasks.push(task);
      return { rows: [task] };
    }

    return { rows: [] };
  });
}

async function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/projects', chatRouter);
  app.use('/api/me', meBotWebhooksRouter);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as any;
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function reqJson(
  baseUrl: string,
  method: string,
  path: string,
  token?: string,
  body?: any
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  return { status: res.status, body: await res.json() };
}

describe('个人 Bot 账号身份模式 (Bot Account Identity Mode)', () => {
  let server: http.Server;
  let baseUrl: string;
  let state: MockState;
  const tokenC = signToken(USER_C_ID, 'C语言', 'c@example.com');
  const tokenPeer = signToken(USER_PEER_ID, '小明', 'ming@example.com');
  const tokenOutsider = signToken(USER_OUTSIDER_ID, '外部人员', 'out@example.com');
  const expectedAvatarUrl = avatarUrlForUser(
    USER_C_ID,
    'avatars/user-c.png',
    '2026-12-28T10:00:00.000Z'
  );

  beforeEach(async () => {
    jest.clearAllMocks();
    state = createState();
    installDbMock(state);
    const created = await createApp();
    server = created.server;
    baseUrl = created.baseUrl;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test('默认 bot 模式显示 昵称_bot 且无用户头像，开启 account 模式后返回绑定账号昵称与头像且严格保留 senderType=agent 和 Bot ID', async () => {
    // 1. Default mode: send as personal Bot
    const sentBot = await reqJson(baseUrl, 'POST', `/api/projects/${PROJ_ID}/chat/messages`, tokenC, {
      content: '默认模式回复',
      asAgentSeatId: SEAT_C_ID
    });
    expect(sentBot.status).toBe(201);
    expect(sentBot.body.data.senderType).toBe('agent');
    expect(sentBot.body.data.senderAgentSeatId).toBe(SEAT_C_ID);
    expect(sentBot.body.data.senderUserId).toBe(USER_C_ID);
    expect(sentBot.body.data.senderName).toBe('C语言_bot');
    expect(sentBot.body.data.senderAvatarUrl).toBeNull();

    // 2. Toggle to account mode via PUT /api/me/personal-bot/identity
    const toggleRes = await reqJson(baseUrl, 'PUT', '/api/me/personal-bot/identity', tokenC, {
      displayIdentityMode: 'account'
    });
    expect(toggleRes.status).toBe(200);
    expect(toggleRes.body.data.displayIdentityMode).toBe('account');
    expect(toggleRes.body.data.ownerName).toBe('C语言');
    expect(toggleRes.body.data.ownerAvatarUrl).toBe(expectedAvatarUrl);
    expect(state.users.get(USER_C_ID).bot_display_identity_mode).toBe('account');
    expect(state.seats.get(SEAT_C_ID).display_identity_mode).toBe('account');

    // Verify GET /api/projects/:projectId/agent-seats exposes displayIdentityMode + ownerAvatarUrl
    const seatsRes = await reqJson(baseUrl, 'GET', `/api/projects/${PROJ_ID}/agent-seats`, tokenPeer);
    expect(seatsRes.status).toBe(200);
    expect(seatsRes.body.data[0].displayIdentityMode).toBe('account');
    expect(seatsRes.body.data[0].ownerName).toBe('C语言');
    expect(seatsRes.body.data[0].ownerAvatarUrl).toBe(expectedAvatarUrl);

    // 3. Send a new message as personal Bot while in account mode
    const sentAccount = await reqJson(baseUrl, 'POST', `/api/projects/${PROJ_ID}/chat/messages`, tokenC, {
      content: '账号身份模式回复',
      asAgentSeatId: SEAT_C_ID
    });
    expect(sentAccount.status).toBe(201);
    expect(sentAccount.body.data.senderType).toBe('agent');
    expect(sentAccount.body.data.senderAgentSeatId).toBe(SEAT_C_ID);
    expect(sentAccount.body.data.senderUserId).toBe(USER_C_ID);
    expect(sentAccount.body.data.senderName).toBe('C语言');
    expect(sentAccount.body.data.senderAvatarUrl).toBe(expectedAvatarUrl);

    // 4. Quote-reply to that Bot message from peer -> verify replyTo formatting & chat.reply routing
    const peerReply = await reqJson(baseUrl, 'POST', `/api/projects/${PROJ_ID}/chat/messages`, tokenPeer, {
      content: '收到，继续跟进',
      replyToMessageId: sentAccount.body.data.id
    });
    expect(peerReply.status).toBe(201);
    expect(mockedRecordBotEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        seatId: SEAT_C_ID,
        eventType: 'chat.reply'
      })
    );

    // 5. History GET /api/projects/:projectId/chat/messages formats both messages & replyTo with bound account identity
    const history = await reqJson(baseUrl, 'GET', `/api/projects/${PROJ_ID}/chat/messages`, tokenPeer);
    expect(history.status).toBe(200);
    const msgs = history.body.data.messages;
    expect(msgs.length).toBe(3);
    expect(msgs[0].senderType).toBe('agent');
    expect(msgs[0].senderAgentSeatId).toBe(SEAT_C_ID);
    expect(msgs[0].senderName).toBe('C语言');
    expect(msgs[0].senderAvatarUrl).toBe(expectedAvatarUrl);

    expect(msgs[1].senderType).toBe('agent');
    expect(msgs[1].senderAgentSeatId).toBe(SEAT_C_ID);
    expect(msgs[1].senderName).toBe('C语言');
    expect(msgs[1].senderAvatarUrl).toBe(expectedAvatarUrl);

    expect(msgs[2].replyTo.senderName).toBe('C语言');
    expect(msgs[2].replyTo.senderType).toBe('agent');
    expect(msgs[2].replyTo.senderAgentSeatId).toBe(SEAT_C_ID);

    // 6. Toggle back to bot mode -> history reverts to C语言_bot and null avatar
    const revertRes = await reqJson(baseUrl, 'PUT', '/api/me/personal-bot/identity', tokenC, {
      displayIdentityMode: 'bot'
    });
    expect(revertRes.status).toBe(200);
    const historyAfterRevert = await reqJson(baseUrl, 'GET', `/api/projects/${PROJ_ID}/chat/messages`, tokenPeer);
    expect(historyAfterRevert.body.data.messages[1].senderName).toBe('C语言_bot');
    expect(historyAfterRevert.body.data.messages[1].senderAvatarUrl).toBeNull();
    expect(historyAfterRevert.body.data.messages[1].senderType).toBe('agent');
  });

  test('群聊 @ 路由：选择 Bot 入口路由到 Bot 席位；选择真人入口不误触发 Bot；纯文本 @绑定昵称 仅在 account 模式下触发 Bot', async () => {
    state.seats.get(SEAT_C_ID).display_identity_mode = 'account';

    // A. Selecting Bot entry in @ list (kind: 'agent_seat', id: SEAT_C_ID, label: 'C语言')
    const botMention = await reqJson(baseUrl, 'POST', `/api/projects/${PROJ_ID}/chat/messages`, tokenPeer, {
      content: '@C语言 帮我检查构建状态',
      mentions: [{ kind: 'agent_seat', id: SEAT_C_ID, label: 'C语言' }]
    });
    expect(botMention.status).toBe(201);
    expect(state.tasks.length).toBe(1);
    expect(state.tasks[0].seat_id).toBe(SEAT_C_ID);
    expect(mockedRecordBotEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        seatId: SEAT_C_ID,
        eventType: 'chat.mention'
      })
    );
    expect(mockedDispatchWebhook).toHaveBeenCalledWith(
      expect.objectContaining({
        mentionedBotOwnerUserIds: [USER_C_ID]
      })
    );

    // B. Selecting HUMAN member entry in @ list (kind: 'user', id: USER_C_ID, label: 'C语言') -> must NOT trigger Bot
    jest.clearAllMocks();
    state.tasks = [];
    const humanMention = await reqJson(baseUrl, 'POST', `/api/projects/${PROJ_ID}/chat/messages`, tokenPeer, {
      content: '@C语言 晚上吃什么',
      mentions: [{ kind: 'user', id: USER_C_ID, label: 'C语言' }]
    });
    expect(humanMention.status).toBe(201);
    expect(state.tasks.length).toBe(0);
    expect(mockedRecordBotEvent).not.toHaveBeenCalled();

    // C. Plain text @C语言 without explicit user mention while in account mode -> routes to Bot seat
    jest.clearAllMocks();
    const plainAccountMention = await reqJson(baseUrl, 'POST', `/api/projects/${PROJ_ID}/chat/messages`, tokenPeer, {
      content: '@C语言 查一下最新日志'
    });
    expect(plainAccountMention.status).toBe(201);
    expect(state.tasks.length).toBe(1);
    expect(state.tasks[0].seat_id).toBe(SEAT_C_ID);

    // D. Plain text @C语言 in default bot mode -> does NOT trigger Bot
    state.seats.get(SEAT_C_ID).display_identity_mode = 'bot';
    jest.clearAllMocks();
    state.tasks = [];
    const plainBotModeMention = await reqJson(baseUrl, 'POST', `/api/projects/${PROJ_ID}/chat/messages`, tokenPeer, {
      content: '@C语言 晚上好'
    });
    expect(plainBotModeMention.status).toBe(201);
    expect(state.tasks.length).toBe(0);
  });

  test('权限与参数校验：无效模式返回 400，未登录返回 401，非项目成员更新席位返回 403', async () => {
    const unauth = await reqJson(baseUrl, 'PUT', '/api/me/personal-bot/identity', undefined, {
      displayIdentityMode: 'account'
    });
    expect(unauth.status).toBe(401);

    const invalidMe = await reqJson(baseUrl, 'PUT', '/api/me/personal-bot/identity', tokenC, {
      displayIdentityMode: 'invalid_mode'
    });
    expect(invalidMe.status).toBe(400);

    const invalidSeat = await reqJson(baseUrl, 'PUT', `/api/projects/${PROJ_ID}/agent-seats/me`, tokenC, {
      displayName: 'C语言_bot',
      displayIdentityMode: 'weird'
    });
    expect(invalidSeat.status).toBe(400);

    const forbiddenSeat = await reqJson(baseUrl, 'PUT', `/api/projects/${PROJ_ID}/agent-seats/me`, tokenOutsider, {
      displayName: 'Outsider_bot',
      displayIdentityMode: 'account'
    });
    expect(forbiddenSeat.status).toBe(403);

    const okSeat = await reqJson(baseUrl, 'PUT', `/api/projects/${PROJ_ID}/agent-seats/me`, tokenC, {
      displayName: 'C语言_bot',
      displayIdentityMode: 'account'
    });
    expect(okSeat.status).toBe(200);
    expect(okSeat.body.data.displayIdentityMode).toBe('account');
  });

  test('Remote MCP gteam_chat_reply 在 account 模式下广播绑定账号昵称与头像，并保留 senderType=agent 与 Bot ID', async () => {
    state.seats.get(SEAT_C_ID).display_identity_mode = 'account';
    const principal: any = {
      userId: USER_C_ID,
      scopes: new Set(['mcp:chat:write']),
      projectIds: new Set([PROJ_ID]),
      botIds: new Set([SEAT_C_ID])
    };
    const result = await callRemoteMcpTool(principal, 'gteam_chat_reply', {
      projectId: PROJ_ID,
      botId: SEAT_C_ID,
      content: 'MCP 账号身份模式测试回复'
    });
    const parsed = JSON.parse((result.content[0] as any).text);
    expect(parsed.sent).toBe(true);
    expect(parsed.botId).toBe(SEAT_C_ID);
    expect(parsed.senderName).toBe('C语言');
    expect(parsed.senderAvatarUrl).toBe(expectedAvatarUrl);

    expect(mockedBroadcast).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          senderType: 'agent',
          senderAgentSeatId: SEAT_C_ID,
          senderUserId: USER_C_ID,
          senderName: 'C语言',
          senderAvatarUrl: expectedAvatarUrl
        })
      })
    );
  });
});
