import express, { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { query } from '../db';
import { isUuid } from '../http';
import { getJwtSecret } from '../config';
import { ensureProjectPersonalBots } from '../personalBots';
import { createRateLimiter } from '../middleware/rateLimit';
import {
  ACCESS_TOKEN_TTL_MS,
  AUTH_CODE_TTL_MS,
  MCP_OAUTH_SCOPES,
  MCP_OAUTH_SCOPE_SET,
  REFRESH_TOKEN_TTL_MS,
  buildAuthorizationServerMetadata,
  buildProtectedResourceMetadata,
  generateOpaqueToken,
  isValidRedirectUri,
  parseRequestedScopes,
  resolvePublicBaseUrl,
  sha256Hex,
  verifyPkceS256
} from '../mcp/oauth';

const router = Router();

const oauthRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 60,
  keyPrefix: 'mcp:oauth',
  message: 'OAuth 请求过于频繁，请稍后再试'
});

function escapeHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseJsonArray(val: unknown): string[] {
  if (Array.isArray(val)) return val.map(String).filter(Boolean);
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean);
    } catch {
      // ignore
    }
  }
  return [];
}

function extractClientAuth(req: Request): { clientId: string; clientSecret: string | null } {
  const auth = String(req.headers.authorization || '').trim();
  if (auth.toLowerCase().startsWith('basic ')) {
    try {
      const decoded = Buffer.from(auth.slice(6).trim(), 'base64').toString('utf8');
      const idx = decoded.indexOf(':');
      if (idx > 0) {
        return {
          clientId: decodeURIComponent(decoded.slice(0, idx)),
          clientSecret: decodeURIComponent(decoded.slice(idx + 1))
        };
      }
    } catch {
      // fall through
    }
  }
  return {
    clientId: String(req.body?.client_id || '').trim(),
    clientSecret: req.body?.client_secret ? String(req.body.client_secret) : null
  };
}

// 1. RFC 9728 Protected Resource Metadata
const handleProtectedResource = async (req: Request, res: Response) => {
  const baseUrl = await resolvePublicBaseUrl(req);
  res.json(buildProtectedResourceMetadata(baseUrl));
};
router.get('/.well-known/oauth-protected-resource', handleProtectedResource);
router.get('/.well-known/oauth-protected-resource/mcp', handleProtectedResource);

// 2. RFC 8414 Authorization Server Metadata
router.get('/.well-known/oauth-authorization-server', async (req: Request, res: Response) => {
  const baseUrl = await resolvePublicBaseUrl(req);
  res.json(buildAuthorizationServerMetadata(baseUrl));
});

// 3. RFC 7591 Dynamic Client Registration (required by ChatGPT MCP connector)
router.post('/oauth/register', oauthRateLimiter, async (req: Request, res: Response) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const rawRedirects = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
    const redirectUris = rawRedirects.filter(isValidRedirectUri).map((u: string) => u.trim());
    if (redirectUris.length === 0) {
      res.status(400).json({
        error: 'invalid_redirect_uri',
        error_description: 'At least one valid HTTPS (or localhost) redirect_uri is required'
      });
      return;
    }

    const clientName = String(body.client_name || 'MCP OAuth Client').trim().slice(0, 200) || 'MCP OAuth Client';
    const authMethodRaw = String(body.token_endpoint_auth_method || 'none').trim();
    const authMethod = ['none', 'client_secret_post', 'client_secret_basic'].includes(authMethodRaw)
      ? authMethodRaw
      : 'none';
    const scopes = parseRequestedScopes(body.scope).join(' ');

    const clientId = generateOpaqueToken('gteam_cid');
    const clientSecret = authMethod === 'none' ? null : generateOpaqueToken('gteam_csec');
    const clientSecretHash = clientSecret ? sha256Hex(clientSecret) : null;

    await query(
      `INSERT INTO mcp_oauth_clients (
         client_id, client_secret_hash, client_name, redirect_uris,
         grant_types, response_types, token_endpoint_auth_method, scope
       ) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7, $8)`,
      [
        clientId,
        clientSecretHash,
        clientName,
        JSON.stringify(redirectUris),
        JSON.stringify(['authorization_code', 'refresh_token']),
        JSON.stringify(['code']),
        authMethod,
        scopes
      ]
    );

    const response: Record<string, unknown> = {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: authMethod,
      scope: scopes,
      client_id_issued_at: Math.floor(Date.now() / 1000)
    };
    if (clientSecret) {
      response.client_secret = clientSecret;
      response.client_secret_expires_at = 0;
    }
    res.status(201).json(response);
  } catch (err) {
    console.error('OAuth DCR 注册失败:', err);
    res.status(500).json({ error: 'server_error', error_description: 'Client registration failed' });
  }
});

async function loadUserAuthorizableResources(userId: string) {
  const projectsRes = await query(
    `SELECT p.id, p.name, p.team_id, t.name AS team_name
     FROM projects p
     JOIN teams t ON t.id = p.team_id
     JOIN team_members tm ON tm.team_id = p.team_id AND tm.user_id = $1
     ORDER BY t.name ASC, p.name ASC`,
    [userId]
  );
  const projects = (projectsRes?.rows || []).map((r: any) => ({
    id: String(r.id),
    name: String(r.name),
    teamId: String(r.team_id),
    teamName: String(r.team_name)
  }));

  for (const p of projects) {
    await ensureProjectPersonalBots(p.id, p.teamId);
  }

  const botsRes = await query(
    `SELECT id, project_id, team_id, display_name, handle, role_label, enabled
     FROM project_agent_seats
     WHERE owner_user_id = $1 AND enabled = TRUE
     ORDER BY created_at ASC`,
    [userId]
  );
  const bots = (botsRes?.rows || []).map((r: any) => ({
    id: String(r.id),
    projectId: String(r.project_id),
    teamId: String(r.team_id),
    displayName: String(r.display_name || r.handle || 'Bot'),
    handle: String(r.handle || r.display_name || 'bot'),
    roleLabel: String(r.role_label || '')
  }));

  return { projects, bots };
}

async function resolveUserFromRequest(req: Request): Promise<{ id: string; email: string; name: string } | null> {
  // Option A: Bearer GTeam JWT (for programmatic / desktop handoff / tests)
  const auth = String(req.headers.authorization || '').trim();
  if (auth.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice(7).trim();
    try {
      const decoded = jwt.verify(token, getJwtSecret()) as any;
      if (decoded?.userId && !decoded?.agentScope) {
        const uRes = await query(`SELECT id, email, name FROM users WHERE id = $1`, [decoded.userId]);
        const u = uRes?.rows?.[0];
        if (u) return { id: String(u.id), email: String(u.email), name: String(u.name) };
      }
    } catch {
      return null;
    }
  }

  // Option B: Email + password submitted on consent form
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!email || !password) return null;

  const uRes = await query(
    `SELECT id, email, name, password_hash FROM users WHERE LOWER(email) = $1`,
    [email]
  );
  const u = uRes?.rows?.[0];
  if (!u || !u.password_hash) return null;
  const ok = await bcrypt.compare(password, String(u.password_hash));
  if (!ok) return null;
  return { id: String(u.id), email: String(u.email), name: String(u.name) };
}

function renderAuthorizeHtml(params: {
  clientName: string;
  clientId: string;
  redirectUri: string;
  state: string;
  scope: string;
  resource: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  error?: string;
  user?: { id: string; email: string; name: string } | null;
  projects?: Array<{ id: string; name: string; teamName: string }>;
  bots?: Array<{ id: string; projectId: string; displayName: string; handle: string }>;
  email?: string;
  password?: string;
}): string {
  const requestedScopes = parseRequestedScopes(params.scope);
  const hiddenInputs = [
    ['client_id', params.clientId],
    ['redirect_uri', params.redirectUri],
    ['response_type', 'code'],
    ['state', params.state],
    ['scope', params.scope],
    ['resource', params.resource],
    ['code_challenge', params.codeChallenge],
    ['code_challenge_method', params.codeChallengeMethod]
  ]
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}" />`)
    .join('\n');

  const errorBanner = params.error
    ? `<div class="err">${escapeHtml(params.error)}</div>`
    : '';

  if (!params.user) {
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>GTeam MCP OAuth 授权登录</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; display:flex; align-items:center; justify-content:center; min-height:100vh; margin:0; padding:16px; }
  .card { background:#1e293b; border:1px solid #334155; border-radius:12px; padding:28px; width:100%; max-width:440px; }
  h1 { margin:0 0 8px; font-size:20px; }
  p { color:#94a3b8; font-size:14px; line-height:1.5; }
  label { display:block; font-size:13px; margin:12px 0 4px; color:#cbd5e1; }
  input[type=email], input[type=password] { width:100%; box-sizing:border-box; padding:10px 12px; border-radius:8px; border:1px solid #475569; background:#0f172a; color:#f8fafc; font-size:14px; }
  button { margin-top:18px; width:100%; padding:11px; border:none; border-radius:8px; background:#2563eb; color:#fff; font-size:15px; font-weight:600; cursor:pointer; }
  .err { background:#7f1d1d; color:#fecaca; padding:10px 12px; border-radius:8px; font-size:13px; margin-bottom:12px; }
</style>
</head>
<body>
  <form class="card" method="POST" action="/oauth/authorize">
    <h1>授权 ${escapeHtml(params.clientName)} 访问 GTeam</h1>
    <p>请先使用您的 GTeam 账号登录，下一步您可以精确选择要授权的项目组、个人 Bot 与权限范围。</p>
    ${errorBanner}
    ${hiddenInputs}
    <input type="hidden" name="step" value="login" />
    <label for="email">GTeam 邮箱</label>
    <input id="email" name="email" type="email" value="${escapeHtml(params.email || '')}" required autocomplete="username" />
    <label for="password">密码</label>
    <input id="password" name="password" type="password" required autocomplete="current-password" />
    <button type="submit">下一步：选择授权范围</button>
  </form>
</body>
</html>`;
  }

  const projectsHtml = (params.projects || [])
    .map(
      (p) =>
        `<label class="chk"><input type="checkbox" name="project_ids" value="${escapeHtml(p.id)}" checked /> <span><strong>${escapeHtml(p.name)}</strong> <small>(${escapeHtml(p.teamName)})</small></span></label>`
    )
    .join('\n');

  const botsHtml = (params.bots || [])
    .map(
      (b) =>
        `<label class="chk"><input type="checkbox" name="bot_ids" value="${escapeHtml(b.id)}" checked /> <span><strong>@${escapeHtml(b.handle)}</strong> <small>(${escapeHtml(b.displayName)})</small></span></label>`
    )
    .join('\n');

  const scopesHtml = MCP_OAUTH_SCOPES.map((s) => {
    const checked = requestedScopes.includes(s) ? 'checked' : '';
    return `<label class="chk"><input type="checkbox" name="scopes" value="${escapeHtml(s)}" ${checked} /> <span><code>${escapeHtml(s)}</code></span></label>`;
  }).join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>确认 GTeam MCP 授权</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; display:flex; align-items:center; justify-content:center; min-height:100vh; margin:0; padding:16px; }
  .card { background:#1e293b; border:1px solid #334155; border-radius:12px; padding:28px; width:100%; max-width:540px; }
  h1 { margin:0 0 6px; font-size:20px; }
  h2 { margin:16px 0 8px; font-size:14px; color:#93c5fd; }
  p { color:#94a3b8; font-size:13px; margin:0 0 12px; }
  .box { background:#0f172a; border:1px solid #334155; border-radius:8px; padding:10px 12px; max-height:160px; overflow:auto; }
  .chk { display:flex; align-items:center; gap:8px; padding:4px 0; font-size:13px; cursor:pointer; }
  .err { background:#7f1d1d; color:#fecaca; padding:10px 12px; border-radius:8px; font-size:13px; margin-bottom:12px; }
  .actions { display:flex; gap:10px; margin-top:20px; }
  button { flex:1; padding:11px; border:none; border-radius:8px; font-size:14px; font-weight:600; cursor:pointer; }
  .primary { background:#2563eb; color:#fff; }
  .secondary { background:#334155; color:#e2e8f0; }
</style>
</head>
<body>
  <form class="card" method="POST" action="/oauth/authorize">
    <h1>确认授权给 ${escapeHtml(params.clientName)}</h1>
    <p>当前账号：${escapeHtml(params.user.name)} (${escapeHtml(params.user.email)})。远程客户端仅能访问下方勾选的项目、Bot 和权限。</p>
    ${errorBanner}
    ${hiddenInputs}
    <input type="hidden" name="step" value="consent" />
    <input type="hidden" name="email" value="${escapeHtml(params.email || '')}" />
    <input type="hidden" name="password" value="${escapeHtml(params.password || '')}" />
    <h2>1. 授权项目组（至少选 1 个）</h2>
    <div class="box">${projectsHtml || '<p>暂无可授权项目组</p>'}</div>
    <h2>2. 授权个人 Bot（用于事件监听与 Bot 身份回复）</h2>
    <div class="box">${botsHtml || '<p>暂无个人 Bot 席位</p>'}</div>
    <h2>3. 授权权限范围（Scopes）</h2>
    <div class="box">${scopesHtml}</div>
    <div class="actions">
      <button type="submit" name="decision" value="deny" class="secondary">拒绝</button>
      <button type="submit" name="decision" value="approve" class="primary">同意并授权</button>
    </div>
  </form>
</body>
</html>`;
}

async function validateAuthorizeParams(params: Record<string, unknown>) {
  const clientId = String(params.client_id || '').trim();
  const redirectUri = String(params.redirect_uri || '').trim();
  const responseType = String(params.response_type || '').trim();
  const codeChallenge = String(params.code_challenge || '').trim();
  const codeChallengeMethod = String(params.code_challenge_method || 'S256').trim();
  const state = String(params.state || '').trim();
  const scope = String(params.scope || 'mcp:read mcp:events').trim();
  const resource = String(params.resource || '').trim();

  if (!clientId || !redirectUri) {
    return { ok: false as const, error: 'invalid_request', description: 'client_id and redirect_uri are required' };
  }
  if (responseType !== 'code') {
    return { ok: false as const, error: 'unsupported_response_type', description: 'Only response_type=code is supported' };
  }
  if (!codeChallenge || codeChallengeMethod !== 'S256') {
    return { ok: false as const, error: 'invalid_request', description: 'PKCE S256 code_challenge is required' };
  }

  const clientRes = await query(
    `SELECT client_id, client_name, redirect_uris FROM mcp_oauth_clients WHERE client_id = $1`,
    [clientId]
  );
  const client = clientRes?.rows?.[0];
  if (!client) {
    return { ok: false as const, error: 'invalid_client', description: 'Unknown OAuth client_id' };
  }
  const allowedRedirects = parseJsonArray(client.redirect_uris);
  if (!allowedRedirects.includes(redirectUri)) {
    return { ok: false as const, error: 'invalid_redirect_uri', description: 'redirect_uri is not registered for this client' };
  }

  return {
    ok: true as const,
    client: {
      clientId: String(client.client_id),
      clientName: String(client.client_name)
    },
    redirectUri,
    codeChallenge,
    codeChallengeMethod,
    state,
    scope,
    resource
  };
}

// 4. GET /oauth/authorize — render login/consent UI
router.get('/oauth/authorize', async (req: Request, res: Response) => {
  const checked = await validateAuthorizeParams(req.query as Record<string, unknown>);
  if (!checked.ok) {
    res.status(400).json({ error: checked.error, error_description: checked.description });
    return;
  }

  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'"
  );
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(
    renderAuthorizeHtml({
      clientName: checked.client.clientName,
      clientId: checked.client.clientId,
      redirectUri: checked.redirectUri,
      state: checked.state,
      scope: checked.scope,
      resource: checked.resource,
      codeChallenge: checked.codeChallenge,
      codeChallengeMethod: checked.codeChallengeMethod
    })
  );
});

// 5. POST /oauth/authorize — process login or consent approval
router.post(
  '/oauth/authorize',
  oauthRateLimiter,
  express.urlencoded({ extended: false }),
  async (req: Request, res: Response) => {
    const wantsJson = String(req.headers.accept || '').includes('application/json') &&
      req.is('application/json');
    const checked = await validateAuthorizeParams(req.body || {});
    if (!checked.ok) {
      res.status(400).json({ error: checked.error, error_description: checked.description });
      return;
    }

    const user = await resolveUserFromRequest(req);
    if (!user) {
      if (wantsJson) {
        res.status(401).json({ error: 'access_denied', error_description: 'Invalid GTeam credentials' });
        return;
      }
      res.status(401).setHeader('Content-Type', 'text/html; charset=utf-8').send(
        renderAuthorizeHtml({
          clientName: checked.client.clientName,
          clientId: checked.client.clientId,
          redirectUri: checked.redirectUri,
          state: checked.state,
          scope: checked.scope,
          resource: checked.resource,
          codeChallenge: checked.codeChallenge,
          codeChallengeMethod: checked.codeChallengeMethod,
          email: String(req.body?.email || ''),
          error: '邮箱或密码错误，请重试'
        })
      );
      return;
    }

    const step = String(req.body?.step || (wantsJson ? 'consent' : 'login'));
    const resources = await loadUserAuthorizableResources(user.id);

    if (step === 'login' && !wantsJson) {
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(
        renderAuthorizeHtml({
          clientName: checked.client.clientName,
          clientId: checked.client.clientId,
          redirectUri: checked.redirectUri,
          state: checked.state,
          scope: checked.scope,
          resource: checked.resource,
          codeChallenge: checked.codeChallenge,
          codeChallengeMethod: checked.codeChallengeMethod,
          user,
          projects: resources.projects,
          bots: resources.bots,
          email: String(req.body?.email || ''),
          password: String(req.body?.password || '')
        })
      );
      return;
    }

    const decision = String(req.body?.decision || 'approve');
    if (decision === 'deny') {
      const redirect = new URL(checked.redirectUri);
      redirect.searchParams.set('error', 'access_denied');
      if (checked.state) redirect.searchParams.set('state', checked.state);
      if (wantsJson) {
        res.json({ redirectUrl: redirect.toString(), error: 'access_denied' });
      } else {
        res.redirect(302, redirect.toString());
      }
      return;
    }

    // Validate selected projects, bots, and scopes strictly against DB ownership
    const toList = (v: unknown): string[] =>
      Array.isArray(v) ? v.map(String) : typeof v === 'string' && v.trim() ? [v.trim()] : [];

    const requestedProjectIds = toList(req.body?.project_ids ?? req.body?.projectIds).filter(isUuid);
    const requestedBotIds = toList(req.body?.bot_ids ?? req.body?.botIds).filter(isUuid);
    const requestedScopesRaw = toList(req.body?.scopes);
    const grantedScopes = (
      requestedScopesRaw.length > 0
        ? requestedScopesRaw.filter((s) => MCP_OAUTH_SCOPE_SET.has(s))
        : parseRequestedScopes(checked.scope)
    );

    const allowedProjectSet = new Set(resources.projects.map((p) => p.id));
    const grantedProjectIds = Array.from(new Set(requestedProjectIds.filter((id) => allowedProjectSet.has(id))));
    if (grantedProjectIds.length === 0) {
      if (wantsJson) {
        res.status(400).json({ error: 'invalid_scope', error_description: 'At least one authorized project_id is required' });
        return;
      }
      res.status(400).setHeader('Content-Type', 'text/html; charset=utf-8').send(
        renderAuthorizeHtml({
          clientName: checked.client.clientName,
          clientId: checked.client.clientId,
          redirectUri: checked.redirectUri,
          state: checked.state,
          scope: checked.scope,
          resource: checked.resource,
          codeChallenge: checked.codeChallenge,
          codeChallengeMethod: checked.codeChallengeMethod,
          user,
          projects: resources.projects,
          bots: resources.bots,
          email: String(req.body?.email || ''),
          password: String(req.body?.password || ''),
          error: '请至少选择一个您有权限访问的项目组'
        })
      );
      return;
    }

    const grantedProjectSet = new Set(grantedProjectIds);
    const allowedBotSet = new Set(
      resources.bots.filter((b) => grantedProjectSet.has(b.projectId)).map((b) => b.id)
    );
    const grantedBotIds = Array.from(new Set(requestedBotIds.filter((id) => allowedBotSet.has(id))));

    const primaryProject = resources.projects.find((p) => p.id === grantedProjectIds[0]);
    const code = generateOpaqueToken('gteam_code');
    const codeHash = sha256Hex(code);
    const expiresAt = new Date(Date.now() + AUTH_CODE_TTL_MS);

    await query(
      `INSERT INTO mcp_oauth_codes (
         code_hash, client_id, user_id, team_id, redirect_uri, resource,
         scopes, project_ids, bot_ids, code_challenge, code_challenge_method, expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11, $12)`,
      [
        codeHash,
        checked.client.clientId,
        user.id,
        primaryProject?.teamId ?? null,
        checked.redirectUri,
        checked.resource || null,
        JSON.stringify(grantedScopes),
        JSON.stringify(grantedProjectIds),
        JSON.stringify(grantedBotIds),
        checked.codeChallenge,
        checked.codeChallengeMethod,
        expiresAt
      ]
    );

    const redirect = new URL(checked.redirectUri);
    redirect.searchParams.set('code', code);
    if (checked.state) redirect.searchParams.set('state', checked.state);

    if (wantsJson) {
      res.json({
        redirectUrl: redirect.toString(),
        code,
        state: checked.state || null,
        scopes: grantedScopes,
        projectIds: grantedProjectIds,
        botIds: grantedBotIds
      });
    } else {
      res.redirect(302, redirect.toString());
    }
  }
);

// 6. POST /oauth/token — authorization_code & refresh_token grants
router.post(
  '/oauth/token',
  oauthRateLimiter,
  express.urlencoded({ extended: false }),
  async (req: Request, res: Response) => {
    try {
      const grantType = String(req.body?.grant_type || '').trim();
      const { clientId, clientSecret } = extractClientAuth(req);
      if (!clientId) {
        res.status(400).json({ error: 'invalid_request', error_description: 'client_id is required' });
        return;
      }

      const clientRes = await query(
        `SELECT * FROM mcp_oauth_clients WHERE client_id = $1`,
        [clientId]
      );
      const client = clientRes?.rows?.[0];
      if (!client) {
        res.status(401).json({ error: 'invalid_client', error_description: 'Unknown client' });
        return;
      }
      if (client.token_endpoint_auth_method !== 'none') {
        if (!clientSecret || sha256Hex(clientSecret) !== client.client_secret_hash) {
          res.status(401).json({ error: 'invalid_client', error_description: 'Invalid client credentials' });
          return;
        }
      }

      if (grantType === 'authorization_code') {
        const code = String(req.body?.code || '').trim();
        const redirectUri = String(req.body?.redirect_uri || '').trim();
        const codeVerifier = String(req.body?.code_verifier || '').trim();
        if (!code || !redirectUri || !codeVerifier) {
          res.status(400).json({
            error: 'invalid_request',
            error_description: 'code, redirect_uri, and code_verifier are required'
          });
          return;
        }

        const codeHash = sha256Hex(code);
        const codeRes = await query(
          `SELECT * FROM mcp_oauth_codes WHERE code_hash = $1`,
          [codeHash]
        );
        const codeRow = codeRes?.rows?.[0];
        if (
          !codeRow ||
          codeRow.consumed_at ||
          String(codeRow.client_id) !== clientId ||
          String(codeRow.redirect_uri) !== redirectUri ||
          new Date(codeRow.expires_at).getTime() <= Date.now()
        ) {
          res.status(400).json({
            error: 'invalid_grant',
            error_description: 'Authorization code is invalid, expired, or already used'
          });
          return;
        }

        if (!verifyPkceS256(codeVerifier, String(codeRow.code_challenge))) {
          res.status(400).json({
            error: 'invalid_grant',
            error_description: 'PKCE code_verifier verification failed'
          });
          return;
        }

        // Mark code consumed (single-use)
        await query(
          `UPDATE mcp_oauth_codes SET consumed_at = CURRENT_TIMESTAMP WHERE code_hash = $1`,
          [codeHash]
        );

        const accessToken = generateOpaqueToken('gteam_at');
        const refreshToken = generateOpaqueToken('gteam_rt');
        const expiresAt = new Date(Date.now() + ACCESS_TOKEN_TTL_MS);
        const refreshExpiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);
        const scopes = parseJsonArray(codeRow.scopes);

        await query(
          `INSERT INTO mcp_oauth_tokens (
             token_hash, refresh_token_hash, client_id, user_id, team_id, resource,
             scopes, project_ids, bot_ids, expires_at, refresh_expires_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11)`,
          [
            sha256Hex(accessToken),
            sha256Hex(refreshToken),
            clientId,
            codeRow.user_id,
            codeRow.team_id ?? null,
            codeRow.resource ?? null,
            JSON.stringify(scopes),
            JSON.stringify(parseJsonArray(codeRow.project_ids)),
            JSON.stringify(parseJsonArray(codeRow.bot_ids)),
            expiresAt,
            refreshExpiresAt
          ]
        );

        res.setHeader('Cache-Control', 'no-store');
        res.json({
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
          refresh_token: refreshToken,
          scope: scopes.join(' ')
        });
        return;
      }

      if (grantType === 'refresh_token') {
        const refreshToken = String(req.body?.refresh_token || '').trim();
        if (!refreshToken) {
          res.status(400).json({ error: 'invalid_request', error_description: 'refresh_token is required' });
          return;
        }
        const rtHash = sha256Hex(refreshToken);
        const tokRes = await query(
          `SELECT t.*, u.token_valid_after
           FROM mcp_oauth_tokens t
           JOIN users u ON u.id = t.user_id
           WHERE t.refresh_token_hash = $1`,
          [rtHash]
        );
        const tok = tokRes?.rows?.[0];
        if (
          !tok ||
          tok.revoked_at ||
          String(tok.client_id) !== clientId ||
          !tok.refresh_expires_at ||
          new Date(tok.refresh_expires_at).getTime() <= Date.now()
        ) {
          res.status(400).json({
            error: 'invalid_grant',
            error_description: 'Refresh token is invalid, expired, or revoked'
          });
          return;
        }

        if (tok.token_valid_after && tok.created_at) {
          if (new Date(tok.created_at).getTime() < new Date(tok.token_valid_after).getTime()) {
            res.status(400).json({ error: 'invalid_grant', error_description: 'Session invalidated by password reset' });
            return;
          }
        }

        // Revoke old token & issue rotated pair
        await query(
          `UPDATE mcp_oauth_tokens SET revoked_at = CURRENT_TIMESTAMP WHERE id = $1`,
          [tok.id]
        );

        const newAccess = generateOpaqueToken('gteam_at');
        const newRefresh = generateOpaqueToken('gteam_rt');
        const expiresAt = new Date(Date.now() + ACCESS_TOKEN_TTL_MS);
        const refreshExpiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);
        const scopes = parseJsonArray(tok.scopes);

        await query(
          `INSERT INTO mcp_oauth_tokens (
             token_hash, refresh_token_hash, client_id, user_id, team_id, resource,
             scopes, project_ids, bot_ids, expires_at, refresh_expires_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11)`,
          [
            sha256Hex(newAccess),
            sha256Hex(newRefresh),
            clientId,
            tok.user_id,
            tok.team_id ?? null,
            tok.resource ?? null,
            JSON.stringify(scopes),
            JSON.stringify(parseJsonArray(tok.project_ids)),
            JSON.stringify(parseJsonArray(tok.bot_ids)),
            expiresAt,
            refreshExpiresAt
          ]
        );

        res.setHeader('Cache-Control', 'no-store');
        res.json({
          access_token: newAccess,
          token_type: 'Bearer',
          expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
          refresh_token: newRefresh,
          scope: scopes.join(' ')
        });
        return;
      }

      res.status(400).json({
        error: 'unsupported_grant_type',
        error_description: 'Supported grant types: authorization_code, refresh_token'
      });
    } catch (err) {
      console.error('OAuth token 签发失败:', err);
      res.status(500).json({ error: 'server_error', error_description: 'Token issuance failed' });
    }
  }
);

// 7. POST /oauth/revoke (RFC 7009)
router.post(
  '/oauth/revoke',
  oauthRateLimiter,
  express.urlencoded({ extended: false }),
  async (req: Request, res: Response) => {
    const token = String(req.body?.token || '').trim();
    if (token) {
      const hash = sha256Hex(token);
      await query(
        `UPDATE mcp_oauth_tokens
         SET revoked_at = CURRENT_TIMESTAMP
         WHERE (token_hash = $1 OR refresh_token_hash = $1) AND revoked_at IS NULL`,
        [hash]
      ).catch(() => {});
    }
    res.status(200).json({ revoked: true });
  }
);

export default router;
