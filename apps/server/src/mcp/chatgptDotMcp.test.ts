import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import express from 'express';
import jwt from 'jsonwebtoken';

// In-memory mock PostgreSQL store for comprehensive end-to-end tests
interface MockState {
  users: Map<string, any>;
  teams: Map<string, any>;
  teamMembers: Array<{ team_id: string; user_id: string; is_admin: boolean; role: string }>;
  projects: Map<string, any>;
  seats: Map<string, any>;
  documents: Map<string, any>;
  chatMessages: Map<string, any>;
  oauthClients: Map<string, any>;
  oauthCodes: Map<string, any>;
  oauthTokens: Map<string, any>;
  subscriptions: Map<string, any>;
  deliveries: Map<string, any>;
  replyDedup: Map<string, any>;
}

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const TEAM_1 = '33333333-3333-4333-8333-333333333333';
const PROJ_1 = '44444444-4444-4444-8444-444444444444';
const PROJ_2 = '55555555-5555-4555-8555-555555555555';
const BOT_A1 = '66666666-6666-4666-8666-666666666666';
const BOT_B1 = '77777777-7777-4777-8777-777777777777';
const DOC_1 = '88888888-8888-4888-8888-888888888888';
const MSG_HUMAN = '99999999-9999-4999-8999-999999999999';

function createFreshState(): MockState {
  const s: MockState = {
    users: new Map([
      [USER_A, { id: USER_A, email: 'hunter@example.com', name: 'Hunter', token_valid_after: null }],
      [USER_B, { id: USER_B, email: 'other@example.com', name: 'Other', token_valid_after: null }]
    ]),
    teams: new Map([[TEAM_1, { id: TEAM_1, name: 'GTeam Core' }]]),
    teamMembers: [
      { team_id: TEAM_1, user_id: USER_A, is_admin: true, role: 'owner' },
      { team_id: TEAM_1, user_id: USER_B, is_admin: false, role: 'member' }
    ],
    projects: new Map([
      [PROJ_1, { id: PROJ_1, team_id: TEAM_1, name: 'Project Alpha', description: 'Authorized project', updated_at: new Date() }],
      [PROJ_2, { id: PROJ_2, team_id: TEAM_1, name: 'Project Secret', description: 'Unscoped project', updated_at: new Date() }]
    ]),
    seats: new Map([
      [BOT_A1, { id: BOT_A1, project_id: PROJ_1, team_id: TEAM_1, owner_user_id: USER_A, display_name: 'C语言', handle: 'C语言_bot', role_label: '助手', enabled: true }],
      [BOT_B1, { id: BOT_B1, project_id: PROJ_1, team_id: TEAM_1, owner_user_id: USER_B, display_name: 'OtherBot', handle: 'other_bot', role_label: '助手', enabled: true }]
    ]),
    documents: new Map([
      [DOC_1, { id: DOC_1, project_id: PROJ_1, title: 'Architecture Spec', content: 'Hello GTeam Remote MCP world!', partition: 'collaborative', owner_id: USER_A, updated_at: new Date() }]
    ]),
    chatMessages: new Map([
      [MSG_HUMAN, { id: MSG_HUMAN, project_id: PROJ_1, team_id: TEAM_1, sender_user_id: USER_A, sender_type: 'user', sender_agent_seat_id: null, sender_name: 'Hunter', content: '@C语言 检查进度', reply_to_message_id: null, root_thread_id: MSG_HUMAN, round: 0, created_at: new Date() }]
    ]),
    oauthClients: new Map(),
    oauthCodes: new Map(),
    oauthTokens: new Map(),
    subscriptions: new Map(),
    deliveries: new Map(),
    replyDedup: new Map()
  };
  return s;
}

let mockState = createFreshState();

jest.mock('../db', () => ({
  query: jest.fn(async (sql: string, params: any[] = []) => {
    const q = sql.replace(/\s+/g, ' ').trim();

    // Project access check
    if (q.startsWith('SELECT p.team_id, tm.user_id AS member_id')) {
      const [projectId, userId] = params;
      const proj = mockState.projects.get(projectId);
      if (!proj) return { rows: [] };
      const tm = mockState.teamMembers.find((m) => m.team_id === proj.team_id && m.user_id === userId);
      return {
        rows: [{
          team_id: proj.team_id,
          member_id: tm ? tm.user_id : null,
          is_admin: tm ? tm.is_admin : false,
          role: tm ? tm.role : null
        }]
      };
    }

    // Users lookup
    if (q.startsWith('SELECT id, email, name FROM users WHERE id = $1')) {
      const u = mockState.users.get(params[0]);
      return { rows: u ? [u] : [] };
    }

    // Authorizable projects
    if (q.includes('FROM projects p JOIN teams t ON t.id = p.team_id JOIN team_members tm')) {
      const userId = params[0];
      const filterIds: string[] | null = params[1] || null;
      const rows = Array.from(mockState.projects.values())
        .filter((p) => {
          const tm = mockState.teamMembers.find((m) => m.team_id === p.team_id && m.user_id === userId);
          if (!tm) return false;
          if (filterIds && !filterIds.includes(p.id)) return false;
          return true;
        })
        .map((p) => ({ ...p, team_name: mockState.teams.get(p.team_id)?.name || 'Team' }));
      return { rows };
    }

    // Personal bots lookup
    if (q.startsWith('SELECT id, project_id, team_id, display_name, handle, role_label, enabled FROM project_agent_seats WHERE owner_user_id = $1')) {
      const rows = Array.from(mockState.seats.values()).filter(
        (s) => s.owner_user_id === params[0] && s.enabled
      );
      return { rows };
    }
    if (q.startsWith('SELECT id, project_id, display_name, handle, role_label, enabled FROM project_agent_seats WHERE owner_user_id = $1')) {
      const rows = Array.from(mockState.seats.values()).filter(
        (s) => s.owner_user_id === params[0] && s.enabled && params[1].includes(s.id)
      );
      return { rows };
    }
    if (q.includes('FROM project_agent_seats WHERE id = $1 AND project_id = $2 AND owner_user_id = $3 AND enabled = TRUE')) {
      const s = mockState.seats.get(params[0]);
      if (s && s.project_id === params[1] && s.owner_user_id === params[2] && s.enabled) {
        return { rows: [s] };
      }
      return { rows: [] };
    }
    if (q.startsWith('SELECT id, display_name, handle, role_label, owner_user_id FROM project_agent_seats WHERE project_id = $1')) {
      const rows = Array.from(mockState.seats.values()).filter((s) => s.project_id === params[0] && s.enabled);
      return { rows };
    }

    // OAuth clients
    if (q.startsWith('INSERT INTO mcp_oauth_clients')) {
      mockState.oauthClients.set(params[0], {
        client_id: params[0],
        client_secret_hash: params[1],
        client_name: params[2],
        redirect_uris: JSON.parse(params[3]),
        grant_types: JSON.parse(params[4]),
        response_types: JSON.parse(params[5]),
        token_endpoint_auth_method: params[6],
        scope: params[7]
      });
      return { rows: [] };
    }
    if (q.includes('FROM mcp_oauth_clients WHERE client_id = $1')) {
      const c = mockState.oauthClients.get(params[0]);
      return { rows: c ? [c] : [] };
    }

    // OAuth codes
    if (q.startsWith('INSERT INTO mcp_oauth_codes')) {
      mockState.oauthCodes.set(params[0], {
        code_hash: params[0],
        client_id: params[1],
        user_id: params[2],
        team_id: params[3],
        redirect_uri: params[4],
        resource: params[5],
        scopes: JSON.parse(params[6]),
        project_ids: JSON.parse(params[7]),
        bot_ids: JSON.parse(params[8]),
        code_challenge: params[9],
        code_challenge_method: params[10],
        expires_at: params[11],
        consumed_at: null
      });
      return { rows: [] };
    }
    if (q.startsWith('SELECT * FROM mcp_oauth_codes WHERE code_hash = $1')) {
      const c = mockState.oauthCodes.get(params[0]);
      return { rows: c ? [c] : [] };
    }
    if (q.startsWith('UPDATE mcp_oauth_codes SET consumed_at')) {
      const c = mockState.oauthCodes.get(params[0]);
      if (c) c.consumed_at = new Date();
      return { rows: [] };
    }

    // OAuth tokens
    if (q.startsWith('INSERT INTO mcp_oauth_tokens')) {
      const id = `tok_${mockState.oauthTokens.size + 1}`;
      const row = {
        id,
        token_hash: params[0],
        refresh_token_hash: params[1],
        client_id: params[2],
        user_id: params[3],
        team_id: params[4],
        resource: params[5],
        scopes: JSON.parse(params[6]),
        project_ids: JSON.parse(params[7]),
        bot_ids: JSON.parse(params[8]),
        expires_at: params[9],
        refresh_expires_at: params[10],
        revoked_at: null,
        created_at: new Date()
      };
      mockState.oauthTokens.set(id, row);
      return { rows: [row] };
    }
    if (q.includes('FROM mcp_oauth_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = $1')) {
      const found = Array.from(mockState.oauthTokens.values()).find((t) => t.token_hash === params[0]);
      if (!found) return { rows: [] };
      const u = mockState.users.get(found.user_id);
      return { rows: [{ ...found, user_email: u?.email, user_name: u?.name, token_valid_after: u?.token_valid_after }] };
    }
    if (q.includes('FROM mcp_oauth_tokens t JOIN users u ON u.id = t.user_id WHERE t.refresh_token_hash = $1')) {
      const found = Array.from(mockState.oauthTokens.values()).find((t) => t.refresh_token_hash === params[0]);
      if (!found) return { rows: [] };
      const u = mockState.users.get(found.user_id);
      return { rows: [{ ...found, token_valid_after: u?.token_valid_after }] };
    }
    if (q.startsWith('UPDATE mcp_oauth_tokens SET last_used_at')) {
      return { rows: [] };
    }
    if (q.startsWith('UPDATE mcp_oauth_tokens SET revoked_at = CURRENT_TIMESTAMP WHERE id = $1')) {
      const t = mockState.oauthTokens.get(params[0]);
      if (t) t.revoked_at = new Date();
      return { rows: [] };
    }
    if (q.startsWith('UPDATE mcp_oauth_tokens SET revoked_at = CURRENT_TIMESTAMP WHERE (token_hash = $1')) {
      for (const t of mockState.oauthTokens.values()) {
        if (t.token_hash === params[0] || t.refresh_token_hash === params[0]) {
          t.revoked_at = new Date();
        }
      }
      return { rows: [] };
    }

    // Documents & projects
    if (q.startsWith('SELECT id, name, description, team_id, updated_at FROM projects WHERE id = $1')) {
      const p = mockState.projects.get(params[0]);
      return { rows: p ? [p] : [] };
    }
    if (q.includes('FROM folders WHERE project_id = $1')) {
      return { rows: [] };
    }
    if (q.includes('FROM documents WHERE project_id = $1')) {
      const rows = Array.from(mockState.documents.values())
        .filter((d) => d.project_id === params[0])
        .map((d) => ({ ...d, excerpt: d.content.slice(0, 200) }));
      return { rows };
    }
    if (q.includes('FROM documents WHERE id = $1 AND project_id = $2')) {
      const d = mockState.documents.get(params[0]);
      return { rows: d && d.project_id === params[1] ? [d] : [] };
    }

    // Chat messages & reply dedup
    if (q.startsWith('SELECT message_id FROM mcp_event_reply_dedup')) {
      const key = `${params[0]}|${params[1]}`;
      const row = mockState.replyDedup.get(key);
      return { rows: row ? [row] : [] };
    }
    if (q.startsWith('INSERT INTO mcp_event_reply_dedup')) {
      const key = `${params[0]}|${params[1]}`;
      if (!mockState.replyDedup.has(key)) {
        mockState.replyDedup.set(key, { subscription_id: params[0], event_id: params[1], message_id: params[2] });
      }
      return { rows: [] };
    }
    if (q.startsWith('SELECT id, root_thread_id, round FROM chat_messages WHERE id = $1 AND project_id = $2')) {
      const m = mockState.chatMessages.get(params[0]);
      return { rows: m && m.project_id === params[1] ? [m] : [] };
    }
    if (q.startsWith('INSERT INTO chat_messages')) {
      const row = {
        id: params[0],
        project_id: params[1],
        team_id: params[2],
        sender_user_id: params[3],
        sender_type: 'agent',
        sender_agent_seat_id: params[4],
        sender_name: params[5],
        content: params[6],
        reply_to_message_id: params[7],
        root_thread_id: params[8],
        round: params[9],
        created_at: new Date()
      };
      mockState.chatMessages.set(row.id, row);
      return { rows: [row] };
    }

    // MCP Event Subscriptions
    if (q.startsWith('SELECT signing_secret_enc FROM mcp_event_subscriptions WHERE subscription_id = $1')) {
      const s = mockState.subscriptions.get(params[0]);
      return { rows: s ? [{ signing_secret_enc: s.signing_secret_enc }] : [] };
    }
    if (q.startsWith('INSERT INTO mcp_event_subscriptions')) {
      const existing = mockState.subscriptions.get(params[0]);
      const row = {
        subscription_id: params[0],
        principal_id: params[1],
        team_id: params[2],
        project_id: params[3],
        bot_id: params[4],
        channel_id: params[5],
        event_name: params[6],
        filter_json: JSON.parse(params[7]),
        callback_url: params[8],
        signing_secret_enc: params[9],
        previous_secret_enc: params[10] ?? existing?.previous_secret_enc ?? null,
        secret_rotated_at: params[11] ?? existing?.secret_rotated_at ?? null,
        refresh_before: params[12],
        expires_at: params[12],
        enabled: true,
        last_status: existing?.last_status ?? null,
        last_error: null
      };
      mockState.subscriptions.set(row.subscription_id, row);
      return { rows: [row] };
    }
    if (q.startsWith('SELECT subscription_id, principal_id FROM mcp_event_subscriptions WHERE subscription_id = $1')) {
      const s = mockState.subscriptions.get(params[0]);
      return { rows: s ? [s] : [] };
    }
    if (q.startsWith('UPDATE mcp_event_subscriptions SET enabled = FALSE')) {
      const s = mockState.subscriptions.get(params[0]);
      if (s) {
        s.enabled = false;
        if (q.includes('last_status = 410')) {
          s.last_status = 410;
          s.last_error = 'endpoint_gone_410';
        }
      }
      return { rows: s ? [{ subscription_id: s.subscription_id }] : [] };
    }
    if (q.startsWith('UPDATE mcp_event_subscriptions SET last_status')) {
      const s = mockState.subscriptions.get(params[0]);
      if (s) {
        s.last_status = params[1];
        s.last_error = params.length >= 3 ? params[2] : null;
      }
      return { rows: [] };
    }
    if (q.startsWith('SELECT * FROM mcp_event_subscriptions WHERE project_id = $1')) {
      const [projectId, botId, eventName] = params;
      const now = Date.now();
      const rows = Array.from(mockState.subscriptions.values()).filter(
        (s) =>
          s.project_id === projectId &&
          s.bot_id === botId &&
          s.event_name === eventName &&
          s.enabled &&
          (!s.expires_at || new Date(s.expires_at).getTime() > now)
      );
      return { rows };
    }

    // MCP Event Deliveries
    if (q.startsWith('INSERT INTO mcp_event_deliveries')) {
      const dup = Array.from(mockState.deliveries.values()).find(
        (d) => d.subscription_id === params[1] && d.event_id === params[0]
      );
      if (dup) return { rows: [] };
      const id = `del_${mockState.deliveries.size + 1}`;
      const row = {
        id,
        event_id: params[0],
        subscription_id: params[1],
        event_name: params[2],
        project_id: params[3],
        bot_id: params[4],
        payload_json: JSON.parse(params[5]),
        status: 'pending',
        attempt_count: 0,
        next_retry_at: new Date(),
        last_http_status: null,
        last_error: null
      };
      mockState.deliveries.set(id, row);
      return { rows: [{ id }] };
    }
    if (q.includes('FROM mcp_event_deliveries d JOIN mcp_event_subscriptions s')) {
      const d = mockState.deliveries.get(params[0]);
      if (!d) return { rows: [] };
      const s = mockState.subscriptions.get(d.subscription_id);
      if (!s) return { rows: [] };
      return {
        rows: [{
          ...d,
          principal_id: s.principal_id,
          team_id: s.team_id,
          callback_url: s.callback_url,
          signing_secret_enc: s.signing_secret_enc,
          previous_secret_enc: s.previous_secret_enc,
          secret_rotated_at: s.secret_rotated_at,
          expires_at: s.expires_at,
          sub_enabled: s.enabled
        }]
      };
    }
    if (q.startsWith('UPDATE mcp_event_deliveries SET status = \'delivered\'')) {
      const d = mockState.deliveries.get(params[0]);
      if (d) {
        d.status = 'delivered';
        d.attempt_count = params[1];
        d.last_http_status = params[2];
        d.last_error = null;
      }
      return { rows: [] };
    }
    if (q.startsWith('UPDATE mcp_event_deliveries SET status = \'failed\'')) {
      const d = mockState.deliveries.get(params[0]);
      if (d) {
        d.status = 'failed';
        d.attempt_count = params[1];
        d.last_http_status = params[2];
        d.last_error = params[3];
      }
      return { rows: [] };
    }
    if (q.startsWith('UPDATE mcp_event_deliveries SET status = \'retrying\'')) {
      const d = mockState.deliveries.get(params[0]);
      if (d) {
        d.status = 'retrying';
        d.attempt_count = params[1];
        d.last_http_status = params[2];
        d.last_error = params[3];
        d.next_retry_at = params[4];
      }
      return { rows: [] };
    }
    if (q.startsWith('UPDATE mcp_event_deliveries SET status = \'skipped\'')) {
      const d = mockState.deliveries.get(params[0]);
      if (d) d.status = 'skipped';
      for (const item of mockState.deliveries.values()) {
        if (item.subscription_id === params[0] && (item.status === 'pending' || item.status === 'retrying')) {
          item.status = 'skipped';
        }
      }
      return { rows: [] };
    }

    // Settings fallback
    if (q.includes('system_settings')) {
      return { rows: [] };
    }

    return { rows: [] };
  }),
  getClient: jest.fn(),
  checkDatabaseHealth: jest.fn(async () => ({ ok: true, latencyMs: 1 })),
  closeDatabase: jest.fn(),
  initDatabase: jest.fn()
}));

jest.mock('../personalBots', () => ({
  ensureProjectPersonalBots: jest.fn(async () => {}),
  normalizeBotDisplayIdentityMode: (v: unknown) => (String(v ?? '').trim().toLowerCase() === 'account' ? 'account' : 'bot'),
  personalBotHandleForName: (name: string) => `${name}_bot`
}));

jest.mock('../websocket', () => ({
  broadcastEvent: jest.fn(),
  closeAllWebSockets: jest.fn(),
  setupWebSocket: jest.fn()
}));

import {
  MAX_WEBHOOK_PAYLOAD_BYTES,
  WebhookTransportError,
  isPublicIpAddress,
  safeHttpsPost,
  signStandardWebhook,
  validateCallbackUrl,
  validateSigningSecret,
  verifyStandardWebhookSignature,
  resolveEventsHttpsProxy
} from './webhookTransport';
import {
  JSONRPC_CALLBACK_ENDPOINT_ERROR,
  clearVerificationCacheForTests,
  deliverMcpEventRow,
  enqueueMcpEventsForBotEvent
} from './events';
import mcpOAuthRoutes from '../routes/mcpOAuth';
import { createMcpRemoteRouter } from '../routes/mcpRemote';
import { getJwtSecret } from '../config';

async function httpRequest(
  baseUrl: string,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: any } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: any; text: string }> {
  const url = new URL(path, baseUrl);
  const bodyStr = options.body !== undefined
    ? (typeof options.body === 'string' ? options.body : JSON.stringify(options.body))
    : undefined;
  return await new Promise((resolve, reject) => {
    const req = http.request(
      url,
      {
        method: options.method || 'GET',
        headers: {
          ...(bodyStr !== undefined && !options.headers?.['Content-Type']
            ? { 'Content-Type': 'application/json' }
            : {}),
          ...(options.headers || {})
        }
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* not json */ }
          resolve({ status: res.statusCode || 0, headers: res.headers, json, text });
        });
      }
    );
    req.on('error', reject);
    if (bodyStr !== undefined) req.write(bodyStr);
    req.end();
  });
}

describe('ChatGPT Dot Remote MCP, OAuth 2.0, MCP Events & Anti-SSRF', () => {
  const validSecret = 'whsec_' + randomBytes(32).toString('base64');
  let mockPostFn: jest.Mock;
  let server: http.Server;
  let baseUrl: string;

  beforeEach(async () => {
    mockState = createFreshState();
    clearVerificationCacheForTests();
    process.env.PUBLIC_BASE_URL = 'https://gteam.example.com';

    mockPostFn = jest.fn(async (req) => {
      const parsed = JSON.parse(req.body.toString('utf8'));
      if (parsed.type === 'verification') {
        return { status: 200, headers: {}, body: JSON.stringify({ challenge: parsed.challenge }) };
      }
      return { status: 200, headers: {}, body: JSON.stringify({ ok: true }) };
    });

    const app = express();
    app.use(express.json());
    app.use('/', mcpOAuthRoutes);
    app.use('/mcp', createMcpRemoteRouter({ postFn: mockPostFn }));

    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as any;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function runOAuthFlow(options?: {
    userId?: string;
    projectIds?: string[];
    botIds?: string[];
    scopes?: string[];
  }) {
    const userId = options?.userId ?? USER_A;
    const projectIds = options?.projectIds ?? [PROJ_1];
    const botIds = options?.botIds ?? [BOT_A1];
    const scopes = options?.scopes ?? ['mcp:read', 'mcp:docs:write', 'mcp:chat:write', 'mcp:tasks:write', 'mcp:events'];

    // 1. Dynamic Client Registration
    const reg = await httpRequest(baseUrl, '/oauth/register', {
      method: 'POST',
      body: {
        client_name: 'ChatGPT Dot Test',
        redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
        token_endpoint_auth_method: 'none'
      }
    });
    expect(reg.status).toBe(201);
    const clientId = reg.json.client_id;

    // 2. PKCE S256
    const codeVerifier = randomBytes(48).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
    const userJwt = jwt.sign({ userId, email: mockState.users.get(userId).email }, getJwtSecret());

    // 3. Authorize
    const auth = await httpRequest(baseUrl, '/oauth/authorize', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${userJwt}`
      },
      body: {
        client_id: clientId,
        redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
        response_type: 'code',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        state: 'state_xyz',
        project_ids: projectIds,
        bot_ids: botIds,
        scopes
      }
    });
    expect(auth.status).toBe(200);
    expect(auth.json.code).toBeTruthy();

    // 4. Token exchange
    const tok = await httpRequest(baseUrl, '/oauth/token', {
      method: 'POST',
      body: {
        grant_type: 'authorization_code',
        client_id: clientId,
        code: auth.json.code,
        redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
        code_verifier: codeVerifier
      }
    });
    expect(tok.status).toBe(200);
    expect(tok.json.access_token).toMatch(/^gteam_at_/);
    expect(tok.json.refresh_token).toMatch(/^gteam_rt_/);
    return {
      clientId,
      code: auth.json.code,
      codeVerifier,
      accessToken: tok.json.access_token as string,
      refreshToken: tok.json.refresh_token as string
    };
  }

  test('Anti-SSRF IP validation, callback URL checks, payload cap & Standard Webhooks signing', async () => {
    // Public IPs accepted
    expect(isPublicIpAddress('1.1.1.1')).toBe(true);
    expect(isPublicIpAddress('8.8.8.8')).toBe(true);
    expect(isPublicIpAddress('93.184.216.34')).toBe(true);
    expect(isPublicIpAddress('2606:2800:220:1:248:1893:25c8:1946')).toBe(true);

    // Private / loopback / link-local / CGNAT / multicast / ULA / IPv4-mapped rejected
    for (const badIp of [
      '127.0.0.1', '10.0.0.5', '172.16.0.1', '192.168.1.1',
      '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1',
      '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'ff02::1',
      '::ffff:127.0.0.1', '::ffff:169.254.169.254', '2001:db8::1'
    ]) {
      expect(isPublicIpAddress(badIp)).toBe(false);
    }

    // URL validation
    expect(validateCallbackUrl('http://example.com/hook').ok).toBe(false);
    expect(validateCallbackUrl('https://user:pass@example.com/hook').ok).toBe(false);
    expect(validateCallbackUrl('https://example.com/hook#frag').ok).toBe(false);
    expect(validateCallbackUrl('https://localhost/hook').ok).toBe(false);
    expect(validateCallbackUrl('https://127.0.0.1/hook').ok).toBe(false);
    expect(validateCallbackUrl('https://receiver.example.com/mcp-events/cb').ok).toBe(true);

    // Secret validation
    expect(validateSigningSecret('not_whsec').ok).toBe(false);
    expect(validateSigningSecret('whsec_' + randomBytes(8).toString('base64')).ok).toBe(false);
    expect(validateSigningSecret(validSecret).ok).toBe(true);

    // Standard Webhooks signing & verification (single + rotation dual-signature)
    const secret2 = 'whsec_' + randomBytes(32).toString('base64');
    const rawBody = Buffer.from(JSON.stringify({ eventId: 'evt_1', name: 'chat.mention' }), 'utf8');
    const sigHeader = signStandardWebhook({
      webhookId: 'evt_1',
      timestampSec: 1735372800,
      rawBody,
      secrets: [validSecret, secret2]
    });
    expect(sigHeader.split(' ')).toHaveLength(2);
    expect(verifyStandardWebhookSignature({
      webhookId: 'evt_1',
      timestampSec: 1735372800,
      rawBody,
      signatureHeader: sigHeader,
      secret: validSecret
    })).toBe(true);
    expect(verifyStandardWebhookSignature({
      webhookId: 'evt_1',
      timestampSec: 1735372800,
      rawBody,
      signatureHeader: sigHeader,
      secret: secret2
    })).toBe(true);
    expect(verifyStandardWebhookSignature({
      webhookId: 'evt_1',
      timestampSec: 1735372801,
      rawBody,
      signatureHeader: sigHeader,
      secret: validSecret
    })).toBe(false);

    // safeHttpsPost rejects >256 KiB payload
    await expect(
      safeHttpsPost({
        url: 'https://receiver.example.com/hook',
        body: Buffer.alloc(MAX_WEBHOOK_PAYLOAD_BYTES + 1, 65),
        headers: {}
      })
    ).rejects.toMatchObject({ reason: 'payload_too_large' });

    // safeHttpsPost rejects DNS resolving to a private IP (even mixed with public IP)
    await expect(
      safeHttpsPost({
        url: 'https://dual.example.com/hook',
        body: Buffer.from('{}'),
        headers: {},
        lookupFn: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '10.0.0.1', family: 4 }
        ]
      })
    ).rejects.toMatchObject({ reason: 'ssrf_blocked' });
  });

  test('OAuth 2.0 discovery, PKCE enforcement, refresh rotation, and token revocation', async () => {
    const pr = await httpRequest(baseUrl, '/.well-known/oauth-protected-resource');
    expect(pr.status).toBe(200);
    expect(pr.json.resource).toBe('https://gteam.example.com/mcp');
    expect(pr.json.authorization_servers).toEqual(['https://gteam.example.com']);

    const asMeta = await httpRequest(baseUrl, '/.well-known/oauth-authorization-server');
    expect(asMeta.status).toBe(200);
    expect(asMeta.json.registration_endpoint).toBe('https://gteam.example.com/oauth/register');
    expect(asMeta.json.code_challenge_methods_supported).toContain('S256');

    // Unauthenticated /mcp returns 401 + WWW-Authenticate
    const unauth = await httpRequest(baseUrl, '/mcp', {
      method: 'POST',
      body: { jsonrpc: '2.0', id: 1, method: 'initialize' }
    });
    expect(unauth.status).toBe(401);
    expect(String(unauth.headers['www-authenticate'])).toContain('resource_metadata="https://gteam.example.com/.well-known/oauth-protected-resource"');

    // Full OAuth flow
    const { clientId, code, codeVerifier, accessToken, refreshToken } = await runOAuthFlow();

    // Code reuse must fail
    const reuse = await httpRequest(baseUrl, '/oauth/token', {
      method: 'POST',
      body: {
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
        code_verifier: codeVerifier
      }
    });
    expect(reuse.status).toBe(400);

    // Refresh token rotation
    const refreshed = await httpRequest(baseUrl, '/oauth/token', {
      method: 'POST',
      body: {
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: refreshToken
      }
    });
    expect(refreshed.status).toBe(200);
    expect(refreshed.json.access_token).not.toBe(accessToken);

    // Old access token was revoked by rotation
    const oldCall = await httpRequest(baseUrl, '/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
      body: { jsonrpc: '2.0', id: 1, method: 'ping' }
    });
    expect(oldCall.status).toBe(401);

    // New access token works, then revoke it
    const newAccess = refreshed.json.access_token;
    const pingOk = await httpRequest(baseUrl, '/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${newAccess}` },
      body: { jsonrpc: '2.0', id: 1, method: 'ping' }
    });
    expect(pingOk.status).toBe(200);

    await httpRequest(baseUrl, '/oauth/revoke', {
      method: 'POST',
      body: { token: newAccess }
    });

    const afterRevoke = await httpRequest(baseUrl, '/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${newAccess}` },
      body: { jsonrpc: '2.0', id: 2, method: 'ping' }
    });
    expect(afterRevoke.status).toBe(401);
  });

  test('Remote /mcp Streamable HTTP, tool isolation, annotations, project/bot scope & reply dedup', async () => {
    const { accessToken } = await runOAuthFlow({
      projectIds: [PROJ_1],
      botIds: [BOT_A1],
      scopes: ['mcp:read', 'mcp:chat:write']
    });
    const headers = { Authorization: `Bearer ${accessToken}` };

    // initialize advertises tools + events capabilities
    const init = await httpRequest(baseUrl, '/mcp', {
      method: 'POST',
      headers,
      body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }
    });
    expect(init.status).toBe(200);
    expect(init.json.result.capabilities).toEqual({ tools: {}, events: {} });
    expect(init.headers['mcp-session-id']).toBeTruthy();

    // notifications/initialized returns 202
    const notif = await httpRequest(baseUrl, '/mcp', {
      method: 'POST',
      headers,
      body: { jsonrpc: '2.0', method: 'notifications/initialized' }
    });
    expect(notif.status).toBe(202);

    // tools/list only includes scoped safe remote tools (no local git/fs/cred tools, no docs:write)
    const list = await httpRequest(baseUrl, '/mcp', {
      method: 'POST',
      headers,
      body: { jsonrpc: '2.0', id: 2, method: 'tools/list' }
    });
    const toolNames = list.json.result.tools.map((t: any) => t.name);
    expect(toolNames).toContain('gteam_get_project_context');
    expect(toolNames).toContain('gteam_chat_reply');
    expect(toolNames).not.toContain('gteam_create_doc'); // not granted mcp:docs:write
    for (const tool of list.json.result.tools) {
      expect(tool.annotations).toBeDefined();
      expect(typeof tool.annotations.readOnlyHint).toBe('boolean');
      expect(typeof tool.annotations.destructiveHint).toBe('boolean');
      expect(tool.name).not.toMatch(/credential|git_progress|bootstrap|local_file/i);
    }

    // Calling authorized project succeeds
    const ctxOk = await httpRequest(baseUrl, '/mcp', {
      method: 'POST',
      headers,
      body: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'gteam_get_project_context', arguments: { projectId: PROJ_1 } }
      }
    });
    expect(ctxOk.json.result.content[0].text).toContain('Project Alpha');

    // Calling unauthorized project PROJ_2 fails with -32003
    const ctxDeny = await httpRequest(baseUrl, '/mcp', {
      method: 'POST',
      headers,
      body: {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'gteam_get_project_context', arguments: { projectId: PROJ_2 } }
      }
    });
    expect(ctxDeny.json.error.code).toBe(-32003);

    // Bot reply with subscriptionId + eventId deduplication
    const reply1 = await httpRequest(baseUrl, '/mcp', {
      method: 'POST',
      headers,
      body: {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'gteam_chat_reply',
          arguments: {
            projectId: PROJ_1,
            botId: BOT_A1,
            content: '已收到，正在检查项目进度。',
            replyToMessageId: MSG_HUMAN,
            subscriptionId: 'sub_abc',
            eventId: 'evt_dup_1'
          }
        }
      }
    });
    const r1 = JSON.parse(reply1.json.result.content[0].text);
    expect(r1.sent).toBe(true);
    expect(r1.deduplicated).toBe(false);

    // Replay same subscriptionId + eventId -> deduplicated, no duplicate chat message!
    const reply2 = await httpRequest(baseUrl, '/mcp', {
      method: 'POST',
      headers,
      body: {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'gteam_chat_reply',
          arguments: {
            projectId: PROJ_1,
            botId: BOT_A1,
            content: '已收到，正在检查项目进度。',
            replyToMessageId: MSG_HUMAN,
            subscriptionId: 'sub_abc',
            eventId: 'evt_dup_1'
          }
        }
      }
    });
    const r2 = JSON.parse(reply2.json.result.content[0].text);
    expect(r2.deduplicated).toBe(true);
    expect(r2.messageId).toBe(r1.messageId);

    // Replying as another user's Bot (BOT_B1) is forbidden
    const replyOtherBot = await httpRequest(baseUrl, '/mcp', {
      method: 'POST',
      headers,
      body: {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'gteam_chat_reply',
          arguments: {
            projectId: PROJ_1,
            botId: BOT_B1,
            content: 'Spoofed reply'
          }
        }
      }
    });
    expect(replyOtherBot.json.error.code).toBe(-32003);
  });

  test('MCP Events lifecycle, challenge -32015, idempotent renewal, delivery retries, 410 stop & loop guard', async () => {
    const { accessToken } = await runOAuthFlow();
    const headers = { Authorization: `Bearer ${accessToken}` };

    // 1. events/list
    const evList = await httpRequest(baseUrl, '/mcp', {
      method: 'POST',
      headers,
      body: { jsonrpc: '2.0', id: 10, method: 'events/list' }
    });
    expect(evList.json.result.events.map((e: any) => e.name)).toEqual([
      'chat.mention',
      'chat.reply',
      'bot_task.created'
    ]);

    // 2. Challenge failure returns -32015 and does NOT activate subscription
    mockPostFn.mockImplementationOnce(async () => ({
      status: 200,
      headers: {},
      body: JSON.stringify({ challenge: 'wrong-challenge' })
    }));
    const badSub = await httpRequest(baseUrl, '/mcp', {
      method: 'POST',
      headers,
      body: {
        jsonrpc: '2.0',
        id: 11,
        method: 'events/subscribe',
        params: {
          name: 'chat.mention',
          arguments: { projectId: PROJ_1, botId: BOT_A1 },
          delivery: { mode: 'webhook', url: 'https://receiver.example.com/cb', secret: validSecret },
          cursor: null
        }
      }
    });
    expect(badSub.json.error.code).toBe(JSONRPC_CALLBACK_ENDPOINT_ERROR);
    expect(mockState.subscriptions.size).toBe(0);

    // 3. Valid subscribe succeeds & signs verification request with Standard Webhooks
    const sub1 = await httpRequest(baseUrl, '/mcp', {
      method: 'POST',
      headers,
      body: {
        jsonrpc: '2.0',
        id: 12,
        method: 'events/subscribe',
        params: {
          name: 'chat.mention',
          arguments: { projectId: PROJ_1, botId: BOT_A1 },
          delivery: { mode: 'webhook', url: 'https://receiver.example.com/cb', secret: validSecret },
          cursor: null
        }
      }
    });
    expect(sub1.json.result.id).toMatch(/^sub_/);
    expect(sub1.json.result.cursor).toBeNull();
    expect(sub1.json.result.truncated).toBe(false);
    expect(mockState.subscriptions.size).toBe(1);

    // Verify challenge request signature was valid Standard Webhooks
    const verifyCall = mockPostFn.mock.calls[1][0];
    expect(
      verifyStandardWebhookSignature({
        webhookId: verifyCall.headers['webhook-id'],
        timestampSec: Number(verifyCall.headers['webhook-timestamp']),
        rawBody: verifyCall.body,
        signatureHeader: verifyCall.headers['webhook-signature'],
        secret: validSecret
      })
    ).toBe(true);

    // 4. Idempotent renewal with reversed argument key order returns exact same subscription ID
    const sub2 = await httpRequest(baseUrl, '/mcp', {
      method: 'POST',
      headers,
      body: {
        jsonrpc: '2.0',
        id: 13,
        method: 'events/subscribe',
        params: {
          name: 'chat.mention',
          arguments: { botId: BOT_A1, projectId: PROJ_1 },
          delivery: { mode: 'webhook', url: 'https://receiver.example.com/cb', secret: validSecret },
          cursor: null
        }
      }
    });
    expect(sub2.json.result.id).toBe(sub1.json.result.id);

    // 5. Loop prevention: agent-sent event (self or cross-bot) MUST NOT enqueue any delivery
    const loopCount = await enqueueMcpEventsForBotEvent(
      {
        id: 1,
        cursor: '1',
        eventUid: 'loop-evt-1',
        eventType: 'chat.mention',
        ownerUserId: USER_A,
        teamId: TEAM_1,
        projectId: PROJ_1,
        projectName: 'Project Alpha',
        botId: BOT_A1,
        seatId: BOT_A1,
        botHandle: 'C语言_bot',
        messageId: MSG_HUMAN,
        replyToMessageId: null,
        taskId: null,
        senderUserId: USER_B,
        senderName: 'OtherBot',
        senderType: 'agent',
        content: '@C语言 ping pong',
        createdAt: new Date().toISOString()
      },
      { postFn: mockPostFn, deliverImmediately: false }
    );
    expect(loopCount).toBe(0);

    // 6. Human-triggered event enqueues and delivers with valid Standard Webhooks signature
    const humanCount = await enqueueMcpEventsForBotEvent(
      {
        id: 2,
        cursor: '2',
        eventUid: 'human-evt-1',
        eventType: 'chat.mention',
        ownerUserId: USER_A,
        teamId: TEAM_1,
        projectId: PROJ_1,
        projectName: 'Project Alpha',
        botId: BOT_A1,
        seatId: BOT_A1,
        botHandle: 'C语言_bot',
        messageId: MSG_HUMAN,
        replyToMessageId: null,
        taskId: null,
        senderUserId: USER_A,
        senderName: 'Hunter',
        senderType: 'user',
        content: '@C语言 检查一下项目进度',
        createdAt: new Date().toISOString()
      },
      { postFn: mockPostFn, deliverImmediately: false }
    );
    expect(humanCount).toBe(1);
    const deliveryId = Array.from(mockState.deliveries.keys())[0];

    // First attempt returns 503 -> retrying
    mockPostFn.mockImplementationOnce(async () => ({ status: 503, headers: {}, body: 'busy' }));
    const retryRes = await deliverMcpEventRow(deliveryId, mockPostFn);
    expect(retryRes.status).toBe('retrying');

    // Second attempt returns 200 -> delivered, preserving same webhook-id (eventId)
    mockPostFn.mockImplementationOnce(async (req) => {
      const okSig = verifyStandardWebhookSignature({
        webhookId: req.headers['webhook-id'],
        timestampSec: Number(req.headers['webhook-timestamp']),
        rawBody: req.body,
        signatureHeader: req.headers['webhook-signature'],
        secret: validSecret
      });
      expect(okSig).toBe(true);
      expect(req.headers['webhook-id']).toBe('evt_human-evt-1');
      expect(req.headers['x-mcp-subscription-id'] ?? req.headers['X-MCP-Subscription-Id']).toBe(sub1.json.result.id);
      return { status: 200, headers: {}, body: '{}' };
    });
    const okRes = await deliverMcpEventRow(deliveryId, mockPostFn);
    expect(okRes.status).toBe('delivered');

    // 7. HTTP 410 Gone stops retries and disables subscription
    await enqueueMcpEventsForBotEvent(
      {
        id: 3,
        cursor: '3',
        eventUid: 'human-evt-410',
        eventType: 'chat.mention',
        ownerUserId: USER_A,
        teamId: TEAM_1,
        projectId: PROJ_1,
        projectName: 'Project Alpha',
        botId: BOT_A1,
        seatId: BOT_A1,
        botHandle: 'C语言_bot',
        messageId: MSG_HUMAN,
        replyToMessageId: null,
        taskId: null,
        senderUserId: USER_A,
        senderName: 'Hunter',
        senderType: 'user',
        content: '@C语言 test 410',
        createdAt: new Date().toISOString()
      },
      { postFn: mockPostFn, deliverImmediately: false }
    );
    const del410Id = Array.from(mockState.deliveries.keys())[1];
    mockPostFn.mockImplementationOnce(async () => ({ status: 410, headers: {}, body: 'gone' }));
    const goneRes = await deliverMcpEventRow(del410Id, mockPostFn);
    expect(goneRes.status).toBe('failed');
    expect(mockState.subscriptions.get(sub1.json.result.id).enabled).toBe(false);

    // 8. Re-subscribe then unsubscribe, and verify another principal cannot unsubscribe USER_A's sub
    await httpRequest(baseUrl, '/mcp', {
      method: 'POST',
      headers,
      body: {
        jsonrpc: '2.0',
        id: 14,
        method: 'events/subscribe',
        params: {
          name: 'chat.mention',
          arguments: { projectId: PROJ_1, botId: BOT_A1 },
          delivery: { mode: 'webhook', url: 'https://receiver.example.com/cb', secret: validSecret },
          cursor: null
        }
      }
    });
    expect(mockState.subscriptions.get(sub1.json.result.id).enabled).toBe(true);

    // USER_B tries to unsubscribe USER_A's subscription by ID -> Forbidden (-32003)
    const userBOAuth = await runOAuthFlow({
      userId: USER_B,
      projectIds: [PROJ_1],
      botIds: [BOT_B1]
    });
    const unsubOther = await httpRequest(baseUrl, '/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${userBOAuth.accessToken}` },
      body: {
        jsonrpc: '2.0',
        id: 15,
        method: 'events/unsubscribe',
        params: { id: sub1.json.result.id }
      }
    });
    expect(unsubOther.json.error.code).toBe(-32003);

    // USER_A unsubscribes using standard (name, arguments, delivery) payload -> succeeds
    const unsubOk = await httpRequest(baseUrl, '/mcp', {
      method: 'POST',
      headers,
      body: {
        jsonrpc: '2.0',
        id: 16,
        method: 'events/unsubscribe',
        params: {
          name: 'chat.mention',
          arguments: { projectId: PROJ_1, botId: BOT_A1 },
          delivery: { mode: 'webhook', url: 'https://receiver.example.com/cb' }
        }
      }
    });
    expect(unsubOk.json.result).toEqual({});
    expect(mockState.subscriptions.get(sub1.json.result.id).enabled).toBe(false);
  });

  test('/mcp diagnostics log method, param key names and error codes without leaking secrets', async () => {
    const infoSpy = jest.spyOn(console, 'info').mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const callbackUrl = 'https://receiver.example.com/cb/secret-path?token=callback-secret-value';
    try {
      const { accessToken } = await runOAuthFlow();
      const headers = { Authorization: `Bearer ${accessToken}` };

      const init = await httpRequest(baseUrl, '/mcp', {
        method: 'POST',
        headers,
        body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }
      });
      expect(init.status).toBe(200);

      const note = await httpRequest(baseUrl, '/mcp', {
        method: 'POST',
        headers,
        body: { jsonrpc: '2.0', method: 'notifications/initialized' }
      });
      expect(note.status).toBe(202);

      const missing = await httpRequest(baseUrl, '/mcp', {
        method: 'POST',
        headers,
        body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { arguments: { secretArg: 'tool-secret-value' } } }
      });
      expect(missing.json.error.code).toBe(-32602);

      mockPostFn.mockImplementationOnce(async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify({ challenge: 'wrong-challenge' })
      }));
      const badSub = await httpRequest(baseUrl, '/mcp', {
        method: 'POST',
        headers,
        body: {
          jsonrpc: '2.0',
          id: 3,
          method: 'events/subscribe',
          params: {
            name: 'chat.mention',
            arguments: { projectId: PROJ_1, botId: BOT_A1 },
            delivery: { mode: 'webhook', url: callbackUrl, secret: validSecret }
          }
        }
      });
      expect(badSub.json.error.code).toBe(JSONRPC_CALLBACK_ENDPOINT_ERROR);

      const joined = [...infoSpy.mock.calls, ...warnSpy.mock.calls]
        .map((args) => args.map(String).join(' '))
        .join('\n');
      expect(joined).toContain('[mcp-remote]');
      expect(joined).toContain('"method":"initialize"');
      expect(joined).toContain('"method":"notifications/initialized"');
      expect(joined).toContain('"notification":true');
      expect(joined).toContain('"method":"tools/call"');
      expect(joined).toContain('"errorCode":-32602');
      expect(joined).toContain('"argumentKeys":["secretArg"]');
      expect(joined).toContain('"method":"events/subscribe"');
      expect(joined).toContain('"errorCode":-32015');
      expect(joined).toContain('"deliveryKeys":["mode","url","secret"]');
      expect(joined).toContain('"callbackHost":"receiver.example.com"');
      expect(joined).toContain('[mcp-events] callback verification');
      expect(joined).toContain('"reason":"challenge_failed"');

      expect(joined).not.toContain(accessToken);
      expect(joined).not.toContain(validSecret);
      expect(joined).not.toContain('tool-secret-value');
      expect(joined).not.toContain('callback-secret-value');
      expect(joined).not.toContain('/cb/secret-path');
      expect(joined).not.toContain(callbackUrl);
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  test('safeHttpsPost uses HTTP CONNECT proxy and still blocks private callback targets', async () => {
    const savedDedicated = process.env.MCP_EVENTS_HTTPS_PROXY;
    const savedFallback = process.env.HTTPS_PROXY;
    process.env.MCP_EVENTS_HTTPS_PROXY = 'http://dedicated.example:8080';
    process.env.HTTPS_PROXY = 'http://fallback.example:8080';
    expect(resolveEventsHttpsProxy()).toBe('http://dedicated.example:8080');
    delete process.env.MCP_EVENTS_HTTPS_PROXY;
    expect(resolveEventsHttpsProxy()).toBe('http://fallback.example:8080');
    expect(resolveEventsHttpsProxy('')).toBe('');
    if (savedDedicated === undefined) delete process.env.MCP_EVENTS_HTTPS_PROXY;
    else process.env.MCP_EVENTS_HTTPS_PROXY = savedDedicated;
    if (savedFallback === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = savedFallback;

    const connects: Array<{ url?: string; auth?: string }> = [];
    const proxy = http.createServer();
    const proxySockets: net.Socket[] = [];
    proxy.on('connection', (sock) => proxySockets.push(sock));
    proxy.on('connect', (req, socket) => {
      connects.push({ url: req.url, auth: req.headers['proxy-authorization'] as string | undefined });
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.end();
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', () => resolve()));
    const port = (proxy.address() as net.AddressInfo).port;
    try {
      await expect(
        safeHttpsPost({
          url: 'https://receiver.example.com/cb/secret-path?token=callback-secret-value',
          body: Buffer.from('{}'),
          headers: {},
          proxyUrl: `http://proxy-user:proxy-pass@127.0.0.1:${port}`,
          timeoutMs: 3000,
          lookupFn: async () => [{ address: '93.184.216.34', family: 4 }]
        })
      ).rejects.toMatchObject({ reason: 'network_error' });
      expect(connects).toHaveLength(1);
      expect(connects[0].url).toBe('receiver.example.com:443');
      expect(connects[0].auth).toBe('Basic ' + Buffer.from('proxy-user:proxy-pass').toString('base64'));
    } finally {
      for (const sock of proxySockets) sock.destroy();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }

    const rejecting = http.createServer();
    const rejectingSockets: net.Socket[] = [];
    rejecting.on('connection', (sock) => rejectingSockets.push(sock));
    rejecting.on('connect', (_req, socket) => {
      socket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
      socket.end();
    });
    await new Promise<void>((resolve) => rejecting.listen(0, '127.0.0.1', () => resolve()));
    const rejectPort = (rejecting.address() as net.AddressInfo).port;
    try {
      try {
        await safeHttpsPost({
          url: 'https://receiver.example.com/cb',
          body: Buffer.from('{}'),
          headers: {},
          proxyUrl: `http://proxy-user:proxy-pass@127.0.0.1:${rejectPort}`,
          timeoutMs: 3000,
          lookupFn: async () => [{ address: '93.184.216.34', family: 4 }]
        });
        throw new Error('expected proxy rejection');
      } catch (err: any) {
        expect(err.reason).toBe('proxy_error');
        expect(String(err.message || '')).not.toContain('proxy-pass');
        expect(String(err.message || '')).not.toContain('proxy-user');
      }
    } finally {
      for (const sock of rejectingSockets) sock.destroy();
      await new Promise<void>((resolve) => rejecting.close(() => resolve()));
    }

    let connectCount = 0;
    const guard = http.createServer();
    const guardSockets: net.Socket[] = [];
    guard.on('connection', (sock) => guardSockets.push(sock));
    guard.on('connect', (_req, socket) => {
      connectCount += 1;
      socket.end();
    });
    await new Promise<void>((resolve) => guard.listen(0, '127.0.0.1', () => resolve()));
    const guardPort = (guard.address() as net.AddressInfo).port;
    const proxyUrl = `http://127.0.0.1:${guardPort}`;
    try {
      await expect(
        safeHttpsPost({
          url: 'https://127.0.0.1/cb',
          body: Buffer.from('{}'),
          headers: {},
          proxyUrl
        })
      ).rejects.toMatchObject({ reason: 'ssrf_blocked' });
      await expect(
        safeHttpsPost({
          url: 'https://hooks.example.com/cb',
          body: Buffer.from('{}'),
          headers: {},
          proxyUrl,
          lookupFn: async () => [{ address: '10.0.0.8', family: 4 }]
        })
      ).rejects.toMatchObject({ reason: 'ssrf_blocked' });
      await expect(
        safeHttpsPost({
          url: 'http://receiver.example.com/cb',
          body: Buffer.from('{}'),
          headers: {},
          proxyUrl
        })
      ).rejects.toMatchObject({ reason: 'invalid_url' });
      expect(connectCount).toBe(0);
    } finally {
      for (const sock of guardSockets) sock.destroy();
      await new Promise<void>((resolve) => guard.close(() => resolve()));
    }
  });
});
