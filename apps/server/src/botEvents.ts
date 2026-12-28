import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { query } from './db';
import { isUuid } from './http';
import { enqueueMcpEventsForBotEvent } from './mcp/events';

export type BotEventType = 'chat.mention' | 'chat.reply' | 'bot_task.created';

export interface BotEventRecord {
  id: number;
  cursor: string;
  eventUid: string;
  eventType: BotEventType;
  ownerUserId: string;
  teamId: string | null;
  projectId: string;
  projectName: string | null;
  botId: string | null;
  seatId: string | null;
  botHandle: string | null;
  messageId: string | null;
  replyToMessageId: string | null;
  taskId: string | null;
  senderUserId: string | null;
  senderName: string;
  senderType: string;
  content: string;
  createdAt: string;
}

export interface RecordBotEventInput {
  eventType: BotEventType;
  ownerUserId: string;
  teamId?: string | null;
  projectId: string;
  seatId?: string | null;
  botHandle?: string | null;
  messageId?: string | null;
  replyToMessageId?: string | null;
  taskId?: string | null;
  senderUserId?: string | null;
  senderName?: string;
  senderType?: string;
  content?: string;
  payload?: Record<string, unknown>;
}

export interface ListBotEventsOptions {
  ownerUserId: string;
  since?: string | null;
  botId?: string | null;
  botHandle?: string | null;
  projectId?: string | null;
  limit?: number;
}

export interface WaitForBotEventsOptions extends ListBotEventsOptions {
  waitMs?: number;
  signal?: AbortSignal;
}

export interface BotEventsFeedResult {
  events: BotEventRecord[];
  nextCursor: string;
  hasMore: boolean;
}

const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 20;
export const MAX_WAIT_MS = 25_000;
const RETENTION_DAYS = 14;
const PRUNE_INTERVAL_MS = 10 * 60 * 1000;

const emitter = new EventEmitter();
emitter.setMaxListeners(500);

let lastPruneAt = 0;

function channelForOwner(ownerUserId: string): string {
  return `bot-events:${ownerUserId}`;
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value.trim()) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return new Date().toISOString();
}

export function mapBotEventRow(row: any): BotEventRecord {
  const numId = Number(row.id ?? 0);
  const safeId = Number.isFinite(numId) && numId >= 0 ? numId : 0;
  const seatId = row.seat_id ?? row.seatId ?? row.bot_id ?? row.botId ?? null;
  return {
    id: safeId,
    cursor: String(safeId),
    eventUid: String(row.event_uid ?? row.eventUid ?? randomUUID()),
    eventType: String(row.event_type ?? row.eventType ?? 'chat.mention') as BotEventType,
    ownerUserId: String(row.owner_user_id ?? row.ownerUserId ?? ''),
    teamId: row.team_id ?? row.teamId ?? null,
    projectId: String(row.project_id ?? row.projectId ?? ''),
    projectName: row.project_name ?? row.projectName ?? null,
    botId: seatId ? String(seatId) : null,
    seatId: seatId ? String(seatId) : null,
    botHandle: row.bot_handle ?? row.botHandle ?? null,
    messageId: row.message_id ?? row.messageId ?? null,
    replyToMessageId: row.reply_to_message_id ?? row.replyToMessageId ?? null,
    taskId: row.task_id ?? row.taskId ?? null,
    senderUserId: row.sender_user_id ?? row.senderUserId ?? null,
    senderName: String(row.sender_name ?? row.senderName ?? ''),
    senderType: String(row.sender_type ?? row.senderType ?? 'user'),
    content: String(row.content ?? ''),
    createdAt: toIso(row.created_at ?? row.createdAt)
  };
}

function matchesEventFilter(event: BotEventRecord, opts: ListBotEventsOptions): boolean {
  if (opts.botId && event.seatId !== opts.botId) return false;
  if (
    opts.botHandle &&
    String(event.botHandle || '').trim().toLowerCase() !== opts.botHandle.trim().toLowerCase()
  ) {
    return false;
  }
  if (opts.projectId && event.projectId !== opts.projectId) return false;
  if (opts.since) {
    const trimmed = opts.since.trim();
    if (/^\d+$/.test(trimmed)) {
      const sinceId = Number(trimmed);
      if (Number.isFinite(sinceId) && event.id > 0 && event.id <= sinceId) return false;
    }
  }
  return true;
}

function maybePruneOldBotEvents(): void {
  const now = Date.now();
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = now;
  void query(
    `DELETE FROM bot_events WHERE created_at < NOW() - INTERVAL '${RETENTION_DAYS} days'`
  ).catch(() => {
    // 忽略清理异常或未模拟的 SQL
  });
}

export async function recordBotEvent(input: RecordBotEventInput): Promise<BotEventRecord | null> {
  if (!input.ownerUserId || !input.projectId) return null;
  const eventUid = randomUUID();
  const payload = input.payload && typeof input.payload === 'object' ? input.payload : {};

  try {
    const res = await query(
      `INSERT INTO bot_events (
         event_uid, event_type, owner_user_id, team_id, project_id,
         seat_id, bot_handle, message_id, reply_to_message_id, task_id,
         sender_user_id, sender_name, sender_type, content, payload_json
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9, $10,
         $11, $12, $13, $14, $15::jsonb
       )
       RETURNING *`,
      [
        eventUid,
        input.eventType,
        input.ownerUserId,
        input.teamId ?? null,
        input.projectId,
        input.seatId ?? null,
        input.botHandle ?? null,
        input.messageId ?? null,
        input.replyToMessageId ?? null,
        input.taskId ?? null,
        input.senderUserId ?? null,
        String(input.senderName ?? ''),
        String(input.senderType ?? 'user'),
        String(input.content ?? ''),
        JSON.stringify(payload)
      ]
    );
    const row = res?.rows?.[0];
    if (!row) return null;
    const record = mapBotEventRow(row);
    emitter.emit(channelForOwner(record.ownerUserId), record);
    maybePruneOldBotEvents();
    void enqueueMcpEventsForBotEvent(record).catch(() => {});
    return record;
  } catch (err) {
    if (!String((err as any)?.message || '').includes('未模拟的 SQL')) {
      console.error('写入 bot_events 失败:', err);
    }
    return null;
  }
}

export async function listBotEvents(options: ListBotEventsOptions): Promise<BotEventsFeedResult> {
  const limitRaw = Number(options.limit);
  const limit = Number.isFinite(limitRaw)
    ? Math.min(MAX_LIMIT, Math.max(1, Math.floor(limitRaw)))
    : DEFAULT_LIMIT;

  const params: any[] = [options.ownerUserId];
  const conditions: string[] = ['e.owner_user_id = $1'];

  const sinceRaw = typeof options.since === 'string' ? options.since.trim() : '';
  let numericSince: number | null = null;
  if (sinceRaw) {
    if (/^\d+$/.test(sinceRaw)) {
      numericSince = Number(sinceRaw);
      params.push(numericSince);
      conditions.push(`e.id > $${params.length}`);
    } else {
      const parsed = new Date(sinceRaw);
      if (!Number.isNaN(parsed.getTime())) {
        params.push(parsed.toISOString());
        conditions.push(`e.created_at > $${params.length}`);
      }
    }
  }

  if (options.botId && isUuid(options.botId)) {
    params.push(options.botId);
    conditions.push(`e.seat_id = $${params.length}`);
  }

  if (options.botHandle && options.botHandle.trim()) {
    params.push(options.botHandle.trim().toLowerCase());
    conditions.push(`LOWER(COALESCE(e.bot_handle, '')) = $${params.length}`);
  }

  if (options.projectId && isUuid(options.projectId)) {
    params.push(options.projectId);
    conditions.push(`e.project_id = $${params.length}`);
  }

  params.push(limit + 1);

  const res = await query(
    `SELECT e.*, p.name AS project_name
     FROM bot_events e
     LEFT JOIN projects p ON p.id = e.project_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY e.id ASC
     LIMIT $${params.length}`,
    params
  );

  const rows = res?.rows || [];
  const hasMore = rows.length > limit;
  const sliced = hasMore ? rows.slice(0, limit) : rows;
  const events = sliced.map(mapBotEventRow);

  let nextCursor = numericSince !== null ? String(numericSince) : '0';
  if (events.length > 0) {
    nextCursor = String(events[events.length - 1].id);
  } else if (numericSince === null) {
    try {
      const maxRes = await query(
        'SELECT COALESCE(MAX(id), 0) AS max_id FROM bot_events WHERE owner_user_id = $1',
        [options.ownerUserId]
      );
      const maxId = Number(maxRes?.rows?.[0]?.max_id ?? 0);
      if (Number.isFinite(maxId) && maxId >= 0) {
        nextCursor = String(maxId);
      }
    } catch {
      // 忽略异常，保留 '0'
    }
  }

  return { events, nextCursor, hasMore };
}

export async function waitForBotEvents(
  options: WaitForBotEventsOptions
): Promise<BotEventsFeedResult> {
  const initial = await listBotEvents(options);
  const waitMsRaw = Number(options.waitMs ?? 0);
  const waitMs = Number.isFinite(waitMsRaw)
    ? Math.min(MAX_WAIT_MS, Math.max(0, Math.floor(waitMsRaw)))
    : 0;

  if (initial.events.length > 0 || waitMs <= 0 || options.signal?.aborted) {
    return initial;
  }

  // 如果调用方没有传 since 且一开始没有事件，把 nextCursor 作为本次等待起点
  const effectiveOpts: ListBotEventsOptions = {
    ...options,
    since: options.since && options.since.trim() ? options.since.trim() : initial.nextCursor
  };

  return await new Promise<BotEventsFeedResult>((resolve) => {
    const channel = channelForOwner(options.ownerUserId);
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      emitter.off(channel, onEvent);
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
    };

    const finish = (result: BotEventsFeedResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const onAbort = () => {
      finish(initial);
    };

    const onEvent = (event: BotEventRecord) => {
      if (settled) return;
      if (!matchesEventFilter(event, effectiveOpts)) return;
      void listBotEvents(effectiveOpts)
        .then((fresh) => {
          if (fresh.events.length > 0) {
            finish(fresh);
          } else {
            finish({
              events: [event],
              nextCursor: String(event.id || initial.nextCursor),
              hasMore: false
            });
          }
        })
        .catch(() => {
          finish({
            events: [event],
            nextCursor: String(event.id || initial.nextCursor),
            hasMore: false
          });
        });
    };

    emitter.on(channel, onEvent);
    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => {
      finish(initial);
    }, waitMs);
  });
}

export function __emitBotEventForTest(event: BotEventRecord): void {
  emitter.emit(channelForOwner(event.ownerUserId), event);
}
