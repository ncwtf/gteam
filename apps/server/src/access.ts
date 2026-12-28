import { Response } from 'express';
import { query } from './db';
import { isUuid } from './http';

export interface ProjectAccess {
  projectId: string;
  teamId: string;
  isAdmin: boolean;
  role: string | null;
}

export async function loadProjectAccess(
  userId: string,
  projectId: string
): Promise<{ ok: true; access: ProjectAccess } | { ok: false; status: number; error: string }> {
  if (!isUuid(projectId)) {
    return { ok: false, status: 400, error: '项目组 ID 无效' };
  }
  const result = await query(
    `SELECT p.team_id, tm.user_id AS member_id, tm.is_admin, tm.role
     FROM projects p
     LEFT JOIN team_members tm ON tm.team_id = p.team_id AND tm.user_id = $2
     WHERE p.id = $1`,
    [projectId, userId]
  );
  if (result.rows.length === 0) {
    return { ok: false, status: 404, error: '项目组不存在' };
  }
  const row = result.rows[0];
  if (!row.member_id) {
    return { ok: false, status: 403, error: '不是该项目组成员' };
  }
  return {
    ok: true,
    access: {
      projectId,
      teamId: row.team_id,
      isAdmin: Boolean(row.is_admin),
      role: row.role ?? null
    }
  };
}

export function sendAccessError(res: Response, failure: { status: number; error: string }) {
  res.status(failure.status).json({ success: false, error: failure.error });
}

export interface TeamAccess {
  teamId: string;
  isAdmin: boolean;
  role: string | null;
}

export async function loadTeamAccess(
  userId: string,
  teamId: string
): Promise<{ ok: true; access: TeamAccess } | { ok: false; status: number; error: string }> {
  if (!isUuid(teamId)) {
    return { ok: false, status: 400, error: '团队 ID 无效' };
  }
  const membership = await query(
    `SELECT t.id AS team_id, tm.is_admin, tm.role
     FROM teams t
     JOIN team_members tm ON tm.team_id = t.id AND tm.user_id = $2
     WHERE t.id = $1`,
    [teamId, userId]
  );
  if (membership.rows.length > 0) {
    const row = membership.rows[0];
    return {
      ok: true,
      access: {
        teamId: row.team_id,
        isAdmin: Boolean(row.is_admin),
        role: row.role ?? null
      }
    };
  }
  const exists = await query('SELECT id FROM teams WHERE id = $1', [teamId]);
  if (exists.rows.length === 0) {
    return { ok: false, status: 404, error: '未找到团队' };
  }
  return { ok: false, status: 403, error: '不是该团队成员' };
}

export async function listUserTeams(userId: string): Promise<TeamAccess[]> {
  const result = await query(
    `SELECT t.id AS team_id, tm.is_admin, tm.role
     FROM teams t
     JOIN team_members tm ON tm.team_id = t.id AND tm.user_id = $1
     ORDER BY t.created_at ASC`,
    [userId]
  );
  return result.rows.map((row: any) => ({
    teamId: row.team_id,
    isAdmin: Boolean(row.is_admin),
    role: row.role ?? null
  }));
}
