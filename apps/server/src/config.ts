import type { CorsOptions } from 'cors';
import fs from 'fs';
import path from 'path';

export const DEFAULT_DEV_JWT_SECRET = 'dev-secret-change-in-production';

const INSECURE_PRODUCTION_SECRETS = new Set([
  DEFAULT_DEV_JWT_SECRET,
  'change-this-in-production',
  'your-secret-key-change-in-production'
]);

export const MIN_PRODUCTION_JWT_SECRET_LENGTH = 16;

/**
 * 统一解析 JWT_SECRET。
 * 生产环境（NODE_ENV=production）强校验：缺失、使用默认占位值或长度不足 16 位时直接抛错，阻止弱配置启动。
 * 非生产环境保持向后兼容，未配置时回退到开发密钥。
 */
export function resolveJwtSecret(env: NodeJS.ProcessEnv = process.env): string {
  const raw = (env.JWT_SECRET || '').trim();
  const isProduction = env.NODE_ENV === 'production';

  if (isProduction) {
    if (!raw) {
      throw new Error('生产环境必须配置 JWT_SECRET 环境变量');
    }
    if (INSECURE_PRODUCTION_SECRETS.has(raw)) {
      throw new Error('生产环境禁止使用默认占位 JWT_SECRET，请配置随机强密钥');
    }
    if (raw.length < MIN_PRODUCTION_JWT_SECRET_LENGTH) {
      throw new Error(`生产环境 JWT_SECRET 长度至少需要 ${MIN_PRODUCTION_JWT_SECRET_LENGTH} 个字符`);
    }
    return raw;
  }

  return raw || DEFAULT_DEV_JWT_SECRET;
}

export function getJwtSecret(): string {
  return resolveJwtSecret(process.env);
}

/** 启动期配置校验入口。 */
export function validateRuntimeConfig(env: NodeJS.ProcessEnv = process.env): { jwtSecret: string } {
  return {
    jwtSecret: resolveJwtSecret(env)
  };
}

let cachedServerVersion: string | null = null;

export function getServerVersion(): string {
  if (cachedServerVersion) return cachedServerVersion;
  try {
    const pkgPath = path.resolve(__dirname, '../package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (typeof pkg.version === 'string' && pkg.version.trim()) {
      const version = pkg.version.trim();
      cachedServerVersion = version;
      return version;
    }
  } catch {
    // 打包或测试路径异常时使用兜底版本号
  }
  cachedServerVersion = '0.6.2-beta';
  return cachedServerVersion;
}

export function getGitCommit(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const commit = (env.GIT_COMMIT || '').trim();
  return commit || undefined;
}

const DEFAULT_ALLOWED_EXACT_ORIGINS = new Set([
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost'
]);

const LOCAL_DEV_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;

export function isAllowedDefaultOrigin(origin: string): boolean {
  return DEFAULT_ALLOWED_EXACT_ORIGINS.has(origin) || LOCAL_DEV_ORIGIN_RE.test(origin);
}

/**
 * 构建 CORS 配置：
 * - 显式配置 CORS_ORIGIN（逗号分隔白名单）时，仅放行白名单来源并允许 credentials: true；
 * - 显式配置 CORS_ORIGIN=* 时，不再搭配 credentials: true；
 * - 未配置时，默认仅放行无 Origin（原生/服务端请求）、Tauri 桌面端来源及本机开发来源，并允许 credentials: true。
 */
export function createCorsOptions(env: NodeJS.ProcessEnv = process.env): CorsOptions {
  const raw = (env.CORS_ORIGIN || '').trim();

  if (raw === '*') {
    return {
      origin: '*',
      credentials: false
    };
  }

  if (raw) {
    const allowed = new Set(
      raw
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    );
    return {
      origin(requestOrigin, callback) {
        if (!requestOrigin || allowed.has(requestOrigin)) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
      credentials: true
    };
  }

  return {
    origin(requestOrigin, callback) {
      if (!requestOrigin || isAllowedDefaultOrigin(requestOrigin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    credentials: true
  };
}
