import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { authenticateToken } from './auth';
import { loadProjectAccess, sendAccessError } from '../access';
import { query } from '../db';
import { isUuid } from '../http';

const router = Router();
const states = new Set(['active', 'handoff', 'waiting_human', 'waiting_quota', 'waiting_deploy', 'blocked', 'done']);
const fields = ['title', 'completed', 'next', 'evidence', 'risks', 'pendingApproval', 'version', 'recordIds'];
const sensitive = /(?:\bBearer\s+\S+|(?:password|passwd|cookie|authorization|secret|token|api[_-]?key|密码|口令|密钥|令牌)["']?\s*[:=：]\s*\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{12,}|eyJ[\w-]{8,}\.[\w-]+\.[\w-]+|:\/\/[^/\s:@]+:[^/\s@]+@)/i;

function snapshotOf(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!fields.includes(key) || typeof item !== 'string' || item.length > (key === 'title' ? 160 : 4096)
        || sensitive.test(item) || item.includes('\0')) return null;
    result[key] = item.trim();
  }
  return result;
}

function view(row: any) {
  return {
    checkpointId: row.task_id, revision: row.revision, status: row.status,
    userId: row.user_id, agentName: row.agent_name, updatedAt: row.created_at,
    ...row.snapshot
  };
}

router.get('/:projectId/checkpoints', authenticateToken, async (req, res) => {
  try {
    const project = req.params.projectId;
    const access = await loadProjectAccess((req as any).user.userId, project);
    if (!access.ok) return sendAccessError(res, access);
    const { checkpointId, history, offset = '0' } = req.query;
    if (typeof offset !== 'string' || !/^\d{1,7}$/.test(offset) ||
        (checkpointId !== undefined && (typeof checkpointId !== 'string' || !isUuid(checkpointId)))) {
      return res.status(400).json({ success: false, error: '检查点 ID 或分页参数无效' });
    }
    const limit = checkpointId && history !== 'true' ? 1 : 20;
    const rows = checkpointId
      ? (await query(`SELECT * FROM task_checkpoints WHERE project_id=$1 AND task_id=$2
           ORDER BY revision DESC LIMIT $3 OFFSET $4`, [project, checkpointId, limit + 1, history === 'true' ? Number(offset) : 0])).rows
      : (await query(`SELECT * FROM (
          SELECT DISTINCT ON (task_id) * FROM task_checkpoints WHERE project_id=$1 ORDER BY task_id, revision DESC
        ) latest WHERE status <> 'done' ORDER BY created_at DESC, task_id LIMIT 21 OFFSET $2`, [project, Number(offset)])).rows;
    const items = rows.slice(0, limit).map(view);
    const nextOffset = rows.length > limit && limit > 1 ? Number(offset) + limit : null;
    res.json({ success: true, data: { items, nextOffset } });
  } catch {
    res.status(500).json({ success: false, error: '读取检查点失败' });
  }
});

router.post('/:projectId/checkpoints', authenticateToken, async (req, res) => {
  try {
    const user = String((req as any).user.userId);
    const project = req.params.projectId;
    const access = await loadProjectAccess(user, project);
    if (!access.ok) return sendAccessError(res, access);
    const { checkpointId = randomUUID(), revision = 0, claim = false, agentName = 'Agent',
      status: requestedStatus, snapshot = {} } = req.body ?? {};
    if (typeof checkpointId !== 'string' || !isUuid(checkpointId) || !Number.isSafeInteger(revision) || revision < 0 ||
        typeof claim !== 'boolean' || (claim && !revision) || (requestedStatus !== undefined && !states.has(requestedStatus)) ||
        typeof agentName !== 'string' || !agentName.trim() || agentName.length > 80 || sensitive.test(agentName)) {
      return res.status(400).json({ success: false, error: '检查点 ID、版本、状态或执行者无效' });
    }
    const patch = snapshotOf(snapshot);
    if (!patch || (claim && Object.keys(patch).length)) {
      return res.status(400).json({ success: false, error: '请检查字段和长度，移除密码、令牌及其他凭据。接手时不能改写原记录。' });
    }
    const conflict = () => res.status(409).json({ success: false, error: '检查点版本已变更，请重新读取最新记录' });
    let previous: any;
    if (revision > 0) {
      previous = (await query(`SELECT * FROM task_checkpoints WHERE project_id=$1 AND task_id=$2
        ORDER BY revision DESC LIMIT 1`, [project, checkpointId])).rows[0];
      if (!previous) return res.status(404).json({ success: false, error: '检查点不存在' });
      if (previous.revision !== revision || previous.status === 'done') return conflict();
      if (previous.user_id !== user && !(claim && (['handoff', 'waiting_quota'].includes(previous.status)
          || previous.user_id == null))) {
        return res.status(403).json({ success: false, error: '请先由负责人标记待交接，再接手该任务' });
      }
    }
    const status = claim ? 'active' : requestedStatus ?? previous?.status ?? 'active';
    const next = { ...previous?.snapshot, ...patch };
    if (!next.title || (status !== 'done' && !next.next)) {
      return res.status(400).json({ success: false, error: '需要任务标题和下一步，已完成任务可省略下一步' });
    }
    // The unique revision is the compare-and-swap. Two readers of N cannot both append N+1.
    const result = await query(
      `INSERT INTO task_checkpoints(project_id,task_id,revision,user_id,agent_name,status,snapshot)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING *`,
      [project, checkpointId, revision + 1, user, agentName.trim(), status, JSON.stringify(next)]
    );
    if (!result.rowCount) return conflict();
    res.status(201).json({ success: true, data: view(result.rows[0]) });
  } catch {
    res.status(500).json({ success: false, error: '保存检查点失败' });
  }
});

export default router;
