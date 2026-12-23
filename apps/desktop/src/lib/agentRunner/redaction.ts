const REDACTED = '[REDACTED]';

const SECRET_PATTERNS: Array<{ re: RegExp; replace: string }> = [
  // PEM 私钥块
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: '[REDACTED_PRIVATE_KEY]',
  },
  // 服务端加密密文
  {
    re: /\benc:v1:[A-Za-z0-9+/=_-]{16,}\b/g,
    replace: REDACTED,
  },
  // JWT
  {
    re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{10,}\b/g,
    replace: REDACTED,
  },
  // 常见云与模型厂商 Token / Key
  {
    re: /\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-proj-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{20,})\b/g,
    replace: REDACTED,
  },
  {
    re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    replace: REDACTED,
  },
  {
    re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replace: REDACTED,
  },
  {
    re: /\bglpat-[A-Za-z0-9_-]{16,}\b/g,
    replace: REDACTED,
  },
  {
    re: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g,
    replace: REDACTED,
  },
  {
    re: /\bAKIA[0-9A-Z]{16}\b/g,
    replace: REDACTED,
  },
  {
    re: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
    replace: REDACTED,
  },
  // Authorization: Bearer / Basic
  {
    re: /(\bAuthorization\s*:\s*(?:Bearer|Basic)\s+)[^\s"'`]+/gi,
    replace: `$1${REDACTED}`,
  },
  {
    re: /(\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}/g,
    replace: `$1${REDACTED}`,
  },
  // URL 中内嵌凭据（postgres://user:pass@host）
  {
    re: /\b([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi,
    replace: `$1${REDACTED}$3`,
  },
  // 常见 KEY / SECRET / TOKEN / PASSWORD 赋值
  {
    re: /(\b[A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|PASSWORD|PASSWD|SMTP_PASS|DB_PASS|SECRET|TOKEN)\s*[:=]\s*["']?)([^\s"'`,;]{8,})(["']?)/gi,
    replace: `$1${REDACTED}$3`,
  },
];

/** 对 Runner 工具返回及最终入群回复执行高危密钥/凭据正则脱敏。 */
export function redactSecrets(input: string): string {
  if (!input) return input;
  let out = input;
  for (const { re, replace } of SECRET_PATTERNS) {
    out = out.replace(re, replace);
  }
  return out;
}

const ALLOWED_ENV_TEMPLATES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
]);

const SENSITIVE_EXACT_NAMES = new Set([
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  '.dockercfg',
  'credentials.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
]);

const SENSITIVE_EXTS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.kdbx', '.keystore']);

/** 前端侧与 Rust 沙箱保持一致的敏感路径预检（双重防线）。 */
export function isSensitiveRelPath(relPath: string): boolean {
  const slash = relPath.trim().replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  if (!slash) return false;
  if (
    slash === '.git/config' ||
    slash === '.git/credentials' ||
    slash.startsWith('.git/hooks/') ||
    slash.endsWith('/.git/config') ||
    slash.endsWith('/.git/credentials')
  ) {
    return true;
  }
  const parts = slash.split('/');
  const fileName = parts[parts.length - 1] ?? '';
  if (ALLOWED_ENV_TEMPLATES.has(fileName)) return false;
  if (fileName === '.env' || fileName.startsWith('.env.')) return true;
  if (SENSITIVE_EXACT_NAMES.has(fileName)) return true;
  if (
    fileName.startsWith('id_rsa.') ||
    fileName.startsWith('id_ed25519.') ||
    fileName.startsWith('id_ecdsa.') ||
    fileName.startsWith('id_dsa.') ||
    (fileName.startsWith('service-account') && fileName.endsWith('.json'))
  ) {
    return true;
  }
  const dotIdx = fileName.lastIndexOf('.');
  if (dotIdx >= 0 && SENSITIVE_EXTS.has(fileName.slice(dotIdx))) return true;
  return false;
}
