import { Router, Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import { randomBytes, randomInt } from 'crypto';
import { getClient, query } from '../db';
import { isUuid } from '../http';
import { buildHealthResponse } from '../index';
import { MailerError, isValidEmailAddress, sendSmtpTestEmail } from '../mailer';
import { createRateLimiter } from '../middleware/rateLimit';
import {
  getEffectiveAiConfig,
  getEffectiveSmtpConfig,
  getPublicSettings,
  SettingsValidationError,
  updateAdminSettings
} from '../settings';
import { AiClientError, callAiChatCompletions } from '../aiClient';
import { WSEventType } from '@gteam/shared';
import { broadcastEvent, disconnectUser, getOnlineWebSocketCount } from '../websocket';
import { broadcastUserLeft } from '../userEvents';
import { mapProject } from '../serialize';
import { parseAccentColor } from './projects';
import {
  buildSecretMask,
  encryptWebhookSecret,
  mapOutgoingWebhookRow,
  normalizeWebhookEvents,
  normalizeWebhookTargetType,
  sendTestOutgoingWebhook,
  validateWebhookUrl
} from '../outgoingWebhooks';
import { personalBotHandleForName } from '../personalBots';
import { avatarUrlForUser, normalizeDisplayName } from '../avatars';
import { authenticateToken, buildInvitePayload, isAgentScopedToken, resolveInviteServerUrl } from './auth';
import { resolvePublicBaseUrl } from '../mcp/oauth';
import { revokeMcpEventSubscription } from '../mcp/events';

const router = Router();

const smtpTestRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 5,
  keyPrefix: 'admin:smtp-test',
  message: '测试邮件发送过于频繁，请 1 分钟后再试'
});

const aiTestRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 5,
  keyPrefix: 'admin:ai-test',
  message: '测试 AI 连接过于频繁，请 1 分钟后再试'
});

const TEMP_PASSWORD_UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const TEMP_PASSWORD_LOWER = 'abcdefghijkmnopqrstuvwxyz';
const TEMP_PASSWORD_DIGIT = '23456789';
const TEMP_PASSWORD_SYMBOL = '!@#$%^&*';
const TEMP_PASSWORD_ALL =
  TEMP_PASSWORD_UPPER + TEMP_PASSWORD_LOWER + TEMP_PASSWORD_DIGIT + TEMP_PASSWORD_SYMBOL;

/** 生成 16 位一次性强随机密码（至少含大写、小写、数字、符号）。 */
export function generateTemporaryPassword(length = 16): string {
  const targetLen = Math.max(12, length);
  const chars = [
    TEMP_PASSWORD_UPPER[randomInt(TEMP_PASSWORD_UPPER.length)],
    TEMP_PASSWORD_LOWER[randomInt(TEMP_PASSWORD_LOWER.length)],
    TEMP_PASSWORD_DIGIT[randomInt(TEMP_PASSWORD_DIGIT.length)],
    TEMP_PASSWORD_SYMBOL[randomInt(TEMP_PASSWORD_SYMBOL.length)]
  ];
  while (chars.length < targetLen) {
    chars.push(TEMP_PASSWORD_ALL[randomInt(TEMP_PASSWORD_ALL.length)]);
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

export function configuredSystemAdminEmails(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.SYSTEM_ADMIN_EMAILS || '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

export function isConfiguredSystemAdminEmail(
  email: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const raw = (env.SYSTEM_ADMIN_EMAILS || '').trim();
  if (!raw || !email) return false;
  const target = email.trim().toLowerCase();
  const list = raw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return list.includes(target);
}

interface AdminActor {
  userId: string;
  email: string;
  isSystemAdminEmail: boolean;
  isOwner: boolean;
}

/**
 * `/api/admin/*` 统一鉴权：
 * 仅允许组织/团队 owner（team_members.is_owner = TRUE）或 SYSTEM_ADMIN_EMAILS 命中的系统管理员访问，
 * 拒绝普通团队 admin 和 AI 令牌，避免多团队场景下越权修改全局 SMTP 或查看全量用户。
 */
export async function requireSystemAdmin(req: Request, res: Response, next: NextFunction) {
  const user = (req as any).user;
  if (!user || !user.userId || isAgentScopedToken(user)) {
    return res.status(403).json({ success: false, error: '无权访问管理后台' });
  }
  const userId = String(user.userId);
  const email = String(user.email || '');
  const isSystemAdminEmail = isConfiguredSystemAdminEmail(email);

  try {
    const ownerRes = await query(
      `SELECT 1
       FROM team_members tm
       WHERE tm.user_id = $1
         AND tm.is_owner = TRUE
         AND tm.team_id = (SELECT id FROM teams ORDER BY created_at ASC, id ASC LIMIT 1)
       LIMIT 1`,
      [userId]
    );
    const isOwner = ownerRes.rows.length > 0;
    if (!isOwner && !isSystemAdminEmail) {
      return res.status(403).json({
        success: false,
        error: '仅系统管理员或团队所有者可访问管理后台'
      });
    }
    (req as any).adminActor = {
      userId,
      email,
      isSystemAdminEmail,
      isOwner
    } satisfies AdminActor;
    next();
  } catch (error) {
    console.error('管理后台鉴权失败:', error);
    return res.status(500).json({ success: false, error: '鉴权失败' });
  }
}

router.use(authenticateToken, requireSystemAdmin);

// GET /api/admin/status
router.get('/status', async (_req, res) => {
  try {
    const [health, countsRes, smtpConfig] = await Promise.all([
      buildHealthResponse(),
      query(`
        SELECT
          (SELECT COUNT(*)::int FROM teams) AS teams,
          (SELECT COUNT(*)::int FROM users) AS users,
          (SELECT COUNT(*)::int FROM documents) AS documents
      `),
      getEffectiveSmtpConfig().catch(() => null)
    ]);
    const row = countsRes.rows[0] || { teams: 0, users: 0, documents: 0 };
    return res.json({
      success: true,
      data: {
        ...health.body,
        wsConnections: getOnlineWebSocketCount(),
        counts: {
          teams: Number(row.teams || 0),
          users: Number(row.users || 0),
          documents: Number(row.documents || 0)
        },
        smtpConfigured: Boolean(smtpConfig?.host),
        smtpSource: smtpConfig?.source ?? 'none'
      }
    });
  } catch (error) {
    console.error('获取服务状态概览失败:', error);
    return res.status(500).json({ success: false, error: '获取服务状态概览失败' });
  }
});

// GET /api/admin/settings
router.get('/settings', async (_req, res) => {
  try {
    const settings = await getPublicSettings();
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ success: true, data: settings });
  } catch (error) {
    console.error('读取系统设置失败:', error);
    return res.status(500).json({ success: false, error: '读取系统设置失败' });
  }
});

// PUT /api/admin/settings
router.put('/settings', async (req, res) => {
  try {
    const actor = (req as any).adminActor as AdminActor;
    const updated = await updateAdminSettings(req.body, actor.userId);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ success: true, data: updated });
  } catch (error) {
    if (error instanceof SettingsValidationError) {
      return res.status(400).json({ success: false, error: error.message });
    }
    console.error('保存系统设置失败:', error);
    return res.status(500).json({ success: false, error: '保存系统设置失败' });
  }
});

// POST /api/admin/settings/smtp/test
// 仅使用已保存的 DB/环境变量配置发信，不接受请求体自定义 host/port，防内网探测与任意中继。
router.post(['/settings/smtp/test', '/settings/smtp-test'], smtpTestRateLimiter, async (req, res) => {
  const to = typeof req.body?.to === 'string' ? req.body.to.trim() : '';
  if (!isValidEmailAddress(to)) {
    return res.status(400).json({ success: false, error: '请提供有效的收件人邮箱地址' });
  }
  try {
    await sendSmtpTestEmail(to);
    return res.json({
      success: true,
      data: { message: '测试邮件已发送，请检查收件箱' }
    });
  } catch (error) {
    if (error instanceof MailerError) {
      const status = error.code === 'SMTP_NOT_CONFIGURED' || error.code === 'SMTP_MISSING_FROM' ? 400 : 502;
      return res.status(status).json({
        success: false,
        error: error.message,
        code: error.code
      });
    }
    return res.status(502).json({ success: false, error: '发送测试邮件失败' });
  }
});

// POST /api/admin/settings/ai/test
// 仅使用已保存的 DB/环境变量配置，不接受请求体自定义 baseUrl/apiKey/model，避免内网探测与密钥外泄。
router.post('/settings/ai/test', aiTestRateLimiter, async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const config = await getEffectiveAiConfig();
    if (!config || !config.baseUrl || !config.model) {
      return res.status(400).json({
        success: false,
        error: '尚未配置 AI 服务（Base URL 与模型）',
        code: 'AI_NOT_CONFIGURED'
      });
    }
    await callAiChatCompletions(
      config,
      {
        model: config.model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
        stream: false
      },
      10_000
    );
    return res.json({
      success: true,
      data: { message: 'AI 服务连接测试成功', model: config.model }
    });
  } catch (error) {
    if (error instanceof AiClientError) {
      const status = error.code === 'AI_TIMEOUT' ? 504 : 502;
      return res.status(status).json({
        success: false,
        error: error.message,
        code: error.code
      });
    }
    console.error('测试 AI 连接失败:', error instanceof Error ? error.name : 'unknown');
    return res.status(502).json({ success: false, error: '测试 AI 连接失败' });
  }
});

// GET /api/admin/users
router.get('/users', async (req, res) => {
  try {
    const actor = (req as any).adminActor as AdminActor;
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const limitRaw = Number(req.query.limit);
    const offsetRaw = Number(req.query.offset);
    const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 100;
    const offset = Number.isInteger(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0;

    const whereClause = q ? `WHERE u.name ILIKE $1 OR u.email ILIKE $1` : '';
    const searchParams = q ? [`%${q}%`] : [];

    const [countRes, usersRes] = await Promise.all([
      query(`SELECT COUNT(*)::int AS total FROM users u ${whereClause}`, searchParams),
      query(
        `SELECT
           u.id,
           u.email,
           u.name,
           COALESCE(u.kind, 'human') AS kind,
           u.avatar_storage_key,
           u.avatar_updated_at,
           u.created_at,
           COALESCE(BOOL_OR(tm.is_owner), FALSE) AS is_owner,
           COALESCE(BOOL_OR(tm.is_admin), FALSE) AS is_admin,
           COALESCE(
             JSON_AGG(
               JSON_BUILD_OBJECT(
                 'teamId', t.id,
                 'teamName', t.name,
                 'role', tm.role,
                 'isAdmin', tm.is_admin,
                 'isOwner', tm.is_owner
               )
             ) FILTER (WHERE t.id IS NOT NULL),
             '[]'::json
           ) AS teams
         FROM users u
         LEFT JOIN team_members tm ON tm.user_id = u.id
         LEFT JOIN teams t ON t.id = tm.team_id
         ${whereClause}
         GROUP BY u.id
         ORDER BY u.created_at ASC
         LIMIT $${searchParams.length + 1} OFFSET $${searchParams.length + 2}`,
        [...searchParams, limit, offset]
      )
    ]);

    // 删除按钮的可用性：与 DELETE /users/:userId 的校验保持一致
    const adminEmails = configuredSystemAdminEmails();
    const [soleOwnerRes, systemAdminCountRes] = await Promise.all([
      query(
        `SELECT DISTINCT tm.user_id
         FROM team_members tm
         WHERE tm.is_owner = TRUE
           AND NOT EXISTS (
             SELECT 1 FROM team_members other
             WHERE other.team_id = tm.team_id AND other.is_owner = TRUE AND other.user_id <> tm.user_id
           )`
      ),
      adminEmails.length > 0
        ? query(`SELECT COUNT(*)::int AS n FROM users WHERE LOWER(email) = ANY($1::text[])`, [adminEmails])
        : Promise.resolve({ rows: [{ n: 0 }] } as any)
    ]);
    const soleOwnerIds = new Set(soleOwnerRes.rows.map((row: any) => String(row.user_id)));
    const systemAdminCount = Number(systemAdminCountRes.rows[0]?.n || 0);

    const users = usersRes.rows.map((row: any) => {
      const kind = String(row.kind || 'human').toLowerCase();
      const isOwner = Boolean(row.is_owner);
      const isAdmin = Boolean(row.is_admin);
      const isSelf = String(row.id) === actor.userId;
      const canResetPassword =
        kind === 'human' && (!isOwner || isSelf || actor.isSystemAdminEmail);
      const isSystemAdmin = isConfiguredSystemAdminEmail(String(row.email || ''));
      let deleteBlockedReason: string | null = null;
      if (isSelf) {
        deleteBlockedReason = '不能删除当前登录的管理员账号';
      } else if (isSystemAdmin && !actor.isSystemAdminEmail) {
        deleteBlockedReason = '不能删除系统管理员';
      } else if (isOwner && !actor.isSystemAdminEmail) {
        deleteBlockedReason = '不能删除团队所有者';
      } else if (isSystemAdmin && systemAdminCount <= 1) {
        deleteBlockedReason = '不能删除最后一个系统管理员';
      } else if (soleOwnerIds.has(String(row.id))) {
        deleteBlockedReason = '不能删除团队的最后一个所有者';
      }
      return {
        id: String(row.id),
        email: String(row.email || ''),
        name: String(row.name || ''),
        avatarUrl: avatarUrlForUser(String(row.id), row.avatar_storage_key, row.avatar_updated_at),
        kind,
        isOwner,
        isAdmin,
        canResetPassword,
        isSelf,
        isSystemAdmin,
        canDelete: deleteBlockedReason === null,
        deleteBlockedReason,
        teams: Array.isArray(row.teams) ? row.teams : [],
        createdAt: row.created_at
      };
    });

    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      success: true,
      data: {
        users,
        total: Number(countRes.rows[0]?.total || 0),
        limit,
        offset
      }
    });
  } catch (error) {
    console.error('获取用户列表失败:', error);
    return res.status(500).json({ success: false, error: '获取用户列表失败' });
  }
});


// POST /api/admin/users
router.post('/users', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const rawEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!isValidEmailAddress(rawEmail)) {
    return res.status(400).json({ success: false, error: '请提供有效的邮箱地址' });
  }

  const rawName = typeof req.body?.name === 'string' ? req.body.name : rawEmail.split('@')[0];
  const nameCheck = normalizeDisplayName(rawName);
  if (!nameCheck.ok) {
    return res.status(400).json({ success: false, error: nameCheck.error });
  }

  const rawPassword = req.body?.password;
  let nextPassword: string;
  let generated = false;
  if (rawPassword === undefined || rawPassword === null || rawPassword === '') {
    nextPassword = generateTemporaryPassword(16);
    generated = true;
  } else if (typeof rawPassword !== 'string' || rawPassword.length < 8) {
    return res.status(400).json({ success: false, error: '密码至少 8 位' });
  } else if (rawPassword.length > 128) {
    return res.status(400).json({ success: false, error: '密码长度不能超过 128 位' });
  } else {
    nextPassword = rawPassword;
  }

  const rawTeamId = typeof req.body?.teamId === 'string' ? req.body.teamId.trim() : '';
  if (rawTeamId && !isUuid(rawTeamId)) {
    return res.status(400).json({ success: false, error: '团队 ID 无效' });
  }
  const role = typeof req.body?.role === 'string' && req.body.role.trim()
    ? req.body.role.trim().slice(0, 40)
    : '其他';
  const isAdmin = Boolean(req.body?.isAdmin);

  const client = await getClient();
  try {
    await client.query('BEGIN');

    const dup = await client.query('SELECT id FROM users WHERE LOWER(email) = $1', [rawEmail]);
    if (dup.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, error: '该邮箱已注册' });
    }

    let teamName: string | null = null;
    if (rawTeamId) {
      const teamRes = await client.query('SELECT id, name FROM teams WHERE id = $1', [rawTeamId]);
      if (teamRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ success: false, error: '所选团队不存在' });
      }
      teamName = String(teamRes.rows[0].name || 'Team');
    }

    const passwordHash = await bcrypt.hash(nextPassword, 10);
    const createdRes = await client.query(
      'INSERT INTO users (email, password_hash, name) VALUES ($1, $2, $3) RETURNING id, email, name, created_at',
      [rawEmail, passwordHash, nameCheck.name]
    );
    const created = createdRes.rows[0];

    const teams: any[] = [];
    if (rawTeamId) {
      await client.query(
        'INSERT INTO team_members (team_id, user_id, role, is_admin) VALUES ($1, $2, $3, $4)',
        [rawTeamId, created.id, role, isAdmin]
      );
      teams.push({
        teamId: rawTeamId,
        teamName: teamName || 'Team',
        role,
        isAdmin,
        isOwner: false
      });
    }

    await client.query('COMMIT');

    return res.json({
      success: true,
      data: {
        user: {
          id: String(created.id),
          email: String(created.email),
          name: String(created.name),
          avatarUrl: null,
          kind: 'human',
          isOwner: false,
          isAdmin: rawTeamId ? isAdmin : false,
          canResetPassword: true,
          teams,
          createdAt: created.created_at
        },
        ...(generated ? { temporaryPassword: nextPassword } : {})
      }
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('管理员新建用户失败:', error instanceof Error ? error.message : 'unknown');
    return res.status(500).json({ success: false, error: '新建用户失败' });
  } finally {
    client.release();
  }
});

// POST /api/admin/users/:userId/reset-password
router.post('/users/:userId/reset-password', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const actor = (req as any).adminActor as AdminActor;
  const targetUserId = String(req.params.userId || '');
  if (!isUuid(targetUserId)) {
    return res.status(400).json({ success: false, error: '用户 ID 无效' });
  }

  const rawPassword = req.body?.newPassword;
  let nextPassword: string;
  let generated = false;
  if (rawPassword === undefined || rawPassword === null || rawPassword === '') {
    nextPassword = generateTemporaryPassword(16);
    generated = true;
  } else if (typeof rawPassword !== 'string' || rawPassword.length < 8) {
    return res.status(400).json({ success: false, error: '新密码至少 8 位' });
  } else if (rawPassword.length > 128) {
    return res.status(400).json({ success: false, error: '新密码长度不能超过 128 位' });
  } else {
    nextPassword = rawPassword;
  }

  const client = await getClient();
  try {
    await client.query('BEGIN');
    const targetRes = await client.query(
      `SELECT
         u.id,
         u.email,
         u.name,
         COALESCE(u.kind, 'human') AS kind,
         COALESCE(BOOL_OR(tm.is_owner), FALSE) AS is_owner
       FROM users u
       LEFT JOIN team_members tm ON tm.user_id = u.id
       WHERE u.id = $1
       GROUP BY u.id`,
      [targetUserId]
    );
    if (targetRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, error: '未找到指定用户' });
    }
    const target = targetRes.rows[0];
    if (String(target.kind).toLowerCase() !== 'human') {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, error: '不支持重置 AI 成员密码' });
    }
    const targetIsOwner = Boolean(target.is_owner);
    if (targetIsOwner && targetUserId !== actor.userId && !actor.isSystemAdminEmail) {
      await client.query('ROLLBACK');
      return res.status(403).json({
        success: false,
        error: '不能重置其他团队所有者的密码'
      });
    }

    const passwordHash = await bcrypt.hash(nextPassword, 10);
    await client.query(
      `UPDATE users
       SET password_hash = $1,
           token_valid_after = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [passwordHash, targetUserId]
    );
    await client.query(
      `UPDATE password_reset_codes
       SET used_at = CURRENT_TIMESTAMP
       WHERE user_id = $1 AND used_at IS NULL`,
      [targetUserId]
    );
    await client.query('COMMIT');

    disconnectUser(targetUserId, '密码已重置');

    return res.json({
      success: true,
      data: {
        userId: targetUserId,
        ...(generated ? { temporaryPassword: nextPassword } : {})
      }
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('管理员重置密码失败:', error instanceof Error ? error.message : 'unknown');
    return res.status(500).json({ success: false, error: '重置密码失败' });
  } finally {
    client.release();
  }
});


// DELETE /api/admin/users/:userId
// 删除成员账号：清理其团队成员关系、个人 Bot 席位、Outgoing Webhook、重置码/令牌等个人数据；
// 历史聊天、文档、需求、问题、Bot 任务等团队记录保留（相关用户/席位引用置空，发送者名称等快照仍在）。
router.delete('/users/:userId', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const actor = (req as any).adminActor as AdminActor;
  const targetUserId = String(req.params.userId || '');
  if (!isUuid(targetUserId)) {
    return res.status(400).json({ success: false, error: '用户 ID 无效' });
  }

  const client = await getClient();
  let deleted: { email: string; name: string } | null = null;
  let affectedTeamIds: string[] = [];
  try {
    await client.query('BEGIN');
    // 串行化后台删除，避免两个管理员并发互删导致没有系统管理员/团队所有者
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('gteam_admin_delete_user'))`);

    const targetRes = await client.query(
      `SELECT id, email, name, COALESCE(kind, 'human') AS kind FROM users WHERE id = $1 FOR UPDATE`,
      [targetUserId]
    );
    const memberTeamsRes = await client.query(
      'SELECT team_id FROM team_members WHERE user_id = $1',
      [targetUserId]
    );
    affectedTeamIds = memberTeamsRes.rows.map((row: any) => String(row.team_id)).filter(Boolean);
    if (targetRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, error: '未找到指定用户' });
    }
    const target = targetRes.rows[0];

    if (targetUserId === actor.userId) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, error: '不能删除当前登录的管理员账号' });
    }

    const targetIsSystemAdmin = isConfiguredSystemAdminEmail(String(target.email || ''));
    if (targetIsSystemAdmin && !actor.isSystemAdminEmail) {
      await client.query('ROLLBACK');
      return res.status(403).json({ success: false, error: '不能删除系统管理员' });
    }
    const ownerFlagRes = await client.query(
      'SELECT COALESCE(BOOL_OR(is_owner), FALSE) AS is_owner FROM team_members WHERE user_id = $1',
      [targetUserId]
    );
    const targetIsOwner = Boolean(ownerFlagRes.rows[0]?.is_owner);
    if (targetIsOwner && !actor.isSystemAdminEmail) {
      await client.query('ROLLBACK');
      return res.status(403).json({ success: false, error: '不能删除团队所有者' });
    }

    if (targetIsSystemAdmin) {
      const adminEmails = configuredSystemAdminEmails();
      const remaining = await client.query(
        `SELECT COUNT(*)::int AS n FROM users WHERE LOWER(email) = ANY($1::text[]) AND id <> $2`,
        [adminEmails, targetUserId]
      );
      if (Number(remaining.rows[0]?.n || 0) === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, error: '不能删除最后一个系统管理员' });
      }
    }

    const ownerlessRes = await client.query(
      `SELECT t.name
       FROM team_members tm
       JOIN teams t ON t.id = tm.team_id
       WHERE tm.user_id = $1
         AND tm.is_owner = TRUE
         AND NOT EXISTS (
           SELECT 1 FROM team_members other
           WHERE other.team_id = tm.team_id
             AND other.is_owner = TRUE
             AND other.user_id <> $1
         )
       ORDER BY t.created_at ASC
       LIMIT 1`,
      [targetUserId]
    );
    if (ownerlessRes.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        success: false,
        error: `不能删除团队「${String(ownerlessRes.rows[0].name || '')}」的最后一个所有者，请先转移团队所有权`
      });
    }

    // 显式清理个人数据（其余由外键级联/置空处理）
    await client.query('DELETE FROM outgoing_webhooks WHERE target_user_id = $1', [targetUserId]);
    await client.query('DELETE FROM project_agent_seats WHERE owner_user_id = $1', [targetUserId]);
    await client.query('DELETE FROM team_members WHERE user_id = $1', [targetUserId]);
    await client.query('DELETE FROM password_reset_codes WHERE user_id = $1', [targetUserId]);
    await client.query('DELETE FROM users WHERE id = $1', [targetUserId]);

    await client.query('COMMIT');
    deleted = { email: String(target.email || ''), name: String(target.name || '') };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('管理员删除用户失败:', error instanceof Error ? error.message : 'unknown');
    return res.status(500).json({ success: false, error: '删除用户失败' });
  } finally {
    client.release();
  }

  disconnectUser(targetUserId, '账号已被管理员删除');
  // 通知原所在团队的在线客户端：该成员已离开，成员列表和 @ 提及列表可以立即移除。
  broadcastUserLeft(
    affectedTeamIds,
    { id: targetUserId, name: deleted?.name || '', email: deleted?.email || '' },
    'deleted',
    actor.userId
  );
  console.log(
    `管理员 ${actor.userId} 删除了用户 ${targetUserId}（${deleted?.email || ''}）`
  );

  return res.json({
    success: true,
    data: {
      userId: targetUserId,
      email: deleted?.email || '',
      name: deleted?.name || ''
    }
  });
});


// GET /api/admin/invites
router.get('/invites', async (req, res) => {
  try {
    const [teamsRes, invitesRes, serverUrl] = await Promise.all([
      query('SELECT id, name, created_at FROM teams ORDER BY created_at ASC, id ASC'),
      query(
        `SELECT i.*, t.name AS team_name, u.name AS created_by_name
         FROM invites i
         LEFT JOIN teams t ON t.id = i.team_id
         LEFT JOIN users u ON u.id = i.created_by
         ORDER BY i.created_at DESC
         LIMIT 200`
      ),
      resolveInviteServerUrl(req)
    ]);

    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      success: true,
      data: {
        teams: teamsRes.rows.map((t: any) => ({
          id: String(t.id),
          name: String(t.name || 'Team')
        })),
        invites: invitesRes.rows.map((row: any) => buildInvitePayload(row, serverUrl))
      }
    });
  } catch (error) {
    console.error('获取邀请列表失败:', error);
    return res.status(500).json({ success: false, error: '获取邀请列表失败' });
  }
});

// POST /api/admin/invites
router.post('/invites', async (req, res) => {
  try {
    const actor = (req as any).adminActor as AdminActor;
    const teamId = typeof req.body?.teamId === 'string' ? req.body.teamId.trim() : '';
    if (!teamId || !isUuid(teamId)) {
      return res.status(400).json({ success: false, error: '请选择有效的团队' });
    }

    const teamRes = await query('SELECT id, name FROM teams WHERE id = $1', [teamId]);
    if (teamRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: '团队不存在' });
    }

    const rawDays = req.body?.expiresInDays;
    let parsedDays: number | null = null;
    if (rawDays !== undefined && rawDays !== null && rawDays !== '') {
      const n = Number(rawDays);
      if (!Number.isFinite(n) || n <= 0 || n > 3650) {
        return res.status(400).json({ success: false, error: '有效期天数需为 1 至 3650 的正数' });
      }
      parsedDays = n;
    }

    const rawMaxUses = req.body?.maxUses;
    let parsedMaxUses: number | null = null;
    if (rawMaxUses !== undefined && rawMaxUses !== null && rawMaxUses !== '') {
      const n = Number(rawMaxUses);
      if (!Number.isInteger(n) || n <= 0 || n > 100000) {
        return res.status(400).json({ success: false, error: '最大使用次数需为正整数' });
      }
      parsedMaxUses = n;
    }

    const code = randomBytes(16).toString('hex');
    const expiresAt = parsedDays
      ? new Date(Date.now() + parsedDays * 24 * 60 * 60 * 1000)
      : null;

    const inserted = await query(
      'INSERT INTO invites (team_id, code, created_by, expires_at, max_uses) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [teamId, code, actor.userId, expiresAt, parsedMaxUses]
    );
    const serverUrl = await resolveInviteServerUrl(req);
    const teamName = String(teamRes.rows[0].name || 'Team');

    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      success: true,
      data: buildInvitePayload(inserted.rows[0], serverUrl, teamName)
    });
  } catch (error) {
    console.error('管理员创建邀请码失败:', error);
    return res.status(500).json({ success: false, error: '创建邀请码失败' });
  }
});

// DELETE /api/admin/invites/:inviteId
router.delete('/invites/:inviteId', async (req, res) => {
  try {
    const inviteId = String(req.params.inviteId || '').trim();
    if (!isUuid(inviteId)) {
      return res.status(400).json({ success: false, error: '邀请 ID 无效' });
    }
    const deleted = await query('DELETE FROM invites WHERE id = $1 RETURNING id', [inviteId]);
    if (deleted.rows.length === 0) {
      return res.status(404).json({ success: false, error: '邀请码不存在' });
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      success: true,
      data: { id: inviteId, deleted: true }
    });
  } catch (error) {
    console.error('管理员撤销邀请码失败:', error);
    return res.status(500).json({ success: false, error: '撤销邀请码失败' });
  }
});

// GET /api/admin/projects
router.get('/projects', async (_req, res) => {
  try {
    const [projectsRes, teamsRes] = await Promise.all([
      query(
        `SELECT p.*, t.name AS team_name
         FROM projects p
         LEFT JOIN teams t ON t.id = p.team_id
         ORDER BY p.archived_at IS NOT NULL ASC, p.updated_at DESC`
      ),
      query('SELECT id, name FROM teams ORDER BY created_at ASC')
    ]);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      success: true,
      data: {
        projects: (projectsRes.rows || []).map((row: any) => ({
          ...mapProject(row),
          teamName: row.team_name ?? null
        })),
        teams: (teamsRes.rows || []).map((t: any) => ({
          id: String(t.id),
          name: String(t.name || 'Team')
        }))
      }
    });
  } catch (error) {
    console.error('管理员获取项目组列表失败:', error);
    return res.status(500).json({ success: false, error: '获取项目组列表失败' });
  }
});

// POST /api/admin/projects
router.post('/projects', async (req, res) => {
  try {
    const actor = (req as any).adminActor as AdminActor;
    const teamId = typeof req.body?.teamId === 'string' ? req.body.teamId.trim() : '';
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
    const accentColor = parseAccentColor(req.body?.accentColor ?? req.body?.accent_color);

    if (!teamId || !isUuid(teamId)) {
      return res.status(400).json({ success: false, error: '请选择有效的团队' });
    }
    if (!name) {
      return res.status(400).json({ success: false, error: '项目组名称不能为空' });
    }
    if (accentColor.invalid) {
      return res.status(400).json({ success: false, error: '项目主题色格式无效，请使用 #RRGGBB 十六进制颜色' });
    }

    const teamRes = await query('SELECT id, name FROM teams WHERE id = $1', [teamId]);
    if (teamRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: '团队不存在' });
    }

    const inserted = await query(
      'INSERT INTO projects (team_id, name, description, accent_color, owner_id) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [teamId, name, description || null, accentColor.provided ? accentColor.value : null, actor.userId]
    );
    const project = mapProject(inserted.rows[0]);
    broadcastEvent({
      type: WSEventType.ProjectCreated,
      teamId,
      projectId: project.id,
      payload: project,
      timestamp: new Date(),
      userId: actor.userId
    });
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      success: true,
      data: { ...project, teamName: String(teamRes.rows[0].name || 'Team') }
    });
  } catch (error) {
    console.error('管理员创建项目组失败:', error);
    return res.status(500).json({ success: false, error: '创建项目组失败' });
  }
});

// PUT /api/admin/projects/:projectId
router.put('/projects/:projectId', async (req, res) => {
  try {
    const actor = (req as any).adminActor as AdminActor;
    const projectId = String(req.params.projectId || '').trim();
    if (!isUuid(projectId)) {
      return res.status(400).json({ success: false, error: '项目组 ID 无效' });
    }
    const nameRaw = req.body?.name;
    const descriptionRaw = req.body?.description;
    const accentColor = parseAccentColor(req.body?.accentColor ?? req.body?.accent_color);
    if (nameRaw !== undefined && (typeof nameRaw !== 'string' || !nameRaw.trim())) {
      return res.status(400).json({ success: false, error: '项目组名称不能为空' });
    }
    if (accentColor.invalid) {
      return res.status(400).json({ success: false, error: '项目主题色格式无效，请使用 #RRGGBB 十六进制颜色' });
    }

    const sets: string[] = [];
    const params: any[] = [];
    if (nameRaw !== undefined) {
      params.push(String(nameRaw).trim());
      sets.push(`name = $${params.length}`);
    }
    if (descriptionRaw !== undefined) {
      const desc = typeof descriptionRaw === 'string' ? descriptionRaw.trim() : '';
      params.push(desc || null);
      sets.push(`description = $${params.length}`);
    }
    if (accentColor.provided) {
      params.push(accentColor.value);
      sets.push(`accent_color = $${params.length}`);
    }
    if (sets.length === 0) {
      return res.status(400).json({ success: false, error: '没有可更新的字段' });
    }
    sets.push('updated_at = CURRENT_TIMESTAMP');
    params.push(projectId);

    const updated = await query(
      `UPDATE projects SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
      params
    );
    if (updated.rows.length === 0) {
      return res.status(404).json({ success: false, error: '项目组不存在' });
    }
    const project = mapProject(updated.rows[0]);
    broadcastEvent({
      type: WSEventType.ProjectUpdated,
      teamId: project.teamId,
      projectId: project.id,
      payload: project,
      timestamp: new Date(),
      userId: actor.userId
    });
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ success: true, data: project });
  } catch (error) {
    console.error('管理员更新项目组失败:', error);
    return res.status(500).json({ success: false, error: '更新项目组失败' });
  }
});

// GET /api/admin/webhooks
router.get('/webhooks', async (_req, res) => {
  try {
    const [webhooksRes, usersRes, projectsRes, seatsRes] = await Promise.all([
      query(
        `SELECT w.*,
                u.name AS target_user_name,
                u.email AS target_user_email,
                p.name AS project_name
         FROM outgoing_webhooks w
         LEFT JOIN users u ON u.id = w.target_user_id
         LEFT JOIN projects p ON p.id = w.project_id
         ORDER BY w.created_at DESC`
      ),
      query('SELECT id, name, email FROM users ORDER BY created_at ASC'),
      query('SELECT id, name FROM projects WHERE archived_at IS NULL ORDER BY updated_at DESC'),
      query(
        `SELECT DISTINCT ON (s.owner_user_id)
                s.owner_user_id, s.handle, s.display_name, u.name AS owner_name, u.email AS owner_email
         FROM project_agent_seats s
         JOIN users u ON u.id = s.owner_user_id
         WHERE s.is_personal_bot = TRUE
         ORDER BY s.owner_user_id, s.updated_at DESC NULLS LAST, s.created_at ASC`
      )
    ]);

    const users = (usersRes.rows || []).map((u: any) => ({
      id: String(u.id),
      name: String(u.name || u.email || ''),
      email: String(u.email || '')
    }));

    const botByOwner = new Map<
      string,
      { handle: string; displayName: string; ownerUserId: string; ownerName: string }
    >();
    for (const s of seatsRes.rows || []) {
      const ownerId = String(s.owner_user_id);
      const ownerName = String(s.owner_name || s.owner_email || '');
      const handle = String(s.handle || personalBotHandleForName(ownerName || 'member')).trim();
      botByOwner.set(ownerId, {
        handle,
        displayName: String(s.display_name || handle),
        ownerUserId: ownerId,
        ownerName
      });
    }
    for (const u of users) {
      if (!botByOwner.has(u.id)) {
        const handle = personalBotHandleForName(u.name || u.email || 'member');
        botByOwner.set(u.id, {
          handle,
          displayName: handle,
          ownerUserId: u.id,
          ownerName: u.name
        });
      }
    }

    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      success: true,
      data: {
        webhooks: (webhooksRes.rows || []).map(mapOutgoingWebhookRow),
        users,
        personalBots: Array.from(botByOwner.values()),
        projects: (projectsRes.rows || []).map((p: any) => ({
          id: String(p.id),
          name: String(p.name || '')
        }))
      }
    });
  } catch (error) {
    console.error('管理员获取 Outgoing Webhook 列表失败:', error);
    return res.status(500).json({ success: false, error: '获取 Webhook 列表失败' });
  }
});

// POST /api/admin/webhooks
router.post('/webhooks', async (req, res) => {
  try {
    const actor = (req as any).adminActor as AdminActor;
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 120) : '';
    const targetTypeCheck = normalizeWebhookTargetType(req.body?.targetType ?? req.body?.target_type);
    if (!targetTypeCheck.ok) {
      return res.status(400).json({ success: false, error: targetTypeCheck.error });
    }
    const targetType = targetTypeCheck.targetType;
    let targetUserId = String(req.body?.targetUserId ?? req.body?.target_user_id ?? '').trim();
    let targetBotHandle: string | null =
      typeof (req.body?.targetBotHandle ?? req.body?.target_bot_handle) === 'string'
        ? String(req.body?.targetBotHandle ?? req.body?.target_bot_handle).trim() || null
        : null;

    const rawProjectId = req.body?.projectId ?? req.body?.project_id;
    const projectId =
      rawProjectId === undefined || rawProjectId === null || String(rawProjectId).trim() === ''
        ? null
        : String(rawProjectId).trim();
    const enabled = req.body?.enabled !== false;
    const secretRaw = typeof req.body?.secret === 'string' ? req.body.secret.trim() : '';

    // 若绑定 personal_bot 仅传了 targetBotHandle，自动反查 owner_user_id
    if (targetType === 'personal_bot' && !targetUserId && targetBotHandle) {
      const seatLookup = await query(
        `SELECT owner_user_id, handle FROM project_agent_seats
         WHERE is_personal_bot = TRUE AND LOWER(handle) = LOWER($1)
         LIMIT 1`,
        [targetBotHandle]
      );
      if (seatLookup.rows.length > 0) {
        targetUserId = String(seatLookup.rows[0].owner_user_id);
        targetBotHandle = String(seatLookup.rows[0].handle);
      }
    }

    if (!targetUserId || !isUuid(targetUserId)) {
      return res.status(400).json({ success: false, error: '请选择有效的目标账号或个人 Bot' });
    }
    if (projectId !== null && !isUuid(projectId)) {
      return res.status(400).json({ success: false, error: '项目组 ID 无效' });
    }
    const urlCheck = validateWebhookUrl(req.body?.url);
    if (!urlCheck.ok) {
      return res.status(400).json({ success: false, error: urlCheck.error });
    }
    const defaultEvents =
      targetType === 'personal_bot'
        ? (['bot_task.created', 'chat.mention', 'chat.reply'] as const)
        : (['chat.mention', 'chat.reply'] as const);
    const eventsCheck = normalizeWebhookEvents(req.body?.events, [...defaultEvents]);
    if (!eventsCheck.ok) {
      return res.status(400).json({ success: false, error: eventsCheck.error });
    }

    const userRes = await query('SELECT id, name, email FROM users WHERE id = $1', [targetUserId]);
    if (userRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: '目标账号不存在' });
    }
    if (targetType === 'personal_bot' && !targetBotHandle) {
      targetBotHandle = personalBotHandleForName(userRes.rows[0].name || userRes.rows[0].email || 'member');
    }
    if (targetType === 'user') {
      targetBotHandle = null;
    }

    let projectName: string | null = null;
    if (projectId) {
      const projRes = await query('SELECT id, name FROM projects WHERE id = $1', [projectId]);
      if (projRes.rows.length === 0) {
        return res.status(404).json({ success: false, error: '项目组不存在' });
      }
      projectName = String(projRes.rows[0].name || '');
    }

    const secretEnc = secretRaw ? encryptWebhookSecret(secretRaw) : null;
    const secretMask = secretRaw ? buildSecretMask(secretRaw) : null;
    const inserted = await query(
      `INSERT INTO outgoing_webhooks (
         name, target_type, target_user_id, target_bot_handle, project_id, url, secret_enc, secret_mask, events, enabled, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING *`,
      [
        name,
        targetType,
        targetUserId,
        targetBotHandle,
        projectId,
        urlCheck.url,
        secretEnc,
        secretMask,
        eventsCheck.events,
        enabled,
        actor.userId
      ]
    );
    const row = {
      ...inserted.rows[0],
      target_user_name: userRes.rows[0].name,
      target_user_email: userRes.rows[0].email,
      project_name: projectName
    };
    res.setHeader('Cache-Control', 'no-store');
    return res.status(201).json({ success: true, data: mapOutgoingWebhookRow(row) });
  } catch (error) {
    console.error('管理员创建 Outgoing Webhook 失败:', error);
    return res.status(500).json({ success: false, error: '创建 Webhook 失败' });
  }
});

// PUT /api/admin/webhooks/:webhookId
router.put('/webhooks/:webhookId', async (req, res) => {
  try {
    const webhookId = String(req.params.webhookId || '').trim();
    if (!isUuid(webhookId)) {
      return res.status(400).json({ success: false, error: 'Webhook ID 无效' });
    }

    const sets: string[] = [];
    const params: any[] = [];

    if (req.body?.name !== undefined) {
      params.push(typeof req.body.name === 'string' ? req.body.name.trim().slice(0, 120) : '');
      sets.push(`name = $${params.length}`);
    }
    if (req.body?.targetType !== undefined || req.body?.target_type !== undefined) {
      const ttCheck = normalizeWebhookTargetType(req.body?.targetType ?? req.body?.target_type);
      if (!ttCheck.ok) {
        return res.status(400).json({ success: false, error: ttCheck.error });
      }
      params.push(ttCheck.targetType);
      sets.push(`target_type = $${params.length}`);
      if (ttCheck.targetType === 'user') {
        params.push(null);
        sets.push(`target_bot_handle = $${params.length}`);
      }
    }
    const rawTarget = req.body?.targetUserId ?? req.body?.target_user_id;
    if (rawTarget !== undefined) {
      const targetUserId = String(rawTarget || '').trim();
      if (!isUuid(targetUserId)) {
        return res.status(400).json({ success: false, error: '请选择有效的目标账号' });
      }
      const userRes = await query('SELECT id FROM users WHERE id = $1', [targetUserId]);
      if (userRes.rows.length === 0) {
        return res.status(404).json({ success: false, error: '目标账号不存在' });
      }
      params.push(targetUserId);
      sets.push(`target_user_id = $${params.length}`);
    }
    if (req.body?.targetBotHandle !== undefined || req.body?.target_bot_handle !== undefined) {
      const handleRaw = req.body?.targetBotHandle ?? req.body?.target_bot_handle;
      const handleVal = typeof handleRaw === 'string' && handleRaw.trim() ? handleRaw.trim().slice(0, 128) : null;
      params.push(handleVal);
      sets.push(`target_bot_handle = $${params.length}`);
    }
    if ('projectId' in (req.body || {}) || 'project_id' in (req.body || {})) {
      const rawProj = req.body?.projectId ?? req.body?.project_id;
      const projectId =
        rawProj === undefined || rawProj === null || String(rawProj).trim() === ''
          ? null
          : String(rawProj).trim();
      if (projectId !== null) {
        if (!isUuid(projectId)) {
          return res.status(400).json({ success: false, error: '项目组 ID 无效' });
        }
        const projRes = await query('SELECT id FROM projects WHERE id = $1', [projectId]);
        if (projRes.rows.length === 0) {
          return res.status(404).json({ success: false, error: '项目组不存在' });
        }
      }
      params.push(projectId);
      sets.push(`project_id = $${params.length}`);
    }
    if (req.body?.url !== undefined) {
      const urlCheck = validateWebhookUrl(req.body.url);
      if (!urlCheck.ok) {
        return res.status(400).json({ success: false, error: urlCheck.error });
      }
      params.push(urlCheck.url);
      sets.push(`url = $${params.length}`);
    }
    if (req.body?.events !== undefined) {
      const eventsCheck = normalizeWebhookEvents(req.body.events);
      if (!eventsCheck.ok) {
        return res.status(400).json({ success: false, error: eventsCheck.error });
      }
      params.push(eventsCheck.events);
      sets.push(`events = $${params.length}`);
    }
    if (req.body?.enabled !== undefined) {
      params.push(Boolean(req.body.enabled));
      sets.push(`enabled = $${params.length}`);
    }
    if (req.body?.clearSecret === true) {
      params.push(null);
      sets.push(`secret_enc = $${params.length}`);
      params.push(null);
      sets.push(`secret_mask = $${params.length}`);
    } else if (typeof req.body?.secret === 'string' && req.body.secret.trim()) {
      const secretVal = req.body.secret.trim();
      params.push(encryptWebhookSecret(secretVal));
      sets.push(`secret_enc = $${params.length}`);
      params.push(buildSecretMask(secretVal));
      sets.push(`secret_mask = $${params.length}`);
    }

    if (sets.length === 0) {
      return res.status(400).json({ success: false, error: '没有可更新的字段' });
    }
    sets.push('updated_at = CURRENT_TIMESTAMP');
    params.push(webhookId);

    const updated = await query(
      `UPDATE outgoing_webhooks SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
      params
    );
    if (updated.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Webhook 不存在' });
    }
    const detail = await query(
      `SELECT w.*, u.name AS target_user_name, u.email AS target_user_email, p.name AS project_name
       FROM outgoing_webhooks w
       LEFT JOIN users u ON u.id = w.target_user_id
       LEFT JOIN projects p ON p.id = w.project_id
       WHERE w.id = $1`,
      [webhookId]
    );
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ success: true, data: mapOutgoingWebhookRow(detail.rows[0] || updated.rows[0]) });
  } catch (error) {
    console.error('管理员更新 Outgoing Webhook 失败:', error);
    return res.status(500).json({ success: false, error: '更新 Webhook 失败' });
  }
});

// DELETE /api/admin/webhooks/:webhookId
router.delete('/webhooks/:webhookId', async (req, res) => {
  try {
    const webhookId = String(req.params.webhookId || '').trim();
    if (!isUuid(webhookId)) {
      return res.status(400).json({ success: false, error: 'Webhook ID 无效' });
    }
    const deleted = await query('DELETE FROM outgoing_webhooks WHERE id = $1 RETURNING id', [webhookId]);
    if (deleted.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Webhook 不存在' });
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ success: true, data: { id: webhookId } });
  } catch (error) {
    console.error('管理员删除 Outgoing Webhook 失败:', error);
    return res.status(500).json({ success: false, error: '删除 Webhook 失败' });
  }
});

// POST /api/admin/webhooks/:webhookId/test
router.post('/webhooks/:webhookId/test', async (req, res) => {
  try {
    const actor = (req as any).adminActor as AdminActor;
    const webhookId = String(req.params.webhookId || '').trim();
    if (!isUuid(webhookId)) {
      return res.status(400).json({ success: false, error: 'Webhook ID 无效' });
    }
    const found = await query('SELECT * FROM outgoing_webhooks WHERE id = $1', [webhookId]);
    if (found.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Webhook 不存在' });
    }
    const result = await sendTestOutgoingWebhook(found.rows[0], actor.userId);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ success: true, data: result });
  } catch (error) {
    console.error('测试 Outgoing Webhook 推送失败:', error);
    return res.status(500).json({ success: false, error: '测试推送失败' });
  }
});


// GET /api/admin/mcp-events — ChatGPT Dot / Remote MCP Events 状态与订阅列表（绝不返回密钥或 Token）
router.get('/mcp-events', async (req, res) => {
  try {
    const baseUrl = await resolvePublicBaseUrl(req);
    const isHttps = baseUrl.startsWith('https://');
    const [subsRes, deliveriesRes, tokenCountRes] = await Promise.all([
      query(
        `SELECT s.subscription_id, s.principal_id, s.team_id, s.project_id, s.bot_id,
                s.channel_id, s.event_name, s.callback_url, s.refresh_before, s.expires_at,
                s.enabled, s.last_status, s.last_error, s.last_delivered_at, s.created_at, s.updated_at,
                u.name AS user_name, u.email AS user_email,
                p.name AS project_name,
                b.display_name AS bot_display_name, b.handle AS bot_handle
         FROM mcp_event_subscriptions s
         LEFT JOIN users u ON u.id = s.principal_id
         LEFT JOIN projects p ON p.id = s.project_id
         LEFT JOIN project_agent_seats b ON b.id = s.bot_id
         ORDER BY s.updated_at DESC
         LIMIT 200`
      ).catch(() => ({ rows: [] })),
      query(
        `SELECT d.id, d.event_id, d.subscription_id, d.event_name, d.project_id, d.bot_id,
                d.status, d.attempt_count, d.last_http_status, d.last_error,
                d.delivered_at, d.created_at
         FROM mcp_event_deliveries d
         ORDER BY d.created_at DESC
         LIMIT 50`
      ).catch(() => ({ rows: [] })),
      query(
        `SELECT COUNT(*)::int AS active_tokens
         FROM mcp_oauth_tokens
         WHERE revoked_at IS NULL AND expires_at > CURRENT_TIMESTAMP`
      ).catch(() => ({ rows: [{ active_tokens: 0 }] }))
    ]);

    const subscriptions = (subsRes.rows || []).map((r: any) => {
      let callbackHost = '';
      try {
        callbackHost = new URL(String(r.callback_url)).host;
      } catch {
        callbackHost = String(r.callback_url || '');
      }
      return {
        subscriptionId: String(r.subscription_id),
        principalId: String(r.principal_id),
        userName: r.user_name ? String(r.user_name) : null,
        userEmail: r.user_email ? String(r.user_email) : null,
        projectId: String(r.project_id),
        projectName: r.project_name ? String(r.project_name) : null,
        botId: String(r.bot_id),
        botHandle: r.bot_handle ? String(r.bot_handle) : null,
        botDisplayName: r.bot_display_name ? String(r.bot_display_name) : null,
        channelId: r.channel_id ? String(r.channel_id) : null,
        eventName: String(r.event_name),
        callbackHost,
        enabled: Boolean(r.enabled),
        refreshBefore: r.refresh_before ? new Date(r.refresh_before).toISOString() : null,
        expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
        lastStatus: r.last_status !== null && r.last_status !== undefined ? Number(r.last_status) : null,
        lastError: r.last_error ? String(r.last_error) : null,
        lastDeliveredAt: r.last_delivered_at ? new Date(r.last_delivered_at).toISOString() : null,
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : null
      };
    });

    const recentDeliveries = (deliveriesRes.rows || []).map((d: any) => ({
      id: String(d.id),
      eventId: String(d.event_id),
      subscriptionId: String(d.subscription_id),
      eventName: String(d.event_name),
      projectId: String(d.project_id),
      botId: String(d.bot_id),
      status: String(d.status),
      attemptCount: Number(d.attempt_count || 0),
      lastHttpStatus: d.last_http_status !== null && d.last_http_status !== undefined ? Number(d.last_http_status) : null,
      lastError: d.last_error ? String(d.last_error) : null,
      deliveredAt: d.delivered_at ? new Date(d.delivered_at).toISOString() : null,
      createdAt: d.created_at ? new Date(d.created_at).toISOString() : null
    }));

    return res.json({
      success: true,
      data: {
        mcpUrl: isHttps ? `${baseUrl}/mcp` : null,
        baseUrl,
        isHttps,
        protectedResourceMetadataUrl: `${baseUrl}/.well-known/oauth-protected-resource`,
        oauthAuthorizationServerUrl: `${baseUrl}/.well-known/oauth-authorization-server`,
        activeOAuthTokens: Number(tokenCountRes.rows?.[0]?.active_tokens || 0),
        subscriptions,
        recentDeliveries
      }
    });
  } catch (err) {
    console.error('获取 MCP Events 状态失败:', err);
    return res.status(500).json({ success: false, error: '获取 MCP Events 状态失败' });
  }
});

// POST /api/admin/mcp-events/subscriptions/:subscriptionId/revoke — 管理员一键撤销订阅
router.post('/mcp-events/subscriptions/:subscriptionId/revoke', async (req, res) => {
  try {
    const subscriptionId = String(req.params.subscriptionId || '').trim();
    if (!subscriptionId) {
      return res.status(400).json({ success: false, error: '订阅 ID 不能为空' });
    }
    const revoked = await revokeMcpEventSubscription(subscriptionId, { reason: 'revoked_by_admin' });
    if (!revoked) {
      return res.status(404).json({ success: false, error: '未找到对应订阅' });
    }
    return res.json({ success: true, data: { subscriptionId, revoked: true } });
  } catch (err) {
    console.error('撤销 MCP Events 订阅失败:', err);
    return res.status(500).json({ success: false, error: '撤销订阅失败' });
  }
});

export default router;
