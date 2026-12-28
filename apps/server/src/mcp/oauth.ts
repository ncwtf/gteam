import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { query } from '../db';
import { isUuid } from '../http';
import { getPublicSettings } from '../settings';

export const MCP_OAUTH_SCOPES = [
  'mcp:read',
  'mcp:docs:write',
  'mcp:chat:write',
  'mcp:tasks:write',
  'mcp:events'
] as const;

export type McpOAuthScope = (typeof MCP_OAUTH_SCOPES)[number];

export const MCP_OAUTH_SCOPE_SET = new Set<string>(MCP_OAUTH_SCOPES);

export const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const AUTH_CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes

export interface McpPrincipal {
  tokenId: string;
  clientId: string;
  userId: string;
  userEmail: string;
  userName: string;
  teamId: string | null;
  scopes: Set<string>;
  projectIds: Set<string>;
  botIds: Set<string>;
  resource: string | null;
}

export interface McpAuthenticatedRequest extends Request {
  mcpPrincipal?: McpPrincipal;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function generateOpaqueToken(prefix: string): string {
  return `${prefix}_${randomBytes(32).toString('base64url')}`;
}

export function verifyPkceS256(codeVerifier: string, expectedChallenge: string): boolean {
  if (!codeVerifier || !expectedChallenge) return false;
  if (codeVerifier.length < 43 || codeVerifier.length > 128) return false;
  const computed = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  const a = Buffer.from(computed, 'ascii');
  const b = Buffer.from(expectedChallenge, 'ascii');
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

export function parseRequestedScopes(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) {
    return ['mcp:read', 'mcp:events'];
  }
  const parts = raw
    .trim()
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => MCP_OAUTH_SCOPE_SET.has(s));
  return parts.length > 0 ? Array.from(new Set(parts)) : ['mcp:read'];
}

export function isValidRedirectUri(raw: unknown): boolean {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2048) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return false;
  }
  if (parsed.hash || parsed.username || parsed.password) return false;
  if (parsed.protocol === 'https:') return Boolean(parsed.hostname);
  if (
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
  ) {
    return true;
  }
  return false;
}

export async function resolvePublicBaseUrl(req?: Request): Promise<string> {
  const envUrl = (process.env.PUBLIC_BASE_URL || process.env.GTEAM_PUBLIC_URL || '').trim();
  if (envUrl) return envUrl.replace(/\/+$/, '');

  try {
    const pub = await getPublicSettings();
    const generalUrl = pub?.general?.publicBaseUrl;
    if (generalUrl && generalUrl.trim()) {
      return generalUrl.trim().replace(/\/+$/, '');
    }
  } catch {
    // Ignore DB fallback errors in tests
  }

  if (req) {
    const xfProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const proto = xfProto || req.protocol || 'http';
    const xfHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const host = xfHost || req.get('host') || 'localhost:3000';
    return `${proto}://${host}`.replace(/\/+$/, '');
  }

  return 'http://localhost:3000';
}

export function buildWwwAuthenticateHeader(baseUrl: string, error?: string, scope?: string): string {
  const parts = [
    `resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`
  ];
  if (error) parts.push(`error="${error}"`);
  if (scope) parts.push(`scope="${scope}"`);
  return `Bearer ${parts.join(', ')}`;
}

export function buildProtectedResourceMetadata(baseUrl: string) {
  return {
    resource: `${baseUrl}/mcp`,
    authorization_servers: [baseUrl],
    scopes_supported: [...MCP_OAUTH_SCOPES],
    bearer_methods_supported: ['header'],
    resource_documentation: `${baseUrl}/admin/`
  };
}

export function buildAuthorizationServerMetadata(baseUrl: string) {
  return {
    issuer: baseUrl,
    authorization_endpoint: `${baseUrl}/oauth/authorize`,
    token_endpoint: `${baseUrl}/oauth/token`,
    registration_endpoint: `${baseUrl}/oauth/register`,
    revocation_endpoint: `${baseUrl}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    scopes_supported: [...MCP_OAUTH_SCOPES]
  };
}

function parseJsonStringArray(val: unknown): string[] {
  if (Array.isArray(val)) return val.map((v) => String(v)).filter(Boolean);
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) return parsed.map((v) => String(v)).filter(Boolean);
    } catch {
      // ignore
    }
  }
  return [];
}

/**
 * Authenticates an OAuth 2.0 Bearer token for /mcp requests.
 * Verifies hash lookup, revocation, expiration, user existence, and password-reset token_valid_after.
 */
export async function verifyMcpAccessToken(rawToken: string): Promise<McpPrincipal | null> {
  if (!rawToken || rawToken.length < 16) return null;
  const tokenHash = sha256Hex(rawToken);
  const res = await query(
    `SELECT t.*, u.email AS user_email, u.name AS user_name, u.token_valid_after
     FROM mcp_oauth_tokens t
     JOIN users u ON u.id = t.user_id
     WHERE t.token_hash = $1`,
    [tokenHash]
  );
  const row = res?.rows?.[0];
  if (!row) return null;
  if (row.revoked_at) return null;

  const now = Date.now();
  const expiresAt = row.expires_at ? new Date(row.expires_at).getTime() : 0;
  if (!expiresAt || expiresAt <= now) return null;

  if (row.token_valid_after && row.created_at) {
    const validAfterMs = new Date(row.token_valid_after).getTime();
    const createdAtMs = new Date(row.created_at).getTime();
    if (Number.isFinite(validAfterMs) && Number.isFinite(createdAtMs) && createdAtMs < validAfterMs) {
      return null;
    }
  }

  // Non-blocking last_used_at update
  void query(
    `UPDATE mcp_oauth_tokens SET last_used_at = CURRENT_TIMESTAMP WHERE id = $1`,
    [row.id]
  ).catch(() => {});

  return {
    tokenId: String(row.id),
    clientId: String(row.client_id),
    userId: String(row.user_id),
    userEmail: String(row.user_email ?? ''),
    userName: String(row.user_name ?? ''),
    teamId: row.team_id ? String(row.team_id) : null,
    scopes: new Set(parseJsonStringArray(row.scopes)),
    projectIds: new Set(parseJsonStringArray(row.project_ids).filter(isUuid)),
    botIds: new Set(parseJsonStringArray(row.bot_ids).filter(isUuid)),
    resource: row.resource ? String(row.resource) : null
  };
}

export async function authenticateMcpBearerMiddleware(
  req: McpAuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const baseUrl = await resolvePublicBaseUrl(req);
  const authHeader = String(req.headers.authorization || '').trim();
  if (!authHeader.toLowerCase().startsWith('bearer ')) {
    res.setHeader(
      'WWW-Authenticate',
      buildWwwAuthenticateHeader(baseUrl, undefined, 'mcp:read mcp:events')
    );
    res.status(401).json({
      error: 'unauthorized',
      error_description: 'Missing Bearer access token for remote MCP'
    });
    return;
  }

  const rawToken = authHeader.slice(7).trim();
  try {
    const principal = await verifyMcpAccessToken(rawToken);
    if (!principal) {
      res.setHeader(
        'WWW-Authenticate',
        buildWwwAuthenticateHeader(baseUrl, 'invalid_token', 'mcp:read mcp:events')
      );
      res.status(401).json({
        error: 'invalid_token',
        error_description: 'Access token is invalid, expired, or revoked'
      });
      return;
    }
    req.mcpPrincipal = principal;
    next();
  } catch {
    res.status(500).json({ error: 'server_error', error_description: 'Authentication check failed' });
  }
}

export function principalHasScope(principal: McpPrincipal, requiredScope: McpOAuthScope): boolean {
  return principal.scopes.has(requiredScope);
}

export function principalCanAccessProject(principal: McpPrincipal, projectId: string): boolean {
  return isUuid(projectId) && principal.projectIds.has(projectId);
}

export function principalCanUseBot(principal: McpPrincipal, botId: string): boolean {
  return isUuid(botId) && principal.botIds.has(botId);
}
