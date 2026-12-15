import { Router } from 'express';
import { getClient, query } from '../db';
import { loadTeamAccess, sendAccessError } from '../access';
import { mapTeamMember } from '../serialize';
import { broadcastEvent } from '../websocket';
import { isUuid } from '../http';
import { authenticateToken } from './auth';
import { WSEventType } from '@gteam/shared';

const router = Router();
router.use(authenticateToken);

export type AdminChangeResult =
  | { ok: true; changed: boolean; isAdmin: boolean; name: string }
  | { ok: false; status: number; error: string; code?: string };

export const LAST_ADMIN_MESSAGE = '团队至少要保留一名管理员，不能取消最后一名管理员（包括自己）的管理员身份';

/** 请求体里的 isAdmin：只接受布尔值（也接受 is_admin）。 */
export function parseAdminFlag(body: any): boolean | null {
  const raw = body && typeof body === 'object' ? (body.isAdmin ?? body.is_admin) : undefined;
  return typeof raw === 'boolean' ? raw : null;
}

/**
 * 在一个事务里改某个成员的管理员身份。
 * 先锁住团队行（同一团队的改管理员操作串行），再重新读操作者、目标成员，
 * 所以两个管理员同时互相取消时，后一个会看到前一个已经提交的结果，不会把管理员清零。
 * 只改 team_members.is_admin，不动工作角色 role。
 */
export async function changeMemberAdmin(
  actorId: string,
  teamId: string,
  targetId: string,
  makeAdmin: boolean
): Promise<AdminChangeResult> {
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const team = await client.query('SELECT id FROM teams WHERE id = $1 FOR UPDATE', [teamId]);
    if (team.rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, status: 404, error: '未找到团队' };
    }
    const actor = await client.query(
      'SELECT is_admin FROM team_members WHERE team_id = $1 AND user_id = $2',
      [teamId, actorId]
    );
    if (actor.rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, status: 403, error: '不是该团队成员' };
    }
    if (!actor.rows[0].is_admin) {
      await client.query('ROLLBACK');
      return { ok: false, status: 403, error: '只有团队管理员可以设置或取消管理员' };
    }
    const target = await client.query(
      `SELECT tm.is_admin, u.name, u.kind
       FROM team_members tm
       JOIN users u ON u.id = tm.user_id
       WHERE tm.team_id = $1 AND tm.user_id = $2`,
      [teamId, targetId]
    );
    if (target.rows.length === 0) {
      await client.query('ROLLBACK');
      return { ok: false, status: 404, error: '该成员不在这个团队里' };
    }
    const row = target.rows[0];
    const wasAdmin = Boolean(row.is_admin);
    const name = String(row.name ?? '');
    const kind = String(row.kind ?? 'human').toLowerCase();
    if (makeAdmin && !wasAdmin && kind !== 'human') {
      await client.query('ROLLBACK');
      return { ok: false, status: 400, error: 'AI 成员不能设为团队管理员' };
    }
    if (wasAdmin === makeAdmin) {
      await client.query('COMMIT');
      return { ok: true, changed: false, isAdmin: wasAdmin, name };
    }
    if (!makeAdmin) {
      const admins = await client.query(
        'SELECT COUNT(*)::int AS n FROM team_members WHERE team_id = $1 AND is_admin = TRUE',
        [teamId]
      );
      if (Number(admins.rows[0].n) <= 1) {
        await client.query('ROLLBACK');
        return { ok: false, status: 409, error: LAST_ADMIN_MESSAGE, code: 'last_admin' };
      }
    }
    await client.query(
      'UPDATE team_members SET is_admin = $1 WHERE team_id = $2 AND user_id = $3',
      [makeAdmin, teamId, targetId]
    );
    await client.query('COMMIT');
    return { ok: true, changed: true, isAdmin: makeAdmin, name };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// 团队成员列表（含 is_admin）：「成员设置」用它显示成员，不依赖团队里有没有项目组。
// GET /api/teams/:teamId/members
router.get('/:teamId/members', async (req, res) => {
  try {
    const userId = String((req as any).user?.userId || '');
    const teamId = String(req.params.teamId || '');
    const access = await loadTeamAccess(userId, teamId);
    if (!access.ok) return sendAccessError(res, access);
    const result = await query(
      `SELECT tm.user_id, tm.role, tm.is_admin, u.name, u.kind
       FROM team_members tm
       JOIN users u ON u.id = tm.user_id
       WHERE tm.team_id = $1
       ORDER BY u.name ASC`,
      [access.access.teamId]
    );
    return res.json({ success: true, data: result.rows.map(mapTeamMember) });
  } catch (error) {
    console.error('列出团队成员错误:', error);
    return res.status(500).json({ success: false, error: '列出成员失败' });
  }
});

// 团队管理员设置 / 取消某个成员的管理员身份。
// PUT /api/teams/:teamId/members/:userId/admin   body: { isAdmin: boolean }
router.put('/:teamId/members/:userId/admin', async (req, res) => {
  try {
    const actorId = String((req as any).user?.userId || '');
    const teamId = String(req.params.teamId || '');
    const targetId = String(req.params.userId || '');
    if (!isUuid(teamId)) return res.status(400).json({ success: false, error: '团队 ID 无效' });
    if (!isUuid(targetId)) return res.status(400).json({ success: false, error: '成员 ID 无效' });
    const makeAdmin = parseAdminFlag(req.body);
    if (makeAdmin === null) {
      return res.status(400).json({ success: false, error: '请提供 isAdmin（true 或 false）' });
    }

    const result = await changeMemberAdmin(actorId, teamId, targetId, makeAdmin);
    if (!result.ok) {
      return res.status(result.status).json({
        success: false,
        error: result.error,
        ...(result.code ? { code: result.code } : {})
      });
    }

    if (result.changed) {
      // 复用团队信息更新事件：成员客户端收到后重新拉 team-info，自己的管理员状态随之刷新（不用重新登录）
      broadcastEvent({
        type: WSEventType.TeamUpdated,
        teamId,
        userId: actorId,
        payload: { reason: 'member-admin', userId: targetId, isAdmin: result.isAdmin },
        timestamp: new Date()
      } as any);
    }
    return res.json({
      success: true,
      data: { teamId, userId: targetId, name: result.name, isAdmin: result.isAdmin, changed: result.changed }
    });
  } catch (error) {
    console.error('修改成员管理员身份失败:', error);
    return res.status(500).json({ success: false, error: '修改成员管理员身份失败' });
  }
});

export default router;
