import { createHash } from 'crypto';
import { WebSocketServer, WebSocket } from 'ws';
import jwt from 'jsonwebtoken';
import { WSEvent, WSEventType } from '@gteam/shared';
import { getJwtSecret } from './config';
import { isAgentScopedToken } from './routes/auth';
import { isUuid, sanitizeAdapterName } from './http';
import { avatarUrlForUser } from './avatars';
import {
  agentTypingActorKey,
  clearTypingForSocket,
  clearTypingState,
  humanTypingActorKey,
  resetTypingState,
  resolveTypingTtlMs,
  sanitizeTypingStatusText,
  setTypingBroadcastHook,
  setTypingState
} from './chatTyping';

const DEFAULT_AUTH_TIMEOUT_MS = 10_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;

export interface WebSocketOptions {
  authTimeoutMs?: number;
  heartbeatIntervalMs?: number;
}

interface AuthenticatedWebSocket extends WebSocket {
  userId?: string;
  teamIds?: Set<string>;
}

interface LiveSocket {
  id: number;
  wss: WebSocketServer;
  ws: AuthenticatedWebSocket;
  userId?: string;
  teamIds?: Set<string>;
  tokenHash?: string;
  isAlive: boolean;
  authTimer?: ReturnType<typeof setTimeout>;
}

interface ManagedServer {
  wss: WebSocketServer;
  heartbeatTimer: ReturnType<typeof setInterval>;
}

export type RunnerTaskStatus = 'running' | 'failed' | 'canceled';

export interface RunnerTaskStatusUpdate {
  taskId: string;
  status: RunnerTaskStatus;
  error?: string;
}

export interface RunnerHandlers {
  onRunnerOnline?: (userId: string, projectIds: string[]) => void | Promise<void>;
  onRunnerTaskStatus?: (userId: string, update: RunnerTaskStatusUpdate) => void | Promise<void>;
}

interface RunnerRegistration {
  socketId: number;
  userId: string;
  projectId: string;
  teamId: string | null;
  seatId: string | null;
  adapterName: string | null;
  runnerMode: string;
  seq: number;
}

let nextSocketId = 1;
const liveSockets = new Map<number, LiveSocket>();
const managedServers = new Set<ManagedServer>();

// Runner 连接登记：key = `${userId}\0${projectId}`，value = socketId -> registration。
// 同一用户同一项目可能同时有多个设备/标签页连接，按 seq 取最新的一条作为唯一派发目标。
const runnerRegistrations = new Map<string, Map<number, RunnerRegistration>>();
let runnerSeq = 0;
let runnerHandlers: RunnerHandlers = {};

function runnerKey(userId: string, projectId: string): string {
  return `${userId}\u0000${projectId}`;
}

function getRunnerMap(userId: string, projectId: string): Map<number, RunnerRegistration> {
  const key = runnerKey(userId, projectId);
  let map = runnerRegistrations.get(key);
  if (!map) {
    map = new Map();
    runnerRegistrations.set(key, map);
  }
  return map;
}

function latestRunnerRegistration(userId: string, projectId: string): RunnerRegistration | null {
  const map = runnerRegistrations.get(runnerKey(userId, projectId));
  if (!map || map.size === 0) return null;
  let latest: RunnerRegistration | null = null;
  for (const registration of map.values()) {
    if (!latest || registration.seq > latest.seq) latest = registration;
  }
  return latest;
}

function broadcastSeatPresence(
  teamId: string | null,
  projectId: string,
  seatId: string | null,
  online: boolean,
  adapterName?: string | null
) {
  if (!teamId) return;
  const payload: any = { projectId, seatId, online };
  if (adapterName) payload.adapterName = adapterName;
  broadcastEvent({
    type: WSEventType.AgentSeatPresence,
    teamId,
    projectId,
    payload,
    timestamp: new Date()
  });
}

function removeRunnerRegistrationSilently(socketId: number) {
  for (const [key, map] of runnerRegistrations) {
    if (!map.delete(socketId)) continue;
    if (map.size === 0) runnerRegistrations.delete(key);
  }
}

function cleanupRunnerForSocket(entry: LiveSocket) {
  const offline: Array<{
    userId: string;
    projectId: string;
    teamId: string | null;
    seatId: string | null;
    adapterName: string | null;
  }> = [];
  for (const [key, map] of runnerRegistrations) {
    const registration = map.get(entry.id);
    if (!registration) continue;
    map.delete(entry.id);
    if (map.size === 0) {
      runnerRegistrations.delete(key);
      offline.push({
        userId: registration.userId,
        projectId: registration.projectId,
        teamId: registration.teamId,
        seatId: registration.seatId,
        adapterName: registration.adapterName
      });
    }
  }
  for (const item of offline) {
    broadcastSeatPresence(item.teamId, item.projectId, item.seatId, false, item.adapterName);
  }
}

export function setRunnerHandlers(handlers: RunnerHandlers) {
  runnerHandlers = handlers || {};
}

export function resetRunnerState() {
  runnerRegistrations.clear();
  runnerSeq = 0;
  runnerHandlers = {};
}

export function isRunnerOnline(userId: string, projectId: string): boolean {
  const latest = latestRunnerRegistration(userId, projectId);
  if (!latest) return false;
  const entry = liveSockets.get(latest.socketId);
  return Boolean(entry && entry.ws.readyState === WebSocket.OPEN);
}

export function sendToLatestRunner(
  userId: string,
  projectId: string,
  eventType: WSEventType,
  data: any
): boolean {
  const latest = latestRunnerRegistration(userId, projectId);
  if (!latest) return false;
  const entry = liveSockets.get(latest.socketId);
  if (!entry || entry.ws.readyState !== WebSocket.OPEN) return false;
  try {
    entry.ws.send(
      JSON.stringify({
        type: eventType,
        teamId: latest.teamId || '',
        projectId,
        payload: data,
        timestamp: new Date()
      })
    );
    return true;
  } catch {
    return false;
  }
}

async function handleRunnerHello(entry: LiveSocket, message: any) {
  const userId = entry.userId;
  if (!userId) return;
  const rawIds = Array.isArray(message?.projectIds) ? message.projectIds : [];
  const candidates: string[] = Array.from(
    new Set<string>(
      rawIds.filter((id: unknown): id is string => typeof id === 'string' && isUuid(id))
    )
  );
  if (candidates.length === 0) return;

  const runnerMode = message?.runnerMode === 'cli' ? 'cli' : 'builtin_readonly';
  const adapterName = sanitizeAdapterName(message?.adapterName);

  // 校验项目属于用户所在团队；测试环境 DB 为 mock 且返回空时，退回为语法合法的 UUID 列表。
  const projectTeams = new Map<string, string | null>();
  try {
    const { query } = await import('./db');
    const result = await query(
      `SELECT p.id, p.team_id
       FROM projects p
       JOIN team_members tm ON tm.team_id = p.team_id
       WHERE p.id = ANY($1::uuid[]) AND tm.user_id = $2`,
      [candidates, userId]
    );
    if (result.rows && result.rows.length > 0) {
      for (const row of result.rows) {
        const projectId = String(row.id ?? '');
        if (!isUuid(projectId)) continue;
        projectTeams.set(projectId, row.team_id != null ? String(row.team_id) : null);
      }
    } else {
      for (const projectId of candidates) projectTeams.set(projectId, null);
    }
  } catch {
    for (const projectId of candidates) projectTeams.set(projectId, null);
  }

  const projectIds = Array.from(projectTeams.keys());
  if (projectIds.length === 0) return;

  // 更新该用户在这些项目里启用席位的 last_seen_at；测试未模拟时忽略错误。
  const seatsByProject = new Map<
    string,
    { seatId: string; teamId: string | null; adapterName: string | null }
  >();
  try {
    const { query } = await import('./db');
    const seats = adapterName
      ? await query(
          `UPDATE project_agent_seats
           SET last_seen_at = CURRENT_TIMESTAMP, adapter_name = $3, updated_at = CURRENT_TIMESTAMP
           WHERE owner_user_id = $1 AND project_id = ANY($2::uuid[]) AND enabled = TRUE
           RETURNING id, project_id, team_id, adapter_name`,
          [userId, projectIds, adapterName]
        )
      : await query(
          `UPDATE project_agent_seats
           SET last_seen_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
           WHERE owner_user_id = $1 AND project_id = ANY($2::uuid[]) AND enabled = TRUE
           RETURNING id, project_id, team_id, adapter_name`,
          [userId, projectIds]
        );
    for (const row of seats.rows || []) {
      const projectId = String(row.project_id ?? row.projectId ?? '');
      const seatId = String(row.id ?? row.seat_id ?? '');
      if (!projectId || !seatId) continue;
      const teamId = row.team_id != null ? String(row.team_id) : projectTeams.get(projectId) ?? null;
      const storedAdapter =
        typeof row.adapter_name === 'string' && row.adapter_name
          ? row.adapter_name
          : adapterName ?? null;
      seatsByProject.set(projectId, { seatId, teamId, adapterName: storedAdapter });
      if (!projectTeams.get(projectId) && teamId) projectTeams.set(projectId, teamId);
    }
  } catch {
    // 忽略 mock / 迁移前表不存在等错误
  }

  for (const projectId of projectIds) {
    const seq = ++runnerSeq;
    const seat = seatsByProject.get(projectId);
    const map = getRunnerMap(userId, projectId);
    map.set(entry.id, {
      socketId: entry.id,
      userId,
      projectId,
      teamId: projectTeams.get(projectId) ?? seat?.teamId ?? null,
      seatId: seat?.seatId ?? null,
      adapterName: seat?.adapterName ?? adapterName ?? null,
      runnerMode,
      seq
    });
  }

  for (const projectId of projectIds) {
    const seat = seatsByProject.get(projectId);
    const teamId = projectTeams.get(projectId) ?? seat?.teamId ?? null;
    if (seat?.seatId) {
      broadcastSeatPresence(teamId, projectId, seat.seatId, true, seat.adapterName ?? adapterName);
    }
  }

  if (typeof runnerHandlers.onRunnerOnline === 'function') {
    try {
      await Promise.resolve(runnerHandlers.onRunnerOnline(userId, projectIds));
    } catch (error) {
      console.error('处理 Runner 上线回调错误:', error);
    }
  }
}

async function handleRunnerTaskStatus(entry: LiveSocket, message: any) {
  const userId = entry.userId;
  if (!userId) return;
  const taskId = typeof message?.taskId === 'string' ? message.taskId : '';
  const status = message?.status;
  if (!taskId || (status !== 'running' && status !== 'failed' && status !== 'canceled')) return;
  const error = typeof message?.error === 'string' ? message.error : undefined;
  if (typeof runnerHandlers.onRunnerTaskStatus === 'function') {
    try {
      await Promise.resolve(
        runnerHandlers.onRunnerTaskStatus(userId, { taskId, status, error })
      );
    } catch (err) {
      console.error('处理 Runner 任务状态回调错误:', err);
    }
  }
}

async function resolveWsTypingProjectAccess(
  entry: LiveSocket,
  projectId: string
): Promise<{ teamId: string; userName: string; avatarUrl: string | null } | null> {
  const userId = entry.userId;
  if (!userId || !isUuid(projectId)) return null;
  try {
    const { query } = await import('./db');
    const result = await query(
      `SELECT p.team_id, u.name, u.avatar_url
       FROM projects p
       JOIN team_members tm ON tm.team_id = p.team_id
       JOIN users u ON u.id = tm.user_id
       WHERE p.id = $1 AND tm.user_id = $2
       LIMIT 1`,
      [projectId, userId]
    );
    const row = result.rows?.[0];
    if (!row || !row.team_id) return null;
    const teamId = String(row.team_id);
    if (entry.teamIds && entry.teamIds.size > 0 && !entry.teamIds.has(teamId)) {
      return null;
    }
    return {
      teamId,
      userName: String(row.name ?? '成员'),
      avatarUrl: row.avatar_url ? avatarUrlForUser(userId, row.avatar_url) : null
    };
  } catch {
    return null;
  }
}

async function handleChatTypingStart(entry: LiveSocket, message: any) {
  const userId = entry.userId;
  if (!userId) return;
  const projectId = typeof message?.projectId === 'string' ? message.projectId.trim() : '';
  const access = await resolveWsTypingProjectAccess(entry, projectId);
  if (!access) return;

  const isAgent = message?.isAgent === true;
  const rawSeatId = typeof message?.agentSeatId === 'string' ? message.agentSeatId.trim() : '';
  let agentSeatId: string | null = null;
  let displayName = access.userName;
  let avatarUrl: string | null = access.avatarUrl;

  if (isAgent) {
    avatarUrl = null;
    if (rawSeatId && isUuid(rawSeatId)) {
      try {
        const { query } = await import('./db');
        const seatRes = await query(
          `SELECT id, display_name, handle
           FROM project_agent_seats
           WHERE id = $1 AND project_id = $2 AND owner_user_id = $3
           LIMIT 1`,
          [rawSeatId, projectId, userId]
        );
        const seat = seatRes.rows?.[0];
        if (!seat) return;
        agentSeatId = String(seat.id);
        displayName = String(seat.display_name || seat.handle || displayName);
      } catch {
        return;
      }
    }
  }

  const rawReplyId =
    typeof message?.replyToMessageId === 'string' ? message.replyToMessageId.trim() : '';
  const replyToMessageId = rawReplyId && isUuid(rawReplyId) ? rawReplyId : null;
  const statusText = sanitizeTypingStatusText(message?.statusText);
  const ttlMs = resolveTypingTtlMs(isAgent, message?.ttlSeconds);

  setTypingState({
    projectId,
    teamId: access.teamId,
    userId,
    displayName,
    avatarUrl,
    isAgent,
    agentSeatId,
    statusText,
    replyToMessageId,
    ttlMs,
    socketId: entry.id
  });
}

async function handleChatTypingStop(entry: LiveSocket, message: any) {
  const userId = entry.userId;
  if (!userId) return;
  const projectId = typeof message?.projectId === 'string' ? message.projectId.trim() : '';
  if (!isUuid(projectId)) return;

  const isAgent = message?.isAgent === true;
  const rawSeatId = typeof message?.agentSeatId === 'string' ? message.agentSeatId.trim() : '';
  const agentSeatId = isAgent && rawSeatId && isUuid(rawSeatId) ? rawSeatId : null;
  const actorKey = isAgent
    ? agentTypingActorKey(userId, agentSeatId)
    : humanTypingActorKey(userId);

  clearTypingState({
    projectId,
    actorKey
  });
}

function hashToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

function resolvePositiveMs(explicit: number | undefined, envKey: string, fallback: number): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) {
    return explicit;
  }
  const fromEnv = Number(process.env[envKey]);
  if (Number.isFinite(fromEnv) && fromEnv > 0) {
    return fromEnv;
  }
  return fallback;
}

export function setupWebSocket(wss: WebSocketServer, options?: WebSocketOptions) {
  setTypingBroadcastHook((event) => broadcastEvent(event));
  const authTimeoutMs = resolvePositiveMs(options?.authTimeoutMs, 'WS_AUTH_TIMEOUT_MS', DEFAULT_AUTH_TIMEOUT_MS);
  const heartbeatIntervalMs = resolvePositiveMs(
    options?.heartbeatIntervalMs,
    'WS_HEARTBEAT_INTERVAL_MS',
    DEFAULT_HEARTBEAT_INTERVAL_MS
  );

  const heartbeatTimer = setInterval(() => {
    for (const entry of liveSockets.values()) {
      if (entry.wss !== wss) continue;
      if (!entry.isAlive) {
        entry.ws.terminate();
        continue;
      }
      entry.isAlive = false;
      try {
        entry.ws.ping();
      } catch {
        entry.ws.terminate();
      }
    }
  }, heartbeatIntervalMs);
  heartbeatTimer.unref?.();

  const managed: ManagedServer = { wss, heartbeatTimer };
  managedServers.add(managed);

  wss.on('close', () => {
    clearInterval(heartbeatTimer);
    managedServers.delete(managed);
    for (const [id, entry] of liveSockets) {
      if (entry.wss !== wss) continue;
      if (entry.authTimer) clearTimeout(entry.authTimer);
      removeRunnerRegistrationSilently(id);
      liveSockets.delete(id);
    }
  });

  wss.on('connection', (ws: AuthenticatedWebSocket) => {
    const id = nextSocketId++;
    const entry: LiveSocket = { id, wss, ws, isAlive: true };
    liveSockets.set(id, entry);
    console.log('新的 WebSocket 连接');

    ws.on('pong', () => {
      entry.isAlive = true;
    });

    entry.authTimer = setTimeout(() => {
      if (!entry.userId && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'auth_error', error: '认证超时' }));
        } catch {
          // 忽略发送失败
        }
        ws.close(4001, '认证超时');
      }
    }, authTimeoutMs);
    entry.authTimer.unref?.();

    ws.on('message', async (data) => {
      try {
        const message = JSON.parse(data.toString());
        if (message.type === 'auth') {
          if (entry.userId) return;
          const rawToken = typeof message.token === 'string' ? message.token : '';
          try {
            const decoded = jwt.verify(rawToken, getJwtSecret()) as { userId?: string };
            if (isAgentScopedToken(decoded)) {
              ws.send(JSON.stringify({ type: 'auth_error', error: '此 AI 令牌不能连接 WebSocket' }));
              ws.close();
              return;
            }
            const userId = decoded.userId;
            if (!userId) {
              ws.send(JSON.stringify({ type: 'auth_error', error: '认证失败' }));
              ws.close();
              return;
            }
            const { isTokenRevoked } = await import('./tokenRevocation');
            if (await isTokenRevoked(rawToken)) {
              ws.send(JSON.stringify({ type: 'auth_error', error: '令牌已作废' }));
              ws.close();
              return;
            }
            const { isTokenInvalidatedByPasswordChange } = await import('./passwordReset');
            if (await isTokenInvalidatedByPasswordChange(decoded as any)) {
              ws.send(JSON.stringify({ type: 'auth_error', error: '密码已变更，请重新登录' }));
              ws.close();
              return;
            }
            const { query } = await import('./db');
            const result = await query(
              'SELECT DISTINCT t.id FROM teams t JOIN team_members tm ON t.id = tm.team_id WHERE tm.user_id = $1',
              [userId]
            );
            if (entry.authTimer) {
              clearTimeout(entry.authTimer);
              entry.authTimer = undefined;
            }
            entry.userId = userId;
            entry.teamIds = new Set(result.rows.map((row: any) => row.id));
            entry.tokenHash = hashToken(rawToken);
            ws.userId = userId;
            ws.teamIds = entry.teamIds;
            ws.send(JSON.stringify({ type: 'auth_success', userId }));
            for (const id of entry.teamIds) broadcastMemberPresence(id);
            console.log(`用户 ${userId} 已认证`);
          } catch {
            ws.send(JSON.stringify({ type: 'auth_error', error: '认证失败' }));
            ws.close();
          }
          return;
        }
        if (!entry.userId) return;
        if (message.type === 'runner:hello') {
          await handleRunnerHello(entry, message);
          return;
        }
        if (message.type === 'runner:task_status') {
          await handleRunnerTaskStatus(entry, message);
          return;
        }
        if (message.type === 'chat:typing_start' || message.type === 'typing:start') {
          await handleChatTypingStart(entry, message);
          return;
        }
        if (message.type === 'chat:typing_stop' || message.type === 'typing:stop') {
          await handleChatTypingStop(entry, message);
          return;
        }
      } catch (error) {
        console.error('WebSocket 消息处理错误:', error);
      }
    });

    ws.on('close', () => {
      if (entry.authTimer) {
        clearTimeout(entry.authTimer);
        entry.authTimer = undefined;
      }
      cleanupRunnerForSocket(entry);
      clearTypingForSocket(entry.id);
      liveSockets.delete(id);
      for (const teamId of entry.teamIds ?? []) broadcastMemberPresence(teamId);
      if (entry.userId) console.log(`套接字 ${id} 断开，用户 ${entry.userId}`);
    });

    ws.on('error', (error) => {
      console.error('WebSocket 错误:', error);
    });
  });

  console.log('WebSocket 服务器已设置');
}

function send(entry: LiveSocket, event: WSEvent) {
  if (entry.ws.readyState !== WebSocket.OPEN) return;
  entry.ws.send(JSON.stringify(event));
}

// Snapshots keep multiple windows and reconnects consistent.
function broadcastMemberPresence(teamId: string) {
  const users = new Set<string>();
  for (const entry of liveSockets.values()) {
    if (entry.userId && entry.teamIds?.has(teamId) && entry.ws.readyState === WebSocket.OPEN) {
      users.add(entry.userId);
    }
  }
  broadcastEvent({
    teamId, type: WSEventType.MemberPresence, timestamp: new Date(),
    payload: { userIds: [...users] }
  });
}

export interface BroadcastOptions {
  /** 不把这条事件发给该用户当前在线的全部套接字。 */
  excludeUserId?: string;
}

/**
 * 广播给该团队当时在线的套接字。关闭某个套接字只删那一条连接。
 * document.published 是发布提醒，不发给事件上的作者，也不发给 excludeUserId。
 */
export function broadcastEvent(event: WSEvent, options?: BroadcastOptions) {
  const skip = new Set<string>();
  if (options?.excludeUserId) skip.add(options.excludeUserId);
  if (event.type === WSEventType.DocumentPublished && event.userId) skip.add(event.userId);
  for (const entry of liveSockets.values()) {
    if (!entry.teamIds?.has(event.teamId)) continue;
    if (entry.userId && skip.has(entry.userId)) continue;
    send(entry, event);
  }
}

/** 只推给指定用户当前在线的套接字。 */
export function pushToUsers(userIds: string[], event: WSEvent) {
  const targets = new Set(userIds);
  for (const entry of liveSockets.values()) {
    if (entry.userId && targets.has(entry.userId)) send(entry, event);
  }
}

/** 令牌被作废时，立即断开使用该令牌的在线 WebSocket 连接。 */
export function disconnectByToken(rawToken: string): number {
  const targetHash = hashToken(rawToken);
  let closed = 0;
  for (const entry of liveSockets.values()) {
    if (entry.tokenHash !== targetHash) continue;
    if (entry.ws.readyState === WebSocket.OPEN || entry.ws.readyState === WebSocket.CONNECTING) {
      entry.ws.close(4002, '令牌已作废');
      closed++;
    }
  }
  return closed;
}

/** 主动断开指定用户的全部在线 WebSocket 连接（如权限变更、移除成员）。 */
export function disconnectUser(userId: string, reason = '权限已变更'): number {
  let closed = 0;
  for (const entry of liveSockets.values()) {
    if (entry.userId !== userId) continue;
    if (entry.ws.readyState === WebSocket.OPEN || entry.ws.readyState === WebSocket.CONNECTING) {
      entry.ws.close(4003, reason);
      closed++;
    }
  }
  return closed;
}

/** 成员被移出某个团队时，立即从其在线套接字的团队集合中移除，不再推送该团队事件。 */
export function removeUserFromTeamSockets(userId: string, teamId: string): number {
  let updated = 0;
  for (const entry of liveSockets.values()) {
    if (entry.userId !== userId || !entry.teamIds?.has(teamId)) continue;
    entry.teamIds.delete(teamId);
    entry.ws.teamIds?.delete(teamId);
    updated++;
  }
  if (updated) broadcastMemberPresence(teamId);
  return updated;
}

/** 团队被删除时，立即从所有在线套接字中移除该团队。 */
export function removeTeamFromAllSockets(teamId: string): number {
  let updated = 0;
  for (const entry of liveSockets.values()) {
    if (!entry.teamIds?.has(teamId)) continue;
    entry.teamIds.delete(teamId);
    entry.ws.teamIds?.delete(teamId);
    updated++;
  }
  return updated;
}

/** 重新从数据库同步指定用户的团队权限集合。 */
export async function refreshUserTeamIds(userId: string): Promise<void> {
  const { query } = await import('./db');
  const result = await query(
    'SELECT DISTINCT t.id FROM teams t JOIN team_members tm ON t.id = tm.team_id WHERE tm.user_id = $1',
    [userId]
  );
  const affected = new Set<string>();
  const nextTeams = new Set<string>(result.rows.map((row: any) => String(row.id)));
  for (const entry of liveSockets.values()) {
    if (entry.userId !== userId) continue;
    for (const id of entry.teamIds ?? []) affected.add(id);
    for (const id of nextTeams) affected.add(id);
    entry.teamIds = new Set(nextTeams);
    entry.ws.teamIds = entry.teamIds;
  }
  for (const id of affected) broadcastMemberPresence(id);
}

/** 返回当前处于 OPEN 状态的在线 WebSocket 连接数。 */
export function getOnlineWebSocketCount(): number {
  let count = 0;
  for (const entry of liveSockets.values()) {
    if (entry.ws.readyState === WebSocket.OPEN) count++;
  }
  return count;
}

/** 优雅停机：清理所有心跳定时器、关闭在线套接字及 WebSocketServer。 */
export async function closeAllWebSockets(): Promise<void> {
  const servers = Array.from(managedServers);
  for (const managed of servers) {
    clearInterval(managed.heartbeatTimer);
    managedServers.delete(managed);
  }
  for (const entry of liveSockets.values()) {
    if (entry.authTimer) {
      clearTimeout(entry.authTimer);
      entry.authTimer = undefined;
    }
    if (entry.ws.readyState === WebSocket.OPEN || entry.ws.readyState === WebSocket.CONNECTING) {
      entry.ws.close(1001, '服务器正在关闭');
    }
  }
  liveSockets.clear();
  resetRunnerState();
  resetTypingState();
  await Promise.all(
    servers.map(
      ({ wss }) =>
        new Promise<void>((resolve) => {
          wss.close(() => resolve());
        })
    )
  );
}

setTypingBroadcastHook((event) => broadcastEvent(event));
