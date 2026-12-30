import { randomUUID } from 'crypto';
import { Router } from 'express';
import multer from 'multer';
import { MAX_UPLOAD_BYTES } from '@gteam/shared';
import { query } from '../db';
import { field, isUuid } from '../http';
import { authenticateToken } from './auth';
import { authorizeDocument, emitDocumentEvent, loadDocumentRow } from '../documentAccess';
import { loadProjectAccess, sendAccessError } from '../access';
import { documentTitleTaken, normalizeDocumentTitle } from '../documents';
import { hasRestrictedChildren, memberPermission } from '../memberPermissions';
import { normalizeFolderName } from '../folders';
import { sendDocumentContent } from '../documentContent';
import { WSEventType } from '@gteam/shared';
import { mapDocument, mapProjectFolder } from '../serialize';
import { normalizeDocumentMetadata } from '../testFeedback';
import {
  normalizeMime,
  resolveUploadMime,
  normalizeUploadFilename,
  saveUpload,
  uploadByteLimit,
  uploadLimitError
} from '../files';
import {
  hashToken,
  mintShareToken,
  parseExpiresInSeconds,
  tokenPrefix,
  parseSharePermission,
  requestOrigin
} from '../shareTokens';
import {
  canAccessDocumentThroughShare,
  extractMarkdownDocumentIds,
  loadFolderSubtreeIds,
  loadLiveItemShare,
  recordShareView,
  type ItemShare
} from '../shareAccess';

import { createRateLimiter } from '../middleware/rateLimit';

const router = Router();

const publicShareReadLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 120,
  keyPrefix: 'shares:read',
  message: '公开分享访问过于频繁，请稍后再试'
});

const publicShareWriteLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 30,
  keyPrefix: 'shares:write',
  message: '公开分享写入过于频繁，请稍后再试'
});
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 }
});

function shareUrl(req: Parameters<typeof requestOrigin>[0], token: string): string {
  return `${requestOrigin(req)}/api/shares/${token}`;
}

function itemShareApi(token: string, permission: string) {
  const base = `/api/shares/${token}`;
  const api: Record<string, unknown> = {
    get: { method: 'GET', path: base, description: '读取分享内容与过期时间' },
    getDocument: {
      method: 'GET',
      path: `${base}/documents/{documentId}`,
      description: '读取分享树内某文档元数据'
    },
    getContent: {
      method: 'GET',
      path: `${base}/documents/{documentId}/content`,
      description: '下载分享树内文件正文'
    },
    renew: {
      method: 'PATCH',
      path: `${base}/expiry`,
      auth: 'Bearer JWT',
      body: { expiresInSeconds: 86400 },
      description: '持有明文 token 时延长过期；URL 与 token 不变；最长 7 天。管理列表请用 PATCH /api/shares/id/{shareId}/expiry'
    }
  };
  if (permission === 'write') {
    api.updateDocument = {
      method: 'PUT',
      path: base,
      body: { content: '...', metadata: {} },
      description: '写权限下更新文档正文/metadata'
    };
    api.updateNestedDocument = {
      method: 'PUT',
      path: `${base}/documents/{documentId}`,
      description: '写权限下更新分享树内文档'
    };
    api.createDocument = {
      method: 'POST',
      path: `${base}/documents`,
      description: '写权限下在分享文件夹内新建文档'
    };
    api.upload = {
      method: 'POST',
      path: `${base}/upload`,
      description: '写权限下上传文件'
    };
    api.createFolder = {
      method: 'POST',
      path: `${base}/folders`,
      description: '写权限下新建子文件夹'
    };
  }
  return api;
}


function sendShareError(res: any, result: { status: number; error: string }) {
  return res.status(result.status).json({ success: false, error: result.error });
}

async function requireLiveShare(req: any, res: any): Promise<ItemShare | null> {
  const result = await loadLiveItemShare(String(req.params.token || ''));
  if (!result.ok) {
    sendShareError(res, result);
    return null;
  }
  return result.share;
}

function requireWrite(share: ItemShare, res: any): boolean {
  if (share.permission !== 'write') {
    res.status(403).json({ success: false, error: '此分享链接是只读的' });
    return false;
  }
  return true;
}

async function loadLibraryDocument(documentId: string) {
  if (!isUuid(documentId)) return null;
  const row = await loadDocumentRow(documentId);
  if (!row || row.author_id) return null;
  return row;
}

async function referencedFiles(share: ItemShare, shareToken: string, doc: any) {
  const ids = extractMarkdownDocumentIds(doc?.content);
  if (ids.length === 0) return [];
  const result = await query(
    `SELECT * FROM documents d WHERE d.id = ANY($1::uuid[]) AND d.author_id IS NULL`,
    [ids]
  );
  const files = [];
  for (const row of result.rows) {
    if (!(await canAccessDocumentThroughShare(share, row))) continue;
    files.push({
      id: row.id,
      fileName: row.file_name ?? row.title,
      mimeType: row.mime_type ?? null,
      size: row.file_size == null ? null : Number(row.file_size),
      contentUrl: `/api/shares/${shareToken}/documents/${row.id}/content`
    });
  }
  return files;
}

async function presentDocument(share: ItemShare, shareToken: string, row: any) {
  const document = mapDocument(row);
  return {
    ...document,
    contentUrl: `/api/shares/${shareToken}/documents/${row.id}/content`,
    referencedFiles: await referencedFiles(share, shareToken, row)
  };
}

async function listFolderShare(share: ItemShare, shareToken: string) {
  const folderResult = await query('SELECT * FROM folders WHERE id = $1', [share.targetId]);
  const folder = folderResult.rows[0];
  if (!folder) return null;
  const tree = await loadFolderSubtreeIds(String(folder.project_id), share.targetId);
  if (!tree) return null;
  const folderIds = [...tree];
  const folders = await query(
    `SELECT * FROM folders WHERE project_id = $1 AND id = ANY($2::uuid[]) ORDER BY name ASC`,
    [folder.project_id, folderIds]
  );
  const documents = await query(
    `SELECT * FROM documents
     WHERE author_id IS NULL
       AND parent_type = 'folder'
       AND parent_id = ANY($1::uuid[])
     ORDER BY title ASC`,
    [folderIds]
  );
  return {
    folder: mapProjectFolder(folder),
    folders: folders.rows.map(mapProjectFolder),
    documents: await Promise.all(documents.rows.map((row: any) => presentDocument(share, shareToken, row)))
  };
}

async function authorizeSharing(user: string, kind: string, id: string, write: boolean, res: any) {
  if (kind === 'document') {
    return authorizeDocument(user, await loadLibraryDocument(id), 'write', res, write);
  }
  const folder = (await query('SELECT * FROM folders WHERE id = $1', [id])).rows[0];
  if (!folder) {
    res.status(404).json({ success: false, error: '文件夹不存在' });
    return false;
  }
  const project = String(folder.project_id);
  const access = await loadProjectAccess(user, project);
  if (!access.ok) {
    sendAccessError(res, access);
    return false;
  }
  const level = await memberPermission(project, 'folder', id, user);
  if (level === 'read' || (write && (level === 'write' || await hasRestrictedChildren(project, id, user)))) {
    res.status(403).json({ success: false, error: '文件夹或其内容的成员权限不允许分享' });
    return false;
  }
  return true;
}

router.post('/', authenticateToken, async (req, res) => {
  const userId = String((req as any).user?.userId || '');
  if (!userId) return res.status(401).json({ success: false, error: '未提供认证令牌' });

  const targetType = field(req.body, 'targetType', 'target_type');
  const targetId = field(req.body, 'targetId', 'target_id');
  const ttl = parseExpiresInSeconds(field(req.body, 'expiresInSeconds', 'expires_in_seconds'));
  const permission = parseSharePermission(field(req.body, 'permission'));

  if (targetType !== 'document' && targetType !== 'folder') {
    return res.status(400).json({ success: false, error: 'targetType 只能是 document 或 folder' });
  }
  if (!targetId || !isUuid(String(targetId))) {
    return res.status(400).json({ success: false, error: 'targetId 无效' });
  }
  if (!ttl.ok) return res.status(400).json({ success: false, error: ttl.error });
  if (!permission.ok) return res.status(400).json({ success: false, error: permission.error });

  try {
    if (!await authorizeSharing(userId, targetType, String(targetId), permission.permission === 'write', res)) return;

    const { token, tokenHash } = mintShareToken();
    const expiresAt = new Date(Date.now() + ttl.seconds * 1000);
    const inserted = await query(
      `INSERT INTO item_shares (target_type, target_id, permission, token_hash, token_prefix, expires_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [targetType, targetId, permission.permission, tokenHash, tokenPrefix(token), expiresAt.toISOString(), userId]
    );
    return res.json({
      success: true,
      data: {
        id: String(inserted.rows[0].id),
        token,
        url: shareUrl(req, token),
        expiresAt: expiresAt.toISOString(),
        permission: permission.permission,
        targetType,
        targetId
      }
    });
  } catch (error) {
    console.error('创建分享失败:', error);
    return res.status(500).json({ success: false, error: '创建分享链接失败' });
  }
});

router.get('/', authenticateToken, async (req, res) => {
  const userId = String((req as any).user?.userId || '');
  if (!userId) return res.status(401).json({ success: false, error: '未提供认证令牌' });
  try {
    const result = await query(
      `SELECT s.id, s.target_type, s.target_id, s.permission, s.expires_at,
              s.view_count, s.last_viewed_at, s.token_prefix,
              CASE
                WHEN s.target_type = 'document' THEN d.title
                WHEN s.target_type = 'folder' THEN f.name
                ELSE NULL
              END AS target_name
       FROM item_shares s
       LEFT JOIN documents d ON s.target_type = 'document' AND d.id = s.target_id
       LEFT JOIN folders f ON s.target_type = 'folder' AND f.id = s.target_id
       WHERE s.created_by = $1
       ORDER BY s.expires_at DESC`,
      [userId]
    );
    // 列表只返回记录 id 与元数据；明文 token/完整 URL 仅创建时返回一次
    const data = result.rows.map((row: any) => ({
      id: String(row.id),
      targetType: row.target_type === 'folder' ? 'folder' : 'document',
      targetId: String(row.target_id),
      name: String(row.target_name || (row.target_type === 'folder' ? '文件夹' : '文件')),
      permission: row.permission === 'write' ? 'write' : 'read',
      expiresAt: new Date(row.expires_at).toISOString(),
      expired: new Date(row.expires_at).getTime() <= Date.now(),
      viewCount: Number(row.view_count || 0),
      lastViewedAt: row.last_viewed_at ? new Date(row.last_viewed_at).toISOString() : null,
      // 只回显令牌前 6 位，便于和手里的旧链接对上号；完整令牌库里没有
      tokenHint: row.token_prefix ? `${String(row.token_prefix)}…` : null
    }));
    return res.json({ success: true, data });
  } catch (error) {
    console.error('列出分享失败:', error);
    return res.status(500).json({ success: false, error: '列出分享失败' });
  }
});

router.get('/:token', publicShareReadLimiter, async (req, res) => {
  try {
    const share = await requireLiveShare(req, res);
    if (!share) return;
    await recordShareView('item_shares', share.id);
    const token = String(req.params.token);
    if (share.targetType === 'document') {
      const row = await loadLibraryDocument(share.targetId);
      if (!row) return res.status(404).json({ success: false, error: '分享的文件不存在' });
      return res.json({
        success: true,
        data: {
          targetType: share.targetType,
          targetId: share.targetId,
          permission: share.permission,
          expiresAt: share.expiresAt.toISOString(),
          document: await presentDocument(share, token, row),
          api: itemShareApi(token, share.permission)
        }
      });
    }
    const listed = await listFolderShare(share, token);
    if (!listed) return res.status(404).json({ success: false, error: '分享的文件夹不存在' });
    return res.json({
      success: true,
      data: {
        targetType: share.targetType,
        targetId: share.targetId,
        permission: share.permission,
        expiresAt: share.expiresAt.toISOString(),
        ...listed,
        api: itemShareApi(token, share.permission)
      }
    });
  } catch (error) {
    console.error('读取分享失败:', error);
    return res.status(500).json({ success: false, error: '读取分享失败' });
  }
});



type OwnedItemShareRow = {
  id: string;
  target_type: string;
  target_id: string;
  permission: string;
  created_by: string | null;
};

/** 按记录 id 找到当前用户可管理的通用分享；失败时已写好响应并返回 null。 */
async function loadOwnedItemShare(req: any, res: any): Promise<OwnedItemShareRow | null> {
  const shareId = String(req.params.shareId || '');
  if (!isUuid(shareId)) {
    res.status(400).json({ success: false, error: '分享 ID 无效' });
    return null;
  }
  const userId = (req as any).user.userId as string;
  const found = await query(
    `SELECT id, target_type, target_id, permission, created_by
     FROM item_shares WHERE id = $1`,
    [shareId]
  );
  const row = found.rows[0] as Partial<OwnedItemShareRow> | undefined;
  if (!row?.id || !row.target_type || !row.target_id) {
    res.status(404).json({ success: false, error: '分享不存在' });
    return null;
  }
  const createdBy = row.created_by ? String(row.created_by) : null;
  if (createdBy && createdBy !== userId) {
    res.status(403).json({ success: false, error: '无权修改此分享' });
    return null;
  }
  if (!createdBy) {
    if (row.target_type === 'document') {
      const doc = await loadLibraryDocument(String(row.target_id));
      if (!(await authorizeDocument(userId, doc, 'write', res))) return null;
    } else {
      const folder = await query('SELECT project_id FROM folders WHERE id = $1', [row.target_id]);
      const projectId = folder.rows[0]?.project_id;
      if (!projectId) {
        res.status(404).json({ success: false, error: '分享的文件夹不存在' });
        return null;
      }
      const access = await loadProjectAccess(userId, String(projectId));
      if (!access.ok) {
        sendAccessError(res, access);
        return null;
      }
    }
  }
  return {
    id: String(row.id),
    target_type: String(row.target_type),
    target_id: String(row.target_id),
    permission: row.permission === 'write' ? 'write' : 'read',
    created_by: createdBy
  };
}

function presentShareMeta(row: any) {
  return {
    id: String(row.id),
    expiresAt: new Date(row.expires_at).toISOString(),
    expired: new Date(row.expires_at).getTime() <= Date.now(),
    permission: row.permission === 'write' ? 'write' : 'read',
    targetType: row.target_type === 'folder' ? 'folder' : 'document',
    targetId: String(row.target_id),
    tokenHint: row.token_prefix ? `${String(row.token_prefix)}…` : null
  };
}

/**
 * 按记录 id 修改权限（只读/读写）和/或有效期；链接地址不变。
 * body: { permission?: 'read' | 'write', expiresInSeconds?: number }
 */
router.patch('/id/:shareId', authenticateToken, async (req, res) => {
  try {
    const rawPermission = field(req.body, 'permission');
    const rawTtl = field(req.body, 'expiresInSeconds', 'expires_in_seconds');
    if (rawPermission === undefined && rawTtl === undefined) {
      return res.status(400).json({ success: false, error: '没有可更新的字段（permission / expiresInSeconds）' });
    }
    let nextPermission: string | null = null;
    if (rawPermission !== undefined) {
      if (rawPermission !== 'read' && rawPermission !== 'write') {
        return res.status(400).json({ success: false, error: 'permission 只能是 read 或 write' });
      }
      nextPermission = rawPermission;
    }
    let nextExpires: Date | null = null;
    if (rawTtl !== undefined) {
      const ttl = parseExpiresInSeconds(rawTtl);
      if (!ttl.ok) return res.status(400).json({ success: false, error: ttl.error });
      nextExpires = new Date(Date.now() + ttl.seconds * 1000);
    }
    const row = await loadOwnedItemShare(req, res);
    if (!row) return;
    if ((nextPermission ?? row.permission) === 'write' &&
        !await authorizeSharing((req as any).user.userId, row.target_type, row.target_id, true, res)) return;
    const updated = await query(
      `UPDATE item_shares
       SET permission = COALESCE($1, permission),
           expires_at = COALESCE($2::timestamp, expires_at)
       WHERE id = $3
       RETURNING id, expires_at, permission, target_type, target_id, token_prefix`,
      [nextPermission, nextExpires ? nextExpires.toISOString() : null, row.id]
    );
    return res.json({ success: true, data: presentShareMeta(updated.rows[0]) });
  } catch (error) {
    console.error('修改通用分享失败:', error);
    return res.status(500).json({ success: false, error: '修改分享失败' });
  }
});

/**
 * 旧链接找不回时：为同一条分享记录换发新令牌（权限不变），返回新的完整链接，旧链接立即失效。
 * body: { expiresInSeconds?: number }（不传则保留原有效期；原来已过期时默认 24 小时）
 */
router.post('/id/:shareId/rotate', authenticateToken, async (req, res) => {
  try {
    const rawTtl = field(req.body || {}, 'expiresInSeconds', 'expires_in_seconds');
    let nextExpires: Date | null = null;
    if (rawTtl !== undefined) {
      const ttl = parseExpiresInSeconds(rawTtl);
      if (!ttl.ok) return res.status(400).json({ success: false, error: ttl.error });
      nextExpires = new Date(Date.now() + ttl.seconds * 1000);
    }
    const row = await loadOwnedItemShare(req, res);
    if (!row) return;
    const { token, tokenHash } = mintShareToken();
    const updated = await query(
      `UPDATE item_shares
       SET token_hash = $1,
           token_prefix = $2,
           expires_at = CASE
             WHEN $3::timestamp IS NOT NULL THEN $3::timestamp
             WHEN expires_at <= $4::timestamp THEN $5::timestamp
             ELSE expires_at
           END
       WHERE id = $6
       RETURNING id, expires_at, permission, target_type, target_id, token_prefix`,
      [
        tokenHash,
        tokenPrefix(token),
        nextExpires ? nextExpires.toISOString() : null,
        new Date().toISOString(),
        new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        row.id
      ]
    );
    return res.json({
      success: true,
      data: { ...presentShareMeta(updated.rows[0]), token, url: shareUrl(req, token) }
    });
  } catch (error) {
    console.error('重新生成分享链接失败:', error);
    return res.status(500).json({ success: false, error: '重新生成分享链接失败' });
  }
});

router.patch('/id/:shareId/expiry', authenticateToken, async (req, res) => {
  try {
    const shareId = String(req.params.shareId || '');
    if (!isUuid(shareId)) {
      return res.status(400).json({ success: false, error: '分享 ID 无效' });
    }
    const ttl = parseExpiresInSeconds(field(req.body, 'expiresInSeconds', 'expires_in_seconds'));
    if (!ttl.ok) {
      return res.status(400).json({ success: false, error: ttl.error });
    }
    const userId = (req as any).user.userId as string;
    const found = await query(
      `SELECT id, target_type, target_id, permission, created_by
       FROM item_shares WHERE id = $1`,
      [shareId]
    );
    const row = found.rows[0] as
      | {
          id?: string;
          target_type?: string;
          target_id?: string;
          permission?: string;
          created_by?: string | null;
        }
      | undefined;
    if (!row?.id || !row.target_type || !row.target_id) {
      return res.status(404).json({ success: false, error: '分享不存在' });
    }
    const createdBy = row.created_by ? String(row.created_by) : null;
    if (createdBy && createdBy !== userId) {
      return res.status(403).json({ success: false, error: '无权修改此分享' });
    }
    if (!createdBy) {
      if (row.target_type === 'document') {
        const doc = await loadLibraryDocument(String(row.target_id));
        if (!(await authorizeDocument(userId, doc, 'write', res))) return;
      } else {
        const folder = await query('SELECT project_id FROM folders WHERE id = $1', [row.target_id]);
        const projectId = folder.rows[0]?.project_id;
        if (!projectId) {
          return res.status(404).json({ success: false, error: '分享的文件夹不存在' });
        }
        const access = await loadProjectAccess(userId, String(projectId));
        if (!access.ok) return sendAccessError(res, access);
      }
    }
    const expiresAt = new Date(Date.now() + ttl.seconds * 1000);
    const updated = await query(
      `UPDATE item_shares SET expires_at = $1 WHERE id = $2 RETURNING id, expires_at, permission, target_type, target_id`,
      [expiresAt.toISOString(), row.id]
    );
    const permission = String(updated.rows[0].permission || row.permission || 'read');
    return res.json({
      success: true,
      data: {
        id: String(updated.rows[0].id),
        expiresAt: new Date(updated.rows[0].expires_at).toISOString(),
        permission,
        targetType: updated.rows[0].target_type === 'folder' ? 'folder' : 'document',
        targetId: String(updated.rows[0].target_id)
      }
    });
  } catch (error) {
    console.error('按 id 延长通用分享失败:', error);
    return res.status(500).json({ success: false, error: '延长通用分享失败' });
  }
});

router.patch('/:token/expiry', authenticateToken, async (req, res) => {
  try {
    const token = String(req.params.token || '');
    if (!token) {
      return res.status(404).json({ success: false, error: '分享不存在' });
    }
    const ttl = parseExpiresInSeconds(field(req.body, 'expiresInSeconds', 'expires_in_seconds'));
    if (!ttl.ok) {
      return res.status(400).json({ success: false, error: ttl.error });
    }
    const userId = (req as any).user.userId as string;
    // 允许对已过期令牌续期，保持同一 URL
    const found = await query(
      `SELECT id, target_type, target_id, permission, created_by
       FROM item_shares WHERE token_hash = $1`,
      [hashToken(token)]
    );
    const row = found.rows[0] as
      | {
          id?: string;
          target_type?: string;
          target_id?: string;
          permission?: string;
          created_by?: string | null;
        }
      | undefined;
    if (!row?.id || !row.target_type || !row.target_id) {
      return res.status(404).json({ success: false, error: '分享不存在' });
    }
    const createdBy = row.created_by ? String(row.created_by) : null;
    if (createdBy && createdBy !== userId) {
      return res.status(403).json({ success: false, error: '无权修改此分享' });
    }
    if (!createdBy) {
      if (row.target_type === 'document') {
        const doc = await loadLibraryDocument(String(row.target_id));
        if (!(await authorizeDocument(userId, doc, 'write', res))) return;
      } else {
        const folder = await query('SELECT project_id FROM folders WHERE id = $1', [row.target_id]);
        const projectId = folder.rows[0]?.project_id;
        if (!projectId) {
          return res.status(404).json({ success: false, error: '分享的文件夹不存在' });
        }
        const access = await loadProjectAccess(userId, String(projectId));
        if (!access.ok) return sendAccessError(res, access);
      }
    }
    const expiresAt = new Date(Date.now() + ttl.seconds * 1000);
    const updated = await query(
      `UPDATE item_shares SET expires_at = $1 WHERE id = $2 RETURNING expires_at, permission`,
      [expiresAt.toISOString(), row.id]
    );
    const permission = String(updated.rows[0].permission || row.permission || 'read');
    return res.json({
      success: true,
      data: {
        token,
        url: shareUrl(req, token),
        expiresAt: new Date(updated.rows[0].expires_at).toISOString(),
        permission,
        api: itemShareApi(token, permission)
      }
    });
  } catch (error) {
    console.error('延长通用分享失败:', error);
    return res.status(500).json({ success: false, error: '延长通用分享失败' });
  }
});

router.get('/:token/documents/:documentId', publicShareReadLimiter, async (req, res) => {
  try {
    const share = await requireLiveShare(req, res);
    if (!share) return;
    const row = await loadLibraryDocument(req.params.documentId);
    if (!row || !(await canAccessDocumentThroughShare(share, row))) {
      return res.status(404).json({ success: false, error: '文件不存在' });
    }
    return res.json({
      success: true,
      data: await presentDocument(share, String(req.params.token), row)
    });
  } catch (error) {
    console.error('读取分享文件失败:', error);
    return res.status(500).json({ success: false, error: '读取分享文件失败' });
  }
});

router.get('/:token/documents/:documentId/content', publicShareReadLimiter, async (req, res) => {
  try {
    const share = await requireLiveShare(req, res);
    if (!share) return;
    const row = await loadLibraryDocument(req.params.documentId);
    if (!row || !(await canAccessDocumentThroughShare(share, row))) {
      return res.status(404).json({ success: false, error: '文件不存在' });
    }
    return sendDocumentContent(res, row);
  } catch (error) {
    console.error('下载分享文件失败:', error);
    return res.status(500).json({ success: false, error: '下载分享文件失败' });
  }
});

router.put('/:token', publicShareWriteLimiter, async (req, res) => {
  try {
    const share = await requireLiveShare(req, res);
    if (!share) return;
    if (!requireWrite(share, res)) return;
    if (share.targetType !== 'document') {
      return res.status(400).json({ success: false, error: '文件夹分享请使用文件写入接口' });
    }
    const updated = await updateSharedDocument(share.targetId, req.body, share);
    if (!updated.ok) return res.status(updated.status).json({ success: false, error: updated.error });
    return res.json({ success: true, data: await presentDocument(share, String(req.params.token), updated.row) });
  } catch (error) {
    console.error('更新分享文件失败:', error);
    return res.status(500).json({ success: false, error: '更新分享文件失败' });
  }
});

router.put('/:token/documents/:documentId', publicShareWriteLimiter, async (req, res) => {
  try {
    const share = await requireLiveShare(req, res);
    if (!share) return;
    if (!requireWrite(share, res)) return;
    const existing = await loadLibraryDocument(req.params.documentId);
    if (!existing || !(await canAccessDocumentThroughShare(share, existing))) {
      return res.status(404).json({ success: false, error: '文件不存在' });
    }
    if (share.targetType === 'document' && String(existing.id) !== share.targetId) {
      return res.status(403).json({ success: false, error: '不能修改正文引用的图片文件' });
    }
    const updated = await updateSharedDocument(String(existing.id), req.body, share);
    if (!updated.ok) return res.status(updated.status).json({ success: false, error: updated.error });
    return res.json({ success: true, data: await presentDocument(share, String(req.params.token), updated.row) });
  } catch (error) {
    console.error('更新分享文件失败:', error);
    return res.status(500).json({ success: false, error: '更新分享文件失败' });
  }
});

router.post('/:token/documents', publicShareWriteLimiter, async (req, res) => {
  try {
    const share = await requireLiveShare(req, res);
    if (!share) return;
    if (!requireWrite(share, res)) return;
    const parent = await resolveShareParent(share, field(req.body, 'parentId', 'parent_id'));
    if (!parent.ok) return res.status(parent.status).json({ success: false, error: parent.error });
    const title = normalizeDocumentTitle(field(req.body, 'title'));
    if (!title.ok) return res.status(400).json({ success: false, error: title.error });
    const content = field(req.body, 'content');
    if (content == null || content === '') {
      return res.status(400).json({ success: false, error: '缺少必要字段' });
    }
    const metadata = normalizeDocumentMetadata(field(req.body, 'metadata'));
    if (!metadata.ok) return res.status(400).json({ success: false, error: metadata.error });
    if (await documentTitleTaken({ query }, parent.projectId, parent.parent, title.title)) {
      return res.status(409).json({ success: false, error: '同一位置已有同名文档' });
    }
    const result = await query(
      `INSERT INTO documents (
         project_id, title, content, partition, owner_id, metadata,
         kind, parent_type, parent_id, parent_stage
       ) VALUES ($1, $2, $3, $4, $5, $6, 'text', $7, $8, $9)
       RETURNING *`,
      [
        parent.projectId,
        title.title,
        String(content),
        parent.partition,
        share.createdBy,
        JSON.stringify(metadata.value),
        parent.parent?.parentType ?? null,
        parent.parent?.parentId ?? null,
        parent.parent?.stage ?? null
      ]
    );
    await emitDocumentEvent(parent.projectId, WSEventType.DocumentCreated, mapDocument(result.rows[0]), share.createdBy || undefined);
    return res.json({ success: true, data: await presentDocument(share, String(req.params.token), result.rows[0]) });
  } catch (error: any) {
    if (error?.code === '23505') {
      return res.status(409).json({ success: false, error: '同一位置已有同名文档' });
    }
    console.error('分享创建文档失败:', error);
    return res.status(500).json({ success: false, error: '创建文档失败' });
  }
});

router.post('/:token/upload', publicShareWriteLimiter, (req, res) => {
  upload.single('file')(req, res, (err: unknown) => {
    if (err) {
      if ((err as any)?.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ success: false, error: uploadLimitError() });
      }
      return res.status(400).json({ success: false, error: '上传内容无效' });
    }
    void completeShareUpload(req, res);
  });
});

router.post('/:token/folders', publicShareWriteLimiter, async (req, res) => {
  try {
    const share = await requireLiveShare(req, res);
    if (!share) return;
    if (!requireWrite(share, res)) return;
    if (share.targetType !== 'folder') {
      return res.status(400).json({ success: false, error: '只有文件夹分享才能新建子文件夹' });
    }
    const parent = await resolveShareParent(share, field(req.body, 'parentId', 'parent_id'));
    if (!parent.ok) return res.status(parent.status).json({ success: false, error: parent.error });
    const name = normalizeFolderName(field(req.body, 'name'));
    if (!name.ok) return res.status(400).json({ success: false, error: name.error });
    const created = await query(
      `INSERT INTO folders (project_id, name, parent_type, parent_id, stage, created_by, owner_id)
       VALUES ($1, $2, 'folder', $3, NULL, $4, $4)
       RETURNING *`,
      [parent.projectId, name.name, parent.folderId, share.createdBy]
    );
    return res.json({ success: true, data: mapProjectFolder(created.rows[0]) });
  } catch (error: any) {
    if (error?.code === '23505') {
      return res.status(409).json({ success: false, error: '同一位置已有同名文件夹' });
    }
    console.error('分享创建文件夹失败:', error);
    return res.status(500).json({ success: false, error: '创建文件夹失败' });
  }
});

async function completeShareUpload(req: any, res: any) {
  try {
    const share = await requireLiveShare(req, res);
    if (!share) return;
    if (!requireWrite(share, res)) return;
    const file = req.file as { buffer?: Buffer; originalname?: string; mimetype?: string } | undefined;
    if (!file?.buffer) return res.status(400).json({ success: false, error: '缺少文件' });
    if (file.buffer.length > uploadByteLimit()) {
      return res.status(413).json({ success: false, error: uploadLimitError() });
    }
    const parent = await resolveShareParent(share, field(req.body, 'parentId', 'parent_id'));
    if (!parent.ok) return res.status(parent.status).json({ success: false, error: parent.error });
    const provisionalMime = normalizeMime(field(req.body, 'mimeType', 'mime_type', 'mime') || file.mimetype);
    const fileName = normalizeUploadFilename(file.originalname, provisionalMime);
    const mime = resolveUploadMime(field(req.body, 'mimeType', 'mime_type', 'mime') || file.mimetype, fileName);
    const title = normalizeDocumentTitle(field(req.body, 'title') || fileName);
    if (!title.ok) return res.status(400).json({ success: false, error: title.error });
    if (await documentTitleTaken({ query }, parent.projectId, parent.parent, title.title)) {
      return res.status(409).json({ success: false, error: '同一位置已有同名文档' });
    }
    const documentId = randomUUID();
    const storagePath = await saveUpload(parent.projectId, documentId, file.buffer);
    const result = await query(
      `INSERT INTO documents (
         id, project_id, title, content, partition, owner_id, metadata,
         kind, parent_type, parent_id, parent_stage,
         file_name, mime_type, file_size, storage_path
       ) VALUES ($1, $2, $3, '', $4, $5, $6, 'file', $7, $8, $9, $10, $11, $12, $13)
       RETURNING *`,
      [
        documentId,
        parent.projectId,
        title.title,
        parent.partition,
        share.createdBy,
        JSON.stringify({}),
        parent.parent?.parentType ?? null,
        parent.parent?.parentId ?? null,
        parent.parent?.stage ?? null,
        fileName,
        mime,
        file.buffer.length,
        storagePath
      ]
    );
    await emitDocumentEvent(parent.projectId, WSEventType.DocumentCreated, mapDocument(result.rows[0]), share.createdBy || undefined);
    return res.json({ success: true, data: await presentDocument(share, String(req.params.token), result.rows[0]) });
  } catch (error: any) {
    if (error?.code === '23505') {
      return res.status(409).json({ success: false, error: '同一位置已有同名文档' });
    }
    console.error('分享上传失败:', error);
    return res.status(500).json({ success: false, error: '上传失败' });
  }
}

async function updateSharedDocument(
  documentId: string,
  body: any,
  share: ItemShare
): Promise<{ ok: true; row: any } | { ok: false; status: number; error: string }> {
  const existing = await loadLibraryDocument(documentId);
  if (!existing) return { ok: false, status: 404, error: '文件不存在' };
  const title = field(body, 'title');
  const content = field(body, 'content');
  const metadata = field(body, 'metadata');
  const currentKind = existing.kind === 'file' ? 'file' : 'text';
  if (currentKind === 'file' && content !== undefined) {
    return { ok: false, status: 400, error: '文件内容不能通过此接口修改' };
  }
  const patch: string[] = [];
  const params: unknown[] = [];
  if (title !== undefined) {
    const normalized = normalizeDocumentTitle(title);
    if (!normalized.ok) return { ok: false, status: 400, error: normalized.error === '缺少必要字段' ? '标题不能为空' : normalized.error };
    params.push(normalized.title);
    patch.push(`title = $${params.length}`);
  }
  if (content !== undefined) {
    if (!String(content)) return { ok: false, status: 400, error: '内容不能为空' };
    params.push(String(content));
    patch.push(`content = $${params.length}`);
  }
  if (metadata !== undefined) {
    const normalized = normalizeDocumentMetadata(metadata);
    if (!normalized.ok) return { ok: false, status: 400, error: normalized.error };
    params.push(JSON.stringify(normalized.value));
    patch.push(`metadata = $${params.length}`);
  }
  if (patch.length === 0) return { ok: false, status: 400, error: '没有可更新的字段' };
  params.push(documentId);
  const result = await query(
    `UPDATE documents SET ${patch.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = $${params.length} RETURNING *`,
    params
  );
  if (result.rows.length === 0) return { ok: false, status: 404, error: '文件不存在' };
  await emitDocumentEvent(result.rows[0].project_id, WSEventType.DocumentUpdated, mapDocument(result.rows[0]), share.createdBy || undefined);
  return { ok: true, row: result.rows[0] };
}

type ShareParent =
  | {
      ok: true;
      projectId: string;
      partition: string;
      parent: { parentType: any; parentId: string | null; stage: string | null };
      folderId: string | null;
    }
  | { ok: false; status: number; error: string };

async function resolveShareParent(share: ItemShare, requestedParentId: unknown): Promise<ShareParent> {
  if (share.targetType === 'document') {
    const doc = await loadLibraryDocument(share.targetId);
    if (!doc) return { ok: false, status: 404, error: '分享的文件不存在' };
    if (requestedParentId && String(requestedParentId) !== String(doc.parent_id ?? '')) {
      return { ok: false, status: 403, error: '不能上传到其他目录' };
    }
    return {
      ok: true,
      projectId: String(doc.project_id),
      partition: String(doc.partition || 'collaborative'),
      parent: {
        parentType: doc.parent_type ?? null,
        parentId: doc.parent_id ?? null,
        stage: doc.parent_stage ?? null
      },
      folderId: doc.parent_type === 'folder' ? String(doc.parent_id) : null
    };
  }
  const folder = await query('SELECT * FROM folders WHERE id = $1', [share.targetId]);
  if (folder.rows.length === 0) return { ok: false, status: 404, error: '分享的文件夹不存在' };
  const rootId = String(folder.rows[0].id);
  const projectId = String(folder.rows[0].project_id);
  const tree = await loadFolderSubtreeIds(projectId, rootId);
  if (!tree) return { ok: false, status: 404, error: '分享的文件夹不存在' };
  const parentId = requestedParentId ? String(requestedParentId) : rootId;
  if (!tree.has(parentId)) return { ok: false, status: 403, error: '不能上传到分享范围之外' };
  return {
    ok: true,
    projectId,
    partition: 'collaborative',
    parent: { parentType: 'folder', parentId, stage: null },
    folderId: parentId
  };
}

export default router;
