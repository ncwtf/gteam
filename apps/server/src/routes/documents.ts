import { randomUUID } from 'crypto';
import { Router } from 'express';
import multer from 'multer';
import { DOCUMENT_KINDS, DocumentPartition, MAX_UPLOAD_BYTES, WSEventType } from '@gteam/shared';
import { query } from '../db';
import { authenticateToken } from './auth';
import { PermissionChecker } from '../permissions';
import { broadcastEvent } from '../websocket';
import { mapDocument } from '../serialize';
import { asString, buildPatch, field, isUuid, sendPermission } from '../http';
import { loadProjectAccess, sendAccessError } from '../access';
import { documentTitleTaken, normalizeDocumentTitle, parentFromRow, resolveDocumentParent } from '../documents';
import {
  contentDisposition,
  filenameFromPart,
  normalizeMime,
  normalizeUploadFilename,
  readStoredFile,
  removeStoredFiles,
  saveUpload,
  uploadByteLimit,
  uploadLimitError
} from '../files';

const router = Router();

router.use(authenticateToken);

const PARTITIONS = new Set<string>(Object.values(DocumentPartition));
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 }
});

async function emitDocument(projectId: string, type: WSEventType, payload: unknown, userId?: string) {
  const projectData = await query('SELECT team_id FROM projects WHERE id = $1', [projectId]);
  if (projectData.rows.length === 0) return;
  broadcastEvent({
    type,
    teamId: projectData.rows[0].team_id,
    projectId,
    payload,
    timestamp: new Date(),
    userId
  });
}

function parentKeysPresent(body: any): boolean {
  if (!body || typeof body !== 'object') return false;
  return ['parentType', 'parent_type', 'parentId', 'parent_id', 'stage'].some((key) =>
    Object.prototype.hasOwnProperty.call(body, key)
  );
}

async function loadRow(documentId: string) {
  const result = await query('SELECT * FROM documents d WHERE d.id = $1', [documentId]);
  return result.rows[0] || null;
}

/**
 * 放进目录的文档，任何项目组成员都能读写删除，和文件夹同一档。
 * 没放进目录的旧文档仍按分区权限。带 author_id 的发布文档对这个接口保持 404。
 */
async function authorize(userId: string, row: any, action: 'read' | 'write' | 'delete', res: any): Promise<boolean> {
  if (!row) {
    res.status(404).json({ success: false, error: '文档不存在' });
    return false;
  }
  if (row.parent_type) {
    if (row.author_id) {
      res.status(404).json({ success: false, error: '文档不存在' });
      return false;
    }
    const access = await loadProjectAccess(userId, row.project_id);
    if (!access.ok) {
      sendAccessError(res, access);
      return false;
    }
    return true;
  }

  const permission = await PermissionChecker.check({
    userId,
    resourceType: 'document',
    resourceId: row.id,
    action
  });
  if (!permission.allowed) {
    sendPermission(res, permission);
    return false;
  }
  if (row.author_id) {
    res.status(404).json({ success: false, error: '文档不存在' });
    return false;
  }
  return true;
}

function metadataJson(raw: unknown): { ok: true; value: string } | { ok: false } {
  if (raw == null || raw === '') return { ok: true, value: '{}' };
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false };
      return { ok: true, value: JSON.stringify(parsed) };
    } catch {
      return { ok: false };
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) return { ok: true, value: JSON.stringify(raw) };
  return { ok: false };
}

function isOversized(err: unknown): boolean {
  return err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE';
}

// 获取文档列表。不带父级时仍返回该成员能看到的全部图书馆文档（含文件夹里的）。
router.get('/', async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const projectId = asString(req.query.projectId) ?? asString(req.query.project_id);
    const partition = asString(req.query.partition);
    const kind = asString(req.query.kind);
    const parentType = asString(req.query.parentType) ?? asString(req.query.parent_type);
    const parentId = asString(req.query.parentId) ?? asString(req.query.parent_id);
    const stage = asString(req.query.stage);
    const parentActive = [parentType, parentId, stage].some((value) => value != null && value !== '');

    if (projectId && !isUuid(projectId)) {
      return res.status(400).json({ success: false, error: '项目组 ID 无效' });
    }
    if (partition && !PARTITIONS.has(partition)) {
      return res.status(400).json({ success: false, error: '分区无效' });
    }
    if (kind && !(DOCUMENT_KINDS as readonly string[]).includes(kind)) {
      return res.status(400).json({ success: false, error: '文档类型无效' });
    }
    if (parentActive && !projectId) {
      return res.status(400).json({ success: false, error: '缺少必要字段' });
    }
    if (projectId) {
      const access = await loadProjectAccess(userId, projectId);
      if (!access.ok) return sendAccessError(res, access);
    }

    let parent = null;
    if (parentActive) {
      const resolved = await resolveDocumentParent(
        { query },
        String(projectId),
        { parentType, parentId, stage }
      );
      if (!resolved.ok) return res.status(resolved.status).json({ success: false, error: resolved.error });
      if (!resolved.parent) return res.status(400).json({ success: false, error: '缺少必要字段' });
      parent = resolved.parent;
    }

    let queryText = `
      SELECT DISTINCT d.* 
      FROM documents d
      JOIN projects p ON d.project_id = p.id
      JOIN teams t ON p.team_id = t.id
      JOIN team_members tm ON t.id = tm.team_id
      WHERE tm.user_id = $1
        AND d.author_id IS NULL
    `;
    const params: any[] = [userId];

    if (projectId) {
      params.push(projectId);
      queryText += ` AND d.project_id = $${params.length}`;
    }
    if (partition) {
      params.push(partition);
      queryText += ` AND d.partition = $${params.length}`;
    }
    if (kind) {
      params.push(kind);
      queryText += ` AND d.kind = $${params.length}`;
    }
    if (parent) {
      params.push(parent.parentType, parent.parentId, parent.stage);
      queryText += ` AND d.parent_type = $${params.length - 2}`;
      queryText += ` AND d.parent_id IS NOT DISTINCT FROM $${params.length - 1}`;
      queryText += ` AND d.parent_stage IS NOT DISTINCT FROM $${params.length}`;
    }

    queryText += ' ORDER BY d.updated_at DESC';

    const result = await query(queryText, params);
    res.json({ success: true, data: result.rows.map(mapDocument) });
  } catch (error) {
    console.error('获取文档列表错误:', error);
    res.status(500).json({ success: false, error: '获取文档列表失败' });
  }
});

// 下载文本或文件字节。必须登录，且是项目组成员。
router.get('/:id/content', async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const documentId = req.params.id;
    if (!isUuid(documentId)) {
      return res.status(400).json({ success: false, error: '文档 ID 无效' });
    }
    const row = await loadRow(documentId);
    if (!(await authorize(userId, row, 'read', res))) return;

    const disposition = asString(req.query.disposition) === 'attachment' ? 'attachment' : 'inline';
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private');

    if ((row.kind ?? 'text') === 'file') {
      const bytes = row.storage_path ? await readStoredFile(row.storage_path) : null;
      if (!bytes) return res.status(404).json({ success: false, error: '文件内容不存在' });
      const filename = row.file_name || 'file';
      res.setHeader('Content-Type', normalizeMime(row.mime_type));
      res.setHeader('Content-Disposition', contentDisposition(filename, disposition));
      res.setHeader('Content-Length', String(bytes.length));
      return res.status(200).end(bytes);
    }

    const body = Buffer.from(String(row.content ?? ''), 'utf8');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', contentDisposition(`${row.title || 'document'}.txt`, disposition));
    res.setHeader('Content-Length', String(body.length));
    return res.status(200).end(body);
  } catch (error) {
    console.error('下载文档内容错误:', error);
    res.status(500).json({ success: false, error: '下载文档内容失败' });
  }
});

// 获取文档详情
router.get('/:id', async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const documentId = req.params.id;
    if (!isUuid(documentId)) {
      return res.status(400).json({ success: false, error: '文档 ID 无效' });
    }
    const row = await loadRow(documentId);
    if (!(await authorize(userId, row, 'read', res))) return;
    res.json({ success: true, data: mapDocument(row) });
  } catch (error) {
    console.error('获取文档详情错误:', error);
    res.status(500).json({ success: false, error: '获取文档详情失败' });
  }
});

// 创建文本文档。parentType=folder 时放进用户文件夹；省略父级时和原来一样。
router.post('/', async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const projectId = field(req.body, 'projectId', 'project_id');
    const title = field(req.body, 'title');
    const content = field(req.body, 'content');
    const partition = field(req.body, 'partition');
    const metadata = field(req.body, 'metadata');
    const kind = field(req.body, 'kind');

    if (kind === 'file') {
      return res.status(400).json({ success: false, error: '文件请使用上传接口' });
    }
    if (kind !== undefined && kind !== 'text') {
      return res.status(400).json({ success: false, error: '文档类型无效' });
    }
    if (!projectId || content == null || content === '' || !partition) {
      return res.status(400).json({ success: false, error: '缺少必要字段' });
    }
    const normalized = normalizeDocumentTitle(title);
    if (!normalized.ok) return res.status(400).json({ success: false, error: normalized.error });
    if (!isUuid(projectId)) {
      return res.status(400).json({ success: false, error: '项目组 ID 无效' });
    }
    if (!PARTITIONS.has(String(partition))) {
      return res.status(400).json({ success: false, error: '分区无效' });
    }

    const access = await loadProjectAccess(userId, String(projectId));
    if (!access.ok) return sendAccessError(res, access);

    const parent = await resolveDocumentParent(
      { query },
      access.access.projectId,
      {
        parentType: field(req.body, 'parentType', 'parent_type'),
        parentId: field(req.body, 'parentId', 'parent_id'),
        stage: field(req.body, 'stage')
      }
    );
    if (!parent.ok) return res.status(parent.status).json({ success: false, error: parent.error });
    if (parent.parent && await documentTitleTaken({ query }, access.access.projectId, parent.parent, normalized.title)) {
      return res.status(409).json({ success: false, error: '同一位置已有同名文档' });
    }

    const result = await query(
      `INSERT INTO documents (
         project_id, title, content, partition, owner_id, metadata,
         kind, parent_type, parent_id, parent_stage
       ) VALUES ($1, $2, $3, $4, $5, $6, 'text', $7, $8, $9)
       RETURNING *`,
      [
        access.access.projectId,
        normalized.title,
        String(content),
        partition,
        userId,
        JSON.stringify(metadata || {}),
        parent.parent?.parentType ?? null,
        parent.parent?.parentId ?? null,
        parent.parent?.stage ?? null
      ]
    );

    const document = mapDocument(result.rows[0]);
    await emitDocument(access.access.projectId, WSEventType.DocumentCreated, document, userId);
    res.json({ success: true, data: document });
  } catch (error: any) {
    if (error?.code === '23505') {
      return res.status(409).json({ success: false, error: '同一位置已有同名文档' });
    }
    console.error('创建文档错误:', error);
    res.status(500).json({ success: false, error: '创建文档失败' });
  }
});

// 上传文件。multipart 字段名是 file。可挂在文件夹或现有父级下，也可以先不指定位置。
router.post('/upload', (req, res) => {
  upload.single('file')(req, res, (err: unknown) => {
    if (err) {
      if (isOversized(err)) {
        return res.status(413).json({ success: false, error: uploadLimitError() });
      }
      return res.status(400).json({ success: false, error: '上传内容无效' });
    }
    void handleUpload(req, res);
  });
});

async function handleUpload(req: any, res: any) {
  let stored: string | null = null;
  try {
    const userId = req.user.userId;
    const file = req.file as { buffer?: Buffer; originalname?: string; mimetype?: string } | undefined;
    if (!file?.buffer) return res.status(400).json({ success: false, error: '缺少上传文件' });
    if (file.buffer.length === 0) return res.status(400).json({ success: false, error: '文件内容为空' });
    if (file.buffer.length > uploadByteLimit()) {
      return res.status(413).json({ success: false, error: uploadLimitError() });
    }

    const projectId = field(req.body, 'projectId', 'project_id');
    if (!projectId || !isUuid(projectId)) {
      return res.status(400).json({ success: false, error: projectId ? '项目组 ID 无效' : '缺少必要字段' });
    }
    const access = await loadProjectAccess(userId, String(projectId));
    if (!access.ok) return sendAccessError(res, access);

    const explicitMime = field(req.body, 'mimeType', 'mime_type', 'mime');
    const mime = normalizeMime(explicitMime || file.mimetype);
    const explicitName = field(req.body, 'filename', 'fileName', 'file_name');
    const original = typeof explicitName === 'string' && explicitName.trim()
      ? explicitName
      : filenameFromPart(file.originalname);
    const fileName = normalizeUploadFilename(original, mime);
    const titleRaw = field(req.body, 'title');
    const titleSource = typeof titleRaw === 'string' && titleRaw.trim() ? titleRaw : fileName;
    const normalized = normalizeDocumentTitle(titleSource);
    if (!normalized.ok) return res.status(400).json({ success: false, error: normalized.error });

    const partitionRaw = field(req.body, 'partition');
    const partition = partitionRaw == null || partitionRaw === '' ? DocumentPartition.Collaborative : String(partitionRaw);
    if (!PARTITIONS.has(partition)) return res.status(400).json({ success: false, error: '分区无效' });

    const metadata = metadataJson(field(req.body, 'metadata'));
    if (!metadata.ok) return res.status(400).json({ success: false, error: '元数据无效' });

    const parent = await resolveDocumentParent(
      { query },
      access.access.projectId,
      {
        parentType: field(req.body, 'parentType', 'parent_type'),
        parentId: field(req.body, 'parentId', 'parent_id'),
        stage: field(req.body, 'stage')
      }
    );
    if (!parent.ok) return res.status(parent.status).json({ success: false, error: parent.error });
    if (parent.parent && await documentTitleTaken({ query }, access.access.projectId, parent.parent, normalized.title)) {
      return res.status(409).json({ success: false, error: '同一位置已有同名文档' });
    }

    const documentId = randomUUID();
    stored = await saveUpload(access.access.projectId, documentId, file.buffer);
    let result;
    try {
      result = await query(
        `INSERT INTO documents (
           id, project_id, title, content, partition, owner_id, metadata,
           kind, parent_type, parent_id, parent_stage,
           file_name, mime_type, file_size, storage_path
         ) VALUES (
           $1, $2, $3, NULL, $4, $5, $6,
           'file', $7, $8, $9,
           $10, $11, $12, $13
         )
         RETURNING *`,
        [
          documentId,
          access.access.projectId,
          normalized.title,
          partition,
          userId,
          metadata.value,
          parent.parent?.parentType ?? null,
          parent.parent?.parentId ?? null,
          parent.parent?.stage ?? null,
          fileName,
          mime,
          file.buffer.length,
          stored
        ]
      );
    } catch (error) {
      await removeStoredFiles([stored]).catch(() => undefined);
      stored = null;
      throw error;
    }
    const document = mapDocument(result.rows[0]);
    await emitDocument(access.access.projectId, WSEventType.DocumentCreated, document, userId);
    res.json({ success: true, data: document });
  } catch (error: any) {
    if (error?.code === '23505') {
      return res.status(409).json({ success: false, error: '同一位置已有同名文档' });
    }
    console.error('上传文件错误:', error);
    res.status(500).json({ success: false, error: '上传文件失败' });
  }
}

// 更新文档
router.put('/:id', async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const documentId = req.params.id;
    if (!isUuid(documentId)) {
      return res.status(400).json({ success: false, error: '文档 ID 无效' });
    }

    const existing = await loadRow(documentId);
    if (!(await authorize(userId, existing, 'write', res))) return;

    const title = field(req.body, 'title');
    const content = field(req.body, 'content');
    const partition = field(req.body, 'partition');
    const metadata = field(req.body, 'metadata');
    const kind = field(req.body, 'kind');
    const currentKind = existing.kind === 'file' ? 'file' : 'text';

    if (kind !== undefined && kind !== currentKind) {
      return res.status(400).json({ success: false, error: '文档类型不能修改' });
    }
    if (currentKind === 'file' && content !== undefined) {
      return res.status(400).json({ success: false, error: '文件内容不能通过此接口修改' });
    }

    let nextTitle = existing.title as string;
    if (title !== undefined) {
      const normalized = normalizeDocumentTitle(title);
      if (!normalized.ok) {
        const error = normalized.error === '缺少必要字段' ? '标题不能为空' : normalized.error;
        return res.status(400).json({ success: false, error });
      }
      nextTitle = normalized.title;
    }
    if (content !== undefined && !String(content)) {
      return res.status(400).json({ success: false, error: '内容不能为空' });
    }
    if (partition !== undefined && !PARTITIONS.has(String(partition))) {
      return res.status(400).json({ success: false, error: '分区无效' });
    }

    let nextParent = parentFromRow(existing);
    if (parentKeysPresent(req.body)) {
      const resolved = await resolveDocumentParent(
        { query },
        existing.project_id,
        {
          parentType: field(req.body, 'parentType', 'parent_type'),
          parentId: field(req.body, 'parentId', 'parent_id'),
          stage: field(req.body, 'stage')
        }
      );
      if (!resolved.ok) return res.status(resolved.status).json({ success: false, error: resolved.error });
      nextParent = resolved.parent;
    }
    if (nextParent && await documentTitleTaken({ query }, existing.project_id, nextParent, nextTitle, documentId)) {
      return res.status(409).json({ success: false, error: '同一位置已有同名文档' });
    }

    const patch: Record<string, unknown> = {};
    if (title !== undefined) patch.title = nextTitle;
    if (content !== undefined) patch.content = String(content);
    if (partition !== undefined) patch.partition = String(partition);
    if (metadata !== undefined) patch.metadata = JSON.stringify(metadata ?? {});
    if (parentKeysPresent(req.body)) {
      patch.parent_type = nextParent?.parentType ?? null;
      patch.parent_id = nextParent?.parentId ?? null;
      patch.parent_stage = nextParent?.stage ?? null;
    }

    const built = buildPatch('documents', documentId, patch);
    if (!built) {
      return res.status(400).json({ success: false, error: '没有可更新的字段' });
    }

    const result = await query(built.text, built.params);
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: '文档不存在' });
    }

    const document = mapDocument(result.rows[0]);
    await emitDocument(result.rows[0].project_id, WSEventType.DocumentUpdated, document, userId);
    res.json({ success: true, data: document });
  } catch (error: any) {
    if (error?.code === '23505') {
      return res.status(409).json({ success: false, error: '同一位置已有同名文档' });
    }
    console.error('更新文档错误:', error);
    res.status(500).json({ success: false, error: '更新文档失败' });
  }
});

// 删除文档
router.delete('/:id', async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const documentId = req.params.id;
    if (!isUuid(documentId)) {
      return res.status(400).json({ success: false, error: '文档 ID 无效' });
    }

    const existing = await loadRow(documentId);
    if (!(await authorize(userId, existing, 'delete', res))) return;

    const result = await query(
      'DELETE FROM documents WHERE id = $1 AND author_id IS NULL RETURNING project_id, storage_path',
      [documentId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: '文档不存在' });
    }

    await removeStoredFiles([result.rows[0].storage_path]);
    await emitDocument(
      result.rows[0].project_id,
      WSEventType.DocumentDeleted,
      { documentId, id: documentId },
      userId
    );
    res.json({ success: true, message: '文档已删除' });
  } catch (error) {
    console.error('删除文档错误:', error);
    res.status(500).json({ success: false, error: '删除文档失败' });
  }
});

export default router;
