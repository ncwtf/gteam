import { Router, Request, Response, NextFunction } from 'express';
import bcrypt from 'bcryptjs';
import { randomInt } from 'crypto';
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
import { disconnectUser, getOnlineWebSocketCount } from '../websocket';
import { authenticateToken, isAgentScopedToken } from './auth';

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

    const users = usersRes.rows.map((row: any) => {
      const kind = String(row.kind || 'human').toLowerCase();
      const isOwner = Boolean(row.is_owner);
      const isAdmin = Boolean(row.is_admin);
      const isSelf = String(row.id) === actor.userId;
      const canResetPassword =
        kind === 'human' && (!isOwner || isSelf || actor.isSystemAdminEmail);
      return {
        id: String(row.id),
        email: String(row.email || ''),
        name: String(row.name || ''),
        kind,
        isOwner,
        isAdmin,
        canResetPassword,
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

export default router;
