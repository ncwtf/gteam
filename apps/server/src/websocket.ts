import { WebSocketServer, WebSocket } from 'ws';
import jwt from 'jsonwebtoken';
import { WSEvent, WSEventType } from '@gteam/shared';
import { isAgentScopedToken } from './routes/auth';

const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-in-production';

interface AuthenticatedWebSocket extends WebSocket {
  userId?: string;
  teamIds?: Set<string>;
}

interface LiveSocket {
  id: number;
  ws: AuthenticatedWebSocket;
  userId?: string;
  teamIds?: Set<string>;
}

let nextSocketId = 1;
const liveSockets = new Map<number, LiveSocket>();

export function setupWebSocket(wss: WebSocketServer) {
  wss.on('connection', (ws: AuthenticatedWebSocket) => {
    const id = nextSocketId++;
    const entry: LiveSocket = { id, ws };
    liveSockets.set(id, entry);
    console.log('新的 WebSocket 连接');

    ws.on('message', async (data) => {
      try {
        const message = JSON.parse(data.toString());
        if (message.type !== 'auth') return;
        try {
          const decoded = jwt.verify(message.token, JWT_SECRET) as { userId?: string };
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
          if (await isTokenRevoked(String(message.token))) {
            ws.send(JSON.stringify({ type: 'auth_error', error: '令牌已作废' }));
            ws.close();
            return;
          }
          const { query } = await import('./db');
          const result = await query(
            'SELECT DISTINCT t.id FROM teams t JOIN team_members tm ON t.id = tm.team_id WHERE tm.user_id = $1',
            [userId]
          );
          entry.userId = userId;
          entry.teamIds = new Set(result.rows.map((row: any) => row.id));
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
