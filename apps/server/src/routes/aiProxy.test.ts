import http from 'http';
import jwt from 'jsonwebtoken';
import { getClient, query } from '../db';
import { createApp } from '../index';
import { encryptSecret, SETTING_KEYS } from '../settings';

jest.mock('../db', () => ({
  query: jest.fn(),
  getClient: jest.fn(),
  checkDatabaseHealth: jest.fn(async () => ({ ok: true, latencyMs: 1 }))
}));

jest.mock('../websocket', () => ({
  broadcastEvent: jest.fn(),
  pushToUsers: jest.fn(),
  disconnectByToken: jest.fn(() => 0),
  disconnectUser: jest.fn(() => 1),
  removeUserFromTeamSockets: jest.fn(() => 0),
  removeTeamFromAllSockets: jest.fn(() => 0),
  getOnlineWebSocketCount: jest.fn(() => 0),
  setupWebSocket: jest.fn(),
  closeAllWebSockets: jest.fn(async () => undefined)
}));

const mockQuery = query as jest.MockedFunction<typeof query>;
const mockGetClient = getClient as jest.MockedFunction<typeof getClient>;

const SECRET = 'dev-secret-change-in-production';
const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const ownerToken = jwt.sign({ userId: OWNER_ID, email: 'owner@example.com' }, SECRET);
const agentToken = jwt.sign(
  { userId: OWNER_ID, email: 'owner@example.com', kind: 'agent', tokenType: 'agent_mcp', scopes: ['docs'] },
  SECRET
);

const realFetch = global.fetch;
type UpstreamHandler = (url: string, init: any) => Response | Promise<Response>;
let upstreamHandler: UpstreamHandler = () => jsonResponse({});
const fetchMock = jest.fn((input: any, init?: any) => {
  const url = typeof input === 'string' ? input : input?.url || String(input);
  if (url.startsWith('http://127.0.0.1')) {
    return realFetch(input, init);
  }
  return Promise.resolve(upstreamHandler(url, init));
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function upstreamCalls() {
  return fetchMock.mock.calls.filter(([input]) => !String(input).startsWith('http://127.0.0.1'));
}

async function request(method: string, path: string, token?: string, body?: unknown) {
  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no port');
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return { status: res.status, headers: res.headers, body: json };
}

describe('AI settings, admin AI test and /api/ai proxy', () => {
  const settingsStore = new Map<string, string>();
  const savedEnv: Record<string, string | undefined> = {};

  function configureAi(opts: { baseUrl: string; model: string; apiKey?: string; maxTokens?: number }) {
    settingsStore.set(SETTING_KEYS.aiBaseUrl, opts.baseUrl.replace(/\/+$/, ''));
    settingsStore.set(SETTING_KEYS.aiModel, opts.model);
    if (opts.apiKey) {
      settingsStore.set(SETTING_KEYS.aiApiKey, encryptSecret(opts.apiKey, process.env));
    }
    if (opts.maxTokens !== undefined) {
      settingsStore.set(SETTING_KEYS.aiMaxTokens, String(opts.maxTokens));
    }
  }

  beforeAll(() => {
    for (const key of ['AI_BASE_URL', 'AI_MODEL', 'AI_API_KEY', 'AI_MAX_TOKENS']) {
      savedEnv[key] = process.env[key];
    }
    global.fetch = fetchMock as any;
  });

  afterAll(() => {
    global.fetch = realFetch;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  beforeEach(() => {
    settingsStore.clear();
    mockQuery.mockReset();
    mockGetClient.mockReset();
    fetchMock.mockClear();
    upstreamHandler = () => jsonResponse({});
    for (const key of ['AI_BASE_URL', 'AI_MODEL', 'AI_API_KEY', 'AI_MAX_TOKENS']) {
      delete process.env[key];
    }

    mockQuery.mockImplementation(async (sql: string, params?: any[]) => {
      const text = sql.replace(/\s+/g, ' ').trim();
      if (text.includes('revoked_tokens')) return { rows: [] } as any;
      if (text.includes('SELECT token_valid_after FROM users')) return { rows: [] } as any;
      if (text.includes('FROM team_members tm WHERE tm.user_id = $1 AND tm.is_owner = TRUE')) {
        return { rows: params?.[0] === OWNER_ID ? [{ '?column?': 1 }] : [] } as any;
      }
      if (text.includes('FROM system_settings')) {
        return {
          rows: Array.from(settingsStore.entries()).map(([key, value]) => ({ key, value }))
        } as any;
      }
      return { rows: [] } as any;
    });

    mockGetClient.mockImplementation(async () => ({
      query: async (sql: string, params?: any[]) => {
        const text = sql.replace(/\s+/g, ' ').trim();
        if (text.startsWith('INSERT INTO system_settings')) {
          settingsStore.set(String(params?.[0]), String(params?.[1]));
        } else if (text.startsWith('DELETE FROM system_settings')) {
          settingsStore.delete(String(params?.[0]));
        }
        return { rows: [] };
      },
      release: jest.fn()
    }) as any);
  });

  describe('admin AI settings', () => {
    test('PUT/GET /api/admin/settings handles ai encryption, blank key preservation and clearApiKey', async () => {
      const put = await request('PUT', '/api/admin/settings', ownerToken, {
        ai: {
          baseUrl: 'https://api.example.com/v1/',
          model: 'gpt-admin',
          apiKey: 'sk-admin-secret',
          maxTokens: 3000
        }
      });
      expect(put.status).toBe(200);
      expect(put.body.data.ai).toEqual({
        baseUrl: 'https://api.example.com/v1',
        model: 'gpt-admin',
        hasApiKey: true,
        maxTokens: 3000,
        source: 'db'
      });
      expect(JSON.stringify(put.body)).not.toContain('sk-admin-secret');
      const encryptedKey = settingsStore.get(SETTING_KEYS.aiApiKey);
      expect(encryptedKey).toMatch(/^enc:v1:/);
      expect(encryptedKey).not.toContain('sk-admin-secret');

      const get = await request('GET', '/api/admin/settings', ownerToken);
      expect(get.status).toBe(200);
      expect(get.body.data.ai.hasApiKey).toBe(true);
      expect(get.body.data.ai.apiKey).toBeUndefined();
      expect(JSON.stringify(get.body)).not.toContain('sk-admin-secret');

      // 留空 apiKey 保留原密钥
      const keep = await request('PUT', '/api/admin/settings', ownerToken, {
        ai: { apiKey: '' }
      });
      expect(keep.status).toBe(200);
      expect(keep.body.data.ai.hasApiKey).toBe(true);
      expect(settingsStore.get(SETTING_KEYS.aiApiKey)).toBe(encryptedKey);

      // clearApiKey 清除
      const cleared = await request('PUT', '/api/admin/settings', ownerToken, {
        ai: { clearApiKey: true }
      });
      expect(cleared.status).toBe(200);
      expect(cleared.body.data.ai.hasApiKey).toBe(false);
      expect(settingsStore.has(SETTING_KEYS.aiApiKey)).toBe(false);
    });

    test('PUT /api/admin/settings rejects non-http AI baseUrl', async () => {
      for (const baseUrl of ['javascript:alert(1)', 'file:///etc/passwd', 'ftp://example.com/v1']) {
        const res = await request('PUT', '/api/admin/settings', ownerToken, { ai: { baseUrl } });
        expect(res.status).toBe(400);
      }
      expect(settingsStore.has(SETTING_KEYS.aiBaseUrl)).toBe(false);
    });

    test('GET /api/admin/settings exposes AI env fallback with masked key', async () => {
      process.env.AI_BASE_URL = 'http://localhost:11434/v1/';
      process.env.AI_MODEL = 'qwen-env';
      process.env.AI_API_KEY = 'env-secret-key';
      process.env.AI_MAX_TOKENS = '4096';
      const res = await request('GET', '/api/admin/settings', ownerToken);
      expect(res.status).toBe(200);
      expect(res.body.data.ai).toEqual({
        baseUrl: 'http://localhost:11434/v1',
        model: 'qwen-env',
        hasApiKey: true,
        maxTokens: 4096,
        source: 'env'
      });
      expect(JSON.stringify(res.body)).not.toContain('env-secret-key');
    });
  });

  describe('POST /api/admin/settings/ai/test', () => {
    test('returns AI_NOT_CONFIGURED when no AI config is saved', async () => {
      const res = await request('POST', '/api/admin/settings/ai/test', ownerToken, {});
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('AI_NOT_CONFIGURED');
      expect(upstreamCalls()).toHaveLength(0);
    });

    test('rejects agent MCP tokens', async () => {
      configureAi({ baseUrl: 'https://api.example.com/v1', model: 'gpt-admin', apiKey: 'sk-admin-secret' });
      const res = await request('POST', '/api/admin/settings/ai/test', agentToken, {});
      expect(res.status).toBe(403);
      expect(upstreamCalls()).toHaveLength(0);
    });

    test('sends a 1-token ping using saved config and never exposes apiKey', async () => {
      configureAi({
        baseUrl: 'https://api.example.com/v1/',
        model: 'gpt-admin',
        apiKey: 'sk-admin-secret',
        maxTokens: 2048
      });
      upstreamHandler = () =>
        jsonResponse({ id: 'chatcmpl-test', choices: [{ message: { role: 'assistant', content: 'pong' } }] });

      const res = await request('POST', '/api/admin/settings/ai/test', ownerToken, {
        baseUrl: 'https://evil.example',
        apiKey: 'sk-evil'
      });
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.model).toBe('gpt-admin');
      expect(JSON.stringify(res.body)).not.toContain('sk-admin-secret');

      const calls = upstreamCalls();
      expect(calls).toHaveLength(1);
      const [url, init] = calls[0] as [string, any];
      expect(url).toBe('https://api.example.com/v1/chat/completions');
      expect(init.method).toBe('POST');
      expect(init.headers.Authorization).toBe('Bearer sk-admin-secret');
      const body = JSON.parse(init.body);
      expect(body.model).toBe('gpt-admin');
      expect(body.max_tokens).toBe(1);
      expect(body.stream).toBe(false);
      expect(body.messages).toEqual([{ role: 'user', content: 'ping' }]);
      expect(JSON.stringify(body)).not.toContain('sk-admin-secret');
      expect(JSON.stringify(body)).not.toContain('sk-evil');
    });

    test('sanitizes upstream errors without leaking apiKey or upstream body', async () => {
      configureAi({ baseUrl: 'https://api.example.com/v1', model: 'gpt-admin', apiKey: 'sk-admin-secret' });
      upstreamHandler = () =>
        jsonResponse({ error: 'invalid key sk-admin-secret for request' }, 401);

      const res = await request('POST', '/api/admin/settings/ai/test', ownerToken, {});
      expect(res.status).toBe(502);
      expect(res.body.success).toBe(false);
      expect(res.body.code).toBe('AI_UPSTREAM_ERROR');
      expect(res.body.error).toContain('401');
      expect(JSON.stringify(res.body)).not.toContain('sk-admin-secret');
      expect(JSON.stringify(res.body)).not.toContain('invalid key');

      upstreamHandler = () => {
        throw new TypeError('fetch failed');
      };
      const netRes = await request('POST', '/api/admin/settings/ai/test', ownerToken, {});
      expect(netRes.status).toBe(502);
      expect(netRes.body.code).toBe('AI_NETWORK_ERROR');
      expect(JSON.stringify(netRes.body)).not.toContain('sk-admin-secret');
    });
  });

  describe('POST /api/ai/chat/completions', () => {
    test('requires human authentication and rejects agent tokens', async () => {
      configureAi({ baseUrl: 'https://upstream.example/v1', model: 'server-model', apiKey: 'sk-upstream-secret' });

      const unauth = await request('POST', '/api/ai/chat/completions', undefined, {
        messages: [{ role: 'user', content: 'hi' }]
      });
      expect(unauth.status).toBe(401);

      const agent = await request('POST', '/api/ai/chat/completions', agentToken, {
        messages: [{ role: 'user', content: 'hi' }]
      });
      expect(agent.status).toBe(403);
      expect(upstreamCalls()).toHaveLength(0);
    });

    test('returns 503 AI_NOT_CONFIGURED when unconfigured', async () => {
      const res = await request('POST', '/api/ai/chat/completions', ownerToken, {
        messages: [{ role: 'user', content: 'hi' }]
      });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('AI_NOT_CONFIGURED');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(upstreamCalls()).toHaveLength(0);
    });

    test('forces configured model and baseUrl, clamps max_tokens, passes tools and tool_choice', async () => {
      configureAi({
        baseUrl: 'https://upstream.example/v1/',
        model: 'server-model',
        apiKey: 'sk-upstream-secret',
        maxTokens: 512
      });
      upstreamHandler = () =>
        jsonResponse({
          id: 'chatcmpl-xyz',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }]
        });

      const tools = [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } }];
      const res = await request('POST', '/api/ai/chat/completions', ownerToken, {
        model: 'client-evil-model',
        baseUrl: 'https://client-evil.example/v1',
        apiKey: 'sk-client-should-not-pass',
        messages: [{ role: 'user', content: 'hello' }],
        max_tokens: 99999,
        temperature: 9,
        top_p: 9,
        tools,
        tool_choice: 'auto',
        stream: true
      });

      expect(res.status).toBe(200);
      expect(res.body.id).toBe('chatcmpl-xyz');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(JSON.stringify(res.body)).not.toContain('sk-upstream-secret');

      const calls = upstreamCalls();
      expect(calls).toHaveLength(1);
      const [url, init] = calls[0] as [string, any];
      expect(url).toBe('https://upstream.example/v1/chat/completions');
      expect(init.headers.Authorization).toBe('Bearer sk-upstream-secret');

      const forwarded = JSON.parse(init.body);
      expect(forwarded.model).toBe('server-model');
      expect(forwarded.baseUrl).toBeUndefined();
      expect(forwarded.apiKey).toBeUndefined();
      expect(forwarded.stream).toBe(false);
      expect(forwarded.max_tokens).toBe(512);
      expect(forwarded.temperature).toBe(2);
      expect(forwarded.top_p).toBe(1);
      expect(forwarded.tools).toEqual(tools);
      expect(forwarded.tool_choice).toBe('auto');
      expect(forwarded.messages).toEqual([{ role: 'user', content: 'hello' }]);
      expect(JSON.stringify(forwarded)).not.toContain('sk-upstream-secret');
      expect(JSON.stringify(forwarded)).not.toContain('sk-client-should-not-pass');
      expect(JSON.stringify(forwarded)).not.toContain('client-evil-model');
    });

    test('defaults omitted max_tokens to config.maxTokens and clamps max_completion_tokens', async () => {
      configureAi({
        baseUrl: 'https://upstream.example/v1',
        model: 'server-model',
        apiKey: 'sk-upstream-secret',
        maxTokens: 256
      });
      upstreamHandler = () => jsonResponse({ id: 'ok', choices: [] });

      const omitted = await request('POST', '/api/ai/chat/completions', ownerToken, {
        messages: [{ role: 'user', content: 'hi' }]
      });
      expect(omitted.status).toBe(200);
      let forwarded = JSON.parse((upstreamCalls()[0] as [string, any])[1].body);
      expect(forwarded.max_tokens).toBe(256);
      expect(forwarded.max_completion_tokens).toBeUndefined();

      const completion = await request('POST', '/api/ai/chat/completions', ownerToken, {
        messages: [{ role: 'user', content: 'hi' }],
        max_completion_tokens: 99999
      });
      expect(completion.status).toBe(200);
      forwarded = JSON.parse((upstreamCalls()[1] as [string, any])[1].body);
      expect(forwarded.max_completion_tokens).toBe(256);
      expect(forwarded.max_tokens).toBeUndefined();
    });

    test('rejects external image_url data sources with 400 to prevent SSRF', async () => {
      configureAi({
        baseUrl: 'https://upstream.example/v1',
        model: 'server-model',
        apiKey: 'sk-upstream-secret',
        maxTokens: 512
      });

      for (const url of [
        'https://evil.example/image.png',
        'http://127.0.0.1:8080/admin',
        'file:///etc/passwd'
      ]) {
        const res = await request('POST', '/api/ai/chat/completions', ownerToken, {
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'look at this' },
                { type: 'image_url', image_url: { url } }
              ]
            }
          ]
        });
        expect(res.status).toBe(400);
        expect(res.headers.get('cache-control')).toBe('no-store');
      }
      expect(upstreamCalls()).toHaveLength(0);
    });

    test('accepts data:image base64 payloads including bodies over the default 100kb JSON limit', async () => {
      configureAi({
        baseUrl: 'https://upstream.example/v1',
        model: 'server-model',
        apiKey: 'sk-upstream-secret',
        maxTokens: 512
      });
      upstreamHandler = () => jsonResponse({ id: 'chatcmpl-image', choices: [] });

      const imageUrl = `data:image/png;base64,${'A'.repeat(200_000)}`;
      const res = await request('POST', '/api/ai/chat/completions', ownerToken, {
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'describe' },
              { type: 'image_url', image_url: { url: imageUrl } }
            ]
          }
        ]
      });
      expect(res.status).toBe(200);
      expect(res.body.id).toBe('chatcmpl-image');
      const calls = upstreamCalls();
      expect(calls).toHaveLength(1);
      const forwarded = JSON.parse((calls[0] as [string, any])[1].body);
      expect(forwarded.messages[0].content[1].image_url.url).toBe(imageUrl);
    });

    test('sanitizes upstream errors and never leaks apiKey', async () => {
      configureAi({
        baseUrl: 'https://upstream.example/v1',
        model: 'server-model',
        apiKey: 'sk-upstream-secret',
        maxTokens: 512
      });
      upstreamHandler = () =>
        jsonResponse({ error: { message: 'bad request with sk-upstream-secret' } }, 500);

      const res = await request('POST', '/api/ai/chat/completions', ownerToken, {
        messages: [{ role: 'user', content: 'hi' }]
      });
      expect(res.status).toBe(502);
      expect(res.body.success).toBe(false);
      expect(res.body.code).toBe('AI_UPSTREAM_ERROR');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(JSON.stringify(res.body)).not.toContain('sk-upstream-secret');
      expect(JSON.stringify(res.body)).not.toContain('bad request');
    });
  });
});
