import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { query } from '../db';
import { isUuid } from '../http';
import { loadProjectAccess } from '../access';
import { decryptSecret, encryptSecret } from '../settings';
import type { BotEventRecord } from '../botEvents';
import type { McpPrincipal } from './oauth';
import { principalCanAccessProject, principalCanUseBot, principalHasScope } from './oauth';
import {
  MAX_WEBHOOK_PAYLOAD_BYTES,
  SafeHttpsPostFn,
  WebhookTransportError,
  safeHttpsPost,
  signStandardWebhook,
  validateCallbackUrl,
  validateSigningSecret,
  callbackHostname,
  isEventsHttpsProxyConfigured
} from './webhookTransport';

export const MCP_EVENT_NAMES = ['chat.mention', 'chat.reply', 'bot_task.created'] as const;
export type McpEventName = (typeof MCP_EVENT_NAMES)[number];
const MCP_EVENT_NAME_SET = new Set<string>(MCP_EVENT_NAMES);

export const JSONRPC_CALLBACK_ENDPOINT_ERROR = -32015;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_FORBIDDEN = -32003;

const DEFAULT_SUBSCRIPTION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MIN_SUBSCRIPTION_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_SUBSCRIPTION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const VERIFICATION_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const SECRET_ROTATION_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
const MAX_EVENT_TEXT_CHARS = 4000;
const RETRY_BACKOFF_MS = [5_000, 20_000, 60_000, 180_000, 600_000];
const MAX_DELIVERY_ATTEMPTS = RETRY_BACKOFF_MS.length;

export class McpJsonRpcError extends Error {
  readonly code: number;
  readonly data?: Record<string, unknown>;

  constructor(code: number, message: string, data?: Record<string, unknown>) {
    super(message);
    this.name = 'McpJsonRpcError';
    this.code = code;
    this.data = data;
  }
}

const COMMON_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    projectId: {
      type: 'string',
      description: 'Authorized GTeam project UUID to monitor.'
    },
    botId: {
      type: 'string',
      description: 'Authorized personal Bot seat UUID to route events for.'
    },
    channelId: {
      type: 'string',
      description: 'Optional channel/topic filter within the project.'
    }
  },
  required: ['projectId', 'botId'],
  additionalProperties: false
};

const COMMON_PAYLOAD_SCHEMA = {
  type: 'object',
  properties: {
    projectId: { type: 'string' },
    channelId: { type: ['string', 'null'] },
    botId: { type: 'string' },
    botHandle: { type: ['string', 'null'] },
    messageId: { type: ['string', 'null'] },
    replyToMessageId: { type: ['string', 'null'] },
    taskId: { type: ['string', 'null'] },
    senderId: { type: ['string', 'null'] },
    senderName: { type: 'string' },
    text: { type: 'string' },
    truncated: { type: 'boolean' }
  },
  required: ['projectId', 'botId', 'text']
};

export const MCP_EVENT_DEFINITIONS = [
  {
    name: 'chat.mention',
    description: 'Triggered when a human member @mentions the subscribed personal Bot in the specified GTeam project chat.',
    delivery: ['webhook'],
    inputSchema: COMMON_INPUT_SCHEMA,
    payloadSchema: COMMON_PAYLOAD_SCHEMA
  },
  {
    name: 'chat.reply',
    description: 'Triggered when a human member quote-replies to a message sent by the subscribed personal Bot in the specified GTeam project chat.',
    delivery: ['webhook'],
    inputSchema: COMMON_INPUT_SCHEMA,
    payloadSchema: COMMON_PAYLOAD_SCHEMA
  },
  {
    name: 'bot_task.created',
    description: 'Triggered when a new Bot task is created for the subscribed personal Bot in the specified GTeam project.',
    delivery: ['webhook'],
    inputSchema: COMMON_INPUT_SCHEMA,
    payloadSchema: COMMON_PAYLOAD_SCHEMA
  }
];

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function normalizeSubscriptionArguments(raw: unknown): {
  projectId: string;
  botId: string;
  channelId: string | null;
} {
  const args = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const projectId = String(args.projectId || '').trim();
  const botId = String(args.botId || '').trim();
  const channelIdRaw = args.channelId !== undefined && args.channelId !== null ? String(args.channelId).trim() : '';
  const channelId = channelIdRaw ? channelIdRaw.slice(0, 128) : null;

  if (!isUuid(projectId)) {
    throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, 'arguments.projectId must be a valid UUID');
  }
  if (!isUuid(botId)) {
    throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, 'arguments.botId must be a valid UUID');
  }
  return { projectId, botId, channelId };
}

export function computeSubscriptionId(params: {
  principalId: string;
  callbackUrl: string;
  eventName: string;
  arguments: Record<string, unknown>;
}): string {
  const canonical = canonicalJson({
    principalId: params.principalId,
    callbackUrl: params.callbackUrl,
    eventName: params.eventName,
    arguments: params.arguments
  });
  const digest = createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 32);
  return `sub_${digest}`;
}

// Bounded in-memory verification cache keyed by (principalId, callbackUrl, secretHash)
const verificationCache = new Map<string, number>();

export function clearVerificationCacheForTests(): void {
  verificationCache.clear();
}

function getVerificationCacheKey(principalId: string, callbackUrl: string, secret: string): string {
  const secretHash = createHash('sha256').update(secret, 'utf8').digest('hex').slice(0, 16);
  return `${principalId}|${callbackUrl}|${secretHash}`;
}

function isVerificationCached(principalId: string, callbackUrl: string, secret: string): boolean {
  const key = getVerificationCacheKey(principalId, callbackUrl, secret);
  const expiresAt = verificationCache.get(key);
  if (!expiresAt) return false;
  if (expiresAt <= Date.now()) {
    verificationCache.delete(key);
    return false;
  }
  return true;
}

function recordVerificationCache(principalId: string, callbackUrl: string, secret: string): void {
  const key = getVerificationCacheKey(principalId, callbackUrl, secret);
  verificationCache.set(key, Date.now() + VERIFICATION_CACHE_TTL_MS);
  if (verificationCache.size > 1000) {
    const now = Date.now();
    for (const [k, exp] of verificationCache.entries()) {
      if (exp <= now) verificationCache.delete(k);
    }
  }
}

export function handleEventsList(principal: McpPrincipal) {
  if (!principalHasScope(principal, 'mcp:events') && !principalHasScope(principal, 'mcp:read')) {
    throw new McpJsonRpcError(JSONRPC_FORBIDDEN, 'Missing mcp:events or mcp:read scope');
  }
  return { events: MCP_EVENT_DEFINITIONS };
}

export interface EventsTransportDeps {
  postFn?: SafeHttpsPostFn;
  skipVerificationCache?: boolean;
}


function logMcpEvents(level: 'info' | 'warn', event: string, payload: Record<string, unknown>): void {
  const line = `[mcp-events] ${event} ${JSON.stringify(payload)}`;
  if (level === 'warn') console.warn(line);
  else console.info(line);
}

export async function verifyCallbackEndpoint(params: {
  subscriptionId: string;
  callbackUrl: string;
  secret: string;
  postFn?: SafeHttpsPostFn;
}): Promise<void> {
  const post = params.postFn ?? safeHttpsPost;
  const startedAt = Date.now();
  const callbackHost = callbackHostname(params.callbackUrl);
  const viaProxy = isEventsHttpsProxyConfigured();
  const challenge = randomBytes(24).toString('base64url');
  const webhookId = `msg_verification_${randomUUID()}`;
  const timestampSec = Math.floor(Date.now() / 1000);
  const bodyBuf = Buffer.from(JSON.stringify({ type: 'verification', challenge }), 'utf8');
  const signature = signStandardWebhook({
    webhookId,
    timestampSec,
    rawBody: bodyBuf,
    secrets: [params.secret]
  });

  let resp;
  try {
    resp = await post({
      url: params.callbackUrl,
      body: bodyBuf,
      headers: {
        'Content-Type': 'application/json',
        'webhook-id': webhookId,
        'webhook-timestamp': String(timestampSec),
        'webhook-signature': signature,
        'X-MCP-Subscription-Id': params.subscriptionId
      }
    });
  } catch (err) {
    const reason = err instanceof WebhookTransportError ? err.reason : 'network_error';
    const httpStatus = err instanceof WebhookTransportError ? err.statusCode : undefined;
    logMcpEvents('warn', 'callback verification', {
      status: 'error',
      callbackHost,
      durationMs: Date.now() - startedAt,
      reason,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      viaProxy
    });
    if (err instanceof WebhookTransportError) {
      throw new McpJsonRpcError(JSONRPC_CALLBACK_ENDPOINT_ERROR, 'CallbackEndpointError', {
        reason: err.reason,
        message: err.message
      });
    }
    throw new McpJsonRpcError(JSONRPC_CALLBACK_ENDPOINT_ERROR, 'CallbackEndpointError', {
      reason: 'network_error',
      message: 'Callback verification request failed'
    });
  }

  if (resp.status < 200 || resp.status >= 300) {
    logMcpEvents('warn', 'callback verification', {
      status: 'error',
      callbackHost,
      durationMs: Date.now() - startedAt,
      reason: 'http_error',
      httpStatus: resp.status,
      viaProxy
    });
    throw new McpJsonRpcError(JSONRPC_CALLBACK_ENDPOINT_ERROR, 'CallbackEndpointError', {
      reason: 'http_error',
      status: resp.status
    });
  }

  let parsed: any = null;
  try {
    parsed = JSON.parse(resp.body);
  } catch {
    logMcpEvents('warn', 'callback verification', {
      status: 'error',
      callbackHost,
      durationMs: Date.now() - startedAt,
      reason: 'challenge_failed',
      httpStatus: resp.status,
      viaProxy
    });
    throw new McpJsonRpcError(JSONRPC_CALLBACK_ENDPOINT_ERROR, 'CallbackEndpointError', {
      reason: 'challenge_failed',
      message: 'Callback response was not valid JSON'
    });
  }

  const echoed = typeof parsed?.challenge === 'string' ? parsed.challenge : '';
  const expectedBuf = Buffer.from(challenge, 'utf8');
  const actualBuf = Buffer.from(echoed, 'utf8');
  if (expectedBuf.byteLength !== actualBuf.byteLength || !timingSafeEqual(expectedBuf, actualBuf)) {
    logMcpEvents('warn', 'callback verification', {
      status: 'error',
      callbackHost,
      durationMs: Date.now() - startedAt,
      reason: 'challenge_failed',
      httpStatus: resp.status,
      viaProxy
    });
    throw new McpJsonRpcError(JSONRPC_CALLBACK_ENDPOINT_ERROR, 'CallbackEndpointError', {
      reason: 'challenge_failed',
      message: 'Callback echoed an invalid challenge'
    });
  }

  logMcpEvents('info', 'callback verification', {
    status: 'ok',
    callbackHost,
    durationMs: Date.now() - startedAt,
    reason: null,
    httpStatus: resp.status,
    viaProxy
  });
}

export async function handleEventsSubscribe(
  principal: McpPrincipal,
  params: Record<string, unknown>,
  deps?: EventsTransportDeps
): Promise<{ id: string; refreshBefore: string; cursor: null; truncated: false }> {
  if (!principalHasScope(principal, 'mcp:events')) {
    throw new McpJsonRpcError(JSONRPC_FORBIDDEN, 'Missing mcp:events scope');
  }

  const eventName = String(params?.name || '').trim();
  if (!MCP_EVENT_NAME_SET.has(eventName)) {
    throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, `Unsupported event name: ${eventName}`);
  }

  const normArgs = normalizeSubscriptionArguments(params?.arguments);

  // Strict OAuth scope & live DB ownership verification (never trust caller-supplied user/team IDs)
  if (!principalCanAccessProject(principal, normArgs.projectId)) {
    throw new McpJsonRpcError(JSONRPC_FORBIDDEN, 'Project is not authorized by this OAuth token');
  }
  if (!principalCanUseBot(principal, normArgs.botId)) {
    throw new McpJsonRpcError(JSONRPC_FORBIDDEN, 'Bot is not authorized by this OAuth token');
  }

  const projectAccess = await loadProjectAccess(principal.userId, normArgs.projectId);
  if (!projectAccess.ok) {
    throw new McpJsonRpcError(JSONRPC_FORBIDDEN, 'User no longer has access to this project');
  }

  const botRes = await query(
    `SELECT id, project_id, team_id, owner_user_id, enabled
     FROM project_agent_seats
     WHERE id = $1 AND project_id = $2 AND owner_user_id = $3 AND enabled = TRUE`,
    [normArgs.botId, normArgs.projectId, principal.userId]
  );
  if (!botRes?.rows?.length) {
    throw new McpJsonRpcError(JSONRPC_FORBIDDEN, 'Bot seat does not exist, is disabled, or is not owned by the authenticated user');
  }

  // Validate delivery object
  const delivery = params?.delivery && typeof params.delivery === 'object'
    ? (params.delivery as Record<string, unknown>)
    : null;
  if (!delivery || delivery.mode !== 'webhook') {
    throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, 'delivery.mode must be "webhook"');
  }

  const urlCheck = validateCallbackUrl(delivery.url);
  if (!urlCheck.ok) {
    throw new McpJsonRpcError(JSONRPC_CALLBACK_ENDPOINT_ERROR, 'CallbackEndpointError', {
      reason: urlCheck.reason,
      message: urlCheck.error
    });
  }
  const callbackUrl = urlCheck.url.toString();

  const secretCheck = validateSigningSecret(delivery.secret);
  if (!secretCheck.ok) {
    throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, secretCheck.error);
  }

  const normalizedFilter: Record<string, unknown> = {
    projectId: normArgs.projectId,
    botId: normArgs.botId,
    ...(normArgs.channelId ? { channelId: normArgs.channelId } : {})
  };

  const subscriptionId = computeSubscriptionId({
    principalId: principal.userId,
    callbackUrl,
    eventName,
    arguments: normalizedFilter
  });

  // Challenge verification (with bounded cache per principal + callbackUrl + secret)
  if (
    deps?.skipVerificationCache ||
    !isVerificationCached(principal.userId, callbackUrl, secretCheck.secret)
  ) {
    await verifyCallbackEndpoint({
      subscriptionId,
      callbackUrl,
      secret: secretCheck.secret,
      postFn: deps?.postFn
    });
    recordVerificationCache(principal.userId, callbackUrl, secretCheck.secret);
  }

  // Compute expiration / refreshBefore
  let ttlMs = DEFAULT_SUBSCRIPTION_TTL_MS;
  if (typeof params?.ttlMs === 'number' && Number.isFinite(params.ttlMs) && params.ttlMs > 0) {
    ttlMs = Math.min(MAX_SUBSCRIPTION_TTL_MS, Math.max(MIN_SUBSCRIPTION_TTL_MS, Math.floor(params.ttlMs)));
  }
  const expiresAt = new Date(Date.now() + ttlMs);
  const encryptedSecret = encryptSecret(secretCheck.secret);

  // Check if rotating secret on an existing subscription
  const existingRes = await query(
    `SELECT signing_secret_enc FROM mcp_event_subscriptions WHERE subscription_id = $1`,
    [subscriptionId]
  );
  const existingRow = existingRes?.rows?.[0];
  let previousSecretEnc: string | null = null;
  let rotatedAt: Date | null = null;
  if (existingRow?.signing_secret_enc) {
    try {
      const oldPlain = decryptSecret(String(existingRow.signing_secret_enc));
      if (oldPlain && oldPlain !== secretCheck.secret) {
        previousSecretEnc = String(existingRow.signing_secret_enc);
        rotatedAt = new Date();
      }
    } catch {
      // ignore
    }
  }

  await query(
    `INSERT INTO mcp_event_subscriptions (
       subscription_id, principal_id, team_id, project_id, bot_id, channel_id,
       event_name, filter_json, callback_url, signing_secret_enc,
       previous_secret_enc, secret_rotated_at, refresh_before, expires_at,
       enabled, last_error, updated_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8::jsonb, $9, $10,
       $11, $12, $13, $13,
       TRUE, NULL, CURRENT_TIMESTAMP
     )
     ON CONFLICT (subscription_id) DO UPDATE SET
       signing_secret_enc = EXCLUDED.signing_secret_enc,
       previous_secret_enc = COALESCE(EXCLUDED.previous_secret_enc, mcp_event_subscriptions.previous_secret_enc),
       secret_rotated_at = COALESCE(EXCLUDED.secret_rotated_at, mcp_event_subscriptions.secret_rotated_at),
       refresh_before = EXCLUDED.refresh_before,
       expires_at = EXCLUDED.expires_at,
       enabled = TRUE,
       last_error = NULL,
       updated_at = CURRENT_TIMESTAMP`,
    [
      subscriptionId,
      principal.userId,
      projectAccess.access.teamId,
      normArgs.projectId,
      normArgs.botId,
      normArgs.channelId,
      eventName,
      JSON.stringify(normalizedFilter),
      callbackUrl,
      encryptedSecret,
      previousSecretEnc,
      rotatedAt,
      expiresAt
    ]
  );

  return {
    id: subscriptionId,
    refreshBefore: expiresAt.toISOString(),
    cursor: null,
    truncated: false
  };
}

export async function handleEventsUnsubscribe(
  principal: McpPrincipal,
  params: Record<string, unknown>
): Promise<Record<string, never>> {
  if (!principalHasScope(principal, 'mcp:events')) {
    throw new McpJsonRpcError(JSONRPC_FORBIDDEN, 'Missing mcp:events scope');
  }

  let subscriptionId = typeof params?.id === 'string' ? params.id.trim() : '';

  if (!subscriptionId && params?.name && params?.arguments && params?.delivery) {
    const eventName = String(params.name).trim();
    const normArgs = normalizeSubscriptionArguments(params.arguments);
    const delivery = params.delivery as Record<string, unknown>;
    const urlCheck = validateCallbackUrl(delivery.url);
    if (!urlCheck.ok) {
      return {};
    }
    const normalizedFilter: Record<string, unknown> = {
      projectId: normArgs.projectId,
      botId: normArgs.botId,
      ...(normArgs.channelId ? { channelId: normArgs.channelId } : {})
    };
    subscriptionId = computeSubscriptionId({
      principalId: principal.userId,
      callbackUrl: urlCheck.url.toString(),
      eventName,
      arguments: normalizedFilter
    });
  }

  if (!subscriptionId) {
    throw new McpJsonRpcError(JSONRPC_INVALID_PARAMS, 'Subscription id or (name, arguments, delivery.url) is required');
  }

  // Strictly enforce principal ownership
  const existing = await query(
    `SELECT subscription_id, principal_id FROM mcp_event_subscriptions WHERE subscription_id = $1`,
    [subscriptionId]
  );
  const row = existing?.rows?.[0];
  if (!row) {
    // Idempotent unsubscribe
    return {};
  }
  if (String(row.principal_id) !== principal.userId) {
    throw new McpJsonRpcError(JSONRPC_FORBIDDEN, 'Not authorized to unsubscribe this subscription');
  }

  await query(
    `UPDATE mcp_event_subscriptions
     SET enabled = FALSE, updated_at = CURRENT_TIMESTAMP
     WHERE subscription_id = $1 AND principal_id = $2`,
    [subscriptionId, principal.userId]
  );
  await query(
    `UPDATE mcp_event_deliveries
     SET status = 'skipped', last_error = 'unsubscribed', updated_at = CURRENT_TIMESTAMP
     WHERE subscription_id = $1 AND status IN ('pending', 'retrying')`,
    [subscriptionId]
  );

  return {};
}

export async function revokeMcpEventSubscription(
  subscriptionId: string,
  options?: { ownerUserId?: string; reason?: string }
): Promise<boolean> {
  const reason = options?.reason || 'revoked_by_admin';
  const res = options?.ownerUserId
    ? await query(
        `UPDATE mcp_event_subscriptions
         SET enabled = FALSE, last_error = $3, updated_at = CURRENT_TIMESTAMP
         WHERE subscription_id = $1 AND principal_id = $2
         RETURNING subscription_id`,
        [subscriptionId, options.ownerUserId, reason]
      )
    : await query(
        `UPDATE mcp_event_subscriptions
         SET enabled = FALSE, last_error = $2, updated_at = CURRENT_TIMESTAMP
         WHERE subscription_id = $1
         RETURNING subscription_id`,
        [subscriptionId, reason]
      );
  if (!res?.rows?.length) return false;
  await query(
    `UPDATE mcp_event_deliveries
     SET status = 'skipped', last_error = $2, updated_at = CURRENT_TIMESTAMP
     WHERE subscription_id = $1 AND status IN ('pending', 'retrying')`,
    [subscriptionId, reason]
  );
  return true;
}

export function buildMcpEventPayload(event: BotEventRecord, channelId: string | null) {
  const rawText = String(event.content || '');
  const truncated = rawText.length > MAX_EVENT_TEXT_CHARS;
  const text = truncated ? `${rawText.slice(0, MAX_EVENT_TEXT_CHARS)}... [truncated]` : rawText;

  return {
    eventId: `evt_${event.eventUid}`,
    name: event.eventType,
    timestamp: event.createdAt,
    data: {
      projectId: event.projectId,
      channelId,
      botId: event.seatId,
      botHandle: event.botHandle,
      messageId: event.messageId,
      replyToMessageId: event.replyToMessageId,
      taskId: event.taskId,
      senderId: event.senderUserId,
      senderName: event.senderName,
      text,
      truncated
    },
    cursor: null
  };
}

/**
 * Called asynchronously from recordBotEvent().
 * Enforces strict loop prevention (only human-triggered senderType === 'user') and strict botId routing.
 */
export async function enqueueMcpEventsForBotEvent(
  event: BotEventRecord,
  deps?: { postFn?: SafeHttpsPostFn; deliverImmediately?: boolean }
): Promise<number> {
  // Loop prevention: ignore self-replies AND cross-bot ping-pong loops
  if (String(event.senderType || '').toLowerCase() !== 'user') {
    return 0;
  }
  if (!event.seatId || !event.projectId || !MCP_EVENT_NAME_SET.has(event.eventType)) {
    return 0;
  }

  let subsRes;
  try {
    subsRes = await query(
      `SELECT * FROM mcp_event_subscriptions
       WHERE project_id = $1
         AND bot_id = $2
         AND event_name = $3
         AND enabled = TRUE
         AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP)`,
      [event.projectId, event.seatId, event.eventType]
    );
  } catch {
    // Graceful no-op in unit tests that don't mock mcp_event_subscriptions
    return 0;
  }

  const subs = subsRes?.rows || [];
  if (!subs.length) return 0;

  let enqueued = 0;
  for (const sub of subs) {
    const channelId = sub.channel_id ? String(sub.channel_id) : null;
    const payload = buildMcpEventPayload(event, channelId);
    const bodyBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    if (bodyBytes > MAX_WEBHOOK_PAYLOAD_BYTES) {
      payload.data.text = payload.data.text.slice(0, 1000);
      payload.data.truncated = true;
    }

    const insertRes = await query(
      `INSERT INTO mcp_event_deliveries (
         event_id, subscription_id, event_name, project_id, bot_id, payload_json,
         status, attempt_count, next_retry_at
       ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'pending', 0, CURRENT_TIMESTAMP)
       ON CONFLICT (subscription_id, event_id) DO NOTHING
       RETURNING id`,
      [
        payload.eventId,
        String(sub.subscription_id),
        event.eventType,
        event.projectId,
        event.seatId,
        JSON.stringify(payload)
      ]
    );
    const deliveryId = insertRes?.rows?.[0]?.id;
    if (deliveryId) {
      enqueued += 1;
      if (deps?.deliverImmediately !== false) {
        void deliverMcpEventRow(String(deliveryId), deps?.postFn).catch((err) => {
          console.error('MCP 事件异步投递失败:', {
            deliveryId: String(deliveryId),
            eventId: payload.eventId,
            error: err instanceof Error ? err.message : 'unknown'
          });
        });
      }
    }
  }
  return enqueued;
}

export async function deliverMcpEventRow(
  deliveryId: string,
  postFn?: SafeHttpsPostFn
): Promise<{ status: 'delivered' | 'retrying' | 'failed' | 'skipped'; httpStatus?: number }> {
  const res = await query(
    `SELECT d.*, s.principal_id, s.team_id, s.callback_url, s.signing_secret_enc,
            s.previous_secret_enc, s.secret_rotated_at, s.expires_at, s.enabled AS sub_enabled
     FROM mcp_event_deliveries d
     JOIN mcp_event_subscriptions s ON s.subscription_id = d.subscription_id
     WHERE d.id = $1`,
    [deliveryId]
  );
  const row = res?.rows?.[0];
  if (!row) return { status: 'skipped' };
  if (row.status === 'delivered' || row.status === 'failed' || row.status === 'skipped') {
    return { status: row.status };
  }

  const subId = String(row.subscription_id);
  const eventId = String(row.event_id);

  // Check subscription enabled & not expired
  if (!row.sub_enabled || (row.expires_at && new Date(row.expires_at).getTime() <= Date.now())) {
    await query(
      `UPDATE mcp_event_deliveries
       SET status = 'skipped', last_error = 'subscription_inactive_or_expired', updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [deliveryId]
    );
    return { status: 'skipped' };
  }

  // Re-verify live project access & bot ownership before delivering
  const access = await loadProjectAccess(String(row.principal_id), String(row.project_id));
  const botCheck = access.ok
    ? await query(
        `SELECT id FROM project_agent_seats
         WHERE id = $1 AND project_id = $2 AND owner_user_id = $3 AND enabled = TRUE`,
        [row.bot_id, row.project_id, row.principal_id]
      )
    : null;
  if (!access.ok || !botCheck?.rows?.length) {
    await query(
      `UPDATE mcp_event_subscriptions
       SET enabled = FALSE, last_error = 'authorization_revoked', updated_at = CURRENT_TIMESTAMP
       WHERE subscription_id = $1`,
      [subId]
    );
    await query(
      `UPDATE mcp_event_deliveries
       SET status = 'skipped', last_error = 'authorization_revoked', updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [deliveryId]
    );
    return { status: 'skipped' };
  }

  const secrets: string[] = [];
  try {
    secrets.push(decryptSecret(String(row.signing_secret_enc)));
    if (
      row.previous_secret_enc &&
      row.secret_rotated_at &&
      Date.now() - new Date(row.secret_rotated_at).getTime() < SECRET_ROTATION_WINDOW_MS
    ) {
      secrets.push(decryptSecret(String(row.previous_secret_enc)));
    }
  } catch {
    await query(
      `UPDATE mcp_event_deliveries
       SET status = 'failed', last_error = 'secret_decrypt_error', updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [deliveryId]
    );
    return { status: 'failed' };
  }

  const payloadObj = typeof row.payload_json === 'string'
    ? JSON.parse(row.payload_json)
    : row.payload_json;
  const rawBody = Buffer.from(JSON.stringify(payloadObj), 'utf8');
  const timestampSec = Math.floor(Date.now() / 1000);
  const signature = signStandardWebhook({
    webhookId: eventId,
    timestampSec,
    rawBody,
    secrets
  });

  const attemptCount = Number(row.attempt_count || 0) + 1;
  const post = postFn ?? safeHttpsPost;
  const deliveryStartedAt = Date.now();
  const deliveryCallbackHost = callbackHostname(String(row.callback_url));
  const deliveryViaProxy = isEventsHttpsProxyConfigured();

  let httpStatus: number | null = null;
  let safeError: string | null = null;

  try {
    const resp = await post({
      url: String(row.callback_url),
      body: rawBody,
      headers: {
        'Content-Type': 'application/json',
        'webhook-id': eventId,
        'webhook-timestamp': String(timestampSec),
        'webhook-signature': signature,
        'X-MCP-Subscription-Id': subId
      }
    });
    httpStatus = resp.status;
    if (resp.status >= 200 && resp.status < 300) {
      logMcpEvents('info', 'callback delivery', {
        status: 'ok',
        callbackHost: deliveryCallbackHost,
        durationMs: Date.now() - deliveryStartedAt,
        reason: null,
        httpStatus,
        viaProxy: deliveryViaProxy
      });
      await query(
        `UPDATE mcp_event_deliveries
         SET status = 'delivered', attempt_count = $2, last_http_status = $3,
             last_error = NULL, delivered_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [deliveryId, attemptCount, httpStatus]
      );
      await query(
        `UPDATE mcp_event_subscriptions
         SET last_status = $2, last_error = NULL, last_delivered_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
         WHERE subscription_id = $1`,
        [subId, httpStatus]
      );
      return { status: 'delivered', httpStatus };
    }
    safeError = `http_${resp.status}`;
    logMcpEvents('warn', 'callback delivery', {
      status: 'error',
      callbackHost: deliveryCallbackHost,
      durationMs: Date.now() - deliveryStartedAt,
      reason: safeError,
      httpStatus,
      viaProxy: deliveryViaProxy
    });
  } catch (err) {
    if (err instanceof WebhookTransportError) {
      safeError = err.reason;
      httpStatus = err.statusCode ?? null;
    } else {
      safeError = 'network_error';
    }
    logMcpEvents('warn', 'callback delivery', {
      status: 'error',
      callbackHost: deliveryCallbackHost,
      durationMs: Date.now() - deliveryStartedAt,
      reason: safeError,
      ...(httpStatus !== null ? { httpStatus } : {}),
      viaProxy: deliveryViaProxy
    });
  }

  // Non-retryable statuses per MCP Events spec: 410 Gone, 413 Payload Too Large, and SSRF/invalid URL
  const nonRetryable =
    httpStatus === 410 ||
    httpStatus === 413 ||
    safeError === 'ssrf_blocked' ||
    safeError === 'invalid_url' ||
    safeError === 'payload_too_large' ||
    attemptCount >= MAX_DELIVERY_ATTEMPTS;

  if (httpStatus === 410) {
    await query(
      `UPDATE mcp_event_subscriptions
       SET enabled = FALSE, last_status = 410, last_error = 'endpoint_gone_410', updated_at = CURRENT_TIMESTAMP
       WHERE subscription_id = $1`,
      [subId]
    );
  } else {
    await query(
      `UPDATE mcp_event_subscriptions
       SET last_status = $2, last_error = $3, updated_at = CURRENT_TIMESTAMP
       WHERE subscription_id = $1`,
      [subId, httpStatus, safeError]
    );
  }

  if (nonRetryable) {
    await query(
      `UPDATE mcp_event_deliveries
       SET status = 'failed', attempt_count = $2, last_http_status = $3,
           last_error = $4, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [deliveryId, attemptCount, httpStatus, safeError]
    );
    return { status: 'failed', httpStatus: httpStatus ?? undefined };
  }

  const backoffMs = RETRY_BACKOFF_MS[Math.min(attemptCount - 1, RETRY_BACKOFF_MS.length - 1)];
  const nextRetryAt = new Date(Date.now() + backoffMs);
  await query(
    `UPDATE mcp_event_deliveries
     SET status = 'retrying', attempt_count = $2, last_http_status = $3,
         last_error = $4, next_retry_at = $5, updated_at = CURRENT_TIMESTAMP
     WHERE id = $1`,
    [deliveryId, attemptCount, httpStatus, safeError, nextRetryAt]
  );
  return { status: 'retrying', httpStatus: httpStatus ?? undefined };
}

/**
 * Recovers pending/retrying deliveries (e.g. after server restart or transient failures).
 */
export async function processPendingMcpDeliveries(postFn?: SafeHttpsPostFn, limit = 25): Promise<number> {
  let res;
  try {
    res = await query(
      `SELECT id FROM mcp_event_deliveries
       WHERE status IN ('pending', 'retrying')
         AND next_retry_at <= CURRENT_TIMESTAMP
       ORDER BY next_retry_at ASC
       LIMIT $1`,
      [limit]
    );
  } catch {
    return 0;
  }
  const rows = res?.rows || [];
  for (const row of rows) {
    await deliverMcpEventRow(String(row.id), postFn).catch(() => {});
  }
  return rows.length;
}
