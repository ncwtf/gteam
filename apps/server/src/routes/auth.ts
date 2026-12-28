import { syncUserPersonalBotName } from '../personalBots';
import { broadcastUserUpdated } from '../userEvents';
import { Router } from 'express';
import multer from 'multer';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { randomBytes, randomUUID } from 'crypto';
import { query, getClient } from '../db';
import { MemberRole, WSEventType } from '@gteam/shared';
import { mapInvite, mapTeam, mapUser } from '../serialize';
import { asString, field, isUuid } from '../http';
import { getJwtSecret } from '../config';
import { createRateLimiter } from '../middleware/rateLimit';
import { isTokenRevoked, revokeToken } from '../tokenRevocation';
import { broadcastEvent, disconnectByToken, disconnectUser } from '../websocket';
import {
  FORGOT_PASSWORD_COOLDOWN_SECONDS,
  MAX_RESET_CODE_ATTEMPTS,
  checkForgotPasswordRateLimit,
  checkResetPasswordRateLimit,
  clientIp,
  generateResetCode,
  hashResetCode,
  isTokenInvalidatedByPasswordChange,
  normalizeEmail,
  resetCodeMatches
} from '../passwordReset';
import {getEffectiveSmtpConfig, getGeneralSettings, getPublicSettings } from '../settings';
import { MailerError, isValidEmailAddress, sendPasswordResetCodeEmail } from '../mailer';
import {
  MAX_AVATAR_BYTES,
  normalizeDisplayName,
  openAvatarStream,
  removeAvatarFile,
  saveAvatarFile,
  statAvatarFile
} from '../avatars';
import { detectChatImageType } from '../chatAttachments';

const router = Router();

const loginRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  keyPrefix: 'auth:login',
  message: '登录尝试过于频繁，请稍后再试'
});

const registerRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyPrefix: 'auth:register',
  message: '注册请求过于频繁，请稍后再试'
});

const joinInviteRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15,
  keyPrefix: 'auth:join-invite',
  message: '加入邀请尝试过于频繁，请稍后再试'
});
const JWT_EXPIRES_IN: string = process.env.JWT_EXPIRES_IN || '7d';
const WORK_ROLES = new Set<string>(Object.values(MemberRole));

async function resolveAllowedWorkRoles(teamId: string): Promise<Set<string>> {
  try {
    const custom = await query(
      `SELECT name FROM team_work_roles WHERE team_id = $1 ORDER BY sort_order ASC, name ASC`,
      [teamId]
    );
    if (custom.rows.length > 0) {
      return new Set(custom.rows.map((row: any) => String(row.name)));
    }
  } catch {
    // 表尚未迁移或测试未模拟时，退回内置角色
  }
  return new Set(WORK_ROLES);
}


export function signUserToken(user: { id: string; email: string }): string {
  return jwt.sign(
    { userId: user.id, email: user.email },
    getJwtSecret(),
    { expiresIn: JWT_EXPIRES_IN, jwtid: randomUUID() } as jwt.SignOptions
  );
}

/** AI MCP 令牌：仅管理员签发；默认比人类令牌更短；权限用允许名单，不是拒绝名单。 */
export const AGENT_JWT_EXPIRES_IN: string = process.env.AGENT_JWT_EXPIRES_IN || '12h';
export const AGENT_TOKEN_TYPE = 'agent_mcp';
export const AGENT_TOKEN_SCOPES = ['docs', 'activity'] as const;
export type AgentTokenScope = (typeof AGENT_TOKEN_SCOPES)[number];

const UUID_RE = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';

/** 允许名单：只放行文档搜/读/写，以及上报自己的代理动态。 */
const AGENT_TOKEN_ALLOWLIST: Array<{ methods: string[]; pattern: RegExp; scope: AgentTokenScope }> = [
  { methods: ['GET'], pattern: new RegExp(`^/api/projects/${UUID_RE}/docs/?$`), scope: 'docs' },
  { methods: ['GET', 'POST'], pattern: new RegExp('^/api/docs/?$'), scope: 'docs' },
  { methods: ['GET', 'PATCH'], pattern: new RegExp(`^/api/docs/${UUID_RE}/?$`), scope: 'docs' },
  { methods: ['GET'], pattern: new RegExp('^/api/documents/?$'), scope: 'docs' },
  { methods: ['POST'], pattern: new RegExp('^/api/documents/?$'), scope: 'docs' },
  { methods: ['GET', 'PUT'], pattern: new RegExp(`^/api/documents/${UUID_RE}/?$`), scope: 'docs' },
  { methods: ['GET'], pattern: new RegExp(`^/api/documents/${UUID_RE}/content/?$`), scope: 'docs' },
  { methods: ['POST'], pattern: new RegExp('^/api/agents/activity/?$'), scope: 'activity' }
];

export function signAgentToken(
  user: { id: string; email: string },
  options: { issuedBy: string }
): string {
  return jwt.sign(
    {
      userId: user.id,
      email: user.email,
      kind: 'agent',
      tokenType: AGENT_TOKEN_TYPE,
      scopes: [...AGENT_TOKEN_SCOPES],
      issuedBy: options.issuedBy
    },
    getJwtSecret(),
    { expiresIn: AGENT_JWT_EXPIRES_IN, jwtid: randomUUID() } as jwt.SignOptions
  );
}

export function isAgentScopedToken(payload: any): boolean {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.tokenType === AGENT_TOKEN_TYPE) return true;
  return payload.kind === 'agent' && Array.isArray(payload.scopes);
}

export function agentTokenAllows(
  method: string,
  originalUrl: string,
  scopes: unknown
): boolean {
  const scopeSet = new Set(
    (Array.isArray(scopes) ? scopes : [])
      .map((item) => String(item))
      .filter(Boolean)
  );
  if (scopeSet.size === 0) return false;
  const path = String(originalUrl || '').split('?')[0];
  const verb = String(method || '').toUpperCase();
  for (const rule of AGENT_TOKEN_ALLOWLIST) {
    if (!rule.methods.includes(verb)) continue;
    if (!scopeSet.has(rule.scope)) continue;
    if (rule.pattern.test(path)) return true;
  }
  return false;
}

function bearerToken(req: any): string | undefined {
  const authHeader = req.headers?.['authorization'];
  return authHeader && String(authHeader).split(' ')[1];
}

// 服务器初始化状态：全新服务器（还没有任何用户）需要先创建团队
router.get('/setup-status', async (_req, res) => {
  try {
    const r = await query('SELECT COUNT(*)::int AS n FROM users');
    res.json({ success: true, data: { needsSetup: r.rows[0].n === 0 } });
  } catch (error) {
    console.error('获取初始化状态错误:', error);
    res.status(500).json({ success: false, error: '获取初始化状态失败' });
  }
});

// 首次初始化：仅在没有任何用户时可用，创建第一个管理员和团队
router.post('/setup', async (req, res) => {
  const { teamName, email, password, name } = req.body || {};
  if (!teamName || !email || !password) {
    return res.status(400).json({ success: false, error: '缺少团队名、邮箱或密码' });
  }
  if (String(password).length < 8) {
    return res.status(400).json({ success: false, error: '密码至少 8 位' });
  }
  const client = await getClient();
  try {
    await client.query('BEGIN');
    // 加锁避免并发初始化
    await client.query('LOCK TABLE users IN EXCLUSIVE MODE');
    const count = await client.query('SELECT COUNT(*)::int AS n FROM users');
    if (count.rows[0].n > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, error: '服务器已初始化，请登录或使用邀请码加入' });
    }
    const passwordHash = await bcrypt.hash(password, 10);
    const userResult = await client.query(
      'INSERT INTO users (email, password_hash, name) VALUES ($1, $2, $3) RETURNING id, email, name, created_at',
      [email, passwordHash, name || String(email).split('@')[0]]
    );
    const user = userResult.rows[0];
    const teamResult = await client.query('INSERT INTO teams (name) VALUES ($1) RETURNING id, name', [teamName]);
    const team = teamResult.rows[0];
    await client.query(
      'INSERT INTO team_members (team_id, user_id, role, is_admin, is_owner) VALUES ($1, $2, $3, $4, TRUE)',
      [team.id, user.id, '管理员', true]
    );
    await client.query('COMMIT');

    const token = signUserToken(user);
    res.json({
      success: true,
      data: { user: mapUser(user), token, teamName: team.name, teamId: team.id, isAdmin: true }
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('初始化错误:', error);
    res.status(500).json({ success: false, error: '初始化失败' });
  } finally {
    client.release();
  }
});

// 注册
router.post('/register', registerRateLimiter, async (req, res) => {
  try {
    const { email, password, name } = req.body;

    if (!email || !password || !name) {
      return res.status(400).json({ success: false, error: '缺少必要字段' });
    }
    if (String(password).length < 8) {
      return res.status(400).json({ success: false, error: '密码至少 8 位' });
    }

    // 已有用户后，遵循系统设置 allowPublicRegistration（默认关闭，需邀请码加入）
    const anyUser = await query('SELECT 1 FROM users LIMIT 1');
    if (anyUser.rows.length > 0) {
      const general = await getGeneralSettings();
      if (!general.allowPublicRegistration) {
        return res.status(403).json({ success: false, error: '请使用邀请码加入团队' });
      }
    }

    // 检查用户是否已存在（大小写不敏感）
    const existing = await query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [String(email).trim()]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ success: false, error: '用户已存在' });
    }

    // 哈希密码
    const passwordHash = await bcrypt.hash(password, 10);

    // 创建用户
    const result = await query(
      'INSERT INTO users (email, password_hash, name) VALUES ($1, $2, $3) RETURNING id, email, name, created_at',
      [email, passwordHash, name]
    );

    const user = result.rows[0];

    // 生成 JWT
    const token = signUserToken(user);

    res.json({
      success: true,
      data: { user: mapUser(user), token }
    });
  } catch (error) {
    console.error('注册错误:', error);
    res.status(500).json({ success: false, error: '注册失败' });
  }
});

// 登录
interface UserTeamSummary {
  teamId: string;
  teamName: string;
  role: string | null;
  isAdmin: boolean;
}

async function loadUserTeamSummaries(userId: string): Promise<UserTeamSummary[]> {
  try {
    const res = await query(
      `SELECT tm.team_id, t.name AS team_name, tm.role, tm.is_admin
       FROM team_members tm
       JOIN teams t ON t.id = tm.team_id
       WHERE tm.user_id = $1
       ORDER BY t.created_at ASC, tm.team_id ASC`,
      [userId]
    );
    return (res?.rows || []).map((row: any) => ({
      teamId: String(row.team_id ?? row.teamId ?? ''),
      teamName: String(row.team_name ?? row.teamName ?? ''),
      role: row.role ?? null,
      isAdmin: Boolean(row.is_admin ?? row.isAdmin)
    })).filter((item: UserTeamSummary) => item.teamId);
  } catch {
    return [];
  }
}

router.post('/login', loginRateLimiter, async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ success: false, error: '缺少邮箱或密码' });
    }

    // 查找用户（大小写不敏感，与忘记/重置密码保持一致）
    const result = await query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [String(email).trim()]);
    if (result.rows.length === 0) {
      return res.status(401).json({ success: false, error: '邮箱或密码错误' });
    }

    const user = result.rows[0];

    // 验证密码
    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) {
      return res.status(401).json({ success: false, error: '邮箱或密码错误' });
    }
    const kind = String(user.kind || 'human').toLowerCase();
    if (kind === 'agent' || kind === 'ai' || kind === 'bot') {
      return res.status(401).json({ success: false, error: 'AI 成员不能用密码登录' });
    }

    // 生成 JWT
    const token = signUserToken(user);

    const teams = await loadUserTeamSummaries(String(user.id));
    const isAdmin = teams.some((t) => t.isAdmin);
    res.json({
      success: true,
      data: {
        user: { ...mapUser(user), teams, isAdmin },
        teams,
        isAdmin,
        token
      }
    });
  } catch (error) {
    console.error('登录错误:', error);
    res.status(500).json({ success: false, error: '登录失败' });
  }
});

const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_AVATAR_BYTES, files: 1 }
});

function parseAvatarUpload(req: any, res: any, next: any) {
  avatarUpload.fields([
    { name: 'avatar', maxCount: 1 },
    { name: 'file', maxCount: 1 }
  ])(req, res, (err: any) => {
    if (err) {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          success: false,
          error: '头像文件不能超过 5MB',
          code: 'AVATAR_TOO_LARGE'
        });
      }
      return res.status(400).json({ success: false, error: '上传头像内容无效' });
    }
    next();
  });
}

// 验证 token
router.get('/me', authenticateToken, async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const result = await query(
      'SELECT id, email, name, created_at, avatar_storage_key, avatar_updated_at FROM users WHERE id = $1',
      [userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: '用户不存在' });
    }

    const teams = await loadUserTeamSummaries(String(userId));
    const isAdmin = teams.some((t) => t.isAdmin);
    res.json({ success: true, data: { ...mapUser(result.rows[0]), teams, isAdmin } });
  } catch (error) {
    console.error('获取用户信息错误:', error);
    res.status(500).json({ success: false, error: '获取用户信息失败' });
  }
});

async function handleUpdateMe(req: any, res: any) {
  try {
    const userId = String(req.user.userId);
    const normalized = normalizeDisplayName(field(req.body, 'name', 'displayName', 'display_name'));
    if (!normalized.ok) {
      return res.status(400).json({ success: false, error: normalized.error });
    }
    let previousName = '';
    try {
      const prev = await query('SELECT name FROM users WHERE id = $1', [userId]);
      previousName = String(prev?.rows?.[0]?.name || '');
    } catch {
      previousName = '';
    }
    const updated = await query(
      `UPDATE users
       SET name = $1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2
       RETURNING id, email, name, created_at, avatar_storage_key, avatar_updated_at`,
      [normalized.name, userId]
    );
    if (updated.rows.length === 0) {
      return res.status(404).json({ success: false, error: '用户不存在' });
    }
    if (previousName && previousName !== normalized.name) {
      await syncUserPersonalBotName(userId, previousName, normalized.name);
    }
    await broadcastUserUpdated(userId, 'profile');
    return res.json({ success: true, data: mapUser(updated.rows[0]) });
  } catch (error) {
    console.error('更新个人资料错误:', error);
    return res.status(500).json({ success: false, error: '更新个人资料失败' });
  }
}

// 修改当前登录用户昵称
router.put('/me', authenticateToken, handleUpdateMe);
router.patch('/me', authenticateToken, handleUpdateMe);

// 上传 / 替换当前登录用户头像（支持 PNG/JPEG/GIF/WebP，最大 5MB）
router.post('/me/avatar', authenticateToken, parseAvatarUpload, async (req: any, res: any) => {
  let newStorageKey: string | null = null;
  try {
    const userId = String(req.user.userId);
    const files = (req.files || {}) as Record<string, Array<{ buffer?: Buffer; size?: number }>>;
    const file = files.avatar?.[0] ?? files.file?.[0];
    if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
      return res.status(400).json({ success: false, error: '缺少头像图片文件' });
    }
    if (file.buffer.length > MAX_AVATAR_BYTES) {
      return res.status(413).json({
        success: false,
        error: '头像文件不能超过 5MB',
        code: 'AVATAR_TOO_LARGE'
      });
    }
    const detected = detectChatImageType(file.buffer);
    if (!detected) {
      return res.status(400).json({
        success: false,
        error: '仅支持 PNG、JPEG、GIF、WebP 格式图片',
        code: 'UNSUPPORTED_AVATAR_TYPE'
      });
    }

    const existing = await query(
      'SELECT id, avatar_storage_key FROM users WHERE id = $1',
      [userId]
    );
    if (existing.rows.length === 0) {
      return res.status(404).json({ success: false, error: '用户不存在' });
    }
    const previousKey = existing.rows[0].avatar_storage_key as string | null | undefined;

    newStorageKey = `${randomUUID()}${detected.ext}`;
    await saveAvatarFile(newStorageKey, file.buffer);

    const updated = await query(
      `UPDATE users
       SET avatar_storage_key = $1,
           avatar_mime_type = $2,
           avatar_updated_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $3
       RETURNING id, email, name, created_at, avatar_storage_key, avatar_updated_at`,
      [newStorageKey, detected.mimeType, userId]
    );
    if (updated.rows.length === 0) {
      await removeAvatarFile(newStorageKey);
      return res.status(404).json({ success: false, error: '用户不存在' });
    }
    if (previousKey && previousKey !== newStorageKey) {
      await removeAvatarFile(previousKey);
    }
    await broadcastUserUpdated(userId, 'avatar');
    return res.json({ success: true, data: mapUser(updated.rows[0]) });
  } catch (error) {
    if (newStorageKey) {
      await removeAvatarFile(newStorageKey);
    }
    console.error('上传头像错误:', error);
    return res.status(500).json({ success: false, error: '上传头像失败' });
  }
});

// 清除当前登录用户头像
router.delete('/me/avatar', authenticateToken, async (req: any, res: any) => {
  try {
    const userId = String(req.user.userId);
    const existing = await query(
      'SELECT id, avatar_storage_key FROM users WHERE id = $1',
      [userId]
    );
    if (existing.rows.length === 0) {
      return res.status(404).json({ success: false, error: '用户不存在' });
    }
    const previousKey = existing.rows[0].avatar_storage_key as string | null | undefined;
    const updated = await query(
      `UPDATE users
       SET avatar_storage_key = NULL,
           avatar_mime_type = NULL,
           avatar_updated_at = NULL,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1
       RETURNING id, email, name, created_at, avatar_storage_key, avatar_updated_at`,
      [userId]
    );
    if (previousKey) {
      await removeAvatarFile(previousKey);
      await broadcastUserUpdated(userId, 'avatar');
    }
    return res.json({ success: true, data: mapUser(updated.rows[0]) });
  } catch (error) {
    console.error('清除头像错误:', error);
    return res.status(500).json({ success: false, error: '清除头像失败' });
  }
});

// 读取指定用户头像（仅本人或同团队成员可读取）
router.get('/users/:userId/avatar', authenticateToken, async (req: any, res: any) => {
  try {
    const viewerId = String(req.user.userId);
    const targetUserId = String(req.params.userId || '');
    if (!isUuid(targetUserId)) {
      return res.status(400).json({ success: false, error: '用户 ID 无效' });
    }
    if (viewerId !== targetUserId) {
      const sharedTeam = await query(
        `SELECT 1
         FROM team_members a
         JOIN team_members b ON a.team_id = b.team_id
         WHERE a.user_id = $1 AND b.user_id = $2
         LIMIT 1`,
        [viewerId, targetUserId]
      );
      if (sharedTeam.rows.length === 0) {
        return res.status(403).json({ success: false, error: '无权访问该用户头像' });
      }
    }

    const result = await query(
      'SELECT avatar_storage_key, avatar_mime_type FROM users WHERE id = $1',
      [targetUserId]
    );
    const row = result.rows?.[0];
    if (!row || !row.avatar_storage_key) {
      return res.status(404).json({ success: false, error: '用户未设置头像' });
    }
    const fileInfo = await statAvatarFile(String(row.avatar_storage_key));
    if (!fileInfo) {
      return res.status(404).json({ success: false, error: '头像文件不存在' });
    }

    const mimeType = String(row.avatar_mime_type || 'application/octet-stream');
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Length', String(fileInfo.size));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', 'sandbox');
    res.setHeader('Cache-Control', 'private, max-age=86400');

    const stream = openAvatarStream(fileInfo.absolute);
    stream.on('error', () => {
      if (!res.headersSent) {
        res.status(404).json({ success: false, error: '头像文件不存在' });
      } else {
        res.destroy();
      }
    });
    stream.pipe(res);
  } catch (error) {
    console.error('获取用户头像错误:', error);
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: '获取用户头像失败' });
    } else {
      res.destroy();
    }
  }
});

export async function resolveInviteServerUrl(req: any): Promise<string> {
  try {
    const settings = await getPublicSettings();
    const configured = settings?.general?.publicBaseUrl?.trim();
    if (configured) return configured.replace(/\/+$/, '');
  } catch {
    // 测试环境或配置表未初始化时回退环境变量
  }
  const envUrl = (process.env.SERVER_URL || '').trim();
  if (envUrl) return envUrl.replace(/\/+$/, '');
  const host = typeof req?.get === 'function' ? req.get('host') : '';
  if (host) {
    const proto = req.protocol === 'https' ? 'https' : 'http';
    return `${proto}://${host}`;
  }
  return 'http://localhost:3000';
}

export function buildInvitePayload(row: any, serverUrl: string, teamName?: string, createdByName?: string | null) {
  const mapped = mapInvite(row);
  const now = Date.now();
  const isExpired = Boolean(mapped.expiresAt && new Date(mapped.expiresAt).getTime() <= now);
  const isExhausted = Boolean(mapped.maxUses !== null && mapped.currentUses >= mapped.maxUses);
  return {
    ...mapped,
    teamName: teamName ?? row.team_name ?? 'Team',
    createdByName: createdByName ?? row.created_by_name ?? null,
    inviteUrl: `gteam://join?server=${encodeURIComponent(serverUrl)}&invite=${mapped.code}`,
    isExpired,
    isExhausted,
    isActive: !isExpired && !isExhausted
  };
}

// 创建邀请码
router.post('/create-invite', authenticateToken, async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const { teamId, expiresInDays, maxUses } = req.body;

    if (!teamId) {
      return res.status(400).json({ success: false, error: '缺少 teamId' });
    }

    // 检查是否是团队管理员
    const adminCheck = await query(
      'SELECT is_admin FROM team_members WHERE team_id = $1 AND user_id = $2',
      [teamId, userId]
    );

    if (adminCheck.rows.length === 0 || !adminCheck.rows[0].is_admin) {
      return res.status(403).json({ success: false, error: '需要管理员权限' });
    }

    let parsedDays: number | null = null;
    if (expiresInDays !== undefined && expiresInDays !== null && expiresInDays !== '') {
      const n = Number(expiresInDays);
      if (!Number.isFinite(n) || n <= 0 || n > 3650) {
        return res.status(400).json({ success: false, error: '有效期天数需为 1 至 3650 的正数' });
      }
      parsedDays = n;
    }

    let parsedMaxUses: number | null = null;
    if (maxUses !== undefined && maxUses !== null && maxUses !== '') {
      const n = Number(maxUses);
      if (!Number.isInteger(n) || n <= 0 || n > 100000) {
        return res.status(400).json({ success: false, error: '最大使用次数需为正整数' });
      }
      parsedMaxUses = n;
    }

    // 生成邀请码
    const code = randomBytes(16).toString('hex');
    const expiresAt = parsedDays
      ? new Date(Date.now() + parsedDays * 24 * 60 * 60 * 1000)
      : null;

    const result = await query(
      'INSERT INTO invites (team_id, code, created_by, expires_at, max_uses) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [teamId, code, userId, expiresAt, parsedMaxUses]
    );

    const invite = result.rows[0];

    // 获取团队信息
    const teamResult = await query('SELECT name FROM teams WHERE id = $1', [teamId]);
    const teamName = teamResult.rows[0]?.name || 'Team';

    const serverUrl = await resolveInviteServerUrl(req);

    res.json({
      success: true,
      data: buildInvitePayload(invite, serverUrl, teamName)
    });
  } catch (error) {
    console.error('创建邀请码错误:', error);
    res.status(500).json({ success: false, error: '创建邀请码失败' });
  }
});

// 列出团队邀请码（仅团队管理员）
router.get('/invites', authenticateToken, async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const teamId = typeof req.query.teamId === 'string' ? req.query.teamId.trim() : '';
    if (!teamId || !isUuid(teamId)) {
      return res.status(400).json({ success: false, error: '缺少有效的 teamId' });
    }

    const adminCheck = await query(
      'SELECT is_admin FROM team_members WHERE team_id = $1 AND user_id = $2',
      [teamId, userId]
    );
    if (adminCheck.rows.length === 0 || !adminCheck.rows[0].is_admin) {
      return res.status(403).json({ success: false, error: '需要管理员权限' });
    }

    const result = await query(
      `SELECT i.*, t.name AS team_name, u.name AS created_by_name
       FROM invites i
       LEFT JOIN teams t ON t.id = i.team_id
       LEFT JOIN users u ON u.id = i.created_by
       WHERE i.team_id = $1
       ORDER BY i.created_at DESC`,
      [teamId]
    );

    const serverUrl = await resolveInviteServerUrl(req);
    res.json({
      success: true,
      data: result.rows.map((row: any) => buildInvitePayload(row, serverUrl))
    });
  } catch (error) {
    console.error('获取邀请码列表错误:', error);
    res.status(500).json({ success: false, error: '获取邀请码列表失败' });
  }
});

// 撤销邀请码（仅团队管理员）
router.delete('/invites/:inviteId', authenticateToken, async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const inviteId = String(req.params.inviteId || '').trim();
    if (!isUuid(inviteId)) {
      return res.status(400).json({ success: false, error: '邀请 ID 无效' });
    }

    const existing = await query('SELECT id, team_id FROM invites WHERE id = $1', [inviteId]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ success: false, error: '邀请码不存在' });
    }

    const teamId = existing.rows[0].team_id;
    const adminCheck = await query(
      'SELECT is_admin FROM team_members WHERE team_id = $1 AND user_id = $2',
      [teamId, userId]
    );
    if (adminCheck.rows.length === 0 || !adminCheck.rows[0].is_admin) {
      return res.status(403).json({ success: false, error: '需要管理员权限' });
    }

    await query('DELETE FROM invites WHERE id = $1', [inviteId]);
    res.json({
      success: true,
      data: { id: inviteId, deleted: true }
    });
  } catch (error) {
    console.error('撤销邀请码错误:', error);
    res.status(500).json({ success: false, error: '撤销邀请码失败' });
  }
});

// 使用邀请码加入团队（事务 + 原子扣减，避免并发超用）
router.post('/join-invite', joinInviteRateLimiter, async (req, res) => {
  try {
    const { inviteCode, email, password, name } = req.body;

    if (!inviteCode || !email || !password) {
      return res.status(400).json({ success: false, error: '缺少必要字段' });
    }

    // 事务外先做轻量预查与慢速密码校验/哈希，避免长时间持有数据库锁
    const preInviteResult = await query('SELECT * FROM invites WHERE code = $1', [inviteCode]);
    if (preInviteResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: '邀请码不存在' });
    }
    const preInvite = preInviteResult.rows[0];
    if (preInvite.expires_at && new Date(preInvite.expires_at) < new Date()) {
      return res.status(400).json({ success: false, error: '邀请码已过期' });
    }
    if (preInvite.max_uses && preInvite.current_uses >= preInvite.max_uses) {
      return res.status(400).json({ success: false, error: '邀请码使用次数已达上限' });
    }

    const existingPre = await query('SELECT * FROM users WHERE email = $1', [email]);
    let preparedPasswordHash: string | null = null;
    if (existingPre.rows.length > 0) {
      const valid = await bcrypt.compare(password, existingPre.rows[0].password_hash);
      if (!valid) {
        return res.status(401).json({ success: false, error: '邮箱或密码错误' });
      }
    } else {
      if (String(password).length < 8) {
        return res.status(400).json({ success: false, error: '密码至少 8 位' });
      }
      preparedPasswordHash = await bcrypt.hash(password, 10);
    }

    const client = await getClient();
    let user: any;
    let isAdmin = false;
    let teamId: string;
    let teamName = 'Team';

    try {
      await client.query('BEGIN');

      const inviteResult = await client.query('SELECT * FROM invites WHERE code = $1', [inviteCode]);
      if (inviteResult.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ success: false, error: '邀请码不存在' });
      }
      const invite = inviteResult.rows[0];
      if (invite.expires_at && new Date(invite.expires_at) < new Date()) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, error: '邀请码已过期' });
      }

      const existingUser = await client.query('SELECT * FROM users WHERE email = $1', [email]);
      if (existingUser.rows.length > 0) {
        user = existingUser.rows[0];
        if (existingPre.rows.length === 0) {
          const valid = await bcrypt.compare(password, user.password_hash);
          if (!valid) {
            await client.query('ROLLBACK');
            return res.status(401).json({ success: false, error: '邮箱或密码错误' });
          }
        }
      } else {
        const passwordHash = preparedPasswordHash ?? (await bcrypt.hash(password, 10));
        const newUserResult = await client.query(
          'INSERT INTO users (email, password_hash, name) VALUES ($1, $2, $3) RETURNING *',
          [email, passwordHash, name || email.split('@')[0]]
        );
        user = newUserResult.rows[0];
      }

      const memberCheck = await client.query(
        'SELECT * FROM team_members WHERE team_id = $1 AND user_id = $2',
        [invite.team_id, user.id]
      );

      if (memberCheck.rows.length === 0) {
        // 先原子扣减邀请码配额，防止并发超额使用
        const consumed = await client.query(
          `UPDATE invites
           SET current_uses = current_uses + 1
           WHERE id = $1
             AND (max_uses IS NULL OR current_uses < max_uses)
             AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP)
           RETURNING *`,
          [invite.id]
        );
        if (consumed.rows.length === 0) {
          await client.query('ROLLBACK');
          return res.status(400).json({ success: false, error: '邀请码使用次数已达上限或已过期' });
        }

        await client.query(
          'INSERT INTO team_members (team_id, user_id, role, is_admin) VALUES ($1, $2, $3, $4)',
          [invite.team_id, user.id, '其他', false]
        );
      } else {
        isAdmin = Boolean(memberCheck.rows[0].is_admin);
      }

      teamId = invite.team_id;
      const teamResult = await client.query('SELECT name FROM teams WHERE id = $1', [teamId]);
      teamName = teamResult.rows[0]?.name || 'Team';

      await client.query('COMMIT');
    } catch (txError) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw txError;
    } finally {
      client.release();
    }

    // 生成 JWT
    const token = signUserToken(user);

    res.json({
      success: true,
      data: {
        user: mapUser(user),
        token,
        teamName,
        teamId,
        isAdmin
      }
    });
  } catch (error) {
    console.error('加入邀请错误:', error);
    res.status(500).json({ success: false, error: '加入邀请失败' });
  }
});

// 获取团队信息（用于客户端显示）
router.get('/team-info', authenticateToken, async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    // 同服多团队时客户端可带 ?teamId= 指定；不带则取最早加入的那个（自托管通常只有一个）
    const rawTeamId = typeof req.query.teamId === 'string' ? req.query.teamId.trim() : '';
    const teamId = rawTeamId && isUuid(rawTeamId) ? rawTeamId : undefined;
    const teamResult = await findMembership(userId, teamId);

    if (teamResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: '未找到团队' });
    }

    res.json({ success: true, data: mapTeam(teamResult.rows[0]) });
  } catch (error) {
    console.error('获取团队信息错误:', error);
    res.status(500).json({ success: false, error: '获取团队信息失败' });
  }
});

export function normalizeTeamName(raw: unknown): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: '团队名称不能为空' };
  const name = raw.replace(/\s+/g, ' ').trim();
  if (!name) return { ok: false, error: '团队名称不能为空' };
  if (name.length > 100) return { ok: false, error: '团队名称不能超过 100 个字符' };
  if (/[\u0000-\u001f]/.test(name)) return { ok: false, error: '团队名称不能包含控制字符' };
  // 团队名会写进规则文件（AGENTS.md / .cursor/rules）：HTML 注释记号能伪造或截断 gteam 标记段
  if (/<!--|-->/.test(name)) return { ok: false, error: '团队名称不能包含 <!-- 或 -->' };
  return { ok: true, name };
}

// 团队管理员修改团队名称；成员客户端收到 team:updated 或下次拉 team-info 时刷新显示
router.put('/team', authenticateToken, async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const rawTeamId = field(req.body, 'teamId', 'team_id');
    const teamId = typeof rawTeamId === 'string' && isUuid(rawTeamId) ? rawTeamId : undefined;
    const normalized = normalizeTeamName(field(req.body, 'name'));
    if (!normalized.ok) return res.status(400).json({ success: false, error: normalized.error });

    const membership = await findMembership(userId, teamId);
    const row = membership.rows[0];
    if (!row) return res.status(404).json({ success: false, error: '未找到团队' });
    if (!row.is_admin) return res.status(403).json({ success: false, error: '只有团队管理员可以修改团队名称' });

    const updated = await query(
      `UPDATE teams SET name = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2
       RETURNING id, organization_id, name, description, created_at, updated_at`,
      [normalized.name, row.id]
    );
    const team = mapTeam({ ...updated.rows[0], is_admin: row.is_admin, role: row.role });
    broadcastEvent({
      type: WSEventType.TeamUpdated,
      teamId: String(row.id),
      userId,
      payload: { id: team.id, name: team.name },
      timestamp: new Date()
    } as any);
    return res.json({ success: true, data: team });
  } catch (error) {
    console.error('修改团队名称失败:', error);
    return res.status(500).json({ success: false, error: '修改团队名称失败' });
  }
});

async function findMembership(userId: string, teamId?: string) {
  if (teamId) {
    return query(
      `SELECT t.id, t.organization_id, t.name, t.description, t.created_at, t.updated_at,
              tm.is_admin, tm.role
       FROM teams t
       JOIN team_members tm ON t.id = tm.team_id
       WHERE tm.user_id = $1 AND t.id = $2`,
      [userId, teamId]
    );
  }
  return query(
    `SELECT t.id, t.organization_id, t.name, t.description, t.created_at, t.updated_at,
            tm.is_admin, tm.role
     FROM teams t
     JOIN team_members tm ON t.id = tm.team_id
     WHERE tm.user_id = $1
     ORDER BY tm.joined_at ASC
     LIMIT 1`,
    [userId]
  );
}

// 读取当前登录用户在团队里的工作角色
router.get('/member-role', authenticateToken, async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const teamId = asString(req.query.teamId);
    if (teamId && !isUuid(teamId)) {
      return res.status(400).json({ success: false, error: '团队 ID 无效' });
    }
    const teamResult = await findMembership(userId, teamId);
    if (teamResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: '未找到团队' });
    }
    const row = teamResult.rows[0];
    res.json({
      success: true,
      data: { role: row.role ?? null, teamId: row.id, isAdmin: Boolean(row.is_admin) }
    });
  } catch (error) {
    console.error('获取工作角色错误:', error);
    res.status(500).json({ success: false, error: '获取工作角色失败' });
  }
});

// 设置当前登录用户的工作角色（不能给自己开管理员权限）
router.put('/member-role', authenticateToken, async (req, res) => {
  try {
    const userId = (req as any).user.userId;
    const role = typeof field(req.body, 'role') === 'string' ? String(field(req.body, 'role')).trim() : '';
    const teamIdRaw = field(req.body, 'teamId');
    const teamId = typeof teamIdRaw === 'string' ? teamIdRaw.trim() : undefined;

    if (!role) {
      return res.status(400).json({ success: false, error: '请选择角色' });
    }
    if (teamId && !isUuid(teamId)) {
      return res.status(400).json({ success: false, error: '团队 ID 无效' });
    }

    const teamResult = await findMembership(userId, teamId);
    if (teamResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: '未找到团队' });
    }
    const membership = teamResult.rows[0];
    const allowed = await resolveAllowedWorkRoles(String(membership.id));
    if (!allowed.has(role)) {
      return res.status(400).json({ success: false, error: '请选择当前团队有效的工作角色' });
    }
    const updated = await query(
      `UPDATE team_members
       SET role = $1
       WHERE team_id = $2 AND user_id = $3
       RETURNING role, is_admin, team_id`,
      [role, membership.id, userId]
    );
    const row = updated.rows[0];
    await broadcastUserUpdated(String(userId), 'role');
    res.json({
      success: true,
      data: { role: row.role, teamId: row.team_id, isAdmin: Boolean(row.is_admin) }
    });
  } catch (error) {
    console.error('设置工作角色错误:', error);
    res.status(500).json({ success: false, error: '设置工作角色失败' });
  }
});


const FORGOT_PASSWORD_UNIFORM_MESSAGE = '如果该邮箱已注册，我们已发送 6 位验证码，请查收邮件。';
const RESET_CODE_INVALID_MESSAGE = '验证码无效或已过期，请重新获取验证码';

// 忘记密码：向注册邮箱发送 6 位验证码。
// 防邮箱枚举：SMTP 已配置时，无论邮箱是否存在、是否为 AI 成员，都返回相同的 200 响应；
// 限流按 IP + 归一化邮箱计数，且对不存在的邮箱同样计数。
router.post('/forgot-password', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const email = normalizeEmail(req.body?.email);
  if (!email || !isValidEmailAddress(email)) {
    return res.status(400).json({ success: false, error: '请提供有效的邮箱地址' });
  }

  const limit = checkForgotPasswordRateLimit(clientIp(req), email);
  if (!limit.allowed) {
    if (limit.retryAfterSeconds) res.setHeader('Retry-After', String(limit.retryAfterSeconds));
    return res.status(429).json({
      success: false,
      error: '验证码请求过于频繁，请稍后再试',
      code: 'RATE_LIMITED',
      data: { retryAfterSeconds: limit.retryAfterSeconds ?? FORGOT_PASSWORD_COOLDOWN_SECONDS }
    });
  }

  try {
    const smtp = await getEffectiveSmtpConfig().catch(() => null);
    if (!smtp || !smtp.host) {
      return res.status(503).json({
        success: false,
        error: '当前服务器尚未配置邮件服务（SMTP），请联系管理员重置密码',
        code: 'SMTP_NOT_CONFIGURED'
      });
    }

    const uniformOk = () =>
      res.json({
        success: true,
        data: {
          cooldownSeconds: FORGOT_PASSWORD_COOLDOWN_SECONDS,
          message: FORGOT_PASSWORD_UNIFORM_MESSAGE
        }
      });

    const userRes = await query(
      `SELECT id, email, COALESCE(kind, 'human') AS kind
       FROM users
       WHERE LOWER(email) = $1
       ORDER BY created_at ASC
       LIMIT 1`,
      [email]
    );
    const user = userRes.rows[0];
    if (!user || String(user.kind || 'human').toLowerCase() !== 'human') {
      return uniformOk();
    }

    const { resetCodeTtlMinutes } = await getGeneralSettings();
    const code = generateResetCode();
    const codeHash = hashResetCode(code, String(user.id));
    const expiresAt = new Date(Date.now() + resetCodeTtlMinutes * 60 * 1000);

    const client = await getClient();
    try {
      await client.query('BEGIN');
      // 同一用户的发码串行，避免并发重发留下多个有效验证码
      await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [user.id]);
      await client.query(
        'UPDATE password_reset_codes SET used_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND used_at IS NULL',
        [user.id]
      );
      await client.query(
        `INSERT INTO password_reset_codes (user_id, email, code_hash, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [user.id, email, codeHash, expiresAt]
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }

    try {
      await sendPasswordResetCodeEmail(String(user.email || email), code, resetCodeTtlMinutes);
    } catch (error) {
      // 发信失败不向客户端暴露（否则可据此枚举邮箱），只记录脱敏后的原因；同时作废刚生成的验证码
      const reason = error instanceof MailerError ? `${error.code}: ${error.message}` : 'unknown';
      console.error('发送密码重置验证码邮件失败:', reason);
      await query(
        'UPDATE password_reset_codes SET used_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL',
        [user.id, codeHash]
      ).catch(() => {});
    }
    return uniformOk();
  } catch (error) {
    console.error('忘记密码处理错误:', error instanceof Error ? error.message : 'unknown');
    return res.status(500).json({ success: false, error: '发送验证码失败' });
  }
});

// 提交 6 位验证码 + 新密码，完成自助重置。
router.post('/reset-password', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const email = normalizeEmail(req.body?.email);
  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
  const newPassword = req.body?.newPassword;

  const limit = checkResetPasswordRateLimit(clientIp(req), email);
  if (!limit.allowed) {
    if (limit.retryAfterSeconds) res.setHeader('Retry-After', String(limit.retryAfterSeconds));
    return res.status(429).json({ success: false, error: '重置密码尝试过于频繁，请稍后再试', code: 'RATE_LIMITED' });
  }

  if (!email || !isValidEmailAddress(email)) {
    return res.status(400).json({ success: false, error: '请提供有效的邮箱地址' });
  }
  if (!/^\d{6}$/.test(code)) {
    return res.status(400).json({ success: false, error: '请输入 6 位数字验证码' });
  }
  if (typeof newPassword !== 'string' || newPassword.length < 8) {
    return res.status(400).json({ success: false, error: '新密码至少 8 位' });
  }
  if (newPassword.length > 128) {
    return res.status(400).json({ success: false, error: '新密码长度不能超过 128 位' });
  }

  const invalid = () => res.status(400).json({ success: false, error: RESET_CODE_INVALID_MESSAGE });

  const client = await getClient();
  let committedUserId: string | null = null;
  try {
    await client.query('BEGIN');
    const userRes = await client.query(
      `SELECT id, COALESCE(kind, 'human') AS kind FROM users WHERE LOWER(email) = $1 ORDER BY created_at ASC LIMIT 1 FOR UPDATE`,
      [email]
    );
    const user = userRes.rows[0];
    if (!user || String(user.kind || 'human').toLowerCase() !== 'human') {
      await client.query('ROLLBACK');
      return invalid();
    }
    const codeRes = await client.query(
      `SELECT id, code_hash, attempts, expires_at
       FROM password_reset_codes
       WHERE user_id = $1 AND used_at IS NULL
       ORDER BY created_at DESC
       LIMIT 1
       FOR UPDATE`,
      [user.id]
    );
    const row = codeRes.rows[0];
    if (!row) {
      await client.query('ROLLBACK');
      return invalid();
    }
    const expiresMs = row.expires_at instanceof Date ? row.expires_at.getTime() : new Date(row.expires_at).getTime();
    if (!(expiresMs > Date.now()) || Number(row.attempts) >= MAX_RESET_CODE_ATTEMPTS) {
      await client.query('UPDATE password_reset_codes SET used_at = CURRENT_TIMESTAMP WHERE id = $1', [row.id]);
      await client.query('COMMIT');
      return invalid();
    }
    if (!resetCodeMatches(code, row.code_hash, String(user.id))) {
      const attempts = Number(row.attempts) + 1;
      if (attempts >= MAX_RESET_CODE_ATTEMPTS) {
        await client.query(
          'UPDATE password_reset_codes SET attempts = $1, used_at = CURRENT_TIMESTAMP WHERE id = $2',
          [attempts, row.id]
        );
      } else {
        await client.query('UPDATE password_reset_codes SET attempts = $1 WHERE id = $2', [attempts, row.id]);
      }
      await client.query('COMMIT');
      return invalid();
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);
    await client.query(
      `UPDATE users
       SET password_hash = $1,
           token_valid_after = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [passwordHash, user.id]
    );
    await client.query(
      'UPDATE password_reset_codes SET used_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND used_at IS NULL',
      [user.id]
    );
    await client.query('COMMIT');
    committedUserId = String(user.id);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('重置密码错误:', error instanceof Error ? error.message : 'unknown');
    return res.status(500).json({ success: false, error: '重置密码失败' });
  } finally {
    client.release();
  }

  if (committedUserId) {
    try {
      disconnectUser(committedUserId, '密码已重置');
    } catch (error) {
      console.error('断开用户 WebSocket 失败:', error instanceof Error ? error.message : 'unknown');
    }
  }
  return res.json({ success: true, data: { message: '密码已重置，请使用新密码登录' } });
});

// 作废当前请求使用的令牌。已作废的令牌再调用仍然成功。
router.post('/revoke', async (req, res) => {
  try {
    const token = bearerToken(req);
    if (!token) {
      return res.status(401).json({ success: false, error: '未提供认证令牌' });
    }
    let payload: any;
    try {
      payload = jwt.verify(token, getJwtSecret());
    } catch {
      return res.status(401).json({ success: false, error: '令牌无效' });
    }
    await revokeToken(token, payload);
    disconnectByToken?.(token);
    res.json({ success: true, data: { revoked: true } });
  } catch (error) {
    console.error('作废令牌错误:', error);
    res.status(500).json({ success: false, error: '作废令牌失败' });
  }
});

// 认证中间件
export async function authenticateToken(req: any, res: any, next: any) {
  const token = bearerToken(req);
  if (!token) {
    return res.status(401).json({ success: false, error: '未提供认证令牌' });
  }

  let user: any;
  try {
    user = jwt.verify(token, getJwtSecret());
  } catch {
    return res.status(401).json({ success: false, error: '令牌无效' });
  }

  try {
    if (await isTokenRevoked(token)) {
      return res.status(401).json({ success: false, error: '令牌已作废' });
    }
  } catch (error) {
    console.error('检查令牌作废状态错误:', error);
    return res.status(500).json({ success: false, error: '认证失败' });
  }

  try {
    if (await isTokenInvalidatedByPasswordChange(user)) {
      return res.status(401).json({ success: false, error: '密码已变更，请重新登录', code: 'TOKEN_INVALIDATED' });
    }
  } catch (error) {
    console.error('检查密码变更状态错误:', error);
    return res.status(500).json({ success: false, error: '认证失败' });
  }

  if (isAgentScopedToken(user)) {
    const allowed = agentTokenAllows(req.method, req.originalUrl || req.url, user.scopes);
    if (!allowed) {
      return res.status(403).json({ success: false, error: '此 AI 令牌无权访问该接口' });
    }
  }

  req.user = user;
  next();
}

export default router;
