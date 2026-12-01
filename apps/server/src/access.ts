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
