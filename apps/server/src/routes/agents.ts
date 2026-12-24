import { Router } from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { MemberRole } from '@gteam/shared';
import { query } from '../db';
import { AGENT_JWT_EXPIRES_IN, authenticateToken, signAgentToken } from './auth';
import { asString, field, isUuid } from '../http';
import { listUserTeams, loadTeamAccess, sendAccessError } from '../access';
import { mapAgentActivity, mapTeamMember } from '../serialize';

const WORK_ROLES = new Set<string>(Object.values(MemberRole));
const ACTIVITY_STATUSES = new Set(['idle', 'running', 'waiting', 'error']);

const agentsRouter = Router();
const teamAgentsRouter = Router();
const mcpSessionsRouter = Router();

agentsRouter.use(authenticateToken);
teamAgentsRouter.use(authenticateToken);
mcpSessionsRouter.use(authenticateToken);

function userIdOf(req: any): string {
  return req.user.userId;
}

async function resolveTeamId(userId: string, teamIdRaw: unknown, requireSingle: boolean): Promise<
  { ok: true; teamId: string } | { ok: false; status: number; error: string }
> {
  const raw = typeof teamIdRaw === 'string' ? teamIdRaw.trim() : '';
  if (raw) {
    const access = await loadTeamAccess(userId, raw);
    if (!access.ok) return access;
    return { ok: true, teamId: access.access.teamId };
  }
  const teams = await listUserTeams(userId);
  if (teams.length === 0) return { ok: false, status: 404, error: '未找到团队' };
  if (requireSingle && teams.length > 1) {
    return { ok: false, status: 400, error: '请指定 teamId' };
  }
  return { ok: true, teamId: teams[0].teamId };
}

async function listAgentsForTeams(teamIds: string[]) {
  if (teamIds.length === 0) return [];
  const result = await query(
    `SELECT tm.user_id, tm.role, tm.is_admin, u.name, u.kind, u.avatar_storage_key, u.avatar_updated_at
     FROM team_members tm
     JOIN users u ON u.id = tm.user_id
     WHERE tm.team_id = ANY($1::uuid[]) AND u.kind = 'agent'
     ORDER BY u.name ASC`,
    [teamIds]
  );
  return result.rows.map(mapTeamMember);
}

async function listActivityForTeams(teamIds: string[]) {
  if (teamIds.length === 0) return [];
  const result = await query(
    `SELECT s.id, s.agent_id, u.name AS agent_name, s.status, s.summary, s.detail,
            s.project_id, p.name AS project_name, s.updated_at
     FROM agent_sessions s
     JOIN users u ON u.id = s.agent_id
     LEFT JOIN projects p ON p.id = s.project_id
     WHERE s.team_id = ANY($1::uuid[])
     ORDER BY s.updated_at DESC
     LIMIT 50`,
    [teamIds]
  );
  return result.rows.map(mapAgentActivity);
}

agentsRouter.get('/', async (req, res) => {
  try {
    const userId = userIdOf(req);
    const teamId = asString(req.query.teamId);
    if (teamId) {
      const access = await loadTeamAccess(userId, teamId);
      if (!access.ok) return sendAccessError(res, access);
      const data = await listAgentsForTeams([access.access.teamId]);
      return res.json({ success: true, data });
    }
    const teams = await listUserTeams(userId);
    const data = await listAgentsForTeams(teams.map((item) => item.teamId));
    res.json({ success: true, data });
  } catch (error) {
    console.error('列出 AI 成员错误:', error);
    res.status(500).json({ success: false, error: '列出 AI 成员失败' });
  }
});

teamAgentsRouter.get('/:teamId/agents', async (req, res) => {
  try {
    const access = await loadTeamAccess(userIdOf(req), req.params.teamId);
    if (!access.ok) return sendAccessError(res, access);
    const data = await listAgentsForTeams([access.access.teamId]);
    res.json({ success: true, data });
  } catch (error) {
    console.error('列出团队 AI 成员错误:', error);
    res.status(500).json({ success: false, error: '列出 AI 成员失败' });
  }
});

agentsRouter.post('/', async (req, res) => {
  try {
    const userId = userIdOf(req);
    const name = String(field(req.body, 'name') ?? '').trim();
    const roleRaw = field(req.body, 'role');
    const role = roleRaw == null || String(roleRaw).trim() === '' ? null : String(roleRaw).trim();
    if (!name) {
      return res.status(400).json({ success: false, error: '缺少名称' });
    }
    if (name.length > 80) {
      return res.status(400).json({ success: false, error: '名称过长' });
    }
    if (role && !WORK_ROLES.has(role)) {
      return res.status(400).json({ success: false, error: '请选择有效的工作角色（产品、UI、后端、前端、全栈、其他）' });
    }

    const team = await resolveTeamId(userId, field(req.body, 'teamId', 'team_id'), true);
    if (!team.ok) return sendAccessError(res, team);
    const access = await loadTeamAccess(userId, team.teamId);
    if (!access.ok) return sendAccessError(res, access);
    if (!access.access.isAdmin) {
      return res.status(403).json({ success: false, error: '只有管理员可以登记 AI 成员' });
    }

    const existing = await query(
      `SELECT tm.user_id, tm.role, tm.is_admin, u.name, u.kind
       FROM team_members tm
       JOIN users u ON u.id = tm.user_id
       WHERE tm.team_id = $1 AND u.kind = 'agent' AND lower(u.name) = lower($2)
       LIMIT 1`,
      [team.teamId, name]
    );
    if (existing.rows.length > 0) {
      if (role && existing.rows[0].role !== role) {
        await query(
          'UPDATE team_members SET role = $1 WHERE team_id = $2 AND user_id = $3',
          [role, team.teamId, existing.rows[0].user_id]
        );
        existing.rows[0].role = role;
      }
      return res.json({ success: true, data: mapTeamMember(existing.rows[0]) });
    }

    const agentId = crypto.randomUUID();
    const email = `agent-${agentId}@agents.gteam.invalid`;
    const passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
    await query(
      'INSERT INTO users (id, email, password_hash, name, kind) VALUES ($1, $2, $3, $4, $5)',
      [agentId, email, passwordHash, name, 'agent']
    );
    const member = await query(
      `INSERT INTO team_members (team_id, user_id, role, is_admin)
       VALUES ($1, $2, $3, FALSE)
       RETURNING user_id, role, is_admin`,
      [team.teamId, agentId, role || MemberRole.Other]
    );
    res.json({
      success: true,
      data: mapTeamMember({
        ...member.rows[0],
        name,
        kind: 'agent'
      })
    });
  } catch (error) {
    console.error('登记 AI 成员错误:', error);
    res.status(500).json({ success: false, error: '登记 AI 成员失败' });
  }
});

agentsRouter.post('/token', async (req, res) => {
  try {
    const userId = userIdOf(req);
    const issuer = await query('SELECT id, kind FROM users WHERE id = $1', [userId]);
    if (issuer.rows.length === 0) {
      return res.status(401).json({ success: false, error: '用户不存在' });
    }
    const issuerKind = String(issuer.rows[0].kind || 'human').toLowerCase();
    if (issuerKind === 'agent' || issuerKind === 'ai' || issuerKind === 'bot') {
      return res.status(403).json({ success: false, error: '只有管理员可以为 AI 签发令牌' });
    }

    const name = String(field(req.body, 'name', 'agentName', 'agent_name') ?? '').trim();
    let agentId = field(req.body, 'agentId', 'agent_id');
    agentId = agentId == null || String(agentId).trim() === '' ? '' : String(agentId).trim();
    if (agentId && !isUuid(agentId)) {
      return res.status(400).json({ success: false, error: 'AI 成员 ID 无效' });
    }
    if (!agentId && !name) {
      return res.status(400).json({ success: false, error: '缺少 AI 成员' });
    }

    const team = await resolveTeamId(userId, field(req.body, 'teamId', 'team_id'), false);
    if (!team.ok) return sendAccessError(res, team);
    const access = await loadTeamAccess(userId, team.teamId);
    if (!access.ok) return sendAccessError(res, access);
    if (!access.access.isAdmin) {
      return res.status(403).json({ success: false, error: '只有管理员可以为 AI 签发令牌' });
    }

    let agentRow: { id: string; email: string; name: string } | null = null;
    if (agentId) {
      const found = await query(
        `SELECT u.id, u.email, u.name
         FROM team_members tm
         JOIN users u ON u.id = tm.user_id
         WHERE tm.team_id = $1 AND tm.user_id = $2 AND u.kind = 'agent'`,
        [team.teamId, agentId]
      );
      if (found.rows.length === 0) {
        return res.status(404).json({ success: false, error: '未找到该 AI 成员' });
      }
      agentRow = found.rows[0];
    } else {
      const found = await query(
        `SELECT u.id, u.email, u.name
         FROM team_members tm
         JOIN users u ON u.id = tm.user_id
         WHERE tm.team_id = $1 AND u.kind = 'agent' AND lower(u.name) = lower($2)
         LIMIT 1`,
        [team.teamId, name]
      );
      if (found.rows.length === 0) {
        return res.status(404).json({ success: false, error: '未找到该 AI 成员' });
      }
      agentRow = found.rows[0];
    }

    const token = signAgentToken(
      { id: agentRow!.id, email: agentRow!.email },
      { issuedBy: userId }
    );
    res.json({
      success: true,
      data: {
        token,
        agentId: agentRow!.id,
        name: agentRow!.name,
        teamId: team.teamId,
        expiresIn: AGENT_JWT_EXPIRES_IN
      }
    });
  } catch (error) {
    console.error('签发 AI 令牌错误:', error);
    res.status(500).json({ success: false, error: '签发 AI 令牌失败' });
  }
});

async function listActivityHandler(req: any, res: any) {
  try {
    const userId = userIdOf(req);
    const teamId = asString(req.query.teamId);
    if (teamId) {
      const access = await loadTeamAccess(userId, teamId);
      if (!access.ok) return sendAccessError(res, access);
      return res.json({ success: true, data: await listActivityForTeams([access.access.teamId]) });
    }
    const teams = await listUserTeams(userId);
    res.json({ success: true, data: await listActivityForTeams(teams.map((item) => item.teamId)) });
  } catch (error) {
    console.error('列出代理动态错误:', error);
    res.status(500).json({ success: false, error: '列出代理动态失败' });
  }
}

agentsRouter.get('/activity', listActivityHandler);
mcpSessionsRouter.get('/', listActivityHandler);

agentsRouter.post('/activity', async (req, res) => {
  try {
    const userId = userIdOf(req);
    const name = String(field(req.body, 'name', 'agentName', 'agent_name') ?? '').trim();
    let agentId = field(req.body, 'agentId', 'agent_id');
    agentId = agentId == null || String(agentId).trim() === '' ? '' : String(agentId).trim();
    const statusRaw = String(field(req.body, 'status', 'state') ?? 'running').trim().toLowerCase();
    const status = ACTIVITY_STATUSES.has(statusRaw) ? statusRaw : (statusRaw ? statusRaw : 'running');
    if (status.length > 32) {
      return res.status(400).json({ success: false, error: '状态无效' });
    }
    const summary = String(field(req.body, 'summary', 'title', 'action', 'currentTool', 'current_tool') ?? '').trim();
    const detailRaw = field(req.body, 'detail', 'message');
    const detail = detailRaw == null || String(detailRaw).trim() === '' ? null : String(detailRaw);
    const projectIdRaw = field(req.body, 'projectId', 'project_id');
    const projectId = projectIdRaw == null || String(projectIdRaw).trim() === '' ? null : String(projectIdRaw).trim();
    const sessionIdRaw = field(req.body, 'id', 'sessionId', 'session_id');
    const sessionId = sessionIdRaw == null || String(sessionIdRaw).trim() === '' ? '' : String(sessionIdRaw).trim();

    if (agentId && !isUuid(agentId)) {
      return res.status(400).json({ success: false, error: 'AI 成员 ID 无效' });
    }
    if (projectId && !isUuid(projectId)) {
      return res.status(400).json({ success: false, error: '项目组 ID 无效' });
    }
    if (sessionId && !isUuid(sessionId)) {
      return res.status(400).json({ success: false, error: '会话 ID 无效' });
    }

    const team = await resolveTeamId(userId, field(req.body, 'teamId', 'team_id'), false);
    if (!team.ok) return sendAccessError(res, team);

    if (projectId) {
      const project = await query(
        'SELECT id FROM projects WHERE id = $1 AND team_id = $2',
        [projectId, team.teamId]
      );
      if (project.rows.length === 0) {
        return res.status(400).json({ success: false, error: '项目组不属于该团队' });
      }
    }

    if (agentId && agentId !== userId) {
      return res.status(403).json({ success: false, error: '只能上报自己的会话' });
    }
    if (name) {
      const named = await query(
        `SELECT u.id
         FROM team_members tm
         JOIN users u ON u.id = tm.user_id
         WHERE tm.team_id = $1 AND u.kind = 'agent' AND lower(u.name) = lower($2)
         LIMIT 1`,
        [team.teamId, name]
      );
      if (named.rows.length === 0) {
        return res.status(404).json({ success: false, error: '未找到该 AI 成员' });
      }
      if (named.rows[0].id !== userId) {
        return res.status(403).json({ success: false, error: '只能上报自己的会话' });
      }
    }
    agentId = userId;
    const member = await query(
      `SELECT u.id
       FROM team_members tm
       JOIN users u ON u.id = tm.user_id
       WHERE tm.team_id = $1 AND tm.user_id = $2 AND u.kind = 'agent'`,
      [team.teamId, agentId]
    );
    if (member.rows.length === 0) {
      return res.status(403).json({ success: false, error: '只有 AI 成员可以上报自己的会话' });
    }

    let row;
    if (sessionId) {
      const updated = await query(
        `UPDATE agent_sessions
         SET status = $1, summary = $2, detail = $3, project_id = $4, updated_at = CURRENT_TIMESTAMP
         WHERE id = $5 AND agent_id = $6 AND team_id = $7
         RETURNING *`,
        [status, summary, detail, projectId, sessionId, agentId, team.teamId]
      );
      if (updated.rows.length === 0) {
        return res.status(404).json({ success: false, error: '会话不存在' });
      }
      row = updated.rows[0];
    } else {
      const latest = await query(
        `SELECT id FROM agent_sessions
         WHERE agent_id = $1 AND team_id = $2
         ORDER BY updated_at DESC
         LIMIT 1`,
        [agentId, team.teamId]
      );
      if (latest.rows.length > 0) {
        const updated = await query(
          `UPDATE agent_sessions
           SET status = $1, summary = $2, detail = $3, project_id = $4, updated_at = CURRENT_TIMESTAMP
           WHERE id = $5
           RETURNING *`,
          [status, summary, detail, projectId, latest.rows[0].id]
        );
        row = updated.rows[0];
      } else {
        const inserted = await query(
          `INSERT INTO agent_sessions (agent_id, team_id, project_id, status, summary, detail)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING *`,
          [agentId, team.teamId, projectId, status, summary, detail]
        );
        row = inserted.rows[0];
      }
    }

    const named = await query('SELECT name FROM users WHERE id = $1', [agentId]);
    let projectName = null;
    if (row.project_id) {
      const project = await query('SELECT name FROM projects WHERE id = $1', [row.project_id]);
      projectName = project.rows[0]?.name ?? null;
    }
    res.json({
      success: true,
      data: mapAgentActivity({
        ...row,
        agent_name: named.rows[0]?.name || name,
        project_name: projectName
      })
    });
  } catch (error) {
    console.error('上报代理动态错误:', error);
    res.status(500).json({ success: false, error: '上报代理动态失败' });
  }
});

export { agentsRouter, teamAgentsRouter, mcpSessionsRouter };
