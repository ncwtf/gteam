// AI 进度回填接口（MCP report_progress / 读取登记 / 桌面端「待回填」）
import { Router } from 'express';
import { isProgressStatus, normalizeProgressNote, ProgressItemType } from '@gteam/shared';
import { query } from '../db';
import { field, isUuid } from '../http';
import { loadProjectAccess, sendAccessError } from '../access';
import { authenticateToken } from './auth';
import {
  backfillRemindMinutes,
  checkItemAccess,
  listPendingWatches,
  mapProgress,
  mapWatch,
  recordProgress,
  recordWatch,
  resolveItem,
  emitProgressUpdated,
  progressMarker,
  ProgressKeyConflictError,
} from '../progress';

const router = Router();
router.use(authenticateToken);

function userIdOf(req: any): string {
  return req.user.userId;
}

function itemTypeOf(raw: unknown): ProgressItemType | undefined | null {
  if (raw === undefined || raw === null || raw === '') return undefined;
  return raw === 'document' || raw === 'requirement' ? raw : null;
}

function agentNameOf(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = normalizeProgressNote(raw, 100);
  return name || null;
}

async function loadItemForUser(req: any, res: any, action: 'read' | 'write') {
  const itemId = field(req.body ?? {}, 'itemId', 'item_id') ?? req.query.itemId;
  const itemType = itemTypeOf(field(req.body ?? {}, 'itemType', 'item_type') ?? req.query.itemType);
  if (typeof itemId !== 'string' || !isUuid(itemId)) {
    res.status(400).json({ success: false, error: 'itemId 无效（应为文档或需求 ID）' });
    return null;
  }
  if (itemType === null) {
    res.status(400).json({ success: false, error: 'itemType 只能是 document 或 requirement' });
    return null;
  }
  const item = await resolveItem({ query }, itemId, itemType);
  if (!item) {
    const folder = await query('SELECT project_id FROM folders WHERE id = $1', [itemId]);
    if (folder.rows.length && (await loadProjectAccess(userIdOf(req), folder.rows[0].project_id)).ok) {
      res.status(400).json({
        success: false,
        code: 'folder_not_progress_item',
        error: 'itemId 是文件夹 ID，不能直接回填。请用 gteam_docs_search 查找文件夹内的文档，将文档 ID 填入 itemId（itemType=document），或使用需求 ID（itemType=requirement）。'
      });
      return null;
    }
    res.status(404).json({ success: false, error: '条目不存在（不是文档也不是需求）' });
    return null;
  }
  const access = await checkItemAccess(userIdOf(req), item, action);
  if (!access.allowed) {
    res.status(access.status).json({ success: false, error: access.error });
    return null;
  }
  return item;
}

// MCP 读取/领取条目后登记：回填前在桌面端显示「待回填」
router.post('/watch', async (req, res) => {
  try {
    const item = await loadItemForUser(req, res, 'read');
    if (!item) return;
    const row = await recordWatch({ query }, userIdOf(req), item, agentNameOf(field(req.body, 'agentName', 'agent_name')));
    const team = await query('SELECT team_id FROM projects WHERE id = $1', [item.projectId]);
    if (row && !row.backfilled_at) {
      emitProgressUpdated(String(team.rows[0]?.team_id || ''), item.projectId, { itemType: item.itemType, itemId: item.itemId, pending: true });
    }
    res.json({ success: true, data: { ...mapWatch(row), remindAfterMinutes: backfillRemindMinutes() } });
  } catch (error) {
    console.error('登记待回填失败:', error);
    res.status(500).json({ success: false, error: '登记待回填失败' });
  }
});

// 回填进度：写进项目组「AI 进度回填」协作文档（+ 有行号时在条目本身下插子行），clientKey 幂等
router.post('/', async (req, res) => {
  try {
    const status = field(req.body, 'status');
    if (!isProgressStatus(status)) {
      return res.status(400).json({ success: false, error: 'status 只能是 claimed / in_progress / done / blocked / reference' });
    }
    const clientKey = field(req.body, 'clientKey', 'client_key');
    if (typeof clientKey !== 'string' || !/^[A-Za-z0-9._:-]{8,100}$/.test(clientKey)) {
      return res.status(400).json({ success: false, error: 'clientKey 无效（8-100 位字母数字）' });
    }
    const note = normalizeProgressNote(field(req.body, 'note'));
    if ((status === 'done' || status === 'blocked') && !note) {
      return res.status(400).json({ success: false, error: '完成/受阻必须写 note（做了什么 / 卡在哪里）' });
    }
    const rawLine = field(req.body, 'line');
    let line: number | null = null;
    if (rawLine !== undefined && rawLine !== null && rawLine !== '') {
      const n = Number(rawLine);
      if (!Number.isInteger(n) || n < 0 || n > 1_000_000) return res.status(400).json({ success: false, error: 'line 必须是 ≥0 的整数（从 0 开始，与 set_shared_task_item 一致）' });
      line = n;
    }
    const lineTextRaw = field(req.body, 'lineText', 'line_text');
    const lineText = typeof lineTextRaw === 'string' && lineTextRaw.trim() ? normalizeProgressNote(lineTextRaw, 300) : null;

    const item = await loadItemForUser(req, res, 'read');
    if (!item) return;
    const canWrite = line !== null ? (await checkItemAccess(userIdOf(req), item, 'write')).allowed : false;
    const result = await recordProgress({
      userId: userIdOf(req),
      item,
      status,
      note,
      clientKey,
      line,
      lineText,
      agentName: agentNameOf(field(req.body, 'agentName', 'agent_name')),
      canWriteItem: canWrite
    });
    res.json({ success: true, data: { ...result, itemTitle: item.title } });
  } catch (error) {
    if (error instanceof ProgressKeyConflictError) {
      return res.status(409).json({ success: false, error: error.message, code: 'client_key_conflict' });
    }
    console.error('回填进度失败:', error);
    res.status(500).json({ success: false, error: '回填进度失败' });
  }
});

// 读回：某条目的回填记录（最新在前）+ 仍待回填的读取登记；带 clientKey 时只查这一条
router.get('/', async (req, res) => {
  try {
    const item = await loadItemForUser(req, res, 'read');
    if (!item) return;
    const clientKey = typeof req.query.clientKey === 'string' ? req.query.clientKey : null;
    const rows = await query(
      `SELECT ip.*, u.name AS author_name FROM item_progress ip JOIN users u ON u.id = ip.author_id
       WHERE ip.item_type = $1 AND ip.item_id = $2 ${clientKey ? 'AND ip.client_key = $3 AND ip.author_id = $4' : ''}
       ORDER BY ip.created_at DESC LIMIT 50`,
      clientKey ? [item.itemType, item.itemId, clientKey, userIdOf(req)] : [item.itemType, item.itemId]
    );
    const watches = await query(
      `SELECT w.*, u.name AS reader_name FROM backfill_watches w JOIN users u ON u.id = w.reader_id
       WHERE w.item_type = $1 AND w.item_id = $2 AND w.backfilled_at IS NULL`,
      [item.itemType, item.itemId]
    );
    let logContains: boolean | null = null;
    if (clientKey && rows.rows[0]?.log_document_id) {
      const log = await query(`SELECT position($2 in content) > 0 AS found FROM documents WHERE id = $1`, [
        rows.rows[0].log_document_id,
        progressMarker(rows.rows[0].id)
      ]);
      logContains = Boolean(log.rows[0]?.found);
    }
    let inlineContains: boolean | null = null;
    if (clientKey && rows.rows[0]?.inline_written) {
      const doc = await query(`SELECT position($2 in content) > 0 AS found FROM documents WHERE id = $1`, [
        item.itemId,
        progressMarker(rows.rows[0].id)
      ]);
      inlineContains = Boolean(doc.rows[0]?.found);
    }
    res.json({
      success: true,
      data: {
        itemType: item.itemType,
        itemId: item.itemId,
        itemTitle: item.title,
        progress: rows.rows.map(mapProgress),
        pending: watches.rows.map(mapWatch),
        ...(clientKey ? { verify: { recorded: rows.rows.length > 0, logContains, inlineContains } } : {})
      }
    });
  } catch (error) {
    console.error('读取回填记录失败:', error);
    res.status(500).json({ success: false, error: '读取回填记录失败' });
  }
});

// 桌面端：项目组内所有「待回填」
router.get('/pending', async (req, res) => {
  try {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : '';
    const access = await loadProjectAccess(userIdOf(req), projectId);
    if (!access.ok) return sendAccessError(res, access);
    const items = await listPendingWatches({ query }, projectId);
    res.json({ success: true, data: { items, remindAfterMinutes: backfillRemindMinutes() } });
  } catch (error) {
    console.error('读取待回填失败:', error);
    res.status(500).json({ success: false, error: '读取待回填失败' });
  }
});

export default router;
