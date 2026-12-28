import { Router } from 'express';
import { MemberRole, windowsNameError } from '@gteam/shared';
import { query } from '../db';
import { field, isUuid } from '../http';
import { loadTeamAccess, sendAccessError } from '../access';
import { authenticateToken } from './auth';

const router = Router();
router.use(authenticateToken);

const DEFAULT_ROLES = Object.values(MemberRole);

function mapRole(row: any) {
  return {
    id: String(row.id),
    teamId: String(row.team_id),
    name: String(row.name),
    sortOrder: Number(row.sort_order ?? 0),
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null
  };
}

async function listRoleRows(teamId: string) {
  const result = await query(
    `SELECT id, team_id, name, sort_order, created_at
     FROM team_work_roles
     WHERE team_id = $1
     ORDER BY sort_order ASC, name ASC`,
    [teamId]
  );
  return result.rows;
}

/** 成员可读当前团队可选角色；无自定义时返回内置默认列表（无 id）。 */
router.get('/:teamId/work-roles', async (req, res) => {
  try {
    const userId = String((req as any).user?.userId || '');
    const teamId = String(req.params.teamId || '');
    const access = await loadTeamAccess(userId, teamId);
    if (!access.ok) return sendAccessError(res, access);
    const rows = await listRoleRows(teamId);
    if (rows.length === 0) {
      return res.json({
        success: true,
        data: {
          custom: false,
          roles: DEFAULT_ROLES.map((name, index) => ({
            id: null,
            teamId,
            name,
            sortOrder: index,
            createdAt: null
          }))
        }
      });
    }
    return res.json({ success: true, data: { custom: true, roles: rows.map(mapRole) } });
  } catch (error) {
    console.error('列出工作角色失败:', error);
    return res.status(500).json({ success: false, error: '列出工作角色失败' });
  }
});

router.post('/:teamId/work-roles', async (req, res) => {
  try {
    const userId = String((req as any).user?.userId || '');
    const teamId = String(req.params.teamId || '');
    const access = await loadTeamAccess(userId, teamId);
    if (!access.ok) return sendAccessError(res, access);
    if (!access.access.isAdmin) {
      return res.status(403).json({ success: false, error: '只有管理员可以维护角色列表' });
    }
    const name = typeof field(req.body, 'name') === 'string' ? String(field(req.body, 'name')).trim() : '';
    if (!name) return res.status(400).json({ success: false, error: '角色名称不能为空' });
    if (name.length > 40) return res.status(400).json({ success: false, error: '角色名称不能超过 40 个字符' });
    {
      // 角色名会变成项目组里的角色文件夹名，并同步到本地磁盘；Windows 保留名（CON、NUL、COM1…）建不出来
      const fsError = windowsNameError(name, '角色名称');
      if (fsError) return res.status(400).json({ success: false, error: fsError });
    }
    const sortRaw = field(req.body, 'sortOrder', 'sort_order');
    const sortOrder = typeof sortRaw === 'number' && Number.isInteger(sortRaw) ? sortRaw : 0;

    // 首次自定义时若表空，先种入默认角色，再追加/更新
    const existing = await listRoleRows(teamId);
    if (existing.length === 0) {
      let order = 0;
      for (const roleName of DEFAULT_ROLES) {
        await query(
          `INSERT INTO team_work_roles (team_id, name, sort_order) VALUES ($1, $2, $3)
           ON CONFLICT (team_id, name) DO NOTHING`,
          [teamId, roleName, order]
        );
        order += 1;
      }
    }

    const inserted = await query(
      `INSERT INTO team_work_roles (team_id, name, sort_order)
       VALUES ($1, $2, $3)
       ON CONFLICT (team_id, name) DO UPDATE SET sort_order = EXCLUDED.sort_order
       RETURNING id, team_id, name, sort_order, created_at`,
      [teamId, name, sortOrder]
    );
    return res.json({ success: true, data: mapRole(inserted.rows[0]) });
  } catch (error) {
    console.error('创建工作角色失败:', error);
    return res.status(500).json({ success: false, error: '创建工作角色失败' });
  }
});

router.put('/:teamId/work-roles/:roleId', async (req, res) => {
  try {
    const userId = String((req as any).user?.userId || '');
    const teamId = String(req.params.teamId || '');
    const roleId = String(req.params.roleId || '');
    if (!isUuid(roleId)) return res.status(400).json({ success: false, error: '角色 ID 无效' });
    const access = await loadTeamAccess(userId, teamId);
    if (!access.ok) return sendAccessError(res, access);
    if (!access.access.isAdmin) {
      return res.status(403).json({ success: false, error: '只有管理员可以维护角色列表' });
    }
    const name = typeof field(req.body, 'name') === 'string' ? String(field(req.body, 'name')).trim() : '';
    if (!name) return res.status(400).json({ success: false, error: '角色名称不能为空' });
    if (name.length > 40) return res.status(400).json({ success: false, error: '角色名称不能超过 40 个字符' });
    {
      // 角色名会变成项目组里的角色文件夹名，并同步到本地磁盘；Windows 保留名（CON、NUL、COM1…）建不出来
      const fsError = windowsNameError(name, '角色名称');
      if (fsError) return res.status(400).json({ success: false, error: fsError });
    }
    const sortRaw = field(req.body, 'sortOrder', 'sort_order');
    const sortOrder = typeof sortRaw === 'number' && Number.isInteger(sortRaw) ? sortRaw : undefined;

    const previous = await query(
      'SELECT name FROM team_work_roles WHERE id = $1 AND team_id = $2',
      [roleId, teamId]
    );
    const oldName = previous.rows[0]?.name != null ? String(previous.rows[0].name) : null;

    const updated = await query(
      sortOrder === undefined
        ? `UPDATE team_work_roles SET name = $1 WHERE id = $2 AND team_id = $3
           RETURNING id, team_id, name, sort_order, created_at`
        : `UPDATE team_work_roles SET name = $1, sort_order = $4 WHERE id = $2 AND team_id = $3
           RETURNING id, team_id, name, sort_order, created_at`,
      sortOrder === undefined ? [name, roleId, teamId] : [name, roleId, teamId, sortOrder]
    );
    if (updated.rows.length === 0) {
      return res.status(404).json({ success: false, error: '角色不存在' });
    }
    // 改名同步：已选了旧角色名的成员、按旧角色订阅、未完成的阶段待办，一并改成新名字。
    // 已有的角色文件夹不自动改名（文件夹里可能有文档、本地同步路径），需要的话在文件管理里手动改。
    let membersUpdated = 0;
    if (oldName && oldName !== name) {
      const members = await query(
        'UPDATE team_members SET role = $1 WHERE team_id = $2 AND role = $3 RETURNING user_id',
        [name, teamId, oldName]
      );
      membersUpdated = members.rows.length;
      await query(
        `UPDATE subscriptions SET target_role = $1
         WHERE target_role = $2 AND project_id IN (SELECT id FROM projects WHERE team_id = $3)`,
        [name, oldName, teamId]
      );
      await query(
        `UPDATE stage_todos SET role = $1, updated_at = CURRENT_TIMESTAMP
         WHERE role = $2 AND status = 'open'
           AND requirement_id IN (
             SELECT r.id FROM requirements r JOIN projects p ON p.id = r.project_id WHERE p.team_id = $3
           )`,
        [name, oldName, teamId]
      );
    }
    return res.json({ success: true, data: { ...mapRole(updated.rows[0]), renamedFrom: oldName !== name ? oldName : null, membersUpdated } });
  } catch (error: any) {
    if (String(error?.code) === '23505') {
      return res.status(409).json({ success: false, error: '同名角色已存在' });
    }
    console.error('更新工作角色失败:', error);
    return res.status(500).json({ success: false, error: '更新工作角色失败' });
  }
});

router.delete('/:teamId/work-roles/:roleId', async (req, res) => {
  try {
    const userId = String((req as any).user?.userId || '');
    const teamId = String(req.params.teamId || '');
    const roleId = String(req.params.roleId || '');
    if (!isUuid(roleId)) return res.status(400).json({ success: false, error: '角色 ID 无效' });
    const access = await loadTeamAccess(userId, teamId);
    if (!access.ok) return sendAccessError(res, access);
    if (!access.access.isAdmin) {
      return res.status(403).json({ success: false, error: '只有管理员可以维护角色列表' });
    }
    const deleted = await query(
      `DELETE FROM team_work_roles WHERE id = $1 AND team_id = $2 RETURNING id`,
      [roleId, teamId]
    );
    if (deleted.rows.length === 0) {
      return res.status(404).json({ success: false, error: '角色不存在' });
    }
    return res.json({ success: true, data: { id: roleId } });
  } catch (error) {
    console.error('删除工作角色失败:', error);
    return res.status(500).json({ success: false, error: '删除工作角色失败' });
  }
});

export default router;
