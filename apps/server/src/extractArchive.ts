import { randomUUID } from 'crypto';
import { DocumentPartition } from '@gteam/shared';
import { query } from './db';
import { documentTitleTaken, normalizeDocumentTitle } from './documents';
import {
  isZipArchive,
  resolveUploadMime,
  normalizeUploadFilename,
  readStoredFile,
  removeStoredFiles,
  saveUpload,
  uploadByteLimit,
  uploadSessionByteLimit
} from './files';
import { FolderParent, normalizeFolderName } from './folders';
import { MAX_ARCHIVE_ENTRIES, readZipArchive } from './zipArchive';

interface Queryable {
  query: (text: string, params?: any[]) => Promise<{ rows: any[] }>;
}

export interface ExtractResult {
  folderIds: string[];
  documentIds: string[];
}

export function archiveSourceError(row: any): { status: number; error: string } | null {
  if (!row || row.author_id) {
    return { status: 404, error: '文档不存在' };
  }
  if (row.kind !== 'file') {
    return { status: 400, error: '不是可解压的压缩包' };
  }
  if (!isZipArchive(row.file_name, row.mime_type)) {
    return { status: 400, error: '不是可解压的压缩包' };
  }
  return null;
}

async function findFolder(
  db: Queryable,
  projectId: string,
  parent: FolderParent,
  name: string
) {
  const result = await db.query(
    `SELECT id FROM folders
     WHERE project_id = $1
       AND parent_type = $2
       AND parent_id IS NOT DISTINCT FROM $3
       AND stage IS NOT DISTINCT FROM $4
       AND name = $5
     LIMIT 1`,
    [projectId, parent.parentType, parent.parentId, parent.stage, name]
  );
  return result.rows[0]?.id as string | undefined;
}

async function insertFolder(
  db: Queryable,
  projectId: string,
  parent: FolderParent,
  name: string,
  userId: string
) {
  const result = await db.query(
    `INSERT INTO folders (project_id, name, parent_type, parent_id, stage, created_by, owner_id)
     VALUES ($1, $2, $3, $4, $5, $6, $6)
     RETURNING *`,
    [projectId, name, parent.parentType, parent.parentId, parent.stage, userId]
  );
  return result.rows[0];
}

async function ensureFolder(
  db: Queryable,
  projectId: string,
  parent: FolderParent,
  name: string,
  userId: string
): Promise<{ ok: true; id: string; created: boolean } | { ok: false; status: number; error: string }> {
  const existing = await findFolder(db, projectId, parent, name);
  if (existing) return { ok: true, id: existing, created: false };
  try {
    const row = await insertFolder(db, projectId, parent, name, userId);
    return { ok: true, id: row.id, created: true };
  } catch (error: any) {
    if (error?.code === '23505') {
      const again = await findFolder(db, projectId, parent, name);
      if (again) return { ok: true, id: again, created: false };
      return { ok: false, status: 409, error: '同一位置已有同名文件夹' };
    }
    throw error;
  }
}

async function insertFile(
  db: Queryable,
  params: {
    documentId: string;
    projectId: string;
    title: string;
    ownerId: string;
    parent: FolderParent;
    fileName: string;
    mime: string;
    size: number;
    stored: string;
  }
) {
  return db.query(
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
      params.documentId,
      params.projectId,
      params.title,
      DocumentPartition.Collaborative,
      params.ownerId,
      '{}',
      params.parent.parentType,
      params.parent.parentId,
      params.parent.stage,
      params.fileName,
      params.mime,
      params.size,
      params.stored
    ]
  );
}

export async function extractZipDocument(options: {
  row: any;
  projectId: string;
  userId: string;
  destination: FolderParent;
}): Promise<{ ok: true; data: ExtractResult; rows: any[] } | { ok: false; status: number; error: string }> {
  const bytes = await readStoredFile(options.row.storage_path);
  if (!bytes) return { ok: false, status: 400, error: '文件不存在' };

  const unpacked = readZipArchive(bytes, {
    maxEntries: MAX_ARCHIVE_ENTRIES,
    maxFileBytes: uploadByteLimit(),
    maxTotalBytes: uploadSessionByteLimit()
  });
  if (!unpacked.ok) return { ok: false, status: 400, error: unpacked.error };
  if (unpacked.entries.length === 0) {
    return { ok: true, data: { folderIds: [], documentIds: [] }, rows: [] };
  }

  const folderCache = new Map<string, string>();
  const createdFolderIds: string[] = [];
  const createdDocumentIds: string[] = [];
  const storedPaths: string[] = [];
  const createdRows: any[] = [];

  const rollback = async () => {
    if (createdDocumentIds.length > 0) {
      await query(
        'DELETE FROM documents WHERE id = ANY($1::uuid[]) AND author_id IS NULL',
        [createdDocumentIds]
      ).catch(() => undefined);
    }
    if (createdFolderIds.length > 0) {
      await query(
        'DELETE FROM folders WHERE id = ANY($1::uuid[])',
        [createdFolderIds]
      ).catch(() => undefined);
    }
    await removeStoredFiles(storedPaths).catch(() => undefined);
  };

  const folderKey = (parent: FolderParent, name: string) =>
    `${parent.parentType}\u0000${parent.parentId ?? ''}\u0000${parent.stage ?? ''}\u0000${name}`;

  const resolveParent = async (
    segments: string[],
    file = false
  ): Promise<{ ok: true; parent: FolderParent } | { ok: false; status: number; error: string }> => {
    let parent = options.destination;
    const folderNames = file ? segments.slice(0, -1) : segments;
    for (const rawName of folderNames) {
      const name = normalizeFolderName(rawName);
      if (!name.ok) return { ok: false, status: 400, error: name.error };
      const key = folderKey(parent, name.name);
      let id = folderCache.get(key);
      if (!id) {
        const ensured = await ensureFolder({ query }, options.projectId, parent, name.name, options.userId);
        if (!ensured.ok) return ensured;
        id = ensured.id;
        folderCache.set(key, id);
        if (ensured.created) createdFolderIds.push(id);
      }
      parent = { parentType: 'folder', parentId: id, stage: null };
    }
    return { ok: true, parent };
  };

  try {
    for (const entry of unpacked.entries) {
      if (entry.directory) {
        const resolved = await resolveParent(entry.segments, false);
        if (!resolved.ok) {
          await rollback();
          return resolved;
        }
        continue;
      }
      const fileNameRaw = entry.segments[entry.segments.length - 1];
      // 与上传一致：解压出的 svg 不落成 image/svg+xml（octet-stream 保留为通用二进制）。
      const mime = resolveUploadMime('application/octet-stream', fileNameRaw);
      const fileName = normalizeUploadFilename(fileNameRaw, mime);
      const title = normalizeDocumentTitle(fileName);
      if (!title.ok) {
        await rollback();
        return { ok: false, status: 400, error: title.error };
      }
      const resolved = await resolveParent(entry.segments, true);
      if (!resolved.ok) {
        await rollback();
        return resolved;
      }
      if (await documentTitleTaken({ query }, options.projectId, resolved.parent, title.title)) {
        await rollback();
        return { ok: false, status: 409, error: '同一位置已有同名文档' };
      }
      const data = entry.data ?? Buffer.alloc(0);
      if (data.length === 0) continue;
      const documentId = randomUUID();
      const stored = await saveUpload(options.projectId, documentId, data);
      storedPaths.push(stored);
      try {
        const inserted = await insertFile({ query }, {
          documentId,
          projectId: options.projectId,
          title: title.title,
          ownerId: options.userId,
          parent: resolved.parent,
          fileName,
          mime,
          size: data.length,
          stored
        });
        createdDocumentIds.push(documentId);
        createdRows.push(inserted.rows[0]);
      } catch (error: any) {
        await rollback();
        if (error?.code === '23505') {
          return { ok: false, status: 409, error: '同一位置已有同名文档' };
        }
        throw error;
      }
    }
  } catch (error) {
    await rollback();
    throw error;
  }

  return {
    ok: true,
    data: { folderIds: createdFolderIds, documentIds: createdDocumentIds },
    rows: createdRows
  };
}

