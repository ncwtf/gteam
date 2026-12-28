import { createHmac, randomUUID } from 'crypto';
import { query } from './db';
import { isUuid } from './http';
import { mentionLabelForName, mentionLabelsFromText } from './mentions';
import { personalBotHandleForName } from './personalBots';
import { decryptSecret, encryptSecret } from './settings';

export type OutgoingWebhookTargetType = 'user' | 'personal_bot';
export type OutgoingWebhookEvent = 'chat.mention' | 'chat.reply' | 'bot_task.created';

export interface OutgoingWebhookPublic {
  id: string;
  name: string;
  targetType: OutgoingWebhookTargetType;
  targetUserId: string;
  targetUserName: string | null;
  targetUserEmail: string | null;
  targetBotHandle: string | null;
  projectId: string | null;
  projectName: string | null;
  url: string;
  events: OutgoingWebhookEvent[];
  enabled: boolean;
  hasSecret: boolean;
  secretMask: string | null;
  lastDeliveredAt: string | null;
  lastStatusCode: number | null;
  lastLatencyMs: number | null;
  lastError: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface WebhookDeliveryResult {
  ok: boolean;
  statusCode: number | null;
  latencyMs: number;
  error: string | null;
  deliveredAt: string;
  attempts: number;
}

export interface ChatWebhookDispatchInput {
  projectId: string;
  teamId: string;
  messageId: string;
  senderUserId: string | null;
  senderName: string;
  senderType: string;
  content: string;
  mentions: any[];
  replyToMessageId: string | null;
  parentMessage: any | null;
  parentBotSeatId?: string | null;
  parentBotOwnerUserId?: string | null;
  parentBotHandle?: string | null;
  mentionedBotOwnerUserIds?: string[];
  createdAt: string;
}

export interface BotTaskWebhookDispatchInput {
  taskId: string;
  projectId: string;
  teamId: string;
  seatId: string;
  ownerUserId: string;
  botHandle: string;
  botDisplayName: string;
  messageId: string;
  replyToMessageId: string | null;
  senderUserId: string | null;
  senderName: string;
  senderType: string;
  content: string;
  createdAt: string;
}

const VALID_EVENTS = new Set<OutgoingWebhookEvent>(['chat.mention', 'chat.reply', 'bot_task.created']);
const EVENT_ALIASES: Record<string, OutgoingWebhookEvent> = {
  mention: 'chat.mention',
  'chat.mention': 'chat.mention',
  reply: 'chat.reply',
  'chat.reply': 'chat.reply',
  'bot_task.created': 'bot_task.created'
};

const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.goog',
  'fd00:ec2::254'
]);

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_RETRY_DELAYS_MS = [0, 500, 1500];

export function normalizeWebhookTargetType(
  raw: unknown
): { ok: true; targetType: OutgoingWebhookTargetType } | { ok: false; error: string } {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { ok: true, targetType: 'user' };
  }
  const val = String(raw).trim().toLowerCase();
  if (val === 'user') return { ok: true, targetType: 'user' };
  if (val === 'bot' || val === 'personal_bot') return { ok: true, targetType: 'personal_bot' };
  return { ok: false, error: '绑定对象类型无效（仅支持 user 或 personal_bot）' };
}

export function validateWebhookUrl(raw: unknown): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: 'Webhook URL 不能为空' };
  }
  const trimmed = raw.trim();
  if (trimmed.length > 2048) {
    return { ok: false, error: 'Webhook URL 过长' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Webhook URL 格式无效，请使用 http:// 或 https:// 开头' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Webhook URL 仅支持 http:// 或 https:// 协议' };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) {
    return { ok: false, error: 'Webhook URL 缺少主机名' };
  }
  if (BLOCKED_METADATA_HOSTS.has(host)) {
    return { ok: false, error: 'Webhook URL 禁止指向云元数据地址' };
  }
  return { ok: true, url: parsed.toString() };
}

export function normalizeWebhookEvents(
  raw: unknown,
  defaultEvents: OutgoingWebhookEvent[] = ['chat.mention', 'chat.reply']
): { ok: true; events: OutgoingWebhookEvent[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, events: [...defaultEvents] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: '事件类型必须为数组（可选 chat.mention、chat.reply、bot_task.created）' };
  }
  const result: OutgoingWebhookEvent[] = [];
  const seen = new Set<OutgoingWebhookEvent>();
  for (const item of raw) {
    const key = String(item ?? '').trim().toLowerCase();
    const mapped = EVENT_ALIASES[key];
    if (!mapped || !VALID_EVENTS.has(mapped)) {
      return { ok: false, error: `不支持的事件类型：${String(item ?? '')}` };
    }
    if (!seen.has(mapped)) {
      seen.add(mapped);
      result.push(mapped);
    }
  }
  if (result.length === 0) {
    return { ok: false, error: '请至少选择一个触发事件' };
  }
  return { ok: true, events: result };
}

/** 生成密钥末位掩码（零明文回显） */
export function buildSecretMask(plaintext: string): string {
  const trimmed = plaintext.trim();
  if (!trimmed) return '';
  if (trimmed.length >= 8) {
    return `****${trimmed.slice(-4)}`;
  }
  return '****';
}

/** Stripe-compatible HMAC-SHA256 signature header: `t=<unix>,v1=<hex>` over `${unix}.${rawBody}` */
export function buildWebhookSignatureHeader(
  rawBody: string,
  secret: string,
  unixSeconds: number = Math.floor(Date.now() / 1000)
): string {
  const sig = createHmac('sha256', secret)
    .update(`${unixSeconds}.${rawBody}`, 'utf8')
    .digest('hex');
  return `t=${unixSeconds},v1=${sig}`;
}

function normalizeStoredEvents(raw: any): OutgoingWebhookEvent[] {
  const list = Array.isArray(raw) ? raw : ['chat.mention', 'chat.reply'];
  const out: OutgoingWebhookEvent[] = [];
  const seen = new Set<OutgoingWebhookEvent>();
  for (const item of list) {
    const mapped = EVENT_ALIASES[String(item ?? '').trim().toLowerCase()];
    if (mapped && !seen.has(mapped)) {
      seen.add(mapped);
      out.push(mapped);
    }
  }
  return out.length > 0 ? out : ['chat.mention', 'chat.reply'];
}

export function mapOutgoingWebhookRow(row: any): OutgoingWebhookPublic {
  const targetType: OutgoingWebhookTargetType =
    String(row.target_type ?? row.targetType ?? 'user').toLowerCase() === 'personal_bot' ||
    String(row.target_type ?? row.targetType ?? 'user').toLowerCase() === 'bot'
      ? 'personal_bot'
      : 'user';
  const hasSecret = Boolean(row.secret_enc && String(row.secret_enc).trim().length > 0);
  return {
    id: String(row.id ?? ''),
    name: String(row.name ?? ''),
    targetType,
    targetUserId: String(row.target_user_id ?? row.targetUserId ?? ''),
    targetUserName: row.target_user_name ?? null,
    targetUserEmail: row.target_user_email ?? null,
    targetBotHandle: row.target_bot_handle ? String(row.target_bot_handle) : null,
    projectId: row.project_id ? String(row.project_id) : null,
    projectName: row.project_name ?? null,
    url: String(row.url ?? ''),
    events: normalizeStoredEvents(row.events),
    enabled: row.enabled !== false,
    hasSecret,
    secretMask: hasSecret ? String(row.secret_mask || '****') : null,
    lastDeliveredAt: row.last_delivery_at ? new Date(row.last_delivery_at).toISOString() : null,
    lastStatusCode:
      row.last_delivery_status === null || row.last_delivery_status === undefined
        ? null
        : Number(row.last_delivery_status),
    lastLatencyMs:
      row.last_delivery_duration_ms === null || row.last_delivery_duration_ms === undefined
        ? null
        : Number(row.last_delivery_duration_ms),
    lastError: row.last_delivery_error ? String(row.last_delivery_error) : null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null
  };
}

export function encryptWebhookSecret(plaintext: string): string {
  return encryptSecret(plaintext);
}

export function decryptWebhookSecret(stored: string | null | undefined): string {
  if (!stored) return '';
  return decryptSecret(stored);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function postWebhookPayload(options: {
  url: string;
  event: string;
  eventId: string;
  payload: Record<string, unknown>;
  secret?: string;
  timeoutMs?: number;
  retryDelaysMs?: number[];
  fetchImpl?: typeof fetch;
}): Promise<WebhookDeliveryResult> {
  const {
    url,
    event,
    eventId,
    payload,
    secret = '',
    timeoutMs = DEFAULT_TIMEOUT_MS,
    retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
    fetchImpl = fetch
  } = options;

  const rawBody = JSON.stringify(payload);
  let lastStatus: number | null = null;
  let lastError: string | null = null;
  let lastLatencyMs = 0;
  let attempts = 0;

  for (let i = 0; i < retryDelaysMs.length; i++) {
    const delay = retryDelaysMs[i];
    if (delay > 0) await sleep(delay);
    attempts += 1;
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json; charset=utf-8',
        'User-Agent': 'GTeam-Webhook/1.0',
        'X-GTeam-Event': event,
        'X-GTeam-Delivery-Id': eventId
      };
      if (secret) {
        headers['X-GTeam-Signature'] = buildWebhookSignatureHeader(rawBody, secret);
      }
      const response = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: rawBody,
        signal: controller.signal
      });
      lastLatencyMs = Math.max(0, Date.now() - started);
      lastStatus = response.status;
      if (response.ok) {
        return {
          ok: true,
          statusCode: response.status,
          latencyMs: lastLatencyMs,
          error: null,
          deliveredAt: new Date().toISOString(),
          attempts
        };
      }
      const text = await response.text().catch(() => '');
      const snippet = text.trim().slice(0, 200);
      lastError = `HTTP ${response.status}${snippet ? `: ${snippet}` : ''}`;
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        break;
      }
    } catch (err: any) {
      lastLatencyMs = Math.max(0, Date.now() - started);
      lastStatus = null;
      if (err?.name === 'AbortError') {
        lastError = `请求超时（>${timeoutMs}ms）`;
      } else {
        lastError = String(err?.message || err || '网络请求失败').slice(0, 300);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    ok: false,
    statusCode: lastStatus,
    latencyMs: lastLatencyMs,
    error: lastError || '投递失败',
    deliveredAt: new Date().toISOString(),
    attempts
  };
}

async function recordDeliveryResult(webhookId: string, result: WebhookDeliveryResult): Promise<void> {
  try {
    await query(
      `UPDATE outgoing_webhooks
       SET last_delivery_at = $2,
           last_delivery_status = $3,
           last_delivery_duration_ms = $4,
           last_delivery_error = $5,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [webhookId, result.deliveredAt, result.statusCode, result.latencyMs, result.error]
    );
  } catch (err) {
    if (!String((err as any)?.message || '').includes('未模拟的 SQL')) {
      console.error('记录 Webhook 投递结果失败:', err);
    }
  }
}

export function doesMessageMentionTargetUser(
  targetUser: { id: string; name?: string | null; email?: string | null; botHandle?: string | null },
  mentions: any[],
  content: string,
  targetType: OutgoingWebhookTargetType = 'user'
): boolean {
  const targetId = String(targetUser.id || '').toLowerCase();
  if (!targetId) return false;

  const botHandleNorm = String(targetUser.botHandle || '').trim().toLowerCase();
  const derivedBotHandle = targetUser.name
    ? personalBotHandleForName(targetUser.name).toLowerCase()
    : '';

  if (Array.isArray(mentions)) {
    for (const item of mentions) {
      if (typeof item === 'string') {
        if (targetType === 'user' && item.trim().toLowerCase() === targetId) return true;
        if (
          targetType === 'personal_bot' &&
          (item.trim().toLowerCase() === botHandleNorm || item.trim().toLowerCase() === derivedBotHandle)
        ) {
          return true;
        }
      } else if (item && typeof item === 'object') {
        const kind = String(item.kind ?? item.type ?? '').toLowerCase();
        const label = String(item.handle ?? item.label ?? item.name ?? '').trim().toLowerCase();
        const candidates = [item.userId, item.user_id, item.ownerUserId, item.owner_user_id, item.id];
        if (targetType === 'personal_bot') {
          if (label && (label === botHandleNorm || label === derivedBotHandle)) return true;
          if (
            (kind === 'agent' || kind === 'agent_seat') &&
            candidates.some((v) => typeof v === 'string' && v.trim().toLowerCase() === targetId)
          ) {
            return true;
          }
        } else if (candidates.some((v) => typeof v === 'string' && v.trim().toLowerCase() === targetId)) {
          return true;
        }
      }
    }
  }

  const labels = mentionLabelsFromText(content).map((s) => s.toLowerCase());
  if (labels.length === 0) return false;

  const targetKeys = new Set<string>();
  if (targetType === 'personal_bot') {
    if (botHandleNorm) targetKeys.add(botHandleNorm);
    if (derivedBotHandle) targetKeys.add(derivedBotHandle);
  } else {
    const name = String(targetUser.name || '').trim();
    const email = String(targetUser.email || '').trim();
    if (name) {
      const normalized = mentionLabelForName(name).toLowerCase();
      if (normalized) {
        targetKeys.add(normalized);
        if (!normalized.endsWith('_bot')) targetKeys.add(`${normalized}_bot`);
      }
      targetKeys.add(name.toLowerCase());
    }
    if (email) {
      targetKeys.add(email.toLowerCase());
      const localPart = email.split('@')[0]?.trim().toLowerCase();
      if (localPart) targetKeys.add(localPart);
    }
  }

  return labels.some((label) => targetKeys.has(label));
}

export async function dispatchChatOutgoingWebhooks(
  input: ChatWebhookDispatchInput,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number; retryDelaysMs?: number[] }
): Promise<number> {
  if (!input.projectId || !isUuid(input.projectId)) return 0;

  let rows: any[] = [];
  try {
    const res = await query(
      `SELECT w.*, u.name AS target_user_name, u.email AS target_user_email, p.name AS project_name
       FROM outgoing_webhooks w
       JOIN users u ON u.id = w.target_user_id
       LEFT JOIN projects p ON p.id = $1
       WHERE w.enabled = TRUE
         AND (w.project_id IS NULL OR w.project_id = $1)`,
      [input.projectId]
    );
    rows = res?.rows || [];
  } catch (err) {
    if (!String((err as any)?.message || '').includes('未模拟的 SQL')) {
      console.error('查询 Outgoing Webhooks 失败:', err);
    }
    return 0;
  }

  if (rows.length === 0) return 0;

  const parentSenderId = input.parentMessage
    ? String(
        input.parentMessage.sender_user_id ??
          input.parentMessage.senderUserId ??
          input.parentBotOwnerUserId ??
          ''
      )
    : '';
  const parentSenderType = input.parentMessage
    ? String(input.parentMessage.sender_type ?? input.parentMessage.senderType ?? 'user').toLowerCase()
    : 'user';
  const parentSeatId = input.parentBotSeatId
    ? String(input.parentBotSeatId)
    : input.parentMessage
      ? String(input.parentMessage.sender_agent_seat_id ?? input.parentMessage.senderAgentSeatId ?? '')
      : '';
  const parentIsBotMessage = parentSenderType === 'agent' || Boolean(parentSeatId);

  const jobs: Promise<void>[] = [];

  for (const row of rows) {
    const targetUserId = String(row.target_user_id ?? '');
    if (!targetUserId) continue;

    const targetType: OutgoingWebhookTargetType =
      String(row.target_type ?? 'user').toLowerCase() === 'personal_bot' ||
      String(row.target_type ?? 'user').toLowerCase() === 'bot'
        ? 'personal_bot'
        : 'user';

    // 防自触发死循环：
    // - 普通账号：发送者是目标账号本人时跳过
    // - 个人 Bot：仅当以 agent 身份发言且属于该 Bot 主人时跳过（允许主人自己 @ 自己的 *_bot 触发）
    if (targetType === 'user' && input.senderUserId && input.senderUserId === targetUserId) continue;
    if (
      targetType === 'personal_bot' &&
      input.senderType === 'agent' &&
      input.senderUserId &&
      input.senderUserId === targetUserId
    ) {
      continue;
    }

    const events = normalizeStoredEvents(row.events);
    const botHandle =
      row.target_bot_handle ||
      (targetType === 'personal_bot'
        ? personalBotHandleForName(row.target_user_name || row.target_user_email || 'bot')
        : null);

    const matchedEvents: OutgoingWebhookEvent[] = [];
    const mentionedByResolvedSeat =
      targetType === 'personal_bot' &&
      Array.isArray(input.mentionedBotOwnerUserIds) &&
      input.mentionedBotOwnerUserIds.some((uid) => String(uid) === targetUserId);
    if (
      events.includes('chat.mention') &&
      (mentionedByResolvedSeat ||
        doesMessageMentionTargetUser(
          { id: targetUserId, name: row.target_user_name, email: row.target_user_email, botHandle },
          input.mentions,
          input.content,
          targetType
        ))
    ) {
      matchedEvents.push('chat.mention');
    }
    const effectiveReplyOwnerId =
      targetType === 'personal_bot' && input.parentBotOwnerUserId
        ? String(input.parentBotOwnerUserId)
        : parentSenderId;
    if (events.includes('chat.reply') && effectiveReplyOwnerId && effectiveReplyOwnerId === targetUserId) {
      if (targetType === 'user') {
        matchedEvents.push('chat.reply');
      } else if (parentIsBotMessage) {
        const configuredHandle = String(row.target_bot_handle || '').trim().toLowerCase();
        const actualParentHandle = String(
          input.parentBotHandle || input.parentMessage?.sender_name || input.parentMessage?.senderName || ''
        )
          .trim()
          .toLowerCase();
        if (!configuredHandle || !actualParentHandle || configuredHandle === actualParentHandle) {
          matchedEvents.push('chat.reply');
        }
      }
    }

    if (matchedEvents.length === 0) continue;

    const primaryEvent = matchedEvents[0];
    const eventId = randomUUID();
    let secret = '';
    try {
      secret = decryptWebhookSecret(row.secret_enc);
    } catch (err) {
      console.error(`解密 Webhook(${row.id}) Secret 失败:`, err);
    }

    const payload: Record<string, unknown> = {
      eventId,
      event: primaryEvent,
      triggerType: primaryEvent === 'chat.mention' ? 'mention' : 'reply',
      triggerTypes: matchedEvents,
      targetType,
      botHandle,
      timestamp: input.createdAt || new Date().toISOString(),
      projectId: input.projectId,
      projectName: row.project_name ?? null,
      teamId: input.teamId,
      messageId: input.messageId,
      targetUser: {
        id: targetUserId,
        name: row.target_user_name ?? null,
        email: row.target_user_email ?? null
      },
      sender: {
        id: input.senderUserId,
        name: input.senderName,
        type: input.senderType
      },
      content: input.content,
      replyToMessageId: input.replyToMessageId,
      replyToMessage: input.parentMessage
        ? {
            id: String(input.parentMessage.id ?? ''),
            senderName: String(input.parentMessage.sender_name ?? input.parentMessage.senderName ?? ''),
            content: String(input.parentMessage.content ?? '')
          }
        : null
    };

    jobs.push(
      (async () => {
        const result = await postWebhookPayload({
          url: String(row.url),
          event: primaryEvent,
          eventId,
          payload,
          secret,
          timeoutMs: options?.timeoutMs,
          retryDelaysMs: options?.retryDelaysMs,
          fetchImpl: options?.fetchImpl
        });
        await recordDeliveryResult(String(row.id), result);
      })()
    );
  }

  if (jobs.length > 0) {
    await Promise.allSettled(jobs);
  }
  return jobs.length;
}

export async function dispatchBotTaskCreatedWebhooks(
  input: BotTaskWebhookDispatchInput,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number; retryDelaysMs?: number[] }
): Promise<number> {
  if (!input.projectId || !isUuid(input.projectId) || !input.ownerUserId) return 0;

  let rows: any[] = [];
  try {
    const res = await query(
      `SELECT w.*, u.name AS target_user_name, u.email AS target_user_email, p.name AS project_name
       FROM outgoing_webhooks w
       JOIN users u ON u.id = w.target_user_id
       LEFT JOIN projects p ON p.id = $1
       WHERE w.enabled = TRUE
         AND w.target_type = 'personal_bot'
         AND w.target_user_id = $2
         AND (w.project_id IS NULL OR w.project_id = $1)`,
      [input.projectId, input.ownerUserId]
    );
    rows = res?.rows || [];
  } catch (err) {
    if (!String((err as any)?.message || '').includes('未模拟的 SQL')) {
      console.error('查询个人 Bot Task Webhook 失败:', err);
    }
    return 0;
  }

  if (rows.length === 0) return 0;

  const jobs: Promise<void>[] = [];
  for (const row of rows) {
    const events = normalizeStoredEvents(row.events);
    if (!events.includes('bot_task.created')) continue;

    // 若规则指定了 target_bot_handle，校验与本次任务 Bot handle 一致（忽略大小写）
    const configuredHandle = String(row.target_bot_handle || '').trim().toLowerCase();
    const actualHandle = String(input.botHandle || '').trim().toLowerCase();
    if (configuredHandle && actualHandle && configuredHandle !== actualHandle) continue;

    const eventId = randomUUID();
    let secret = '';
    try {
      secret = decryptWebhookSecret(row.secret_enc);
    } catch (err) {
      console.error(`解密 Webhook(${row.id}) Secret 失败:`, err);
    }

    const payload: Record<string, unknown> = {
      eventId,
      event: 'bot_task.created',
      triggerType: 'bot_task.created',
      targetType: 'personal_bot',
      timestamp: input.createdAt || new Date().toISOString(),
      taskId: input.taskId,
      projectId: input.projectId,
      projectName: row.project_name ?? null,
      teamId: input.teamId,
      messageId: input.messageId,
      replyToMessageId: input.replyToMessageId,
      seatId: input.seatId,
      botHandle: input.botHandle,
      botDisplayName: input.botDisplayName,
      ownerUserId: input.ownerUserId,
      sender: {
        id: input.senderUserId,
        name: input.senderName,
        type: input.senderType
      },
      content: input.content
    };

    jobs.push(
      (async () => {
        const result = await postWebhookPayload({
          url: String(row.url),
          event: 'bot_task.created',
          eventId,
          payload,
          secret,
          timeoutMs: options?.timeoutMs,
          retryDelaysMs: options?.retryDelaysMs,
          fetchImpl: options?.fetchImpl
        });
        await recordDeliveryResult(String(row.id), result);
      })()
    );
  }

  if (jobs.length > 0) {
    await Promise.allSettled(jobs);
  }
  return jobs.length;
}

export async function sendTestOutgoingWebhook(
  webhookRow: any,
  actorUserId: string,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number }
): Promise<WebhookDeliveryResult> {
  const eventId = randomUUID();
  let secret = '';
  if (webhookRow.secret_enc) {
    secret = decryptWebhookSecret(webhookRow.secret_enc);
  }
  const payload: Record<string, unknown> = {
    eventId,
    event: 'webhook.test',
    triggerType: 'test',
    targetType: webhookRow.target_type || 'user',
    botHandle: webhookRow.target_bot_handle || null,
    timestamp: new Date().toISOString(),
    webhookId: String(webhookRow.id ?? ''),
    webhookName: String(webhookRow.name ?? ''),
    projectId: webhookRow.project_id ? String(webhookRow.project_id) : null,
    targetUserId: String(webhookRow.target_user_id ?? ''),
    triggeredByUserId: actorUserId,
    content: 'GTeam Outgoing Webhook 测试推送'
  };
  const result = await postWebhookPayload({
    url: String(webhookRow.url),
    event: 'webhook.test',
    eventId,
    payload,
    secret,
    timeoutMs: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    retryDelaysMs: [0],
    fetchImpl: options?.fetchImpl
  });
  await recordDeliveryResult(String(webhookRow.id), result);
  return result;
}
