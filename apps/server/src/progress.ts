// AI 进度回填：report_progress 写到共享可见的位置（项目组「AI 进度回填」协作文档 + 条目本身），
// MCP 读过但没回填的条目显示「待回填」，超时提醒一次。
import {
  BACKFILL_REOPEN_GRACE_MINUTES,
  normalizeProgressNote,
  DEFAULT_BACKFILL_REMIND_MINUTES,
  PROGRESS_STATUS_LABELS,
  ProgressItemType,
  ProgressStatus,
  WSEventType
} from '@gteam/shared';
import type { PoolClient } from 'pg';
import { getClient, query } from './db';
import { loadProjectAccess } from './access';
import { PermissionChecker } from './permissions';
import { broadcastEvent, pushToUsers } from './websocket';
import { memberPermission } from './memberPermissions';
import { mapDocument } from './serialize';

export const PROGRESS_LOG_TITLE = 'AI 进度回填';
const PROGRESS_LOG_HEADER =
  '# AI 进度回填\n\n由 AI 通过 MCP 的 report_progress 自动追加，只增不改；每行末尾的「回填号」用于读回校验。\n\n';

/** 写进文档的回填号（可见文字，不用 HTML 注释：预览会把注释原样显示出来） */
export function progressMarker(progressId: string): string {
  return `回填号 #${String(progressId).replace(/-/g, '').slice(0, 10)}`;
}

interface Queryable {
  query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
}

export function backfillRemindMinutes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.GTEAM_BACKFILL_REMIND_MINUTES);
  if (Number.isFinite(raw) && raw >= 1 && raw <= 7 * 24 * 60) return Math.floor(raw);
  return DEFAULT_BACKFILL_REMIND_MINUTES;
}

/** 回填行里的时间：默认按 Asia/Shanghai 显示（团队所在时区），可用 GTEAM_TZ 改 */
export function formatProgressTime(date: Date, timeZone = process.env.GTEAM_TZ || 'Asia/Shanghai'): string {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(date);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
    return `${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
  } catch {
    return date.toISOString().slice(5, 16).replace('T', ' ') + 'Z';
  }
}

export interface ResolvedItem {
  itemType: ProgressItemType;
  itemId: string;
  projectId: string;
  title: string;
  ownerId: string | null;
  /** 图书馆文本文档（可以在条目本身下插子行） */
  inlineWritable: boolean;
  versioned: boolean;
  row: any;
}

export async function resolveItem(db: Queryable, itemId: string, itemType?: ProgressItemType): Promise<ResolvedItem | null> {
  if (itemType !== 'requirement') {
    const doc = await db.query('SELECT * FROM documents WHERE id = $1', [itemId]);
    const row = doc.rows[0];
    if (row && row.project_id) {
      const versioned = Boolean(row.author_id);
      return {
        itemType: 'document',
        itemId,
        projectId: row.project_id,
        title: String(row.title || ''),
        ownerId: (row.author_id || row.owner_id || null) as string | null,
        inlineWritable: !versioned && row.kind !== 'file' && typeof row.content === 'string',
        versioned,
        row
      };
    }
    if (itemType === 'document') return null;
  }
  const req = await db.query('SELECT * FROM requirements WHERE id = $1', [itemId]);
  const row = req.rows[0];
  if (!row || !row.project_id) return null;
  return {
    itemType: 'requirement',
    itemId,
    projectId: row.project_id,
    title: String(row.title || ''),
    ownerId: (row.created_by || row.assignee_id || null) as string | null,
    inlineWritable: false,
    versioned: false,
    row
  };
}

export type AccessResult = { allowed: true } | { allowed: false; status: number; error: string };

function fromPermission(permission: { allowed: boolean; reason?: string }): AccessResult {
  if (permission.allowed) return { allowed: true };
  const reason = permission.reason || '无权访问';
  const notFound = reason.includes('不存在') && !reason.includes('不是');
  return { allowed: false, status: notFound ? 404 : 403, error: reason };
}

/** 与读/写条目本身同一套权限：目录里的文档 / 版本文档按项目组成员，旧文档按分区，需求按需求权限 */
export async function checkItemAccess(userId: string, item: ResolvedItem, action: 'read' | 'write'): Promise<AccessResult> {
  if (item.itemType === 'requirement') {
    return fromPermission(await PermissionChecker.check({ userId, resourceType: 'requirement', resourceId: item.itemId, action }));
  }
  if (action === 'write' && !item.versioned && item.row.owner_id !== userId &&
      await memberPermission(item.projectId, 'document', item.itemId, userId) === 'read') {
    return { allowed: false, status: 403, error: '文档为只读' };
  }
  if (item.versioned || item.row.parent_type) {
    const access = await loadProjectAccess(userId, item.projectId);
    return access.ok ? { allowed: true } : { allowed: false, status: access.status, error: access.error };
  }
  return fromPermission(await PermissionChecker.check({ userId, resourceType: 'document', resourceId: item.itemId, action }));
}

function normalizeForMatch(line: string): string {
  return line
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
    .replace(/^\[[ xX]\]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function indentOf(line: string): string {
  return /^[ \t]*/.exec(line)?.[0] ?? '';
}

function indentWidth(indent: string): number {
  return indent.replace(/\t/g, '    ').length;
}

export type InsertChildResult =
  | { ok: true; content: string; insertedLine: number; matchedLine: number }
  | { ok: false; error: string };

/**
 * 在第 line 行（1 起）条目下面、它已有子行之后插入一行子项。只插入不改别的行。
 * expectedText 给了就核对该行文字；行号对不上（别人在上面插了行）时按文字找唯一匹配的行。
 */
export function insertChildLine(content: string, line: number, expectedText: string | undefined, childText: string): InsertChildResult {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(/\r?\n/);
  let idx = Number.isInteger(line) ? line - 1 : -1;
  const expected = expectedText ? normalizeForMatch(expectedText) : '';
  const matches = (i: number) => {
    const text = normalizeForMatch(lines[i] ?? '');
    return Boolean(expected) && (text === expected || text.startsWith(expected) || expected.startsWith(text) && text.length >= 4);
  };
  if (expected) {
    if (idx < 0 || idx >= lines.length || !matches(idx)) {
      const found = lines.map((_, i) => i).filter((i) => normalizeForMatch(lines[i]) === expected);
      if (found.length !== 1) {
        return {
          ok: false,
          error: found.length === 0 ? '找不到要回填的那一行（文档可能已被改动），请重新读取后再回填' : '同样文字的行不止一处，请重新读取后用准确行号回填'
        };
      }
      idx = found[0];
    }
  } else if (idx < 0 || idx >= lines.length || !lines[idx].trim()) {
    return { ok: false, error: '行号超出范围或是空行' };
  }
  const parentIndent = indentOf(lines[idx]);
  const parentWidth = indentWidth(parentIndent);
  let end = idx + 1;
  let bullet = '*';
  let childIndent = parentIndent.includes('\t') ? `${parentIndent}\t` : `${parentIndent}  `;
  let sawChild = false;
  while (end < lines.length && lines[end].trim() && indentWidth(indentOf(lines[end])) > parentWidth) {
    if (!sawChild) {
      const m = /^([ \t]*)([-*+])\s/.exec(lines[end]);
      if (m) {
        childIndent = m[1];
        bullet = m[2];
      }
      sawChild = true;
    }
    end += 1;
  }
  if (!sawChild) {
    const m = /^[ \t]*([-*+])\s/.exec(lines[idx]);
    if (m) bullet = m[1];
  }
  lines.splice(end, 0, `${childIndent}${bullet} ${childText}`);
  return { ok: true, content: lines.join(eol), insertedLine: end + 1, matchedLine: idx + 1 };
}

/** 同一项目组的所有回填共用这把锁，而且必须在碰任何文档行之前拿：顺序固定为 项目锁 → 条目行 → 日志行，不会互相等死。 */
async function lockProjectProgress(db: Queryable, projectId: string) {
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`gteam-progress-log:${projectId}`]);
}

/** 只认登记表里的那份日志；没有就由服务端建一份并登记。用户文档的 metadata 一律不看。 */
async function ensureProgressLog(db: Queryable, projectId: string, userId: string): Promise<any> {
  await lockProjectProgress(db, projectId);
  const registered = await db.query(
    `SELECT d.* FROM project_progress_logs l JOIN documents d ON d.id = l.document_id WHERE l.project_id = $1`,
    [projectId]
  );
  if (registered.rows[0]) return { row: registered.rows[0], created: false };
  const titles = [PROGRESS_LOG_TITLE, `${PROGRESS_LOG_TITLE}（自动）`, `${PROGRESS_LOG_TITLE}（自动 ${Date.now().toString(36)}）`];
  for (const title of titles) {
    const taken = await db.query(
      `SELECT 1 FROM documents WHERE project_id = $1 AND author_id IS NULL AND parent_type = 'project' AND parent_id IS NULL AND lower(title) = lower($2)`,
      [projectId, title]
    );
    if (taken.rows.length) continue;
    const inserted = await db.query(
      `INSERT INTO documents (project_id, title, content, partition, owner_id, metadata, kind, parent_type, parent_id, parent_stage)
       VALUES ($1, $2, $3, 'collaborative', $4, '{}'::jsonb, 'text', 'project', NULL, NULL)
       RETURNING *`,
      [projectId, title, PROGRESS_LOG_HEADER, userId]
    );
    await db.query('INSERT INTO project_progress_logs (project_id, document_id) VALUES ($1, $2)', [projectId, inserted.rows[0].id]);
    return { row: inserted.rows[0], created: true };
  }
  throw new Error('无法创建 AI 进度回填文档');
}

export interface RecordProgressInput {
  userId: string;
  item: ResolvedItem;
  status: ProgressStatus;
  note: string;
  clientKey: string;
  /** 行号从 0 开始（与桌面端、set_shared_task_item 一致） */
  line?: number | null;
  lineText?: string | null;
  agentName?: string | null;
  /** 调用方对条目本身有写权限时才在条目下插子行 */
  canWriteItem: boolean;
}

export function mapProgress(row: any) {
  return {
    id: row.id,
    projectId: row.project_id,
    itemType: row.item_type,
    itemId: row.item_id,
    line: row.line ?? null,
    lineText: row.line_text ?? null,
    authorId: row.author_id,
    authorName: row.author_name ?? null,
    agentName: row.agent_name ?? null,
    status: row.status,
    statusLabel: PROGRESS_STATUS_LABELS[row.status as ProgressStatus] ?? row.status,
    note: row.note ?? '',
    clientKey: row.client_key,
    logDocumentId: row.log_document_id ?? null,
    inlineWritten: Boolean(row.inline_written),
    createdAt: row.created_at
  };
}

function shortText(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** 同一个 clientKey 已经回填过另一个条目：不能把别的条目的结果当成这次的 */
export class ProgressKeyConflictError extends Error {
  constructor(public readonly otherTitle: string | null, public readonly otherItemType: string) {
    super(
      `这个 clientKey 已经用于回填另一个${otherItemType === 'requirement' ? '需求' : '条目'}${otherTitle ? `《${otherTitle}》` : ''}，不能用来回填别的条目；请换一个新的 clientKey 再回填`
    );
    this.name = 'ProgressKeyConflictError';
  }
}

function singleLine(text: unknown, max: number): string {
  return normalizeProgressNote(text, max);
}

async function describePriorItem(db: Queryable, prior: any): Promise<string | null> {
  try {
    const table = prior.item_type === 'requirement' ? 'requirements' : 'documents';
    const r = await db.query(`SELECT title FROM ${table} WHERE id = $1`, [prior.item_id]);
    return r.rows[0]?.title ? singleLine(r.rows[0].title, 80) : null;
  } catch {
    return null;
  }
}

const RETRYABLE_PG_CODES = new Set(['40P01', '40001']);

/** 死锁（40P01）/序列化失败（40001）时整笔事务重来，最多 4 次，带抖动退避。幂等键保证重试不会重复写。 */
export async function recordProgress(input: RecordProgressInput) {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      return await recordProgressOnce(input);
    } catch (error: any) {
      lastError = error;
      if (!RETRYABLE_PG_CODES.has(String(error?.code))) throw error;
      console.warn(`回填遇到 ${error.code}，第 ${attempt} 次重试`);
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt + Math.floor(Math.random() * 40)));
    }
  }
  throw lastError;
}

async function recordProgressOnce(input: RecordProgressInput) {
  const client: PoolClient = await getClient();
  const events: Array<() => void> = [];
  try {
    await client.query('BEGIN');
    // 先拿项目锁，再碰任何文档行（见 lockProjectProgress）
    await lockProjectProgress(client, input.item.projectId);
    const prior = await client.query(
      `SELECT ip.*, u.name AS author_name FROM item_progress ip JOIN users u ON u.id = ip.author_id
       WHERE ip.author_id = $1 AND ip.client_key = $2`,
      [input.userId, input.clientKey]
    );
    if (prior.rows[0]) {
      if (prior.rows[0].item_id !== input.item.itemId) {
        const otherTitle = await describePriorItem(client, prior.rows[0]);
        await client.query('ROLLBACK');
        throw new ProgressKeyConflictError(otherTitle, prior.rows[0].item_type);
      }
      await client.query('COMMIT');
      return { created: false, progress: mapProgress(prior.rows[0]), inline: { written: Boolean(prior.rows[0].inline_written) } };
    }
    const inserted = await client.query(
      `INSERT INTO item_progress (project_id, item_type, item_id, line, line_text, author_id, agent_name, status, note, client_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (author_id, client_key) DO NOTHING
       RETURNING *`,
      [
        input.item.projectId,
        input.item.itemType,
        input.item.itemId,
        input.line ?? null,
        input.lineText ?? null,
        input.userId,
        input.agentName ?? null,
        input.status,
        input.note,
        input.clientKey
      ]
    );
    if (!inserted.rows[0]) {
      await client.query('ROLLBACK');
      const again = await query(
        `SELECT ip.*, u.name AS author_name FROM item_progress ip JOIN users u ON u.id = ip.author_id
         WHERE ip.author_id = $1 AND ip.client_key = $2`,
        [input.userId, input.clientKey]
      );
      if (again.rows[0] && again.rows[0].item_id !== input.item.itemId) {
        throw new ProgressKeyConflictError(await describePriorItem({ query }, again.rows[0]), again.rows[0].item_type);
      }
      return { created: false, progress: mapProgress(again.rows[0]), inline: { written: Boolean(again.rows[0]?.inline_written) } };
    }
    const progressRow = inserted.rows[0];
    const team = await client.query('SELECT team_id FROM projects WHERE id = $1', [input.item.projectId]);
    const teamId = String(team.rows[0]?.team_id || '');
    const user = await client.query('SELECT name FROM users WHERE id = $1', [input.userId]);
    const authorName = singleLine(user.rows[0]?.name || '成员', 60) || '成员';
    const agentLabel = input.agentName ? singleLine(input.agentName, 60) : '';
    const who = agentLabel ? `${authorName}·${agentLabel}` : authorName;
    const when = formatProgressTime(new Date());
    const label = PROGRESS_STATUS_LABELS[input.status];
    const safeTitle = singleLine(input.item.title, 120);
    const where = input.item.itemType === 'requirement' ? `需求《${safeTitle}》` : `《${safeTitle}》`;
    const hasLine = input.line !== null && input.line !== undefined;
    const lineInfo = hasLine ? (input.lineText ? ` 那一行「${shortText(input.lineText, 40)}」` : ` 第 ${input.line} 行（从 0 数）`) : '';
    const noteText = input.note ? `：${input.note}` : '';

    let inline: { written: boolean; line?: number; reason?: string } = { written: false };
    if (hasLine && input.item.itemType === 'document' && input.status !== 'reference') {
      if (!input.item.inlineWritable) {
        inline = { written: false, reason: '该条目不是可编辑的文本文档，只写进了「AI 进度回填」' };
      } else if (!input.canWriteItem) {
        inline = { written: false, reason: '对该文档没有写权限，只写进了「AI 进度回填」' };
      } else {
        const locked = await client.query('SELECT * FROM documents WHERE id = $1 FOR UPDATE', [input.item.itemId]);
        const current = locked.rows[0];
        const child = `AI 回填 ${when} ${who}【${label}】${input.note ? input.note : ''} · ${progressMarker(progressRow.id)}`;
        const result = current ? insertChildLine(String(current.content ?? ''), Number(input.line) + 1, input.lineText ?? undefined, child) : { ok: false as const, error: '文档不存在' };
        if (result.ok) {
          const updated = await client.query(
            'UPDATE documents SET content = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *',
            [input.item.itemId, result.content]
          );
          inline = { written: true, line: result.insertedLine - 1 };
          const docRow = updated.rows[0];
          events.push(() => broadcastEvent({
            type: WSEventType.DocumentUpdated,
            teamId,
            projectId: input.item.projectId,
            payload: mapDocument(docRow),
            timestamp: new Date(),
            userId: input.userId
          }));
        } else {
          inline = { written: false, reason: result.error };
        }
      }
    }

    let logDocumentId: string | null = null;
    if (input.status !== 'reference') {
      const log = await ensureProgressLog(client, input.item.projectId, input.userId);
      const inlineNote = hasLine && input.item.itemType === 'document' && !inline.written ? '（条目里没写进去：' + (inline.reason || '未找到该行') + '）' : '';
      const entry = `- ${when} ${who}【${label}】${where}${lineInfo}${noteText}${inlineNote} · ${progressMarker(progressRow.id)}\n`;
      const appended = await client.query(
        `UPDATE documents
         SET content = CASE WHEN content = '' OR right(content, 1) = E'\\n' THEN content ELSE content || E'\\n' END || $2,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 RETURNING *`,
        [log.row.id, entry]
      );
      logDocumentId = log.row.id;
      const logRow = appended.rows[0];
      events.push(() => broadcastEvent({
        type: log.created ? WSEventType.DocumentCreated : WSEventType.DocumentUpdated,
        teamId,
        projectId: input.item.projectId,
        payload: mapDocument(logRow),
        timestamp: new Date(),
        userId: input.userId
      }));
    }

    const finalRow = await client.query(
      `UPDATE item_progress SET log_document_id = $2, inline_written = $3 WHERE id = $1 RETURNING *`,
      [progressRow.id, logDocumentId, inline.written]
    );
    await client.query(
      `INSERT INTO backfill_watches (project_id, item_type, item_id, reader_id, agent_name, backfilled_at)
       VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)
       ON CONFLICT (item_type, item_id, reader_id) DO UPDATE SET backfilled_at = CURRENT_TIMESTAMP`,
      [input.item.projectId, input.item.itemType, input.item.itemId, input.userId, input.agentName ?? null]
    );
    await client.query('COMMIT');

    for (const emit of events) {
      try { emit(); } catch (error) { console.error('推送回填事件失败:', error); }
    }
    emitProgressUpdated(teamId, input.item.projectId, { itemType: input.item.itemType, itemId: input.item.itemId, status: input.status });
    return {
      created: true,
      progress: mapProgress({ ...finalRow.rows[0], author_name: authorName }),
      inline
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function emitProgressUpdated(teamId: string, projectId: string, payload: Record<string, unknown>) {
  if (!teamId) return;
  broadcastEvent({ type: WSEventType.ProgressUpdated, teamId, projectId, payload, timestamp: new Date() });
}

export async function recordWatch(db: Queryable, userId: string, item: ResolvedItem, agentName?: string | null) {
  const grace = `${BACKFILL_REOPEN_GRACE_MINUTES} minutes`;
  const result = await db.query(
    `INSERT INTO backfill_watches (project_id, item_type, item_id, reader_id, agent_name)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (item_type, item_id, reader_id) DO UPDATE SET
       last_read_at = CURRENT_TIMESTAMP,
       agent_name = COALESCE(EXCLUDED.agent_name, backfill_watches.agent_name),
       first_read_at = CASE WHEN backfill_watches.backfilled_at IS NOT NULL
                             AND backfill_watches.backfilled_at < CURRENT_TIMESTAMP - $6::interval
                            THEN CURRENT_TIMESTAMP ELSE backfill_watches.first_read_at END,
       reminded_at = CASE WHEN backfill_watches.backfilled_at IS NOT NULL
                           AND backfill_watches.backfilled_at < CURRENT_TIMESTAMP - $6::interval
                          THEN NULL ELSE backfill_watches.reminded_at END,
       backfilled_at = CASE WHEN backfill_watches.backfilled_at IS NOT NULL
                             AND backfill_watches.backfilled_at < CURRENT_TIMESTAMP - $6::interval
                            THEN NULL ELSE backfill_watches.backfilled_at END
     RETURNING *`,
    [item.projectId, item.itemType, item.itemId, userId, agentName ?? null, grace]
  );
  return result.rows[0];
}

export function mapWatch(row: any) {
  return {
    id: row.id,
    projectId: row.project_id,
    itemType: row.item_type,
    itemId: row.item_id,
    itemTitle: row.item_title ?? null,
    readerId: row.reader_id,
    readerName: row.reader_name ?? null,
    agentName: row.agent_name ?? null,
    firstReadAt: row.first_read_at,
    lastReadAt: row.last_read_at,
    backfilledAt: row.backfilled_at ?? null,
    remindedAt: row.reminded_at ?? null,
    pending: !row.backfilled_at
  };
}

export async function listPendingWatches(db: Queryable, projectId: string) {
  const result = await db.query(
    `SELECT w.*, u.name AS reader_name,
            COALESCE(d.title, r.title) AS item_title
     FROM backfill_watches w
     JOIN users u ON u.id = w.reader_id
     LEFT JOIN documents d ON w.item_type = 'document' AND d.id = w.item_id
     LEFT JOIN requirements r ON w.item_type = 'requirement' AND r.id = w.item_id
     WHERE w.project_id = $1 AND w.backfilled_at IS NULL
     ORDER BY w.first_read_at ASC`,
    [projectId]
  );
  return result.rows.map(mapWatch);
}

/** 读过没回填、超过提醒时长的条目：给条目负责人和读取人各发一条站内提醒（每轮未回填只提醒一次） */
export async function sweepBackfillReminders(minutes = backfillRemindMinutes()): Promise<number> {
  const due = await query(
    `UPDATE backfill_watches SET reminded_at = CURRENT_TIMESTAMP
     WHERE id IN (
       SELECT id FROM backfill_watches
       WHERE backfilled_at IS NULL AND reminded_at IS NULL
         AND first_read_at < CURRENT_TIMESTAMP - $1::interval
       ORDER BY first_read_at ASC
       LIMIT 200
     )
     RETURNING *`,
    [`${minutes} minutes`]
  );
  let sent = 0;
  for (const watch of due.rows) {
    try {
      const item = await resolveItem({ query }, watch.item_id, watch.item_type);
      if (!item) continue;
      const meta = await query(
        `SELECT p.team_id, p.name AS project_name, u.name AS reader_name
         FROM projects p, users u WHERE p.id = $1 AND u.id = $2`,
        [watch.project_id, watch.reader_id]
      );
      const info = meta.rows[0];
      if (!info) continue;
      const hours = minutes % 60 === 0 ? `${minutes / 60} 小时` : `${minutes} 分钟`;
      const who = watch.agent_name ? `${info.reader_name} 的 AI（${watch.agent_name}）` : `${info.reader_name} 的 AI`;
      const what = item.itemType === 'requirement' ? `需求《${item.title}》` : `《${item.title}》`;
      const summary = `待回填：${who}读取/领取了${what}，超过 ${hours}还没有回填进度（report_progress）。`;
      const recipients = [...new Set([item.ownerId, watch.reader_id].filter((id): id is string => Boolean(id)))];
      const message = await query(
        `INSERT INTO messages (project_id, author_id, kind, requirement_id, summary)
         VALUES ($1, $2, 'note', $3, $4) RETURNING id`,
        [watch.project_id, watch.reader_id, item.itemType === 'requirement' ? item.itemId : null, summary]
      );
      const messageId = message.rows[0].id;
      const notificationIds: string[] = [];
      for (const userId of recipients) {
        const n = await query(
          'INSERT INTO notifications (message_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id',
          [messageId, userId]
        );
        if (n.rows[0]?.id) notificationIds.push(n.rows[0].id);
      }
      pushToUsers(recipients, {
        type: WSEventType.NotificationCreated,
        teamId: info.team_id,
        projectId: watch.project_id,
        payload: {
          notificationId: notificationIds[0] ?? null,
          messageId,
          kind: 'note',
          authorName: info.reader_name,
          authorRole: null,
          requirementTitle: item.itemType === 'requirement' ? item.title : null,
          projectName: info.project_name,
          summary
        },
        timestamp: new Date(),
        userId: watch.reader_id
      });
      emitProgressUpdated(info.team_id, watch.project_id, { itemType: item.itemType, itemId: item.itemId, reminded: true });
      sent += 1;
    } catch (error) {
      console.error('发送待回填提醒失败:', error);
    }
  }
  return sent;
}

export { emitProgressUpdated };
