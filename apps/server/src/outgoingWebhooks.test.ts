import { createHmac } from 'crypto';
import express from 'express';
import http from 'http';
import jwt from 'jsonwebtoken';

jest.mock('./db', () => ({
  query: jest.fn(),
  getClient: jest.fn()
}));

import { query } from './db';
import { resolveJwtSecret } from './config';
import adminRouter from './routes/admin';
import meBotWebhooksRouter from './routes/meBotWebhooks';
import {
  buildSecretMask,
  buildWebhookSignatureHeader,
  dispatchBotTaskCreatedWebhooks,
  dispatchChatOutgoingWebhooks,
  doesMessageMentionTargetUser,
  encryptWebhookSecret,
  mapOutgoingWebhookRow,
  normalizeWebhookEvents,
  normalizeWebhookTargetType,
  postWebhookPayload,
  validateWebhookUrl
} from './outgoingWebhooks';

const mockQuery = query as jest.MockedFunction<typeof query>;
const JWT_SECRET = resolveJwtSecret();

const USER_ADMIN = '11111111-1111-4111-8111-111111111111';
const USER_BOT = '22222222-2222-4222-8222-222222222222';
const PROJ_1 = '33333333-3333-4333-8333-333333333333';
const TEAM_1 = '44444444-4444-4444-8444-444444444444';
const HOOK_1 = '55555555-5555-4555-8555-555555555555';
const MSG_1 = '66666666-6666-4666-8666-666666666666';
const MSG_PARENT = '77777777-7777-4777-8777-777777777777';
const TASK_1 = '88888888-8888-4888-8888-888888888888';
const SEAT_1 = '99999999-9999-4999-8999-999999999999';

function makeToken(userId: string, email = 'admin@example.com') {
  return jwt.sign({ userId, email, name: 'Admin' }, JWT_SECRET, { expiresIn: '1h' });
}

describe('v0.6.5 Outgoing Webhooks（账号 + 个人 *_bot）核心逻辑与管理/自配置接口', () => {
  let server: http.Server;
  let baseUrl = '';

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/admin', adminRouter);
    app.use('/api/me', meBotWebhooksRouter);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('listen failed');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    process.env.SYSTEM_ADMIN_EMAILS = 'admin@example.com';
    mockQuery.mockReset();
  });

  async function req(method: string, path: string, token: string, body?: any) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, json };
  }

  test('URL、targetType、事件类型与密钥掩码校验', () => {
    expect(validateWebhookUrl('https://hooks.example.com/gteam').ok).toBe(true);
    expect(validateWebhookUrl('http://127.0.0.1:9000/hook').ok).toBe(true);
    expect(validateWebhookUrl('ftp://hooks.example.com/gteam').ok).toBe(false);
    expect(validateWebhookUrl('http://169.254.169.254/latest/meta-data/').ok).toBe(false);

    expect(normalizeWebhookTargetType('user')).toEqual({ ok: true, targetType: 'user' });
    expect(normalizeWebhookTargetType('bot')).toEqual({ ok: true, targetType: 'personal_bot' });
    expect(normalizeWebhookTargetType('personal_bot')).toEqual({ ok: true, targetType: 'personal_bot' });
    expect(normalizeWebhookTargetType('other').ok).toBe(false);

    expect(normalizeWebhookEvents(undefined)).toEqual({ ok: true, events: ['chat.mention', 'chat.reply'] });
    expect(normalizeWebhookEvents(['mention', 'bot_task.created'])).toEqual({
      ok: true,
      events: ['chat.mention', 'bot_task.created']
    });
    expect(normalizeWebhookEvents([]).ok).toBe(false);
    expect(normalizeWebhookEvents(['invalid_evt']).ok).toBe(false);

    expect(buildSecretMask('whsec_12345678abcd')).toBe('****abcd');
    expect(buildSecretMask('short')).toBe('****');
  });

  test('HMAC-SHA256 签名格式兼容 Stripe 风格 t=<unix>,v1=<hex>', () => {
    const body = JSON.stringify({ event: 'chat.mention', content: '@通用小助手 你好' });
    const secret = 'whsec_test_123456';
    const ts = 1766643600;
    const header = buildWebhookSignatureHeader(body, secret, ts);
    const expected = createHmac('sha256', secret).update(`${ts}.${body}`, 'utf8').digest('hex');
    expect(header).toBe(`t=${ts},v1=${expected}`);
  });

  test('提及匹配支持普通账号与个人 *_bot', () => {
    const target = { id: USER_BOT, name: '通用小助手', email: 'helper@example.com', botHandle: '通用小助手_bot' };
    expect(doesMessageMentionTargetUser(target, [], '请 @通用小助手 看下', 'user')).toBe(true);
    expect(doesMessageMentionTargetUser(target, [], '@通用小助手_bot 汇总一下', 'personal_bot')).toBe(true);
    expect(doesMessageMentionTargetUser(target, [], '@通用小助手 仅喊人', 'personal_bot')).toBe(false);
    expect(doesMessageMentionTargetUser(target, [{ userId: USER_BOT }], '你好', 'user')).toBe(true);
  });

  test('postWebhookPayload 对 502 自动重试，对 400 不重试，并返回 latencyMs', async () => {
    let calls = 0;
    const seenHeaders: Record<string, string>[] = [];
    const mockFetch: any = async (_url: string, init: any) => {
      calls += 1;
      seenHeaders.push(init.headers);
      if (calls < 2) {
        return { ok: false, status: 502, text: async () => 'bad gateway' };
      }
      return { ok: true, status: 200, text: async () => 'ok' };
    };

    const res = await postWebhookPayload({
      url: 'https://hooks.example.com/a',
      event: 'chat.mention',
      eventId: 'evt-1',
      payload: { hello: 'world' },
      secret: 'my-secret',
      retryDelaysMs: [0, 1, 1],
      fetchImpl: mockFetch
    });
    expect(res.ok).toBe(true);
    expect(res.attempts).toBe(2);
    expect(typeof res.latencyMs).toBe('number');
    expect(seenHeaders[0]['X-GTeam-Signature']).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);

    let calls400 = 0;
    const res400 = await postWebhookPayload({
      url: 'https://hooks.example.com/b',
      event: 'chat.mention',
      eventId: 'evt-2',
      payload: { hello: 'world' },
      retryDelaysMs: [0, 1, 1],
      fetchImpl: (async () => {
        calls400 += 1;
        return { ok: false, status: 400, text: async () => 'bad request' };
      }) as any
    });
    expect(res400.ok).toBe(false);
    expect(calls400).toBe(1);
  });

  test('dispatchChatOutgoingWebhooks 支持普通账号、个人 Bot 自 @ 触发与防自循环', async () => {
    const encrypted = encryptWebhookSecret('top-secret-key');
    const userHookRow = {
      id: HOOK_1,
      name: '通用小助手秒回',
      target_type: 'user',
      target_user_id: USER_BOT,
      target_user_name: '通用小助手',
      target_user_email: 'helper@example.com',
      target_bot_handle: null,
      project_id: PROJ_1,
      project_name: 'GTeam项目',
      url: 'https://hooks.example.com/bot',
      secret_enc: encrypted,
      secret_mask: '****-key',
      events: ['chat.mention', 'chat.reply'],
      enabled: true
    };
    const botHookRow = {
      ...userHookRow,
      id: '55555555-5555-4555-8555-555555555556',
      target_type: 'personal_bot',
      target_user_id: USER_ADMIN,
      target_user_name: '达分歧',
      target_bot_handle: '达分歧_bot',
      events: ['chat.mention', 'bot_task.created']
    };

    const delivered: Array<{ headers: Record<string, string>; body: any }> = [];
    const mockFetch: any = async (_url: string, init: any) => {
      delivered.push({ headers: init.headers, body: JSON.parse(init.body) });
      return { ok: true, status: 200, text: async () => 'ok' };
    };

    mockQuery.mockImplementation(async (sql: string) => {
      if (String(sql).includes('FROM outgoing_webhooks')) return { rows: [userHookRow, botHookRow] } as any;
      return { rows: [] } as any;
    });

    // 1) 普通账号 @提及触发
    const countMention = await dispatchChatOutgoingWebhooks(
      {
        projectId: PROJ_1,
        teamId: TEAM_1,
        messageId: MSG_1,
        senderUserId: USER_ADMIN,
        senderName: '达分歧',
        senderType: 'user',
        content: '@通用小助手 帮我看下进度',
        mentions: [],
        replyToMessageId: null,
        parentMessage: null,
        createdAt: '2026-12-25T06:20:00.000Z'
      },
      { fetchImpl: mockFetch, retryDelaysMs: [0] }
    );
    expect(countMention).toBe(1);
    expect(delivered[0].body.event).toBe('chat.mention');

    // 2) 主人自己 @ 自己的 *_bot 允许触发 personal_bot Webhook
    const countSelfBot = await dispatchChatOutgoingWebhooks(
      {
        projectId: PROJ_1,
        teamId: TEAM_1,
        messageId: MSG_1,
        senderUserId: USER_ADMIN,
        senderName: '达分歧',
        senderType: 'user',
        content: '@达分歧_bot 你好',
        mentions: [],
        replyToMessageId: null,
        parentMessage: null,
        createdAt: '2026-12-25T06:21:00.000Z'
      },
      { fetchImpl: mockFetch, retryDelaysMs: [0] }
    );
    expect(countSelfBot).toBe(1);
    expect(delivered[1].body.targetType).toBe('personal_bot');
    expect(delivered[1].body.botHandle).toBe('达分歧_bot');

    // 3) 个人 Bot 以 agent 身份发言不触发自身循环
    const countAgentLoop = await dispatchChatOutgoingWebhooks(
      {
        projectId: PROJ_1,
        teamId: TEAM_1,
        messageId: MSG_1,
        senderUserId: USER_ADMIN,
        senderName: '达分歧_bot',
        senderType: 'agent',
        content: '@达分歧_bot 自己回复自己',
        mentions: [],
        replyToMessageId: null,
        parentMessage: null,
        createdAt: '2026-12-25T06:22:00.000Z'
      },
      { fetchImpl: mockFetch, retryDelaysMs: [0] }
    );
    expect(countAgentLoop).toBe(0);

    // 4) 引用目标账号历史消息触发 chat.reply
    const countReply = await dispatchChatOutgoingWebhooks(
      {
        projectId: PROJ_1,
        teamId: TEAM_1,
        messageId: MSG_1,
        senderUserId: USER_ADMIN,
        senderName: '达分歧',
        senderType: 'user',
        content: '收到',
        mentions: [],
        replyToMessageId: MSG_PARENT,
        parentMessage: { id: MSG_PARENT, sender_user_id: USER_BOT, sender_name: '通用小助手', content: '汇报内容' },
        createdAt: '2026-12-25T06:23:00.000Z'
      },
      { fetchImpl: mockFetch, retryDelaysMs: [0] }
    );
    expect(countReply).toBe(1);
    expect(delivered[2].body.event).toBe('chat.reply');
    expect(delivered[2].body.replyToMessage.content).toBe('汇报内容');

    // 5) mapOutgoingWebhookRow 零明文回显，返回 secretMask
    const pub = mapOutgoingWebhookRow(userHookRow);
    expect(pub.hasSecret).toBe(true);
    expect(pub.secretMask).toBe('****-key');
    expect((pub as any).secret).toBeUndefined();
    expect((pub as any).secret_enc).toBeUndefined();
  });

  test('dispatchBotTaskCreatedWebhooks 触发 personal_bot 的 bot_task.created 事件', async () => {
    const botHookRow = {
      id: HOOK_1,
      target_type: 'personal_bot',
      target_user_id: USER_ADMIN,
      target_bot_handle: '达分歧_bot',
      project_id: PROJ_1,
      project_name: 'GTeam项目',
      url: 'https://hooks.example.com/mybot',
      secret_enc: encryptWebhookSecret('bot-secret-9999'),
      events: ['bot_task.created'],
      enabled: true
    };
    const delivered: any[] = [];
    mockQuery.mockImplementation(async (sql: string) => {
      if (String(sql).includes('FROM outgoing_webhooks')) return { rows: [botHookRow] } as any;
      return { rows: [] } as any;
    });

    const count = await dispatchBotTaskCreatedWebhooks(
      {
        taskId: TASK_1,
        projectId: PROJ_1,
        teamId: TEAM_1,
        seatId: SEAT_1,
        ownerUserId: USER_ADMIN,
        botHandle: '达分歧_bot',
        botDisplayName: '达分歧_bot',
        messageId: MSG_1,
        replyToMessageId: null,
        senderUserId: USER_ADMIN,
        senderName: '达分歧',
        senderType: 'user',
        content: '@达分歧_bot 帮我查下日志',
        createdAt: '2026-12-25T06:25:00.000Z'
      },
      {
        retryDelaysMs: [0],
        fetchImpl: (async (_u: string, init: any) => {
          delivered.push({ headers: init.headers, body: JSON.parse(init.body) });
          return { ok: true, status: 200, text: async () => 'ok' };
        }) as any
      }
    );
    expect(count).toBe(1);
    expect(delivered[0].headers['X-GTeam-Event']).toBe('bot_task.created');
    expect(delivered[0].body.taskId).toBe(TASK_1);
    expect(delivered[0].body.botHandle).toBe('达分歧_bot');
  });

  test('/api/admin/webhooks 与 /api/me/bot-webhooks 权限隔离及 Secret 零回显', async () => {
    const adminToken = makeToken(USER_ADMIN, 'admin@example.com');
    const otherToken = makeToken(USER_BOT, 'other@example.com');
    let savedRow: any = null;

    mockQuery.mockImplementation(async (sql: string, params?: any[]) => {
      const s = String(sql);
      if (s.includes('FROM revoked_tokens') || s.includes('token_valid_after')) return { rows: [] } as any;
      if (s.startsWith('SELECT id, name, email FROM users WHERE id = $1')) {
        const uid = params![0];
        return {
          rows: [{ id: uid, name: uid === USER_ADMIN ? '达分歧' : '通用小助手', email: 'u@example.com' }]
        } as any;
      }
      if (s.includes('FROM project_agent_seats')) {
        return {
          rows: [
            {
              owner_user_id: USER_ADMIN,
              handle: '达分歧_bot',
              display_name: '达分歧_bot',
              owner_name: '达分歧',
              owner_email: 'admin@example.com'
            }
          ]
        } as any;
      }
      if (s.startsWith('INSERT INTO outgoing_webhooks')) {
        savedRow = {
          id: HOOK_1,
          name: params![0],
          target_type: s.includes("'personal_bot'") ? 'personal_bot' : params![1],
          target_user_id: s.includes("'personal_bot'") ? params![1] : params![2],
          target_bot_handle: s.includes("'personal_bot'") ? params![2] : params![3],
          project_id: null,
          url: s.includes("'personal_bot'") ? params![4] : params![5],
          secret_enc: s.includes("'personal_bot'") ? params![5] : params![6],
          secret_mask: s.includes("'personal_bot'") ? params![6] : params![7],
          events: s.includes("'personal_bot'") ? params![7] : params![8],
          enabled: true,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        };
        return { rows: [savedRow] } as any;
      }
      if (s.startsWith('SELECT * FROM outgoing_webhooks WHERE id = $1')) {
        return { rows: savedRow ? [savedRow] : [] } as any;
      }
      if (s.startsWith('SELECT id, target_user_id FROM outgoing_webhooks WHERE id = $1')) {
        return { rows: savedRow ? [savedRow] : [] } as any;
      }
      if (s.includes('FROM outgoing_webhooks w')) {
        return {
          rows: savedRow
            ? [{ ...savedRow, target_user_name: '达分歧', target_user_email: 'admin@example.com', project_name: null }]
            : []
        } as any;
      }
      if (s.startsWith('SELECT id, name, email FROM users ORDER BY')) {
        return { rows: [{ id: USER_ADMIN, name: '达分歧', email: 'admin@example.com' }] } as any;
      }
      if (s.startsWith('SELECT id, name FROM projects') || s.includes('SELECT DISTINCT p.id, p.name')) {
        return { rows: [{ id: PROJ_1, name: 'GTeam项目' }] } as any;
      }
      if (s.startsWith('DELETE FROM outgoing_webhooks')) {
        savedRow = null;
        return { rows: [{ id: HOOK_1 }] } as any;
      }
      return { rows: [] } as any;
    });

    // 1) /api/me/bot-webhooks 主人创建自己的个人 Bot Webhook
    const created = await req('POST', '/api/me/bot-webhooks', adminToken, {
      name: '我的个人 Bot',
      url: 'https://hooks.example.com/mybot',
      events: ['bot_task.created', 'chat.mention'],
      secret: 'whsec_never_echo_9988'
    });
    expect(created.status).toBe(201);
    expect(created.json.data.targetType).toBe('personal_bot');
    expect(created.json.data.targetBotHandle).toBe('达分歧_bot');
    expect(created.json.data.hasSecret).toBe(true);
    expect(created.json.data.secretMask).toBe('****9988');
    expect(JSON.stringify(created.json)).not.toContain('whsec_never_echo_9988');

    // 2) 非主人访问/修改/删除他人个人 Bot Webhook 必须 403
    const forbiddenUpdate = await req('PUT', `/api/me/bot-webhooks/${HOOK_1}`, otherToken, { enabled: false });
    expect(forbiddenUpdate.status).toBe(403);
    const forbiddenDelete = await req('DELETE', `/api/me/bot-webhooks/${HOOK_1}`, otherToken);
    expect(forbiddenDelete.status).toBe(403);

    // 3) /api/admin/webhooks 返回 personalBots 列表
    const adminList = await req('GET', '/api/admin/webhooks', adminToken);
    expect(adminList.status).toBe(200);
    expect(adminList.json.data.personalBots).toEqual([
      expect.objectContaining({ handle: '达分歧_bot', ownerUserId: USER_ADMIN })
    ]);
  });
});
