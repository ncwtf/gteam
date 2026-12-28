import { FOLDER_PARENT_TYPES, FolderParentType, normalizeRequirementStages, windowsNameError } from '@gteam/shared';
import { isUuid } from './http';
import { removeStoredFiles } from './files';

interface Queryable {
  query: (text: string, params?: any[]) => Promise<{ rows: any[] }>;
}

export interface FolderParent {
  parentType: FolderParentType;
  parentId: string | null;
  stage: string | null;
}

const INVALID_NAME = /[\\/\u0000-\u001F\u007F]/;

/** 去掉首尾空白。中文、空格、数字、点、下划线都保留；只拒绝空名、路径分隔符和 `.` / `..`。 */
export function normalizeFolderName(raw: unknown): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: '缺少必要字段' };
  const name = raw.trim();
  if (!name) return { ok: false, error: '缺少必要字段' };
  if (name.length > 255) return { ok: false, error: '文件夹名称过长' };
  if (name === '.' || name === '..' || INVALID_NAME.test(name)) {
    return { ok: false, error: '文件夹名称无效' };
  }
  const fsError = windowsNameError(name, '文件夹名称');
  if (fsError) return { ok: false, error: fsError };
  return { ok: true, name };
}

function present(value: unknown): string | null {
  if (value == null) return null;
  const text = String(value).trim();
  return text === '' ? null : text;
}

function isParentType(value: string): value is FolderParentType {
  return (FOLDER_PARENT_TYPES as readonly string[]).includes(value);
}

/**
 * 解析文件夹挂靠的位置。
 * project / global 不带 parentId。requirement 的 parentId 是需求。
 * stage 的 parentId 是需求，stage 是阶段名。folder 的 parentId 是父文件夹。
 */
export async function resolveFolderParent(
  db: Queryable,
  projectId: string,
  input: { parentType?: unknown; parentId?: unknown; stage?: unknown },
  options: { defaultToProject: boolean }
): Promise<{ ok: true; parent: FolderParent } | { ok: false; status: number; error: string }> {
  const parentTypeRaw = present(input.parentType);
  const parentId = present(input.parentId);
  const stage = present(input.stage);

  if (!parentTypeRaw) {
    if (options.defaultToProject && !parentId && !stage) {
      return { ok: true, parent: { parentType: 'project', parentId: null, stage: null } };
    }
    return { ok: false, status: 400, error: '缺少必要字段' };
  }
  if (!isParentType(parentTypeRaw)) {
    return { ok: false, status: 400, error: '父级类型无效' };
  }

  if (parentTypeRaw === 'project' || parentTypeRaw === 'global') {
    if (parentId || stage) return { ok: false, status: 400, error: '缺少必要字段' };
    return { ok: true, parent: { parentType: parentTypeRaw, parentId: null, stage: null } };
  }

  if (!parentId) return { ok: false, status: 400, error: '缺少必要字段' };

  if (parentTypeRaw === 'requirement') {
    if (stage) return { ok: false, status: 400, error: '缺少必要字段' };
    if (!isUuid(parentId)) return { ok: false, status: 400, error: '需求 ID 无效' };
    const requirement = await db.query(
      'SELECT id FROM requirements WHERE id = $1 AND project_id = $2',
      [parentId, projectId]
    );
    if (requirement.rows.length === 0) return { ok: false, status: 404, error: '需求不存在' };
    return { ok: true, parent: { parentType: 'requirement', parentId, stage: null } };
  }

  if (parentTypeRaw === 'stage') {
    if (!stage) return { ok: false, status: 400, error: '缺少必要字段' };
    if (!isUuid(parentId)) return { ok: false, status: 400, error: '需求 ID 无效' };
    const requirement = await db.query(
      'SELECT stages FROM requirements WHERE id = $1 AND project_id = $2',
      [parentId, projectId]
    );
    if (requirement.rows.length === 0) return { ok: false, status: 404, error: '需求不存在' };
    const stages = normalizeRequirementStages(requirement.rows[0].stages);
    if (!stages.some((item) => item.name === stage)) {
      return { ok: false, status: 400, error: '阶段不存在' };
    }
    return { ok: true, parent: { parentType: 'stage', parentId, stage } };
  }

  if (stage) return { ok: false, status: 400, error: '缺少必要字段' };
  if (!isUuid(parentId)) return { ok: false, status: 400, error: '文件夹 ID 无效' };
  const parent = await db.query(
    'SELECT id FROM folders WHERE id = $1 AND project_id = $2',
    [parentId, projectId]
  );
  if (parent.rows.length === 0) return { ok: false, status: 404, error: '文件夹不存在' };
  return { ok: true, parent: { parentType: 'folder', parentId, stage: null } };
}

/** 阶段改名时，挂在该阶段下的文件夹跟着走。重名时拒绝，避免静默覆盖。 */
export async function syncFoldersForStageChange(
  db: Queryable,
  projectId: string,
  requirementId: string,
  renames: { from: string; to: string }[]
): Promise<{ ok: true } | { ok: false; error: string }> {
  for (const rename of renames) {
    const clash = await db.query(
      `SELECT f.name AS name
       FROM folders f
       JOIN folders existing
         ON existing.project_id = f.project_id
        AND existing.parent_type = 'stage'
        AND existing.parent_id = f.parent_id
        AND existing.stage = $1
        AND existing.name = f.name
       WHERE f.project_id = $2
         AND f.parent_type = 'stage'
         AND f.parent_id = $3
         AND f.stage = $4
       LIMIT 1`,
      [rename.to, projectId, requirementId, rename.from]
    );
    if (clash.rows.length > 0) {
      return { ok: false, error: `阶段改名后，文件夹「${clash.rows[0].name}」与现有文件夹重名` };
    }
    await db.query(
      `UPDATE folders
       SET stage = $1, updated_at = CURRENT_TIMESTAMP
       WHERE project_id = $2 AND parent_type = 'stage' AND parent_id = $3 AND stage = $4`,
      [rename.to, projectId, requirementId, rename.from]
    );
    const documentClash = await db.query(
      `SELECT d.title AS name
       FROM documents d
       JOIN documents existing
         ON existing.project_id = d.project_id
        AND existing.author_id IS NULL
        AND existing.parent_type = 'stage'
        AND existing.parent_id = d.parent_id
        AND existing.parent_stage = $1
        AND existing.title = d.title
        AND existing.id <> d.id
       WHERE d.project_id = $2
         AND d.author_id IS NULL
         AND d.parent_type = 'stage'
         AND d.parent_id = $3
         AND d.parent_stage = $4
       LIMIT 1`,
      [rename.to, projectId, requirementId, rename.from]
    );
    if (documentClash.rows.length > 0) {
      return { ok: false, error: `阶段改名后，文档「${documentClash.rows[0].name}」与现有文档重名` };
    }
    await db.query(
      `UPDATE documents
       SET parent_stage = $1, updated_at = CURRENT_TIMESTAMP
       WHERE project_id = $2 AND author_id IS NULL AND parent_type = 'stage' AND parent_id = $3 AND parent_stage = $4`,
      [rename.to, projectId, requirementId, rename.from]
    );
  }
  return { ok: true };
}

const FOLDER_TREE = `
  WITH RECURSIVE doomed AS (
    SELECT id, project_id
    FROM folders
    WHERE id = $1 AND project_id = $2
    UNION ALL
    SELECT f.id, f.project_id
    FROM folders f
    JOIN doomed d ON f.parent_type = 'folder' AND f.parent_id = d.id AND f.project_id = d.project_id
  )
`;

/** 删除一个文件夹时，连同下面的子文件夹和文档、已上传文件一起删掉。 */
export async function cascadeDeleteFolder(db: Queryable, projectId: string, folderId: string) {
  const documents = await db.query(
    `${FOLDER_TREE}
     DELETE FROM documents
     WHERE author_id IS NULL
       AND parent_type = 'folder'
       AND parent_id IN (SELECT id FROM doomed)
     RETURNING id, storage_path`,
    [folderId, projectId]
  );
  const folders = await db.query(
    `${FOLDER_TREE}
     DELETE FROM folders WHERE id IN (SELECT id FROM doomed) AND project_id = $2
     RETURNING id`,
    [folderId, projectId]
  );
  const folderIds = folders.rows.map((row) => row.id as string);
  const documentIds = documents.rows.map((row) => row.id as string);
  if (documentIds.length > 0) {
    await db.query(
      `DELETE FROM item_shares WHERE target_type = 'document' AND target_id = ANY($1::uuid[])`,
      [documentIds]
    );
    await db.query(
      `DELETE FROM document_task_list_shares WHERE document_id = ANY($1::uuid[])`,
      [documentIds]
    );
  }
  if (folderIds.length > 0) {
    await db.query(
      `DELETE FROM item_shares WHERE target_type = 'folder' AND target_id = ANY($1::uuid[])`,
      [folderIds]
    );
  }
  await removeStoredFiles(documents.rows.map((row) => row.storage_path));
  return {
    folderIds,
    documentIds
  };
}

const DOOMED_FOLDERS = `
  WITH RECURSIVE doomed AS (
    SELECT id, project_id
    FROM folders
    WHERE parent_id = $1 AND parent_type IN ('requirement', 'stage')
    UNION ALL
    SELECT f.id, f.project_id
    FROM folders f
    JOIN doomed d ON f.parent_type = 'folder' AND f.parent_id = d.id AND f.project_id = d.project_id
  )
`;

/** 删除需求时一并删掉挂在该需求或阶段上的文件夹、嵌套文件夹，以及里面的文档和文件。 */
export async function deleteFoldersUnderRequirement(db: Queryable, requirementId: string) {
  const removed = await db.query(
    `${DOOMED_FOLDERS}
     DELETE FROM documents
     WHERE author_id IS NULL
       AND (
         (parent_type IN ('requirement', 'stage') AND parent_id = $1)
         OR (parent_type = 'folder' AND parent_id IN (SELECT id FROM doomed))
       )
     RETURNING storage_path`,
    [requirementId]
  );
  await db.query(
    `${DOOMED_FOLDERS}
     DELETE FROM folders WHERE id IN (SELECT id FROM doomed)`,
    [requirementId]
  );
  await removeStoredFiles(removed.rows.map((row) => row.storage_path));
}

export interface FolderPathNode {
  id: string;
  name: string;
  parentType?: string | null;
  parent_type?: string | null;
  parentId?: string | null;
  parent_id?: string | null;
  stage?: string | null;
}

export function normalizePathSegments(raw: string): string[] {
  return String(raw ?? '')
    .split(/[\\/]/)
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0);
}

/**
 * 计算项目组内全部文件夹的完整路径（以 `/` 分隔，如 `前端/2026-12-28`、`全局/后端/2026-12-28`）。
 * 带环路保护，避免异常数据死循环。
 */
export function computeFolderPaths(folders: FolderPathNode[]): Map<string, string> {
  const byId = new Map<string, FolderPathNode>();
  for (const folder of folders) {
    if (folder?.id) byId.set(String(folder.id), folder);
  }
  const cache = new Map<string, string>();
  const resolve = (id: string, visiting: Set<string>): string => {
    const cached = cache.get(id);
    if (cached !== undefined) return cached;
    const node = byId.get(id);
    if (!node) return '';
    const name = String(node.name ?? '').trim();
    const pType = node.parentType ?? node.parent_type ?? 'project';
    const pId = node.parentId ?? node.parent_id ?? null;
    let full = name;
    if (pType === 'folder' && pId && byId.has(String(pId)) && !visiting.has(String(pId))) {
      visiting.add(id);
      const parentPath = resolve(String(pId), visiting);
      visiting.delete(id);
      full = parentPath ? `${parentPath}/${name}` : name;
    } else if (pType === 'global') {
      full = `全局/${name}`;
    } else if (pType === 'stage' && node.stage) {
      full = `${String(node.stage).trim()}/${name}`;
    }
    cache.set(id, full);
    return full;
  };
  for (const id of byId.keys()) {
    resolve(id, new Set());
  }
  return cache;
}

/** 计算单篇图书馆文档的完整路径（如 `前端/2026-12-28/接口说明.md`、`全局/产品.md`）。 */
export function computeDocumentPath(
  doc: {
    title?: string | null;
    fileName?: string | null;
    file_name?: string | null;
    parentType?: string | null;
    parent_type?: string | null;
    parentId?: string | null;
    parent_id?: string | null;
    stage?: string | null;
    parentStage?: string | null;
    parent_stage?: string | null;
  },
  folderPaths: Map<string, string>
): { path: string; folderPath: string | null } {
  const leaf = String(doc.title ?? doc.fileName ?? doc.file_name ?? '').trim() || '未命名文档';
  const pType = doc.parentType ?? doc.parent_type ?? null;
  const pId = doc.parentId ?? doc.parent_id ?? null;
  const stage = doc.stage ?? doc.parentStage ?? doc.parent_stage ?? null;
  if (pType === 'folder' && pId) {
    const folderPath = folderPaths.get(String(pId)) ?? null;
    return {
      path: folderPath ? `${folderPath}/${leaf}` : leaf,
      folderPath
    };
  }
  if (pType === 'global') {
    return { path: `全局/${leaf}`, folderPath: '全局' };
  }
  if (pType === 'stage' && stage) {
    const s = String(stage).trim();
    return { path: s ? `${s}/${leaf}` : leaf, folderPath: s || null };
  }
  return { path: leaf, folderPath: null };
}
