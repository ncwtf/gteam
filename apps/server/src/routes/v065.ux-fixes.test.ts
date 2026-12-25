import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { query } from '../db';
import { broadcastEvent } from '../websocket';
import { setupRoutes } from './index';
import { handleRunnerTaskStatus } from './chat';
import {
  chatAttachmentsDir,
  legacyChatAttachmentsDir,
  resolveExistingChatAttachmentPath,
  saveChatAttachmentFile
} from '../chatAttachments';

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
  pushToRunner: jest.fn(() => false),
  getOnlineWebSocketCount: jest.fn(() => 0)
}));

const mockQuery = query as jest.MockedFunction<typeof query>;
const mockBroadcast = broadcastEvent as jest.MockedFunction<typeof broadcastEvent>;

const USER_A = '3cd25fa8-be50-486f-b6f8-48d355109025';
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TEAM_1 = '11111111-1111-4111-8111-111111111111';
const PROJ_1 = '33333333-3333-4333-8333-333333333333';
const SEAT_A = '44444444-4444-4444-8444-444444444444';
const TASK_1 = '66666666-6666-4666-8666-666666666666';

const tokenA = jwt.sign({ userId: USER_A, email: 'akuma@ncwtf.com' }, 'dev-secret-change-in-production');
const tokenB = jwt.sign({ userId: USER_B, email: 'bb@nc.com' }, 'dev-secret-change-in-production');

let server: http.Server;
let baseUrl: string;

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
  jest.clearAllMocks();
});

function setupQueryMock(handler: (sql: string, params?: any[]) => any) {
  mockQuery.mockImplementation(async (sqlRaw: any, params?: any[]) => {
    const s = String(sqlRaw).replace(/\s+/g, ' ').trim();
    if (s.includes('FROM revoked_tokens')) return { rows: [] } as any;
    if (s.startsWith('SELECT token_valid_after FROM users')) return { rows: [{ token_valid_after: null }] } as any;
    if (s.startsWith('SELECT id, team_id FROM projects WHERE id = $1') || s.startsWith('SELECT team_id FROM projects WHERE id = $1')) {
      return { rows: [{ id: PROJ_1, team_id: TEAM_1 }] } as any;
    }
    if (s.includes('FROM team_members') && s.includes('team_id = $1') && s.includes('user_id = $2')) {
      return { rows: [{ id: 'tm-1', is_admin: true, role: '开发' }] } as any;
    }
    return handler(s, params);
  });
}

async function request(method: string, urlPath: string, token: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  const json = (await res.json().catch(() => ({}))) as any;
  return { status: res.status, json };
}

describe('v0.6.5 UX 修复与回归测试', () => {
  describe('chatAttachments 持久化路径使用 GTEAM_DATA_DIR 且支持旧目录回退', () => {
    const prevDataDir = process.env.GTEAM_DATA_DIR;
    const prevChatDir = process.env.CHAT_ATTACHMENTS_DIR;

    afterEach(() => {
      if (prevDataDir === undefined) delete process.env.GTEAM_DATA_DIR;
      else process.env.GTEAM_DATA_DIR = prevDataDir;
      if (prevChatDir === undefined) delete process.env.CHAT_ATTACHMENTS_DIR;
      else process.env.CHAT_ATTACHMENTS_DIR = prevChatDir;
    });

    it('未设 CHAT_ATTACHMENTS_DIR 时使用 GTEAM_DATA_DIR/chat-attachments', async () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-chat-att-'));
      try {
        delete process.env.CHAT_ATTACHMENTS_DIR;
        process.env.GTEAM_DATA_DIR = tmpRoot;
        expect(chatAttachmentsDir()).toBe(path.resolve(tmpRoot, 'chat-attachments'));

        const saved = await saveChatAttachmentFile('test-shot.png', Buffer.from('pngdata'));
        expect(saved).toBe(path.resolve(tmpRoot, 'chat-attachments', 'test-shot.png'));
        const resolved = await resolveExistingChatAttachmentPath('test-shot.png');
        expect(resolved.filePath).toBe(saved);
        expect(resolved.size).toBe(7);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });

    it('GTEAM_DATA_DIR 中不存在时回退读取历史 cwd/data/chat-attachments', async () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-chat-fallback-'));
      const legacyDir = legacyChatAttachmentsDir();
      const legacyKey = `legacy-fallback-${Date.now()}.png`;
      const legacyFile = path.join(legacyDir, legacyKey);
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.writeFileSync(legacyFile, Buffer.from('legacy-bytes'));
      try {
        delete process.env.CHAT_ATTACHMENTS_DIR;
        process.env.GTEAM_DATA_DIR = tmpRoot;
        const resolved = await resolveExistingChatAttachmentPath(legacyKey);
        expect(resolved.filePath).toBe(legacyFile);
        expect(resolved.size).toBe(12);
      } finally {
        fs.rmSync(legacyFile, { force: true });
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });

  describe('@<昵称>_bot 自己 @ 自己与历史旧席位兼容', () => {
    it('即使历史席位仅有 display_name="达分歧" 且 handle=null，发 "@达分歧_bot 你好" 也能创建个人 Bot 任务', async () => {
      let insertedTask = false;
      setupQueryMock((sql: string) => {
        const s = String(sql);
        if (s.includes('FROM projects p') && s.includes('team_members')) {
          return { rows: [{ project_id: PROJ_1, team_id: TEAM_1, member_id: USER_A, is_admin: true, role: '开发' }] } as any;
        }
        if (s.includes('SELECT id, name, email, avatar_storage_key')) {
          return { rows: [{ id: USER_A, name: '达分歧', email: 'akuma@ncwtf.com' }] } as any;
        }
        if (s.includes('INSERT INTO chat_messages')) {
          return {
            rows: [
              {
                id: '77777777-7777-4777-8777-777777777777',
                project_id: PROJ_1,
                team_id: TEAM_1,
                sender_user_id: USER_A,
                sender_type: 'user',
                sender_name: '达分歧',
                content: '@达分歧_bot 你好',
                message_kind: 'chat',
                mentions_json: [],
                attachments_json: [],
                round: 0,
                created_at: new Date().toISOString()
              }
            ]
          } as any;
        }
        if (s.includes('FROM team_members tm') && s.includes('JOIN users u')) {
          return { rows: [{ id: USER_A, name: '达分歧', email: 'akuma@ncwtf.com', role: '开发' }] } as any;
        }
        if (s.includes('INSERT INTO project_agent_seats')) {
          return { rows: [] } as any;
        }
        if (s.includes('FROM project_agent_seats') && s.includes('enabled = TRUE')) {
          // 模拟老库迁移前的席位：display_name='达分歧', handle=null
          return {
            rows: [
              {
                id: SEAT_A,
                project_id: PROJ_1,
                team_id: TEAM_1,
                owner_user_id: USER_A,
                display_name: '达分歧',
                handle: null,
                is_personal_bot: true,
                enabled: true
              }
            ]
          } as any;
        }
        if (s.includes('INSERT INTO agent_runner_tasks')) {
          insertedTask = true;
          return {
            rows: [
              {
                id: TASK_1,
                project_id: PROJ_1,
                team_id: TEAM_1,
                seat_id: SEAT_A,
                owner_user_id: USER_A,
                trigger_message_id: '77777777-7777-4777-8777-777777777777',
                status: 'queued',
                decision_status: 'pending_claim',
                round: 1,
                created_at: new Date().toISOString()
              }
            ]
          } as any;
        }
        return { rows: [] } as any;
      });

      const res = await request('POST', `/api/projects/${PROJ_1}/chat/messages`, tokenA, {
        content: '@达分歧_bot 你好'
      });
      expect(res.status).toBe(201);
      expect(insertedTask).toBe(true);
    });
  });

  describe('认领归属校验、409 区分提示与 status/decision_status 同步', () => {
    it('非任务所有者认领返回 403', async () => {
      setupQueryMock((sql: string) => {
        const s = String(sql);
        if (s.includes('FROM projects p') && s.includes('team_members')) {
          return { rows: [{ project_id: PROJ_1, team_id: TEAM_1, member_id: USER_A, is_admin: false, role: '开发' }] } as any;
        }
        if (s.includes('SELECT * FROM agent_runner_tasks WHERE id = $1')) {
          return { rows: [{ id: TASK_1, project_id: PROJ_1, owner_user_id: USER_A, status: 'queued', decision_status: 'pending_claim' }] } as any;
        }
        return { rows: [] } as any;
      });

      const res = await request('POST', `/api/projects/${PROJ_1}/runner-tasks/${TASK_1}/claim`, tokenB, {});
      expect(res.status).toBe(403);
    });

    it('已取消任务认领返回 409 TASK_ALREADY_ENDED，已认领任务返回 409 TASK_ALREADY_CLAIMED', async () => {
      setupQueryMock((sql: string) => {
        const s = String(sql);
        if (s.includes('FROM projects p') && s.includes('team_members')) {
          return { rows: [{ project_id: PROJ_1, team_id: TEAM_1, member_id: USER_A, is_admin: true, role: '开发' }] } as any;
        }
        if (s.includes('SELECT * FROM agent_runner_tasks WHERE id = $1')) {
          return { rows: [{ id: TASK_1, project_id: PROJ_1, owner_user_id: USER_A, status: 'canceled', decision_status: 'pending_claim' }] } as any;
        }
        return { rows: [] } as any;
      });
      const endedRes = await request('POST', `/api/projects/${PROJ_1}/runner-tasks/${TASK_1}/claim`, tokenA, {});
      expect(endedRes.status).toBe(409);
      expect(endedRes.json.code).toBe('TASK_ALREADY_ENDED');
      expect(endedRes.json.error).toContain('已结束或已取消');

      setupQueryMock((sql: string) => {
        const s = String(sql);
        if (s.includes('FROM projects p') && s.includes('team_members')) {
          return { rows: [{ project_id: PROJ_1, team_id: TEAM_1, member_id: USER_A, is_admin: true, role: '开发' }] } as any;
        }
        if (s.includes('SELECT * FROM agent_runner_tasks WHERE id = $1')) {
          return { rows: [{ id: TASK_1, project_id: PROJ_1, owner_user_id: USER_A, status: 'running', decision_status: 'in_progress' }] } as any;
        }
        return { rows: [] } as any;
      });
      const claimedRes = await request('POST', `/api/projects/${PROJ_1}/runner-tasks/${TASK_1}/claim`, tokenA, {});
      expect(claimedRes.status).toBe(409);
      expect(claimedRes.json.code).toBe('TASK_ALREADY_CLAIMED');
      expect(claimedRes.json.error).toContain('已被其他终端认领');
    });

    it('cancel 与 handleRunnerTaskStatus(failed) 同步把 decision_status 置为 dismissed', async () => {
      let cancelSql = '';
      setupQueryMock((sql: string) => {
        const s = String(sql);
        if (s.includes('FROM projects p') && s.includes('team_members')) {
          return { rows: [{ project_id: PROJ_1, team_id: TEAM_1, member_id: USER_A, is_admin: true, role: '开发' }] } as any;
        }
        if (s.includes('SELECT * FROM agent_runner_tasks WHERE id = $1')) {
          return { rows: [{ id: TASK_1, project_id: PROJ_1, team_id: TEAM_1, owner_user_id: USER_A, status: 'queued' }] } as any;
        }
        if (s.includes("SET status = 'canceled'")) {
          cancelSql = s;
          return { rows: [{ id: TASK_1, project_id: PROJ_1, team_id: TEAM_1, owner_user_id: USER_A, status: 'canceled', decision_status: 'dismissed' }] } as any;
        }
        return { rows: [] } as any;
      });

      const res = await request('POST', `/api/projects/${PROJ_1}/runner-tasks/${TASK_1}/cancel`, tokenA, {});
      expect(res.status).toBe(200);
      expect(cancelSql).toContain("decision_status = 'dismissed'");

      let runnerSql = '';
      setupQueryMock((sql: string) => {
        runnerSql = String(sql);
        return { rows: [{ id: TASK_1, project_id: PROJ_1, team_id: TEAM_1, owner_user_id: USER_A, status: 'failed', decision_status: 'dismissed' }] } as any;
      });
      await handleRunnerTaskStatus(USER_A, { taskId: TASK_1, status: 'failed', error: 'boom' });
      expect(runnerSql).toContain('decision_status = CASE');
    });

    it('GET /api/me/bot-tasks?status=open 过滤 canceled/failed 任务并对历史残留行归一化 decisionStatus', async () => {
      let lastSql = '';
      setupQueryMock((sql: string) => {
        lastSql = String(sql);
        return {
          rows: [
            {
              id: TASK_1,
              project_id: PROJ_1,
              project_name: '浙江会务系统',
              project_accent_color: '#2563EB',
              team_id: TEAM_1,
              seat_id: SEAT_A,
              seat_display_name: '达分歧_bot',
              owner_user_id: USER_A,
              trigger_message_id: '77777777-7777-4777-8777-777777777777',
              status: 'canceled',
              decision_status: 'pending_claim'
            }
          ]
        } as any;
      });

      const res = await request('GET', '/api/me/bot-tasks?status=open', tokenA);
      expect(res.status).toBe(200);
      expect(lastSql).toContain("NOT IN ('canceled', 'cancelled', 'failed', 'timed_out')");
      expect(res.json.data[0].decisionStatus).toBe('dismissed');
      expect(res.json.data[0].projectAccentColor).toBe('#2563EB');
    });
  });

  describe('项目主题色 accentColor 三端支持', () => {
    it('POST/PUT /api/projects 校验 #RRGGBB 并在响应与 WS 中返回 accentColor', async () => {
      setupQueryMock((sql: string) => {
        const s = String(sql);
        if (s.includes('SELECT is_admin FROM team_members')) {
          return { rows: [{ is_admin: true }] } as any;
        }
        if (s.includes('INSERT INTO projects')) {
          return {
            rows: [
              {
                id: PROJ_1,
                team_id: TEAM_1,
                name: '浙江会务系统',
                description: null,
                git_repo_url: null,
                accent_color: '#059669',
                linked_project_ids: []
              }
            ]
          } as any;
        }
        return { rows: [] } as any;
      });

      const bad = await request('POST', '/api/projects', tokenA, {
        teamId: TEAM_1,
        name: '浙江会务系统',
        accentColor: 'not-a-color'
      });
      expect(bad.status).toBe(400);

      const ok = await request('POST', '/api/projects', tokenA, {
        teamId: TEAM_1,
        name: '浙江会务系统',
        accentColor: '#059669'
      });
      expect(ok.status).toBe(200);
      expect(ok.json.data.accentColor).toBe('#059669');
      expect(mockBroadcast).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({ accentColor: '#059669' })
        })
      );
    });
  });
});
