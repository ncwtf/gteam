import { query } from './db';
import { isUuid } from './http';
import { hashToken, isExpired, type SharePermission } from './shareTokens';

export type ItemShare = {
  id: string;
  targetType: 'document' | 'folder';
  targetId: string;
  permission: SharePermission;
  expiresAt: Date;
  createdBy: string | null;
};

export type LiveItemShare =
  | { ok: true; share: ItemShare }
  | { ok: false; status: number; error: string };

export async function loadLiveItemShare(token: string): Promise<LiveItemShare> {
  if (!token) return { ok: false, status: 404, error: '分享不存在' };
  const result = await query(
    `SELECT id, target_type, target_id, permission, expires_at, created_by
     FROM item_shares
     WHERE token_hash = $1`,
    [hashToken(token)]
  );
  const row = result.rows[0] as
    | {
        id?: string;
        target_type?: string;
        target_id?: string;
        permission?: string;
        expires_at?: Date | string;
        created_by?: string | null;
      }
    | undefined;
  if (!row?.id || !row.target_type || !row.target_id || !row.expires_at) {
    return { ok: false, status: 404, error: '分享不存在' };
  }
  if (isExpired(row.expires_at)) {
    return { ok: false, status: 410, error: '分享已过期' };
  }
  if (row.target_type !== 'document' && row.target_type !== 'folder') {
    return { ok: false, status: 404, error: '分享不存在' };
  }
  return {
    ok: true,
    share: {
      id: String(row.id),
      targetType: row.target_type,
      targetId: String(row.target_id),
      permission: row.permission === 'write' ? 'write' : 'read',
      expiresAt: new Date(row.expires_at),
      createdBy: row.created_by ? String(row.created_by) : null
    }
  };
}

export function extractMarkdownDocumentIds(content: unknown): string[] {
  const text = typeof content === 'string' ? content : '';
  const matches = text.matchAll(
    /\/api\/documents\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/content/g
  );
  const ids = new Set<string>();
  for (const match of matches) ids.add(match[1].toLowerCase());
  return [...ids];
}

export function sameDocumentParent(left: any, right: any): boolean {
  return (
    String(left?.project_id ?? '') === String(right?.project_id ?? '')
    && (left?.parent_type ?? null) === (right?.parent_type ?? null)
    && (left?.parent_id ?? null) === (right?.parent_id ?? null)
    && (left?.parent_stage ?? null) === (right?.parent_stage ?? null)
  );
}

export async function loadFolderSubtreeIds(projectId: string, rootId: string): Promise<Set<string> | null> {
  const root = await query(
    'SELECT id FROM folders WHERE id = $1 AND project_id = $2',
    [rootId, projectId]
  );
  if (root.rows.length === 0) return null;
  const tree = await query(
    `WITH RECURSIVE tree AS (
       SELECT id FROM folders WHERE id = $1 AND project_id = $2
       UNION ALL
       SELECT f.id
       FROM folders f
       JOIN tree t ON f.parent_type = 'folder' AND f.parent_id = t.id AND f.project_id = $2
     )
     SELECT id FROM tree`,
    [rootId, projectId]
  );
  return new Set(tree.rows.map((row: { id: string }) => String(row.id)));
}

export async function documentInFolderShare(doc: any, folderId: string): Promise<boolean> {
  if (!doc || doc.author_id || doc.parent_type !== 'folder' || !doc.parent_id) return false;
  const tree = await loadFolderSubtreeIds(String(doc.project_id), folderId);
  return Boolean(tree && tree.has(String(doc.parent_id)));
}

export async function canAccessDocumentThroughShare(share: ItemShare, doc: any): Promise<boolean> {
  if (!doc || doc.author_id) return false;
  if (share.targetType === 'document') {
    if (String(doc.id) === share.targetId) return true;
    const shared = await query('SELECT * FROM documents d WHERE d.id = $1', [share.targetId]);
    const root = shared.rows[0];
    if (!root || root.author_id) return false;
    if (!sameDocumentParent(root, doc)) return false;
    return extractMarkdownDocumentIds(root.content).includes(String(doc.id).toLowerCase());
  }
  return documentInFolderShare(doc, share.targetId);
}

export async function canAccessReferencedImage(sharedDoc: any, imageDoc: any): Promise<boolean> {
  if (!sharedDoc || !imageDoc || imageDoc.author_id) return false;
  if (String(sharedDoc.id) === String(imageDoc.id)) return true;
  if (!sameDocumentParent(sharedDoc, imageDoc)) return false;
  return extractMarkdownDocumentIds(sharedDoc.content).includes(String(imageDoc.id).toLowerCase());
}

export function shareTokenFromRequest(req: { query?: any; get?: (name: string) => string | undefined }): string {
  const queryToken = req.query?.shareToken ?? req.query?.share_token;
  if (typeof queryToken === 'string' && queryToken.trim()) return queryToken.trim();
  if (Array.isArray(queryToken) && typeof queryToken[0] === 'string' && queryToken[0].trim()) {
    return queryToken[0].trim();
  }
  const header = req.get?.('x-share-token');
  return typeof header === 'string' ? header.trim() : '';
}

export function isLibraryDocument(row: any): boolean {
  return Boolean(row) && !row.author_id && isUuid(String(row.id || ''));
}

export type ShareViewTable = 'item_shares' | 'document_task_list_shares' | 'user_task_list_shares';

/** 公开分享页成功打开一次就记一次：次数 +1，并刷新最后查看时间。 */
export async function recordShareView(table: ShareViewTable, id: string): Promise<void> {
  if (!id) return;
  await query(
    `UPDATE ${table}
     SET view_count = COALESCE(view_count, 0) + 1,
         last_viewed_at = CURRENT_TIMESTAMP
     WHERE id = $1`,
    [id]
  );
}

