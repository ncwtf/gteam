import crypto from 'crypto';
import { Router, Request } from 'express';
import { query } from '../db';
import { field, isUuid } from '../http';
import { normalizeItemStatus, toggleTaskAtLine } from '../taskListMarkdown';
import { authenticateToken } from './auth';
import {
  authorizeDocument,
  emitDocumentUpdated,
  loadDocumentRow
} from '../documentAccess';
import {
  canAccessReferencedImage,
  recordShareView
} from '../shareAccess';
import { sendDocumentContent } from '../documentContent';

const router = Router();

const MARKDOWN_MAX = 200_000;
const MAX_SHARE_SECONDS = 7 * 24 * 60 * 60; // 7d

function requestOrigin(req: Request): string {
  const xfProto = req.get('x-forwarded-proto');
  const xfHost = req.get('x-forwarded-host');
  const protocol =
    (typeof xfProto === 'string' && xfProto.split(',')[0].trim()) || req.protocol || 'http';
  const host =
    (typeof xfHost === 'string' && xfHost.split(',')[0].trim()) || req.get('host') || 'localhost';
  return `${protocol}://${host}`;
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function mintShareToken(): { token: string; tokenHash: string } {
  const token = crypto.randomBytes(32).toString('base64url');
  return { token, tokenHash: hashToken(token) };
}

function asMarkdown(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function validateMarkdown(value: unknown): { ok: true; markdown: string } | { ok: false; error: string } {
  if (typeof value !== 'string') {
    return { ok: false, error: 'markdown 必须是字符串' };
  }
  if (value.length > MARKDOWN_MAX) {
    return { ok: false, error: `markdown 不能超过 ${MARKDOWN_MAX} 个字符` };
  }
  return { ok: true, markdown: value };
}

function parseExpiresInSeconds(value: unknown): { ok: true; seconds: number } | { ok: false; error: string } {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return { ok: false, error: 'expiresInSeconds 必须是正整数' };
  }
  if (value <= 0) {
    return { ok: false, error: 'expiresInSeconds 必须大于 0' };
  }
  if (value > MAX_SHARE_SECONDS) {
    return { ok: false, error: 'expiresInSeconds 不能超过 7 天' };
  }
  return { ok: true, seconds: value };
}

function isExpired(expiresAt: Date | string): boolean {
  return new Date(expiresAt).getTime() <= Date.now();
}

function toIsoZ(date: Date | string): string {
  return new Date(date).toISOString();
}

function isTextDocument(row: { kind?: string | null }): boolean {
  return (row.kind ?? 'text') !== 'file';
}

function taskListShareApi(token: string) {
  const base = `/api/task-lists/shares/${token}`;
  return {
    get: { method: 'GET', path: base, description: '读取清单 Markdown 与过期时间' },
    setItem: {
      method: 'POST',
      path: `${base}/items`,
      body: { line: 0, checked: true },
      description: '按行号勾选/取消勾选；无 MCP 的外部 AI 可直接调用'
    },
    getImage: {
      method: 'GET',
      path: `${base}/documents/{documentId}/content`,
      description: '下载正文引用的图片'
    },
    renew: {
      method: 'PATCH',
      path: base,
      auth: 'Bearer JWT',
      body: { expiresInSeconds: 86400 },
      description: '登录用户延长/修改过期时间，URL 与 token 不变；最长 7 天'
    }
  };
}


router.get('/me', authenticateToken, async (req, res) => {
  const userId = String((req as any).user?.userId || '');
  if (!userId) {
    return res.status(401).json({ success: false, error: '未提供认证令牌' });
  }
  try {
    const result = await query(
      'SELECT markdown FROM user_task_lists WHERE user_id = $1',
      [userId]
    );
    const row = result.rows[0] as { markdown?: string } | undefined;
    if (!row) {
      return res.json({ success: true, data: { markdown: null } });
    }
    return res.json({ success: true, data: { markdown: asMarkdown(row.markdown) ?? null } });
  } catch (error) {
    console.error('读取个人任务清单失败:', error);
    return res.status(500).json({ success: false, error: '读取任务清单失败' });
  }
});

router.put('/me', authenticateToken, async (req, res) => {
  const userId = String((req as any).user?.userId || '');
  if (!userId) {
    return res.status(401).json({ success: false, error: '未提供认证令牌' });
  }
  const validated = validateMarkdown(field(req.body, 'markdown'));
  if (!validated.ok) {
    return res.status(400).json({ success: false, error: validated.error });
  }
  try {
    await query(
      `INSERT INTO user_task_lists (user_id, markdown, updated_at)
       VALUES ($1, $2, CURRENT_TIMESTAMP)
       ON CONFLICT (user_id) DO UPDATE
       SET markdown = EXCLUDED.markdown, updated_at = CURRENT_TIMESTAMP`,
      [userId, validated.markdown]
    );
    return res.json({ success: true, data: { markdown: validated.markdown } });
  } catch (error) {
    console.error('保存个人任务清单失败:', error);
    return res.status(500).json({ success: false, error: '保存任务清单失败' });
  }
});

router.post('/me/shares', authenticateToken, async (req, res) => {
  const userId = String((req as any).user?.userId || '');
  if (!userId) {
    return res.status(401).json({ success: false, error: '未提供认证令牌' });
  }
  const ttl = parseExpiresInSeconds(field(req.body, 'expiresInSeconds'));
  if (!ttl.ok) {
    return res.status(400).json({ success: false, error: ttl.error });
  }
  const { token, tokenHash } = mintShareToken();
  const expiresAt = new Date(Date.now() + ttl.seconds * 1000);
  try {
    const inserted = await query(
      `INSERT INTO user_task_list_shares (user_id, token_hash, expires_at)
       VALUES ($1, $2, $3)
       RETURNING id`,
      [userId, tokenHash, expiresAt.toISOString()]
    );
    const url = `${requestOrigin(req)}/api/task-lists/shares/${token}`;
    return res.json({
      success: true,
      data: {
        id: String(inserted.rows[0].id),
        token,
        url,
        expiresAt: expiresAt.toISOString()
      }
    });
  } catch (error) {
    console.error('创建任务清单分享失败:', error);
    return res.status(500).json({ success: false, error: '创建分享链接失败' });
  }
});

type LiveShare =
  | { ok: true; kind: 'document'; id: string; documentId: string; expiresAt: Date }
  | { ok: true; kind: 'user'; id: string; userId: string; expiresAt: Date }
  | { ok: false; status: number; error: string };

async function loadLiveShare(token: string): Promise<LiveShare> {
  if (!token) {
    return { ok: false, status: 404, error: '分享不存在' };
  }
  const tokenHash = hashToken(token);

  const docShare = await query(
    `SELECT id, document_id, expires_at FROM document_task_list_shares WHERE token_hash = $1`,
    [tokenHash]
  );
  const docRow = docShare.rows[0] as
    | { id?: string; document_id?: string; expires_at?: Date | string }
    | undefined;
  if (docRow?.id && docRow?.document_id && docRow.expires_at) {
    if (isExpired(docRow.expires_at)) {
      return { ok: false, status: 410, error: '分享已过期' };
    }
    return {
      ok: true,
      kind: 'document',
      id: String(docRow.id),
      documentId: String(docRow.document_id),
      expiresAt: new Date(docRow.expires_at)
    };
  }

  const result = await query(
    `SELECT id, user_id, expires_at FROM user_task_list_shares WHERE token_hash = $1`,
    [tokenHash]
  );
  const row = result.rows[0] as { id?: string; user_id?: string; expires_at?: Date | string } | undefined;
  if (!row?.id || !row?.user_id || !row.expires_at) {
    return { ok: false, status: 404, error: '分享不存在' };
  }
  if (isExpired(row.expires_at)) {
    return { ok: false, status: 410, error: '分享已过期' };
  }
  return {
    ok: true,
    kind: 'user',
    id: String(row.id),
    userId: String(row.user_id),
    expiresAt: new Date(row.expires_at)
  };
}

router.get('/shares', authenticateToken, async (req, res) => {
  const userId = String((req as any).user?.userId || '');
  if (!userId) {
    return res.status(401).json({ success: false, error: '未提供认证令牌' });
  }
  try {
    const docs = await query(
      `SELECT s.id, s.expires_at, s.document_id, s.view_count, s.last_viewed_at, d.title
       FROM document_task_list_shares s
       JOIN documents d ON d.id = s.document_id
       WHERE s.created_by = $1
       ORDER BY s.expires_at DESC`,
      [userId]
    );
    const users = await query(
      `SELECT id, expires_at, view_count, last_viewed_at
       FROM user_task_list_shares
       WHERE user_id = $1
       ORDER BY expires_at DESC`,
      [userId]
    );
    // 列表只返回记录 id 与元数据；明文 token/完整 URL 仅创建时返回一次
    const data = [
      ...docs.rows.map((row: any) => ({
        id: String(row.id),
        kind: 'document' as const,
        targetType: 'document' as const,
        targetId: String(row.document_id),
        name: String(row.title || '测试反馈'),
        permission: 'write' as const,
        expiresAt: toIsoZ(row.expires_at),
        expired: new Date(row.expires_at).getTime() <= Date.now(),
        viewCount: Number(row.view_count || 0),
        lastViewedAt: row.last_viewed_at ? toIsoZ(row.last_viewed_at) : null
      })),
      ...users.rows.map((row: any) => ({
        id: String(row.id),
        kind: 'user' as const,
        targetType: 'user' as const,
        targetId: userId,
        name: '我的任务清单',
        permission: 'write' as const,
        expiresAt: toIsoZ(row.expires_at),
        expired: new Date(row.expires_at).getTime() <= Date.now(),
        viewCount: Number(row.view_count || 0),
        lastViewedAt: row.last_viewed_at ? toIsoZ(row.last_viewed_at) : null
      }))
    ];
    return res.json({ success: true, data });
  } catch (error) {
    console.error('列出任务清单分享失败:', error);
    return res.status(500).json({ success: false, error: '列出任务清单分享失败' });
  }
});

router.get('/shares/:token', async (req, res) => {
  try {
    const share = await loadLiveShare(String(req.params.token || ''));
    if (!share.ok) {
      return res.status(share.status).json({ success: false, error: share.error });
    }
    await recordShareView(
      share.kind === 'document' ? 'document_task_list_shares' : 'user_task_list_shares',
      share.id
    );

    if (share.kind === 'document') {
      const row = await loadDocumentRow(share.documentId);
      if (!row || !isTextDocument(row)) {
        return res.status(404).json({ success: false, error: '分享不存在' });
      }
      const markdown = asMarkdown(row.content) ?? '';
      const token = String(req.params.token || '');
      return res.json({
        success: true,
        data: {
          markdown,
          expiresAt: toIsoZ(share.expiresAt),
          api: taskListShareApi(token),
          // 团队成员的 AI 用它调 report_progress（需要自己的登录令牌，分享链接本身不授予回填权限）
          documentId: row.id,
          title: row.title
        }
      });
    }

    const list = await query(
      'SELECT markdown FROM user_task_lists WHERE user_id = $1',
      [share.userId]
    );
    const markdown = asMarkdown(list.rows[0]?.markdown) ?? '';
    const token = String(req.params.token || '');
    return res.json({
      success: true,
      data: {
        markdown,
        expiresAt: toIsoZ(share.expiresAt),
        api: taskListShareApi(token)
      }
    });
  } catch (error) {
    console.error('读取分享任务清单失败:', error);
    return res.status(500).json({ success: false, error: '读取分享任务清单失败' });
  }
});


router.get('/shares/:token/documents/:documentId/content', async (req, res) => {
  try {
    const share = await loadLiveShare(String(req.params.token || ''));
    if (!share.ok) {
      return res.status(share.status).json({ success: false, error: share.error });
    }
    if (share.kind !== 'document') {
      return res.status(404).json({ success: false, error: '文件不存在' });
    }
    const shared = await loadDocumentRow(share.documentId);
    if (!shared || !isTextDocument(shared)) {
      return res.status(404).json({ success: false, error: '分享不存在' });
    }
    const imageId = String(req.params.documentId || '');
    if (!isUuid(imageId)) {
      return res.status(400).json({ success: false, error: '文档 ID 无效' });
    }
    const image = await loadDocumentRow(imageId);
    if (!image || !(await canAccessReferencedImage(shared, image))) {
      return res.status(404).json({ success: false, error: '文件不存在' });
    }
    return sendDocumentContent(res, image);
  } catch (error) {
    console.error('下载分享任务清单图片失败:', error);
    return res.status(500).json({ success: false, error: '下载分享文件失败' });
  }
});

router.post('/shares/:token/items', async (req, res) => {
  try {
    const share = await loadLiveShare(String(req.params.token || ''));
    if (!share.ok) {
      return res.status(share.status).json({ success: false, error: share.error });
    }

    const lineRaw = field(req.body, 'line');
    if (typeof lineRaw !== 'number' || !Number.isInteger(lineRaw)) {
      return res.status(400).json({ success: false, error: 'line 必须是整数' });
    }
    const checkedRaw = field(req.body, 'checked');
    if (checkedRaw !== undefined && typeof checkedRaw !== 'boolean') {
      return res.status(400).json({ success: false, error: 'checked 必须是布尔值' });
    }
    const checked = typeof checkedRaw === 'boolean' ? checkedRaw : undefined;
    const statusRaw = field(req.body, 'status');
    let status: 'pending' | 'fixed' | 'retest_passed' | 'retest_failed' | undefined;
    if (statusRaw !== undefined && statusRaw !== null && statusRaw !== '') {
      const statusNorm = normalizeItemStatus(statusRaw);
      if (!statusNorm.ok) {
        return res.status(400).json({ success: false, error: statusNorm.error });
      }
      status = statusNorm.value;
    }


    if (share.kind === 'document') {
      const row = await loadDocumentRow(share.documentId);
      if (!row || !isTextDocument(row)) {
        return res.status(404).json({ success: false, error: '分享不存在' });
      }
      const current = asMarkdown(row.content) ?? '';
      const toggled = toggleTaskAtLine(current, lineRaw, checked, status);
      if (!toggled.ok) {
        return res.status(400).json({ success: false, error: toggled.error });
      }
      if (!toggled.markdown) {
        return res.status(400).json({ success: false, error: '内容不能为空' });
      }
      if (toggled.markdown.length > MARKDOWN_MAX) {
        return res.status(400).json({
          success: false,
          error: `markdown 不能超过 ${MARKDOWN_MAX} 个字符`
        });
      }

      const updated = await query(
        `UPDATE documents
         SET content = $1, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2 AND author_id IS NULL
         RETURNING *`,
        [toggled.markdown, share.documentId]
      );
      if (updated.rows.length === 0) {
        return res.status(404).json({ success: false, error: '分享不存在' });
      }
      await emitDocumentUpdated(updated.rows[0]);
      return res.json({ success: true, data: { markdown: toggled.markdown } });
    }

    const list = await query(
      'SELECT markdown FROM user_task_lists WHERE user_id = $1',
      [share.userId]
    );
    const current = asMarkdown(list.rows[0]?.markdown) ?? '';
    const toggled = toggleTaskAtLine(current, lineRaw, checked, status);
    if (!toggled.ok) {
      return res.status(400).json({ success: false, error: toggled.error });
    }

    await query(
      `INSERT INTO user_task_lists (user_id, markdown, updated_at)
       VALUES ($1, $2, CURRENT_TIMESTAMP)
       ON CONFLICT (user_id) DO UPDATE
       SET markdown = EXCLUDED.markdown, updated_at = CURRENT_TIMESTAMP`,
      [share.userId, toggled.markdown]
    );

    return res.json({ success: true, data: { markdown: toggled.markdown } });
  } catch (error) {
    console.error('更新分享任务勾选失败:', error);
    return res.status(500).json({ success: false, error: '更新任务勾选失败' });
  }
});



router.patch('/shares/id/:shareId', authenticateToken, async (req, res) => {
  try {
    const shareId = String(req.params.shareId || '');
    if (!isUuid(shareId)) {
      return res.status(400).json({ success: false, error: '分享 ID 无效' });
    }
    const ttl = parseExpiresInSeconds(field(req.body, 'expiresInSeconds'));
    if (!ttl.ok) {
      return res.status(400).json({ success: false, error: ttl.error });
    }
    const userId = (req as any).user.userId as string;
    const expiresAt = new Date(Date.now() + ttl.seconds * 1000);

    const docShare = await query(
      `SELECT id, document_id, created_by FROM document_task_list_shares WHERE id = $1`,
      [shareId]
    );
    const docRow = docShare.rows[0] as
      | { id?: string; document_id?: string; created_by?: string | null }
      | undefined;
    if (docRow?.id && docRow.document_id) {
      const createdBy = docRow.created_by ? String(docRow.created_by) : null;
      if (createdBy && createdBy !== userId) {
        return res.status(403).json({ success: false, error: '无权修改此分享' });
      }
      const row = await loadDocumentRow(String(docRow.document_id));
      if (!(await authorizeDocument(userId, row, 'write', res, true))) return;
      const updated = await query(
        `UPDATE document_task_list_shares
         SET expires_at = $1
         WHERE id = $2
         RETURNING id, expires_at, document_id`,
        [expiresAt.toISOString(), shareId]
      );
      return res.json({
        success: true,
        data: {
          id: String(updated.rows[0].id),
          kind: 'document',
          targetType: 'document',
          targetId: String(updated.rows[0].document_id),
          expiresAt: toIsoZ(updated.rows[0].expires_at),
          permission: 'write'
        }
      });
    }

    const userShare = await query(
      `SELECT id, user_id FROM user_task_list_shares WHERE id = $1`,
      [shareId]
    );
    const userRow = userShare.rows[0] as { id?: string; user_id?: string } | undefined;
    if (!userRow?.id || !userRow.user_id) {
      return res.status(404).json({ success: false, error: '分享不存在或已过期' });
    }
    if (String(userRow.user_id) !== userId) {
      return res.status(403).json({ success: false, error: '无权修改此分享' });
    }
    const updated = await query(
      `UPDATE user_task_list_shares
       SET expires_at = $1
       WHERE id = $2
       RETURNING id, expires_at, user_id`,
      [expiresAt.toISOString(), shareId]
    );
    return res.json({
      success: true,
      data: {
        id: String(updated.rows[0].id),
        kind: 'user',
        targetType: 'user',
        targetId: String(updated.rows[0].user_id),
        expiresAt: toIsoZ(updated.rows[0].expires_at),
        permission: 'write'
      }
    });
  } catch (error) {
    console.error('按 id 延长任务清单分享失败:', error);
    return res.status(500).json({ success: false, error: '延长任务清单分享失败' });
  }
});

router.patch('/shares/:token', authenticateToken, async (req, res) => {
  try {
    const token = String(req.params.token || '');
    if (!token) {
      return res.status(404).json({ success: false, error: '分享不存在或已过期' });
    }
    const ttl = parseExpiresInSeconds(field(req.body, 'expiresInSeconds'));
    if (!ttl.ok) {
      return res.status(400).json({ success: false, error: ttl.error });
    }
    const userId = (req as any).user.userId as string;
    const tokenHash = hashToken(token);
    const expiresAt = new Date(Date.now() + ttl.seconds * 1000);

    const docShare = await query(
      `SELECT document_id, expires_at FROM document_task_list_shares WHERE token_hash = $1`,
      [tokenHash]
    );
    const docRow = docShare.rows[0] as { document_id?: string; expires_at?: Date | string } | undefined;
    if (docRow?.document_id) {
      const row = await loadDocumentRow(String(docRow.document_id));
      if (!(await authorizeDocument(userId, row, 'write', res, true))) return;
      const updated = await query(
        `UPDATE document_task_list_shares
         SET expires_at = $1
         WHERE token_hash = $2
         RETURNING expires_at`,
        [expiresAt.toISOString(), tokenHash]
      );
      return res.json({
        success: true,
        data: {
          token,
          url: `${requestOrigin(req)}/api/task-lists/shares/${token}`,
          expiresAt: toIsoZ(updated.rows[0].expires_at),
          api: taskListShareApi(token)
        }
      });
    }

    const userShare = await query(
      `SELECT user_id, expires_at FROM user_task_list_shares WHERE token_hash = $1`,
      [tokenHash]
    );
    const userRow = userShare.rows[0] as { user_id?: string; expires_at?: Date | string } | undefined;
    if (!userRow?.user_id) {
      return res.status(404).json({ success: false, error: '分享不存在或已过期' });
    }
    if (String(userRow.user_id) !== userId) {
      return res.status(403).json({ success: false, error: '无权修改此分享' });
    }
    const updated = await query(
      `UPDATE user_task_list_shares
       SET expires_at = $1
       WHERE token_hash = $2
       RETURNING expires_at`,
      [expiresAt.toISOString(), tokenHash]
    );
    return res.json({
      success: true,
      data: {
        token,
        url: `${requestOrigin(req)}/api/task-lists/shares/${token}`,
        expiresAt: toIsoZ(updated.rows[0].expires_at),
        api: taskListShareApi(token)
      }
    });
  } catch (error) {
    console.error('延长任务清单分享失败:', error);
    return res.status(500).json({ success: false, error: '延长任务清单分享失败' });
  }
});

// 必须写在 /shares/:token 之后，避免把 shares 当成 documentId。
router.post('/:documentId/shares', authenticateToken, async (req, res) => {
  const userId = String((req as any).user?.userId || '');
  if (!userId) {
    return res.status(401).json({ success: false, error: '未提供认证令牌' });
  }
  const documentId = String(req.params.documentId || '');
  if (!isUuid(documentId)) {
    return res.status(400).json({ success: false, error: '文档 ID 无效' });
  }
  const ttl = parseExpiresInSeconds(field(req.body, 'expiresInSeconds'));
  if (!ttl.ok) {
    return res.status(400).json({ success: false, error: ttl.error });
  }

  try {
    const row = await loadDocumentRow(documentId);
    if (!(await authorizeDocument(userId, row, 'write', res, true))) return;
    if (!isTextDocument(row)) {
      return res.status(400).json({ success: false, error: '只有文本文档可以分享为任务清单' });
    }

    const { token, tokenHash } = mintShareToken();
    const expiresAt = new Date(Date.now() + ttl.seconds * 1000);
    const inserted = await query(
      `INSERT INTO document_task_list_shares (document_id, token_hash, expires_at, created_by)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [documentId, tokenHash, expiresAt.toISOString(), userId]
    );
    const url = `${requestOrigin(req)}/api/task-lists/shares/${token}`;
    return res.json({
      success: true,
      data: {
        id: String(inserted.rows[0].id),
        token,
        url,
        expiresAt: expiresAt.toISOString()
      }
    });
  } catch (error) {
    console.error('创建文档任务清单分享失败:', error);
    return res.status(500).json({ success: false, error: '创建分享链接失败' });
  }
});

export default router;
