import { query } from './db';
/** 与 routes/admin.ts 的同名函数一致；这里单独实现，避免 routes 与本模块循环引用。 */
function isConfiguredSystemAdminEmail(email: string | undefined): boolean {
  const raw = (process.env.SYSTEM_ADMIN_EMAILS || '').trim();
  if (!raw || !email) return false;
  const target = email.trim().toLowerCase();
  return raw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
    .includes(target);
}

/**
 * v0.6.6：项目组 / 文件夹的修改与删除权限。
 * 允许：资源创建者（owner_id，文件夹在 owner_id 为空时回退 created_by）、团队管理员、团队所有者、系统管理员。
 * 调用方必须已经确认该用户是团队成员（或系统管理员）。
 * 预留：projects/folders.access_mode 与 resource_permissions 表用于以后的细粒度授权，这里暂不读取。
 */
export async function canManageOwnedResource(params: {
  userId: string;
  teamId: string;
  ownerId: string | null | undefined;
  email?: string | null;
}): Promise<boolean> {
  const { userId, teamId } = params;
  const ownerId = params.ownerId ? String(params.ownerId) : null;
  if (ownerId && ownerId === String(userId)) return true;

  const membership = await query(
    'SELECT is_admin, is_owner FROM team_members WHERE team_id = $1 AND user_id = $2',
    [teamId, userId]
  );
  const row = membership.rows[0];
  if (row && (row.is_admin || row.is_owner)) return true;

  let email = params.email ?? null;
  if (!email) {
    const user = await query('SELECT email FROM users WHERE id = $1', [userId]);
    email = user.rows[0]?.email ?? null;
  }
  return isConfiguredSystemAdminEmail(email ?? undefined);
}

/** 系统管理员（SYSTEM_ADMIN_EMAILS）即使不是团队成员也可以管理项目组。 */
export async function isSystemAdminUser(userId: string, email?: string | null): Promise<boolean> {
  let resolved = email ?? null;
  if (!resolved) {
    const user = await query('SELECT email FROM users WHERE id = $1', [userId]);
    resolved = user.rows[0]?.email ?? null;
  }
  return isConfiguredSystemAdminEmail(resolved ?? undefined);
}
