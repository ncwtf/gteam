import { createHash } from 'crypto';
import { WebSocketServer, WebSocket } from 'ws';
import jwt from 'jsonwebtoken';
import { WSEvent, WSEventType } from '@gteam/shared';
import { getJwtSecret } from './config';
import { isAgentScopedToken } from './routes/auth';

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

let nextSocketId = 1;
const liveSockets = new Map<number, LiveSocket>();
const managedServers = new Set<ManagedServer>();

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
        if (message.type !== 'auth') return;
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
          console.log(`用户 ${userId} 已认证`);
        } catch {
          ws.send(JSON.stringify({ type: 'auth_error', error: '认证失败' }));
          ws.close();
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
      liveSockets.delete(id);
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
  const nextTeams = new Set<string>(result.rows.map((row: any) => String(row.id)));
  for (const entry of liveSockets.values()) {
    if (entry.userId !== userId) continue;
    entry.teamIds = new Set(nextTeams);
    entry.ws.teamIds = entry.teamIds;
  }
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
  await Promise.all(
    servers.map(
      ({ wss }) =>
        new Promise<void>((resolve) => {
          wss.close(() => resolve());
        })
    )
  );
}
