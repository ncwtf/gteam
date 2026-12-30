import { PROGRESS_LOG_PROTECTED_MESSAGE, isProgressLogDocument } from '../progressLog';
import { randomUUID, timingSafeEqual } from 'crypto';
import express, { Router } from 'express';
import multer from 'multer';
import { DOCUMENT_KINDS, DocumentPartition, FolderParentType, MAX_UPLOAD_BYTES, WSEventType } from '@gteam/shared';
import { getClient, query } from '../db';
import { authenticateToken } from './auth';
import { mapDocument } from '../serialize';
import { computeDocumentPath, computeFolderPaths, normalizePathSegments } from '../folders';
import { buildContentSummary, buildSearchSnippet, looksLikeHtml } from '../docSummary';
import { writableParent } from '../memberPermissions';
import { authorizeDocument, emitDocumentEvent, loadDocumentRow } from '../documentAccess';
import { asString, buildPatch, field, isUuid } from '../http';
import { loadProjectAccess, sendAccessError } from '../access';
import { documentTitleTaken, normalizeDocumentTitle, parentFromRow, resolveDocumentParent } from '../documents';
import { resolveFolderParent } from '../folders';
import { archiveSourceError, extractZipDocument } from '../extractArchive';
import {
  UPLOAD_CHUNK_BYTES,
  SEARCH_FILE_BYTE_LIMIT,
  contentDisposition,
  filenameFromPart,
  guessMimeForLibraryFile,
  isActiveContentLibraryFile,
  isTextuallySearchableLibraryFile,
  normalizeMime,
  normalizeUploadFilename,
  openStoredRange,
  resolveByteRange,
  resolveUploadMime,
  statStoredFile,
  storedFileContainsQuery,
  removeStoredFiles,
  saveUpload,
  uploadByteLimit,
  uploadLimitError,
  uploadSessionByteLimit,
  uploadSessionLimitError
} from '../files';
import { normalizeDocumentMetadata } from '../testFeedback';
import { editDocument } from '../documentEdits';
import {
  canAccessDocumentThroughShare,
  loadLiveItemShare,
  shareTokenFromRequest
} from '../shareAccess';
import {
  PreparedUpload,
  SessionRecord,
  assembleSession,
  createStoredSession,
  deleteSessionFiles,
  discardAssembled,
  markSessionCompleted,
  presentSession,
  storeChunk,
  useSession
} from '../uploadSessions';

const router = Router();

async function authenticateOrShareContent(req: any, res: any, next: any) {
  const shareToken = shareTokenFromRequest(req);
  if (shareToken) {
    (req as any).shareToken = shareToken;
    return next();
  }
  return authenticateToken(req, res, next);
}

// 内容下载允许 JWT 或分享令牌；其余接口仍要登录。
router.get('/:id/content', authenticateOrShareContent, async (req, res) => {
  try {
    const documentId = req.params.id;
    if (!isUuid(documentId)) {
      return res.status(400).json({ success: false, error: '文档 ID 无效' });
    }
    const row = await loadDocumentRow(documentId);
    if (!row || row.author_id) {
      return res.status(404).json({ success: false, error: '文档不存在' });
    }

    if ((req as any).shareToken) {
      const live = await loadLiveItemShare(String((req as any).shareToken));
      if (!live.ok) {
        return res.status(live.status).json({ success: false, error: live.error });
      }
      if (!(await canAccessDocumentThroughShare(live.share, row))) {
        return res.status(404).json({ success: false, error: '文档不存在' });
      }
    } else {
      const userId = (req as any).user.userId;
      if (!(await authorizeDocument(userId, row, 'read', res))) return;
    }

    let disposition: 'inline' | 'attachment' = asString(req.query.disposition) === 'attachment' ? 'attachment' : 'inline';
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private');
    res.setHeader('Accept-Ranges', 'bytes');

    if ((row.kind ?? 'text') === 'file') {
      const stored = row.storage_path ? await statStoredFile(row.storage_path) : null;
      if (!stored) return res.status(404).json({ success: false, error: '文件内容不存在' });
      const filename = row.file_name || 'file';
      if (isActiveContentLibraryFile(row)) {
        // svg/html：即使 ?disposition=inline 也强制 attachment + sandbox，防止在 API 域当页面执行脚本。
        disposition = 'attachment';
        res.setHeader('Content-Security-Policy', 'sandbox');
      }
      res.setHeader('Content-Type', normalizeMime(row.mime_type));
      res.setHeader('Content-Disposition', contentDisposition(filename, disposition));
      return sendByteBody(req, res, stored.size, (start, end) => {
        const stream = openStoredRange(stored.absolute, start, end);
        if (!stream) return res.end();
        stream.on('error', (error) => {
          console.error('下载文档内容错误:', error);
          if (!res.headersSent) res.status(500).json({ success: false, error: '下载文档内容失败' });
          else res.destroy();
        });
        stream.pipe(res);
      });
    }

    const body = Buffer.from(String(row.content ?? ''), 'utf8');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', contentDisposition(`${row.title || 'document'}.txt`, disposition));
    return sendByteBody(req, res, body.length, (start, end) => {
      res.end(body.subarray(start, end + 1));
    });
  } catch (error) {
    console.error('下载文档内容错误:', error);
    res.status(500).json({ success: false, error: '下载文档内容失败' });
  }
});

router.use(authenticateToken);

const PARTITIONS = new Set<string>(Object.values(DocumentPartition));
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 }
});

// 必须写在 /:id 之前，否则 upload-sessions 会被当成文档 ID。
router.post('/upload-sessions', (req, res) => {
  void createUploadSessionRoute(req, res);
});
router.get('/upload-sessions/:id', (req, res) => {
  void getUploadSessionRoute(req, res);
});
router.put('/upload-sessions/:id/chunks/:index', readChunkBody, (req, res) => {
  void putUploadChunkRoute(req, res);
});
router.post('/upload-sessions/:id/complete', (req, res) => {
  void completeUploadSessionRoute(req, res);
});
router.delete('/upload-sessions/:id', (req, res) => {
  void deleteUploadSessionRoute(req, res);
});

/** 校正项目组内已入库、MIME 仍为 application/octet-stream 的文件（如 .md → text/markdown）。成员可调用。 */
router.post('/repair-mimes', async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const projectId = field(req.body, 'projectId', 'project_id');
    if (!projectId || !isUuid(String(projectId))) {
      return res.status(400).json({ success: false, error: projectId ? '项目组 ID 无效' : '缺少必要字段' });
    }
    const access = await loadProjectAccess(userId, String(projectId));
    if (!access.ok) return sendAccessError(res, access);

    const listed = await query(
      `SELECT * FROM documents
       WHERE project_id = $1
         AND author_id IS NULL
         AND kind = 'file'`,
      [access.access.projectId]
    );

    const repaired: ReturnType<typeof mapDocument>[] = [];
    for (const row of listed.rows) {
      const nextMime = guessMimeForLibraryFile(row);
      if (!nextMime || nextMime === normalizeMime(row.mime_type)) continue;
      const updated = await query(
        `UPDATE documents
         SET mime_type = $1, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2 AND author_id IS NULL
         RETURNING *`,
        [nextMime, row.id]
      );
      if (updated.rows[0]) {
        const document = mapDocument(updated.rows[0]);
        repaired.push(document);
        await emitDocumentEvent(access.access.projectId, WSEventType.DocumentUpdated, document, userId, access.access.teamId);
      }
    }

    res.json({
      success: true,
      data: {
        repaired: repaired.length,
        documents: repaired
      }
    });
  } catch (error) {
    console.error('校正文档 MIME 错误:', error);
    res.status(500).json({ success: false, error: '校正文档 MIME 失败' });
  }
});

function parentKeysPresent(body: any): boolean {
  if (!body || typeof body !== 'object') return false;
  return ['parentType', 'parent_type', 'parentId', 'parent_id', 'stage'].some((key) =>
    Object.prototype.hasOwnProperty.call(body, key)
  );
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
    const q = asString(req.query.q)?.trim() ?? '';
    const folderPathQuery = asString(req.query.folderPath) ?? asString(req.query.folder_path) ?? asString(req.query.path);
    const includeContentRaw = (asString(req.query.includeContent) ?? asString(req.query.include_content) ?? '').trim().toLowerCase();
    const includeContent = !['false', '0', 'no'].includes(includeContentRaw);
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

    const selectCols = !includeContent && !q
      ? `d.id, d.project_id, d.title, d.revision, ''::text AS content, SUBSTRING(d.content, 1, 800) AS content_preview, LENGTH(d.content) AS content_length, d.partition, d.owner_id, d.metadata, d.created_at, d.updated_at, d.kind, d.parent_type, d.parent_id, d.parent_stage, d.file_name, d.mime_type, d.file_size, d.storage_path, d.author_id`
      : 'd.*';
    let queryText = `
      SELECT DISTINCT ${selectCols}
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
    let rows = result.rows;

    if (q) {
      const needle = q.toLowerCase();
      const matched: typeof rows = [];
      const matchedIds = new Set<string>();

      for (const row of rows) {
        const title = String(row.title ?? '').toLowerCase();
        const content = String(row.content ?? '').toLowerCase();
        const fileName = String(row.file_name ?? '').toLowerCase();
        if (title.includes(needle) || content.includes(needle) || fileName.includes(needle)) {
          matched.push(row);
          matchedIds.add(String(row.id));
        }
      }

      // 图书馆 kind=file 的正文在 storage，不在 content 列；对文本类小文件再读盘匹配。
      for (const row of rows) {
        if (matchedIds.has(String(row.id))) continue;
        if (!isTextuallySearchableLibraryFile(row)) continue;
        if (await storedFileContainsQuery(row.storage_path, needle, SEARCH_FILE_BYTE_LIMIT)) {
          matched.push(row);
          matchedIds.add(String(row.id));
        }
      }

      rows = matched;
    }

    // 加载涉及项目组的文件夹，计算每篇文档的完整路径
    const projectIds = [...new Set(rows.map((r: any) => String(r.project_id)).filter(Boolean))];
    const folderPathsByProject = new Map<string, Map<string, string>>();
    if (projectIds.length > 0) {
      try {
        const placeholders = projectIds.map((_, i) => `${i + 1}`).join(', ');
        const folderRows = await query(
          `SELECT id, project_id, name, parent_type, parent_id, stage
           FROM folders
           WHERE project_id IN (${placeholders})`,
          projectIds
        );
        const grouped = new Map<string, any[]>();
        for (const f of folderRows.rows || []) {
          const pid = String(f.project_id);
          const list = grouped.get(pid) ?? [];
          list.push(f);
          grouped.set(pid, list);
        }
        for (const [pid, list] of grouped) {
          folderPathsByProject.set(pid, computeFolderPaths(list));
        }
      } catch {
        // 兼容最小化 mock 数据库测试未实现 folders 查询的场景
      }
    }

    let mapped = rows.map((row: any) => {
      const item = mapDocument(row);
      const pid = String(row.project_id ?? '');
      const folderPaths = folderPathsByProject.get(pid) ?? new Map<string, string>();
      const { path: docPath, folderPath } = computeDocumentPath(row, folderPaths);
      const rawText = typeof row.content === 'string' && row.content.length > 0
        ? row.content
        : typeof row.content_preview === 'string'
          ? row.content_preview
          : '';
      const isHtml = looksLikeHtml({
        mimeType: item.mimeType,
        fileName: item.fileName,
        title: item.title,
        content: rawText
      });
      const charCount = row.content_length != null
        ? Number(row.content_length)
        : typeof row.content === 'string' && row.content.length > 0
          ? row.content.length
          : item.size != null
            ? Number(item.size)
            : 0;
      const summary = q
        ? buildSearchSnippet(rawText, q, { isHtml })
        : buildContentSummary(rawText, { isHtml });
      if (!includeContent) {
        item.content = '';
      }
      return {
        ...item,
        path: docPath,
        folderPath,
        folderId: item.parentType === 'folder' ? item.parentId : null,
        charCount,
        summary,
        ...(q ? { snippet: summary } : {})
      };
    });

    if (folderPathQuery && folderPathQuery.trim()) {
      const wanted = normalizePathSegments(folderPathQuery).join('/');
      mapped = mapped.filter((item: any) => {
        const fp = String(item.folderPath ?? '');
        const p = String(item.path ?? '');
        return fp === wanted || fp.startsWith(`${wanted}/`) || p === wanted;
      });
    }

    res.json({ success: true, data: mapped });
  } catch (error) {
    console.error('获取文档列表错误:', error);
    res.status(500).json({ success: false, error: '获取文档列表失败' });
  }
});

// 下载文本或文件字节。必须登录，且是项目组成员。

// 获取文档详情
router.get('/:id', async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const documentId = req.params.id;
    if (!isUuid(documentId)) {
      return res.status(400).json({ success: false, error: '文档 ID 无效' });
    }
    const row = await loadDocumentRow(documentId);
    if (!(await authorizeDocument(userId, row, 'read', res))) return;
    const item = mapDocument(row);
    let docPath = item.title;
    let folderPath: string | null = null;
    if (row.project_id) {
      try {
        const folderRows = await query(
          'SELECT id, name, parent_type, parent_id, stage FROM folders WHERE project_id = $1',
          [row.project_id]
        );
        const computed = computeDocumentPath(row, computeFolderPaths(folderRows.rows || []));
        docPath = computed.path;
        folderPath = computed.folderPath;
      } catch {
        // ignore in minimal mock DB tests
      }
    }
    res.json({
      success: true,
      data: {
        ...item,
        path: docPath,
        folderPath,
        folderId: item.parentType === 'folder' ? item.parentId : null
      }
    });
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
    const metadataRaw = field(req.body, 'metadata');
    const kind = field(req.body, 'kind');
    const metadata = normalizeDocumentMetadata(metadataRaw);
    if (!metadata.ok) {
      return res.status(400).json({ success: false, error: metadata.error });
    }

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
    if (!await writableParent(access.access.projectId, parent.parent, userId)) {
      return res.status(403).json({ success: false, error: '目标文件夹为只读' });
    }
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
        JSON.stringify(metadata.value),
        parent.parent?.parentType ?? null,
        parent.parent?.parentId ?? null,
        parent.parent?.stage ?? null
      ]
    );

    const document = mapDocument(result.rows[0]);
    await emitDocumentEvent(access.access.projectId, WSEventType.DocumentCreated, document, userId, access.access.teamId);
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
    const explicitName = field(req.body, 'filename', 'fileName', 'file_name');
    const original = typeof explicitName === 'string' && explicitName.trim()
      ? explicitName
      : filenameFromPart(file.originalname);
    const provisionalMime = normalizeMime(explicitMime || file.mimetype);
    const fileName = normalizeUploadFilename(original, provisionalMime);
    const mime = resolveUploadMime(explicitMime || file.mimetype, fileName);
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
    if (!await writableParent(access.access.projectId, parent.parent, userId)) {
      return res.status(403).json({ success: false, error: '目标文件夹为只读' });
    }
    const replaceDocumentId = req.body.replaceDocumentId;
    if (replaceDocumentId !== undefined && !isUuid(replaceDocumentId)) {
      return res.status(400).json({ success: false, error: '替代文件 ID 无效' });
    }
    if (!replaceDocumentId && parent.parent && await documentTitleTaken({ query }, access.access.projectId, parent.parent, normalized.title)) {
      return res.status(409).json({ success: false, error: '同一位置已有同名文档' });
    }

    const documentId = randomUUID();
    stored = await saveUpload(access.access.projectId, documentId, file.buffer);
    let result;
    try {
      result = await insertUploadedFile({
        projectId: access.access.projectId, ownerId: userId, replaceDocumentId,
        title: normalized.title, partition, metadata: metadata.value,
        parentType: parent.parent?.parentType ?? null, parentId: parent.parent?.parentId ?? null,
        stage: parent.parent?.stage ?? null, fileName, mimeType: mime, size: file.buffer.length
      }, documentId, stored);
    } catch (error) {
      await removeStoredFiles([stored]).catch(() => undefined);
      stored = null;
      if (error instanceof ReplacementConflict) return res.status(409).json({ success: false, error: error.message });
      throw error;
    }
    const document = mapDocument(result.rows[0]);
    await emitDocumentEvent(access.access.projectId, WSEventType.DocumentCreated, document, userId, access.access.teamId);
    res.json({ success: true, data: document });
  } catch (error: any) {
    if (error?.code === '23505') {
      return res.status(409).json({ success: false, error: '同一位置已有同名文档' });
    }
    console.error('上传文件错误:', error);
    res.status(500).json({ success: false, error: '上传文件失败' });
  }
}

// 把图书馆里的压缩包解压到指定目录，生成文件夹和图书馆文件。
router.post('/:id/extract', async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const documentId = req.params.id;
    if (!isUuid(documentId)) {
      return res.status(400).json({ success: false, error: '文档 ID 无效' });
    }

    const row = await loadDocumentRow(documentId);
    const sourceError = archiveSourceError(row);
    if (sourceError) return res.status(sourceError.status).json({ success: false, error: sourceError.error });
    if (!(await authorizeDocument(userId, row, 'write', res))) return;

    const parent = await resolveFolderParent(
      { query },
      row.project_id,
      {
        parentType: field(req.body, 'parentType', 'parent_type'),
        parentId: field(req.body, 'parentId', 'parent_id'),
        stage: field(req.body, 'stage')
      },
      { defaultToProject: true }
    );
    if (!parent.ok) return res.status(parent.status).json({ success: false, error: parent.error });

    if (!await writableParent(row.project_id, parent.parent, userId)) {
      return res.status(403).json({ success: false, error: '目标文件夹为只读' });
    }
    const extracted = await extractZipDocument({
      row,
      projectId: row.project_id,
      userId,
      destination: parent.parent
    });
    if (!extracted.ok) {
      return res.status(extracted.status).json({ success: false, error: extracted.error });
    }
    for (const created of extracted.rows) {
      await emitDocumentEvent(created.project_id, WSEventType.DocumentCreated, mapDocument(created), userId);
    }
    res.json({ success: true, data: extracted.data });
  } catch (error) {
    console.error('解压文件错误:', error);
    res.status(500).json({ success: false, error: '解压文件失败' });
  }
});

router.post('/:id/edits', editDocument);

router.put('/:id', async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const documentId = req.params.id;
    if (!isUuid(documentId)) {
      return res.status(400).json({ success: false, error: '文档 ID 无效' });
    }

    const existing = await loadDocumentRow(documentId);
    // MCP always sends partition on library updates, even if it did not change.
    const requestedPartition = field(req.body, 'partition');
    const repartition = requestedPartition !== undefined && requestedPartition !== existing?.partition;
    if (!(await authorizeDocument(userId, existing, 'write', res, repartition))) return;
    if ((parentKeysPresent(req.body) || requestedPartition !== undefined) && await isProgressLogDocument(documentId)) {
      return res.status(403).json({ success: false, error: PROGRESS_LOG_PROTECTED_MESSAGE });
    }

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

    const previousParent = parentFromRow(existing);
    let nextParent = previousParent;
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
      const moved = nextParent?.parentType !== previousParent?.parentType ||
        nextParent?.parentId !== previousParent?.parentId || nextParent?.stage !== previousParent?.stage;
      if (moved && !await authorizeDocument(userId, existing, 'write', res, true)) return;
      if (moved && !await writableParent(existing.project_id, nextParent, userId)) {
        return res.status(403).json({ success: false, error: '目标文件夹为只读' });
      }
    }
    if (nextParent && await documentTitleTaken({ query }, existing.project_id, nextParent, nextTitle, documentId)) {
      return res.status(409).json({ success: false, error: '同一位置已有同名文档' });
    }

    const patch: Record<string, unknown> = {};
    if (title !== undefined) patch.title = nextTitle;
    if (content !== undefined) patch.content = String(content);
    if (partition !== undefined) patch.partition = String(partition);
    if (metadata !== undefined) {
      const normalizedMeta = normalizeDocumentMetadata(metadata);
      if (!normalizedMeta.ok) {
        return res.status(400).json({ success: false, error: normalizedMeta.error });
      }
      patch.metadata = JSON.stringify(normalizedMeta.value);
    }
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
    await emitDocumentEvent(result.rows[0].project_id, WSEventType.DocumentUpdated, document, userId);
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

    const existing = await loadDocumentRow(documentId);
    if (!(await authorizeDocument(userId, existing, 'delete', res))) return;
    if (await isProgressLogDocument(documentId)) {
      return res.status(403).json({ success: false, error: PROGRESS_LOG_PROTECTED_MESSAGE });
    }

    const result = await query(
      'DELETE FROM documents WHERE id = $1 AND author_id IS NULL RETURNING project_id, storage_path',
      [documentId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: '文档不存在' });
    }

    await query(
      `DELETE FROM item_shares WHERE target_type = 'document' AND target_id = $1`,
      [documentId]
    );
    await query(
      `DELETE FROM document_task_list_shares WHERE document_id = $1`,
      [documentId]
    );
    await removeStoredFiles([result.rows[0].storage_path]);
    await emitDocumentEvent(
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

function headerValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

/** 无 Range 时 200 整段；可满足的 Range 回 206；无法满足回 416。 */
function sendByteBody(req: any, res: any, size: number, send: (start: number, end: number) => void) {
  const range = resolveByteRange(headerValue(req.headers.range), size);
  if (range.kind === 'unsatisfiable') {
    res.setHeader('Content-Range', `bytes */${size}`);
    return res.status(416).json({ success: false, error: '请求范围无效' });
  }
  if (range.kind === 'full') {
    res.setHeader('Content-Length', String(size));
    res.status(200);
    if (size === 0) return res.end();
    return send(0, size - 1);
  }
  res.status(206);
  res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
  res.setHeader('Content-Length', String(range.end - range.start + 1));
  return send(range.start, range.end);
}

function parseTotalSize(raw: unknown): { ok: true; size: number } | { ok: false; status: number; error: string } {
  let size: number | null = null;
  if (typeof raw === 'number' && Number.isSafeInteger(raw)) size = raw;
  else if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const parsed = Number(raw.trim());
    if (Number.isSafeInteger(parsed)) size = parsed;
  }
  if (size == null || size < 0) return { ok: false, status: 400, error: '文件大小无效' };
  if (size === 0) return { ok: false, status: 400, error: '文件内容为空' };
  if (size > uploadSessionByteLimit()) {
    return { ok: false, status: 413, error: uploadSessionLimitError() };
  }
  return { ok: true, size };
}

function parseChecksum(body: any): { ok: true; checksum: string | null; algorithm: 'sha256' | null } | { ok: false; error: string } {
  const algorithmRaw = field(body, 'checksumAlgorithm', 'checksum_algorithm');
  const checksumRaw = field(body, 'checksum');
  const algorithm = algorithmRaw == null || algorithmRaw === '' ? '' : String(algorithmRaw).trim().toLowerCase();
  if (algorithm && algorithm !== 'sha256') return { ok: false, error: '不支持的校验算法' };
  if (checksumRaw == null || checksumRaw === '') return { ok: true, checksum: null, algorithm: null };
  if (typeof checksumRaw !== 'string' || !/^[0-9a-fA-F]{64}$/.test(checksumRaw.trim())) {
    return { ok: false, error: '校验和无效' };
  }
  return { ok: true, checksum: checksumRaw.trim().toLowerCase(), algorithm: 'sha256' };
}

function parseChunkIndex(raw: unknown): number | null {
  if (typeof raw !== 'string' || !/^(0|[1-9]\d*)$/.test(raw)) return null;
  const index = Number(raw);
  return Number.isSafeInteger(index) ? index : null;
}

function sessionParent(session: SessionRecord): { parentType: FolderParentType; parentId: string | null; stage: string | null } | null {
  if (!session.parentType) return null;
  return {
    parentType: session.parentType as FolderParentType,
    parentId: session.parentId,
    stage: session.stage
  };
}

function sameChecksum(actual: string, expected: string): boolean {
  const left = Buffer.from(actual, 'hex');
  const right = Buffer.from(expected, 'hex');
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

/**
 * 分片请求体只能是原始字节。超过单片大小直接按长度错误拒绝，不进入 413 的整文件上限。
 */
function readChunkBody(req: any, res: any, next: any) {
  express.raw({ type: 'application/octet-stream', limit: UPLOAD_CHUNK_BYTES })(req, res, (err: unknown) => {
    if (err) return res.status(400).json({ success: false, error: '分片长度无效' });
    if (!Buffer.isBuffer(req.body)) return res.status(400).json({ success: false, error: '上传内容无效' });
    next();
  });
}

/**
 * 创建分片会话。
 * 服务端接受 1 字节到会话上限（默认 1 GiB）。
 * 客户端约定：小于等于 100MB 仍用 POST /api/documents/upload；更大的才走会话。这里不强制 100MB 下限。
 * GTEAM_UPLOAD_SESSION_MAX_BYTES 只影响会话，不能抬高整文件 100MB 上限。
 */
async function createUploadSessionRoute(req: any, res: any) {
  try {
    const userId = req.user.userId;
    const projectId = field(req.body, 'projectId', 'project_id');
    if (projectId == null || projectId === '') {
      return res.status(400).json({ success: false, error: '缺少必要字段' });
    }
    if (!isUuid(String(projectId))) {
      return res.status(400).json({ success: false, error: '项目组 ID 无效' });
    }
    const access = await loadProjectAccess(userId, String(projectId));
    if (!access.ok) return sendAccessError(res, access);

    const size = parseTotalSize(field(req.body, 'size'));
    if (!size.ok) return res.status(size.status).json({ success: false, error: size.error });

    const rawMime = field(req.body, 'mimeType', 'mime_type', 'mime');
    const provisionalMime = normalizeMime(rawMime);
    const fileName = normalizeUploadFilename(field(req.body, 'fileName', 'filename', 'file_name'), provisionalMime);
    const mime = resolveUploadMime(rawMime, fileName);
    const titleRaw = field(req.body, 'title');
    const titleSource = typeof titleRaw === 'string' && titleRaw.trim() ? titleRaw : fileName;
    const normalized = normalizeDocumentTitle(titleSource);
    if (!normalized.ok) return res.status(400).json({ success: false, error: normalized.error });

    const checksum = parseChecksum(req.body);
    if (!checksum.ok) return res.status(400).json({ success: false, error: checksum.error });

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
    if (!await writableParent(access.access.projectId, parent.parent, userId)) {
      return res.status(403).json({ success: false, error: '目标文件夹为只读' });
    }
    const replaceDocumentId = req.body.replaceDocumentId;
    if (replaceDocumentId !== undefined && !isUuid(replaceDocumentId)) {
      return res.status(400).json({ success: false, error: '替代文件 ID 无效' });
    }
    if (!replaceDocumentId && parent.parent && await documentTitleTaken({ query }, access.access.projectId, parent.parent, normalized.title)) {
      return res.status(409).json({ success: false, error: '同一位置已有同名文档' });
    }

    const session = await createStoredSession({
      replaceDocumentId,
      projectId: access.access.projectId,
      ownerId: userId,
      parentType: parent.parent?.parentType ?? null,
      parentId: parent.parent?.parentId ?? null,
      stage: parent.parent?.stage ?? null,
      partition,
      title: normalized.title,
      fileName,
      mimeType: mime,
      size: size.size,
      checksum: checksum.checksum,
      checksumAlgorithm: checksum.algorithm,
      metadata: metadata.value
    });
    res.json({ success: true, data: await presentSession(session) });
  } catch (error) {
    console.error('创建上传会话错误:', error);
    res.status(500).json({ success: false, error: '创建上传会话失败' });
  }
}

async function getUploadSessionRoute(req: any, res: any) {
  try {
    const userId = req.user.userId;
    const result = await useSession(String(req.params.id), async (session) => {
      if (session.replaceDocumentId && session.ownerId !== userId) {
        return { ok: false as const, status: 403, error: '仅上传者可操作替代会话' };
      }
      const access = await loadProjectAccess(userId, session.projectId);
      if (!access.ok) return { ok: false as const, status: access.status, error: access.error };
      return { ok: true as const, view: await presentSession(session) };
    });
    if (!result.ok) return res.status(result.status).json({ success: false, error: result.error });
    res.json({ success: true, data: result.view });
  } catch (error) {
    console.error('查询上传会话错误:', error);
    res.status(500).json({ success: false, error: '查询上传会话失败' });
  }
}

async function putUploadChunkRoute(req: any, res: any) {
  try {
    const userId = req.user.userId;
    const result = await useSession(String(req.params.id), async (session) => {
      if (session.replaceDocumentId && session.ownerId !== userId) {
        return { ok: false as const, status: 403, error: '仅上传者可操作替代会话' };
      }
      const access = await loadProjectAccess(userId, session.projectId);
      if (!access.ok) return { ok: false as const, status: access.status, error: access.error };
      if (session.status === 'completed') return { ok: false as const, status: 409, error: '上传已完成' };
      const index = parseChunkIndex(req.params.index);
      if (index == null) return { ok: false as const, status: 400, error: '分片序号无效' };
      const stored = await storeChunk(session, index, req.body as Buffer);
      if (!stored.ok) return stored;
      return { ok: true as const, view: await presentSession(session) };
    });
    if (!result.ok) return res.status(result.status).json({ success: false, error: result.error });
    res.json({ success: true, data: result.view });
  } catch (error) {
    console.error('上传分片错误:', error);
    res.status(500).json({ success: false, error: '上传分片失败' });
  }
}

type UploadedFile = Omit<PreparedUpload, 'checksum' | 'checksumAlgorithm'>;

class ReplacementConflict extends Error {
  constructor() {
    super('只能替代本人在同一位置、同一分区上传的同名文件，请确认旧文件 ID 仍有效');
  }
}

async function insertUploadedFile(session: UploadedFile, documentId: string, relative: string) {
  const sql = `INSERT INTO documents (
       id, project_id, title, content, partition, owner_id, metadata,
       kind, parent_type, parent_id, parent_stage,
       file_name, mime_type, file_size, storage_path
     ) VALUES (
       $1, $2, $3, NULL, $4, $5, $6,
       'file', $7, $8, $9,
       $10, $11, $12, $13
     )
     RETURNING *`;
  const values = [
    documentId,
    session.projectId,
    session.title,
    session.partition,
    session.ownerId,
    session.metadata,
    session.parentType,
    session.parentId,
    session.stage,
    session.fileName,
    session.mimeType,
    session.size,
    relative
  ];
  if (!session.replaceDocumentId) return query(sql, values);

  // 显式替代才归档旧文件。修改标题和插入新文件同事务，旧链接仍指向原字节。
  const client = await getClient();
  let archived, inserted;
  try {
    await client.query('BEGIN');
    archived = (await client.query(
      `UPDATE documents
       SET title = left(title, 450) || ' [已替代 ' || id::text || ']',
           metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('supersededBy', $10::text),
           updated_at = CURRENT_TIMESTAMP
       WHERE id=$1 AND project_id=$2 AND owner_id=$3 AND kind='file' AND author_id IS NULL
         AND title=$4 AND file_name=$5 AND partition=$6
         AND parent_type IS NOT DISTINCT FROM $7 AND parent_id IS NOT DISTINCT FROM $8
         AND parent_stage IS NOT DISTINCT FROM $9 RETURNING *`,
      [session.replaceDocumentId, session.projectId, session.ownerId, session.title, session.fileName,
        session.partition, session.parentType, session.parentId, session.stage, documentId]
    )).rows[0];
    if (!archived) throw new ReplacementConflict();
    inserted = await client.query(sql, values);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  await emitDocumentEvent(session.projectId, WSEventType.DocumentUpdated, mapDocument(archived), session.ownerId)
    .catch(error => console.error('广播旧版文件更新失败', error));
  return inserted;
}

async function completeUploadSessionRoute(req: any, res: any) {
  try {
    const userId = req.user.userId;
    const result = await useSession(String(req.params.id), async (session) => {
      if (session.replaceDocumentId && session.ownerId !== userId) {
        return { ok: false as const, status: 403, error: '仅上传者可操作替代会话' };
      }
      const access = await loadProjectAccess(userId, session.projectId);
      if (!access.ok) return { ok: false as const, status: access.status, error: access.error };
      if (session.status === 'completed') {
        if (!session.documentId) return { ok: false as const, status: 404, error: '文档不存在' };
        const row = await loadDocumentRow(session.documentId);
        if (!row) return { ok: false as const, status: 404, error: '文档不存在' };
        return { ok: true as const, row, created: false };
      }

      const parent = sessionParent(session);
      if (!await writableParent(session.projectId, parent, userId)
          || !await writableParent(session.projectId, parent, session.ownerId)) {
        return { ok: false as const, status: 403, error: '目标文件夹为只读' };
      }
      let relative: string | null = null;
      try {
        const documentId = randomUUID();
        const assembled = await assembleSession(session, documentId);
        if (!assembled.ok) return assembled;
        relative = assembled.relative;
        if (session.checksum && !sameChecksum(assembled.sha256, session.checksum)) {
          await discardAssembled(relative);
          relative = null;
          return { ok: false as const, status: 400, error: '校验和不匹配' };
        }
        if (!session.replaceDocumentId && parent && await documentTitleTaken({ query }, session.projectId, parent, session.title)) {
          await discardAssembled(relative);
          relative = null;
          return { ok: false as const, status: 409, error: '同一位置已有同名文档' };
        }
        const inserted = await insertUploadedFile(session, documentId, assembled.relative);
        relative = null;
        try {
          await markSessionCompleted(session, documentId);
        } catch (error) {
          console.error('标记上传会话完成失败:', error);
        }
        return { ok: true as const, row: inserted.rows[0], created: true };
      } catch (error: any) {
        await discardAssembled(relative);
        if (error instanceof ReplacementConflict) return { ok: false as const, status: 409, error: error.message };
        if (error?.code === '23505') {
          return { ok: false as const, status: 409, error: '同一位置已有同名文档' };
        }
        throw error;
      }
    });
    if (!result.ok) return res.status(result.status).json({ success: false, error: result.error });
    const document = mapDocument(result.row);
    if (result.created) {
      await emitDocumentEvent(document.projectId, WSEventType.DocumentCreated, document, userId);
    }
    res.json({ success: true, data: document });
  } catch (error) {
    console.error('完成上传错误:', error);
    res.status(500).json({ success: false, error: '上传文件失败' });
  }
}

async function deleteUploadSessionRoute(req: any, res: any) {
  try {
    const userId = req.user.userId;
    const result = await useSession(String(req.params.id), async (session) => {
      if (session.replaceDocumentId && session.ownerId !== userId) {
        return { ok: false as const, status: 403, error: '仅上传者可操作替代会话' };
      }
      const access = await loadProjectAccess(userId, session.projectId);
      if (!access.ok) return { ok: false as const, status: access.status, error: access.error };
      if (session.status === 'completed') return { ok: false as const, status: 409, error: '上传已完成' };
      await deleteSessionFiles(session.id);
      return { ok: true as const };
    });
    if (!result.ok) return res.status(result.status).json({ success: false, error: result.error });
    res.json({ success: true, message: '上传已取消' });
  } catch (error) {
    console.error('取消上传会话错误:', error);
    res.status(500).json({ success: false, error: '取消上传会话失败' });
  }
}

export default router;
