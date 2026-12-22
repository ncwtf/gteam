import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import { getJwtSecret } from './config';
import { getClient, query } from './db';

const SECRET_PREFIX = 'enc:v1:';
const MIN_RESET_TTL_MINUTES = 5;
const MAX_RESET_TTL_MINUTES = 30;
const DEFAULT_RESET_TTL_MINUTES = 10;

export const SETTING_KEYS = {
  smtpHost: 'smtp.host',
  smtpPort: 'smtp.port',
  smtpSecure: 'smtp.secure',
  smtpUser: 'smtp.user',
  smtpPass: 'smtp.pass',
  smtpFrom: 'smtp.from',
  publicBaseUrl: 'general.public_base_url',
  allowPublicRegistration: 'general.allow_public_registration',
  resetCodeTtlMinutes: 'general.reset_code_ttl_minutes'
} as const;

export interface SmtpPublicSettings {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  from: string;
  hasPassword: boolean;
  source: 'db' | 'env' | 'none';
}

export interface EffectiveSmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  from: string;
  source: 'db' | 'env';
}

export interface GeneralSettings {
  publicBaseUrl: string;
  allowPublicRegistration: boolean;
  resetCodeTtlMinutes: number;
}

export interface AdminSettingsResponse {
  smtp: SmtpPublicSettings;
  general: GeneralSettings;
}

export interface AdminSettingsUpdateInput {
  smtp?: {
    host?: string;
    port?: number;
    secure?: boolean;
    user?: string;
    pass?: string;
    clearPassword?: boolean;
    from?: string;
  };
  general?: {
    publicBaseUrl?: string;
    allowPublicRegistration?: boolean;
    resetCodeTtlMinutes?: number;
  };
}

export function deriveSettingsKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const explicit = (env.SETTINGS_ENCRYPTION_KEY || '').trim();
  const material = explicit || `gteam:settings:v1:${getJwtSecret()}`;
  return createHash('sha256').update(material, 'utf8').digest();
}

export function encryptSecret(plaintext: string, env: NodeJS.ProcessEnv = process.env): string {
  const key = deriveSettingsKey(env);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${SECRET_PREFIX}${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSecret(stored: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!stored) return '';
  if (!stored.startsWith(SECRET_PREFIX)) {
    throw new Error('已保存的密文格式无效');
  }
  const rest = stored.slice(SECRET_PREFIX.length);
  const parts = rest.split(':');
  if (parts.length !== 3) {
    throw new Error('已保存的密文结构损坏');
  }
  const [ivHex, tagHex, dataHex] = parts;
  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  const data = Buffer.from(dataHex, 'hex');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('已保存的密文参数无效');
  }
  const key = deriveSettingsKey(env);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  return decrypted.toString('utf8');
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const norm = value.trim().toLowerCase();
  if (norm === 'true' || norm === '1' || norm === 'yes') return true;
  if (norm === 'false' || norm === '0' || norm === 'no') return false;
  return fallback;
}

function parsePort(value: string | undefined, fallback: number): number {
  const num = Number(value);
  if (Number.isInteger(num) && num >= 1 && num <= 65535) return num;
  return fallback;
}

function clampResetTtlMinutes(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_RESET_TTL_MINUTES;
  const rounded = Math.round(num);
  return Math.min(MAX_RESET_TTL_MINUTES, Math.max(MIN_RESET_TTL_MINUTES, rounded));
}

async function loadRawSettingsMap(): Promise<Map<string, string>> {
  const res = await query('SELECT key, value FROM system_settings');
  const map = new Map<string, string>();
  for (const row of res.rows) {
    map.set(String(row.key), String(row.value ?? ''));
  }
  return map;
}

function readEnvSmtp(env: NodeJS.ProcessEnv = process.env): EffectiveSmtpConfig | null {
  const host = (env.SMTP_HOST || '').trim();
  if (!host) return null;
  const port = parsePort(env.SMTP_PORT, 587);
  const secure = parseBoolean(env.SMTP_SECURE, port === 465);
  const user = (env.SMTP_USER || '').trim();
  const pass = env.SMTP_PASS || '';
  const from = (env.SMTP_FROM || user || '').trim();
  return {
    host,
    port,
    secure,
    user,
    pass,
    from,
    source: 'env'
  };
}

export async function getEffectiveSmtpConfig(
  env: NodeJS.ProcessEnv = process.env
): Promise<EffectiveSmtpConfig | null> {
  const map = await loadRawSettingsMap();
  const dbHost = (map.get(SETTING_KEYS.smtpHost) || '').trim();
  if (dbHost) {
    const port = parsePort(map.get(SETTING_KEYS.smtpPort), 587);
    const secure = parseBoolean(map.get(SETTING_KEYS.smtpSecure), port === 465);
    const user = (map.get(SETTING_KEYS.smtpUser) || '').trim();
    const rawPass = map.get(SETTING_KEYS.smtpPass) || '';
    const pass = rawPass ? decryptSecret(rawPass, env) : '';
    const from = (map.get(SETTING_KEYS.smtpFrom) || user || '').trim();
    return {
      host: dbHost,
      port,
      secure,
      user,
      pass,
      from,
      source: 'db'
    };
  }
  return readEnvSmtp(env);
}

export async function getGeneralSettings(
  env: NodeJS.ProcessEnv = process.env
): Promise<GeneralSettings> {
  const map = await loadRawSettingsMap();
  const publicBaseUrl = (
    map.get(SETTING_KEYS.publicBaseUrl) ??
    env.PUBLIC_BASE_URL ??
    ''
  ).trim();
  const allowPublicRegistration = parseBoolean(
    map.get(SETTING_KEYS.allowPublicRegistration) ?? env.ALLOW_PUBLIC_REGISTRATION,
    false
  );
  const resetCodeTtlMinutes = clampResetTtlMinutes(
    map.get(SETTING_KEYS.resetCodeTtlMinutes) ?? env.RESET_CODE_TTL_MINUTES
  );
  return {
    publicBaseUrl,
    allowPublicRegistration,
    resetCodeTtlMinutes
  };
}

export async function getPublicSettings(
  env: NodeJS.ProcessEnv = process.env
): Promise<AdminSettingsResponse> {
  const map = await loadRawSettingsMap();
  const dbHost = (map.get(SETTING_KEYS.smtpHost) || '').trim();
  let smtp: SmtpPublicSettings;

  if (dbHost) {
    const port = parsePort(map.get(SETTING_KEYS.smtpPort), 587);
    const secure = parseBoolean(map.get(SETTING_KEYS.smtpSecure), port === 465);
    const user = (map.get(SETTING_KEYS.smtpUser) || '').trim();
    const from = (map.get(SETTING_KEYS.smtpFrom) || '').trim();
    const hasPassword = Boolean((map.get(SETTING_KEYS.smtpPass) || '').trim());
    smtp = {
      host: dbHost,
      port,
      secure,
      user,
      from,
      hasPassword,
      source: 'db'
    };
  } else {
    const envSmtp = readEnvSmtp(env);
    if (envSmtp) {
      smtp = {
        host: envSmtp.host,
        port: envSmtp.port,
        secure: envSmtp.secure,
        user: envSmtp.user,
        from: envSmtp.from,
        hasPassword: Boolean(envSmtp.pass),
        source: 'env'
      };
    } else {
      smtp = {
        host: '',
        port: 587,
        secure: false,
        user: '',
        from: '',
        hasPassword: false,
        source: 'none'
      };
    }
  }

  const publicBaseUrl = (
    map.get(SETTING_KEYS.publicBaseUrl) ??
    env.PUBLIC_BASE_URL ??
    ''
  ).trim();
  const allowPublicRegistration = parseBoolean(
    map.get(SETTING_KEYS.allowPublicRegistration) ?? env.ALLOW_PUBLIC_REGISTRATION,
    false
  );
  const resetCodeTtlMinutes = clampResetTtlMinutes(
    map.get(SETTING_KEYS.resetCodeTtlMinutes) ?? env.RESET_CODE_TTL_MINUTES
  );

  return {
    smtp,
    general: {
      publicBaseUrl,
      allowPublicRegistration,
      resetCodeTtlMinutes
    }
  };
}

export class SettingsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettingsValidationError';
  }
}

export async function updateAdminSettings(
  input: AdminSettingsUpdateInput,
  updatedBy: string | null,
  env: NodeJS.ProcessEnv = process.env
): Promise<AdminSettingsResponse> {
  if (!input || typeof input !== 'object') {
    throw new SettingsValidationError('请求体必须为对象');
  }

  const entries: Array<{ key: string; value: string; isSecret: boolean }> = [];
  const keysToDelete: string[] = [];

  if (input.smtp && typeof input.smtp === 'object') {
    const { host, port, secure, user, pass, clearPassword, from } = input.smtp;
    if (host !== undefined) {
      if (typeof host !== 'string' || host.length > 255 || /[\r\n\s]/.test(host.trim())) {
        throw new SettingsValidationError('SMTP 主机地址格式无效');
      }
      entries.push({ key: SETTING_KEYS.smtpHost, value: host.trim(), isSecret: false });
    }
    if (port !== undefined) {
      const portNum = Number(port);
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        throw new SettingsValidationError('SMTP 端口必须在 1 到 65535 之间');
      }
      entries.push({ key: SETTING_KEYS.smtpPort, value: String(portNum), isSecret: false });
    }
    if (secure !== undefined) {
      if (typeof secure !== 'boolean') {
        throw new SettingsValidationError('SMTP secure 必须为布尔值');
      }
      entries.push({ key: SETTING_KEYS.smtpSecure, value: secure ? 'true' : 'false', isSecret: false });
    }
    if (user !== undefined) {
      if (typeof user !== 'string' || user.length > 255 || /[\r\n]/.test(user)) {
        throw new SettingsValidationError('SMTP 用户名格式无效');
      }
      entries.push({ key: SETTING_KEYS.smtpUser, value: user.trim(), isSecret: false });
    }
    if (from !== undefined) {
      if (typeof from !== 'string' || from.length > 255 || /[\r\n]/.test(from)) {
        throw new SettingsValidationError('SMTP 发件人格式无效');
      }
      entries.push({ key: SETTING_KEYS.smtpFrom, value: from.trim(), isSecret: false });
    }
    if (clearPassword === true) {
      keysToDelete.push(SETTING_KEYS.smtpPass);
    } else if (typeof pass === 'string' && pass.length > 0) {
      if (pass.length > 512) {
        throw new SettingsValidationError('SMTP 密码过长');
      }
      entries.push({
        key: SETTING_KEYS.smtpPass,
        value: encryptSecret(pass, env),
        isSecret: true
      });
    }
  }

  if (input.general && typeof input.general === 'object') {
    const { publicBaseUrl, allowPublicRegistration, resetCodeTtlMinutes } = input.general;
    if (publicBaseUrl !== undefined) {
      if (typeof publicBaseUrl !== 'string' || publicBaseUrl.length > 500) {
        throw new SettingsValidationError('站点外网地址格式无效');
      }
      const trimmed = publicBaseUrl.trim();
      if (trimmed) {
        try {
          const parsed = new URL(trimmed);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new SettingsValidationError('站点外网地址仅支持 http:// 或 https://');
          }
        } catch (err) {
          if (err instanceof SettingsValidationError) throw err;
          throw new SettingsValidationError('站点外网地址不是有效的 URL');
        }
      }
      entries.push({ key: SETTING_KEYS.publicBaseUrl, value: trimmed.replace(/\/+$/, ''), isSecret: false });
    }
    if (allowPublicRegistration !== undefined) {
      if (typeof allowPublicRegistration !== 'boolean') {
        throw new SettingsValidationError('allowPublicRegistration 必须为布尔值');
      }
      entries.push({
        key: SETTING_KEYS.allowPublicRegistration,
        value: allowPublicRegistration ? 'true' : 'false',
        isSecret: false
      });
    }
    if (resetCodeTtlMinutes !== undefined) {
      const ttl = Number(resetCodeTtlMinutes);
      if (!Number.isInteger(ttl) || ttl < MIN_RESET_TTL_MINUTES || ttl > MAX_RESET_TTL_MINUTES) {
        throw new SettingsValidationError(
          `重置码有效期必须在 ${MIN_RESET_TTL_MINUTES} 到 ${MAX_RESET_TTL_MINUTES} 分钟之间`
        );
      }
      entries.push({
        key: SETTING_KEYS.resetCodeTtlMinutes,
        value: String(ttl),
        isSecret: false
      });
    }
  }

  if (entries.length > 0 || keysToDelete.length > 0) {
    const client = await getClient();
    try {
      await client.query('BEGIN');
      for (const key of keysToDelete) {
        await client.query('DELETE FROM system_settings WHERE key = $1', [key]);
      }
      for (const item of entries) {
        await client.query(
          `INSERT INTO system_settings (key, value, is_secret, updated_by, updated_at)
           VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
           ON CONFLICT (key) DO UPDATE SET
             value = EXCLUDED.value,
             is_secret = EXCLUDED.is_secret,
             updated_by = EXCLUDED.updated_by,
             updated_at = CURRENT_TIMESTAMP`,
          [item.key, item.value, item.isSecret, updatedBy]
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  return getPublicSettings(env);
}
