import { query } from './db';

export type Level = 'read' | 'write' | 'manage';
type Kind = 'folder' | 'document';
type Db = { query: (text: string, values: any[]) => Promise<{ rows: any[] }> };

// A direct override wins, followed by the nearest ancestor folder. No override
// leaves the legacy policy intact. Never use an override to grant visibility.
export async function memberPermission(
  project: string, kind: Kind, id: string, user: string, db: Db = { query }
): Promise<Level | null> {
  const result = await db.query(
    `WITH RECURSIVE ancestry AS (
       SELECT $2::text AS kind, $3::uuid AS id, 0 AS depth, ARRAY[$3::uuid] AS seen
       UNION ALL
       SELECT 'folder', parent.id, a.depth + 1, array_append(a.seen, parent.id)
       FROM ancestry a
       LEFT JOIN documents d ON a.kind='document' AND d.id=a.id AND d.project_id=$1 AND d.parent_type='folder'
       LEFT JOIN folders f ON a.kind='folder' AND f.id=a.id AND f.project_id=$1 AND f.parent_type='folder'
       JOIN folders parent ON parent.project_id=$1 AND parent.id=COALESCE(d.parent_id,f.parent_id)
       WHERE NOT (parent.id=ANY(a.seen))
     )
     SELECT rp.permission FROM ancestry a
       JOIN resource_permissions rp ON rp.resource_id=a.id AND rp.resource_type=a.kind
       JOIN projects p ON p.id=$1
       JOIN team_members tm ON tm.team_id=p.team_id AND tm.user_id=$4
       WHERE rp.subject_type='user' AND rp.subject_id=$4
         AND NOT (tm.is_admin OR tm.is_owner)
       ORDER BY a.depth LIMIT 1`, [project,kind,id,user]);
  return result.rows[0]?.permission ?? null;
}

export async function writableParent(project: string, parent: any, user: string) {
  if (parent?.parentType !== 'folder' || !parent.parentId) return true;
  return await memberPermission(project, 'folder', parent.parentId, user) !== 'read';
}

// Moving, deleting or sharing a tree must respect narrower grants below its root.
export async function hasRestrictedChildren(project: string, root: string, user: string): Promise<boolean> {
  const result = await query(
    `WITH RECURSIVE protected_tree AS (
       SELECT id FROM folders WHERE project_id=$1 AND id=$2
       UNION
       SELECT f.id FROM folders f JOIN protected_tree parent ON f.parent_id=parent.id
         WHERE f.project_id=$1 AND f.parent_type='folder'
     )
     SELECT 1 FROM resource_permissions rp
       JOIN projects p ON p.id=$1
       JOIN team_members tm ON tm.team_id=p.team_id AND tm.user_id=$3
       WHERE NOT (tm.is_admin OR tm.is_owner) AND rp.subject_type='user'
         AND rp.subject_id=$3 AND rp.permission <> 'manage' AND (
           (rp.resource_type='folder' AND rp.resource_id <> $2 AND rp.resource_id IN (SELECT id FROM protected_tree))
           OR (rp.resource_type='document' AND EXISTS (
             SELECT 1 FROM documents d WHERE d.project_id=$1 AND d.id=rp.resource_id
               AND d.parent_type='folder' AND d.parent_id IN (SELECT id FROM protected_tree)
           ))
         ) LIMIT 1`, [project, root, user]);
  return result.rows.length > 0;
}
