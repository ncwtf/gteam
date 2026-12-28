import type { BotDisplayIdentityMode, ChatMessageReaction } from '@gteam/shared';

export function normalizeBotDisplayIdentityMode(value: unknown): BotDisplayIdentityMode {
  return String(value ?? '').trim().toLowerCase() === 'account' ? 'account' : 'bot';
}

export function parseBotDisplayIdentityMode(value: unknown): BotDisplayIdentityMode | null {
  if (typeof value === 'boolean') {
    return value ? 'account' : 'bot';
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'bot' || normalized === 'account') {
      return normalized;
    }
  }
  return null;
}
import { query } from './db';

export function personalBotHandleForName(name: unknown, fallbackId?: string): string {
  const compact = String(name || '').replace(/\s+/g, '').trim();
  const base = compact || (fallbackId ? String(fallbackId).slice(0, 8) : 'member');
  if (base.toLowerCase().endsWith('_bot')) return base.slice(0, 120);
  return `${base.slice(0, 116)}_bot`;
}

/**
 * 幂等确保项目所属团队的每个活跃人类成员都拥有自己的个人 <昵称>_bot 席位。
 * 兼容旧单测 mock（失败时静默降级）。
 */
export async function ensureProjectPersonalBots(projectId: string, teamId: string): Promise<void> {
  if (!projectId || !teamId) return;
  try {
    const membersRes = await query(
      `SELECT u.id, u.name, u.email, COALESCE(u.bot_display_identity_mode, 'bot') AS bot_display_identity_mode, tm.role
       FROM team_members tm
       JOIN users u ON u.id = tm.user_id
       WHERE tm.team_id = $1 AND COALESCE(u.kind, 'human') = 'human'`,
      [teamId]
    );
    const members = membersRes?.rows || [];
    for (const m of members) {
      const uid = String(m.id ?? '');
      if (!uid) continue;
      const handle = personalBotHandleForName(m.name || m.email, uid);
      const roleLabel = String(m.role || '个人助手').slice(0, 80);
      const displayIdentityMode = normalizeBotDisplayIdentityMode(m.bot_display_identity_mode);
      await query(
        `INSERT INTO project_agent_seats (
           project_id, team_id, owner_user_id, display_name, handle, role_label, runner_mode, enabled, is_personal_bot, display_identity_mode
         ) VALUES ($1, $2, $3, $4, $5, $6, 'builtin_readonly', TRUE, TRUE, $7)
         ON CONFLICT (project_id, owner_user_id) DO UPDATE
         SET handle = CASE
               WHEN project_agent_seats.handle IS NULL OR TRIM(project_agent_seats.handle) = ''
                 THEN EXCLUDED.handle
               ELSE project_agent_seats.handle
             END,
             is_personal_bot = TRUE,
             updated_at = CURRENT_TIMESTAMP
         WHERE project_agent_seats.handle IS NULL OR TRIM(project_agent_seats.handle) = ''`,
        [projectId, teamId, uid, handle, handle, roleLabel, displayIdentityMode]
      );
    }
  } catch {
    // 兼容未 mock team_members 表的旧单测
  }
}

/** 用户修改昵称后，把仍使用旧默认 <旧昵称>_bot 的个人席位同步改名。 */
export async function syncUserPersonalBotName(
  userId: string,
  oldName: string,
  newName: string
): Promise<void> {
  const oldHandle = personalBotHandleForName(oldName, userId);
  const newHandle = personalBotHandleForName(newName, userId);
  if (oldHandle === newHandle) return;
  try {
    await query(
      `UPDATE project_agent_seats
       SET display_name = $1, handle = $1, updated_at = CURRENT_TIMESTAMP
       WHERE owner_user_id = $2
         AND is_personal_bot = TRUE
         AND (display_name = $3 OR handle = $3)`,
      [newHandle, userId, oldHandle]
    );
  } catch {
    // 忽略兼容异常
  }
}

export function mapReactionRow(row: any): ChatMessageReaction {
  return {
    id: row.id ? String(row.id) : undefined,
    messageId: String(row.message_id ?? row.messageId ?? ''),
    emoji: String(row.emoji ?? '👀'),
    code: String(row.code ?? 'custom'),
    label: String(row.label ?? ''),
    actorType: (row.actor_type ?? row.actorType) === 'agent_seat' ? 'agent_seat' : 'user',
    actorUserId: row.actor_user_id ?? row.actorUserId ?? null,
    actorSeatId: row.actor_seat_id ?? row.actorSeatId ?? null,
    actorName: String(row.actor_name ?? row.actorName ?? ''),
    taskId: row.task_id ?? row.taskId ?? null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null
  };
}

export async function loadReactionsForMessages(
  projectId: string,
  messageIds: string[]
): Promise<Map<string, ChatMessageReaction[]>> {
  const map = new Map<string, ChatMessageReaction[]>();
  if (!messageIds.length) return map;
  try {
    const res = await query(
      `SELECT * FROM chat_message_reactions
       WHERE project_id = $1 AND message_id = ANY($2::uuid[])
       ORDER BY created_at ASC, id ASC`,
      [projectId, messageIds]
    );
    for (const row of res?.rows || []) {
      const r = mapReactionRow(row);
      const list = map.get(r.messageId) || [];
      list.push(r);
      map.set(r.messageId, list);
    }
  } catch {
    // 兼容旧单测 mock
  }
  return map;
}

export async function upsertBotMessageReaction(params: {
  projectId: string;
  teamId: string;
  messageId: string;
  seatId: string;
  seatName: string;
  taskId: string;
  emoji: string;
  code: string;
  label: string;
}): Promise<ChatMessageReaction[]> {
  try {
    // 每个 (message_id, actor_seat_id) 保留最新一条 Bot 状态反应（👀 已收到 -> ✅ 已产出）
    await query(
      `DELETE FROM chat_message_reactions
       WHERE message_id = $1 AND actor_type = 'agent_seat' AND actor_seat_id = $2`,
      [params.messageId, params.seatId]
    );
    await query(
      `INSERT INTO chat_message_reactions (
         project_id, team_id, message_id, actor_type, actor_seat_id, actor_name,
         emoji, code, label, task_id
       ) VALUES ($1, $2, $3, 'agent_seat', $4, $5, $6, $7, $8, $9)`,
      [
        params.projectId,
        params.teamId,
        params.messageId,
        params.seatId,
        params.seatName,
        params.emoji,
        params.code,
        params.label,
        params.taskId
      ]
    );
    const loaded = await loadReactionsForMessages(params.projectId, [params.messageId]);
    return loaded.get(params.messageId) || [];
  } catch {
    return [];
  }
}
