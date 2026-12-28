import { Router } from 'express';
import { WSEventType } from '@gteam/shared';
import { query } from '../db';
import { authenticateToken } from './auth';
import { PermissionChecker } from '../permissions';
import { broadcastEvent } from '../websocket';
import { mapProject } from '../serialize';
import { isSystemAdminUser } from '../resourceOwnership';
import { buildPatch, field, isUuid, sendPermission } from '../http';

const router = Router();

const ACCENT_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function parseAccentColor(raw: unknown): { provided: boolean; value: string | null; invalid: boolean } {
  if (raw === undefined) return { provided: false, value: null, invalid: false };
  if (raw === null) return { provided: true, value: null, invalid: false };
  if (typeof raw !== 'string') return { provided: true, value: null, invalid: true };
  const trimmed = raw.trim();
  if (!trimmed) return { provided: true, value: null, invalid: false };
  if (!ACCENT_COLOR_RE.test(trimmed)) return { provided: true, value: null, invalid: true };
  return { provided: true, value: trimmed.toUpperCase(), invalid: false };
}

router.use(authenticateToken);

function emitProject(teamId: string, projectId: string, type: WSEventType, payload: unknown, userId?: string) {
  broadcastEvent({
    type,
    teamId,
    projectId,
    payload,
    timestamp: new Date(),
    userId
  });
}

// 获取用户的项目列表（仅限其所在团队）
router.get('/', async (req, res) => {
  try {
    const userId = (req as any).user.userId;

    const result = await query(
      `SELECT DISTINCT p.*
       FROM projects p
       JOIN teams t ON p.team_id = t.id
       JOIN team_members tm ON t.id = tm.team_id
       WHERE tm.user_id = $1
       ORDER BY p.updated_at DESC`,
      [userId]
    );

    res.json({ success: true, data: result.rows.map(mapProject) });
  } catch (error) {
    console.error('获取项目列表错误:', error);
    res.status(500).json({ success: false, error: '获取项目组列表失败' });
  }
});

// 获取项目详情
router.get('/:id', async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const projectId = req.params.id;
    if (!isUuid(projectId)) {
      return res.status(400).json({ success: false, error: '项目组 ID 无效' });
    }

    const permission = await PermissionChecker.check({
      userId,
      resourceType: 'project',
      resourceId: projectId,
      action: 'read'
    });

    if (!permission.allowed) {
      return sendPermission(res, permission);
    }

    const result = await query('SELECT * FROM projects WHERE id = $1', [projectId]);
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: '项目组不存在' });
    }

    res.json({ success: true, data: mapProject(result.rows[0]) });
  } catch (error) {
    console.error('获取项目详情错误:', error);
    res.status(500).json({ success: false, error: '获取项目组详情失败' });
  }
});

// 创建项目（团队任意成员；创建者成为 owner_id）
router.post('/', async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const teamId = field(req.body, 'teamId', 'team_id');
    const name = field(req.body, 'name');
    const description = field(req.body, 'description');
    const gitRepoUrl = field(req.body, 'gitRepoUrl', 'git_repo_url');
    const accentColor = parseAccentColor(field(req.body, 'accentColor', 'accent_color'));
    if (accentColor.invalid) {
      return res.status(400).json({ success: false, error: '项目主题色格式无效，请使用 #RRGGBB 十六进制颜色' });
    }

    if (!teamId || !name || !String(name).trim()) {
      return res.status(400).json({ success: false, error: '缺少必要字段' });
    }
    if (!isUuid(teamId)) {
      return res.status(400).json({ success: false, error: '团队 ID 无效' });
    }

    // v0.6.6：团队内任何成员都可以创建项目组，创建者即 owner_id。
    const memberCheck = await query(
      'SELECT user_id FROM team_members WHERE team_id = $1 AND user_id = $2',
      [teamId, userId]
    );

    if (
      memberCheck.rows.length === 0 &&
      !(await isSystemAdminUser(userId, (req as any).user?.email))
    ) {
      return res.status(403).json({ success: false, error: '不是该团队成员' });
    }

    const result = await query(
      'INSERT INTO projects (team_id, name, description, git_repo_url, accent_color, owner_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
      [
        teamId,
        String(name).trim(),
        description ? String(description) : null,
        gitRepoUrl ? String(gitRepoUrl) : null,
        accentColor.provided ? accentColor.value : null,
        userId
      ]
    );

    const project = mapProject(result.rows[0]);
    emitProject(String(teamId), project.id, WSEventType.ProjectCreated, project, userId);
    res.json({ success: true, data: project });
  } catch (error) {
    console.error('创建项目错误:', error);
    res.status(500).json({ success: false, error: '创建项目组失败' });
  }
});

// 更新项目（创建者、团队管理员、团队所有者或系统管理员）
router.put('/:id', async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const projectId = req.params.id;
    if (!isUuid(projectId)) {
      return res.status(400).json({ success: false, error: '项目组 ID 无效' });
    }

    const permission = await PermissionChecker.check({
      userId,
      resourceType: 'project',
      resourceId: projectId,
      action: 'write'
    });
    if (!permission.allowed) {
      return sendPermission(res, permission);
    }

    const name = field(req.body, 'name');
    const description = field(req.body, 'description');
    const gitRepoUrl = field(req.body, 'gitRepoUrl', 'git_repo_url');
    const accentColor = parseAccentColor(field(req.body, 'accentColor', 'accent_color'));
    if (accentColor.invalid) {
      return res.status(400).json({ success: false, error: '项目主题色格式无效，请使用 #RRGGBB 十六进制颜色' });
    }
    if (name !== undefined && !String(name).trim()) {
      return res.status(400).json({ success: false, error: '项目组名称不能为空' });
    }

    const patch: Record<string, unknown> = {};
    if (name !== undefined) patch.name = String(name).trim();
    if (description !== undefined) patch.description = description ? String(description) : null;
    if (gitRepoUrl !== undefined) patch.git_repo_url = gitRepoUrl ? String(gitRepoUrl) : null;
    if (accentColor.provided) patch.accent_color = accentColor.value;

    const built = buildPatch('projects', projectId, patch);
    if (!built) {
      return res.status(400).json({ success: false, error: '没有可更新的字段' });
    }

    const result = await query(built.text, built.params);
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: '项目组不存在' });
    }

    const project = mapProject(result.rows[0]);
    emitProject(result.rows[0].team_id, project.id, WSEventType.ProjectUpdated, project, userId);
    res.json({ success: true, data: project });
  } catch (error) {
    console.error('更新项目错误:', error);
    res.status(500).json({ success: false, error: '更新项目组失败' });
  }
});

// 把项目组迁到另一个空间（团队）。内容记录仍挂在原项目组 ID 上。
router.post('/:id/migrate', async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const projectId = req.params.id;
    if (!isUuid(projectId)) {
      return res.status(400).json({ success: false, error: '项目组 ID 无效' });
    }
    const teamId = field(req.body, 'teamId', 'team_id');
    if (!teamId) {
      return res.status(400).json({ success: false, error: '缺少必要字段' });
    }
    if (!isUuid(teamId)) {
      return res.status(400).json({ success: false, error: '团队 ID 无效' });
    }

    const projectResult = await query('SELECT * FROM projects WHERE id = $1', [projectId]);
    if (projectResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: '项目组不存在' });
    }
    const current = projectResult.rows[0];
    if (String(current.team_id) === String(teamId)) {
      return res.status(400).json({ success: false, error: '不能迁移到当前空间' });
    }

    const currentAdmin = await query(
      'SELECT is_admin FROM team_members WHERE team_id = $1 AND user_id = $2',
      [current.team_id, userId]
    );
    if (!currentAdmin.rows[0]?.is_admin) {
      return res.status(403).json({ success: false, error: '需要管理员权限' });
    }

    const targetTeam = await query('SELECT id FROM teams WHERE id = $1', [teamId]);
    if (targetTeam.rows.length === 0) {
      return res.status(404).json({ success: false, error: '目标空间不存在' });
    }

    const targetAdmin = await query(
      'SELECT is_admin FROM team_members WHERE team_id = $1 AND user_id = $2',
      [teamId, userId]
    );
    if (!targetAdmin.rows[0]?.is_admin) {
      return res.status(403).json({ success: false, error: '需要管理员权限' });
    }

    const clash = await query(
      'SELECT id FROM projects WHERE team_id = $1 AND name = $2 AND id <> $3 LIMIT 1',
      [teamId, current.name, projectId]
    );
    if (clash.rows.length > 0) {
      return res.status(409).json({ success: false, error: '目标空间已有同名项目组' });
    }

    const result = await query(
      'UPDATE projects SET team_id = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING *',
      [teamId, projectId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: '项目组不存在' });
    }

    const project = mapProject(result.rows[0]);
    emitProject(current.team_id, project.id, WSEventType.ProjectDeleted, { id: project.id, name: project.name, teamId: current.team_id, ownerId: project.ownerId ?? null }, userId);
    emitProject(String(teamId), project.id, WSEventType.ProjectCreated, project, userId);
    res.json({ success: true, data: project });
  } catch (error) {
    console.error('迁移项目组错误:', error);
    res.status(500).json({ success: false, error: '迁移项目组失败' });
  }
});

// 归档项目组（团队管理员）。只写 archivedAt，不改项目组本名。
router.post('/:id/archive', async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const projectId = req.params.id;
    if (!isUuid(projectId)) {
      return res.status(400).json({ success: false, error: '项目组 ID 无效' });
    }

    const permission = await PermissionChecker.check({
      userId,
      resourceType: 'project',
      resourceId: projectId,
      action: 'write'
    });
    if (!permission.allowed) {
      return sendPermission(res, permission);
    }

    const existing = await query('SELECT * FROM projects WHERE id = $1', [projectId]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ success: false, error: '项目组不存在' });
    }
    if (existing.rows[0].archived_at) {
      return res.status(409).json({ success: false, error: '项目组已经归档' });
    }

    const result = await query(
      `UPDATE projects
       SET archived_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND archived_at IS NULL
       RETURNING *`,
      [projectId]
    );
    if (result.rows.length === 0) {
      return res.status(409).json({ success: false, error: '项目组已经归档' });
    }

    const project = mapProject(result.rows[0]);
    emitProject(result.rows[0].team_id, project.id, WSEventType.ProjectUpdated, project, userId);
    res.json({ success: true, data: project });
  } catch (error) {
    console.error('归档项目组错误:', error);
    res.status(500).json({ success: false, error: '归档项目组失败' });
  }
});

// 取消归档（团队管理员）。本名保持不变。
router.post('/:id/unarchive', async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const projectId = req.params.id;
    if (!isUuid(projectId)) {
      return res.status(400).json({ success: false, error: '项目组 ID 无效' });
    }

    const permission = await PermissionChecker.check({
      userId,
      resourceType: 'project',
      resourceId: projectId,
      action: 'write'
    });
    if (!permission.allowed) {
      return sendPermission(res, permission);
    }

    const existing = await query('SELECT * FROM projects WHERE id = $1', [projectId]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ success: false, error: '项目组不存在' });
    }
    if (!existing.rows[0].archived_at) {
      return res.status(409).json({ success: false, error: '项目组未归档' });
    }

    const result = await query(
      `UPDATE projects
       SET archived_at = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND archived_at IS NOT NULL
       RETURNING *`,
      [projectId]
    );
    if (result.rows.length === 0) {
      return res.status(409).json({ success: false, error: '项目组未归档' });
    }

    const project = mapProject(result.rows[0]);
    emitProject(result.rows[0].team_id, project.id, WSEventType.ProjectUpdated, project, userId);
    res.json({ success: true, data: project });
  } catch (error) {
    console.error('取消归档项目组错误:', error);
    res.status(500).json({ success: false, error: '取消归档失败' });
  }
});

// 删除项目（创建者、团队管理员、团队所有者或系统管理员）
router.delete('/:id', async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const projectId = req.params.id;
    if (!isUuid(projectId)) {
      return res.status(400).json({ success: false, error: '项目组 ID 无效' });
    }

    const permission = await PermissionChecker.check({
      userId,
      resourceType: 'project',
      resourceId: projectId,
      action: 'delete'
    });
    if (!permission.allowed) {
      return sendPermission(res, permission);
    }

    const result = await query('DELETE FROM projects WHERE id = $1 RETURNING *', [projectId]);
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: '项目组不存在' });
    }

    const row = result.rows[0];
    emitProject(row.team_id, row.id, WSEventType.ProjectDeleted, { id: row.id, name: row.name, teamId: row.team_id, ownerId: row.owner_id ?? null }, userId);
    res.json({ success: true, message: '项目组已删除' });
  } catch (error) {
    console.error('删除项目错误:', error);
    res.status(500).json({ success: false, error: '删除项目组失败' });
  }
});

export default router;
