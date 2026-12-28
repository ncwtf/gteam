import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import { getJwtSecret } from './config';
import { getClient, query } from './db';

const SECRET_PREFIX = 'enc:v1:';
const MIN_RESET_TTL_MINUTES = 5;
const MAX_RESET_TTL_MINUTES = 30;
const DEFAULT_RESET_TTL_MINUTES = 10;
const DEFAULT_AI_MAX_TOKENS = 2048;
const MIN_AI_MAX_TOKENS = 128;
const MAX_AI_MAX_TOKENS = 16384;

export const SETTING_KEYS = {
  smtpHost: 'smtp.host',
  smtpPort: 'smtp.port',
  smtpSecure: 'smtp.secure',
  smtpUser: 'smtp.user',
  smtpPass: 'smtp.pass',
  smtpFrom: 'smtp.from',
  publicBaseUrl: 'general.public_base_url',
  allowPublicRegistration: 'general.allow_public_registration',
  resetCodeTtlMinutes: 'general.reset_code_ttl_minutes',
  aiBaseUrl: 'ai.base_url',
  aiModel: 'ai.model',
  aiApiKey: 'ai.api_key',
  aiMaxTokens: 'ai.max_tokens'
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

export interface AiPublicSettings {
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  maxTokens: number;
  source: 'db' | 'env' | 'none';
}

export interface EffectiveAiConfig {
  baseUrl: string;
  model: string;
  apiKey: string;
  maxTokens: number;
  source: 'db' | 'env';
}

export interface AdminSettingsResponse {
  smtp: SmtpPublicSettings;
  general: GeneralSettings;
  ai: AiPublicSettings;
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
  ai?: {
    baseUrl?: string;
    model?: string;
    apiKey?: string;
    clearApiKey?: boolean;
    maxTokens?: number;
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

export function clampAiMaxTokens(value: unknown): number {
  if (value === undefined || value === null || value === '') return DEFAULT_AI_MAX_TOKENS;
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_AI_MAX_TOKENS;
  const rounded = Math.round(num);
  return Math.min(MAX_AI_MAX_TOKENS, Math.max(MIN_AI_MAX_TOKENS, rounded));
}

export function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, '');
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

function readEnvAi(env: NodeJS.ProcessEnv = process.env): EffectiveAiConfig | null {
  const baseUrl = normalizeBaseUrl(env.AI_BASE_URL || '');
  if (!baseUrl) return null;
  if (!isHttpUrl(baseUrl)) return null;
  const model = (env.AI_MODEL || '').trim();
  const apiKey = (env.AI_API_KEY || '').trim();
  const maxTokens = clampAiMaxTokens(env.AI_MAX_TOKENS);
  return { baseUrl, model, apiKey, maxTokens, source: 'env' };
}

export async function getEffectiveAiConfig(
  env: NodeJS.ProcessEnv = process.env
): Promise<EffectiveAiConfig | null> {
  const map = await loadRawSettingsMap();
  const dbBaseUrl = normalizeBaseUrl(map.get(SETTING_KEYS.aiBaseUrl) || '');
  if (dbBaseUrl) {
    if (!isHttpUrl(dbBaseUrl)) return null;
    const model = (map.get(SETTING_KEYS.aiModel) || '').trim();
    const rawKey = map.get(SETTING_KEYS.aiApiKey) || '';
    const apiKey = rawKey ? decryptSecret(rawKey, env) : '';
    const maxTokens = clampAiMaxTokens(map.get(SETTING_KEYS.aiMaxTokens));
    return {
      baseUrl: dbBaseUrl,
      model,
      apiKey,
      maxTokens,
      source: 'db'
    };
  }
  return readEnvAi(env);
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

  const dbAiBaseUrl = normalizeBaseUrl(map.get(SETTING_KEYS.aiBaseUrl) || '');
  let ai: AiPublicSettings;
  if (dbAiBaseUrl) {
    ai = {
      baseUrl: dbAiBaseUrl,
      model: (map.get(SETTING_KEYS.aiModel) || '').trim(),
      hasApiKey: Boolean((map.get(SETTING_KEYS.aiApiKey) || '').trim()),
      maxTokens: clampAiMaxTokens(map.get(SETTING_KEYS.aiMaxTokens)),
      source: 'db'
    };
  } else {
    const envAi = readEnvAi(env);
    if (envAi) {
      ai = {
        baseUrl: envAi.baseUrl,
        model: envAi.model,
        hasApiKey: Boolean(envAi.apiKey),
        maxTokens: envAi.maxTokens,
        source: 'env'
      };
    } else {
      ai = {
        baseUrl: '',
        model: '',
        hasApiKey: false,
        maxTokens: DEFAULT_AI_MAX_TOKENS,
        source: 'none'
      };
    }
  }

  return {
    smtp,
    general: {
      publicBaseUrl,
      allowPublicRegistration,
      resetCodeTtlMinutes
    },
    ai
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

  if (input.ai && typeof input.ai === 'object') {
    const { baseUrl, model, apiKey, clearApiKey, maxTokens } = input.ai;
    if (baseUrl !== undefined) {
      if (typeof baseUrl !== 'string' || baseUrl.length > 500) {
        throw new SettingsValidationError('AI Base URL 格式无效');
      }
      const trimmed = baseUrl.trim();
      if (trimmed) {
        if (/\s/.test(trimmed)) {
          throw new SettingsValidationError('AI Base URL 不能包含空白字符');
        }
        if (!isHttpUrl(trimmed)) {
          throw new SettingsValidationError('AI Base URL 仅支持 http:// 或 https://');
        }
      }
      entries.push({
        key: SETTING_KEYS.aiBaseUrl,
        value: trimmed.replace(/\/+$/, ''),
        isSecret: false
      });
    }
    if (model !== undefined) {
      if (typeof model !== 'string' || model.length > 200 || /[\r\n]/.test(model)) {
        throw new SettingsValidationError('AI 模型名称格式无效');
      }
      entries.push({ key: SETTING_KEYS.aiModel, value: model.trim(), isSecret: false });
    }
    if (maxTokens !== undefined) {
      const num = Number(maxTokens);
      if (!Number.isFinite(num)) {
        throw new SettingsValidationError('AI 最大 Token 数格式无效');
      }
      entries.push({
        key: SETTING_KEYS.aiMaxTokens,
        value: String(clampAiMaxTokens(num)),
        isSecret: false
      });
    }
    if (clearApiKey === true) {
      keysToDelete.push(SETTING_KEYS.aiApiKey);
    } else if (typeof apiKey === 'string' && apiKey.length > 0) {
      if (apiKey.length > 512) {
        throw new SettingsValidationError('AI API Key 过长');
      }
      entries.push({
        key: SETTING_KEYS.aiApiKey,
        value: encryptSecret(apiKey.trim(), env),
        isSecret: true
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
