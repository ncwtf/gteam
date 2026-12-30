import { Router } from 'express';
import { query } from '../db';
import { loadProjectAccess, sendAccessError } from '../access';
import { isUuid } from '../http';
import { canManageOwnedResource } from '../resourceOwnership';
import { authenticateToken } from './auth';

export const grantRoutes = Router();
const path = '/:projectId/member-permissions/:kind/:id';
grantRoutes.route(path).get(authenticateToken, handle).put(authenticateToken, handle);

async function handle(req: any, res: any) {
  try {
    const user = req.user.userId;
    const { projectId, kind, id } = req.params;
    if (!['document','folder'].includes(kind) || !isUuid(id)) {
      return res.status(400).json({ success: false, error: '无效的权限目标' });
    }
    const access = await loadProjectAccess(user, projectId);
    if (!access.ok) return sendAccessError(res, access);
    const team = access.access.teamId;
    const resource = await query(kind === 'folder'
      ? 'SELECT COALESCE(owner_id,created_by) AS owner FROM folders WHERE id=$1 AND project_id=$2'
      : `SELECT owner_id AS owner FROM documents WHERE id=$1 AND project_id=$2 AND author_id IS NULL AND partition <> 'personal'`,
      [id, projectId]);
    const row = resource.rows[0];
    if (!row) return res.status(404).json({ success: false, error: '资源不存在或不支持授权' });
    if (!await canManageOwnedResource({ userId: user, teamId: team, ownerId: row.owner })) {
      return res.status(403).json({ success: false, error: '只有资源所有者和管理员可分配权限' });
    }
    if (req.method === 'PUT') {
      const { userId, permission } = req.body ?? {};
      if (typeof userId !== 'string' || !isUuid(userId) || !['read','write','manage','inherit'].includes(permission)) {
        return res.status(400).json({ success: false, error: '请选择成员和权限' });
      }
      const target = await query(
        'SELECT user_id FROM team_members WHERE team_id=$1 AND user_id=$2 AND NOT (is_admin OR is_owner)',
        [team,userId]);
      if (!target.rowCount || target.rows[0].user_id === row.owner) {
        return res.status(403).json({ success: false, error: '不能调整所有者、管理员或团队外账号' });
      }
      if (permission === 'inherit') {
        await query(`DELETE FROM resource_permissions WHERE resource_type=$1 AND resource_id=$2
          AND subject_type='user' AND subject_id=$3`, [kind,id,userId]);
      } else {
        await query(`INSERT INTO resource_permissions(resource_type,resource_id,subject_type,subject_id,permission,granted_by)
          VALUES ($1,$2,'user',$3,$4,$5)
          ON CONFLICT(resource_type,resource_id,subject_id) WHERE subject_type='user' AND resource_type IN ('folder','document')
          DO UPDATE SET permission=EXCLUDED.permission, granted_by=EXCLUDED.granted_by, created_at=NOW()`,
          [kind,id,userId,permission,user]);
      }
    }
    const members = await query(
      `SELECT u.id, COALESCE(NULLIF(u.name, ''), u.email) AS name, COALESCE(rp.permission,'inherit') AS permission
       FROM team_members tm JOIN users u ON u.id=tm.user_id
       LEFT JOIN resource_permissions rp ON rp.resource_type=$1 AND rp.resource_id=$2
         AND rp.subject_type='user' AND rp.subject_id=u.id
       WHERE tm.team_id=$3 AND u.id IS DISTINCT FROM $4::uuid AND NOT (tm.is_admin OR tm.is_owner)
       ORDER BY u.name,u.id`, [kind,id,team,row.owner]);
    return res.json({ success: true, data: members.rows });
  } catch {
    return res.status(500).json({ success: false, error: '成员权限操作失败' });
  }
}
