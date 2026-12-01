import { Router } from 'express';
import { query } from '../db';
import { authenticateToken } from './auth';
import { broadcastEvent } from '../websocket';
import { WSEventType } from '@gteam/shared';
import { field, isUuid } from '../http';
import { loadProjectAccess, sendAccessError } from '../access';

const router = Router();

router.use(authenticateToken);

function text(value: unknown): string {
  return value == null ? '' : String(value).trim();
}

// 报告 Git 进度。没有需求时挂到项目组，不再因为缺少需求 ID 丢掉这次提交。
router.post('/progress', async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const requirementRaw = field(req.body, 'requirementId', 'requirement_id');
    const projectRaw = field(req.body, 'projectId', 'project_id');
    const branch = text(req.body?.branch);
    const repoPath = text(req.body?.repoPath ?? req.body?.repo_path);
    const commitHash = text(req.body?.commitHash ?? req.body?.commit_hash);
    const commitMessage = req.body?.commitMessage ?? req.body?.commit_message ?? null;
    const requirementId = text(requirementRaw);
    const requestedProjectId = text(projectRaw);

    if (!branch || !repoPath || !commitHash) {
      return res.status(400).json({ success: false, error: '缺少必要字段' });
    }

    let projectId = '';
    let storedRequirement: string | null = null;

    if (requirementId) {
      if (!isUuid(requirementId)) {
        return res.status(400).json({ success: false, error: '需求 ID 无效' });
      }
      const memberCheck = await query(
        `SELECT r.project_id FROM requirements r
         JOIN projects p ON p.id = r.project_id
         JOIN team_members tm ON tm.team_id = p.team_id AND tm.user_id = $2
         WHERE r.id = $1`,
        [requirementId, userId]
      );
      if (memberCheck.rows.length === 0) {
        return res.status(403).json({ success: false, error: '无权访问' });
      }
      projectId = memberCheck.rows[0].project_id;
      storedRequirement = requirementId;
    } else if (requestedProjectId) {
      if (!isUuid(requestedProjectId)) {
        return res.status(400).json({ success: false, error: '项目组 ID 无效' });
      }
      const access = await loadProjectAccess(userId, requestedProjectId);
      if (!access.ok) return sendAccessError(res, access);
      projectId = access.access.projectId;
    } else {
      const matched = await query(
        `SELECT DISTINCT p.id
         FROM project_repos pr
         JOIN projects p ON p.id = pr.project_id
         JOIN team_members tm ON tm.team_id = p.team_id AND tm.user_id = $2
         WHERE pr.git_url = $1`,
        [repoPath, userId]
      );
      if (matched.rows.length !== 1) {
        return res.status(400).json({ success: false, error: '缺少项目组' });
      }
      projectId = matched.rows[0].id;
    }

    const result = await query(
      `INSERT INTO git_progress (requirement_id, project_id, user_id, branch, repo_path, commit_hash, commit_message)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [storedRequirement, projectId, userId, branch, repoPath, commitHash, commitMessage]
    );
    const progress = result.rows[0];
    const projectData = await query('SELECT team_id FROM projects WHERE id = $1', [projectId]);
    if (projectData.rows.length > 0) {
      broadcastEvent({
        type: WSEventType.GitProgressUpdated,
        teamId: projectData.rows[0].team_id,
        projectId,
        payload: progress,
        timestamp: new Date(),
        userId
      });
    }

    res.json({ success: true, data: progress });
  } catch (error) {
    console.error('报告 Git 进度错误:', error);
    res.status(500).json({ success: false, error: '报告 Git 进度失败' });
  }
});

// 获取需求的 Git 进度
router.get('/progress/:requirementId', async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const requirementId = req.params.requirementId;

    const memberCheck = await query(
      `SELECT tm.* FROM team_members tm
       JOIN teams t ON tm.team_id = t.id
       JOIN projects p ON t.id = p.team_id
       JOIN requirements r ON p.id = r.project_id
       WHERE r.id = $1 AND tm.user_id = $2`,
      [requirementId, userId]
    );

    if (memberCheck.rows.length === 0) {
      return res.status(403).json({ success: false, error: '无权访问' });
    }

    const result = await query(
      'SELECT * FROM git_progress WHERE requirement_id = $1 ORDER BY timestamp DESC',
      [requirementId]
    );

    res.json({ success: true, data: result.rows });
  } catch (error) {
    console.error('获取 Git 进度错误:', error);
    res.status(500).json({ success: false, error: '获取 Git 进度失败' });
  }
});

export default router;
