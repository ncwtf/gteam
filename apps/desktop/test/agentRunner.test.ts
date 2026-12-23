import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AgentRunnerManager,
  isSensitiveRelPath,
  redactSecrets,
  type RunnerHelloMessage,
  type RunnerTaskAssignedPayload,
  type RunnerTaskStatusMessage,
  type RunnerToolExecutor,
} from '../src/lib/agentRunner/index';

function makeTask(overrides: Partial<RunnerTaskAssignedPayload> = {}): RunnerTaskAssignedPayload {
  return {
    taskId: 'task-1',
    idempotencyKey: 'msg-1:seat-1',
    projectId: 'proj-1',
    seatId: 'seat-1',
    triggerMessageId: 'msg-1',
    replyToMessageId: 'msg-1',
    rootThreadId: 'msg-1',
    round: 0,
    maxRounds: 3,
    messages: [
      {
        id: 'msg-1',
        senderName: '张三',
        senderType: 'user',
        content: '@后端Agent 帮我查一下登录接口返回字段',
      },
    ],
    ...overrides,
  };
}

function makeMockExecutor(): RunnerToolExecutor {
  return {
    async listFiles() {
      return { entries: ['src/', 'src/auth.ts'], truncated: false };
    },
    async readFile(_root, relPath) {
      return {
        path: relPath,
        startLine: 1,
        endLine: 3,
        totalLines: 3,
        truncated: false,
        content: '1|export const login = () => ({ ok: true });\n2|const leaked = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";\n',
      };
    },
    async grep() {
      return {
        matches: [{ path: 'src/auth.ts', line: 1, text: 'export const login = () => ({ ok: true });' }],
        truncated: false,
      };
    },
    async gitLogDiff(_root, mode) {
      return { mode, output: 'abc1234 feat: auth login', truncated: false };
    },
  };
}

test('redactSecrets：脱敏 PEM 私钥、API Key、GitHub Token、JWT、Bearer、数据库 URL 与密文', () => {
  const sample = [
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAt\n-----END RSA PRIVATE KEY-----',
    'OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop',
    'GH=ghp_1234567890abcdefghij1234567890',
    'AWS=AKIAIOSFODNN7EXAMPLE',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF1234567890',
    'DATABASE_URL=postgres://admin:SuperSecretPass99@db.internal:5432/app',
    'ENC=enc:v1:AAAAAAAAAAAAAAAAAAAAAA==',
  ].join('\n');

  const out = redactSecrets(sample);
  assert.doesNotMatch(out, /MIIEowIBAAKCAQEAt/);
  assert.doesNotMatch(out, /sk-proj-1234567890/);
  assert.doesNotMatch(out, /ghp_1234567890/);
  assert.doesNotMatch(out, /AKIAIOSFODNN7EXAMPLE/);
  assert.doesNotMatch(out, /eyJhbGciOiJIUzI1NiJ9/);
  assert.doesNotMatch(out, /SuperSecretPass99/);
  assert.doesNotMatch(out, /enc:v1:AAAA/);
  assert.match(out, /\[REDACTED_PRIVATE_KEY\]/);
  assert.match(out, /\[REDACTED\]/);
});

test('isSensitiveRelPath：拦截 .env / 密钥 / .git/config，放行 .env.example 与源码', () => {
  assert.equal(isSensitiveRelPath('.env'), true);
  assert.equal(isSensitiveRelPath('apps/server/.env.production'), true);
  assert.equal(isSensitiveRelPath('.git/config'), true);
  assert.equal(isSensitiveRelPath('certs/server.pem'), true);
  assert.equal(isSensitiveRelPath('keys/id_rsa'), true);
  assert.equal(isSensitiveRelPath('.npmrc'), true);
  assert.equal(isSensitiveRelPath('.env.example'), false);
  assert.equal(isSensitiveRelPath('src/auth.ts'), false);
});

test('完整只读工具调用链路 + 密钥脱敏 + 图片 base64 多模态转发（拦截跨域 URL）', async () => {
  const wsSent: Array<RunnerHelloMessage | RunnerTaskStatusMessage> = [];
  const fetchCalls: Array<{ url: string; body?: unknown; auth?: string | null }> = [];
  let aiTurn = 0;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    fetchCalls.push({ url, body: parsedBody, auth: headers.get('authorization') });

    if (url.endsWith('/api/projects/proj-1/chat/attachments/att-img-1')) {
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      });
    }

    if (url.endsWith('/api/ai/chat/completions')) {
      aiTurn += 1;
      if (aiTurn === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'tc-1',
                      type: 'function',
                      function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/auth.ts' }) },
                    },
                    {
                      id: 'tc-2',
                      type: 'function',
                      function: { name: 'read_file', arguments: JSON.stringify({ path: '.env' }) },
                    },
                    {
                      id: 'tc-3',
                      type: 'function',
                      function: { name: 'write_file', arguments: JSON.stringify({ path: 'x.ts', content: 'bad' }) },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: '登录接口在 `src/auth.ts`，返回 `{ ok: true }`（附带测试密钥 sk-1234567890abcdefghijklmno）。',
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (url.endsWith('/api/projects/proj-1/chat/messages')) {
      return new Response(JSON.stringify({ success: true, data: { id: 'msg-reply-1' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response('not found', { status: 404 });
  };

  const manager = new AgentRunnerManager({
    serverUrl: 'https://gteam.example.com',
    token: 'jwt-member-token',
    resolveProjectRepoRoot: () => '/repo/proj-1',
    sendWs: (msg) => wsSent.push(msg),
    toolExecutor: makeMockExecutor(),
    fetchImpl: mockFetch,
  });

  manager.sendHello(['proj-1', 'proj-1', 'proj-2']);
  assert.deepEqual(wsSent[0], {
    type: 'runner:hello',
    projectIds: ['proj-1', 'proj-2'],
    runnerMode: 'builtin_readonly',
  });

  const task = makeTask({
    messages: [
      {
        id: 'msg-1',
        senderName: '张三',
        senderType: 'user',
        content: '@后端Agent 看下这张报错截图',
        attachments: [
          { id: 'att-img-1', mimeType: 'image/png', url: '/api/projects/proj-1/chat/attachments/att-img-1' },
          // 跨域外部 URL 必须被忽略（绝不携带 token 或转发 SSRF）
          { id: 'att-evil', mimeType: 'image/png', url: 'https://evil.attacker.test/ssrf.png' },
        ],
      },
    ],
  });

  const outcome = await manager.executeTask(task);
  assert.equal(outcome, 'completed');

  // 绝不请求 evil.attacker.test
  assert.equal(fetchCalls.some((c) => c.url.includes('evil.attacker.test')), false);

  // 第一轮 AI 请求携带了 data:image/png;base64 多模态内容
  const firstAi = fetchCalls.find((c) => c.url.endsWith('/api/ai/chat/completions'))?.body as {
    messages: Array<{ role: string; content: unknown }>;
  };
  const userContent = firstAi.messages[1].content as Array<{ type: string; image_url?: { url: string } }>;
  assert.equal(Array.isArray(userContent), true);
  assert.equal(userContent[1].type, 'image_url');
  assert.match(userContent[1].image_url?.url ?? '', /^data:image\/png;base64,/);

  // 第二轮 AI 请求里：read_file(src/auth.ts) 密钥已脱敏、read_file(.env) 已拦截、write_file 已拒绝
  const secondAi = fetchCalls.filter((c) => c.url.endsWith('/api/ai/chat/completions'))[1].body as {
    messages: Array<{ role: string; content: string }>;
  };
  const toolMsgs = secondAi.messages.filter((m) => m.role === 'tool');
  assert.equal(toolMsgs.length, 3);
  assert.doesNotMatch(toolMsgs[0].content, /sk-proj-/);
  assert.match(toolMsgs[1].content, /敏感文件已由只读沙箱拦截/);
  assert.match(toolMsgs[2].content, /未允许的只读工具/);

  // 最终回群消息带 asAgentSeatId + runnerTaskId 且密钥已脱敏
  const postCall = fetchCalls.find((c) => c.url.endsWith('/api/projects/proj-1/chat/messages'));
  assert.ok(postCall);
  const posted = postCall.body as Record<string, unknown>;
  assert.equal(posted.asAgentSeatId, 'seat-1');
  assert.equal(posted.runnerTaskId, 'task-1');
  assert.equal(posted.replyToMessageId, 'msg-1');
  assert.doesNotMatch(String(posted.content), /sk-1234567890/);
  assert.match(String(posted.content), /\[REDACTED\]/);

  // 重复 idempotencyKey 跳过不重复执行
  const dup = await manager.executeTask(task);
  assert.equal(dup, 'skipped');
});

test('轮次硬上限（round > maxRounds，第 4 轮）直接拒绝执行，不调 AI 代理', async () => {
  const wsSent: Array<RunnerHelloMessage | RunnerTaskStatusMessage> = [];
  let aiCalled = false;

  const manager = new AgentRunnerManager({
    serverUrl: 'https://gteam.example.com',
    token: 'jwt',
    resolveProjectRepoRoot: () => '/repo/proj-1',
    sendWs: (msg) => wsSent.push(msg),
    toolExecutor: makeMockExecutor(),
    fetchImpl: async () => {
      aiCalled = true;
      return new Response('{}', { status: 200 });
    },
  });

  const outcome = await manager.executeTask(makeTask({ round: 4, maxRounds: 3 }));
  assert.equal(outcome, 'failed');
  assert.equal(aiCalled, false);
  assert.equal(wsSent[0].type, 'runner:task_status');
  assert.equal((wsSent[0] as RunnerTaskStatusMessage).status, 'failed');
});

test('runner:cancel 一键中止：中断在途 AI 请求，回报 canceled 且绝不发送回群消息', async () => {
  const wsSent: Array<RunnerHelloMessage | RunnerTaskStatusMessage> = [];
  let postedToChat = false;

  const mockFetch: typeof fetch = (input, init) => {
    const url = String(input);
    if (url.endsWith('/chat/messages')) {
      postedToChat = true;
      return Promise.resolve(new Response('{}', { status: 200 }));
    }
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('Aborted', 'AbortError'));
      });
    });
  };

  const manager = new AgentRunnerManager({
    serverUrl: 'https://gteam.example.com',
    token: 'jwt',
    resolveProjectRepoRoot: () => '/repo/proj-1',
    sendWs: (msg) => wsSent.push(msg),
    toolExecutor: makeMockExecutor(),
    fetchImpl: mockFetch,
  });

  const runPromise = manager.executeTask(makeTask({ taskId: 'task-cancel-1', idempotencyKey: 'm:c1' }));
  // 等待任务进入 running
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(manager.isTaskRunning('task-cancel-1'), true);

  // 模拟服务端发来 runner:cancel
  const handled = manager.handleWsMessage({
    type: 'runner:cancel',
    payload: { taskId: 'task-cancel-1', projectId: 'proj-1', reason: 'user_canceled' },
  });
  assert.equal(handled, true);

  const outcome = await runPromise;
  assert.equal(outcome, 'canceled');
  assert.equal(postedToChat, false);
  assert.equal(
    wsSent.some((m) => m.type === 'runner:task_status' && m.taskId === 'task-cancel-1' && m.status === 'canceled'),
    true,
  );
});
