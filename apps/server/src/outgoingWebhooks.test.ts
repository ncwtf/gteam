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
import {
  buildWebhookSignatureHeader,
  dispatchChatOutgoingWebhooks,
  doesMessageMentionTargetUser,
  encryptWebhookSecret,
  mapOutgoingWebhookRow,
  normalizeWebhookEvents,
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

function makeToken(userId: string) {
  return jwt.sign({ userId, email: 'admin@example.com', name: 'Admin' }, JWT_SECRET, { expiresIn: '1h' });
}

describe('v0.6.5 Outgoing Webhooks 核心逻辑与 /api/admin/webhooks 接口', () => {
  let server: http.Server;
  let baseUrl = '';

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/admin', adminRouter);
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

  test('URL 与事件类型校验及防元数据 SSRF', () => {
    expect(validateWebhookUrl('https://hooks.example.com/gteam').ok).toBe(true);
    expect(validateWebhookUrl('http://127.0.0.1:9000/hook').ok).toBe(true);
    expect(validateWebhookUrl('ftp://hooks.example.com/gteam').ok).toBe(false);
    expect(validateWebhookUrl('http://169.254.169.254/latest/meta-data/').ok).toBe(false);
    expect(validateWebhookUrl('').ok).toBe(false);

    expect(normalizeWebhookEvents(undefined)).toEqual({ ok: true, events: ['mention', 'reply'] });
    expect(normalizeWebhookEvents(['mention'])).toEqual({ ok: true, events: ['mention'] });
    expect(normalizeWebhookEvents([]).ok).toBe(false);
    expect(normalizeWebhookEvents(['invalid_evt']).ok).toBe(false);
  });

  test('HMAC-SHA256 签名格式兼容 Stripe 风格 t=<unix>,v1=<hex>', () => {
    const body = JSON.stringify({ event: 'chat.mention', content: '@通用小助手 你好' });
    const secret = 'whsec_test_123456';
    const ts = 1766643600;
    const header = buildWebhookSignatureHeader(body, secret, ts);
    const expected = createHmac('sha256', secret).update(`${ts}.${body}`, 'utf8').digest('hex');
    expect(header).toBe(`t=${ts},v1=${expected}`);
  });

  test('提及匹配支持 @昵称、@昵称_bot 与显式 userId', () => {
    const target = { id: USER_BOT, name: '通用小助手', email: 'helper@example.com' };
    expect(doesMessageMentionTargetUser(target, [], '请 @通用小助手 看下')).toBe(true);
    expect(doesMessageMentionTargetUser(target, [], '@通用小助手_bot 汇总一下')).toBe(true);
    expect(doesMessageMentionTargetUser(target, [{ userId: USER_BOT }], '你好')).toBe(true);
    expect(doesMessageMentionTargetUser(target, [], '大家好，今天辛苦了')).toBe(false);
  });

  test('postWebhookPayload 对 500 自动重试，对 400 不重试，并携带签名头', async () => {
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
    expect(seenHeaders[0]['X-GTeam-Event']).toBe('chat.mention');
    expect(seenHeaders[0]['X-GTeam-Delivery-Id']).toBe('evt-1');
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

  test('dispatchChatOutgoingWebhooks 支持 @提及、引用回复触发，并防止自循环', async () => {
    const encrypted = encryptWebhookSecret('top-secret-key');
    const hookRow = {
      id: HOOK_1,
      name: '通用小助手秒回',
      target_user_id: USER_BOT,
      target_user_name: '通用小助手',
      target_user_email: 'helper@example.com',
      project_id: PROJ_1,
      project_name: 'GTeam项目',
      url: 'https://hooks.example.com/bot',
      secret_enc: encrypted,
      events: ['mention', 'reply'],
      enabled: true
    };

    const delivered: Array<{ headers: Record<string, string>; body: any }> = [];
    const mockFetch: any = async (_url: string, init: any) => {
      delivered.push({ headers: init.headers, body: JSON.parse(init.body) });
      return { ok: true, status: 200, text: async () => 'ok' };
    };

    mockQuery.mockImplementation(async (sql: string) => {
      if (String(sql).includes('FROM outgoing_webhooks')) return { rows: [hookRow] } as any;
      return { rows: [] } as any;
    });

    // 1) @提及触发
    const countMention = await dispatchChatOutgoingWebhooks(
      {
        projectId: PROJ_1,
        teamId: TEAM_1,
        messageId: MSG_1,
        senderUserId: USER_ADMIN,
        senderName: 'Hunter',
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
    expect(delivered[0].body.triggerType).toBe('mention');
    expect(delivered[0].headers['X-GTeam-Signature']).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);

    // 2) 引用目标账号历史消息触发
    const countReply = await dispatchChatOutgoingWebhooks(
      {
        projectId: PROJ_1,
        teamId: TEAM_1,
        messageId: MSG_1,
        senderUserId: USER_ADMIN,
        senderName: 'Hunter',
        senderType: 'user',
        content: '收到，按这个来',
        mentions: [],
        replyToMessageId: MSG_PARENT,
        parentMessage: { id: MSG_PARENT, sender_user_id: USER_BOT, sender_name: '通用小助手', content: '这是上一条汇报' },
        createdAt: '2026-12-25T06:21:00.000Z'
      },
      { fetchImpl: mockFetch, retryDelaysMs: [0] }
    );
    expect(countReply).toBe(1);
    expect(delivered[1].body.event).toBe('chat.reply');
    expect(delivered[1].body.replyToMessage.content).toBe('这是上一条汇报');

    // 3) 自循环跳过：目标账号自己发言不触发
    const countSelf = await dispatchChatOutgoingWebhooks(
      {
        projectId: PROJ_1,
        teamId: TEAM_1,
        messageId: MSG_1,
        senderUserId: USER_BOT,
        senderName: '通用小助手',
        senderType: 'user',
        content: '@通用小助手 自检',
        mentions: [],
        replyToMessageId: null,
        parentMessage: null,
        createdAt: '2026-12-25T06:22:00.000Z'
      },
      { fetchImpl: mockFetch, retryDelaysMs: [0] }
    );
    expect(countSelf).toBe(0);

    // 4) mapOutgoingWebhookRow 绝不回显明文 secret
    const pub = mapOutgoingWebhookRow(hookRow);
    expect(pub.hasSecret).toBe(true);
    expect((pub as any).secret).toBeUndefined();
    expect((pub as any).secret_enc).toBeUndefined();
  });

  test('/api/admin/webhooks 增查改删与 Secret 零回显', async () => {
    const token = makeToken(USER_ADMIN);
    let savedRow: any = null;

    mockQuery.mockImplementation(async (sql: string, params?: any[]) => {
      const s = String(sql);
      if (s.includes('FROM revoked_tokens') || s.includes('token_valid_after')) return { rows: [] } as any;
      if (s.includes('FROM team_members') && s.includes('is_admin = TRUE')) {
        return { rows: [{ is_admin: true }] } as any;
      }
      if (s.startsWith('SELECT id, name, email FROM users WHERE id = $1')) {
        return { rows: [{ id: USER_BOT, name: '通用小助手', email: 'helper@example.com' }] } as any;
      }
      if (s.startsWith('INSERT INTO outgoing_webhooks')) {
        savedRow = {
          id: HOOK_1,
          name: params![0],
          target_user_id: params![1],
          project_id: params![2],
          url: params![3],
          secret_enc: params![4],
          events: params![5],
          enabled: params![6],
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        };
        return { rows: [savedRow] } as any;
      }
      if (s.includes('FROM outgoing_webhooks w') && s.includes('WHERE w.id = $1')) {
        return {
          rows: savedRow
            ? [{ ...savedRow, target_user_name: '通用小助手', target_user_email: 'helper@example.com', project_name: null }]
            : []
        } as any;
      }
      if (s.includes('FROM outgoing_webhooks w')) {
        return {
          rows: savedRow
            ? [{ ...savedRow, target_user_name: '通用小助手', target_user_email: 'helper@example.com', project_name: null }]
            : []
        } as any;
      }
      if (s.startsWith('SELECT id, name, email FROM users ORDER BY')) {
        return { rows: [{ id: USER_BOT, name: '通用小助手', email: 'helper@example.com' }] } as any;
      }
      if (s.startsWith('SELECT id, name FROM projects WHERE archived_at IS NULL')) {
        return { rows: [{ id: PROJ_1, name: 'GTeam项目' }] } as any;
      }
      if (s.startsWith('UPDATE outgoing_webhooks SET')) {
        if (s.includes('secret_enc =')) savedRow.secret_enc = null;
        return { rows: [savedRow] } as any;
      }
      if (s.startsWith('DELETE FROM outgoing_webhooks')) {
        savedRow = null;
        return { rows: [{ id: HOOK_1 }] } as any;
      }
      return { rows: [] } as any;
    });

    const created = await req('POST', '/api/admin/webhooks', token, {
      name: '通用小助手秒回',
      targetUserId: USER_BOT,
      url: 'https://hooks.example.com/gteam',
      events: ['mention', 'reply'],
      secret: 'plain-secret-never-echo'
    });
    expect(created.status).toBe(201);
    expect(created.json.data.hasSecret).toBe(true);
    expect(JSON.stringify(created.json)).not.toContain('plain-secret-never-echo');
    expect(savedRow.secret_enc).toMatch(/^enc:v1:/);

    const listed = await req('GET', '/api/admin/webhooks', token);
    expect(listed.status).toBe(200);
    expect(listed.json.data.webhooks).toHaveLength(1);
    expect(listed.json.data.webhooks[0].hasSecret).toBe(true);

    const cleared = await req('PUT', `/api/admin/webhooks/${HOOK_1}`, token, { clearSecret: true });
    expect(cleared.status).toBe(200);
    expect(cleared.json.data.hasSecret).toBe(false);

    const deleted = await req('DELETE', `/api/admin/webhooks/${HOOK_1}`, token);
    expect(deleted.status).toBe(200);
  });
});
