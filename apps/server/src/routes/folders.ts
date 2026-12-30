import { Router } from 'express';
import { WSEventType } from '@gteam/shared';
import { query } from '../db';
import { authenticateToken } from './auth';
import { asString, field, isUuid } from '../http';
import { loadProjectAccess, sendAccessError } from '../access';
import { mapProjectFolder } from '../serialize';
import { cascadeDeleteFolder, computeFolderPaths, normalizeFolderName, normalizePathSegments, resolveFolderParent } from '../folders';
import { broadcastEvent } from '../websocket';
import { hasRestrictedChildren, memberPermission, writableParent } from '../memberPermissions';
import { canManageOwnedResource } from '../resourceOwnership';

const router = Router();

async function emitFolderEvent(
  projectId: string,
  type: WSEventType.FolderCreated | WSEventType.FolderUpdated | WSEventType.FolderDeleted,
  payload: unknown,
  userId?: string
) {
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


// 管理权限可以来自所有权、管理员身份或显式授权。
async function canManageFolder(
  req: any,
  access: { teamId: string; isAdmin: boolean },
  folder: { id: string; project_id: string; owner_id?: string | null; created_by?: string | null }
): Promise<boolean> {
  if (access.isAdmin) return true;
  if (await memberPermission(folder.project_id, 'folder', folder.id, userIdOf(req)) === 'manage') return true;
  return canManageOwnedResource({
    userId: userIdOf(req),
    teamId: access.teamId,
    ownerId: folder.owner_id ?? folder.created_by ?? null,
    email: req.user?.email ?? null
  });
}

router.use(authenticateToken);

function userIdOf(req: any): string {
  return req.user.userId;
}

// 列出文件夹。不带父级条件时返回项目组内全部，方便客户端自己组树。
router.get('/:projectId/folders', async (req, res) => {
  try {
    const access = await loadProjectAccess(userIdOf(req), req.params.projectId);
    if (!access.ok) return sendAccessError(res, access);

    const parentType = asString(req.query.parentType);
    const parentId = asString(req.query.parentId);
    const stage = asString(req.query.stage);
    const pathQuery = asString(req.query.path) ?? asString(req.query.folderPath);
    const filtering = [parentType, parentId, stage].some((value) => value != null && value !== '');

    const allResult = await query(
      `SELECT * FROM folders
       WHERE project_id = $1
       ORDER BY created_at ASC, name ASC`,
      [access.access.projectId]
    );
    const folderPaths = computeFolderPaths(allResult.rows);
    const withPath = (row: any) => ({
      ...mapProjectFolder(row),
      path: folderPaths.get(String(row.id)) ?? String(row.name ?? '')
    });

    if (!filtering) {
      let mapped = allResult.rows.map(withPath);
      if (pathQuery && pathQuery.trim()) {
        const wanted = normalizePathSegments(pathQuery).join('/');
        mapped = mapped.filter((item) => item.path === wanted || item.path.startsWith(`${wanted}/`));
      }
      return res.json({ success: true, data: mapped });
    }

    const parent = await resolveFolderParent(
      { query },
      access.access.projectId,
      { parentType, parentId, stage },
      { defaultToProject: false }
    );
    if (!parent.ok) return res.status(parent.status).json({ success: false, error: parent.error });

    const result = await query(
      `SELECT * FROM folders
       WHERE project_id = $1
         AND parent_type = $2
         AND parent_id IS NOT DISTINCT FROM $3
         AND stage IS NOT DISTINCT FROM $4
       ORDER BY created_at ASC, name ASC`,
      [access.access.projectId, parent.parent.parentType, parent.parent.parentId, parent.parent.stage]
    );
    let mapped = result.rows.map(withPath);
    if (pathQuery && pathQuery.trim()) {
      const wanted = normalizePathSegments(pathQuery).join('/');
      mapped = mapped.filter((item) => item.path === wanted || item.path.startsWith(`${wanted}/`));
    }
    res.json({ success: true, data: mapped });
  } catch (error) {
    console.error('列出文件夹错误:', error);
    res.status(500).json({ success: false, error: '列出文件夹失败' });
  }
});

// 新建文件夹。项目组成员即可，和登记 Git 项目、创建需求相同，不要求管理员。
router.post('/:projectId/folders', async (req, res) => {
  try {
    const access = await loadProjectAccess(userIdOf(req), req.params.projectId);
    if (!access.ok) return sendAccessError(res, access);

    const name = normalizeFolderName(field(req.body, 'name'));
    if (!name.ok) return res.status(400).json({ success: false, error: name.error });

    const parent = await resolveFolderParent(
      { query },
      access.access.projectId,
      {
        parentType: field(req.body, 'parentType', 'parent_type'),
        parentId: field(req.body, 'parentId', 'parent_id'),
        stage: field(req.body, 'stage')
      },
      { defaultToProject: true }
    );
    if (!parent.ok) return res.status(parent.status).json({ success: false, error: parent.error });
    if (!await writableParent(access.access.projectId, parent.parent, userIdOf(req))) {
      return res.status(403).json({ success: false, error: '目标文件夹为只读' });
    }

    const existing = await query(
      `SELECT id FROM folders
       WHERE project_id = $1
         AND parent_type = $2
         AND parent_id IS NOT DISTINCT FROM $3
         AND stage IS NOT DISTINCT FROM $4
         AND name = $5
       LIMIT 1`,
      [
        access.access.projectId,
        parent.parent.parentType,
        parent.parent.parentId,
        parent.parent.stage,
        name.name
      ]
    );
    if (existing.rows.length > 0) {
      return res.status(409).json({ success: false, error: '同一位置已有同名文件夹' });
    }

    const result = await query(
      `INSERT INTO folders (project_id, name, parent_type, parent_id, stage, created_by, owner_id)
       VALUES ($1, $2, $3, $4, $5, $6, $6)
       RETURNING *`,
      [
        access.access.projectId,
        name.name,
        parent.parent.parentType,
        parent.parent.parentId,
        parent.parent.stage,
        userIdOf(req)
      ]
    );
    const folder = mapProjectFolder(result.rows[0]);
    await emitFolderEvent(access.access.projectId, WSEventType.FolderCreated, folder, userIdOf(req));
    res.json({ success: true, data: folder });
  } catch (error: any) {
    if (error?.code === '23505') {
      return res.status(409).json({ success: false, error: '同一位置已有同名文件夹' });
    }
    console.error('创建文件夹错误:', error);
    res.status(500).json({ success: false, error: '创建文件夹失败' });
  }
});

// 移动/重命名文件夹。不可移到自身或其子孙文件夹下。
router.patch('/:projectId/folders/:folderId', async (req, res) => {
  try {
    const access = await loadProjectAccess(userIdOf(req), req.params.projectId);
    if (!access.ok) return sendAccessError(res, access);
    const folderId = req.params.folderId;
    if (!isUuid(folderId)) {
      return res.status(400).json({ success: false, error: '文件夹 ID 无效' });
    }

    const found = await query(
      'SELECT * FROM folders WHERE id = $1 AND project_id = $2',
      [folderId, access.access.projectId]
    );
    if (found.rows.length === 0) {
      return res.status(404).json({ success: false, error: '文件夹不存在' });
    }
    const current = found.rows[0];
    if (!(await canManageFolder(req, access.access, current))) {
      return res.status(403).json({ success: false, error: '只有文件夹创建者、团队管理员或团队所有者可以修改' });
    }

    const nameField = field(req.body, 'name');
    let nextName = current.name as string;
    if (nameField !== undefined) {
      const normalized = normalizeFolderName(nameField);
      if (!normalized.ok) return res.status(400).json({ success: false, error: normalized.error });
      nextName = normalized.name;
    }

    const parentTypeRaw = field(req.body, 'parentType', 'parent_type');
    const parentIdRaw = field(req.body, 'parentId', 'parent_id');
    const stageRaw = field(req.body, 'stage');
    const moving = [parentTypeRaw, parentIdRaw, stageRaw].some((value) => value !== undefined);

    let nextParent = {
      parentType: current.parent_type as string,
      parentId: (current.parent_id ?? null) as string | null,
      stage: (current.stage ?? null) as string | null
    };

    if (moving) {
      if (await hasRestrictedChildren(access.access.projectId, folderId, userIdOf(req))) {
        return res.status(403).json({ success: false, error: '子目录或文档的权限不允许此操作' });
      }
      const nextType = (parentTypeRaw ?? current.parent_type) as string;
      let nextParentId: unknown = parentIdRaw === undefined ? current.parent_id : parentIdRaw;
      let nextStage: unknown = stageRaw === undefined ? current.stage : stageRaw;
      if (nextType === 'project' || nextType === 'global') {
        nextParentId = null;
        nextStage = null;
      } else if (nextType === 'folder' || nextType === 'requirement') {
        nextStage = null;
      }
      const parent = await resolveFolderParent(
        { query },
        access.access.projectId,
        {
          parentType: nextType,
          parentId: nextParentId,
          stage: nextStage
        },
        { defaultToProject: false }
      );
      if (!parent.ok) return res.status(parent.status).json({ success: false, error: parent.error });
      nextParent = parent.parent;
      if (!await writableParent(access.access.projectId, nextParent, userIdOf(req))) {
        return res.status(403).json({ success: false, error: '目标文件夹为只读' });
      }

      if (nextParent.parentType === 'folder' && nextParent.parentId) {
        if (nextParent.parentId === folderId) {
          return res.status(400).json({ success: false, error: '不能把文件夹移动到自身下面' });
        }
        const cycle = await query(
          `WITH RECURSIVE descendants AS (
             SELECT id
             FROM folders
             WHERE id = $1 AND project_id = $2
             UNION ALL
             SELECT f.id
             FROM folders f
             JOIN descendants d ON f.parent_type = 'folder' AND f.parent_id = d.id
             WHERE f.project_id = $2
           )
           SELECT id FROM descendants WHERE id = $3
           LIMIT 1`,
          [folderId, access.access.projectId, nextParent.parentId]
        );
        if (cycle.rows.length > 0) {
          return res.status(400).json({ success: false, error: '不能把文件夹移动到其子孙文件夹下' });
        }
      }
    }

    const existing = await query(
      `SELECT id FROM folders
       WHERE project_id = $1
         AND parent_type = $2
         AND parent_id IS NOT DISTINCT FROM $3
         AND stage IS NOT DISTINCT FROM $4
         AND name = $5
         AND id <> $6
       LIMIT 1`,
      [
        access.access.projectId,
        nextParent.parentType,
        nextParent.parentId,
        nextParent.stage,
        nextName,
        folderId
      ]
    );
    if (existing.rows.length > 0) {
      return res.status(409).json({ success: false, error: '同一位置已有同名文件夹' });
    }

    const result = await query(
      `UPDATE folders
       SET name = $1,
           parent_type = $2,
           parent_id = $3,
           stage = $4,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $5 AND project_id = $6
       RETURNING *`,
      [
        nextName,
        nextParent.parentType,
        nextParent.parentId,
        nextParent.stage,
        folderId,
        access.access.projectId
      ]
    );
    const folder = mapProjectFolder(result.rows[0]);
    await emitFolderEvent(access.access.projectId, WSEventType.FolderUpdated, folder, userIdOf(req));
    res.json({ success: true, data: folder });
  } catch (error: any) {
    if (error?.code === '23505') {
      return res.status(409).json({ success: false, error: '同一位置已有同名文件夹' });
    }
    console.error('移动文件夹错误:', error);
    res.status(500).json({ success: false, error: '移动文件夹失败' });
  }
});

// 删除文件夹时默认级联删掉下面的子文件夹和文档，不再因为非空而返回 409。
router.delete('/:projectId/folders/:folderId', async (req, res) => {
  try {
    const access = await loadProjectAccess(userIdOf(req), req.params.projectId);
    if (!access.ok) return sendAccessError(res, access);
    const folderId = req.params.folderId;
    if (!isUuid(folderId)) {
      return res.status(400).json({ success: false, error: '文件夹 ID 无效' });
    }

    const found = await query(
      'SELECT * FROM folders WHERE id = $1 AND project_id = $2',
      [folderId, access.access.projectId]
    );
    if (found.rows.length === 0) {
      return res.status(404).json({ success: false, error: '文件夹不存在' });
    }
    if (!(await canManageFolder(req, access.access, found.rows[0]))) {
      return res.status(403).json({ success: false, error: '只有文件夹创建者、团队管理员或团队所有者可以删除' });
    }

    if (await hasRestrictedChildren(access.access.projectId, folderId, userIdOf(req))) {
      return res.status(403).json({ success: false, error: '子目录或文档的权限不允许此操作' });
    }
    const data = await cascadeDeleteFolder({ query }, access.access.projectId, folderId);
    if (data.folderIds.length === 0) {
      return res.status(404).json({ success: false, error: '文件夹不存在' });
    }
    await emitFolderEvent(
      access.access.projectId,
      WSEventType.FolderDeleted,
      { id: folderId, ...data },
      userIdOf(req)
    );
    res.json({ success: true, data });
  } catch (error) {
    console.error('删除文件夹错误:', error);
    res.status(500).json({ success: false, error: '删除文件夹失败' });
  }
});

export default router;
