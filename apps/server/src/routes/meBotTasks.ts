import { Router } from 'express';
import { query } from '../db';
import { authenticateToken } from './auth';
import { asString, isUuid } from '../http';
import { personalBotHandleForName } from '../personalBots';

const router = Router();
router.use(authenticateToken);

function toIso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  const str = String(value);
  return str || null;
}

function parseJsonArray(raw: unknown): any[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

// GET /api/me/bot-tasks?projectId=&status=&limit=50
router.get('/bot-tasks', async (req: any, res: any) => {
  try {
    const userId = String(req.user.userId);
    const projectId = asString(req.query.projectId);
    const statusRaw = asString(req.query.status);
    const limitRaw = Number(req.query.limit);
    const limit = Number.isFinite(limitRaw) ? Math.min(100, Math.max(1, Math.floor(limitRaw))) : 50;

    if (projectId && !isUuid(projectId)) {
      return res.status(400).json({ success: false, error: 'projectId 无效' });
    }

    const params: any[] = [userId];
    let where = 't.owner_user_id = $1';
    if (projectId) {
      params.push(projectId);
      where += ` AND t.project_id = $${params.length}`;
    }
    if (statusRaw) {
      if (statusRaw === 'open' || statusRaw === 'active') {
        where += ` AND COALESCE(t.decision_status, 'pending_claim') IN ('pending_claim', 'in_progress', 'ready_for_review') AND t.status NOT IN ('canceled', 'cancelled', 'failed', 'timed_out')`;
      } else if (statusRaw === 'pending_claim') {
        where += ` AND COALESCE(t.decision_status, 'pending_claim') = 'pending_claim' AND t.status NOT IN ('canceled', 'cancelled', 'failed', 'timed_out')`;
      } else if (
        ['in_progress', 'ready_for_review', 'approved', 'dismissed'].includes(statusRaw)
      ) {
        params.push(statusRaw);
        where += ` AND COALESCE(t.decision_status, 'pending_claim') = ${params.length}`;
      } else {
        params.push(statusRaw);
        where += ` AND t.status = $${params.length}`;
      }
    }
    params.push(limit);

    const result = await query(
      `SELECT t.*,
              p.name AS project_name,
              p.accent_color AS project_accent_color,
              s.display_name AS seat_display_name,
              s.handle AS seat_handle,
              m.content AS trigger_content,
              m.sender_name AS trigger_sender_name,
              m.topics_json AS trigger_topics_json
       FROM agent_runner_tasks t
       LEFT JOIN projects p ON p.id = t.project_id
       LEFT JOIN project_agent_seats s ON s.id = t.seat_id
       LEFT JOIN chat_messages m ON m.id = t.trigger_message_id
       WHERE ${where}
       ORDER BY t.created_at DESC
       LIMIT $${params.length}`,
      params
    );

    const items = (result.rows || []).map((row: any) => {
      const seatName = row.seat_display_name ?? row.seatDisplayName ?? null;
      const rawStatus = String(row.status ?? 'queued');
      const rawDecision = String(row.decision_status ?? row.decisionStatus ?? 'pending_claim');
      const normalizedDecision =
        ['canceled', 'cancelled', 'failed', 'timed_out'].includes(rawStatus.toLowerCase()) &&
        (rawDecision === 'pending_claim' || rawDecision === 'in_progress')
          ? 'dismissed'
          : rawDecision;
      return {
        id: String(row.id),
        taskId: String(row.id),
        projectId: String(row.project_id ?? row.projectId ?? ''),
        projectName: row.project_name ?? row.projectName ?? null,
        projectAccentColor: row.project_accent_color ?? row.projectAccentColor ?? null,
        teamId: String(row.team_id ?? row.teamId ?? ''),
        seatId: String(row.seat_id ?? row.seatId ?? ''),
        seatDisplayName: seatName,
        seatHandle: row.seat_handle ?? (seatName ? personalBotHandleForName(seatName) : null),
        ownerUserId: String(row.owner_user_id ?? row.ownerUserId ?? ''),
        triggerMessageId: String(row.trigger_message_id ?? row.triggerMessageId ?? ''),
        triggerContent: row.trigger_content ?? row.triggerContent ?? null,
        triggerSenderName: row.trigger_sender_name ?? row.triggerSenderName ?? null,
        triggerTopics: parseJsonArray(row.trigger_topics_json ?? row.triggerTopics),
        status: rawStatus,
        decisionStatus: normalizedDecision,
        summary: row.summary ?? null,
        resultMarkdown: row.result_markdown ?? row.resultMarkdown ?? null,
        resultDocId: row.result_doc_id ?? row.resultDocId ?? null,
        claimedBy: row.claimed_by ?? row.claimedBy ?? null,
        claimedAt: toIso(row.claimed_at ?? row.claimedAt),
        createdAt: toIso(row.created_at ?? row.createdAt),
        updatedAt: toIso(row.updated_at ?? row.updatedAt),
        completedAt: toIso(row.completed_at ?? row.completedAt)
      };
    });

    res.json({ success: true, data: items });
  } catch (error) {
    console.error('获取个人 Bot 任务列表错误:', error);
    res.status(500).json({ success: false, error: '获取个人 Bot 任务列表失败' });
  }
});

export default router;
