import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ensureAgentSession,
  mintAgentSession,
  postAgentHeartbeat,
  resolveAgentTarget
} from './agentSession.ts';

type Call = { method: string; url: string; body?: unknown; headers?: Record<string, string> };

function mockHumanApi(handler: (call: Call) => unknown) {
  const calls: Call[] = [];
  return {
    calls,
    api: {
      post: async (url: string, body?: unknown) => {
        const call = { method: 'POST', url, body };
        calls.push(call);
        const result = await handler(call);
        if (result && typeof result === 'object' && 'status' in (result as object)) {
          const failure = result as { status: number; error: string };
          const error = new Error(failure.error) as Error & { response: { status: number; data: { error: string } } };
          error.response = { status: failure.status, data: { error: failure.error } };
          throw error;
        }
        return result;
      }
    } as any
  };
}

test('resolveAgentTarget 优先团队配置，其次环境变量', () => {
  assert.equal(resolveAgentTarget({ serverUrl: 'http://t', token: 'h' }, {}), null);
  assert.deepEqual(
    resolveAgentTarget({ serverUrl: 'http://t', token: 'h', agentName: 'Cursor' }, { GTEAM_AGENT_NAME: 'Other' }),
    { agentName: 'Cursor' }
  );
  assert.deepEqual(
    resolveAgentTarget({ serverUrl: 'http://t', token: 'h' }, { GTEAM_AGENT_ID: 'a1', GTEAM_AGENT_NAME: 'X' }),
    { agentId: 'a1', agentName: 'X' }
  );
});

test('mintAgentSession 用人类令牌换 AI 令牌，不把令牌拼进错误信息', async () => {
  const { api, calls } = mockHumanApi(() => ({
    data: {
      data: {
        token: 'agent-jwt-secret',
        agentId: 'agent-1',
        name: 'Cursor',
        teamId: 'team-1',
        expiresIn: '12h'
      }
    }
  }));
  const session = await mintAgentSession(api, { agentName: 'Cursor' });
  assert.equal(session.token, 'agent-jwt-secret');
  assert.equal(session.agentId, 'agent-1');
  assert.equal(session.name, 'Cursor');
  assert.equal(calls[0].url, '/api/agents/token');
  assert.deepEqual(calls[0].body, { name: 'Cursor' });
  assert.ok(session.expiresAt > Date.now());
});

test('ensureAgentSession 会缓存并在过期前复用', async () => {
  let hits = 0;
  const { api } = mockHumanApi(() => {
    hits += 1;
    return {
      data: {
        data: {
          token: `tok-${hits}`,
          agentId: 'agent-1',
          name: 'Cursor',
          expiresIn: '12h'
        }
      }
    };
  });
  const store = new Map();
  const team = { serverUrl: 'http://t', token: 'human', agentName: 'Cursor' };
  const first = await ensureAgentSession(store, api, team, {}, 1_000);
  const second = await ensureAgentSession(store, api, team, {}, 1_000 + 1000);
  assert.equal(hits, 1);
  assert.equal(first?.token, second?.token);
  const refreshed = await ensureAgentSession(store, api, team, {}, first!.expiresAt);
  assert.equal(hits, 2);
  assert.equal(refreshed?.token, 'tok-2');
});

test('ensureAgentSession 未配置 AI 时返回 null', async () => {
  const { api } = mockHumanApi(() => {
    throw new Error('不应请求');
  });
  const session = await ensureAgentSession(new Map(), api, { serverUrl: 'http://t', token: 'h' }, {});
  assert.equal(session, null);
});

test('postAgentHeartbeat 用 AI 令牌上报并记住 sessionId', async () => {
  const session = {
    token: 'agent-jwt',
    agentId: 'agent-1',
    name: 'Cursor',
    teamId: 'team-1',
    expiresAt: Date.now() + 60_000
  };
  const original = (await import('axios')).default;
  const posts: Call[] = [];
  const restore = original.create;
  (original as any).create = () => ({
    post: async (url: string, body?: unknown) => {
      posts.push({ method: 'POST', url, body });
      return { data: { data: { id: 'sess-1', agentId: 'agent-1', summary: (body as any)?.summary } } };
    }
  });
  try {
    const updated = await postAgentHeartbeat(session, 'http://t', { summary: 'search_docs', projectId: 'p1' });
    assert.equal(updated.sessionId, 'sess-1');
    assert.equal(posts[0].url, '/api/agents/activity');
    assert.equal((posts[0].body as any).summary, 'search_docs');
    assert.equal((posts[0].body as any).sessionId, undefined);
    await postAgentHeartbeat(updated, 'http://t', { summary: 'write_doc' });
    assert.equal((posts[1].body as any).sessionId, 'sess-1');
  } finally {
    (original as any).create = restore;
  }
});
