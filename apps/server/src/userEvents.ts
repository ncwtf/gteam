import { WSEventType, type BotDisplayIdentityMode } from '@gteam/shared';
import { normalizeBotDisplayIdentityMode } from './personalBots';
import { query } from './db';
import { avatarUrlForUser } from './avatars';
import { broadcastEvent } from './websocket';

export type UserUpdatedReason = 'profile' | 'avatar' | 'role' | 'admin' | 'personal_bot' | string;

export interface UserUpdatedPersonalBot {
  id: string;
  projectId: string;
  handle: string | null;
  displayName: string;
  displayIdentityMode: BotDisplayIdentityMode;
}

/**
 * 用户资料（昵称、头像、角色、个人 Bot 席位）变化后，向该用户所在的每个团队广播 user:updated。
 * 每个团队一条事件，payload.role / isAdmin 是该用户在这个团队里的角色。
 * 广播失败不影响接口本身的成功响应。
 */
export async function broadcastUserUpdated(
  userId: string,
  reason: UserUpdatedReason = 'profile',
  actorUserId?: string
): Promise<number> {
  let sent = 0;
  try {
    const userRes = await query(
      `SELECT id, email, name, COALESCE(kind, 'human') AS kind, avatar_storage_key, avatar_updated_at
       FROM users WHERE id = $1`,
      [userId]
    );
    const user = userRes.rows[0];
    if (!user) return 0;

    const teamsRes = await query(
      `SELECT tm.team_id, tm.role, tm.is_admin, tm.is_owner
       FROM team_members tm WHERE tm.user_id = $1`,
      [userId]
    );
    if (teamsRes.rows.length === 0) return 0;

    let seats: any[] = [];
    try {
      const seatsRes = await query(
        `SELECT id, project_id, team_id, handle, display_name, COALESCE(display_identity_mode, 'bot') AS display_identity_mode
         FROM project_agent_seats
         WHERE owner_user_id = $1 AND COALESCE(is_personal_bot, TRUE) = TRUE
         ORDER BY updated_at DESC NULLS LAST, id ASC`,
        [userId]
      );
      seats = seatsRes.rows || [];
    } catch {
      seats = [];
    }

    const avatarUrl = avatarUrlForUser(user.id, user.avatar_storage_key, user.avatar_updated_at);
    for (const tm of teamsRes.rows) {
      const teamId = String(tm.team_id);
      const teamSeats: UserUpdatedPersonalBot[] = seats
        .filter((s) => s.team_id == null || String(s.team_id) === teamId)
        .map((s) => ({
          id: String(s.id),
          projectId: String(s.project_id),
          handle: s.handle ?? null,
          displayName: String(s.display_name ?? s.handle ?? ''),
          displayIdentityMode: normalizeBotDisplayIdentityMode(s.display_identity_mode)
        }));
      const personalBot = teamSeats[0]
        ? {
            id: teamSeats[0].id,
            handle: teamSeats[0].handle,
            displayName: teamSeats[0].displayName,
            displayIdentityMode: teamSeats[0].displayIdentityMode
          }
        : null;
      broadcastEvent({
        type: WSEventType.UserUpdated,
        teamId,
        userId: actorUserId ?? String(userId),
        payload: {
          id: String(user.id),
          userId: String(user.id),
          name: user.name,
          email: user.email,
          avatarUrl,
          role: tm.role ?? null,
          isAdmin: Boolean(tm.is_admin),
          isOwner: Boolean(tm.is_owner),
          kind: user.kind ?? 'human',
          teamId,
          reason,
          personalBot,
          personalBots: teamSeats
        },
        timestamp: new Date()
      });
      sent++;
    }
  } catch (error) {
    console.error('广播 user:updated 失败:', error instanceof Error ? error.message : error);
  }
  return sent;
}

/** 成员离开 / 被删除：向其原来所在的每个团队广播 user:left。 */
export function broadcastUserLeft(
  teams: string[],
  user: { id: string; name?: string | null; email?: string | null },
  reason: string,
  actorUserId?: string
): void {
  for (const teamId of teams) {
    if (!teamId) continue;
    try {
      broadcastEvent({
        type: WSEventType.UserLeft,
        teamId: String(teamId),
        userId: actorUserId,
        payload: {
          id: String(user.id),
          userId: String(user.id),
          name: user.name ?? null,
          email: user.email ?? null,
          teamId: String(teamId),
          reason
        },
        timestamp: new Date()
      });
    } catch (error) {
      console.error('广播 user:left 失败:', error instanceof Error ? error.message : error);
    }
  }
}
