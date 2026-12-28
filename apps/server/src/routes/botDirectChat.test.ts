import express from 'express';
import http from 'http';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';

jest.mock('../db', () => ({
  query: jest.fn()
}));

jest.mock('../websocket', () => ({
  broadcastToTeam: jest.fn(),
  broadcastToProject: jest.fn(),
  pushToUsers: jest.fn(),
  pushToUserRunner: jest.fn(() => false),
  WSEventType: {
    ChatMessageCreated: 'chat:message_created',
    ChatReactionUpdated: 'chat:reaction_updated',
    RunnerTaskUpdated: 'runner:task_updated',
    RunnerTaskAssigned: 'runner:task_assigned',
    RunnerTaskDispatch: 'runner:task_dispatch'
  }
}));

import { query } from '../db';
import chatRoutes from './chat';
import botEventsRoutes from './botEvents';
import { recordBotEvent } from '../botEvents';
import { doesMessageMentionTargetUser } from '../outgoingWebhooks';

const mockedQuery = query as jest.MockedFunction<typeof query>;

const TEAM_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const USER_A = '33333333-3333-4333-8333-333333333333';
const USER_B = '44444444-4444-4444-8444-444444444444';
const SEAT_A = '55555555-5555-4555-8555-555555555555';
const SEAT_B = '66666666-6666-4666-8666-666666666666';

function signToken(userId: string, name: string) {
  return jwt.sign({ userId, email: `${name.toLowerCase()}@example.com`, name }, process.env.JWT_SECRET || 'dev-secret-change-in-production', {
    expiresIn: '1h'
  });
}

async function reqJson(
  server: http.Server,
  method: string,
  path: string,
  token: string,
  body?: unknown
): Promise<{ status: number; body: any }> {
  const address = server.address() as { port: number };
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  return await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: address.port,
        path,
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(payload
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: res.statusCode || 0, body: text ? JSON.parse(text) : null });
          } catch {
            resolve({ status: res.statusCode || 0, body: text });
          }
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('单人/单 Bot 默认直聊 与 锁定对话 Bot 的结构化提及路由', () => {
  let server: http.Server;
  const tokenA = signToken(USER_A, 'Alice');
  const tokenB = signToken(USER_B, 'Bob');

  let seats: any[];
  let messages: any[];
  let tasks: any[];
  let reactions: any[];
  let botEvents: any[];
  let nextEventId: number;
  let humanMembers: any[];

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/projects', chatRoutes);
    app.use('/api/bots', botEventsRoutes);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    jest.clearAllMocks();
    seats = [
      {
        id: SEAT_A,
        project_id: PROJECT_ID,
        team_id: TEAM_ID,
        owner_user_id: USER_A,
        display_name: 'Alice_bot',
        handle: 'Alice_bot',
        role_label: '后端',
        runner_mode: 'builtin_readonly',
        enabled: true,
        is_personal_bot: true
      },
      {
        id: SEAT_B,
        project_id: PROJECT_ID,
        team_id: TEAM_ID,
        owner_user_id: USER_B,
        display_name: 'Bob_bot',
        handle: 'Bob_bot',
        role_label: '前端',
        runner_mode: 'builtin_readonly',
        enabled: true,
        is_personal_bot: true
      }
    ];
    messages = [];
    tasks = [];
    reactions = [];
    botEvents = [];
    nextEventId = 1;
    humanMembers = [
      { id: USER_A, name: 'Alice', email: 'alice@example.com', role: '后端' },
      { id: USER_B, name: 'Bob', email: 'bob@example.com', role: '前端' }
    ];

    mockedQuery.mockImplementation(async (sqlRaw: any, params: any[] = []) => {
      const sql = String(sqlRaw).replace(/\s+/g, ' ').trim();

      // token revocation check
      if (sql.includes('token_valid_after')) {
        return { rows: [{ token_valid_after: null }] } as any;
      }
      // project access
      if (sql.includes('FROM projects p') && sql.includes('team_members')) {
        return {
          rows: [{ id: PROJECT_ID, team_id: TEAM_ID, member_id: params[1], is_admin: true, role: '成员' }]
        } as any;
      }
      if (sql.includes('FROM team_members tm') && sql.includes('JOIN users u')) {
        return { rows: humanMembers } as any;
      }
      if (sql.startsWith('INSERT INTO project_agent_seats')) {
        return { rows: [] } as any;
      }
      if (sql.includes('FROM project_agent_seats') && sql.includes('WHERE id = $1')) {
        const found = seats.find((s) => s.id === params[0]);
        return { rows: found ? [found] : [] } as any;
      }
      if (sql.includes('FROM project_agent_seats') && sql.includes('owner_user_id = $2')) {
        return { rows: seats.filter((s) => s.owner_user_id === params[1]) } as any;
      }
      if (sql.includes('FROM project_agent_seats')) {
        return { rows: seats } as any;
      }
      if (sql.startsWith('SELECT id, name, email')) {
        const uid = params[0];
        return {
          rows: [{ id: uid, name: uid === USER_A ? 'Alice' : 'Bob', email: 'u@example.com' }]
        } as any;
      }
      if (sql.startsWith('SELECT * FROM chat_messages WHERE id = $1')) {
        const found = messages.find((m) => m.id === params[0]);
        return { rows: found ? [found] : [] } as any;
      }
      if (sql.startsWith('SELECT id, sender_name, sender_type, sender_agent_seat_id')) {
        const found = messages.find((m) => m.id === params[0]);
        return { rows: found ? [found] : [] } as any;
      }
      if (sql.startsWith('INSERT INTO chat_messages')) {
        const isArtifact = sql.includes("'artifact'");
        const row = isArtifact
          ? {
              id: params[0],
              project_id: params[1],
              team_id: params[2],
              sender_user_id: params[3],
              sender_type: 'agent',
              sender_agent_seat_id: params[4],
              sender_name: params[5],
              content: params[6],
              message_kind: 'artifact',
              reply_to_message_id: params[7],
              mentions_json: [],
              attachments_json: [],
              topics_json: [],
              root_thread_id: params[8],
              round: params[9] ?? 1,
              created_at: new Date().toISOString()
            }
          : {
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
        messages.push(row);
        return { rows: [row] } as any;
      }
      if (sql.startsWith('INSERT INTO agent_runner_tasks')) {
        const row = {
          id: randomUUID(),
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
          decision_status: 'pending_claim',
          summary: null,
          result_markdown: null,
          result_doc_id: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        };
        tasks.push(row);
        return { rows: [row] } as any;
      }
      if (sql.startsWith('SELECT * FROM agent_runner_tasks WHERE id = $1')) {
        const found = tasks.find((t) => t.id === params[0]);
        return { rows: found ? [found] : [] } as any;
      }
      if (sql.startsWith('UPDATE agent_runner_tasks SET summary')) {
        const t = tasks.find((x) => x.id === params[1]);
        if (t) t.summary = params[0];
        return { rows: t ? [t] : [] } as any;
      }
      if (sql.startsWith('UPDATE agent_runner_tasks SET status =')) {
        const t = tasks.find((x) => x.id === params[0]);
        if (!t) return { rows: [] } as any;
        if (sql.includes("decision_status = 'ready_for_review'")) {
          t.status = 'completed';
          t.decision_status = 'ready_for_review';
          t.result_markdown = params[2];
          t.result_doc_id = params[3];
        } else {
          t.status = params[2];
          t.decision_status = params[3];
        }
        return { rows: [t] } as any;
      }
      if (sql.startsWith('INSERT INTO chat_message_reactions') || sql.includes('FROM chat_message_reactions')) {
        if (sql.startsWith('INSERT INTO chat_message_reactions')) {
          reactions.push({
            id: randomUUID(),
            message_id: params[2],
            actor_seat_id: params[3],
            actor_name: params[4],
            emoji: params[5],
            code: params[6],
            label: params[7],
            task_id: params[8],
            actor_type: 'agent_seat',
            created_at: new Date().toISOString()
          });
        }
        return { rows: reactions.filter((r) => r.message_id === params[1] || r.message_id === params[2]) } as any;
      }
      if (sql.startsWith('INSERT INTO bot_events')) {
        const row = {
          id: nextEventId++,
          event_uid: params[0],
          event_type: params[1],
          owner_user_id: params[2],
          team_id: params[3],
          project_id: params[4],
          seat_id: params[5],
          bot_handle: params[6],
          message_id: params[7],
          reply_to_message_id: params[8],
          task_id: params[9],
          sender_user_id: params[10],
          sender_name: params[11],
          sender_type: params[12],
          content: params[13],
          payload_json: JSON.parse(params[14] || '{}'),
          project_name: 'Demo Project',
          created_at: new Date().toISOString()
        };
        botEvents.push(row);
        return { rows: [row] } as any;
      }
      if (sql.includes('SELECT COALESCE(MAX(id), 0) AS max_id FROM bot_events')) {
        const owned = botEvents.filter((e) => e.owner_user_id === params[0]);
        const maxId = owned.reduce((acc, e) => Math.max(acc, e.id), 0);
        return { rows: [{ max_id: maxId }] } as any;
      }
      if (sql.includes('FROM bot_events e')) {
        let list = botEvents.filter((e) => e.owner_user_id === params[0]);
        let idx = 1;
        if (sql.includes('e.id > $')) {
          const sinceId = Number(params[idx++]);
          list = list.filter((e) => e.id > sinceId);
        } else if (sql.includes('e.created_at > $')) {
          const sinceTs = new Date(params[idx++]).getTime();
          list = list.filter((e) => new Date(e.created_at).getTime() > sinceTs);
        }
        if (sql.includes('e.seat_id = $')) {
          const seatId = params[idx++];
          list = list.filter((e) => e.seat_id === seatId);
        }
        if (sql.includes("LOWER(COALESCE(e.bot_handle, '')) = $")) {
          const handle = String(params[idx++]).toLowerCase();
          list = list.filter((e) => String(e.bot_handle || '').toLowerCase() === handle);
        }
        if (sql.includes('e.project_id = $')) {
          const pid = params[idx++];
          list = list.filter((e) => e.project_id === pid);
        }
        const limit = Number(params[idx] ?? 20);
        list = [...list].sort((a, b) => a.id - b.id).slice(0, limit);
        return { rows: list } as any;
      }
      if (sql.includes('FROM outgoing_webhooks')) {
        return { rows: [] } as any;
      }
      return { rows: [] } as any;
    });
  });


  const soloHumans = () => [{ id: USER_A, name: 'Alice', email: 'alice@example.com', role: '后端' }];

  test('单人 + 单 Bot：人类普通消息免 @ 自动路由到唯一 Bot（任务 + chat.mention/bot_task.created 事件 + 已收到回执）', async () => {
    humanMembers = soloHumans();
    seats = seats.filter((s) => s.id === SEAT_A);

    const res = await reqJson(server, 'POST', `/api/projects/${PROJECT_ID}/chat/messages`, tokenA, {
      content: '帮我看看今天的进度'
    });
    expect(res.status).toBe(201);
    expect(res.body.data.senderType).toBe('user');
    // 不改写正文，也不把自动路由写进存储的 mentions
    expect(res.body.data.content).toBe('帮我看看今天的进度');
    expect(res.body.data.mentions).toEqual([]);

    expect(tasks.length).toBe(1);
    expect(tasks[0].seat_id).toBe(SEAT_A);
    expect(tasks[0].trigger_message_id).toBe(res.body.data.id);

    const types = botEvents.filter((e) => e.seat_id === SEAT_A).map((e) => e.event_type);
    expect(types).toContain('chat.mention');
    expect(types).toContain('bot_task.created');

    const receipt = reactions.find((r) => r.message_id === res.body.data.id && r.actor_seat_id === SEAT_A);
    expect(receipt).toBeTruthy();
    expect(receipt.label).toBe('已收到');
    expect(receipt.code).toBe('bot_received');
  });

  test('多人团队：人类普通消息不自动触发任何 Bot', async () => {
    const res = await reqJson(server, 'POST', `/api/projects/${PROJECT_ID}/chat/messages`, tokenA, {
      content: '大家下午好'
    });
    expect(res.status).toBe(201);
    expect(tasks.length).toBe(0);
    expect(botEvents.length).toBe(0);
    expect(reactions.length).toBe(0);
  });

  test('多人团队但只剩 1 个启用 Bot：仍不自动触发（避免打扰人类之间的对话）', async () => {
    seats = seats.map((s) => (s.id === SEAT_B ? { ...s, enabled: false } : s));
    const res = await reqJson(server, 'POST', `/api/projects/${PROJECT_ID}/chat/messages`, tokenA, {
      content: 'Bob 在吗'
    });
    expect(res.status).toBe(201);
    expect(tasks.length).toBe(0);
  });

  test('单人但有多个启用 Bot：不自动触发（目标不唯一）', async () => {
    humanMembers = soloHumans();
    const res = await reqJson(server, 'POST', `/api/projects/${PROJECT_ID}/chat/messages`, tokenA, {
      content: '你好'
    });
    expect(res.status).toBe(201);
    expect(tasks.length).toBe(0);
  });

  test('Agent 发送的消息永不触发默认直聊（防循环）', async () => {
    humanMembers = soloHumans();
    seats = seats.filter((s) => s.id === SEAT_A);
    const res = await reqJson(server, 'POST', `/api/projects/${PROJECT_ID}/chat/messages`, tokenA, {
      content: '这是 Bot 的回复，没有 @ 任何人',
      asAgentSeatId: SEAT_A
    });
    expect(res.status).toBe(201);
    expect(res.body.data.senderType).toBe('agent');
    expect(tasks.length).toBe(0);
    expect(botEvents.length).toBe(0);
  });

  test('单人 + 单 Bot：显式 @ 人类成员或引用回复人类消息时不自动触发', async () => {
    humanMembers = soloHumans();
    seats = seats.filter((s) => s.id === SEAT_A);

    const humanMention = await reqJson(server, 'POST', `/api/projects/${PROJECT_ID}/chat/messages`, tokenA, {
      content: '看一下这个',
      mentions: [{ kind: 'user', id: USER_B, label: 'Bob' }]
    });
    expect(humanMention.status).toBe(201);
    expect(tasks.length).toBe(0);

    const textMention = await reqJson(server, 'POST', `/api/projects/${PROJECT_ID}/chat/messages`, tokenA, {
      content: '@Bob 看一下这个'
    });
    expect(textMention.status).toBe(201);
    expect(tasks.length).toBe(0);

    const reply = await reqJson(server, 'POST', `/api/projects/${PROJECT_ID}/chat/messages`, tokenA, {
      content: '补充一句',
      replyToMessageId: humanMention.body.data.id
    });
    expect(reply.status).toBe(201);
    expect(tasks.length).toBe(0);
  });

  test('锁定对话 Bot：正文不含 @ 但 mentions 带 kind=agent_seat 时路由到该席位（多人团队同样生效）', async () => {
    const res = await reqJson(server, 'POST', `/api/projects/${PROJECT_ID}/chat/messages`, tokenA, {
      content: '继续刚才的话题',
      mentions: [{ kind: 'agent_seat', id: SEAT_B, label: 'Bob_bot' }]
    });
    expect(res.status).toBe(201);
    expect(res.body.data.content).toBe('继续刚才的话题');
    expect(tasks.length).toBe(1);
    expect(tasks[0].seat_id).toBe(SEAT_B);
    expect(tasks[0].owner_user_id).toBe(USER_B);
    const types = botEvents.filter((e) => e.seat_id === SEAT_B).map((e) => e.event_type);
    expect(types).toContain('chat.mention');
    expect(types).toContain('bot_task.created');
    const receipt = reactions.find((r) => r.message_id === res.body.data.id && r.actor_seat_id === SEAT_B);
    expect(receipt?.label).toBe('已收到');

    expect(
      doesMessageMentionTargetUser(
        { id: USER_B, name: 'Bob', email: 'bob@example.com', botHandle: 'Bob_bot' },
        [{ kind: 'agent_seat', id: SEAT_B, label: 'Bob_bot' }],
        '继续刚才的话题',
        'personal_bot'
      )
    ).toBe(true);
  });

  test('锁定对话 Bot：Bot 以 agent 身份回复时不会因为结构化提及自触发', async () => {
    const res = await reqJson(server, 'POST', `/api/projects/${PROJECT_ID}/chat/messages`, tokenA, {
      content: '收到',
      asAgentSeatId: SEAT_A,
      mentions: [{ kind: 'agent_seat', id: SEAT_A, label: 'Alice_bot' }]
    });
    expect(res.status).toBe(201);
    expect(tasks.length).toBe(0);
  });
});
