import { Router } from 'express';
import { query } from '../db';
import { authenticateToken } from './auth';
import { asString, field, isUuid } from '../http';
import { loadProjectAccess, sendAccessError } from '../access';
import { mapProjectFolder } from '../serialize';
import { normalizeFolderName, resolveFolderParent } from '../folders';

const router = Router();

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
    const filtering = [parentType, parentId, stage].some((value) => value != null && value !== '');

    if (!filtering) {
      const result = await query(
        `SELECT * FROM folders
         WHERE project_id = $1
         ORDER BY created_at ASC, name ASC`,
        [access.access.projectId]
      );
      return res.json({ success: true, data: result.rows.map(mapProjectFolder) });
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
    res.json({ success: true, data: result.rows.map(mapProjectFolder) });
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
      `INSERT INTO folders (project_id, name, parent_type, parent_id, stage, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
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
    res.json({ success: true, data: mapProjectFolder(result.rows[0]) });
  } catch (error: any) {
    if (error?.code === '23505') {
      return res.status(409).json({ success: false, error: '同一位置已有同名文件夹' });
    }
    console.error('创建文件夹错误:', error);
    res.status(500).json({ success: false, error: '创建文件夹失败' });
  }
});

// 只删除空文件夹。里面还有子文件夹或文档时拒绝，调用方要先移走或删掉内容。
router.delete('/:projectId/folders/:folderId', async (req, res) => {
  try {
    const access = await loadProjectAccess(userIdOf(req), req.params.projectId);
    if (!access.ok) return sendAccessError(res, access);
    const folderId = req.params.folderId;
    if (!isUuid(folderId)) {
      return res.status(400).json({ success: false, error: '文件夹 ID 无效' });
    }

    const found = await query(
      'SELECT id FROM folders WHERE id = $1 AND project_id = $2',
      [folderId, access.access.projectId]
    );
    if (found.rows.length === 0) {
      return res.status(404).json({ success: false, error: '文件夹不存在' });
    }

    const children = await query(
      `SELECT id FROM folders
       WHERE project_id = $1 AND parent_type = 'folder' AND parent_id = $2
       LIMIT 1`,
      [access.access.projectId, folderId]
    );
    if (children.rows.length > 0) {
      return res.status(409).json({ success: false, error: '文件夹不为空，请先移走或删除其中的内容' });
    }

    const documents = await query(
      `SELECT id FROM documents
       WHERE project_id = $1 AND author_id IS NULL AND parent_type = 'folder' AND parent_id = $2
       LIMIT 1`,
      [access.access.projectId, folderId]
    );
    if (documents.rows.length > 0) {
      return res.status(409).json({ success: false, error: '文件夹不为空，请先移走或删除其中的内容' });
    }

    const removed = await query(
      'DELETE FROM folders WHERE id = $1 AND project_id = $2 RETURNING id',
      [folderId, access.access.projectId]
    );
    if (removed.rows.length === 0) {
      return res.status(404).json({ success: false, error: '文件夹不存在' });
    }
    res.json({ success: true, message: '文件夹已删除' });
  } catch (error) {
    console.error('删除文件夹错误:', error);
    res.status(500).json({ success: false, error: '删除文件夹失败' });
  }
});

export default router;
