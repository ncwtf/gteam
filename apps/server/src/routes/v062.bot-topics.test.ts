import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { query } from '../db';
import { broadcastEvent, pushToUsers } from '../websocket';
import { setupRoutes } from './index';
import { detectChatAttachmentType } from '../chatAttachments';
import { extractTopicsFromText, mergeTopics } from '../chatTopics';
import { personalBotHandleForName } from '../personalBots';

jest.mock('../db', () => ({
  query: jest.fn(),
  getClient: jest.fn()
}));

jest.mock('../websocket', () => ({
  broadcastEvent: jest.fn(),
  disconnectByToken: jest.fn(),
  disconnectUser: jest.fn(),
  pushToUsers: jest.fn(),
  setupWebSocket: jest.fn(),
  setRunnerHandlers: jest.fn(),
  isRunnerOnline: jest.fn(() => false),
  pushToRunner: jest.fn(() => false)
}));

const mockQuery = query as jest.MockedFunction<typeof query>;

const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TEAM_1 = '11111111-1111-4111-8111-111111111111';
const PROJ_1 = '33333333-3333-4333-8333-333333333333';
const SEAT_A = '44444444-4444-4444-8444-444444444444';
const SEAT_B = '55555555-5555-4555-8555-555555555555';

const tokenA = jwt.sign({ userId: USER_A, email: 'a@example.com' }, 'dev-secret-change-in-production');
const tokenB = jwt.sign({ userId: USER_B, email: 'b@example.com' }, 'dev-secret-change-in-production');

describe('v0.6.2 单元测试：#8 图片识别、#1b 话题解析、#1a 个人 Bot 静默反应与认领拍板', () => {
  it('#8: 含 XMP <?xml 元数据的真实 PNG/JPEG、BMP 与大写后缀均正确识别为 image', () => {
    const pngWithXmp = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('<?xpacket begin=""?><?xml version="1.0" encoding="UTF-8"?><x:xmpmeta/>\0', 'latin1')
    ]);
    const resPng = detectChatAttachmentType(pngWithXmp, {
      filename: 'SCREENSHOT.PNG',
      declaredMime: 'application/octet-stream'
    });
    expect(resPng.mediaKind).toBe('image');
    expect(resPng.mimeType).toBe('image/png');

    const jpgWithXmp = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x40]),
      Buffer.from('http://ns.adobe.com/xap/1.0/\0<?xml version="1.0"?>', 'latin1')
    ]);
    const resJpg = detectChatAttachmentType(jpgWithXmp, {
      filename: 'IMG_001.JPG',
      declaredMime: 'application/octet-stream'
    });
    expect(resJpg.mediaKind).toBe('image');
    expect(resJpg.mimeType).toBe('image/jpeg');

    const bmpBuf = Buffer.alloc(40);
    bmpBuf[0] = 0x42;
    bmpBuf[1] = 0x4d;
    bmpBuf.writeUInt32LE(40, 14);
    const resBmp = detectChatAttachmentType(bmpBuf, { filename: 'CAPTURE.BMP' });
    expect(resBmp.mediaKind).toBe('image');
    expect(resBmp.mimeType).toBe('image/bmp');

    const xmlFile = Buffer.from('<?xml version="1.0"?><root/>\n');
    expect(detectChatAttachmentType(xmlFile, { filename: 'fake.png' }).mediaKind).toBe('file');

    const pngWithScript = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('<script>alert(1)</script>')
    ]);
    expect(detectChatAttachmentType(pngWithScript, { filename: 'xss.png' }).mediaKind).toBe('file');
  });

  it('#1b: extractTopicsFromText 正确提取中英文话题并过滤代码块、URL 锚点与色值', () => {
    const text = [
      '请跟进 #发版清单 与 #v0.6.2-beta，参考 https://example.com/doc#section-1',
      '行内 `#not_a_topic` 和颜色 #fff / #123456 忽略',
      '```ts',
      'const x = "#code_block_ignored";',
      '```',
      '重复 #发版清单 去重'
    ].join('\n');
    expect(extractTopicsFromText(text)).toEqual(['发版清单', 'v0.6.2-beta']);
    expect(mergeTopics('讨论 #需求评审', ['#排期', '需求评审'])).toEqual(['排期', '需求评审']);
    expect(personalBotHandleForName('Hunter 范')).toBe('Hunter范_bot');
    expect(personalBotHandleForName('Alice_bot')).toBe('Alice_bot');
  });
});

describe('v0.6.2 HTTP 接口：#1a 个人 Bot 静默反应/认领/产出/拍板、#1b 话题、#1d /me teams', () => {
  let server: http.Server;
  let baseUrl = '';
  let seats: any[];
  let messages: any[];
  let reactions: any[];
  let tasks: any[];
  let topics: any[];
  let msgTopics: Array<{ message_id: string; topic_id: string; project_id: string }>;

  function resetDb() {
    seats = [
      {
        id: SEAT_A,
        project_id: PROJ_1,
        team_id: TEAM_1,
        owner_user_id: USER_A,
        display_name: 'Alice_bot',
        handle: 'Alice_bot',
        is_personal_bot: true,
        role_label: '后端',
        runner_mode: 'builtin_readonly',
        enabled: true
      },
      {
        id: SEAT_B,
        project_id: PROJ_1,
        team_id: TEAM_1,
        owner_user_id: USER_B,
        display_name: 'Bob_bot',
        handle: 'Bob_bot',
        is_personal_bot: true,
        role_label: '前端',
        runner_mode: 'builtin_readonly',
        enabled: true
      }
    ];
    messages = [];
    reactions = [];
    tasks = [];
    topics = [];
    msgTopics = [];
  }

  async function req(method: string, path: string, token: string, body?: any) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const json = (await res.json()) as any;
    return { status: res.status, body: json };
  }

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    setupRoutes(app);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as any;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    resetDb();
    mockQuery.mockReset();
    mockQuery.mockImplementation(async (sqlRaw: any, params: any[] = []) => {
      const sql = String(sqlRaw).replace(/\s+/g, ' ').trim();

      if (sql.includes('FROM revoked_tokens')) return { rows: [] } as any;
      if (sql.startsWith('SELECT token_valid_after FROM users')) return { rows: [{ token_valid_after: null }] } as any;
      if (sql.startsWith('SELECT id, team_id FROM projects WHERE id = $1') || sql.startsWith('SELECT team_id FROM projects WHERE id = $1')) {
        return { rows: [{ id: PROJ_1, team_id: TEAM_1 }] } as any;
      }
      if (sql.includes('FROM team_members WHERE team_id = $1 AND user_id = $2')) {
        return { rows: [{ role: '后端', is_admin: true }] } as any;
      }
      if (sql.includes('FROM projects p') && sql.includes('team_members tm')) {
        return { rows: [{ project_id: PROJ_1, team_id: TEAM_1, member_id: params[1] || USER_A, is_admin: true, role: '后端' }] } as any;
      }
      if (sql.includes('FROM team_members tm JOIN teams t')) {
        return { rows: [{ team_id: TEAM_1, team_name: 'GTeam', role: '后端', is_admin: true }] } as any;
      }
      if (sql.startsWith('SELECT id, email, name, created_at, avatar_storage_key')) {
        const uid = params[0];
        return {
          rows: [{
            id: uid,
            email: uid === USER_A ? 'a@example.com' : 'b@example.com',
            name: uid === USER_A ? 'Alice' : 'Bob',
            created_at: new Date(),
            avatar_storage_key: null,
            avatar_updated_at: null
          }]
        } as any;
      }
      if (sql.includes('FROM team_members tm JOIN users u ON u.id = tm.user_id WHERE tm.team_id = $1')) {
        return {
          rows: [
            { id: USER_A, name: 'Alice', email: 'a@example.com', role: '后端' },
            { id: USER_B, name: 'Bob', email: 'b@example.com', role: '前端' }
          ]
        } as any;
      }
      if (sql.startsWith('INSERT INTO project_agent_seats')) return { rows: [] } as any;
      if (sql.includes('FROM project_agent_seats') && sql.includes('WHERE id = $1')) {
        const found = seats.find((s) => s.id === params[0]);
        return { rows: found ? [found] : [] } as any;
      }
      if (sql.includes('FROM project_agent_seats')) return { rows: seats } as any;
      if (sql.startsWith('SELECT id, name, email, avatar_storage_key') || sql.startsWith('SELECT id, name, email FROM users')) {
        const uid = params[0];
        return { rows: [{ id: uid, name: uid === USER_A ? 'Alice' : 'Bob', email: 'u@example.com' }] } as any;
      }
      if (sql.startsWith('INSERT INTO chat_messages')) {
        const isPublish = sql.includes("'artifact'");
        const row = isPublish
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
      if (sql.startsWith('UPDATE chat_messages SET topics_json')) {
        const m = messages.find((x) => x.id === params[1]);
        if (m) m.topics_json = JSON.parse(params[0]);
        return { rows: [] } as any;
      }
      if (sql.startsWith('INSERT INTO chat_topics')) {
        const [projectId, teamId, name, normalized, createdBy] = params;
        let t = topics.find((x) => x.project_id === projectId && x.normalized_name === normalized);
        if (!t) {
          t = {
            id: `topic-${topics.length + 1}`,
            project_id: projectId,
            team_id: teamId,
            name,
            normalized_name: normalized,
            created_by: createdBy,
            message_count: 1,
            last_used_at: new Date().toISOString(),
            created_at: new Date().toISOString()
          };
          topics.push(t);
        } else {
          t.message_count += 1;
          t.last_used_at = new Date().toISOString();
        }
        return { rows: [t] } as any;
      }
      if (sql.startsWith('INSERT INTO chat_message_topics')) {
        msgTopics.push({ message_id: params[0], topic_id: params[1], project_id: params[2] });
        return { rows: [] } as any;
      }
      if (sql.includes('FROM chat_messages') && sql.includes('chat_message_topics')) {
        // 严格校验 P0 回归：必须使用 $2 占位符，绝不能拼成裸整数 = 2
        if (!/ct\.normalized_name\s*=\s*\$\d+/.test(sql)) {
          throw new Error(`Invalid SQL placeholder in topic filter: ${sql}`);
        }
        const topicKeyParam = params[1];
        const matched = messages.filter((m) =>
          (m.topics_json || []).some((name: string) => name.toLowerCase() === topicKeyParam)
        );
        return { rows: matched } as any;
      }
      if (sql.includes('FROM chat_topics')) {
        const like = params.length >= 3 ? String(params[1]).replace(/%/g, '') : '';
        const rows = topics.filter((t) => !like || t.normalized_name.includes(like));
        return { rows } as any;
      }
      if (sql.startsWith('INSERT INTO agent_runner_tasks')) {
        const row = {
          id: `66666666-6666-4666-8666-66666666666${tasks.length + 1}`,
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
          claimed_by: null,
          claimed_at: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          completed_at: null
        };
        tasks.push(row);
        return { rows: [row] } as any;
      }
      if (sql.startsWith('UPDATE agent_runner_tasks SET summary')) {
        const t = tasks.find((x) => x.id === params[1]);
        if (t) t.summary = params[0];
        return { rows: [] } as any;
      }
      if (sql.startsWith('DELETE FROM chat_message_reactions')) {
        reactions = reactions.filter((r) => !(r.message_id === params[0] && r.actor_seat_id === params[1]));
        return { rows: [] } as any;
      }
      if (sql.startsWith('INSERT INTO chat_message_reactions')) {
        const r = {
          id: `react-${reactions.length + 1}`,
          project_id: params[0],
          team_id: params[1],
          message_id: params[2],
          actor_type: 'agent_seat',
          actor_seat_id: params[3],
          actor_name: params[4],
          emoji: params[5],
          code: params[6],
          label: params[7],
          task_id: params[8],
          created_at: new Date().toISOString()
        };
        reactions.push(r);
        return { rows: [r] } as any;
      }
      if (sql.includes('FROM chat_message_reactions')) {
        const ids = params[1] as string[];
        return { rows: reactions.filter((r) => ids.includes(r.message_id)) } as any;
      }
      if (sql.includes('FROM agent_runner_tasks t')) {
        const uid = params[0];
        const rows = tasks
          .filter((t) => t.owner_user_id === uid)
          .map((t) => {
            const seat = seats.find((s) => s.id === t.seat_id);
            const msg = messages.find((m) => m.id === t.trigger_message_id);
            return {
              ...t,
              project_name: 'GTeam项目',
              seat_display_name: seat?.display_name,
              seat_handle: seat?.handle,
              trigger_content: msg?.content,
              trigger_sender_name: msg?.sender_name,
              trigger_topics_json: msg?.topics_json ?? []
            };
          });
        return { rows } as any;
      }
      if (sql.startsWith('SELECT * FROM agent_runner_tasks WHERE id = $1')) {
        const found = tasks.find((t) => t.id === params[0]);
        return { rows: found ? [found] : [] } as any;
      }
      if (sql.includes("SET status = 'running', decision_status = 'in_progress'")) {
        const t = tasks.find(
          (x) =>
            x.id === params[0] &&
            x.owner_user_id === params[3] &&
            x.decision_status === 'pending_claim' &&
            (x.status === 'queued' || x.status === 'dispatched')
        );
        if (!t) return { rows: [] } as any;
        t.status = 'running';
        t.decision_status = 'in_progress';
        t.claimed_by = params[2];
        t.claimed_at = new Date().toISOString();
        return { rows: [t] } as any;
      }
      if (sql.includes("SET status = 'completed', decision_status = 'ready_for_review'")) {
        const t = tasks.find((x) => x.id === params[0] && x.owner_user_id === params[4]);
        if (!t) return { rows: [] } as any;
        t.status = 'completed';
        t.decision_status = 'ready_for_review';
        t.result_markdown = params[2];
        t.result_doc_id = params[3];
        t.completed_at = new Date().toISOString();
        return { rows: [t] } as any;
      }
      if (sql.includes('SET status = $3, decision_status = $4')) {
        const t = tasks.find((x) => x.id === params[0] && x.owner_user_id === params[4]);
        if (!t) return { rows: [] } as any;
        t.status = params[2];
        t.decision_status = params[3];
        return { rows: [t] } as any;
      }
      return { rows: [] } as any;
    });
  });

  it('#1d: GET /api/auth/me 返回 teams 与 isAdmin 角色信息', async () => {
    const res = await req('GET', '/api/auth/me', tokenA);
    expect(res.status).toBe(200);
    expect(res.body.data.isAdmin).toBe(true);
    expect(res.body.data.teams).toEqual([
      { teamId: TEAM_1, teamName: 'GTeam', role: '后端', isAdmin: true }
    ]);
  });

  it('#1a + #1b 全链路：@Bob_bot 静默贴反应不刷屏 -> #话题自动建词 -> Bob 认领(防双领409) -> 提交产出(反应变✅) -> 拍板发布', async () => {
    const send = await req('POST', `/api/projects/${PROJ_1}/chat/messages`, tokenA, {
      content: '@Bob_bot 帮忙整理 #接口对齐 方案'
    });
    expect(send.status).toBe(201);
    expect(messages).toHaveLength(1);
    expect(send.body.data.topics).toEqual(['接口对齐']);
    expect(send.body.data.reactions).toHaveLength(1);
    expect(send.body.data.reactions[0]).toMatchObject({
      emoji: '👀',
      code: 'bot_received',
      label: '已收到',
      actorName: 'Bob_bot'
    });

    // P1/P3 回归：服务端应先定向 pushToUsers 发送 runner:task_dispatch（含完整 topics / seatHandle），再广播 runner:task_updated
    const mockPushToUsers = pushToUsers as jest.MockedFunction<typeof pushToUsers>;
    const mockBroadcastEvent = broadcastEvent as jest.MockedFunction<typeof broadcastEvent>;
    expect(mockPushToUsers).toHaveBeenCalledWith(
      [USER_B],
      expect.objectContaining({
        type: 'runner:task_dispatch',
        payload: expect.objectContaining({
          ownerUserId: USER_B,
          seatHandle: 'Bob_bot',
          topics: ['接口对齐']
        })
      })
    );
    const dispatchIdx = mockPushToUsers.mock.calls.findIndex(
      ([, evt]) => (evt as { type?: string })?.type === 'runner:task_dispatch'
    );
    const taskUpdatedIdx = mockBroadcastEvent.mock.calls.findIndex(
      ([evt]) => (evt as { type?: string })?.type === 'runner:task_updated'
    );
    expect(dispatchIdx).toBeGreaterThanOrEqual(0);
    expect(taskUpdatedIdx).toBeGreaterThanOrEqual(0);
    expect(mockPushToUsers.mock.invocationCallOrder[dispatchIdx]).toBeLessThan(
      mockBroadcastEvent.mock.invocationCallOrder[taskUpdatedIdx]
    );

    // P0 回归：按 #话题 筛选聊天消息必须使用合法 $2 参数占位符并返回匹配消息
    const filteredMsgs = await req(
      'GET',
      `/api/projects/${PROJ_1}/chat/messages?topic=${encodeURIComponent('接口对齐')}`,
      tokenA
    );
    expect(filteredMsgs.status).toBe(200);
    expect(filteredMsgs.body.data.messages).toHaveLength(1);
    expect(filteredMsgs.body.data.messages[0].topics).toEqual(['接口对齐']);

    const topicList = await req('GET', `/api/projects/${PROJ_1}/chat/topics?q=接口`, tokenA);
    expect(topicList.status).toBe(200);
    expect(topicList.body.data[0].name).toBe('接口对齐');

    const inbox = await req('GET', '/api/me/bot-tasks?status=open', tokenB);
    expect(inbox.status).toBe(200);
    expect(inbox.body.data).toHaveLength(1);
    const taskId = inbox.body.data[0].id;
    expect(inbox.body.data[0].decisionStatus).toBe('pending_claim');
    expect(inbox.body.data[0].triggerTopics).toEqual(['接口对齐']);

    const wrongClaim = await req('POST', `/api/projects/${PROJ_1}/runner-tasks/${taskId}/claim`, tokenA, {
      claimedBy: 'claude-code'
    });
    expect(wrongClaim.status).toBe(403);

    const claim1 = await req('POST', `/api/projects/${PROJ_1}/runner-tasks/${taskId}/claim`, tokenB, {
      claimedBy: 'claude-code'
    });
    expect(claim1.status).toBe(200);
    expect(claim1.body.data.decisionStatus).toBe('in_progress');

    const claim2 = await req('POST', `/api/projects/${PROJ_1}/runner-tasks/${taskId}/claim`, tokenB, {
      claimedBy: 'cursor'
    });
    expect(claim2.status).toBe(409);

    const complete = await req('POST', `/api/projects/${PROJ_1}/runner-tasks/${taskId}/complete`, tokenB, {
      resultMarkdown: '## 接口对齐方案\n已完成梳理。'
    });
    expect(complete.status).toBe(200);
    expect(complete.body.data.decisionStatus).toBe('ready_for_review');
    expect(reactions[0]).toMatchObject({ emoji: '✅', code: 'bot_completed', label: '已产出' });

    const decision = await req('POST', `/api/projects/${PROJ_1}/runner-tasks/${taskId}/decision`, tokenB, {
      action: 'publish_to_chat'
    });
    expect(decision.status).toBe(200);
    expect(decision.body.data.task.decisionStatus).toBe('approved');
    expect(decision.body.data.publishedMessage.content).toContain('接口对齐方案');
    expect(decision.body.data.publishedMessage.senderType).toBe('agent');
    expect(decision.body.data.publishedMessage.senderAgentSeatId).toBe(SEAT_B);
    expect(decision.body.data.publishedMessage.senderName).toBe('Bob_bot');
  });
});
