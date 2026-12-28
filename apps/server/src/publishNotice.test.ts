import http from 'http';
import jwt from 'jsonwebtoken';
import { WebSocketServer, WebSocket } from 'ws';
import { WSEventType } from '@gteam/shared';
import { emitPublishNotice, PublishNotice } from './inbox';
import { broadcastEvent, closeAllWebSockets, setupWebSocket } from './websocket';

jest.mock('./db', () => ({
  query: jest.fn(async (text: string) => {
    if (String(text).includes('team_members')) {
      return { rows: [{ id: TEAM }] };
    }
    return { rows: [] };
  })
}));

const TEAM = '22222222-2222-4222-8222-222222222222';
const PROJECT = '11111111-1111-4111-8111-111111111111';
const AUTHOR = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TEAMMATE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OBSERVER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function tokenFor(userId: string) {
  return jwt.sign({ userId, email: `${userId}@example.com` }, 'dev-secret-change-in-production');
}

function waitFor(predicate: () => boolean, timeout = 2000) {
  const start = Date.now();
  return new Promise<void>((resolve, reject) => {
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - start > timeout) {
        clearInterval(timer);
        reject(new Error('等待套接字消息超时'));
      }
    }, 15);
  });
}

async function openAuthenticated(port: number, userId: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const messages: any[] = [];
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.on('message', (data) => {
    messages.push(JSON.parse(data.toString()));
  });
  ws.send(JSON.stringify({ type: 'auth', token: tokenFor(userId) }));
  await waitFor(() => messages.some((item) => item.type === 'auth_success'));
  return { ws, messages };
}

function eventsSince(messages: any[], from: number) {
  return messages.slice(from).filter((item) => item.type !== 'auth_success' && item.type !== 'auth_error');
}

describe('发布提醒不发给作者本人', () => {
  let server: http.Server;
  let port = 0;

  beforeAll(async () => {
    server = http.createServer();
    setupWebSocket(new WebSocketServer({ server }));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('测试服务器没有端口');
    port = address.port;
  });

  afterAll(async () => {
    if (!server) return;
    await closeAllWebSockets();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  it('document.published 只发给其他在线成员，通知推送也不含作者', async () => {
    const author = await openAuthenticated(port, AUTHOR);
    const authorAgain = await openAuthenticated(port, AUTHOR);
    const teammate = await openAuthenticated(port, TEAMMATE);
    const observer = await openAuthenticated(port, OBSERVER);
    const sockets = [author, authorAgain, teammate, observer];

    const notice: PublishNotice = {
      teamId: TEAM,
      projectId: PROJECT,
      projectName: '苏商E家',
      authorId: AUTHOR,
      authorName: '产品同学',
      authorRole: '产品',
      requirementId: null,
      requirementTitle: null,
      stage: null,
      summary: '术语表',
      documentId: 'doc-1',
      documentVersionId: 'ver-1',
      versionNumber: 2,
      messageId: 'msg-1',
      recipientIds: [TEAMMATE, AUTHOR],
      notificationIds: ['notif-1']
    };

    const marks = sockets.map((item) => item.messages.length);
    emitPublishNotice(notice, 'publish');
    await waitFor(() => eventsSince(teammate.messages, marks[2]).some((item) => item.type === WSEventType.DocumentPublished));
    await waitFor(() => eventsSince(observer.messages, marks[3]).some((item) => item.type === WSEventType.DocumentPublished));
    await new Promise((resolve) => setTimeout(resolve, 40));

    for (const [index, socket] of [author, authorAgain].entries()) {
      const received = eventsSince(socket.messages, marks[index]);
      expect(received.filter((item) => item.type === WSEventType.DocumentPublished)).toEqual([]);
      expect(received.filter((item) => item.type === WSEventType.NotificationCreated)).toEqual([]);
    }

    const teammateEvents = eventsSince(teammate.messages, marks[2]);
    expect(teammateEvents.map((item) => item.type)).toEqual([
      WSEventType.DocumentPublished,
      WSEventType.NotificationCreated
    ]);
    expect(teammateEvents[0].userId).toBe(AUTHOR);
    expect(teammateEvents[1].payload.kind).toBe('publish');

    const observerEvents = eventsSince(observer.messages, marks[3]);
    expect(observerEvents.map((item) => item.type)).toEqual([WSEventType.DocumentPublished]);

    const directMarks = sockets.map((item) => item.messages.length);
    broadcastEvent({
      type: WSEventType.DocumentPublished,
      teamId: TEAM,
      projectId: PROJECT,
      payload: { summary: '又一次发布' },
      timestamp: new Date(),
      userId: AUTHOR
    });
    await waitFor(() => eventsSince(observer.messages, directMarks[3]).length > 0);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(eventsSince(author.messages, directMarks[0])).toEqual([]);
    expect(eventsSince(authorAgain.messages, directMarks[1])).toEqual([]);
    expect(eventsSince(teammate.messages, directMarks[2]).map((item) => item.type)).toEqual([
      WSEventType.DocumentPublished
    ]);

    const otherMarks = sockets.map((item) => item.messages.length);
    broadcastEvent({
      type: WSEventType.ProjectUpdated,
      teamId: TEAM,
      projectId: PROJECT,
      payload: { name: '苏商E家' },
      timestamp: new Date(),
      userId: AUTHOR
    });
    await waitFor(() => eventsSince(author.messages, otherMarks[0]).length > 0);
    expect(eventsSince(author.messages, otherMarks[0]).map((item) => item.type)).toEqual([
      WSEventType.ProjectUpdated
    ]);
    expect(eventsSince(teammate.messages, otherMarks[2]).map((item) => item.type)).toEqual([
      WSEventType.ProjectUpdated
    ]);

    await Promise.all(sockets.map((socket) => new Promise<void>((resolve) => {
      if (socket.ws.readyState === WebSocket.CLOSED) {
        resolve();
        return;
      }
      socket.ws.once('close', () => resolve());
      socket.ws.close();
    })));
  });
});
