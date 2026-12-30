import { broadcastUserUpdated } from '../userEvents';
import { Router } from 'express';
import multer from 'multer';
import { createReadStream, rmSync } from 'fs';
import { stat as statFile } from 'fs/promises';
import { randomUUID } from 'crypto';
import { WSEventType } from '@gteam/shared';
import { query } from '../db';
import { authenticateToken } from './auth';
import { loadProjectAccess, sendAccessError } from '../access';
import { field, isUuid, sanitizeAdapterName } from '../http';
export { sanitizeAdapterName };
import { mentionLabelsFromText } from '../mentions';
import { toIso } from '../serialize';
import {
  broadcastEvent,
  pushToUsers,
  isRunnerOnline,
  sendToLatestRunner,
  setRunnerHandlers
} from '../websocket';
import type { RunnerTaskStatusUpdate } from '../websocket';
import { avatarUrlForUser } from '../avatars';
import {
  agentTypingActorKey,
  clearTypingOnMessageSent,
  clearTypingState,
  getTypingActors,
  humanTypingActorKey,
  resolveTypingTtlMs,
  sanitizeTypingStatusText,
  setTypingState
} from '../chatTyping';
import { listProjectTopics, mergeTopics, normalizeTopicName, syncMessageTopics, topicKey } from '../chatTopics';
import {
  ensureProjectPersonalBots,
  loadReactionsForMessages,
  normalizeBotDisplayIdentityMode,
  parseBotDisplayIdentityMode,
  personalBotHandleForName,
  upsertBotMessageReaction
} from '../personalBots';
import { dispatchBotTaskCreatedWebhooks, dispatchChatOutgoingWebhooks } from '../outgoingWebhooks';
import { recordBotEvent } from '../botEvents';
import { contentDisposition, filenameFromPart } from '../files';
import {
  MAX_CHAT_VIDEO_BYTES,
  chatAttachmentTmpDir,
  chatTeamQuotaBytes,
  inspectChatAttachmentFile,
  moveTempAttachmentToStorage,
  normalizeChatAttachmentFilename,
  parseSingleByteRange,
  removeChatAttachmentFile,
  resolveExistingChatAttachmentPath,
  sanitizeDownloadMime
} from '../chatAttachments';

const router = Router();

const MESSAGE_KINDS = new Set(['chat', 'handoff', 'decision_needed', 'artifact']);
const RUNNER_MODES = new Set(['builtin_readonly', 'cli']);
const ACTIVE_TASK_STATUSES = ['queued', 'dispatched', 'running'];
const TASK_STATUSES = new Set([
  'queued',
  'dispatched',
  'running',
  'completed',
  'failed',
  'canceled',
  'escalated'
]);

function safeBroadcast(event: any) {
  if (typeof broadcastEvent === 'function') broadcastEvent(event);
}

function runnerIsOnline(userId: string, projectId: string): boolean {
  if (typeof isRunnerOnline !== 'function') return false;
  try {
    return isRunnerOnline(userId, projectId);
  } catch {
    return false;
  }
}

function pushRunner(
  userId: string,
  projectId: string,
  eventType: WSEventType,
  payload: any
): boolean {
  if (typeof sendToLatestRunner !== 'function') return false;
  try {
    return sendToLatestRunner(userId, projectId, eventType, payload);
  } catch {
    return false;
  }
}

function parseJsonArray(value: unknown): any[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function excerptOf(content: unknown): string {
  const text = String(content ?? '').replace(/\s+/g, ' ').trim();
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

export function attachmentUrl(projectId: string, attachmentId: string): string {
  return `/api/projects/${projectId}/chat/attachments/${attachmentId}`;
}

export function mapChatAttachment(row: any, projectId: string) {
  const id = String(row.id ?? row.attachment_id ?? '');
  const url = attachmentUrl(projectId, id);
  const mediaKind = String(row.media_kind ?? row.mediaKind ?? 'image');
  return {
    id,
    filename: String(row.filename ?? row.file_name ?? ''),
    mimeType: String(row.mime_type ?? row.mimeType ?? 'application/octet-stream'),
    mediaKind,
    sizeBytes: Number(row.size_bytes ?? row.sizeBytes ?? 0),
    url,
    thumbUrl: mediaKind === 'image' ? url : null
  };
}

export function formatAttachmentMeta(row: any, projectId: string) {
  return mapChatAttachment(row, projectId);
}

export function mapAgentSeat(row: any, online?: boolean) {
  const projectId = String(row.project_id ?? row.projectId ?? '');
  const ownerUserId = String(row.owner_user_id ?? row.ownerUserId ?? '');
  const ownerAvatarUrl =
    row.owner_avatar_url ??
    row.ownerAvatarUrl ??
    (ownerUserId && (row.owner_avatar_storage_key || row.ownerAvatarStorageKey)
      ? avatarUrlForUser(
          ownerUserId,
          row.owner_avatar_storage_key ?? row.ownerAvatarStorageKey,
          row.owner_avatar_updated_at ?? row.ownerAvatarUpdatedAt
        )
      : null);
  return {
    id: String(row.id ?? ''),
    projectId,
    teamId: String(row.team_id ?? row.teamId ?? ''),
    ownerUserId,
    displayName: String(row.display_name ?? row.displayName ?? ''),
    handle: String(row.handle ?? personalBotHandleForName(row.display_name ?? row.displayName ?? row.owner_name ?? '', ownerUserId)),
    isPersonalBot: row.is_personal_bot === undefined ? true : Boolean(row.is_personal_bot ?? row.isPersonalBot),
    displayIdentityMode: normalizeBotDisplayIdentityMode(
      row.display_identity_mode ?? row.displayIdentityMode
    ),
    roleLabel: String(row.role_label ?? row.roleLabel ?? ''),
    runnerMode: String(row.runner_mode ?? row.runnerMode ?? 'builtin_readonly'),
    adapterName: row.adapter_name ?? row.adapterName ?? null,
    enabled: row.enabled === undefined ? true : Boolean(row.enabled),
    lastSeenAt: toIso(row.last_seen_at ?? row.lastSeenAt),
    online: online !== undefined ? online : runnerIsOnline(ownerUserId, projectId),
    ownerName: row.owner_name ?? row.ownerName ?? null,
    ownerEmail: row.owner_email ?? row.ownerEmail ?? null,
    ownerAvatarUrl,
    receivesUnaddressed: row.receives_unaddressed === true,
    avatarUrl: row.avatar_attachment_id ? attachmentUrl(projectId, row.avatar_attachment_id) : null,
    createdAt: toIso(row.created_at ?? row.createdAt),
    updatedAt: toIso(row.updated_at ?? row.updatedAt)
  };
}

export function mapRunnerTask(row: any) {
  const status = String(row.status ?? 'queued');
  const rawDecision = String(row.decision_status ?? row.decisionStatus ?? 'pending_claim');
  const decisionStatus =
    ['canceled', 'cancelled', 'failed', 'timed_out'].includes(status.toLowerCase()) &&
    (rawDecision === 'pending_claim' || rawDecision === 'in_progress')
      ? 'dismissed'
      : rawDecision;
  return {
    id: String(row.id ?? ''),
    taskId: String(row.id ?? ''),
    maxRounds: getRunnerMaxRounds(),
    idempotencyKey: String(row.idempotency_key ?? row.idempotencyKey ?? ''),
    projectId: String(row.project_id ?? row.projectId ?? ''),
    teamId: String(row.team_id ?? row.teamId ?? ''),
    seatId: String(row.seat_id ?? row.seatId ?? ''),
    ownerUserId: String(row.owner_user_id ?? row.ownerUserId ?? ''),
    triggerMessageId: String(row.trigger_message_id ?? row.triggerMessageId ?? ''),
    replyToMessageId: row.reply_to_message_id ?? row.replyToMessageId ?? null,
    rootThreadId: row.root_thread_id ?? row.rootThreadId ?? null,
    round: Number(row.round ?? 1),
    status,
    decisionStatus,
    summary: row.summary ?? null,
    resultMarkdown: row.result_markdown ?? row.resultMarkdown ?? null,
    resultDocId: row.result_doc_id ?? row.resultDocId ?? null,
    claimedBy: row.claimed_by ?? row.claimedBy ?? null,
    claimedAt: toIso(row.claimed_at ?? row.claimedAt),
    errorMessage: row.error_message ?? row.errorMessage ?? null,
    createdAt: toIso(row.created_at ?? row.createdAt),
    updatedAt: toIso(row.updated_at ?? row.updatedAt),
    completedAt: toIso(row.completed_at ?? row.completedAt)
  };
}

export async function buildRunnerTaskAssignedPayload(
  taskRow: any,
  fallbackTriggerMessage?: any
) {
  const projectId = String(taskRow.project_id ?? taskRow.projectId ?? '');
  const rootThreadId = taskRow.root_thread_id ?? taskRow.rootThreadId ?? null;
  let messages: any[] = [];
  let contextSummary = '';

  try {
    if (projectId) {
      let result: any;
      if (rootThreadId) {
        result = await query(
          `SELECT * FROM chat_messages
           WHERE project_id = $1 AND root_thread_id = $2
           ORDER BY created_at DESC, id DESC
           LIMIT 15`,
          [projectId, rootThreadId]
        );
      } else {
        result = await query(
          `SELECT * FROM chat_messages
           WHERE project_id = $1
           ORDER BY created_at DESC, id DESC
           LIMIT 15`,
          [projectId]
        );
      }
      const rows = [...((result?.rows as any[]) || [])].reverse();

      const attachmentIds: string[] = [];
      const seenAttachmentIds = new Set<string>();
      for (const row of rows) {
        for (const item of parseJsonArray(row.attachments_json ?? row.attachments)) {
          const id = typeof item === 'string' ? item : item?.id;
          if (typeof id === 'string' && id.length > 0 && !seenAttachmentIds.has(id)) {
            seenAttachmentIds.add(id);
            attachmentIds.push(id);
          }
        }
      }
      const attachmentById = new Map<string, any>();
      if (attachmentIds.length > 0) {
        const attachments = await query(
          `SELECT id, filename, mime_type
           FROM chat_attachments
           WHERE project_id = $1 AND id = ANY($2::uuid[])`,
          [projectId, attachmentIds]
        );
        for (const attachment of attachments.rows || []) {
          attachmentById.set(String(attachment.id), attachment);
        }
      }

      messages = rows.map((row) => {
        const ids = parseJsonArray(row.attachments_json ?? row.attachments)
          .map((item: any) => (typeof item === 'string' ? item : item?.id))
          .filter((id: any) => typeof id === 'string' && id.length > 0);
        const attachments = ids
          .map((id: string) => attachmentById.get(id))
          .filter(Boolean)
          .map((attachment: any) => ({
            id: String(attachment.id ?? ''),
            filename: String(attachment.filename ?? ''),
            mimeType: String(attachment.mime_type ?? 'application/octet-stream'),
            url: attachmentUrl(projectId, String(attachment.id ?? ''))
          }));
        return {
          id: String(row.id ?? ''),
          senderName: String(row.sender_name ?? row.senderName ?? ''),
          senderType: String(row.sender_type ?? row.senderType ?? 'user'),
          content: String(row.content ?? ''),
          attachments
        };
      });
    }
  } catch {
    messages = [];
  }

  if (messages.length === 0 && fallbackTriggerMessage) {
    messages = [fallbackTriggerMessage];
  }

  try {
    if (projectId) {
      const projectResult = await query('SELECT name FROM projects WHERE id = $1', [projectId]);
      contextSummary = String(projectResult.rows?.[0]?.name ?? '');
    }
  } catch {
    contextSummary = '';
  }

  return {
    ...mapRunnerTask(taskRow),
    taskId: String(taskRow.id ?? ''),
    maxRounds: getRunnerMaxRounds(),
    messages,
    contextSummary
  };
}

function shouldUseBoundAccountIdentity(row: any, seatById: Map<string, any>): boolean {
  const senderType = String(row?.sender_type ?? row?.senderType ?? 'user');
  if (senderType !== 'agent') return false;
  const senderUserId = row?.sender_user_id ?? row?.senderUserId ?? null;
  if (!senderUserId) return false;
  const seatId = row?.sender_agent_seat_id ?? row?.senderAgentSeatId ?? null;
  const seat = seatId ? seatById.get(String(seatId)) : null;
  const mode = normalizeBotDisplayIdentityMode(
    row?.display_identity_mode ??
      row?.displayIdentityMode ??
      seat?.display_identity_mode ??
      seat?.displayIdentityMode
  );
  return mode === 'account';
}

function formatChatMessage(
  row: any,
  projectId: string,
  parentById: Map<string, any>,
  attachmentById: Map<string, any>,
  userById: Map<string, any> = new Map(),
  reactionsByMessageId: Map<string, any[]> = new Map(),
  seatById: Map<string, any> = new Map()
) {
  const attachmentIds = parseJsonArray(row.attachments_json ?? row.attachments)
    .map((item: any) => (typeof item === 'string' ? item : item?.id))
    .filter((id: any) => typeof id === 'string' && id.length > 0);
  const attachments = attachmentIds
    .map((id: string) => attachmentById.get(id))
    .filter(Boolean)
    .map((attachment: any) => mapChatAttachment(attachment, projectId));

  const replyToId = row.reply_to_message_id ?? row.replyToMessageId ?? null;
  const parent = replyToId ? parentById.get(String(replyToId)) : null;
  const parentSeatId = parent ? (parent.sender_agent_seat_id ?? parent.senderAgentSeatId ?? null) : null;
  const parentSenderType = parent ? String(parent.sender_type ?? parent.senderType ?? 'user') : 'user';
  const parentSenderUserId = parent ? (parent.sender_user_id ?? parent.senderUserId ?? null) : null;
  const parentUseAccount = parent ? shouldUseBoundAccountIdentity(parent, seatById) : false;
  const parentUser =
    parent && (parentSenderType === 'user' || parentUseAccount) && parentSenderUserId
      ? userById.get(String(parentSenderUserId))
      : null;
  const parentSenderName =
    parentUser && typeof parentUser.name === 'string' && parentUser.name.trim()
      ? parentUser.name
      : String(parent?.sender_name ?? parent?.senderName ?? '');
  const replyTo = parent
    ? {
        id: String(parent.id),
        senderName: parentSenderName,
        senderType: parentSenderType,
        ...(parentSeatId ? { senderAgentSeatId: String(parentSeatId) } : {}),
        excerpt: excerptOf(parent.content),
        hasAttachments: parseJsonArray(parent.attachments_json ?? parent.attachments).length > 0
      }
    : null;

  const senderUserId = row.sender_user_id ?? row.senderUserId ?? null;
  const senderType = String(row.sender_type ?? row.senderType ?? 'user');
  const useBoundAccountIdentity = shouldUseBoundAccountIdentity(row, seatById);
  const senderUser =
    (senderType === 'user' || useBoundAccountIdentity) && senderUserId
      ? userById.get(String(senderUserId))
      : null;
  const senderName =
    senderUser && typeof senderUser.name === 'string' && senderUser.name.trim()
      ? senderUser.name
      : String(row.sender_name ?? row.senderName ?? '');
  const botImage = senderType === 'agent' && !useBoundAccountIdentity
    ? seatById.get(String(row.sender_agent_seat_id ?? row.senderAgentSeatId))?.avatar_attachment_id
    : null;
  const senderAvatarUrl = senderUser
    ? avatarUrlForUser(
        senderUser.id,
        senderUser.avatar_storage_key ?? senderUser.avatarStorageKey,
        senderUser.avatar_updated_at ?? senderUser.avatarUpdatedAt
      )
    : botImage ? attachmentUrl(projectId, botImage) : null;

  return {
    id: String(row.id),
    projectId,
    senderUserId,
    senderType,
    senderAgentSeatId: row.sender_agent_seat_id ?? row.senderAgentSeatId ?? null,
    senderName,
    senderAvatarUrl,
    content: String(row.content ?? ''),
    messageKind: String(row.message_kind ?? row.messageKind ?? 'chat'),
    replyTo,
    mentions: parseJsonArray(row.mentions_json ?? row.mentions),
    topics: parseJsonArray(row.topics_json ?? row.topics),
    reactions: reactionsByMessageId.get(String(row.id)) ?? parseJsonArray(row.reactions) ?? [],
    attachments,
    rootThreadId: row.root_thread_id ?? row.rootThreadId ?? null,
    round: Number(row.round ?? 0),
    createdAt: toIso(row.created_at ?? row.createdAt)
  };
}

async function presentMessages(rows: any[], projectId: string) {
  const parentIds = Array.from(
    new Set(
      rows
        .map((row) => row.reply_to_message_id ?? row.replyToMessageId)
        .filter((id: any) => typeof id === 'string' && isUuid(id))
    )
  ) as string[];
  const parentById = new Map<string, any>();
  if (parentIds.length > 0) {
    const parents = await query(
      `SELECT id, sender_user_id, sender_name, sender_type, sender_agent_seat_id, content, attachments_json
       FROM chat_messages
       WHERE id = ANY($1::uuid[]) AND project_id = $2`,
      [parentIds, projectId]
    );
    for (const row of parents.rows || []) {
      parentById.set(String(row.id), row);
    }
  }

  const attachmentIds: string[] = [];
  const seenAttachmentIds = new Set<string>();
  for (const row of rows) {
    for (const item of parseJsonArray(row.attachments_json ?? row.attachments)) {
      const id = typeof item === 'string' ? item : item?.id;
      if (typeof id === 'string' && id.length > 0 && !seenAttachmentIds.has(id)) {
        seenAttachmentIds.add(id);
        attachmentIds.push(id);
      }
    }
  }
  const attachmentById = new Map<string, any>();
  if (attachmentIds.length > 0) {
    const attachments = await query(
      `SELECT id, filename, mime_type, media_kind, size_bytes
       FROM chat_attachments
       WHERE project_id = $1 AND id = ANY($2::uuid[])`,
      [projectId, attachmentIds]
    );
    for (const row of attachments.rows || []) {
      attachmentById.set(String(row.id), row);
    }
  }

  const allRelatedRows = [...rows, ...Array.from(parentById.values())];
  const agentSeatIds = Array.from(
    new Set(
      allRelatedRows
        .filter((row) => String(row.sender_type ?? row.senderType ?? 'user') === 'agent')
        .map((row) => row.sender_agent_seat_id ?? row.senderAgentSeatId)
        .filter((id: any) => typeof id === 'string' && isUuid(id))
    )
  ) as string[];
  const seatById = new Map<string, any>();
  if (agentSeatIds.length > 0) {
    try {
      const seatsRes = await query(
        `SELECT id, owner_user_id, is_personal_bot, COALESCE(display_identity_mode, 'bot') AS display_identity_mode, display_name, handle, avatar_attachment_id
         FROM project_agent_seats
         WHERE project_id = $1 AND id = ANY($2::uuid[])`,
        [projectId, agentSeatIds]
      );
      for (const seat of seatsRes.rows || []) {
        seatById.set(String(seat.id), seat);
      }
    } catch {
      // 兼容老库或未模拟该查询的测试桩
    }
  }

  const senderUserIds = Array.from(
    new Set(
      allRelatedRows
        .filter((row) => {
          const st = String(row.sender_type ?? row.senderType ?? 'user');
          return st === 'user' || shouldUseBoundAccountIdentity(row, seatById);
        })
        .map((row) => row.sender_user_id ?? row.senderUserId)
        .filter((id: any) => typeof id === 'string' && isUuid(id))
    )
  ) as string[];
  const userById = new Map<string, any>();
  if (senderUserIds.length > 0) {
    try {
      const users = await query(
        `SELECT id, name, avatar_storage_key, avatar_updated_at
         FROM users
         WHERE id = ANY($1::uuid[])`,
        [senderUserIds]
      );
      for (const row of users.rows || []) {
        userById.set(String(row.id), row);
      }
    } catch {
      // 兼容老库或未模拟该查询的测试桩：静默回退到消息自带 sender_name 与 null 头像
    }
  }

  const messageIds = rows.map((r) => String(r.id)).filter((id) => isUuid(id));
  const reactionsByMessageId = await loadReactionsForMessages(projectId, messageIds);
  return rows.map((row) =>
    formatChatMessage(row, projectId, parentById, attachmentById, userById, reactionsByMessageId, seatById)
  );
}

function mentionKind(mention: any): string | null {
  if (!mention || typeof mention !== 'object') return null;
  const raw = mention.kind ?? mention.type;
  if (raw === undefined || raw === null || raw === '') return null;
  return String(raw).toLowerCase();
}

/**
 * Agent/Bot 类结构化提及的 kind。桌面端 CPUI 发送的 Bot 提及 kind 为 `agent_seat`，
 * 群聊「锁定对话 Bot」会在正文不含 `@名称` 时仅通过结构化 mentions 路由到该席位。
 */
const AGENT_MENTION_KINDS = new Set(['agent', 'agent_seat', 'agentseat', 'bot', 'seat']);

function isNonAgentMention(mention: any): boolean {
  const kind = mentionKind(mention);
  return kind !== null && !AGENT_MENTION_KINDS.has(kind);
}

/** 消息是否带有任何显式提及（结构化 mentions 或正文中的 @标签）。 */
function hasAnyExplicitMention(mentions: any[], content: string): boolean {
  if (Array.isArray(mentions) && mentions.length > 0) return true;
  return mentionLabelsFromText(content).length > 0;
}

/**
 * 单人 + 单 Bot 项目：团队中恰好 1 名人类成员，且项目中恰好 1 个启用的 Bot 席位。
 * 满足时返回该唯一席位，否则返回 null。查询失败时保守返回 null（不自动触发）。
 */
async function findSoloDirectBotSeat(projectId: string, teamId: string): Promise<any | null> {
  try {
    const humans = await query(
      `SELECT u.id
       FROM team_members tm
       JOIN users u ON u.id = tm.user_id
       WHERE tm.team_id = $1 AND COALESCE(u.kind, 'human') = 'human'`,
      [teamId]
    );
    if (!humans.rows || humans.rows.length !== 1) return null;
    await ensureProjectPersonalBots(projectId, teamId);
    const seats = await query(
      `SELECT * FROM project_agent_seats
       WHERE project_id = $1 AND enabled = TRUE
       ORDER BY created_at ASC`,
      [projectId]
    );
    const enabled = (seats.rows || []).filter(
      (s: any) => s.enabled === undefined || s.enabled === null || Boolean(s.enabled)
    );
    return enabled.length === 1 ? enabled[0] : null;
  } catch {
    return null;
  }
}

function explicitNonAgentMentionLabels(mentions: any[]): Set<string> {
  const labels = new Set<string>();
  for (const mention of mentions) {
    if (!isNonAgentMention(mention) || !mention || typeof mention !== 'object') continue;
    for (const key of ['name', 'displayName', 'display_name', 'label', 'mention']) {
      const raw = (mention as any)[key];
      if (raw !== undefined && raw !== null) {
        const norm = normalizeMentionLabel(String(raw));
        if (norm) labels.add(norm);
      }
    }
  }
  return labels;
}

function mentionTokens(mentions: any[], content: string): { agentTokens: string[]; textTokens: string[] } {
  const agentTokens: string[] = [];
  const textTokens: string[] = [];
  const push = (target: string[], value: unknown) => {
    if (value === undefined || value === null) return;
    const text = String(value).trim();
    if (!text) return;
    target.push(text);
    if (text.startsWith('@')) target.push(text.slice(1));
  };
  for (const mention of mentions) {
    if (isNonAgentMention(mention)) continue;
    if (mention && typeof mention === 'object') {
      for (const key of [
        'seatId',
        'seat_id',
        'id',
        'userId',
        'user_id',
        'ownerUserId',
        'owner_user_id',
        'name',
        'displayName',
        'display_name',
        'label',
        'mention'
      ]) {
        if ((mention as any)[key] !== undefined) push(agentTokens, (mention as any)[key]);
      }
    } else {
      push(agentTokens, mention);
    }
  }
  for (const label of mentionLabelsFromText(content)) push(textTokens, label);
  return { agentTokens, textTokens };
}

function normalizeMentionLabel(value: string): string {
  return value.replace(/^@+/, '').replace(/\s+/g, '').toLowerCase();
}

function resolveTargetSeats(seats: any[], mentions: any[], content: string): any[] {
  const { agentTokens, textTokens } = mentionTokens(mentions, content);
  if (agentTokens.length === 0 && textTokens.length === 0) return [];
  const nonAgentLabels = explicitNonAgentMentionLabels(mentions);
  const allowed = new Set<string>();

  const matchToken = (token: string, allowAccountOwnerName: boolean) => {
    const raw = token.trim();
    const normalized = normalizeMentionLabel(raw);
    for (const seat of seats) {
      const seatId = String(seat.id ?? '').toLowerCase();
      const ownerId = String(seat.owner_user_id ?? seat.ownerUserId ?? '').toLowerCase();
      const rawDisplayName = String(seat.display_name ?? seat.displayName ?? '');
      const displayName = normalizeMentionLabel(rawDisplayName);
      const handle = normalizeMentionLabel(String(seat.handle ?? ''));
      const isPersonalBot = seat.is_personal_bot !== false && seat.isPersonalBot !== false;
      const derivedPersonalHandle =
        isPersonalBot && rawDisplayName.trim()
          ? normalizeMentionLabel(personalBotHandleForName(rawDisplayName))
          : '';
      const usesAccountIdentity =
        isPersonalBot &&
        normalizeBotDisplayIdentityMode(seat.display_identity_mode ?? seat.displayIdentityMode) === 'account';
      const ownerName = usesAccountIdentity
        ? normalizeMentionLabel(String(seat.owner_name ?? seat.ownerName ?? ''))
        : '';
      if (
        (isUuid(raw) && (raw.toLowerCase() === seatId || raw.toLowerCase() === ownerId)) ||
        (displayName && normalized === displayName) ||
        (handle && normalized === handle) ||
        (derivedPersonalHandle && normalized === derivedPersonalHandle) ||
        (allowAccountOwnerName && ownerName && normalized === ownerName)
      ) {
        allowed.add(String(seat.id));
      }
    }
  };

  for (const token of agentTokens) {
    matchToken(token, true);
  }
  for (const token of textTokens) {
    const normalized = normalizeMentionLabel(token);
    const claimedByHumanMention = nonAgentLabels.has(normalized);
    matchToken(token, !claimedByHumanMention);
  }

  const seen = new Set<string>();
  const result: any[] = [];
  for (const seat of seats) {
    const id = String(seat.id);
    if (allowed.has(id) && !seen.has(id)) {
      seen.add(id);
      result.push(seat);
    }
  }
  return result;
}

function getRunnerMaxRounds(): number {
  const raw = Number(process.env.RUNNER_MAX_ROUNDS || 3);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 3;
}

function emitTaskUpdated(projectId: string, teamId: string, row: any) {
  safeBroadcast({
    type: WSEventType.RunnerTaskUpdated,
    teamId: String(row.team_id ?? teamId ?? ''),
    projectId,
    payload: mapRunnerTask(row),
    timestamp: new Date()
  });
}

router.use(authenticateToken);

async function requireProjectAccess(req: any, res: any, next: any) {
  try {
    const userId = req.user?.userId;
    const access = await loadProjectAccess(userId, req.params.projectId);
    if (!access.ok) return sendAccessError(res, access);
    req.projectAccess = access.access;
    next();
  } catch (error) {
    next(error);
  }
}

// GET /api/projects/:projectId/chat/messages
router.get('/:projectId/chat/messages', requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = String(req.params.projectId);
    const filterRaw = typeof req.query.filter === 'string' ? req.query.filter : 'all';
    if (!['all', 'decisions', 'artifacts'].includes(filterRaw)) {
      return res.status(400).json({ success: false, error: 'filter 参数无效' });
    }
    const limitRaw = Number(req.query.limit);
    const limit = Number.isFinite(limitRaw) ? Math.min(100, Math.max(1, Math.floor(limitRaw))) : 50;

    const params: any[] = [projectId];
    let where = 'project_id = $1';
    if (filterRaw === 'decisions') where += ` AND message_kind = 'decision_needed'`;
    if (filterRaw === 'artifacts') where += ` AND message_kind = 'artifact'`;
    const topicRaw = typeof req.query.topic === 'string' ? req.query.topic.trim() : '';
    if (topicRaw) {
      const normalizedTopic = normalizeTopicName(topicRaw);
      if (!normalizedTopic) {
        return res.status(400).json({ success: false, error: 'topic 参数无效' });
      }
      params.push(topicKey(normalizedTopic));
      where += ` AND id IN (
        SELECT cmt.message_id
        FROM chat_message_topics cmt
        JOIN chat_topics ct ON ct.id = cmt.topic_id
        WHERE cmt.project_id = $1 AND ct.normalized_name = $${params.length}
      )`;
    }

    if (req.query.before !== undefined && req.query.before !== '') {
      const before = String(req.query.before);
      if (isUuid(before)) {
        params.push(before);
        where += ` AND (created_at, id) < (
          SELECT created_at, id FROM chat_messages
          WHERE id = $${params.length} AND project_id = $1
        )`;
      } else {
        const date = new Date(before);
        if (Number.isNaN(date.getTime())) {
          return res.status(400).json({ success: false, error: 'before 参数无效' });
        }
        params.push(date.toISOString());
        where += ` AND created_at < $${params.length}::timestamptz`;
      }
    }

    params.push(limit + 1);
    const result = await query(
      `SELECT * FROM chat_messages
       WHERE ${where}
       ORDER BY created_at DESC, id DESC
       LIMIT $${params.length}`,
      params
    );
    const rows = result.rows || [];
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    pageRows.reverse();
    const messages = await presentMessages(pageRows, projectId);
    const typingActors = getTypingActors(projectId);
    res.json({ success: true, data: { messages, hasMore, typingActors } });
  } catch (error) {
    console.error('获取聊天消息错误:', error);
    res.status(500).json({ success: false, error: '获取聊天消息失败' });
  }
});

// GET /api/projects/:projectId/chat/typing
router.get('/:projectId/chat/typing', requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = String(req.params.projectId);
    const actors = getTypingActors(projectId);
    res.json({ success: true, data: { projectId, actors } });
  } catch (error) {
    console.error('获取回复中状态错误:', error);
    res.status(500).json({ success: false, error: '获取回复中状态失败' });
  }
});

// POST /api/projects/:projectId/chat/typing
router.post('/:projectId/chat/typing', requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = String(req.params.projectId);
    const userId = String(req.user.userId);
    const access = req.projectAccess as { projectId: string; teamId: string; isAdmin: boolean };
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};

    const activeRaw = body.active;
    if (activeRaw !== undefined && typeof activeRaw !== 'boolean') {
      return res.status(400).json({ success: false, error: 'active 必须为布尔值' });
    }
    const active = activeRaw === undefined ? true : activeRaw;

    const isAgentRaw = field(body, 'isAgent', 'is_agent');
    const asBotRaw = field(body, 'asBot', 'as_bot');
    const asAgentSeatRaw = field(body, 'asAgentSeatId', 'as_agent_seat_id', 'botId', 'bot_id');
    const botHandleRaw = field(body, 'botHandle', 'bot_handle');
    const botHandleParam =
      typeof botHandleRaw === 'string' && botHandleRaw.trim() ? botHandleRaw.trim() : null;

    let requestedSeatId: string | null = null;
    if (asAgentSeatRaw !== undefined && asAgentSeatRaw !== null && asAgentSeatRaw !== '') {
      if (typeof asAgentSeatRaw !== 'string' || !isUuid(asAgentSeatRaw)) {
        return res.status(400).json({ success: false, error: 'asAgentSeatId 无效' });
      }
      requestedSeatId = asAgentSeatRaw;
    }

    const isAgent =
      isAgentRaw === true ||
      asBotRaw === true ||
      asBotRaw === 'true' ||
      asBotRaw === 1 ||
      Boolean(requestedSeatId) ||
      Boolean(botHandleParam);

    const replyRaw = field(body, 'replyToMessageId', 'reply_to_message_id');
    let replyToMessageId: string | null = null;
    if (replyRaw !== undefined && replyRaw !== null && replyRaw !== '') {
      if (typeof replyRaw !== 'string' || !isUuid(replyRaw)) {
        return res.status(400).json({ success: false, error: 'replyToMessageId 无效' });
      }
      replyToMessageId = replyRaw;
    }

    // Resolve seat if agent mode requested
    let resolvedSeat: any = null;
    if (isAgent) {
      if (requestedSeatId) {
        const seatRes = await query(
          'SELECT * FROM project_agent_seats WHERE id = $1 AND project_id = $2',
          [requestedSeatId, projectId]
        );
        resolvedSeat = seatRes.rows?.[0] || null;
        if (!resolvedSeat) {
          return res.status(404).json({ success: false, error: 'Agent 席位不存在' });
        }
        if (String(resolvedSeat.owner_user_id ?? resolvedSeat.ownerUserId ?? '') !== userId) {
          return res.status(403).json({ success: false, error: '无权使用该 Agent 席位状态' });
        }
      } else {
        const mySeatsRes = await query(
          'SELECT * FROM project_agent_seats WHERE project_id = $1 AND owner_user_id = $2 ORDER BY created_at ASC',
          [projectId, userId]
        );
        const mySeats = mySeatsRes.rows || [];
        if (botHandleParam) {
          const want = normalizeMentionLabel(botHandleParam);
          resolvedSeat =
            mySeats.find((s: any) => {
              const h = normalizeMentionLabel(String(s.handle ?? ''));
              const d = normalizeMentionLabel(String(s.display_name ?? s.displayName ?? ''));
              return (h && h === want) || (d && d === want);
            }) || null;
          if (!resolvedSeat) {
            return res.status(404).json({ success: false, error: 'Agent 席位不存在' });
          }
        } else {
          resolvedSeat = mySeats[0] || null;
        }
      }
    }

    if (!active) {
      const actorKey = isAgent
        ? agentTypingActorKey(userId, resolvedSeat ? String(resolvedSeat.id) : null)
        : humanTypingActorKey(userId);
      const actors = clearTypingState({
        projectId,
        teamId: access.teamId,
        actorKey
      });
      return res.json({ success: true, data: { projectId, active: false, actors } });
    }

    let displayName = '';
    let avatarUrl: string | null = null;
    const agentSeatId = resolvedSeat ? String(resolvedSeat.id) : null;

    if (isAgent && resolvedSeat) {
      displayName = String(resolvedSeat.display_name ?? resolvedSeat.displayName ?? resolvedSeat.handle ?? 'AI 助手');
    } else {
      const userRes = await query('SELECT id, name, avatar_url FROM users WHERE id = $1 LIMIT 1', [userId]);
      const userRow = userRes.rows?.[0];
      displayName = String(userRow?.name ?? (isAgent ? 'AI 助手' : '成员'));
      avatarUrl = !isAgent && userRow?.avatar_url ? avatarUrlForUser(userId, userRow.avatar_url) : null;
    }

    const statusText = sanitizeTypingStatusText(field(body, 'statusText', 'status_text'));
    const ttlSeconds = field(body, 'ttlSeconds', 'ttl_seconds');
    const ttlMs = resolveTypingTtlMs(isAgent, ttlSeconds);

    const { actor, actors } = setTypingState({
      projectId,
      teamId: access.teamId,
      userId,
      displayName,
      avatarUrl,
      isAgent,
      agentSeatId,
      statusText,
      replyToMessageId,
      ttlMs
    });

    res.json({ success: true, data: { projectId, active: true, actor, actors } });
  } catch (error) {
    console.error('更新回复中状态错误:', error);
    res.status(500).json({ success: false, error: '更新回复中状态失败' });
  }
});

// POST /api/projects/:projectId/chat/messages
router.post('/:projectId/chat/messages', requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = String(req.params.projectId);
    const userId = String(req.user.userId);
    const access = req.projectAccess as { projectId: string; teamId: string; isAdmin: boolean };
    const broad = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};

    const contentRaw = broad.content;
    if (contentRaw !== undefined && contentRaw !== null && typeof contentRaw !== 'string') {
      return res.status(400).json({ success: false, error: '消息内容格式无效' });
    }
    const content = typeof contentRaw === 'string' ? contentRaw : '';

    const attachmentIdsRaw = field(broad, 'attachmentIds', 'attachment_ids');
    const attachmentIds: string[] = [];
    if (attachmentIdsRaw !== undefined && attachmentIdsRaw !== null) {
      if (!Array.isArray(attachmentIdsRaw)) {
        return res.status(400).json({ success: false, error: 'attachmentIds 格式无效' });
      }
      const seen = new Set<string>();
      for (const item of attachmentIdsRaw) {
        if (typeof item !== 'string' || !isUuid(item)) {
          return res.status(400).json({ success: false, error: '附件 ID 无效' });
        }
        if (!seen.has(item)) {
          seen.add(item);
          attachmentIds.push(item);
        }
      }
    }
    if (!content.trim() && attachmentIds.length === 0) {
      return res.status(400).json({ success: false, error: '消息内容或附件不能为空' });
    }

    const messageKindRaw = field(broad, 'messageKind', 'message_kind');
    const messageKind = messageKindRaw === undefined || messageKindRaw === null || messageKindRaw === ''
      ? 'chat'
      : String(messageKindRaw);
    if (!MESSAGE_KINDS.has(messageKind)) {
      return res.status(400).json({ success: false, error: 'messageKind 无效' });
    }

    const replyRaw = field(broad, 'replyToMessageId', 'reply_to_message_id');
    let replyToMessageId: string | null = null;
    if (replyRaw !== undefined && replyRaw !== null && replyRaw !== '') {
      if (typeof replyRaw !== 'string' || !isUuid(replyRaw)) {
        return res.status(400).json({ success: false, error: 'replyToMessageId 无效' });
      }
      replyToMessageId = replyRaw;
    }

    const asAgentSeatRaw = field(broad, 'asAgentSeatId', 'as_agent_seat_id', 'botId', 'bot_id');
    let asAgentSeatId: string | null = null;
    if (asAgentSeatRaw !== undefined && asAgentSeatRaw !== null && asAgentSeatRaw !== '') {
      if (typeof asAgentSeatRaw !== 'string' || !isUuid(asAgentSeatRaw)) {
        return res.status(400).json({ success: false, error: 'asAgentSeatId 无效' });
      }
      asAgentSeatId = asAgentSeatRaw;
    }
    const botHandleRaw = field(broad, 'botHandle', 'bot_handle');
    const botHandleParam =
      typeof botHandleRaw === 'string' && botHandleRaw.trim() ? botHandleRaw.trim() : null;
    const asBotRaw = field(broad, 'asBot', 'as_bot');
    const asBot = asBotRaw === true || asBotRaw === 'true' || asBotRaw === 1;

    const taskIdRaw = field(broad, 'taskId', 'task_id');
    let contextTaskId: string | null = null;
    if (taskIdRaw !== undefined && taskIdRaw !== null && taskIdRaw !== '') {
      if (typeof taskIdRaw !== 'string' || !isUuid(taskIdRaw)) {
        return res.status(400).json({ success: false, error: 'taskId 无效' });
      }
      contextTaskId = taskIdRaw;
    }

    const runnerTaskIdRaw = field(broad, 'runnerTaskId', 'runner_task_id');
    let runnerTaskId: string | null = null;
    if (runnerTaskIdRaw !== undefined && runnerTaskIdRaw !== null && runnerTaskIdRaw !== '') {
      if (typeof runnerTaskIdRaw !== 'string' || !isUuid(runnerTaskIdRaw)) {
        return res.status(400).json({ success: false, error: 'runnerTaskId 无效' });
      }
      runnerTaskId = runnerTaskIdRaw;
    }

    let mentions: any[] = [];
    if (broad.mentions !== undefined && broad.mentions !== null) {
      if (!Array.isArray(broad.mentions)) {
        return res.status(400).json({ success: false, error: 'mentions 格式无效' });
      }
      mentions = broad.mentions;
    }

    // SECURITY REDLINE 1: 附件必须全部属于当前项目组，防止跨项目 IDOR。
    const attachmentById = new Map<string, any>();
    if (attachmentIds.length > 0) {
      const found = await query(
        `SELECT id, filename, mime_type, media_kind, size_bytes
         FROM chat_attachments
         WHERE id = ANY($1::uuid[]) AND project_id = $2`,
        [attachmentIds, projectId]
      );
      const foundIds = new Set((found.rows || []).map((row: any) => String(row.id)));
      if (foundIds.size !== attachmentIds.length || attachmentIds.some((id) => !foundIds.has(id))) {
        return res.status(403).json({
          success: false,
          error: '附件不存在或不属于当前项目组',
          code: 'ATTACHMENT_ACCESS_DENIED'
        });
      }
      for (const row of found.rows || []) attachmentById.set(String(row.id), row);
    }

    let parentRow: any = null;
    if (replyToMessageId) {
      const parent = await query(
        'SELECT * FROM chat_messages WHERE id = $1 AND project_id = $2',
        [replyToMessageId, projectId]
      );
      if (!parent.rows || parent.rows.length === 0) {
        return res.status(404).json({ success: false, error: '引用的消息不存在' });
      }
      parentRow = parent.rows[0];
    }

    const newMsgId = randomUUID();
    let senderType = 'user';
    let senderName = '';
    const senderUserById = new Map<string, any>();
    const senderSeatById = new Map<string, any>();
    let senderAgentSeatId: string | null = null;
    let seatRow: any = null;
    let taskRow: any = null;
    let rootThreadId: string;
    let round: number;

    if (asAgentSeatId || runnerTaskId || contextTaskId || asBot || botHandleParam) {
      let seatId = asAgentSeatId;
      let contextTaskRow: any = null;
      if (!seatId && runnerTaskId) {
        const taskLookup = await query(
          'SELECT * FROM agent_runner_tasks WHERE id = $1 AND project_id = $2',
          [runnerTaskId, projectId]
        );
        if (!taskLookup.rows || taskLookup.rows.length === 0) {
          return res.status(409).json({
            success: false,
            error: '任务已结束或已取消，无法回写',
            code: 'TASK_NOT_ACTIVE'
          });
        }
        seatId = String(taskLookup.rows[0].seat_id ?? '');
      } else if (!seatId && contextTaskId) {
        const taskLookup = await query(
          'SELECT * FROM agent_runner_tasks WHERE id = $1 AND project_id = $2',
          [contextTaskId, projectId]
        );
        contextTaskRow = taskLookup.rows?.[0] || null;
        if (!contextTaskRow) {
          return res.status(404).json({ success: false, error: '任务不存在' });
        }
        if (String(contextTaskRow.owner_user_id ?? contextTaskRow.ownerUserId ?? '') !== userId) {
          return res.status(403).json({ success: false, error: '无权以该任务的 Bot 席位发言' });
        }
        seatId = String(contextTaskRow.seat_id ?? '');
      }

      if (seatId) {
        if (!isUuid(seatId)) {
          return res.status(400).json({ success: false, error: 'asAgentSeatId 无效' });
        }
        const seatResult = await query(
          'SELECT * FROM project_agent_seats WHERE id = $1 AND project_id = $2',
          [seatId, projectId]
        );
        seatRow = seatResult.rows?.[0] || null;
      } else {
        await ensureProjectPersonalBots(projectId, access.teamId);
        const mySeatsRes = await query(
          'SELECT * FROM project_agent_seats WHERE project_id = $1 AND owner_user_id = $2 ORDER BY created_at ASC',
          [projectId, userId]
        );
        const mySeats = mySeatsRes.rows || [];
        if (botHandleParam) {
          const want = normalizeMentionLabel(botHandleParam);
          seatRow =
            mySeats.find((s: any) => {
              const h = normalizeMentionLabel(String(s.handle ?? ''));
              const d = normalizeMentionLabel(String(s.display_name ?? s.displayName ?? ''));
              return (h && h === want) || (d && d === want);
            }) || null;
        } else {
          seatRow = mySeats[0] || null;
        }
      }
      if (!seatRow) {
        return res.status(404).json({ success: false, error: 'Agent 席位不存在' });
      }
      if (String(seatRow.owner_user_id ?? seatRow.ownerUserId ?? '') !== userId) {
        return res.status(403).json({ success: false, error: '无权以该 Agent 席位发言' });
      }

      // SECURITY REDLINE 3: 只有仍处于 dispatched/running 的任务才能回写完成。
      if (runnerTaskId) {
        const completed = await query(
          `UPDATE agent_runner_tasks
           SET status = 'completed', completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
           WHERE id = $1 AND project_id = $2 AND owner_user_id = $3 AND seat_id = $4
             AND status IN ('dispatched', 'running')
           RETURNING *`,
          [runnerTaskId, projectId, userId, seatRow.id]
        );
        if (!completed.rows || completed.rows.length === 0) {
          return res.status(409).json({
            success: false,
            error: '任务已结束或已取消，无法回写',
            code: 'TASK_NOT_ACTIVE'
          });
        }
        taskRow = completed.rows[0];
      }

      senderType = 'agent';
      senderName = String(
        seatRow.display_name ?? seatRow.displayName ?? seatRow.handle ?? ''
      );
      senderAgentSeatId = String(seatRow.id);
      senderSeatById.set(String(seatRow.id), seatRow);
      if (
        normalizeBotDisplayIdentityMode(
          seatRow.display_identity_mode ?? seatRow.displayIdentityMode
        ) === 'account'
      ) {
        try {
          const boundUserRes = await query(
            'SELECT id, name, email, avatar_storage_key, avatar_updated_at FROM users WHERE id = $1',
            [userId]
          );
          const boundUser = boundUserRes.rows?.[0];
          if (boundUser?.id) {
            senderUserById.set(String(boundUser.id), boundUser);
          }
        } catch {
          // 兼容未模拟 users 查询的旧测试桩
        }
      }
      const effectiveTask = taskRow || contextTaskRow;
      rootThreadId = String(
        (effectiveTask?.root_thread_id ?? effectiveTask?.rootThreadId) ||
          (parentRow?.root_thread_id ?? parentRow?.rootThreadId) ||
          parentRow?.id ||
          newMsgId
      );
      round = effectiveTask
        ? Number(effectiveTask.round ?? 1)
        : Number(parentRow?.round ?? 0);
    } else {
      const userResult = await query(
        'SELECT id, name, email, avatar_storage_key, avatar_updated_at FROM users WHERE id = $1',
        [userId]
      );
      const userRow = userResult.rows?.[0] || {};
      if (userRow.id) {
        senderUserById.set(String(userRow.id), userRow);
      }
      const jwtUser = req.user || {};
      senderType = 'user';
      senderName = String(
        userRow.name || userRow.email || jwtUser.name || jwtUser.email || ''
      );
      rootThreadId = String(
        (parentRow?.root_thread_id ?? parentRow?.rootThreadId) ||
          parentRow?.id ||
          newMsgId
      );
      round = 0;
    }

    const inserted = await query(
      `INSERT INTO chat_messages (
         id, project_id, team_id, sender_user_id, sender_type, sender_agent_seat_id,
         sender_name, content, message_kind, reply_to_message_id, mentions_json,
         attachments_json, root_thread_id, round
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13, $14
       )
       RETURNING *`,
      [
        newMsgId,
        projectId,
        access.teamId,
        userId,
        senderType,
        senderAgentSeatId,
        senderName,
        content,
        messageKind,
        parentRow ? parentRow.id : null,
        JSON.stringify(mentions),
        JSON.stringify(attachmentIds),
        rootThreadId,
        round
      ]
    );
    const newRow = inserted.rows?.[0] || {
      id: newMsgId,
      project_id: projectId,
      team_id: access.teamId,
      sender_user_id: userId,
      sender_type: senderType,
      sender_agent_seat_id: senderAgentSeatId,
      sender_name: senderName,
      content,
      message_kind: messageKind,
      reply_to_message_id: parentRow ? parentRow.id : null,
      mentions_json: mentions,
      attachments_json: attachmentIds,
      root_thread_id: rootThreadId,
      round,
      created_at: new Date().toISOString()
    };

    const parentById = new Map<string, any>();
    if (parentRow) parentById.set(String(parentRow.id), parentRow);
    parentById.set(String(newRow.id), newRow);
    const messageTopics = mergeTopics(content, field(broad, 'topics'));
    if (messageTopics.length > 0) {
      await syncMessageTopics({
        projectId,
        teamId: access.teamId,
        messageId: String(newRow.id),
        userId: senderType === 'user' ? userId : null,
        topics: messageTopics
      });
      newRow.topics_json = messageTopics;
    }

    const formatted = formatChatMessage(newRow, projectId, parentById, attachmentById, senderUserById, new Map(), senderSeatById);

    clearTypingOnMessageSent({
      projectId,
      teamId: access.teamId,
      userId,
      senderType,
      agentSeatId: senderAgentSeatId
    });

    safeBroadcast({
      type: WSEventType.ChatMessageCreated,
      teamId: access.teamId,
      projectId,
      payload: formatted,
      timestamp: new Date(),
      userId
    });

    // Agent 回复完成回写任务后，同步广播任务状态变更。
    if (taskRow) {
      emitTaskUpdated(projectId, access.teamId, taskRow);
    }

    const parentAgentSeatId =
      parentRow &&
      String(parentRow.sender_type ?? parentRow.senderType ?? '').toLowerCase() === 'agent' &&
      (parentRow.sender_agent_seat_id ?? parentRow.senderAgentSeatId)
        ? String(parentRow.sender_agent_seat_id ?? parentRow.senderAgentSeatId)
        : null;

    // 任务派发与引用路由：显式 @Agent、handoff，或引用回复了 Bot 发出的消息时，查找项目 Bot 席位。
    const hasAgentMention = mentions.some((mention) => !isNonAgentMention(mention));
    // 单人 + 单 Bot 默认直聊：仅人类发送的普通消息、无任何显式 @、无引用回复时才考虑。
    const soloDirectCandidate =
      senderType === 'user' &&
      !senderAgentSeatId &&
      messageKind === 'chat' &&
      !parentRow &&
      !hasAnyExplicitMention(mentions, content);
    const needsSeatLookup =
      messageKind === 'handoff' ||
      hasAgentMention ||
      content.includes('@') ||
      Boolean(parentAgentSeatId) ||
      soloDirectCandidate;

    let activeSeats: any[] = [];
    let mentionedSeats: any[] = [];
    let repliedBotSeat: any = null;
    if (needsSeatLookup) {
      await ensureProjectPersonalBots(projectId, access.teamId);
      const seatsResult = await query(
        `SELECT * FROM project_agent_seats
         WHERE project_id = $1 AND enabled = TRUE
         ORDER BY created_at ASC`,
        [projectId]
      );
      activeSeats = seatsResult.rows || [];
      const accountModeOwnerIds = Array.from(
        new Set(
          activeSeats
            .filter(
              (s: any) =>
                normalizeBotDisplayIdentityMode(s.display_identity_mode ?? s.displayIdentityMode) === 'account' &&
                !(s.owner_name ?? s.ownerName) &&
                isUuid(String(s.owner_user_id ?? s.ownerUserId ?? ''))
            )
            .map((s: any) => String(s.owner_user_id ?? s.ownerUserId))
        )
      );
      if (accountModeOwnerIds.length > 0) {
        try {
          const ownersRes = await query(
            'SELECT id, name FROM users WHERE id = ANY($1::uuid[])',
            [accountModeOwnerIds]
          );
          const ownerNameById = new Map<string, string>();
          for (const u of ownersRes.rows || []) {
            if (u?.id && u?.name) ownerNameById.set(String(u.id), String(u.name));
          }
          for (const s of activeSeats) {
            const oid = String(s.owner_user_id ?? s.ownerUserId ?? '');
            if (!s.owner_name && ownerNameById.has(oid)) {
              s.owner_name = ownerNameById.get(oid);
            }
          }
        } catch {
          // 兼容未模拟 users 查询的测试桩
        }
      }
      mentionedSeats = resolveTargetSeats(activeSeats, mentions, content);
      if (parentAgentSeatId) {
        repliedBotSeat =
          activeSeats.find((s: any) => String(s.id) === parentAgentSeatId) || null;
      }
    }

    // 单人直聊优先。多人群聊仅向主动接收普通消息的唯一席位派发，复用任务、事件与回执。
    let soloDirectSeat: any = null;
    if (soloDirectCandidate && mentionedSeats.length === 0 && !repliedBotSeat) {
      const solo = await findSoloDirectBotSeat(projectId, access.teamId);
      if (solo) {
        soloDirectSeat =
          activeSeats.find((s: any) => String(s.id) === String(solo.id)) || solo;
      } else if (req.get('X-GTeam-Agent') !== '1' && req.user.kind !== 'agent') {
        soloDirectSeat = activeSeats.find((seat) =>
          seat.is_personal_bot === true && seat.receives_unaddressed === true && seat.enabled === true
        );
      }
      if (soloDirectSeat) mentionedSeats = [soloDirectSeat];
    }

    const messageCreatedAtIso = newRow.created_at
      ? new Date(newRow.created_at).toISOString()
      : new Date().toISOString();

    // 异步触发 Outgoing Webhook（不阻塞群聊发消息主链路）
    void dispatchChatOutgoingWebhooks({
      projectId,
      teamId: access.teamId,
      messageId: String(newRow.id),
      senderUserId: userId,
      senderName,
      senderType,
      content,
      mentions: soloDirectSeat
        ? [
            ...mentions,
            {
              kind: 'agent',
              id: String(soloDirectSeat.id),
              seatId: String(soloDirectSeat.id),
              ownerUserId: String(soloDirectSeat.owner_user_id ?? soloDirectSeat.ownerUserId ?? ''),
              label: String(
                soloDirectSeat.handle ||
                  soloDirectSeat.display_name ||
                  soloDirectSeat.displayName ||
                  ''
              )
            }
          ]
        : mentions,
      replyToMessageId: parentRow ? String(parentRow.id) : null,
      parentMessage: parentRow || null,
      parentBotSeatId: repliedBotSeat ? String(repliedBotSeat.id) : parentAgentSeatId,
      parentBotOwnerUserId: repliedBotSeat
        ? String(repliedBotSeat.owner_user_id ?? repliedBotSeat.ownerUserId ?? '')
        : null,
      parentBotHandle: repliedBotSeat
        ? String(
            repliedBotSeat.handle ||
              personalBotHandleForName(String(repliedBotSeat.display_name || 'bot'))
          )
        : null,
      mentionedBotOwnerUserIds: mentionedSeats
        .map((s: any) => String(s.owner_user_id ?? s.ownerUserId ?? ''))
        .filter(Boolean),
      createdAt: messageCreatedAtIso
    }).catch((err) => {
      console.error('触发 Outgoing Webhook 异常:', err);
    });

    // 为本地仅连 MCP 的个人 Bot 记录轻量拉取/长轮询事件（chat.mention / chat.reply）
    for (const mSeat of mentionedSeats) {
      const mSeatId = String(mSeat.id);
      if (senderAgentSeatId && senderAgentSeatId === mSeatId) continue;
      const mOwnerId = String(mSeat.owner_user_id ?? mSeat.ownerUserId ?? '');
      if (!mOwnerId) continue;
      const mHandle = String(
        mSeat.handle || personalBotHandleForName(String(mSeat.display_name || 'bot'))
      );
      void recordBotEvent({
        eventType: 'chat.mention',
        ownerUserId: mOwnerId,
        teamId: access.teamId,
        projectId,
        seatId: mSeatId,
        botHandle: mHandle,
        messageId: String(newRow.id),
        replyToMessageId: parentRow ? String(parentRow.id) : null,
        senderUserId: userId,
        senderName,
        senderType,
        content
      });
    }
    if (repliedBotSeat) {
      const rSeatId = String(repliedBotSeat.id);
      if (!(senderAgentSeatId && senderAgentSeatId === rSeatId)) {
        const rOwnerId = String(repliedBotSeat.owner_user_id ?? repliedBotSeat.ownerUserId ?? '');
        if (rOwnerId) {
          const rHandle = String(
            repliedBotSeat.handle ||
              personalBotHandleForName(String(repliedBotSeat.display_name || 'bot'))
          );
          void recordBotEvent({
            eventType: 'chat.reply',
            ownerUserId: rOwnerId,
            teamId: access.teamId,
            projectId,
            seatId: rSeatId,
            botHandle: rHandle,
            messageId: String(newRow.id),
            replyToMessageId: parentRow ? String(parentRow.id) : null,
            senderUserId: userId,
            senderName,
            senderType,
            content
          });
        }
      }
    }

    if (needsSeatLookup) {
      const targetSeats: any[] = [...mentionedSeats];
      if (
        repliedBotSeat &&
        !targetSeats.some((s: any) => String(s.id) === String(repliedBotSeat.id))
      ) {
        targetSeats.push(repliedBotSeat);
      }
      const max = getRunnerMaxRounds();
      for (const targetSeat of targetSeats) {
        const targetSeatId = String(targetSeat.id);
        if (senderAgentSeatId && senderAgentSeatId === targetSeatId) continue;
        const nextRound = senderType === 'agent' ? round + 1 : 1;
        const idempotencyKey = `${newMsgId}:${targetSeatId}`;
        const targetOwnerId = String(targetSeat.owner_user_id ?? targetSeat.ownerUserId);

        if (nextRound > max) {
          const escalated = await query(
            `INSERT INTO agent_runner_tasks (
               idempotency_key, project_id, team_id, seat_id, owner_user_id,
               trigger_message_id, reply_to_message_id, root_thread_id, round, status
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'escalated')
             ON CONFLICT (idempotency_key) DO NOTHING
             RETURNING *`,
            [
              idempotencyKey,
              projectId,
              access.teamId,
              targetSeatId,
              targetOwnerId,
              newMsgId,
              parentRow ? parentRow.id : null,
              rootThreadId,
              nextRound
            ]
          );

          const systemMessageId = randomUUID();
          const systemText = `自动协作已达到 ${max} 轮上限，请人工拍板确认下一步。`;
          const systemInsert = await query(
            `INSERT INTO chat_messages (
               id, project_id, team_id, sender_user_id, sender_type, sender_agent_seat_id,
               sender_name, content, message_kind, reply_to_message_id, mentions_json,
               attachments_json, root_thread_id, round
             ) VALUES (
               $1, $2, $3, NULL, 'agent', NULL, 'GTeam', $4, 'decision_needed', $5,
               '[]'::jsonb, '[]'::jsonb, $6, $7
             )
             RETURNING *`,
            [
              systemMessageId,
              projectId,
              access.teamId,
              systemText,
              newRow.id,
              rootThreadId,
              nextRound
            ]
          );
          const systemRow = systemInsert.rows?.[0] || {
            id: systemMessageId,
            project_id: projectId,
            team_id: access.teamId,
            sender_user_id: null,
            sender_type: 'agent',
            sender_agent_seat_id: null,
            sender_name: 'GTeam',
            content: systemText,
            message_kind: 'decision_needed',
            reply_to_message_id: newRow.id,
            mentions_json: [],
            attachments_json: [],
            root_thread_id: rootThreadId,
            round: nextRound,
            created_at: new Date().toISOString()
          };
          const systemFormatted = formatChatMessage(systemRow, projectId, parentById, new Map());
          safeBroadcast({
            type: WSEventType.ChatMessageCreated,
            teamId: access.teamId,
            projectId,
            payload: systemFormatted,
            timestamp: new Date()
          });
          const escalatedTask = escalated.rows?.[0];
          if (escalatedTask) {
            emitTaskUpdated(projectId, access.teamId, escalatedTask);
          }
          continue;
        }

        const taskInsert = await query(
          `INSERT INTO agent_runner_tasks (
             idempotency_key, project_id, team_id, seat_id, owner_user_id,
             trigger_message_id, reply_to_message_id, root_thread_id, round, status
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'queued')
           ON CONFLICT (idempotency_key) DO NOTHING
           RETURNING *`,
          [
            idempotencyKey,
            projectId,
            access.teamId,
            targetSeatId,
            targetOwnerId,
            newMsgId,
            parentRow ? parentRow.id : null,
            rootThreadId,
            nextRound
          ]
        );
        if (!taskInsert.rows || taskInsert.rows.length === 0) continue;
        let currentTask = taskInsert.rows[0];

        // 异步触发个人 Bot 的 bot_task.created Webhook（不阻塞任务创建与派发）
        const targetBotHandle = String(
          targetSeat.handle || personalBotHandleForName(String(targetSeat.display_name || 'bot'))
        );
        void dispatchBotTaskCreatedWebhooks({
          taskId: String(currentTask.id),
          projectId,
          teamId: access.teamId,
          seatId: targetSeatId,
          ownerUserId: targetOwnerId,
          botHandle: targetBotHandle,
          botDisplayName: String(targetSeat.display_name || targetBotHandle),
          messageId: String(newRow.id),
          replyToMessageId: parentRow ? String(parentRow.id) : null,
          senderUserId: userId,
          senderName,
          senderType,
          content,
          createdAt: currentTask.created_at
            ? new Date(currentTask.created_at).toISOString()
            : new Date().toISOString()
        }).catch((err) => {
          console.error('触发 bot_task.created Webhook 异常:', err);
        });
        void recordBotEvent({
          eventType: 'bot_task.created',
          ownerUserId: targetOwnerId,
          teamId: access.teamId,
          projectId,
          seatId: targetSeatId,
          botHandle: targetBotHandle,
          messageId: String(newRow.id),
          replyToMessageId: parentRow ? String(parentRow.id) : null,
          taskId: String(currentTask.id),
          senderUserId: userId,
          senderName,
          senderType,
          content
        });

        if (runnerIsOnline(targetOwnerId, projectId)) {
          const claim = await query(
            `UPDATE agent_runner_tasks
             SET status = 'dispatched', updated_at = CURRENT_TIMESTAMP
             WHERE id = $1 AND status = 'queued'
             RETURNING *`,
            [currentTask.id]
          );
          if (claim.rows && claim.rows.length > 0) {
            const claimed = claim.rows[0];
            const assignedPayload = await buildRunnerTaskAssignedPayload(claimed, formatted);
            const sent = pushRunner(
              targetOwnerId,
              projectId,
              WSEventType.RunnerTaskAssigned,
              assignedPayload
            );
            if (sent) {
              currentTask = claimed;
            } else {
              const rollback = await query(
                `UPDATE agent_runner_tasks
                 SET status = 'queued', updated_at = CURRENT_TIMESTAMP
                 WHERE id = $1 AND status = 'dispatched'
                 RETURNING *`,
                [claimed.id]
              );
              currentTask = rollback.rows?.[0] || { ...claimed, status: 'queued' };
            }
          }
        }
        const seatLabel = String(targetSeat.display_name ?? targetSeat.handle ?? 'Bot');
        const taskSummary = excerptOf(content);
        if (taskSummary) {
          try {
            await query(
              `UPDATE agent_runner_tasks SET summary = $1 WHERE id = $2`,
              [taskSummary, currentTask.id]
            );
            currentTask.summary = taskSummary;
          } catch {
            // 兼容旧单测 mock
          }
        }
        const updatedReactions = await upsertBotMessageReaction({
          projectId,
          teamId: access.teamId,
          messageId: String(newRow.id),
          seatId: targetSeatId,
          seatName: seatLabel,
          taskId: String(currentTask.id),
          emoji: '👀',
          code: 'bot_received',
          label: '已收到'
        });
        if (updatedReactions.length > 0) {
          formatted.reactions = updatedReactions;
          safeBroadcast({
            type: WSEventType.ChatReactionUpdated,
            teamId: access.teamId,
            projectId,
            payload: {
              projectId,
              messageId: String(newRow.id),
              reactions: updatedReactions
            },
            timestamp: new Date()
          });
        }
        // 先定向推送携带完整 topics / seatHandle 元数据的 runner:task_dispatch，
        // 再广播 runner:task_updated，确保 MCP 侧按 taskId 去重时保留完整元数据。
        const taskOwnerUserId = String(currentTask.owner_user_id ?? '');
        if (taskOwnerUserId) {
          try {
            pushToUsers([taskOwnerUserId], {
              type: WSEventType.RunnerTaskDispatch,
              teamId: access.teamId,
              projectId,
              payload: {
                taskId: String(currentTask.id),
                id: String(currentTask.id),
                projectId,
                teamId: access.teamId,
                seatId: targetSeatId,
                seatDisplayName: seatLabel,
                seatHandle: seatLabel,
                ownerUserId: taskOwnerUserId,
                triggerMessageId: String(newRow.id),
                content: String(newRow.content ?? ''),
                topics: formatted.topics ?? [],
                status: String(currentTask.status ?? 'queued'),
                decisionStatus: String(currentTask.decision_status ?? 'pending_claim')
              },
              timestamp: new Date()
            });
          } catch {
            // 忽略推送异常，不影响消息发送成功
          }
        }
        emitTaskUpdated(projectId, access.teamId, currentTask);
      }
    }

    res.status(201).json({ success: true, data: formatted });
  } catch (error) {
    console.error('发送聊天消息错误:', error);
    res.status(500).json({ success: false, error: '发送聊天消息失败' });
  }
});

const AGENT_RULE_TARGETS = ['AGENTS.md', 'CLAUDE.md', '.cursor/rules/gteam.mdc'];

function buildAgentRulesMarkdown(projectId: string, projectName: string): string {
  const title = projectName || projectId;
  return `# GTeam 协作规则（projectId: ${projectId}）

项目：${title}

你正在参与该项目的协作。请优先使用 GTeam 的精简 MCP 工具读写上下文、聊天、文档和任务（同时兼容旧版工具别名如 \`get_project_context\` / \`search_docs\` / \`read_doc\` / \`write_doc\` / \`report_progress\` / \`doctor\`），不要绕过权限直接操作服务器文件或数据库。

## MCP 工具与调用时机

1. \`gteam_context\`：开始任务或切换上下文时先调用，获取项目、成员、当前约束与最新动态（默认轻量化返回元数据，不带全文）。
2. \`gteam_chat_read\`：进入项目聊天或需要了解最近讨论、交接、决策时调用，读取最新消息和线程。
3. \`gteam_chat_send\`：需要同步进展、回复用户、交接工作或请求决策时调用；@ 指定成员或 Agent 时会触发协作任务。
4. \`gteam_docs_search\`：需要查找需求、方案、文档或历史决策时先检索（默认只返回路径、元数据与命中片段），避免重复劳动。
5. \`gteam_docs_read\`：按需阅读文档内容（支持 \`offset\`/\`limit\`、\`startLine\`/\`endLine\`、\`section\` 与 HTML 纯文本提取）。只读参考不计入任务领取，无需回填。
6. \`gteam_docs_write\`：产出或更新方案、记录与文档内容时调用，支持按 \`folderPath\` 指定目录，并遵守现有文档结构与阶段。
7. \`gteam_tasks\`（含 \`report_progress\`）：**默认收工方式**——领取任务、更新状态、回填完成（\`status="done"\` + \`note\`）或受阻（\`status="blocked"\`）时调用，保持状态与真实进展一致。\`create_draft\` / \`publish\` 仅在需要正式需求阶段版本交接、且由人工补齐验证项时使用。
8. \`gteam_rules_sync\`：初始化或需要将本协作规则同步到仓库规则文件（目标：${AGENT_RULE_TARGETS.join('、')}）时调用。
9. \`gteam_doctor\`（别名 \`doctor\`）：连接失败、令牌失效或环境异常时先调用自检，不泄露任何凭据。

## 自动执行约定

- 接到任务先调用 \`gteam_context\`，再按需调用 \`gteam_chat_read\` 与 \`gteam_docs_search\`。
- **只读不等于领取**：查阅参考文档无需回填；只有明确领取并动手做事时，才调用 \`gteam_tasks(action="report_progress")\` 或 \`report_progress\` 上报 \`claimed\`/\`in_progress\`，收尾时回填 \`done\` + \`note\`，并在 \`gteam_chat_send\` 简短同步。
- 做出重要决定、交付产物或需要人工确认时，及时在聊天中说明或发送决策消息。
- 写入文档前先检索与阅读，避免覆盖他人内容；修改后同步摘要到聊天。
- 协作轮次有限，信息不足或需要取舍时尽早向人类提问，不要空转。

## 安全红线

- 绝不要把访问令牌、API Key、密码、Cookie 或任何凭据写入规则文件、仓库、提交历史、聊天消息或文档。
- 不要尝试读取、打印或推测环境变量、密钥文件或其他项目的凭据。
- 不要绕过 GTeam 权限校验、管理后台或 AI 代理限制；不要访问未授权的项目与文档。
- 不要执行破坏性命令或提交敏感文件；规则文件只包含协作说明。
`;
}

// GET /api/projects/:projectId/agent-rules
router.get('/:projectId/agent-rules', requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = String(req.params.projectId);
    let projectName = '';
    try {
      const projectResult = await query('SELECT name FROM projects WHERE id = $1', [projectId]);
      projectName = String(projectResult.rows?.[0]?.name ?? '');
    } catch {
      projectName = '';
    }
    res.json({
      success: true,
      data: {
        projectId,
        projectName,
        version: 'v0.6-m2',
        targets: [...AGENT_RULE_TARGETS],
        markdown: buildAgentRulesMarkdown(projectId, projectName)
      }
    });
  } catch (error) {
    console.error('获取 Agent 规则错误:', error);
    res.status(500).json({ success: false, error: '获取 Agent 规则失败' });
  }
});

// GET /api/projects/:projectId/agent-seats
router.get('/:projectId/agent-seats', requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = String(req.params.projectId);
    const access = req.projectAccess as { projectId: string; teamId: string; isAdmin: boolean };
    await ensureProjectPersonalBots(projectId, access.teamId);
    const result = await query(
      `SELECT s.*, u.name AS owner_name, u.email AS owner_email,
              u.avatar_storage_key AS owner_avatar_storage_key,
              u.avatar_updated_at AS owner_avatar_updated_at
       FROM project_agent_seats s
       LEFT JOIN users u ON u.id = s.owner_user_id
       WHERE s.project_id = $1
       ORDER BY s.created_at ASC`,
      [projectId]
    );
    res.json({ success: true, data: (result.rows || []).map((row: any) => mapAgentSeat(row)) });
  } catch (error) {
    console.error('获取 Agent 席位错误:', error);
    res.status(500).json({ success: false, error: '获取 Agent 席位失败' });
  }
});

// Only a personal bot owned by the authenticated account can change its image.
// Reuse the authenticated image endpoint, never accept an external avatar URL.
router.put('/:projectId/agent-seats/me/avatar', requireProjectAccess, async (req: any, res: any) => {
  const projectId = String(req.params.projectId);
  const userId = String(req.user.userId);
  const image = req.body?.attachmentId;
  if (image !== null && (typeof image !== 'string' || !isUuid(image))) {
    return res.status(400).json({ success: false, error: '需要图片附件 ID，或传 null 恢复默认头像' });
  }
  try {
    const { teamId } = req.projectAccess;
    await ensureProjectPersonalBots(projectId, teamId);
    const result = await query(
      `UPDATE project_agent_seats SET avatar_attachment_id = $3, updated_at = NOW()
       WHERE project_id = $1 AND owner_user_id = $2 AND is_personal_bot = TRUE
         AND ($3::uuid IS NULL OR EXISTS (
           SELECT 1 FROM chat_attachments WHERE id = $3 AND project_id = $1
             AND uploader_user_id = $2 AND media_kind = 'image' AND size_bytes <= 5242880
         )) RETURNING id, avatar_attachment_id, display_identity_mode`,
      [projectId, userId, image]
    );
    const seat = result.rows[0];
    if (!seat) return res.status(403).json({ success: false, error: '需要本人在本项目上传的图片（最大 5 MB）及个人 Bot' });
    const data = {
      seatId: seat.id, avatarUrl: image ? attachmentUrl(projectId, image) : null,
      displayIdentityMode: seat.display_identity_mode
    };
    broadcastEvent({ type: WSEventType.BotAvatarUpdated, teamId, projectId, payload: data, timestamp: new Date() });
    return res.json({ success: true, data });
  } catch {
    return res.status(500).json({ success: false, error: '更新 Bot 头像失败' });
  }
});

// Opt in per project. The partial unique index serializes competing opt-ins.
router.put('/:projectId/agent-seats/me/default', requireProjectAccess, async (req: any, res: any) => {
  const projectId = String(req.params.projectId);
  const enabled = req.body?.enabled;
  if (typeof enabled !== 'boolean') return res.status(400).json({ success: false, error: '请指定开关状态' });
  try {
    const result = await query(
      `UPDATE project_agent_seats SET receives_unaddressed=$3, updated_at=NOW()
       WHERE project_id=$1 AND owner_user_id=$2 AND is_personal_bot AND (enabled OR NOT $3)
       RETURNING *`, [projectId, req.user.userId, enabled]
    );
    if (!result.rows.length) return res.status(409).json({ success: false, error: '请先开启本项目的个人 Bot 席位' });
    res.json({ success: true, data: mapAgentSeat(result.rows[0]) });
  } catch (error: any) {
    if (error?.code === '23505') return res.status(409).json({ success: false, error: '本项目已有默认 Bot，请先由原席位关闭接收' });
    res.status(500).json({ success: false, error: '更新默认 Bot 失败' });
  }
});

// PUT /api/projects/:projectId/agent-seats/me
router.put('/:projectId/agent-seats/me', requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = String(req.params.projectId);
    const userId = String(req.user.userId);
    const access = req.projectAccess as { projectId: string; teamId: string; isAdmin: boolean };
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};

    let displayName = String(field(body, 'displayName', 'display_name') ?? '').trim();
    if (!displayName) {
      try {
        const userRow = await query('SELECT id, name, email FROM users WHERE id = $1', [userId]);
        const row = userRow.rows?.[0];
        displayName = String(row?.name || row?.email || '').trim();
      } catch {
        // 忽略读取用户失败，使用默认名称
      }
    }
    if (!displayName) displayName = 'Agent';
    displayName = displayName.slice(0, 120);

    const roleLabel = String(field(body, 'roleLabel', 'role_label') ?? '').slice(0, 80);
    const runnerModeRaw = field(body, 'runnerMode', 'runner_mode');
    const runnerMode = runnerModeRaw === undefined || runnerModeRaw === null || runnerModeRaw === ''
      ? 'builtin_readonly'
      : String(runnerModeRaw);
    if (!RUNNER_MODES.has(runnerMode)) {
      return res.status(400).json({ success: false, error: 'runnerMode 无效' });
    }
    const enabledRaw = field(body, 'enabled');
    const enabled = enabledRaw === undefined
      ? true
      : !(enabledRaw === false || enabledRaw === 'false' || enabledRaw === 0);

    const adapterNameRaw = field(body, 'adapterName', 'adapter_name');
    const hasAdapterName = adapterNameRaw !== undefined;
    let adapterName: string | null = null;
    if (hasAdapterName) {
      if (adapterNameRaw === null || (typeof adapterNameRaw === 'string' && adapterNameRaw.trim() === '')) {
        adapterName = null;
      } else {
        adapterName = sanitizeAdapterName(adapterNameRaw);
        if (!adapterName) {
          return res.status(400).json({ success: false, error: 'adapterName 无效' });
        }
      }
    }

    const identityModeRaw = field(
      body,
      'displayIdentityMode',
      'display_identity_mode',
      'useBoundAccountIdentity',
      'use_bound_account_identity'
    );
    const hasIdentityMode = identityModeRaw !== undefined;
    let displayIdentityMode: 'bot' | 'account' = 'bot';
    if (hasIdentityMode) {
      const parsedMode = parseBotDisplayIdentityMode(identityModeRaw);
      if (!parsedMode) {
        return res.status(400).json({ success: false, error: 'displayIdentityMode 无效，仅支持 bot 或 account' });
      }
      displayIdentityMode = parsedMode;
    }

    const result = await query(
      `INSERT INTO project_agent_seats (
         project_id, team_id, owner_user_id, display_name, role_label, runner_mode, enabled, adapter_name, display_identity_mode
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $10)
       ON CONFLICT (project_id, owner_user_id)
       DO UPDATE SET
         display_name = EXCLUDED.display_name,
         role_label = EXCLUDED.role_label,
         runner_mode = EXCLUDED.runner_mode,
         enabled = EXCLUDED.enabled,
         receives_unaddressed = project_agent_seats.receives_unaddressed AND EXCLUDED.enabled,
         adapter_name = CASE WHEN $9::boolean THEN EXCLUDED.adapter_name ELSE project_agent_seats.adapter_name END,
         display_identity_mode = CASE WHEN $11::boolean THEN EXCLUDED.display_identity_mode ELSE project_agent_seats.display_identity_mode END,
         updated_at = CURRENT_TIMESTAMP
       RETURNING *`,
      [
        projectId,
        access.teamId,
        userId,
        displayName,
        roleLabel,
        runnerMode,
        enabled,
        adapterName,
        hasAdapterName,
        displayIdentityMode,
        hasIdentityMode
      ]
    );
    const row = result.rows?.[0];
    if (!row) {
      return res.status(500).json({ success: false, error: '保存 Agent 席位失败' });
    }
    if (hasIdentityMode && row.is_personal_bot !== false) {
      try {
        await query(
          'UPDATE users SET bot_display_identity_mode = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
          [displayIdentityMode, userId]
        );
      } catch {
        // 兼容未模拟该查询的测试桩
      }
    }
    await broadcastUserUpdated(userId, 'personal_bot');
    res.json({ success: true, data: mapAgentSeat(row) });
  } catch (error) {
    console.error('保存 Agent 席位错误:', error);
    res.status(500).json({ success: false, error: '保存 Agent 席位失败' });
  }
});

// GET /api/projects/:projectId/runner-tasks?status=active
router.get('/:projectId/runner-tasks', requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = String(req.params.projectId);
    const params: any[] = [projectId];
    let where = 'project_id = $1';
    const statusRaw = req.query.status;
    if (statusRaw !== undefined && statusRaw !== '') {
      const status = String(statusRaw);
      if (status === 'active') {
        where += ` AND status IN ('queued', 'dispatched', 'running')`;
      } else if (TASK_STATUSES.has(status)) {
        params.push(status);
        where += ` AND status = $${params.length}`;
      } else {
        return res.status(400).json({ success: false, error: 'status 参数无效' });
      }
    }
    const result = await query(
      `SELECT * FROM agent_runner_tasks
       WHERE ${where}
       ORDER BY created_at DESC
       LIMIT 100`,
      params
    );
    res.json({ success: true, data: (result.rows || []).map(mapRunnerTask) });
  } catch (error) {
    console.error('获取 Runner 任务错误:', error);
    res.status(500).json({ success: false, error: '获取 Runner 任务失败' });
  }
});

// POST /api/projects/:projectId/runner-tasks/:taskId/cancel
router.post('/:projectId/runner-tasks/:taskId/cancel', requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = String(req.params.projectId);
    const taskId = String(req.params.taskId);
    const userId = String(req.user.userId);
    const access = req.projectAccess as { projectId: string; teamId: string; isAdmin: boolean };
    if (!isUuid(taskId)) {
      return res.status(400).json({ success: false, error: '任务 ID 无效' });
    }

    const existing = await query(
      'SELECT * FROM agent_runner_tasks WHERE id = $1 AND project_id = $2',
      [taskId, projectId]
    );
    const task = existing.rows?.[0];
    if (!task) {
      return res.status(404).json({ success: false, error: 'Runner 任务不存在' });
    }
    const ownerId = String(task.owner_user_id ?? task.ownerUserId ?? '');
    if (ownerId !== userId && !access.isAdmin) {
      return res.status(403).json({ success: false, error: '只有任务所有者或管理员可以取消任务' });
    }

    const updated = await query(
      `UPDATE agent_runner_tasks
       SET status = 'canceled',
           decision_status = 'dismissed',
           completed_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND project_id = $2 AND status IN ('queued', 'dispatched', 'running')
       RETURNING *`,
      [taskId, projectId]
    );
    if (!updated.rows || updated.rows.length === 0) {
      return res.status(409).json({ success: false, error: '任务已结束或已取消', code: 'TASK_NOT_ACTIVE' });
    }
    const canceled = updated.rows[0];
    pushRunner(ownerId, projectId, WSEventType.RunnerCancel, {
      ...mapRunnerTask(canceled),
      taskId: String(canceled.id ?? ''),
      reason: 'canceled_by_user'
    });
    emitTaskUpdated(projectId, access.teamId, canceled);
    res.json({ success: true, data: mapRunnerTask(canceled) });
  } catch (error) {
    console.error('取消 Runner 任务错误:', error);
    res.status(500).json({ success: false, error: '取消 Runner 任务失败' });
  }
});

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      try {
        cb(null, chatAttachmentTmpDir());
      } catch (error) {
        cb(error as Error, '');
      }
    },
    filename: (_req, _file, cb) => {
      cb(null, `${randomUUID()}.tmp`);
    }
  }),
  limits: { fileSize: MAX_CHAT_VIDEO_BYTES, files: 1 }
});

function parseChatAttachmentUpload(req: any, res: any, next: any) {
  upload.single('file')(req, res, (err: any) => {
    if (err) {
      if (req.file?.path) {
        try {
          rmSync(req.file.path, { force: true });
        } catch {
          // ignore cleanup errors
        }
      }
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          success: false,
          error: '文件大小超过限制',
          code: 'ATTACHMENT_TOO_LARGE'
        });
      }
      return res.status(400).json({ success: false, error: '上传内容无效' });
    }
    next();
  });
}

// POST /api/projects/:projectId/chat/attachments
router.post(
  '/:projectId/chat/attachments',
  requireProjectAccess,
  parseChatAttachmentUpload,
  async (req: any, res: any) => {
    const file = req.file as
      | { path?: string; originalname?: string; mimetype?: string; size?: number }
      | undefined;
    const tmpPath = file?.path;
    let storageKey: string | null = null;
    try {
      const projectId = String(req.params.projectId);
      const userId = String(req.user.userId);
      const access = req.projectAccess as { projectId: string; teamId: string; isAdmin: boolean };
      if (!tmpPath) {
        return res.status(400).json({ success: false, error: '缺少上传文件' });
      }
      if (file?.size !== undefined && file.size > MAX_CHAT_VIDEO_BYTES) {
        return res.status(413).json({
          success: false,
          error: '文件大小超过限制',
          code: 'ATTACHMENT_TOO_LARGE'
        });
      }

      const decodedOriginalName = filenameFromPart(file?.originalname) ?? file?.originalname;
      const inspected = await inspectChatAttachmentFile(tmpPath, {
        declaredMime: file?.mimetype,
        filename: decodedOriginalName
      });
      const detected = inspected.detected;
      if (inspected.sizeBytes > detected.maxBytes) {
        return res.status(413).json({
          success: false,
          error: '文件大小超过限制',
          code: 'ATTACHMENT_TOO_LARGE'
        });
      }

      const quota = chatTeamQuotaBytes();
      const usage = await query(
        `SELECT COALESCE(SUM(size_bytes), 0)::bigint AS total
         FROM chat_attachments WHERE team_id = $1`,
        [access.teamId]
      );
      const used = Number(usage.rows?.[0]?.total ?? 0);
      if (used + inspected.sizeBytes > quota) {
        return res.status(413).json({
          success: false,
          error: '团队附件存储空间已满',
          code: 'STORAGE_QUOTA_EXCEEDED'
        });
      }

      const attachmentId = randomUUID();
      const filename = normalizeChatAttachmentFilename(decodedOriginalName, detected);
      storageKey = await moveTempAttachmentToStorage(tmpPath, detected.ext);
      try {
        const inserted = await query(
          `INSERT INTO chat_attachments (
             id, project_id, team_id, uploader_user_id, filename, mime_type,
             media_kind, size_bytes, storage_key, sha256
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           RETURNING *`,
          [
            attachmentId,
            projectId,
            access.teamId,
            userId,
            filename,
            detected.mimeType,
            detected.mediaKind,
            inspected.sizeBytes,
            storageKey,
            inspected.sha256
          ]
        );
        const row = inserted.rows?.[0] || {
          id: attachmentId,
          filename,
          mime_type: detected.mimeType,
          media_kind: detected.mediaKind,
          size_bytes: inspected.sizeBytes
        };
        res.status(201).json({
          success: true,
          data: mapChatAttachment(row, projectId)
        });
      } catch (error) {
        await removeChatAttachmentFile(storageKey).catch(() => undefined);
        storageKey = null;
        throw error;
      }
    } catch (error) {
      console.error('上传聊天附件错误:', error);
      res.status(500).json({ success: false, error: '上传聊天附件失败' });
    } finally {
      if (tmpPath) {
        try {
          rmSync(tmpPath, { force: true });
        } catch {
          // ignore cleanup errors
        }
      }
    }
  }
);

// GET /api/projects/:projectId/chat/attachments/:attachmentId
router.get('/:projectId/chat/attachments/:attachmentId', requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = String(req.params.projectId);
    const attachmentId = String(req.params.attachmentId);
    if (!isUuid(attachmentId)) {
      return res.status(400).json({ success: false, error: '附件 ID 无效' });
    }
    const result = await query('SELECT * FROM chat_attachments WHERE id = $1', [attachmentId]);
    const row = result.rows?.[0];
    if (!row || String(row.project_id) !== projectId) {
      return res.status(404).json({ success: false, error: '附件不存在' });
    }
    let filePath: string;
    let totalSize: number;
    try {
      const resolved = await resolveExistingChatAttachmentPath(String(row.storage_key));
      filePath = resolved.filePath;
      totalSize = resolved.size;
    } catch {
      return res.status(404).json({ success: false, error: '附件文件不存在' });
    }

    const range = parseSingleByteRange(req.headers.range as string | undefined, totalSize);

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', 'sandbox');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Accept-Ranges', 'bytes');

    if (range.kind === 'invalid') {
      res.status(416).setHeader('Content-Range', `bytes */${totalSize}`);
      return res.end();
    }

    const mediaKind = String(row.media_kind || 'file');
    const rawMime = String(row.mime_type || 'application/octet-stream');
    const mimeType = mediaKind === 'file' ? sanitizeDownloadMime(rawMime) : rawMime;
    const forceAttachment =
      mediaKind === 'file' ||
      String(req.query?.download || '') === '1' ||
      String(req.query?.disposition || '').toLowerCase() === 'attachment';
    res.setHeader('Content-Type', mimeType);
    res.setHeader(
      'Content-Disposition',
      contentDisposition(String(row.filename || 'attachment'), forceAttachment ? 'attachment' : 'inline')
    );

    if (range.kind === 'range') {
      const { start, end } = range;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
      res.setHeader('Content-Length', String(end - start + 1));
      const stream = createReadStream(filePath, { start, end });
      stream.on('error', () => {
        if (!res.headersSent) {
          res.status(404).json({ success: false, error: '附件文件不存在' });
        } else {
          res.destroy();
        }
      });
      stream.pipe(res);
      return;
    }

    res.status(200);
    res.setHeader('Content-Length', String(totalSize));
    if (totalSize === 0) {
      return res.end();
    }
    const stream = createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) {
        res.status(404).json({ success: false, error: '附件文件不存在' });
      } else {
        res.destroy();
      }
    });
    stream.pipe(res);
  } catch (error) {
    console.error('获取聊天附件错误:', error);
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: '获取聊天附件失败' });
    } else {
      res.destroy();
    }
  }
});

async function dispatchQueuedTasksForOwner(userId: string, projectIds: string[]) {
  const validIds = (Array.isArray(projectIds) ? projectIds : []).filter((id) => isUuid(id));
  if (validIds.length === 0) return;
  try {
    const pending = await query(
      `SELECT * FROM agent_runner_tasks
       WHERE owner_user_id = $1 AND project_id = ANY($2::uuid[])
         AND status = 'queued'
         AND created_at > NOW() - INTERVAL '24 hours'
       ORDER BY created_at ASC
       LIMIT 20`,
      [userId, validIds]
    );
    for (const row of pending.rows || []) {
      const claim = await query(
        `UPDATE agent_runner_tasks
         SET status = 'dispatched', updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND status = 'queued'
         RETURNING *`,
        [row.id]
      );
      if (!claim.rows || claim.rows.length === 0) continue;
      const task = claim.rows[0];
      const ownerId = String(task.owner_user_id ?? task.ownerUserId ?? userId);
      const projectId = String(task.project_id ?? task.projectId ?? row.project_id);
      let fallbackMsg: any = undefined;
      if (task.trigger_message_id) {
        try {
          const trigger = await query(
            'SELECT * FROM chat_messages WHERE id = $1 AND project_id = $2',
            [task.trigger_message_id, projectId]
          );
          const triggerRow = trigger.rows?.[0];
          if (triggerRow) {
            fallbackMsg = {
              id: String(triggerRow.id ?? ''),
              senderName: String(triggerRow.sender_name ?? triggerRow.senderName ?? ''),
              senderType: String(triggerRow.sender_type ?? triggerRow.senderType ?? 'user'),
              content: String(triggerRow.content ?? ''),
              attachments: []
            };
          }
        } catch {
          fallbackMsg = undefined;
        }
      }
      const assignedPayload = await buildRunnerTaskAssignedPayload(task, fallbackMsg);
      const sent = pushRunner(
        ownerId,
        projectId,
        WSEventType.RunnerTaskAssigned,
        assignedPayload
      );
      if (!sent) {
        await query(
          `UPDATE agent_runner_tasks
           SET status = 'queued', updated_at = CURRENT_TIMESTAMP
           WHERE id = $1 AND status = 'dispatched'
           RETURNING *`,
          [task.id]
        ).catch(() => undefined);
        break;
      }
      emitTaskUpdated(projectId, String(task.team_id ?? task.teamId ?? ''), task);
    }
  } catch (error) {
    console.error('派发离线排队任务错误:', error);
  }
}

export async function handleRunnerTaskStatus(userId: string, update: RunnerTaskStatusUpdate) {
  if (!isUuid(update.taskId)) return;
  try {
    const updated = await query(
      `UPDATE agent_runner_tasks
       SET status = $1::text,
           decision_status = CASE
             WHEN $1::text IN ('failed', 'canceled', 'timed_out')
               AND COALESCE(decision_status, 'pending_claim') IN ('pending_claim', 'in_progress')
               THEN 'dismissed'
             ELSE decision_status
           END,
           error_message = $2,
           updated_at = CURRENT_TIMESTAMP,
           completed_at = CASE
             WHEN $1::text IN ('failed', 'canceled', 'timed_out') THEN CURRENT_TIMESTAMP
             ELSE completed_at
           END
       WHERE id = $3 AND owner_user_id = $4 AND status IN ('dispatched', 'running')
       RETURNING *`,
      [update.status, update.error ?? null, update.taskId, userId]
    );
    const row = updated.rows?.[0];
    if (row) {
      emitTaskUpdated(
        String(row.project_id ?? row.projectId ?? ''),
        String(row.team_id ?? row.teamId ?? ''),
        row
      );
    }
  } catch (error) {
    console.error('更新 Runner 任务状态错误:', error);
  }
}

export function registerChatRunnerHandlers() {
  if (typeof setRunnerHandlers === 'function') {
    setRunnerHandlers({
      onRunnerOnline: dispatchQueuedTasksForOwner,
      onRunnerTaskStatus: handleRunnerTaskStatus
    });
  }
}

registerChatRunnerHandlers();


// GET /api/projects/:projectId/chat/topics?q=&limit=30
router.get('/:projectId/chat/topics', requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = String(req.params.projectId);
    const q = typeof req.query.q === 'string' ? req.query.q : undefined;
    const limitRaw = Number(req.query.limit);
    const limit = Number.isFinite(limitRaw) ? Math.min(100, Math.max(1, Math.floor(limitRaw))) : 30;
    const topics = await listProjectTopics(projectId, q, limit);
    res.json({ success: true, data: topics });
  } catch (error) {
    console.error('获取项目话题列表错误:', error);
    res.status(500).json({ success: false, error: '获取项目话题列表失败' });
  }
});

// POST /api/projects/:projectId/chat/messages/:messageId/reactions
router.post('/:projectId/chat/messages/:messageId/reactions', requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = String(req.params.projectId);
    const messageId = String(req.params.messageId);
    const userId = String(req.user.userId);
    const access = req.projectAccess as { projectId: string; teamId: string; isAdmin: boolean };
    if (!isUuid(messageId)) {
      return res.status(400).json({ success: false, error: 'messageId 无效' });
    }
    const emoji = String(field(req.body, 'emoji') ?? '').trim().slice(0, 32);
    const label = String(field(req.body, 'label') ?? '').trim().slice(0, 64);
    const code = String(field(req.body, 'code') ?? 'custom').trim().slice(0, 32) || 'custom';
    if (!emoji) {
      return res.status(400).json({ success: false, error: '缺少 emoji' });
    }
    const msgCheck = await query('SELECT id FROM chat_messages WHERE id = $1 AND project_id = $2', [messageId, projectId]);
    if (!msgCheck.rows || msgCheck.rows.length === 0) {
      return res.status(404).json({ success: false, error: '消息不存在' });
    }
    const userRes = await query('SELECT name, email FROM users WHERE id = $1', [userId]);
    const actorName = String(userRes.rows?.[0]?.name || userRes.rows?.[0]?.email || '成员');
    await query(
      `DELETE FROM chat_message_reactions
       WHERE message_id = $1 AND actor_type = 'user' AND actor_user_id = $2 AND emoji = $3`,
      [messageId, userId, emoji]
    );
    await query(
      `INSERT INTO chat_message_reactions (
         project_id, team_id, message_id, actor_type, actor_user_id, actor_name, emoji, code, label
       ) VALUES ($1, $2, $3, 'user', $4, $5, $6, $7, $8)`,
      [projectId, access.teamId, messageId, userId, actorName, emoji, code, label]
    );
    const loaded = await loadReactionsForMessages(projectId, [messageId]);
    const reactions = loaded.get(messageId) || [];
    safeBroadcast({
      type: WSEventType.ChatReactionUpdated,
      teamId: access.teamId,
      projectId,
      payload: { projectId, messageId, reactions },
      timestamp: new Date()
    });
    res.json({ success: true, data: reactions });
  } catch (error) {
    console.error('添加消息反应错误:', error);
    res.status(500).json({ success: false, error: '添加消息反应失败' });
  }
});

// DELETE /api/projects/:projectId/chat/messages/:messageId/reactions/:emoji
router.delete('/:projectId/chat/messages/:messageId/reactions/:emoji', requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = String(req.params.projectId);
    const messageId = String(req.params.messageId);
    const emoji = decodeURIComponent(String(req.params.emoji || '')).trim();
    const userId = String(req.user.userId);
    const access = req.projectAccess as { projectId: string; teamId: string; isAdmin: boolean };
    if (!isUuid(messageId) || !emoji) {
      return res.status(400).json({ success: false, error: '参数无效' });
    }
    await query(
      `DELETE FROM chat_message_reactions
       WHERE project_id = $1 AND message_id = $2 AND actor_type = 'user' AND actor_user_id = $3 AND emoji = $4`,
      [projectId, messageId, userId, emoji]
    );
    const loaded = await loadReactionsForMessages(projectId, [messageId]);
    const reactions = loaded.get(messageId) || [];
    safeBroadcast({
      type: WSEventType.ChatReactionUpdated,
      teamId: access.teamId,
      projectId,
      payload: { projectId, messageId, reactions },
      timestamp: new Date()
    });
    res.json({ success: true, data: reactions });
  } catch (error) {
    console.error('移除消息反应错误:', error);
    res.status(500).json({ success: false, error: '移除消息反应失败' });
  }
});

// POST /api/projects/:projectId/runner-tasks/:taskId/claim
router.post('/:projectId/runner-tasks/:taskId/claim', requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = String(req.params.projectId);
    const taskId = String(req.params.taskId);
    const userId = String(req.user.userId);
    const access = req.projectAccess as { projectId: string; teamId: string; isAdmin: boolean };
    if (!isUuid(taskId)) {
      return res.status(400).json({ success: false, error: 'taskId 无效' });
    }
    const claimedBy = String(field(req.body, 'claimedBy', 'claimed_by') ?? 'mcp').trim().slice(0, 64) || 'mcp';

    const existing = await query(
      'SELECT * FROM agent_runner_tasks WHERE id = $1 AND project_id = $2',
      [taskId, projectId]
    );
    const row = existing.rows?.[0];
    if (!row) {
      return res.status(404).json({ success: false, error: '任务不存在' });
    }
    if (String(row.owner_user_id) !== userId) {
      return res.status(403).json({ success: false, error: '只能认领自己的个人 Bot 任务' });
    }

    const claimed = await query(
      `UPDATE agent_runner_tasks
       SET status = 'running',
           decision_status = 'in_progress',
           claimed_by = $3,
           claimed_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1
         AND project_id = $2
         AND owner_user_id = $4
         AND COALESCE(decision_status, 'pending_claim') = 'pending_claim'
         AND status IN ('queued', 'dispatched')
       RETURNING *`,
      [taskId, projectId, claimedBy, userId]
    );
    if (!claimed.rows || claimed.rows.length === 0) {
      const curStatus = String(row.status ?? '').toLowerCase();
      const curDecision = String(row.decision_status ?? row.decisionStatus ?? 'pending_claim').toLowerCase();
      const ended =
        ['canceled', 'cancelled', 'failed', 'timed_out', 'completed'].includes(curStatus) ||
        ['approved', 'dismissed', 'ready_for_review'].includes(curDecision);
      return res.status(409).json({
        success: false,
        error: ended ? '该任务已结束或已取消，无法认领' : '该任务已被其他终端认领',
        code: ended ? 'TASK_ALREADY_ENDED' : 'TASK_ALREADY_CLAIMED'
      });
    }
    const updatedRow = claimed.rows[0];
    emitTaskUpdated(projectId, access.teamId, updatedRow);
    res.json({ success: true, data: mapRunnerTask(updatedRow) });
  } catch (error) {
    console.error('认领个人 Bot 任务错误:', error);
    res.status(500).json({ success: false, error: '认领任务失败' });
  }
});

// POST /api/projects/:projectId/runner-tasks/:taskId/complete
router.post('/:projectId/runner-tasks/:taskId/complete', requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = String(req.params.projectId);
    const taskId = String(req.params.taskId);
    const userId = String(req.user.userId);
    const access = req.projectAccess as { projectId: string; teamId: string; isAdmin: boolean };
    if (!isUuid(taskId)) {
      return res.status(400).json({ success: false, error: 'taskId 无效' });
    }
    const resultMarkdownRaw = field(req.body, 'resultMarkdown', 'result_markdown', 'content');
    const resultMarkdown = resultMarkdownRaw == null ? '' : String(resultMarkdownRaw);
    const resultDocIdRaw = field(req.body, 'resultDocId', 'result_doc_id');
    const resultDocId = resultDocIdRaw ? String(resultDocIdRaw).trim() : null;
    if (resultDocId && !isUuid(resultDocId)) {
      return res.status(400).json({ success: false, error: 'resultDocId 无效' });
    }
    if (!resultMarkdown.trim() && !resultDocId) {
      return res.status(400).json({ success: false, error: '请提供产出内容或关联文档' });
    }

    const existing = await query(
      'SELECT * FROM agent_runner_tasks WHERE id = $1 AND project_id = $2',
      [taskId, projectId]
    );
    const row = existing.rows?.[0];
    if (!row) {
      return res.status(404).json({ success: false, error: '任务不存在' });
    }
    if (String(row.owner_user_id) !== userId) {
      return res.status(403).json({ success: false, error: '只能提交自己的个人 Bot 任务产出' });
    }

    const updated = await query(
      `UPDATE agent_runner_tasks
       SET status = 'completed',
           decision_status = 'ready_for_review',
           result_markdown = $3,
           result_doc_id = $4,
           completed_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND project_id = $2 AND owner_user_id = $5
       RETURNING *`,
      [taskId, projectId, resultMarkdown, resultDocId, userId]
    );
    const updatedRow = updated.rows?.[0];
    if (!updatedRow) {
      return res.status(404).json({ success: false, error: '任务不存在' });
    }

    const seatRes = await query('SELECT id, display_name, handle, COALESCE(display_identity_mode, \'bot\') AS display_identity_mode, avatar_attachment_id FROM project_agent_seats WHERE id = $1', [updatedRow.seat_id]);
    const seatLabel = String(seatRes.rows?.[0]?.display_name || seatRes.rows?.[0]?.handle || 'Bot');
    const updatedReactions = await upsertBotMessageReaction({
      projectId,
      teamId: access.teamId,
      messageId: String(updatedRow.trigger_message_id),
      seatId: String(updatedRow.seat_id),
      seatName: seatLabel,
      taskId: String(updatedRow.id),
      emoji: '✅',
      code: 'bot_completed',
      label: '已产出'
    });
    if (updatedReactions.length > 0) {
      safeBroadcast({
        type: WSEventType.ChatReactionUpdated,
        teamId: access.teamId,
        projectId,
        payload: {
          projectId,
          messageId: String(updatedRow.trigger_message_id),
          reactions: updatedReactions
        },
        timestamp: new Date()
      });
    }

    const publishToChatRaw = field(req.body, 'publishToChat', 'publish_to_chat');
    const shouldPublishToChat =
      publishToChatRaw === true || publishToChatRaw === 'true' || publishToChatRaw === 1;
    let publishedMessage: any = null;
    if (shouldPublishToChat && resultMarkdown.trim()) {
      const msgId = randomUUID();
      const inserted = await query(
        `INSERT INTO chat_messages (
           id, project_id, team_id, sender_user_id, sender_type, sender_agent_seat_id,
           sender_name, content, message_kind, reply_to_message_id, mentions_json,
           attachments_json, root_thread_id, round
         ) VALUES (
           $1, $2, $3, $4, 'agent', $5, $6, $7, 'artifact', $8, '[]'::jsonb, '[]'::jsonb, $9, $10
         ) RETURNING *`,
        [
          msgId,
          projectId,
          access.teamId,
          userId,
          String(updatedRow.seat_id),
          seatLabel,
          resultMarkdown.trim(),
          updatedRow.trigger_message_id,
          updatedRow.root_thread_id || updatedRow.trigger_message_id,
          Number(updatedRow.round ?? 1)
        ]
      );
      const msgRow = inserted.rows?.[0];
      if (msgRow) {
        clearTypingOnMessageSent({
          projectId,
          teamId: access.teamId,
          userId: msgRow.sender_user_id ? String(msgRow.sender_user_id) : userId,
          senderType: 'agent',
          agentSeatId: msgRow.sender_agent_seat_id ? String(msgRow.sender_agent_seat_id) : null
        });
        const pubSeatMap = new Map<string, any>();
        const pubUserMap = new Map<string, any>();
        const pubSeat = seatRes.rows?.[0];
        if (pubSeat && updatedRow.seat_id) pubSeatMap.set(String(updatedRow.seat_id), pubSeat);
        if (normalizeBotDisplayIdentityMode(pubSeat?.display_identity_mode) === 'account') {
          const uRes = await query('SELECT id, name, avatar_storage_key, avatar_updated_at FROM users WHERE id = $1', [userId]).catch(() => ({ rows: [] }));
          if (uRes.rows?.[0]?.id) pubUserMap.set(String(uRes.rows[0].id), uRes.rows[0]);
        }
        publishedMessage = formatChatMessage(msgRow, projectId, new Map(), new Map(), pubUserMap, new Map(), pubSeatMap);
        safeBroadcast({
          type: WSEventType.ChatMessageCreated,
          teamId: access.teamId,
          projectId,
          payload: publishedMessage,
          timestamp: new Date()
        });
      }
    }

    emitTaskUpdated(projectId, access.teamId, updatedRow);
    const taskData = mapRunnerTask(updatedRow);
    res.json({
      success: true,
      data: publishedMessage ? { ...taskData, publishedMessage } : taskData
    });
  } catch (error) {
    console.error('提交个人 Bot 任务产出错误:', error);
    res.status(500).json({ success: false, error: '提交任务产出失败' });
  }
});

// POST /api/projects/:projectId/runner-tasks/:taskId/decision
router.post('/:projectId/runner-tasks/:taskId/decision', requireProjectAccess, async (req: any, res: any) => {
  try {
    const projectId = String(req.params.projectId);
    const taskId = String(req.params.taskId);
    const userId = String(req.user.userId);
    const access = req.projectAccess as { projectId: string; teamId: string; isAdmin: boolean };
    if (!isUuid(taskId)) {
      return res.status(400).json({ success: false, error: 'taskId 无效' });
    }
    const action = String(field(req.body, 'action') ?? '').trim();
    if (!['approve', 'dismiss', 'publish_to_chat'].includes(action)) {
      return res.status(400).json({ success: false, error: 'action 无效（支持 approve / dismiss / publish_to_chat）' });
    }

    const existing = await query(
      'SELECT * FROM agent_runner_tasks WHERE id = $1 AND project_id = $2',
      [taskId, projectId]
    );
    const row = existing.rows?.[0];
    if (!row) {
      return res.status(404).json({ success: false, error: '任务不存在' });
    }
    if (String(row.owner_user_id) !== userId) {
      return res.status(403).json({ success: false, error: '只能拍板自己的个人 Bot 任务' });
    }

    const nextDecision = action === 'dismiss' ? 'dismissed' : 'approved';
    const nextStatus = action === 'dismiss' ? 'canceled' : 'completed';
    const updated = await query(
      `UPDATE agent_runner_tasks
       SET status = $3,
           decision_status = $4,
           completed_at = COALESCE(completed_at, CURRENT_TIMESTAMP),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND project_id = $2 AND owner_user_id = $5
       RETURNING *`,
      [taskId, projectId, nextStatus, nextDecision, userId]
    );
    const updatedRow = updated.rows?.[0];
    if (!updatedRow) {
      return res.status(404).json({ success: false, error: '任务不存在' });
    }

    let publishedMessage: any = null;
    if (action === 'publish_to_chat') {
      const overrideContent = field(req.body, 'content');
      const replyText = String(overrideContent ?? updatedRow.result_markdown ?? '').trim();
      if (!replyText) {
        return res.status(400).json({ success: false, error: '无可发布到群聊的产出内容' });
      }
      const seatRes = updatedRow.seat_id
        ? await query(
            'SELECT id, display_name, handle, COALESCE(display_identity_mode, \'bot\') AS display_identity_mode, avatar_attachment_id FROM project_agent_seats WHERE id = $1 AND project_id = $2',
            [updatedRow.seat_id, projectId]
          ).catch(() => ({ rows: [] }))
        : { rows: [] };
      const seatRow = seatRes.rows?.[0] || null;
      let fallbackBotName = '';
      if (!seatRow) {
        const userRes = await query(
          'SELECT id, name, email FROM users WHERE id = $1',
          [userId]
        ).catch(() => ({ rows: [] }));
        const u = userRes.rows?.[0];
        fallbackBotName = personalBotHandleForName(u?.name || u?.email, userId);
      }
      const botSeatId = seatRow ? String(seatRow.id) : (updatedRow.seat_id ? String(updatedRow.seat_id) : null);
      const botSenderName = String(
        seatRow?.display_name || seatRow?.handle || fallbackBotName || 'Bot'
      );
      const msgId = randomUUID();
      const inserted = await query(
        `INSERT INTO chat_messages (
           id, project_id, team_id, sender_user_id, sender_type, sender_agent_seat_id,
           sender_name, content, message_kind, reply_to_message_id, mentions_json,
           attachments_json, root_thread_id, round
         ) VALUES (
           $1, $2, $3, $4, 'agent', $5, $6, $7, 'artifact', $8, '[]'::jsonb, '[]'::jsonb, $9, $10
         ) RETURNING *`,
        [
          msgId,
          projectId,
          access.teamId,
          userId,
          botSeatId,
          botSenderName,
          replyText,
          updatedRow.trigger_message_id,
          updatedRow.root_thread_id || updatedRow.trigger_message_id,
          Number(updatedRow.round ?? 1)
        ]
      );
      const msgRow = inserted.rows?.[0];
      if (msgRow) {
        const parentMap = new Map<string, any>();
        if (updatedRow.trigger_message_id) {
          try {
            const trigRes = await query(
              'SELECT id, sender_name, sender_type, sender_agent_seat_id, content, attachments_json FROM chat_messages WHERE id = $1 AND project_id = $2',
              [updatedRow.trigger_message_id, projectId]
            );
            if (trigRes.rows?.[0]) {
              parentMap.set(String(trigRes.rows[0].id), trigRes.rows[0]);
            }
          } catch {
            // 兼容旧单测 mock
          }
        }
        clearTypingOnMessageSent({
          projectId,
          teamId: access.teamId,
          userId: msgRow.sender_user_id ? String(msgRow.sender_user_id) : userId,
          senderType: 'agent',
          agentSeatId: msgRow.sender_agent_seat_id ? String(msgRow.sender_agent_seat_id) : null
        });
        const decSeatMap = new Map<string, any>();
        const decUserMap = new Map<string, any>();
        if (seatRow?.id) decSeatMap.set(String(seatRow.id), seatRow);
        if (normalizeBotDisplayIdentityMode(seatRow?.display_identity_mode) === 'account') {
          const uRes = await query('SELECT id, name, avatar_storage_key, avatar_updated_at FROM users WHERE id = $1', [userId]).catch(() => ({ rows: [] }));
          if (uRes.rows?.[0]?.id) decUserMap.set(String(uRes.rows[0].id), uRes.rows[0]);
        }
        publishedMessage = formatChatMessage(msgRow, projectId, parentMap, new Map(), decUserMap, new Map(), decSeatMap);
        safeBroadcast({
          type: WSEventType.ChatMessageCreated,
          teamId: access.teamId,
          projectId,
          payload: publishedMessage,
          timestamp: new Date()
        });
      }
    }

    emitTaskUpdated(projectId, access.teamId, updatedRow);
    res.json({
      success: true,
      data: {
        task: mapRunnerTask(updatedRow),
        publishedMessage
      }
    });
  } catch (error) {
    console.error('拍板个人 Bot 任务错误:', error);
    res.status(500).json({ success: false, error: '拍板任务失败' });
  }
});

export default router;
