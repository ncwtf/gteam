import http from 'http';
import jwt from 'jsonwebtoken';
import { WebSocketServer, WebSocket } from 'ws';
import { WSEventType } from '@gteam/shared';
import { query } from './db';
import {
  closeAllWebSockets,
  isRunnerOnline,
  resetRunnerState,
  sendToLatestRunner,
  setRunnerHandlers,
  setupWebSocket
} from './websocket';

jest.mock('./db', () => ({
  query: jest.fn()
}));

const mockQuery = query as jest.MockedFunction<typeof query>;

const SECRET = 'dev-secret-change-in-production';
const TEAM = '22222222-2222-4222-8222-222222222222';
const PROJECT = '11111111-1111-4111-8111-111111111111';
const PROJECT_2 = '33333333-3333-4333-8333-333333333333';
const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SEAT_A = '44444444-4444-4444-8444-444444444444';

const tokenA = jwt.sign({ userId: USER_A, email: 'a@example.com' }, SECRET);
const tokenB = jwt.sign({ userId: USER_B, email: 'b@example.com' }, SECRET);

const seatRows = [
  {
    id: SEAT_A,
    project_id: PROJECT,
    team_id: TEAM,
    owner_user_id: USER_A,
    display_name: 'Agent A',
    enabled: true
  }
];

function rows(list: any[]) {
  return { rows: list, rowCount: list.length } as any;
}

function waitFor(predicate: () => boolean, timeout = 2500, label = '条件') {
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

async function openSocket(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const messages: any[] = [];
  let closed = false;
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
  ws.on('close', () => {
    closed = true;
  });
  return {
    ws,
    messages,
    isClosed: () => closed || ws.readyState === WebSocket.CLOSED
  };
}

async function authSocket(port: number, token: string) {
  const client = await openSocket(port);
  client.ws.send(JSON.stringify({ type: 'auth', token }));
  await waitFor(
    () => client.messages.some((m) => m.type === 'auth_success'),
    2500,
    '认证成功'
  );
  return client;
}

async function helloRunner(port: number, token: string, projectIds: string[] = [PROJECT]) {
  const client = await authSocket(port, token);
  client.ws.send(
    JSON.stringify({ type: 'runner:hello', projectIds, runnerMode: 'cli' })
  );
  // runner:hello 也会收到团队广播的在线 presence；等到它再返回，确保服务端已登记。
  await waitFor(
    () =>
      projectIds.every((projectId) =>
        client.messages.some(
          (m) =>
            m.type === WSEventType.AgentSeatPresence &&
            m.payload?.projectId === projectId &&
            m.payload?.online === true
        )
      ),
    2500,
    'Runner 登记完成'
  );
  return client;
}

describe('WebSocket Runner 能力登记与派发', () => {
  let server: http.Server;
  let port = 0;
  const sockets: WebSocket[] = [];

  beforeEach(async () => {
    resetRunnerState();
    mockQuery.mockReset();
    mockQuery.mockImplementation(async (sql: string, params: any[] = []) => {
      const text = String(sql).replace(/\s+/g, ' ').trim();
      if (text.includes('revoked_tokens')) return rows([]);
      if (text.includes('token_valid_after')) return rows([{ token_valid_after: null }]);
      if (text.startsWith('SELECT DISTINCT t.id FROM teams')) {
        return rows([{ id: TEAM }]);
      }
      if (text.startsWith('SELECT p.id, p.team_id FROM projects p')) {
        const ids: string[] = params[0] || [];
        const userId = params[1];
        if (userId !== USER_A && userId !== USER_B) return rows([]);
        const projects = [
          { id: PROJECT, team_id: TEAM },
          { id: PROJECT_2, team_id: TEAM }
        ];
        return rows(projects.filter((project) => ids.includes(project.id)));
      }
      if (text.startsWith('UPDATE project_agent_seats SET last_seen_at')) {
        const userId = params[0];
        const projectIds: string[] = params[1] || [];
        return rows(
          seatRows.filter(
            (seat) => seat.owner_user_id === userId && projectIds.includes(seat.project_id)
          )
        );
      }
      return rows([]);
    });

    server = http.createServer();
    setupWebSocket(new WebSocketServer({ server }), {
      authTimeoutMs: 5000,
      heartbeatIntervalMs: 60_000
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('missing port');
    port = addr.port;
  });

  afterEach(async () => {
    for (const ws of sockets.splice(0)) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    await closeAllWebSockets();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resetRunnerState();
  });

  function track<T extends { ws: WebSocket }>(client: T): T {
    sockets.push(client.ws);
    return client;
  }

  it('runner:hello 广播 AgentSeatPresence 上线并登记在线状态', async () => {
    const observer = track(await authSocket(port, tokenB));
    const runner = track(await helloRunner(port, tokenA));

    await waitFor(
      () =>
        observer.messages.some(
          (m) =>
            m.type === WSEventType.AgentSeatPresence &&
            m.payload?.projectId === PROJECT &&
            m.payload?.seatId === SEAT_A &&
            m.payload?.online === true
        ),
      2500,
      '上线 presence'
    );
    expect(isRunnerOnline(USER_A, PROJECT)).toBe(true);
    expect(isRunnerOnline(USER_A, PROJECT_2)).toBe(false);
    expect(
      mockQuery.mock.calls.some(([sql]) =>
        String(sql).includes('project_agent_seats') &&
        String(sql).includes('last_seen_at')
      )
    ).toBe(true);
    expect(runner.isClosed()).toBe(false);
  });

  it('同一用户多设备在线时只推给最新的单个 runner 套接字', async () => {
    const first = track(await helloRunner(port, tokenA));
    // 稍作间隔确保 seq 单调递增
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = track(await helloRunner(port, tokenA));

    expect(sendToLatestRunner(USER_A, PROJECT, WSEventType.RunnerTaskAssigned, { id: 't1' })).toBe(
      true
    );
    await waitFor(
      () => second.messages.some((m) => m.type === WSEventType.RunnerTaskAssigned),
      2500,
      '最新 runner 收到任务'
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(first.messages.some((m) => m.type === WSEventType.RunnerTaskAssigned)).toBe(false);
    expect(
      second.messages.find((m) => m.type === WSEventType.RunnerTaskAssigned)?.payload
    ).toEqual({ id: 't1' });
  });

  it('runner 断开后广播离线 presence；仍有其他 runner 时不广播离线', async () => {
    const observer = track(await authSocket(port, tokenB));
    const runner = track(await helloRunner(port, tokenA));
    await waitFor(
      () =>
        observer.messages.some(
          (m) => m.type === WSEventType.AgentSeatPresence && m.payload?.online === true
        ),
      2500,
      '上线 presence'
    );

    runner.ws.close();
    await waitFor(() => runner.isClosed(), 2500, 'runner 关闭');
    await waitFor(
      () =>
        observer.messages.some(
          (m) =>
            m.type === WSEventType.AgentSeatPresence &&
            m.payload?.projectId === PROJECT &&
            m.payload?.seatId === SEAT_A &&
            m.payload?.online === false
        ),
      2500,
      '离线 presence'
    );
    expect(isRunnerOnline(USER_A, PROJECT)).toBe(false);

    // 两个设备：关闭最新一个后仍有旧设备，不应广播离线
    const first = track(await helloRunner(port, tokenA));
    const second = track(await helloRunner(port, tokenA));
    await waitFor(() => isRunnerOnline(USER_A, PROJECT), 2500, '重新上线');
    const offlineBefore = observer.messages.filter(
      (m) => m.type === WSEventType.AgentSeatPresence && m.payload?.online === false
    ).length;
    second.ws.close();
    await waitFor(() => second.isClosed(), 2500, '第二设备关闭');
    await new Promise((resolve) => setTimeout(resolve, 80));
    const offlineAfter = observer.messages.filter(
      (m) => m.type === WSEventType.AgentSeatPresence && m.payload?.online === false
    ).length;
    expect(offlineAfter).toBe(offlineBefore);
    expect(isRunnerOnline(USER_A, PROJECT)).toBe(true);

    // 最后一个设备断开才离线
    first.ws.close();
    await waitFor(() => first.isClosed(), 2500, '最后设备关闭');
    await waitFor(
      () =>
        observer.messages.filter(
          (m) => m.type === WSEventType.AgentSeatPresence && m.payload?.online === false
        ).length === offlineBefore + 1,
      2500,
      '最终离线 presence'
    );
  });

  it('RunnerCancel 送达最新 runner，并回调 runner:task_status 处理器', async () => {
    const runner = track(await helloRunner(port, tokenA));
    expect(
      sendToLatestRunner(USER_A, PROJECT, WSEventType.RunnerCancel, {
        taskId: 'task-cancel',
        projectId: PROJECT
      })
    ).toBe(true);
    await waitFor(
      () =>
        runner.messages.some(
          (m) =>
            m.type === WSEventType.RunnerCancel && m.payload?.taskId === 'task-cancel'
        ),
      2500,
      'RunnerCancel'
    );

    const onRunnerTaskStatus = jest.fn();
    setRunnerHandlers({ onRunnerTaskStatus });
    runner.ws.send(
      JSON.stringify({
        type: 'runner:task_status',
        taskId: 'task-1',
        status: 'failed',
        error: 'boom'
      })
    );
    await waitFor(() => onRunnerTaskStatus.mock.calls.length > 0, 2500, '任务状态回调');
    expect(onRunnerTaskStatus).toHaveBeenCalledWith(USER_A, {
      taskId: 'task-1',
      status: 'failed',
      error: 'boom'
    });
  });
});
