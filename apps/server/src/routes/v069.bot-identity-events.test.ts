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
import { dispatchChatOutgoingWebhooks } from '../outgoingWebhooks';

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

describe('v0.6.9 Bot 回复身份、引用路由与轻量本地拉取/长轮询事件流', () => {
  let server: http.Server;
  const tokenA = signToken(USER_A, 'Alice');
  const tokenB = signToken(USER_B, 'Bob');

  let seats: any[];
  let messages: any[];
  let tasks: any[];
  let reactions: any[];
  let botEvents: any[];
  let nextEventId: number;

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
        return {
          rows: [
            { id: USER_A, name: 'Alice', email: 'alice@example.com', role: '后端' },
            { id: USER_B, name: 'Bob', email: 'bob@example.com', role: '前端' }
          ]
        } as any;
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
            task_id: params[5],
            emoji: params[6],
            code: params[7],
            label: params[8],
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

  test('asBot=true / taskId / complete(publishToChat) 均以 Bot 自身身份发言，且引用回复自动路由回该 Bot 并写入事件', async () => {
    // 1. Alice @Bob_bot
    const mentionRes = await reqJson(server, 'POST', `/api/projects/${PROJECT_ID}/chat/messages`, tokenA, {
      content: '@Bob_bot 请帮我核对一下发布清单'
    });
    expect(mentionRes.status).toBe(201);
    expect(tasks.length).toBe(1);
    const firstTask = tasks[0];
    expect(firstTask.seat_id).toBe(SEAT_B);

    // 2. Bob 通过 MCP 以 asBot=true 回复该消息
    const botReply = await reqJson(server, 'POST', `/api/projects/${PROJECT_ID}/chat/messages`, tokenB, {
      content: '已核对完成，5 项清单全部通过。',
      replyToMessageId: mentionRes.body.data.id,
      asBot: true
    });
    expect(botReply.status).toBe(201);
    expect(botReply.body.data.senderType).toBe('agent');
    expect(botReply.body.data.senderAgentSeatId).toBe(SEAT_B);
    expect(botReply.body.data.senderName).toBe('Bob_bot');

    // 3. Alice 引用 Bob_bot 的回复（正文不写 @Bob_bot）-> 必须自动路由回 Bob_bot！
    const quoteReply = await reqJson(server, 'POST', `/api/projects/${PROJECT_ID}/chat/messages`, tokenA, {
      content: '第 3 项再补充一下版本号',
      replyToMessageId: botReply.body.data.id
    });
    expect(quoteReply.status).toBe(201);
    expect(quoteReply.body.data.replyTo.senderType).toBe('agent');
    expect(quoteReply.body.data.replyTo.senderAgentSeatId).toBe(SEAT_B);
    expect(tasks.length).toBe(2);
    expect(tasks[1].seat_id).toBe(SEAT_B);
    expect(tasks[1].owner_user_id).toBe(USER_B);
    expect(tasks[1].reply_to_message_id).toBe(botReply.body.data.id);

    // 4. Bob 通过 complete + publishToChat=true 提交并发布 -> 同样是 Bob_bot 身份
    const completeRes = await reqJson(
      server,
      'POST',
      `/api/projects/${PROJECT_ID}/runner-tasks/${tasks[1].id}/complete`,
      tokenB,
      {
        resultMarkdown: '已补充 v0.6.9 版本号。',
        publishToChat: true
      }
    );
    expect(completeRes.status).toBe(200);
    expect(completeRes.body.data.publishedMessage.senderType).toBe('agent');
    expect(completeRes.body.data.publishedMessage.senderAgentSeatId).toBe(SEAT_B);
    expect(completeRes.body.data.publishedMessage.senderName).toBe('Bob_bot');

    // 5. Bob 通过已完成任务的 taskId 补发群消息 -> 仍以 Bob_bot 身份发出（不报 409）
    const followUp = await reqJson(server, 'POST', `/api/projects/${PROJECT_ID}/chat/messages`, tokenB, {
      content: '顺便同步了 changelog。',
      taskId: tasks[1].id
    });
    expect(followUp.status).toBe(201);
    expect(followUp.body.data.senderType).toBe('agent');
    expect(followUp.body.data.senderName).toBe('Bob_bot');

    // 6. Bob_bot 引用自己的消息不能自循环建新任务
    const taskCountBefore = tasks.length;
    const selfQuote = await reqJson(server, 'POST', `/api/projects/${PROJECT_ID}/chat/messages`, tokenB, {
      content: '补充说明',
      replyToMessageId: botReply.body.data.id,
      asBot: true
    });
    expect(selfQuote.status).toBe(201);
    expect(tasks.length).toBe(taskCountBefore);

    // 7. 检查 Bob 的 bot_events 包含 chat.mention、bot_task.created 与 chat.reply
    const feed = await reqJson(server, 'GET', '/api/bots/events?limit=20', tokenB);
    expect(feed.status).toBe(200);
    const types = feed.body.data.events.map((e: any) => e.eventType);
    expect(types).toContain('chat.mention');
    expect(types).toContain('chat.reply');
    expect(types).toContain('bot_task.created');
    expect(Number(feed.body.data.nextCursor)).toBeGreaterThan(0);

    // 8. 游标分页：用 nextCursor 再拉取返回空
    const nextFeed = await reqJson(
      server,
      'GET',
      `/api/bots/events?since=${feed.body.data.nextCursor}`,
      tokenB
    );
    expect(nextFeed.status).toBe(200);
    expect(nextFeed.body.data.events).toEqual([]);
    expect(nextFeed.body.data.nextCursor).toBe(feed.body.data.nextCursor);
  });

  test('普通人类消息互引不触发 Bot 任务与 Bot 事件（向后兼容）', async () => {
    const m1 = await reqJson(server, 'POST', `/api/projects/${PROJECT_ID}/chat/messages`, tokenB, {
      content: '今天下午三点开会'
    });
    expect(m1.status).toBe(201);
    expect(m1.body.data.senderType).toBe('user');

    const m2 = await reqJson(server, 'POST', `/api/projects/${PROJECT_ID}/chat/messages`, tokenA, {
      content: '收到，准时参加',
      replyToMessageId: m1.body.data.id
    });
    expect(m2.status).toBe(201);
    expect(tasks.length).toBe(0);
    expect(botEvents.length).toBe(0);
  });

  test('GET /api/bots/events 支持长轮询即时唤醒、超时返回与参数校验', async () => {
    // 非法 botId 返回 400
    const bad = await reqJson(server, 'GET', '/api/bots/events?botId=not-a-uuid', tokenB);
    expect(bad.status).toBe(400);

    // 超时无事件返回空数组
    const emptyWait = await reqJson(server, 'GET', '/api/bots/events?since=0&waitMs=60', tokenB);
    expect(emptyWait.status).toBe(200);
    expect(emptyWait.body.data.events).toEqual([]);

    // 长轮询等待期间写入新事件 -> 立刻唤醒返回
    const startedAt = Date.now();
    const waitPromise = reqJson(
      server,
      'GET',
      `/api/bots/events?since=0&botHandle=Bob_bot&waitMs=3000`,
      tokenB
    );
    setTimeout(() => {
      void recordBotEvent({
        eventType: 'chat.reply',
        ownerUserId: USER_B,
        teamId: TEAM_ID,
        projectId: PROJECT_ID,
        seatId: SEAT_B,
        botHandle: 'Bob_bot',
        messageId: randomUUID(),
        senderUserId: USER_A,
        senderName: 'Alice',
        senderType: 'user',
        content: '引用了 Bob_bot 的回复'
      });
    }, 60);

    const woke = await waitPromise;
    const elapsed = Date.now() - startedAt;
    expect(woke.status).toBe(200);
    expect(woke.body.data.events.length).toBe(1);
    expect(woke.body.data.events[0].eventType).toBe('chat.reply');
    expect(woke.body.data.events[0].botHandle).toBe('Bob_bot');
    expect(woke.body.data.nextCursor).toBe('1');
    expect(elapsed).toBeLessThan(2000);
  });

  test('dispatchChatOutgoingWebhooks 在引用 Bot 回复时触发 personal_bot 的 chat.reply', async () => {
    const delivered: Array<{ url: string; event: string; payload: any }> = [];
    mockedQuery.mockImplementationOnce(async () => ({
      rows: [
        {
          id: 'wh-1',
          name: 'Bob Bot Webhook',
          url: 'https://example.com/hook',
          target_type: 'personal_bot',
          target_user_id: USER_B,
          target_bot_handle: 'Bob_bot',
          target_user_name: 'Bob',
          target_user_email: 'bob@example.com',
          project_name: 'Demo',
          events: ['chat.reply'],
          secret_enc: null,
          enabled: true
        }
      ]
    }) as any);

    const count = await dispatchChatOutgoingWebhooks(
      {
        projectId: PROJECT_ID,
        teamId: TEAM_ID,
        messageId: randomUUID(),
        senderUserId: USER_A,
        senderName: 'Alice',
        senderType: 'user',
        content: '继续追问一下',
        mentions: [],
        replyToMessageId: randomUUID(),
        parentMessage: {
          id: randomUUID(),
          sender_user_id: null,
          sender_type: 'agent',
          sender_agent_seat_id: SEAT_B,
          sender_name: 'Bob_bot',
          content: '上一条 Bot 回复'
        },
        parentBotSeatId: SEAT_B,
        parentBotOwnerUserId: USER_B,
        parentBotHandle: 'Bob_bot',
        createdAt: new Date().toISOString()
      },
      {
        retryDelaysMs: [0],
        fetchImpl: (async (url: any, init: any) => {
          delivered.push({
            url: String(url),
            event: init.headers['X-GTeam-Event'],
            payload: JSON.parse(init.body)
          });
          return { ok: true, status: 200, text: async () => 'ok' } as any;
        }) as any
      }
    );

    expect(count).toBe(1);
    expect(delivered.length).toBe(1);
    expect(delivered[0].event).toBe('chat.reply');
    expect(delivered[0].payload.botHandle).toBe('Bob_bot');
  });
});
