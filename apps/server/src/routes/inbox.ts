import { Router } from 'express';
import { query } from '../db';
import { authenticateToken } from './auth';
import { field, isUuid } from '../http';
import { loadProjectAccess, sendAccessError } from '../access';
import { mapAppNotification, mapSubscription, mapTeamMember } from '../serialize';
import { emitPublishNotice, recordNoteMessage } from '../inbox';
import { readMentionedUserIds } from '../mentions';

const projectRouter = Router();
const subscriptionRouter = Router();
const notificationRouter = Router();

projectRouter.use(authenticateToken);
subscriptionRouter.use(authenticateToken);
notificationRouter.use(authenticateToken);

function userIdOf(req: any): string {
  return req.user.userId;
}

projectRouter.get('/:projectId/members', async (req, res) => {
  try {
    const access = await loadProjectAccess(userIdOf(req), req.params.projectId);
    if (!access.ok) return sendAccessError(res, access);
    const result = await query(
      `SELECT tm.user_id, tm.role, tm.is_admin, u.name, u.kind, u.avatar_storage_key, u.avatar_updated_at
       FROM team_members tm
       JOIN users u ON u.id = tm.user_id
       WHERE tm.team_id = $1
       ORDER BY u.name ASC`,
      [access.access.teamId]
    );
    res.json({
      success: true,
      data: result.rows.map(mapTeamMember)
    });
  } catch (error) {
    console.error('列出成员错误:', error);
    res.status(500).json({ success: false, error: '列出成员失败' });
  }
});

projectRouter.get('/:projectId/subscriptions', async (req, res) => {
  try {
    const access = await loadProjectAccess(userIdOf(req), req.params.projectId);
    if (!access.ok) return sendAccessError(res, access);
    const result = await query(
      'SELECT * FROM subscriptions WHERE project_id = $1 AND subscriber_id = $2 ORDER BY created_at ASC',
      [access.access.projectId, userIdOf(req)]
    );
    res.json({ success: true, data: result.rows.map(mapSubscription) });
  } catch (error) {
    console.error('列出订阅错误:', error);
    res.status(500).json({ success: false, error: '列出订阅失败' });
  }
});

projectRouter.post('/:projectId/subscriptions', async (req, res) => {
  try {
    const access = await loadProjectAccess(userIdOf(req), req.params.projectId);
    if (!access.ok) return sendAccessError(res, access);
    const targetUser = field(req.body, 'targetUserId', 'target_user_id');
    const targetRole = field(req.body, 'targetRole', 'target_role');
    const requirement = field(req.body, 'requirementId', 'requirement_id');
    const targetUserId = targetUser == null || String(targetUser).trim() === '' ? null : String(targetUser);
    const role = targetRole == null || String(targetRole).trim() === '' ? null : String(targetRole).trim();
    const requirementId = requirement == null || String(requirement).trim() === '' ? null : String(requirement);
    if (!targetUserId && !role) {
      return res.status(400).json({ success: false, error: '缺少必要字段' });
    }
    if (targetUserId && !isUuid(targetUserId)) {
      return res.status(400).json({ success: false, error: '用户 ID 无效' });
    }
    if (requirementId && !isUuid(requirementId)) {
      return res.status(400).json({ success: false, error: '需求 ID 无效' });
    }
    if (requirementId) {
      const found = await query(
        'SELECT id FROM requirements WHERE id = $1 AND project_id = $2',
        [requirementId, access.access.projectId]
      );
      if (found.rows.length === 0) {
        return res.status(404).json({ success: false, error: '需求不存在' });
      }
    }
    const result = await query(
      `INSERT INTO subscriptions (project_id, subscriber_id, target_user_id, target_role, requirement_id)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [access.access.projectId, userIdOf(req), targetUserId, role, requirementId]
    );
    res.json({ success: true, data: mapSubscription(result.rows[0]) });
  } catch (error) {
    console.error('创建订阅错误:', error);
    res.status(500).json({ success: false, error: '创建订阅失败' });
  }
});

projectRouter.post('/:projectId/messages', async (req, res) => {
  try {
    const access = await loadProjectAccess(userIdOf(req), req.params.projectId);
    if (!access.ok) return sendAccessError(res, access);
    const kind = field(req.body, 'kind');
    if (kind != null && String(kind) !== 'note') {
      return res.status(400).json({ success: false, error: '这里只能发送短提醒' });
    }
    const summary = field(req.body, 'summary');
    if (summary == null || !String(summary).trim()) {
      return res.status(400).json({ success: false, error: '缺少必要字段' });
    }
    const requirement = field(req.body, 'requirementId', 'requirement_id');
    const requirementId = requirement == null || String(requirement).trim() === '' ? null : String(requirement);
    if (requirementId && !isUuid(requirementId)) {
      return res.status(400).json({ success: false, error: '需求 ID 无效' });
    }
    if (requirementId) {
      const found = await query(
        'SELECT id FROM requirements WHERE id = $1 AND project_id = $2',
        [requirementId, access.access.projectId]
      );
      if (found.rows.length === 0) {
        return res.status(404).json({ success: false, error: '需求不存在' });
      }
    }
    const mentions = readMentionedUserIds(req.body);
    if (mentions.invalid) {
      return res.status(400).json({ success: false, error: '提及的成员 ID 无效' });
    }
    if (mentions.ids.length > 0) {
      const found = await query(
        `SELECT tm.user_id
         FROM team_members tm
         WHERE tm.team_id = $1 AND tm.user_id = ANY($2::uuid[])`,
        [access.access.teamId, mentions.ids]
      );
      if (found.rows.length !== mentions.ids.length) {
        return res.status(400).json({ success: false, error: '提及的成员不属于该项目组' });
      }
    }
    const notice = await recordNoteMessage(
      { query },
      {
        projectId: access.access.projectId,
        authorId: userIdOf(req),
        requirementId,
        summary: String(summary).trim(),
        mentionedUserIds: mentions.ids
      }
    );
    if (!notice) return res.status(404).json({ success: false, error: '项目组不存在' });
    emitPublishNotice(notice, 'note');
    res.json({ success: true, data: { id: notice.messageId, summary: notice.summary } });
  } catch (error) {
    console.error('发送短提醒错误:', error);
    res.status(500).json({ success: false, error: '发送短提醒失败' });
  }
});

subscriptionRouter.delete('/:id', async (req, res) => {
  try {
    if (!isUuid(req.params.id)) {
      return res.status(400).json({ success: false, error: '订阅 ID 无效' });
    }
    const result = await query(
      'DELETE FROM subscriptions WHERE id = $1 AND subscriber_id = $2 RETURNING id',
      [req.params.id, userIdOf(req)]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: '订阅不存在' });
    }
    res.json({ success: true, data: { id: result.rows[0].id } });
  } catch (error) {
    console.error('删除订阅错误:', error);
    res.status(500).json({ success: false, error: '删除订阅失败' });
  }
});

notificationRouter.get('/', async (req, res) => {
  try {
    const userId = userIdOf(req);
    const result = await query(
      `SELECT n.id, n.message_id, n.user_id, n.read_at,
              m.project_id, m.author_id, m.kind, m.requirement_id, m.document_version_id, m.summary, m.created_at,
              p.name AS project_name,
              u.name AS author_name,
              tm.role AS author_role,
              r.title AS requirement_title,
              d.stage AS stage,
              v.version AS version_number
       FROM notifications n
       JOIN messages m ON m.id = n.message_id
       JOIN projects p ON p.id = m.project_id
       JOIN users u ON u.id = m.author_id
       LEFT JOIN team_members tm ON tm.team_id = p.team_id AND tm.user_id = m.author_id
       LEFT JOIN requirements r ON r.id = m.requirement_id
       LEFT JOIN document_versions v ON v.id = m.document_version_id
       LEFT JOIN documents d ON d.id = v.document_id
       WHERE n.user_id = $1
       ORDER BY m.created_at DESC`,
      [userId]
    );
    const authorId = typeof req.query.authorId === 'string' ? req.query.authorId : '';
    const role = typeof req.query.role === 'string' ? req.query.role : '';
    const requirementId = typeof req.query.requirementId === 'string' ? req.query.requirementId : '';
    const unread = req.query.unread === '1';
    const data = result.rows
      .filter((row) => !authorId || row.author_id === authorId)
      .filter((row) => !role || row.author_role === role)
      .filter((row) => !requirementId || row.requirement_id === requirementId)
      .filter((row) => !unread || row.read_at == null)
      .map(mapAppNotification);
    res.json({ success: true, data });
  } catch (error) {
    console.error('列出提醒错误:', error);
    res.status(500).json({ success: false, error: '列出提醒失败' });
  }
});

notificationRouter.post('/:id/read', async (req, res) => {
  try {
    if (!isUuid(req.params.id)) {
      return res.status(400).json({ success: false, error: '提醒 ID 无效' });
    }
    const result = await query(
      `UPDATE notifications
       SET read_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND user_id = $2
       RETURNING *`,
      [req.params.id, userIdOf(req)]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: '提醒不存在' });
    }
    const full = await query(
      `SELECT n.id, n.message_id, n.user_id, n.read_at,
              m.project_id, m.author_id, m.kind, m.requirement_id, m.document_version_id, m.summary, m.created_at,
              p.name AS project_name,
              u.name AS author_name,
              tm.role AS author_role,
              r.title AS requirement_title,
              d.stage AS stage,
              v.version AS version_number
       FROM notifications n
       JOIN messages m ON m.id = n.message_id
       JOIN projects p ON p.id = m.project_id
       JOIN users u ON u.id = m.author_id
       LEFT JOIN team_members tm ON tm.team_id = p.team_id AND tm.user_id = m.author_id
       LEFT JOIN requirements r ON r.id = m.requirement_id
       LEFT JOIN document_versions v ON v.id = m.document_version_id
       LEFT JOIN documents d ON d.id = v.document_id
       WHERE n.id = $1`,
      [req.params.id]
    );
    res.json({ success: true, data: mapAppNotification(full.rows[0] || result.rows[0]) });
  } catch (error) {
    console.error('标记已读错误:', error);
    res.status(500).json({ success: false, error: '标记已读失败' });
  }
});

export { projectRouter as inboxProjectRouter, subscriptionRouter, notificationRouter };
