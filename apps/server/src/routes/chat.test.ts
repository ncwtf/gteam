import http from 'http';
import { randomUUID } from 'crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import jwt from 'jsonwebtoken';
import { WebSocketServer, WebSocket } from 'ws';
import { WSEventType } from '@gteam/shared';
import { query } from '../db';
import { createApp } from '../index';
import {
  closeAllWebSockets,
  isRunnerOnline,
  resetRunnerState,
  setupWebSocket
} from '../websocket';
import { handleRunnerTaskStatus, registerChatRunnerHandlers } from './chat';

jest.mock('../db', () => ({
  query: jest.fn()
}));

const mockQuery = query as jest.MockedFunction<typeof query>;

const SECRET = 'dev-secret-change-in-production';
const TEAM = '11111111-1111-4111-8111-111111111111';
const P1 = '22222222-2222-4222-8222-222222222222';
const P2 = '33333333-3333-4333-8333-333333333333';
const OWNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SEAT_A = '44444444-4444-4444-8444-444444444444';
const SEAT_B = '55555555-5555-4555-8555-555555555555';

const ownerToken = jwt.sign({ userId: OWNER, email: 'owner@example.com' }, SECRET);
const otherToken = jwt.sign({ userId: OTHER, email: 'other@example.com' }, SECRET);
const agentToken = jwt.sign(
  {
    userId: OWNER,
    email: 'owner@example.com',
    kind: 'agent',
    tokenType: 'agent_mcp',
    scopes: ['docs']
  },
  SECRET
);

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('png-body')
]);
const JPEG_BYTES = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.from('jpeg-body')
]);

interface FakeState {
  users: Map<string, any>;
  projects: Map<string, any>;
  teamMembers: Map<string, { is_admin: boolean; role: string }>;
  seats: Map<string, any>;
  messages: any[];
  attachments: Map<string, any>;
  tasks: Map<string, any>;
}

let state: FakeState;
let clock = Date.now();

function nextDate(): Date {
  clock += 1000;
  return new Date(clock);
}

function resetState() {
  // 离线队列只派发 24 小时内的任务，测试数据必须落在当前时间附近。
  clock = Date.now() - 60_000;
  state = {
    users: new Map([
      [OWNER, { id: OWNER, name: 'Owner Person', email: 'owner@example.com' }],
      [OTHER, { id: OTHER, name: 'Other Person', email: 'other@example.com' }]
    ]),
    projects: new Map([
      [P1, { id: P1, team_id: TEAM }],
      [P2, { id: P2, team_id: TEAM }]
    ]),
    teamMembers: new Map([
      [`${TEAM}:${OWNER}`, { is_admin: false, role: '开发' }],
      [`${TEAM}:${OTHER}`, { is_admin: false, role: '开发' }]
    ]),
    seats: new Map(),
    messages: [],
    attachments: new Map(),
    tasks: new Map()
  };
}

function seedSeat(overrides: any = {}) {
  const row = {
    id: overrides.id || randomUUID(),
    project_id: P1,
    team_id: TEAM,
    owner_user_id: OWNER,
    display_name: 'Agent',
    role_label: '',
    runner_mode: 'builtin_readonly',
    enabled: true,
    last_seen_at: null,
    created_at: nextDate(),
    updated_at: nextDate(),
    ...overrides
  };
  state.seats.set(row.id, row);
  return row;
}

function seedMessage(overrides: any = {}) {
  const row = {
    id: overrides.id || randomUUID(),
    project_id: P1,
    team_id: TEAM,
    sender_user_id: OWNER,
    sender_type: 'user',
    sender_agent_seat_id: null,
    sender_name: 'Owner Person',
    content: 'hello',
    message_kind: 'chat',
    reply_to_message_id: null,
    mentions_json: [],
    attachments_json: [],
    root_thread_id: null,
    round: 0,
    created_at: nextDate(),
    ...overrides
  };
  state.messages.push(row);
  return row;
}

function rows(list: any[]) {
  return { rows: list, rowCount: list.length } as any;
}

function installFakeDb() {
  mockQuery.mockImplementation(async (sql: string, params: any[] = []) => {
    const text = String(sql).replace(/\s+/g, ' ').trim();

    if (text.includes('revoked_tokens')) return rows([]);
    if (text.includes('token_valid_after')) return rows([{ token_valid_after: null }]);

    if (text.startsWith('SELECT DISTINCT t.id FROM teams')) {
      const userId = params[0];
      const teamIds = Array.from(state.teamMembers.keys())
        .filter((key) => key.endsWith(`:${userId}`))
        .map((key) => key.split(':')[0]);
      return rows(teamIds.map((id) => ({ id })));
    }

    // Runner hello: 校验项目属于用户所在团队
    if (text.startsWith('SELECT p.id, p.team_id FROM projects p')) {
      const ids: string[] = params[0] || [];
      const userId = params[1];
      const result: any[] = [];
      for (const projectId of ids) {
        const project = state.projects.get(projectId);
        if (!project) continue;
        if (!state.teamMembers.has(`${project.team_id}:${userId}`)) continue;
        result.push({ id: project.id, team_id: project.team_id });
      }
      return rows(result);
    }

    // loadProjectAccess
    if (text.includes('tm.user_id AS member_id')) {
      const projectId = params[0];
      const userId = params[1];
      const project = state.projects.get(projectId);
      if (!project) return rows([]);
      const member = state.teamMembers.get(`${project.team_id}:${userId}`);
      return rows([
        {
          team_id: project.team_id,
          member_id: member ? userId : null,
          is_admin: member?.is_admin ?? false,
          role: member?.role ?? null
        }
      ]);
    }

    if (text.startsWith('SELECT id, name, email, avatar_storage_key, avatar_updated_at FROM users WHERE id = $1')) {
      const user = state.users.get(params[0]);
      return rows(
        user
          ? [
              {
                id: user.id,
                name: user.name,
                email: user.email,
                avatar_storage_key: user.avatar_storage_key ?? null,
                avatar_updated_at: user.avatar_updated_at ?? null
              }
            ]
          : []
      );
    }

    if (text.startsWith('SELECT id, name, avatar_storage_key, avatar_updated_at FROM users WHERE id = ANY($1::uuid[])')) {
      const ids: string[] = params[0] || [];
      const list = ids
        .map((id) => state.users.get(id))
        .filter(Boolean)
        .map((user) => ({
          id: user.id,
          name: user.name,
          avatar_storage_key: user.avatar_storage_key ?? null,
          avatar_updated_at: user.avatar_updated_at ?? null
        }));
      return rows(list);
    }

    // Runner hello: 更新席位 last_seen_at（可选 adapter_name）
    if (text.startsWith('UPDATE project_agent_seats SET last_seen_at')) {
      const userId = params[0];
      const projectIds: string[] = params[1] || [];
      const adapterName = typeof params[2] === 'string' ? params[2] : undefined;
      const matched = Array.from(state.seats.values()).filter(
        (seat) =>
          seat.owner_user_id === userId &&
          projectIds.includes(seat.project_id) &&
          seat.enabled === true
      );
      for (const seat of matched) {
        seat.last_seen_at = new Date();
        if (adapterName !== undefined) seat.adapter_name = adapterName;
      }
      return rows(matched.map((seat) => ({
        id: seat.id,
        project_id: seat.project_id,
        team_id: seat.team_id,
        adapter_name: seat.adapter_name ?? null
      })));
    }

    // 附件校验（POST messages）
    if (
      text.startsWith(
        'SELECT id, filename, mime_type, media_kind, size_bytes FROM chat_attachments WHERE id = ANY($1::uuid[]) AND project_id = $2'
      )
    ) {
      const ids: string[] = params[0] || [];
      const projectId = params[1];
      return rows(
        ids
          .map((id) => state.attachments.get(id))
          .filter((row) => row && row.project_id === projectId)
      );
    }

    // GET messages 批量取附件
    if (
      text.startsWith(
        'SELECT id, filename, mime_type, media_kind, size_bytes FROM chat_attachments WHERE project_id = $1 AND id = ANY($2::uuid[])'
      )
    ) {
      const projectId = params[0];
      const ids: string[] = params[1] || [];
      return rows(
        ids
          .map((id) => state.attachments.get(id))
          .filter((row) => row && row.project_id === projectId)
      );
    }

    // RunnerTaskAssigned payload 批量取附件
    if (
      text.startsWith(
        'SELECT id, filename, mime_type FROM chat_attachments WHERE project_id = $1 AND id = ANY($2::uuid[])'
      )
    ) {
      const projectId = params[0];
      const ids: string[] = params[1] || [];
      return rows(
        ids
          .map((id) => state.attachments.get(id))
          .filter((row) => row && row.project_id === projectId)
          .map((row) => ({ id: row.id, filename: row.filename, mime_type: row.mime_type }))
      );
    }

    // 项目名称（RunnerTaskAssigned contextSummary）
    if (text.startsWith('SELECT name FROM projects WHERE id = $1')) {
      const project = state.projects.get(params[0]);
      return rows(project?.name ? [{ name: project.name }] : []);
    }

    // 团队配额
    if (text.startsWith('SELECT COALESCE(SUM(size_bytes), 0)::bigint AS total FROM chat_attachments WHERE team_id = $1')) {
      const teamId = params[0];
      const total = Array.from(state.attachments.values())
        .filter((row) => row.team_id === teamId)
        .reduce((sum, row) => sum + Number(row.size_bytes || 0), 0);
      return rows([{ total: String(total) }]);
    }

    // 单条附件
    if (text.startsWith('SELECT * FROM chat_attachments WHERE id = $1')) {
      const row = state.attachments.get(params[0]);
      return rows(row ? [row] : []);
    }

    if (text.startsWith('UPDATE project_agent_seats SET avatar_attachment_id')) {
      const [project, owner, imageId] = params;
      const seat = Array.from(state.seats.values()).find(
        s => s.project_id === project && s.owner_user_id === owner && s.is_personal_bot
      );
      const image = state.attachments.get(imageId);
      if (!seat || imageId && (!image || image.uploader_user_id !== owner || image.project_id !== project ||
          image.media_kind !== 'image' || image.size_bytes > 5242880)) return rows([]);
      seat.avatar_attachment_id = imageId;
      return rows([seat]);
    }

    if (text.includes('avatar_attachment_id FROM project_agent_seats WHERE project_id = $1 AND id = ANY')) {
      return rows(Array.from(state.seats.values()).filter(s => s.project_id === params[0] && params[1].includes(s.id)));
    }

    // POST 插入附件
    if (text.startsWith('INSERT INTO chat_attachments')) {
      const [id, projectId, teamId, uploaderUserId, filename, mimeType, mediaKind, sizeBytes, storageKey, sha256] =
        params;
      const row = {
        id,
        project_id: projectId,
        team_id: teamId,
        uploader_user_id: uploaderUserId,
        filename,
        mime_type: mimeType,
        media_kind: mediaKind,
        size_bytes: Number(sizeBytes),
        storage_key: storageKey,
        sha256,
        created_at: new Date()
      };
      state.attachments.set(id, row);
      return rows([row]);
    }

    // 批量取回复父消息
    if (
      text.startsWith(
        'SELECT id, sender_user_id, sender_name, sender_type, sender_agent_seat_id, content, attachments_json FROM chat_messages WHERE id = ANY($1::uuid[]) AND project_id = $2'
      )
    ) {
      const ids: string[] = params[0] || [];
      const projectId = params[1];
      const found = state.messages.filter(
        (msg) => msg.project_id === projectId && ids.includes(String(msg.id))
      );
      return rows(
        found.map((msg) => ({
          id: msg.id,
          sender_name: msg.sender_name,
          sender_type: msg.sender_type,
          content: msg.content,
          attachments_json: msg.attachments_json
        }))
      );
    }

    // 单条父消息
    if (text.startsWith('SELECT * FROM chat_messages WHERE id = $1 AND project_id = $2')) {
      const found = state.messages.find(
        (msg) => String(msg.id) === String(params[0]) && msg.project_id === params[1]
      );
      return rows(found ? [found] : []);
    }

    // RunnerTaskAssigned 最近的线程消息
    if (
      text.startsWith(
        'SELECT * FROM chat_messages WHERE project_id = $1 AND root_thread_id = $2'
      )
    ) {
      const projectId = params[0];
      const rootThreadId = params[1];
      const limit = Number(params[params.length - 1]);
      const list = state.messages
        .filter((msg) => msg.project_id === projectId && msg.root_thread_id === rootThreadId)
        .sort((a, b) => {
          const diff = new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
          if (diff !== 0) return diff;
          return String(b.id).localeCompare(String(a.id));
        });
      return rows(list.slice(0, limit));
    }

    // GET 消息分页
    if (text.startsWith('SELECT * FROM chat_messages WHERE project_id = $1')) {
      const projectId = params[0];
      let list = state.messages.filter((msg) => msg.project_id === projectId);
      if (text.includes("message_kind = 'decision_needed'")) {
        list = list.filter((msg) => msg.message_kind === 'decision_needed');
      }
      if (text.includes("message_kind = 'artifact'")) {
        list = list.filter((msg) => msg.message_kind === 'artifact');
      }
      if (text.includes('(created_at, id) <')) {
        const cursorId = params[1];
        const cursor = state.messages.find(
          (msg) => String(msg.id) === String(cursorId) && msg.project_id === projectId
        );
        if (!cursor) return rows([]);
        const cursorTime = new Date(cursor.created_at).getTime();
        list = list.filter((msg) => {
          const time = new Date(msg.created_at).getTime();
          return time < cursorTime || (time === cursorTime && String(msg.id) < String(cursor.id));
        });
      } else if (text.includes('created_at < $')) {
        const cursorTime = new Date(params[1]).getTime();
        list = list.filter((msg) => new Date(msg.created_at).getTime() < cursorTime);
      }
      const limit = Number(params[params.length - 1]);
      list = [...list].sort((a, b) => {
        const diff = new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
        if (diff !== 0) return diff;
        return String(b.id).localeCompare(String(a.id));
      });
      return rows(list.slice(0, limit));
    }

    // 插入聊天消息
    if (text.startsWith('INSERT INTO chat_messages')) {
      if (text.includes("'GTeam'")) {
        const [id, projectId, teamId, content, replyToMessageId, rootThreadId, round] = params;
        const row = {
          id,
          project_id: projectId,
          team_id: teamId,
          sender_user_id: null,
          sender_type: 'agent',
          sender_agent_seat_id: null,
          sender_name: 'GTeam',
          content,
          message_kind: 'decision_needed',
          reply_to_message_id: replyToMessageId,
          mentions_json: [],
          attachments_json: [],
          root_thread_id: rootThreadId,
          round: Number(round),
          created_at: nextDate()
        };
        state.messages.push(row);
        return rows([row]);
      }
      const [
        id,
        projectId,
        teamId,
        senderUserId,
        senderType,
        senderAgentSeatId,
        senderName,
        content,
        messageKind,
        replyToMessageId,
        mentionsJson,
        attachmentsJson,
        rootThreadId,
        round
      ] = params;
      const row = {
        id,
        project_id: projectId,
        team_id: teamId,
        sender_user_id: senderUserId,
        sender_type: senderType,
        sender_agent_seat_id: senderAgentSeatId,
        sender_name: senderName,
        content,
        message_kind: messageKind,
        reply_to_message_id: replyToMessageId,
        mentions_json: JSON.parse(mentionsJson),
        attachments_json: JSON.parse(attachmentsJson),
        root_thread_id: rootThreadId,
        round: Number(round),
        created_at: nextDate()
      };
      state.messages.push(row);
      return rows([row]);
    }

    // GET agent-seats 列表（带 owner join）
    if (text.startsWith('SELECT s.*, u.name AS owner_name')) {
      const projectId = params[0];
      const list = Array.from(state.seats.values())
        .filter((seat) => seat.project_id === projectId)
        .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
        .map((seat) => {
          const user = state.users.get(seat.owner_user_id);
          return { ...seat, owner_name: user?.name ?? null, owner_email: user?.email ?? null };
        });
      return rows(list);
    }

    // PUT agent-seats/me upsert
    if (text.startsWith('INSERT INTO project_agent_seats')) {
      const [
        projectId,
        teamId,
        ownerUserId,
        displayName,
        roleLabel,
        runnerMode,
        enabled,
        adapterName,
        hasAdapterName
      ] = params;
      let row = Array.from(state.seats.values()).find(
        (seat) => seat.project_id === projectId && seat.owner_user_id === ownerUserId
      );
      if (row) {
        row.display_name = displayName;
        row.role_label = roleLabel;
        row.runner_mode = runnerMode;
        row.enabled = Boolean(enabled);
        if (hasAdapterName) row.adapter_name = adapterName ?? null;
        row.updated_at = nextDate();
      } else {
        row = {
          id: randomUUID(),
          project_id: projectId,
          team_id: teamId,
          owner_user_id: ownerUserId,
          display_name: displayName,
          role_label: roleLabel,
          runner_mode: runnerMode,
          adapter_name: hasAdapterName ? adapterName ?? null : null,
          enabled: Boolean(enabled),
          last_seen_at: null,
          created_at: nextDate(),
          updated_at: nextDate()
        };
        state.seats.set(row.id, row);
      }
      return rows([row]);
    }

    if (text.startsWith('SELECT * FROM project_agent_seats WHERE id = $1 AND project_id = $2')) {
      const row = state.seats.get(params[0]);
      return rows(row && row.project_id === params[1] ? [row] : []);
    }

    if (
      text.startsWith(
        'SELECT * FROM project_agent_seats WHERE project_id = $1 AND enabled = TRUE'
      )
    ) {
      const list = Array.from(state.seats.values())
        .filter((seat) => seat.project_id === params[0] && seat.enabled === true)
        .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
      return rows(list);
    }

    // 离线排队任务查询
    if (text.startsWith('SELECT * FROM agent_runner_tasks WHERE owner_user_id = $1')) {
      const ownerId = params[0];
      const projectIds: string[] = params[1] || [];
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      const list = Array.from(state.tasks.values())
        .filter(
          (task) =>
            task.owner_user_id === ownerId &&
            projectIds.includes(task.project_id) &&
            task.status === 'queued' &&
            new Date(task.created_at).getTime() > cutoff
        )
        .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
        .slice(0, 20);
      return rows(list);
    }

    // 单条任务
    if (text.startsWith('SELECT * FROM agent_runner_tasks WHERE id = $1 AND project_id = $2')) {
      const task = state.tasks.get(params[0]);
      return rows(task && task.project_id === params[1] ? [task] : []);
    }

    // GET runner-tasks 列表
    if (text.startsWith('SELECT * FROM agent_runner_tasks WHERE project_id = $1')) {
      let list = Array.from(state.tasks.values()).filter(
        (task) => task.project_id === params[0]
      );
      if (text.includes("status IN ('queued', 'dispatched', 'running')")) {
        list = list.filter((task) =>
          ['queued', 'dispatched', 'running'].includes(task.status)
        );
      } else if (text.includes('AND status = $2')) {
        list = list.filter((task) => task.status === params[1]);
      }
      list = list.sort(
        (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      );
      return rows(list.slice(0, 100));
    }

    // 插入任务
    if (text.startsWith('INSERT INTO agent_runner_tasks')) {
      const [
        idempotencyKey,
        projectId,
        teamId,
        seatId,
        ownerUserId,
        triggerMessageId,
        replyToMessageId,
        rootThreadId,
        round
      ] = params;
      const existing = Array.from(state.tasks.values()).find(
        (task) => task.idempotency_key === idempotencyKey
      );
      if (existing) return rows([]);
      const status = text.includes("'escalated'") ? 'escalated' : 'queued';
      const created = nextDate();
      const row = {
        id: randomUUID(),
        idempotency_key: idempotencyKey,
        project_id: projectId,
        team_id: teamId,
        seat_id: seatId,
        owner_user_id: ownerUserId,
        trigger_message_id: triggerMessageId,
        reply_to_message_id: replyToMessageId,
        root_thread_id: rootThreadId,
        round: Number(round),
        status,
        error_message: null,
        created_at: created,
        updated_at: created,
        completed_at: null
      };
      state.tasks.set(row.id, row);
      return rows([row]);
    }

    // 任务原子状态流转
    if (text.startsWith('UPDATE agent_runner_tasks')) {
      if (text.includes("SET status = 'completed'")) {
        const [taskId, projectId, ownerId, seatId] = params;
        const task = state.tasks.get(taskId);
        if (
          !task ||
          task.project_id !== projectId ||
          task.owner_user_id !== ownerId ||
          task.seat_id !== seatId ||
          !['dispatched', 'running'].includes(task.status)
        ) {
          return rows([]);
        }
        task.status = 'completed';
        task.completed_at = new Date();
        task.updated_at = new Date();
        return rows([task]);
      }
      if (
        text.includes("SET status = 'dispatched'") &&
        text.includes("WHERE id = $1 AND status = 'queued'")
      ) {
        const task = state.tasks.get(params[0]);
        if (!task || task.status !== 'queued') return rows([]);
        task.status = 'dispatched';
        task.updated_at = new Date();
        return rows([task]);
      }
      if (
        text.includes("SET status = 'queued'") &&
        text.includes("WHERE id = $1 AND status = 'dispatched'")
      ) {
        const task = state.tasks.get(params[0]);
        if (!task || task.status !== 'dispatched') return rows([]);
        task.status = 'queued';
        task.updated_at = new Date();
        return rows([task]);
      }
      if (
        text.includes("SET status = 'canceled'") &&
        text.includes("status IN ('queued', 'dispatched', 'running')")
      ) {
        const [taskId, projectId] = params;
        const task = state.tasks.get(taskId);
        if (
          !task ||
          task.project_id !== projectId ||
          !['queued', 'dispatched', 'running'].includes(task.status)
        ) {
          return rows([]);
        }
        task.status = 'canceled';
        task.completed_at = new Date();
        task.updated_at = new Date();
        return rows([task]);
      }
      if (text.startsWith('UPDATE agent_runner_tasks SET status = $1')) {
        const [status, errorMessage, taskId, ownerId] = params;
        const task = state.tasks.get(taskId);
        if (
          !task ||
          task.owner_user_id !== ownerId ||
          !['dispatched', 'running'].includes(task.status)
        ) {
          return rows([]);
        }
        task.status = status;
        task.error_message = errorMessage ?? null;
        task.updated_at = new Date();
        if (status === 'failed' || status === 'canceled') {
          task.completed_at = new Date();
        }
        return rows([task]);
      }
    }

    throw new Error(`未模拟的 SQL: ${text}`);
  });
}

let httpServer: http.Server;
let baseUrl = '';
let wsServer: http.Server;
let wsUrl = '';
let attachmentDir = '';
const openSockets: WebSocket[] = [];

async function request(
  method: string,
  pathname: string,
  opts: {
    token?: string;
    body?: unknown;
    rawBody?: Buffer;
    contentType?: string;
    headers?: Record<string, string>;
  } = {}
) {
  const headers: Record<string, string> = { ...(opts.headers || {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  let fetchBody: any;
  if (opts.rawBody) {
    headers['content-type'] = opts.contentType || 'application/octet-stream';
    fetchBody = new Uint8Array(opts.rawBody);
  } else if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    fetchBody = JSON.stringify(opts.body);
  }
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: fetchBody
  });
  const buffer = Buffer.from(await res.arrayBuffer());
  let body: any = {};
  try {
    body = buffer.length ? JSON.parse(buffer.toString('utf8')) : {};
  } catch {
    body = { raw: buffer.toString('utf8') };
  }
  return { status: res.status, headers: res.headers, body, buffer };
}

function bindMultipart(file: { name: string; type: string; bytes: Buffer }) {
  const boundary = `----gteamchat${randomUUID().replace(/-/g, '')}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    rawBody: Buffer.concat([head, file.bytes, tail]),
    contentType: `multipart/form-data; boundary=${boundary}`
  };
}

async function uploadAttachment(
  projectId: string,
  token: string,
  file: { name: string; type: string; bytes: Buffer }
) {
  const form = bindMultipart(file);
  return request('POST', `/api/projects/${projectId}/chat/attachments`, {
    token,
    rawBody: form.rawBody,
    contentType: form.contentType
  });
}

function waitFor(predicate: () => boolean, timeout = 3000, label = '条件') {
  const start = Date.now();
  return new Promise<void>((resolve, reject) => {
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - start > timeout) {
        clearInterval(timer);
        reject(new Error(`等待${label}超时`));
      }
    }, 15);
  });
}

async function connectSocket(token: string) {
  const ws = new WebSocket(wsUrl);
  openSockets.push(ws);
  const messages: any[] = [];
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
  ws.send(JSON.stringify({ type: 'auth', token }));
  await waitFor(
    () => messages.some((m) => m.type === 'auth_success' || m.type === 'auth_error'),
    3000,
    'WebSocket 认证'
  );
  return { ws, messages };
}

async function connectRunner(userId: string, token: string, projectId = P1) {
  const client = await connectSocket(token);
  client.ws.send(
    JSON.stringify({ type: 'runner:hello', projectIds: [projectId], runnerMode: 'cli' })
  );
  await waitFor(() => isRunnerOnline(userId, projectId), 3000, 'Runner 上线');
  return client;
}

function taskByTrigger(triggerMessageId: string, seatId?: string) {
  return Array.from(state.tasks.values()).find(
    (task) =>
      task.trigger_message_id === triggerMessageId && (!seatId || task.seat_id === seatId)
  );
}

beforeAll(async () => {
  attachmentDir = mkdtempSync(path.join(tmpdir(), 'gteam-chat-'));
  process.env.CHAT_ATTACHMENTS_DIR = attachmentDir;

  resetState();
  installFakeDb();

  httpServer = http.createServer(createApp());
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address();
  if (!addr || typeof addr === 'string') throw new Error('missing http port');
  baseUrl = `http://127.0.0.1:${addr.port}`;

  wsServer = http.createServer();
  setupWebSocket(new WebSocketServer({ server: wsServer }), {
    authTimeoutMs: 5000,
    heartbeatIntervalMs: 60_000
  });
  await new Promise<void>((resolve) => wsServer.listen(0, '127.0.0.1', () => resolve()));
  const wsAddr = wsServer.address();
  if (!wsAddr || typeof wsAddr === 'string') throw new Error('missing ws port');
  wsUrl = `ws://127.0.0.1:${wsAddr.port}`;
});

afterAll(async () => {
  for (const ws of openSockets) {
    try {
      ws.terminate();
    } catch {
      // ignore
    }
  }
  await closeAllWebSockets();
  httpServer.closeAllConnections();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  await new Promise<void>((resolve) => wsServer.close(() => resolve()));
  delete process.env.CHAT_ATTACHMENTS_DIR;
  delete process.env.CHAT_TEAM_QUOTA_BYTES;
  delete process.env.RUNNER_MAX_ROUNDS;
  rmSync(attachmentDir, { recursive: true, force: true });
});

beforeEach(() => {
  resetState();
  installFakeDb();
  delete process.env.CHAT_TEAM_QUOTA_BYTES;
  delete process.env.RUNNER_MAX_ROUNDS;
});

afterEach(async () => {
  for (const ws of openSockets.splice(0)) {
    try {
      ws.terminate();
    } catch {
      // ignore
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 30));
  resetRunnerState();
  registerChatRunnerHandlers();
});

describe('成员在线状态和个人 Bot 头像', () => {
  it('同一账号的最后一个窗口关闭后才离线，用户 ID 不重复', async () => {
    const viewer = await connectSocket(ownerToken);
    const snapshots = () => viewer.messages.filter(m => m.type === 'member:presence' && m.teamId === TEAM);
    const first = await connectSocket(otherToken);
    const second = await connectSocket(otherToken);
    await waitFor(() => snapshots().length >= 3);
    expect(snapshots().at(-1).payload.userIds).toEqual([OWNER, OTHER]);
    first.ws.close();
    await waitFor(() => snapshots().length >= 4);
    expect(snapshots().at(-1).payload.userIds).toContain(OTHER);
    second.ws.close();
    await waitFor(() => snapshots().length >= 5);
    expect(snapshots().at(-1).payload.userIds).toEqual([OWNER]);
  });

  it('个人 Bot 只接受自己的项目图片，支持头像更新、历史消息与重置', async () => {
    const seat = seedSeat({ is_personal_bot: true, display_identity_mode: 'bot' });
    const other = seedSeat({ is_personal_bot: true, owner_user_id: OTHER });
    const listener = await connectSocket(otherToken);
    const upload = await uploadAttachment(P1, ownerToken, { name: 'bot.png', type: 'image/png', bytes: PNG_BYTES });
    const image = upload.body.data;
    const set = (token: string, attachmentId: string | null, project = P1) =>
      request('PUT', '/api/projects/' + project + '/agent-seats/me/avatar', { token, body: { attachmentId } });
    expect((await set(ownerToken, 'bad')).status).toBe(400);
    expect((await set(otherToken, image.id)).status).toBe(403);
    expect((await set(ownerToken, image.id, P2)).status).toBe(403);
    const saved = await set(ownerToken, image.id);
    expect(saved.status).toBe(200);
    expect(saved.body.data).toMatchObject({ seatId: seat.id, avatarUrl: image.url });
    expect(other.avatar_attachment_id).toBeUndefined();
    await waitFor(() => listener.messages.some(m => m.type === 'agent_seat:avatar' && m.payload.avatarUrl === image.url));
    seedMessage({ sender_type: 'agent', sender_agent_seat_id: seat.id });
    const read = async () => (await request('GET', '/api/projects/' + P1 + '/chat/messages', { token: ownerToken })).body.data.messages[0];
    expect((await read()).senderAvatarUrl).toBe(image.url);
    expect((await set(ownerToken, null)).status).toBe(200);
    expect((await read()).senderAvatarUrl).toBeNull();
  });
});

describe('项目聊天消息读取', () => {
  it('返回升序消息、hasMore 游标分页、decisions/artifacts 过滤和完整字段', async () => {
    const attachmentId = randomUUID();
    state.attachments.set(attachmentId, {
      id: attachmentId,
      project_id: P1,
      team_id: TEAM,
      uploader_user_id: OWNER,
      filename: 'shot.png',
      mime_type: 'image/png',
      media_kind: 'image',
      size_bytes: 123,
      storage_key: `${randomUUID()}.png`,
      sha256: 'x',
      created_at: new Date()
    });
    const base = new Date('2026-12-02T00:00:00.000Z').getTime();
    const m1 = seedMessage({ id: randomUUID(), content: 'm1', created_at: new Date(base + 1000) });
    const m2 = seedMessage({ id: randomUUID(), content: 'm2', created_at: new Date(base + 2000) });
    const m3 = seedMessage({
      id: randomUUID(),
      content: 'm3 decision',
      message_kind: 'decision_needed',
      created_at: new Date(base + 3000)
    });
    const m4 = seedMessage({
      id: randomUUID(),
      content: 'm4 reply',
      reply_to_message_id: m3.id,
      attachments_json: [attachmentId],
      created_at: new Date(base + 4000)
    });
    const m5 = seedMessage({
      id: randomUUID(),
      content: 'm5 artifact',
      message_kind: 'artifact',
      created_at: new Date(base + 5000)
    });

    const page1 = await request('GET', `/api/projects/${P1}/chat/messages?limit=2`, {
      token: ownerToken
    });
    expect(page1.status).toBe(200);
    expect(page1.body.success).toBe(true);
    expect(page1.body.data.hasMore).toBe(true);
    expect(page1.body.data.messages.map((m: any) => m.id)).toEqual([m4.id, m5.id]);

    const page2 = await request(
      'GET',
      `/api/projects/${P1}/chat/messages?limit=2&before=${m4.id}`,
      { token: ownerToken }
    );
    expect(page2.status).toBe(200);
    expect(page2.body.data.hasMore).toBe(true);
    expect(page2.body.data.messages.map((m: any) => m.id)).toEqual([m2.id, m3.id]);

    const page3 = await request(
      'GET',
      `/api/projects/${P1}/chat/messages?limit=2&before=${m2.id}`,
      { token: ownerToken }
    );
    expect(page3.body.data.hasMore).toBe(false);
    expect(page3.body.data.messages.map((m: any) => m.id)).toEqual([m1.id]);

    const byTimestamp = await request(
      'GET',
      `/api/projects/${P1}/chat/messages?limit=10&before=${encodeURIComponent(
        new Date(base + 6000).toISOString()
      )}`,
      { token: ownerToken }
    );
    expect(byTimestamp.body.data.messages.map((m: any) => m.id)).toEqual([
      m1.id,
      m2.id,
      m3.id,
      m4.id,
      m5.id
    ]);

    const decisions = await request(
      'GET',
      `/api/projects/${P1}/chat/messages?filter=decisions`,
      { token: ownerToken }
    );
    expect(decisions.body.data.messages.map((m: any) => m.id)).toEqual([m3.id]);

    const artifacts = await request(
      'GET',
      `/api/projects/${P1}/chat/messages?filter=artifacts`,
      { token: ownerToken }
    );
    expect(artifacts.body.data.messages.map((m: any) => m.id)).toEqual([m5.id]);

    const all = await request('GET', `/api/projects/${P1}/chat/messages?limit=10`, {
      token: ownerToken
    });
    const m4View = all.body.data.messages.find((m: any) => m.id === m4.id);
    expect(m4View).toMatchObject({
      id: m4.id,
      projectId: P1,
      senderUserId: OWNER,
      senderType: 'user',
      senderName: 'Owner Person',
      content: 'm4 reply',
      messageKind: 'chat',
      round: 0,
      mentions: []
    });
    expect(m4View.replyTo).toEqual({
      id: m3.id,
      senderName: 'Owner Person',
      senderType: 'user',
      excerpt: 'm3 decision',
      hasAttachments: false
    });
    expect(m4View.attachments).toEqual([
      {
        id: attachmentId,
        filename: 'shot.png',
        mimeType: 'image/png',
        mediaKind: 'image',
        sizeBytes: 123,
        url: `/api/projects/${P1}/chat/attachments/${attachmentId}`,
        thumbUrl: `/api/projects/${P1}/chat/attachments/${attachmentId}`
      }
    ]);
  });

  it('拒绝非项目成员访问', async () => {
    state.teamMembers.delete(`${TEAM}:${OTHER}`);
    const res = await request('GET', `/api/projects/${P1}/chat/messages`, {
      token: otherToken
    });
    expect(res.status).toBe(403);
  });
});

describe('消息发送、@Agent 派发与防循环', () => {
  it('普通闲聊不创建任何任务', async () => {
    seedSeat({ id: SEAT_A, owner_user_id: OWNER, display_name: 'CodeBot' });
    const res = await request('POST', `/api/projects/${P1}/chat/messages`, {
      token: ownerToken,
      body: { content: '今天先随便聊聊，不召唤任何代理' }
    });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      projectId: P1,
      senderType: 'user',
      senderName: 'Owner Person',
      messageKind: 'chat',
      round: 0
    });
    expect(res.body.data.rootThreadId).toBe(res.body.data.id);
    expect(state.tasks.size).toBe(0);
  });

  it('@Agent 在 runner 在线时立即派发并推 RunnerTaskAssigned', async () => {
    seedSeat({ id: SEAT_A, owner_user_id: OWNER, display_name: 'CodeBot' });
    const runner = await connectRunner(OWNER, ownerToken, P1);

    const res = await request('POST', `/api/projects/${P1}/chat/messages`, {
      token: ownerToken,
      body: { content: '@CodeBot 帮我看下这个接口' }
    });
    expect(res.status).toBe(201);

    const task = taskByTrigger(res.body.data.id, SEAT_A);
    expect(task).toBeTruthy();
    expect(task.status).toBe('dispatched');
    expect(task.round).toBe(1);
    expect(task.root_thread_id).toBe(res.body.data.id);

    await waitFor(
      () =>
        runner.messages.some(
          (m) => m.type === WSEventType.RunnerTaskAssigned && m.payload?.id === task.id
        ),
      3000,
      'RunnerTaskAssigned'
    );
    const assigned = runner.messages.find(
      (m) => m.type === WSEventType.RunnerTaskAssigned && m.payload?.id === task.id
    );
    expect(assigned.payload).toMatchObject({ taskId: task.id, maxRounds: 3 });
    expect(Array.isArray(assigned.payload.messages)).toBe(true);
    expect(
      assigned.payload.messages.some((m: any) => m.content.includes('帮我看下这个接口'))
    ).toBe(true);
    expect(typeof assigned.payload.contextSummary).toBe('string');
  });

  it('runner 离线时任务入队，runner:hello 后按 FIFO 原子认领派发', async () => {
    seedSeat({ id: SEAT_A, owner_user_id: OWNER, display_name: 'CodeBot' });

    const first = await request('POST', `/api/projects/${P1}/chat/messages`, {
      token: ownerToken,
      body: { content: '@CodeBot 第一个任务' }
    });
    const second = await request('POST', `/api/projects/${P1}/chat/messages`, {
      token: ownerToken,
      body: { content: '@CodeBot 第二个任务' }
    });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);

    const task1 = taskByTrigger(first.body.data.id, SEAT_A);
    const task2 = taskByTrigger(second.body.data.id, SEAT_A);
    expect(task1.status).toBe('queued');
    expect(task2.status).toBe('queued');
    expect(new Date(task1.created_at).getTime()).toBeLessThan(
      new Date(task2.created_at).getTime()
    );

    const runner = await connectRunner(OWNER, ownerToken, P1);
    await waitFor(
      () => task1.status === 'dispatched' && task2.status === 'dispatched',
      3000,
      '离线任务认领'
    );
    await waitFor(
      () =>
        runner.messages.filter((m) => m.type === WSEventType.RunnerTaskAssigned).length >= 2,
      3000,
      'FIFO 派发事件'
    );
    const assignedIds = runner.messages
      .filter((m) => m.type === WSEventType.RunnerTaskAssigned)
      .map((m) => m.payload.id);
    expect(assignedIds).toEqual([task1.id, task2.id]);
    const assignedPayloads = runner.messages.filter(
      (m) => m.type === WSEventType.RunnerTaskAssigned
    );
    for (const assigned of assignedPayloads) {
      expect(assigned.payload.taskId).toBe(assigned.payload.id);
      expect(assigned.payload.maxRounds).toBe(3);
      expect(Array.isArray(assigned.payload.messages)).toBe(true);
      expect(assigned.payload.messages.length).toBeGreaterThan(0);
      expect(typeof assigned.payload.contextSummary).toBe('string');
    }
    const payload1 = assignedPayloads.find((m) => m.payload.id === task1.id);
    const payload2 = assignedPayloads.find((m) => m.payload.id === task2.id);
    expect(
      payload1.payload.messages.some((m: any) => m.content.includes('第一个任务'))
    ).toBe(true);
    expect(
      payload2.payload.messages.some((m: any) => m.content.includes('第二个任务'))
    ).toBe(true);
  });

  it('3 轮后自动升级 escalated 并写入系统 decision_needed 消息', async () => {
    const seatA = seedSeat({ id: SEAT_A, owner_user_id: OWNER, display_name: 'AgentA' });
    const seatB = seedSeat({ id: SEAT_B, owner_user_id: OTHER, display_name: 'AgentB' });
    const ownerRunner = await connectRunner(OWNER, ownerToken, P1);
    await connectRunner(OTHER, otherToken, P1);

    const human = await request('POST', `/api/projects/${P1}/chat/messages`, {
      token: ownerToken,
      body: { content: '@AgentA 开始协作' }
    });
    expect(human.status).toBe(201);
    const taskA1 = taskByTrigger(human.body.data.id, seatA.id);
    expect(taskA1.status).toBe('dispatched');
    expect(taskA1.round).toBe(1);

    const replyA1 = await request('POST', `/api/projects/${P1}/chat/messages`, {
      token: ownerToken,
      body: {
        content: '@AgentB 你来继续',
        replyToMessageId: human.body.data.id,
        asAgentSeatId: seatA.id,
        runnerTaskId: taskA1.id
      }
    });
    expect(replyA1.status).toBe(201);
    expect(replyA1.body.data.round).toBe(1);
    expect(replyA1.body.data.senderType).toBe('agent');
    expect(replyA1.body.data.senderName).toBe('AgentA');
    expect(taskA1.status).toBe('completed');
    await waitFor(
      () =>
        ownerRunner.messages.some(
          (m) =>
            m.type === WSEventType.RunnerTaskUpdated &&
            m.payload?.id === taskA1.id &&
            m.payload?.status === 'completed'
        ),
      3000,
      'RunnerTaskUpdated completed'
    );
    const taskB1 = taskByTrigger(replyA1.body.data.id, seatB.id);
    expect(taskB1.status).toBe('dispatched');
    expect(taskB1.round).toBe(2);

    const replyB1 = await request('POST', `/api/projects/${P1}/chat/messages`, {
      token: otherToken,
      body: {
        content: '@AgentA 你来继续',
        replyToMessageId: replyA1.body.data.id,
        asAgentSeatId: seatB.id,
        runnerTaskId: taskB1.id
      }
    });
    expect(replyB1.status).toBe(201);
    expect(replyB1.body.data.round).toBe(2);
    expect(taskB1.status).toBe('completed');
    const taskA2 = taskByTrigger(replyB1.body.data.id, seatA.id);
    expect(taskA2.status).toBe('dispatched');
    expect(taskA2.round).toBe(3);

    const replyA2 = await request('POST', `/api/projects/${P1}/chat/messages`, {
      token: ownerToken,
      body: {
        content: '@AgentB 继续',
        replyToMessageId: replyB1.body.data.id,
        asAgentSeatId: seatA.id,
        runnerTaskId: taskA2.id
      }
    });
    expect(replyA2.status).toBe(201);
    expect(replyA2.body.data.round).toBe(3);
    expect(taskA2.status).toBe('completed');

    const escalated = taskByTrigger(replyA2.body.data.id, seatB.id);
    expect(escalated).toBeTruthy();
    expect(escalated.status).toBe('escalated');
    expect(escalated.round).toBe(4);

    const systemMessage = state.messages.find(
      (msg) => msg.project_id === P1 && msg.sender_name === 'GTeam'
    );
    expect(systemMessage).toBeTruthy();
    expect(systemMessage).toMatchObject({
      sender_type: 'agent',
      sender_name: 'GTeam',
      message_kind: 'decision_needed',
      reply_to_message_id: replyA2.body.data.id,
      root_thread_id: human.body.data.id,
      round: 4,
      content: '自动协作已达到 3 轮上限，请人工拍板确认下一步。'
    });
  });

  it('忽略 Agent 自我 @ 提及，不产生新任务', async () => {
    const seatA = seedSeat({ id: SEAT_A, owner_user_id: OWNER, display_name: 'AgentA' });
    await connectRunner(OWNER, ownerToken, P1);

    const human = await request('POST', `/api/projects/${P1}/chat/messages`, {
      token: ownerToken,
      body: { content: '@AgentA 先来一轮' }
    });
    const task = taskByTrigger(human.body.data.id, seatA.id);
    expect(task.status).toBe('dispatched');

    const before = state.tasks.size;
    const selfReply = await request('POST', `/api/projects/${P1}/chat/messages`, {
      token: ownerToken,
      body: {
        content: '@AgentA 自言自语',
        asAgentSeatId: seatA.id,
        runnerTaskId: task.id
      }
    });
    expect(selfReply.status).toBe(201);
    expect(state.tasks.size).toBe(before);
  });

  it('已取消任务拒绝 Agent 回写并返回 409 TASK_NOT_ACTIVE', async () => {
    const seat = seedSeat({ id: SEAT_A, owner_user_id: OWNER, display_name: 'CodeBot' });
    const human = await request('POST', `/api/projects/${P1}/chat/messages`, {
      token: ownerToken,
      body: { content: '@CodeBot 任务' }
    });
    const task = taskByTrigger(human.body.data.id, seat.id);
    expect(task.status).toBe('queued');

    const cancel = await request(
      'POST',
      `/api/projects/${P1}/runner-tasks/${task.id}/cancel`,
      { token: ownerToken }
    );
    expect(cancel.status).toBe(200);
    expect(cancel.body.data.status).toBe('canceled');

    const messageCount = state.messages.length;
    const late = await request('POST', `/api/projects/${P1}/chat/messages`, {
      token: ownerToken,
      body: {
        content: '迟到的回写',
        asAgentSeatId: seat.id,
        runnerTaskId: task.id
      }
    });
    expect(late.status).toBe(409);
    expect(late.body).toMatchObject({
      success: false,
      error: '任务已结束或已取消，无法回写',
      code: 'TASK_NOT_ACTIVE'
    });
    expect(state.messages.length).toBe(messageCount);
  });

  it('取消任务：非所有者且非管理员返回 403，所有者可取消', async () => {
    const seat = seedSeat({ id: SEAT_A, owner_user_id: OWNER, display_name: 'AgentA' });
    const human = await request('POST', `/api/projects/${P1}/chat/messages`, {
      token: otherToken,
      body: { content: '@AgentA 请处理' }
    });
    expect(human.status).toBe(201);
    const task = taskByTrigger(human.body.data.id, seat.id);
    expect(task.owner_user_id).toBe(OWNER);

    const forbidden = await request(
      'POST',
      `/api/projects/${P1}/runner-tasks/${task.id}/cancel`,
      { token: otherToken }
    );
    expect(forbidden.status).toBe(403);
    expect(task.status).toBe('queued');

    const runner = await connectRunner(OWNER, ownerToken, P1);
    const allowed = await request(
      'POST',
      `/api/projects/${P1}/runner-tasks/${task.id}/cancel`,
      { token: ownerToken }
    );
    expect(allowed.status).toBe(200);
    expect(allowed.body.data.status).toBe('canceled');
    await waitFor(
      () =>
        runner.messages.some(
          (m) => m.type === WSEventType.RunnerCancel && m.payload?.taskId === task.id
        ),
      3000,
      'RunnerCancel'
    );
    const cancelEvent = runner.messages.find(
      (m) => m.type === WSEventType.RunnerCancel && m.payload?.taskId === task.id
    );
    expect(cancelEvent.payload).toMatchObject({
      taskId: task.id,
      projectId: P1,
      reason: 'canceled_by_user'
    });
  });

  it('GET agent-seats 与 GET runner-tasks?status=active 返回正确数据', async () => {
    seedSeat({ id: SEAT_A, owner_user_id: OWNER, display_name: 'AgentA' });
    const put = await request('PUT', `/api/projects/${P2}/agent-seats/me`, {
      token: ownerToken,
      body: { displayName: 'My Seat', roleLabel: 'Reviewer', runnerMode: 'cli' }
    });
    expect(put.status).toBe(200);
    expect(put.body.data).toMatchObject({
      projectId: P2,
      ownerUserId: OWNER,
      displayName: 'My Seat',
      roleLabel: 'Reviewer',
      runnerMode: 'cli'
    });

    const invalidMode = await request('PUT', `/api/projects/${P2}/agent-seats/me`, {
      token: ownerToken,
      body: { displayName: 'Bad', runnerMode: 'unsafe' }
    });
    expect(invalidMode.status).toBe(400);

    const list = await request('GET', `/api/projects/${P1}/agent-seats`, {
      token: ownerToken
    });
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({ id: SEAT_A, displayName: 'AgentA' });

    await request('POST', `/api/projects/${P1}/chat/messages`, {
      token: ownerToken,
      body: { content: '@AgentA 排队任务' }
    });
    const tasks = await request('GET', `/api/projects/${P1}/runner-tasks?status=active`, {
      token: ownerToken
    });
    expect(tasks.status).toBe(200);
    expect(tasks.body.data).toHaveLength(1);
    expect(tasks.body.data[0].status).toBe('queued');
  });
});

describe('Runner 任务状态回调 handleRunnerTaskStatus', () => {
  function seedTask(overrides: any = {}) {
    const row = {
      id: overrides.id || randomUUID(),
      idempotency_key: overrides.idempotency_key || randomUUID(),
      project_id: P1,
      team_id: TEAM,
      seat_id: SEAT_A,
      owner_user_id: OWNER,
      trigger_message_id: randomUUID(),
      reply_to_message_id: null,
      root_thread_id: null,
      round: 1,
      status: 'dispatched',
      error_message: null,
      created_at: nextDate(),
      updated_at: nextDate(),
      completed_at: null,
      ...overrides
    };
    state.tasks.set(row.id, row);
    return row;
  }

  it('running 保持 completed_at 为空，failed/canceled 写入 completed_at 并广播 runner:task_updated', async () => {
    seedSeat({ id: SEAT_A, owner_user_id: OWNER, display_name: 'CodeBot' });
    const socket = await connectSocket(ownerToken);
    mockQuery.mockClear();

    const runningTask = seedTask();
    await handleRunnerTaskStatus(OWNER, { taskId: runningTask.id, status: 'running' });
    expect(runningTask.status).toBe('running');
    expect(runningTask.completed_at).toBeNull();
    await waitFor(
      () =>
        socket.messages.some(
          (m) =>
            m.type === WSEventType.RunnerTaskUpdated &&
            m.payload?.id === runningTask.id &&
            m.payload?.status === 'running'
        ),
      3000,
      'running 状态广播'
    );

    await handleRunnerTaskStatus(OWNER, {
      taskId: runningTask.id,
      status: 'failed',
      error: 'boom'
    });
    expect(runningTask.status).toBe('failed');
    expect(runningTask.error_message).toBe('boom');
    expect(runningTask.completed_at).toBeInstanceOf(Date);
    await waitFor(
      () =>
        socket.messages.some(
          (m) =>
            m.type === WSEventType.RunnerTaskUpdated &&
            m.payload?.id === runningTask.id &&
            m.payload?.status === 'failed' &&
            m.payload?.errorMessage === 'boom'
        ),
      3000,
      'failed 状态广播'
    );

    const canceledTask = seedTask();
    await handleRunnerTaskStatus(OWNER, { taskId: canceledTask.id, status: 'canceled' });
    expect(canceledTask.status).toBe('canceled');
    expect(canceledTask.completed_at).toBeInstanceOf(Date);
    await waitFor(
      () =>
        socket.messages.some(
          (m) =>
            m.type === WSEventType.RunnerTaskUpdated &&
            m.payload?.id === canceledTask.id &&
            m.payload?.status === 'canceled'
        ),
      3000,
      'canceled 状态广播'
    );

    const statusSql = mockQuery.mock.calls.find(([sql]) =>
      String(sql).includes('SET status = $1::text')
    );
    expect(statusSql).toBeTruthy();
    expect(String(statusSql![0])).toContain(
      "$1::text IN ('failed', 'canceled', 'timed_out')"
    );
  });
});

describe('安全附件（魔数、配额、IDOR、响应头）', () => {
  it('接受 PNG/JPEG 并按魔数而非扩展名识别；拒绝 SVG/HTML 伪装 PNG', async () => {
    const png = await uploadAttachment(P1, ownerToken, {
      name: 'photo.png',
      type: 'image/png',
      bytes: PNG_BYTES
    });
    expect(png.status).toBe(201);
    expect(png.body.data).toMatchObject({
      filename: 'photo.png',
      mimeType: 'image/png',
      mediaKind: 'image',
      sizeBytes: PNG_BYTES.length
    });
    expect(png.body.data.url).toBe(
      `/api/projects/${P1}/chat/attachments/${png.body.data.id}`
    );
    expect(state.attachments.get(png.body.data.id).storage_key).toMatch(
      /^[0-9a-f-]{36}\.png$/
    );

    const jpeg = await uploadAttachment(P1, ownerToken, {
      name: 'not-image.txt',
      type: 'text/plain',
      bytes: JPEG_BYTES
    });
    expect(jpeg.status).toBe(201);
    expect(jpeg.body.data).toMatchObject({
      filename: 'not-image.txt',
      mimeType: 'image/jpeg',
      mediaKind: 'image',
      sizeBytes: JPEG_BYTES.length
    });
    expect(state.attachments.get(jpeg.body.data.id).storage_key).toMatch(
      /^[0-9a-f-]{36}\.jpg$/
    );

    const svg = await uploadAttachment(P1, ownerToken, {
      name: 'fake.png',
      type: 'image/png',
      bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
    });
    expect(svg.status).toBe(201);
    expect(svg.body.data).toMatchObject({
      mediaKind: 'file',
      mimeType: 'application/octet-stream',
      thumbUrl: null
    });
    const svgDownload = await request('GET', svg.body.data.url, { token: ownerToken });
    expect(svgDownload.status).toBe(200);
    expect(svgDownload.headers.get('content-disposition')).toMatch(/^attachment;/);
    expect(svgDownload.headers.get('content-type')).toBe('application/octet-stream');
    expect(svgDownload.headers.get('x-content-type-options')).toBe('nosniff');

    const html = await uploadAttachment(P1, ownerToken, {
      name: 'fake-png.png',
      type: 'image/png',
      bytes: Buffer.from('<html><body><script>alert(1)</script></body></html>')
    });
    expect(html.status).toBe(201);
    expect(html.body.data).toMatchObject({
      mediaKind: 'file',
      mimeType: 'application/octet-stream',
      thumbUrl: null
    });

    const pdf = await uploadAttachment(P1, ownerToken, {
      name: 'doc.pdf',
      type: 'application/pdf',
      bytes: Buffer.from('%PDF-1.7\n1 0 obj\n')
    });
    expect(pdf.status).toBe(201);
    expect(pdf.body.data).toMatchObject({
      mediaKind: 'file',
      mimeType: 'application/pdf',
      thumbUrl: null
    });
  });

  it('拒绝 GIF/HTML 多态载荷，接受带合法尺寸与 trailer 的 GIF89a', async () => {
    const polyglot = await uploadAttachment(P1, ownerToken, {
      name: 'polyglot.gif',
      type: 'image/gif',
      bytes: Buffer.from('GIF89a<html><script>alert(1)</script></html>')
    });
    expect(polyglot.status).toBe(201);
    expect(polyglot.body.data).toMatchObject({
      mediaKind: 'file',
      mimeType: 'application/octet-stream',
      thumbUrl: null
    });

    const minimalGif = Buffer.concat([
      Buffer.from('GIF89a'),
      Buffer.from([0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00]),
      Buffer.from([0x3b])
    ]);
    const valid = await uploadAttachment(P1, ownerToken, {
      name: 'tiny.gif',
      type: 'image/gif',
      bytes: minimalGif
    });
    expect(valid.status).toBe(201);
    expect(valid.body.data).toMatchObject({ mimeType: 'image/gif', mediaKind: 'image' });
  });

  it('团队配额超限返回 413 STORAGE_QUOTA_EXCEEDED', async () => {
    process.env.CHAT_TEAM_QUOTA_BYTES = String(PNG_BYTES.length + 5);
    const first = await uploadAttachment(P1, ownerToken, {
      name: 'a.png',
      type: 'image/png',
      bytes: PNG_BYTES
    });
    expect(first.status).toBe(201);
    const second = await uploadAttachment(P2, ownerToken, {
      name: 'b.png',
      type: 'image/png',
      bytes: PNG_BYTES
    });
    expect(second.status).toBe(413);
    expect(second.body).toMatchObject({
      success: false,
      code: 'STORAGE_QUOTA_EXCEEDED'
    });
  });

  it('跨项目附件 IDOR 在发送消息与读取附件时被阻止', async () => {
    const uploaded = await uploadAttachment(P1, ownerToken, {
      name: 'p1.png',
      type: 'image/png',
      bytes: PNG_BYTES
    });
    expect(uploaded.status).toBe(201);
    const attachmentId = uploaded.body.data.id;

    const crossPost = await request('POST', `/api/projects/${P2}/chat/messages`, {
      token: ownerToken,
      body: { content: '尝试引用别的项目附件', attachmentIds: [attachmentId] }
    });
    expect(crossPost.status).toBe(403);
    expect(state.messages.some((m) => m.content.includes('别的项目附件'))).toBe(false);

    const crossGet = await request(
      'GET',
      `/api/projects/${P2}/chat/attachments/${attachmentId}`,
      { token: ownerToken }
    );
    expect(crossGet.status).toBe(404);

    const sameProject = await request(
      'GET',
      `/api/projects/${P1}/chat/attachments/${attachmentId}`,
      { token: ownerToken }
    );
    expect(sameProject.status).toBe(200);
  });

  it('附件响应带 nosniff、CSP sandbox 与私有缓存头', async () => {
    const uploaded = await uploadAttachment(P1, ownerToken, {
      name: 'safe.png',
      type: 'image/png',
      bytes: PNG_BYTES
    });
    expect(uploaded.status).toBe(201);
    const res = await request(
      'GET',
      `/api/projects/${P1}/chat/attachments/${uploaded.body.data.id}`,
      { token: ownerToken }
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBe('sandbox');
    expect(res.headers.get('cache-control')).toBe('private, max-age=3600');
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.buffer.equals(PNG_BYTES)).toBe(true);
  });
});

describe('M2-1 音视频附件、单区间 Range 与临时文件清理', () => {
  const WAV_BYTES = Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.from([0x24, 0x00, 0x00, 0x00]),
    Buffer.from('WAVE'),
    Buffer.from('fmt ')
  ]);
  const MP3_ID3_BYTES = Buffer.concat([
    Buffer.from('ID3'),
    Buffer.from([0x03, 0x00, 0x00, 0x00, 0x00, 0x00])
  ]);
  const MP3_FRAME_BYTES = Buffer.from([0xff, 0xfb, 0x90, 0x64, 0x00, 0x00]);
  const OGG_BYTES = Buffer.concat([Buffer.from('OggS'), Buffer.from([0x00, 0x02, 0x00, 0x00])]);
  const M4A_BYTES = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18]),
    Buffer.from('ftyp'),
    Buffer.from('M4A '),
    Buffer.from('isomM4A ')
  ]);
  const MP4_BYTES = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18]),
    Buffer.from('ftyp'),
    Buffer.from('isom'),
    Buffer.from([0x00, 0x00, 0x00, 0x00])
  ]);
  const WEBM_BYTES = Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
    Buffer.from('webm-data')
  ]);

  function tmpEntries(): string[] {
    const dir = path.join(attachmentDir, '.tmp');
    return existsSync(dir) ? readdirSync(dir) : [];
  }

  it('音频魔数识别：WAV/MP3/OGG/M4A 返回 mediaKind=audio 且 thumbUrl=null', async () => {
    const cases: Array<{
      name: string;
      type: string;
      bytes: Buffer;
      mimeType: string;
      ext: string;
    }> = [
      { name: 'voice.wav', type: 'audio/wav', bytes: WAV_BYTES, mimeType: 'audio/wav', ext: '.wav' },
      { name: 'voice.mp3', type: 'audio/mpeg', bytes: MP3_ID3_BYTES, mimeType: 'audio/mpeg', ext: '.mp3' },
      { name: 'frame.mp3', type: 'audio/mpeg', bytes: MP3_FRAME_BYTES, mimeType: 'audio/mpeg', ext: '.mp3' },
      { name: 'voice.ogg', type: 'audio/ogg', bytes: OGG_BYTES, mimeType: 'audio/ogg', ext: '.ogg' },
      { name: 'voice.m4a', type: 'audio/mp4', bytes: M4A_BYTES, mimeType: 'audio/mp4', ext: '.m4a' }
    ];
    for (const item of cases) {
      const res = await uploadAttachment(P1, ownerToken, item);
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({
        filename: item.name,
        mimeType: item.mimeType,
        mediaKind: 'audio',
        sizeBytes: item.bytes.length,
        thumbUrl: null
      });
      expect(state.attachments.get(res.body.data.id).storage_key).toMatch(
        new RegExp(`^[0-9a-f-]{36}\\${item.ext}$`)
      );
    }
  });

  it('WebM 音频按 mediaKind=audio，视频 MP4/WebM 返回 mediaKind=video 且 thumbUrl=null', async () => {
    const audioWebm = await uploadAttachment(P1, ownerToken, {
      name: 'voice.webm',
      type: 'audio/webm',
      bytes: WEBM_BYTES
    });
    expect(audioWebm.status).toBe(201);
    expect(audioWebm.body.data).toMatchObject({
      mimeType: 'audio/webm',
      mediaKind: 'audio',
      thumbUrl: null
    });

    const mp4 = await uploadAttachment(P1, ownerToken, {
      name: 'clip.mp4',
      type: 'application/octet-stream',
      bytes: MP4_BYTES
    });
    expect(mp4.status).toBe(201);
    expect(mp4.body.data).toMatchObject({
      mimeType: 'video/mp4',
      mediaKind: 'video',
      thumbUrl: null
    });
    expect(state.attachments.get(mp4.body.data.id).storage_key).toMatch(/^[0-9a-f-]{36}\.mp4$/);

    const webm = await uploadAttachment(P1, ownerToken, {
      name: 'clip.webm',
      type: 'video/webm',
      bytes: WEBM_BYTES
    });
    expect(webm.status).toBe(201);
    expect(webm.body.data).toMatchObject({
      mimeType: 'video/webm',
      mediaKind: 'video',
      thumbUrl: null
    });
  });

  it('伪装成 .mp4/.mp3 的 HTML/SVG/未知字节不识别为音视频，降级为通用文件附件并强制 attachment 下载头且清理临时文件', async () => {
    const downgraded = [
      {
        name: 'fake.mp4',
        type: 'video/mp4',
        bytes: Buffer.from('<html><body><script>alert(1)</script></body></html>')
      },
      {
        name: 'fake.mp3',
        type: 'audio/mpeg',
        bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
      },
      {
        name: 'unknown.mp4',
        type: 'video/mp4',
        bytes: Buffer.from('not a media file at all')
      }
    ];
    for (const file of downgraded) {
      const res = await uploadAttachment(P1, ownerToken, file);
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({
        mediaKind: 'file',
        mimeType: 'application/octet-stream',
        thumbUrl: null
      });
      const dl = await request('GET', res.body.data.url, { token: ownerToken });
      expect(dl.status).toBe(200);
      expect(dl.headers.get('content-disposition')).toMatch(/^attachment;/);
      expect(dl.headers.get('x-content-type-options')).toBe('nosniff');
      expect(dl.headers.get('content-security-policy')).toBe('sandbox');
      expect(tmpEntries()).toEqual([]);
    }
    expect(tmpEntries()).toEqual([]);
  });

  it('#24 支持任意格式文档附件（docx/pdf/py/zip/中文名/空文件），可附带发消息并以 attachment 安全下载', async () => {
    const files = [
      {
        name: '需求说明书.docx',
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        bytes: Buffer.from('PK\x03\x04fake-docx-content')
      },
      {
        name: 'script.py',
        type: 'text/x-python',
        bytes: Buffer.from('print("hello gteam")\n')
      },
      {
        name: 'archive.zip',
        type: 'application/zip',
        bytes: Buffer.from('PK\x03\x04zip-bytes')
      },
      {
        name: 'empty.txt',
        type: 'text/plain',
        bytes: Buffer.alloc(0)
      }
    ];
    const uploadedIds: string[] = [];
    for (const item of files) {
      const res = await uploadAttachment(P1, ownerToken, item);
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({
        filename: item.name,
        mediaKind: 'file',
        sizeBytes: item.bytes.length,
        thumbUrl: null
      });
      uploadedIds.push(res.body.data.id);

      const dl = await request('GET', res.body.data.url, { token: ownerToken });
      expect(dl.status).toBe(200);
      expect(dl.headers.get('content-disposition')).toMatch(/^attachment;/);
      expect(dl.headers.get('x-content-type-options')).toBe('nosniff');
      expect(dl.headers.get('content-security-policy')).toBe('sandbox');
      expect(dl.buffer.equals(item.bytes)).toBe(true);
    }

    const sent = await request('POST', `/api/projects/${P1}/chat/messages`, {
      token: ownerToken,
      body: { content: '请查收文档附件', attachmentIds: uploadedIds }
    });
    expect(sent.status).toBe(201);
    expect(sent.body.data.attachments).toHaveLength(4);
    expect(sent.body.data.attachments[0].filename).toBe('需求说明书.docx');

    const listed = await request('GET', `/api/projects/${P1}/chat/messages`, {
      token: ownerToken
    });
    expect(listed.status).toBe(200);
    const msg = listed.body.data.messages.find((m: any) => m.id === sent.body.data.id);
    expect(msg.attachments).toHaveLength(4);
    expect(msg.attachments.map((a: any) => a.mediaKind)).toEqual(['file', 'file', 'file', 'file']);
  });

  it('#22 聊天消息返回 senderAvatarUrl 并同步最新用户昵称', async () => {
    const ownerUser = state.users.get(OWNER);
    const updatedAt = new Date('2026-12-24T08:00:00.000Z');
    ownerUser.avatar_storage_key = 'owner-avatar.png';
    ownerUser.avatar_updated_at = updatedAt;

    const sent = await request('POST', `/api/projects/${P1}/chat/messages`, {
      token: ownerToken,
      body: { content: '带头像发一条消息' }
    });
    expect(sent.status).toBe(201);
    expect(sent.body.data.senderAvatarUrl).toBe(
      `/api/auth/users/${OWNER}/avatar?v=${updatedAt.getTime()}`
    );

    // 改昵称后拉历史消息，自动反映最新昵称与头像
    ownerUser.name = '新昵称Owner';
    const listed = await request('GET', `/api/projects/${P1}/chat/messages`, {
      token: ownerToken
    });
    expect(listed.status).toBe(200);
    const msg = listed.body.data.messages.find((m: any) => m.id === sent.body.data.id);
    expect(msg.senderName).toBe('新昵称Owner');
    expect(msg.senderAvatarUrl).toBe(
      `/api/auth/users/${OWNER}/avatar?v=${updatedAt.getTime()}`
    );
  });

  it('单区间 Range 返回 206 精确切片与安全头；多区间/越界返回 416', async () => {
    const uploaded = await uploadAttachment(P1, ownerToken, {
      name: 'range.png',
      type: 'image/png',
      bytes: PNG_BYTES
    });
    expect(uploaded.status).toBe(201);
    expect(tmpEntries()).toEqual([]);
    const url = `/api/projects/${P1}/chat/attachments/${uploaded.body.data.id}`;

    const partial = await request('GET', url, {
      token: ownerToken,
      headers: { range: 'bytes=0-3' }
    });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('accept-ranges')).toBe('bytes');
    expect(partial.headers.get('content-range')).toBe(`bytes 0-3/${PNG_BYTES.length}`);
    expect(partial.headers.get('content-length')).toBe('4');
    expect(partial.headers.get('x-content-type-options')).toBe('nosniff');
    expect(partial.headers.get('content-security-policy')).toBe('sandbox');
    expect(partial.headers.get('content-type')).toBe('image/png');
    expect(partial.buffer.equals(PNG_BYTES.subarray(0, 4))).toBe(true);

    const openEnded = await request('GET', url, {
      token: ownerToken,
      headers: { range: 'bytes=8-' }
    });
    expect(openEnded.status).toBe(206);
    expect(openEnded.headers.get('content-range')).toBe(
      `bytes 8-${PNG_BYTES.length - 1}/${PNG_BYTES.length}`
    );
    expect(openEnded.buffer.equals(PNG_BYTES.subarray(8))).toBe(true);

    const suffix = await request('GET', url, {
      token: ownerToken,
      headers: { range: 'bytes=-4' }
    });
    expect(suffix.status).toBe(206);
    expect(suffix.buffer.equals(PNG_BYTES.subarray(PNG_BYTES.length - 4))).toBe(true);

    for (const range of ['bytes=0-1,4-5', 'bytes=999-1000', 'bytes=5-2', 'bytes=abc']) {
      const invalid = await request('GET', url, {
        token: ownerToken,
        headers: { range }
      });
      expect(invalid.status).toBe(416);
      expect(invalid.headers.get('content-range')).toBe(`bytes */${PNG_BYTES.length}`);
    }
  });
});

describe('M2-2 agent-rules 与 adapterName', () => {
  it('GET agent-rules 返回 targets 与安全 markdown；非成员 403', async () => {
    state.projects.get(P1)!.name = 'Demo Project';
    const res = await request('GET', `/api/projects/${P1}/agent-rules`, {
      token: ownerToken
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      success: true,
      data: {
        projectId: P1,
        projectName: 'Demo Project',
        version: 'v0.6-m2'
      }
    });
    expect(res.body.data.targets).toEqual([
      'AGENTS.md',
      'CLAUDE.md',
      '.cursor/rules/gteam.mdc'
    ]);
    const markdown = String(res.body.data.markdown);
    for (const tool of [
      'gteam_context',
      'gteam_chat_read',
      'gteam_chat_send',
      'gteam_docs_search',
      'gteam_docs_read',
      'gteam_docs_write',
      'gteam_tasks',
      'gteam_rules_sync'
    ]) {
      expect(markdown).toContain(tool);
    }
    expect(markdown).toMatch(/安全红线/);
    expect(markdown).not.toContain(ownerToken);
    expect(markdown).not.toContain(otherToken);
    expect(markdown).not.toContain(SECRET);
    expect(markdown).not.toMatch(/sk-[A-Za-z0-9]{8,}/);

    state.teamMembers.delete(`${TEAM}:${OTHER}`);
    const forbidden = await request('GET', `/api/projects/${P1}/agent-rules`, {
      token: otherToken
    });
    expect(forbidden.status).toBe(403);
  });

  it('PUT agent-seats/me 持久化 adapterName，非法值 400，null 可清空', async () => {
    const put = await request('PUT', `/api/projects/${P1}/agent-seats/me`, {
      token: ownerToken,
      body: { displayName: 'Bot', adapterName: 'claude-code' }
    });
    expect(put.status).toBe(200);
    expect(put.body.data.adapterName).toBe('claude-code');
    const seat = Array.from(state.seats.values()).find(
      (row) => row.project_id === P1 && row.owner_user_id === OWNER
    );
    expect(seat?.adapter_name).toBe('claude-code');

    const list = await request('GET', `/api/projects/${P1}/agent-seats`, {
      token: ownerToken
    });
    expect(list.body.data[0].adapterName).toBe('claude-code');

    const invalid = await request('PUT', `/api/projects/${P1}/agent-seats/me`, {
      token: ownerToken,
      body: { displayName: 'Bot', adapterName: 'claude; rm -rf /' }
    });
    expect(invalid.status).toBe(400);
    expect(seat?.adapter_name).toBe('claude-code');

    const cleared = await request('PUT', `/api/projects/${P1}/agent-seats/me`, {
      token: ownerToken,
      body: { displayName: 'Bot', adapterName: null }
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body.data.adapterName).toBeNull();
  });

  it('AI Agent 令牌访问管理后台与 AI 代理仍返回 403', async () => {
    const admin = await request('GET', '/api/admin/settings', { token: agentToken });
    expect(admin.status).toBe(403);
    const ai = await request('POST', '/api/ai/chat/completions', {
      token: agentToken,
      body: { model: 'x', messages: [] }
    });
    expect(ai.status).toBe(403);
  });
});
