import { FolderParentType } from '@gteam/shared';
import { FolderParent, resolveFolderParent } from './folders';

interface Queryable {
  query: (text: string, params?: any[]) => Promise<{ rows: any[] }>;
}

const INVALID_NAME = /[\\/\u0000-\u001F\u007F]/;

/**
 * 文档标题沿用文件夹的名字规则，长度用文档标题上限 500。
 * 去掉首尾空白；拒绝空名、路径分隔符、控制字符，以及 `.` / `..`。
 */
export function normalizeDocumentTitle(raw: unknown): { ok: true; title: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: '缺少必要字段' };
  const title = raw.trim();
  if (!title) return { ok: false, error: '缺少必要字段' };
  if (title.length > 500) return { ok: false, error: '标题过长' };
  if (title === '.' || title === '..' || INVALID_NAME.test(title)) {
    return { ok: false, error: '标题无效' };
  }
  return { ok: true, title };
}

function present(value: unknown): string | null {
  if (value == null) return null;
  const text = String(value).trim();
  return text === '' ? null : text;
}

/**
 * 不传父级时保持旧行为：文档不挂在任何目录上。
 * 传了父级时，和用户文件夹使用同一套 project / global / requirement / stage / folder 规则。
 */
export async function resolveDocumentParent(
  db: Queryable,
  projectId: string,
  input: { parentType?: unknown; parentId?: unknown; stage?: unknown }
): Promise<{ ok: true; parent: FolderParent | null } | { ok: false; status: number; error: string }> {
  const parentType = present(input.parentType);
  const parentId = present(input.parentId);
  const stage = present(input.stage);
  if (!parentType && !parentId && !stage) return { ok: true, parent: null };
  const resolved = await resolveFolderParent(
    db,
    projectId,
    { parentType, parentId, stage },
    { defaultToProject: false }
  );
  if (!resolved.ok) return resolved;
  return { ok: true, parent: resolved.parent };
}

export function parentFromRow(row: any): FolderParent | null {
  const parentType = row?.parent_type ?? row?.parentType;
  if (!parentType) return null;
  return {
    parentType: parentType as FolderParentType,
    parentId: row.parent_id ?? row.parentId ?? null,
    stage: row.parent_stage ?? row.parentStage ?? null
  };
}

/** 同一父级下，文本文档和上传文件的标题互相唯一。未指定父级的旧文档不查重。 */
export async function documentTitleTaken(
  db: Queryable,
  projectId: string,
  parent: FolderParent,
  title: string,
  exceptId?: string | null
): Promise<boolean> {
  const result = await db.query(
    `SELECT id FROM documents
     WHERE project_id = $1
       AND author_id IS NULL
       AND parent_type = $2
       AND parent_id IS NOT DISTINCT FROM $3
       AND parent_stage IS NOT DISTINCT FROM $4
       AND title = $5
       AND ($6::uuid IS NULL OR id <> $6::uuid)
     LIMIT 1`,
    [projectId, parent.parentType, parent.parentId, parent.stage, title, exceptId ?? null]
  );
  return result.rows.length > 0;
}
