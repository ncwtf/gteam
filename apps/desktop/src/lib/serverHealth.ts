/**
 * 轻量服务端 /health 版本与能力探测。
 * 完全兼容老服务端仅返回 { status: 'ok' } 的场景（不报错、不打扰）。
 */

export type ServerCapabilities = Record<string, boolean>;

export interface ServerHealthInfo {
  ok: boolean;
  version: string | null;
  commit: string | null;
  dbOk: boolean | null;
  capabilities: ServerCapabilities | null;
  probedAt: number;
}

export interface ServerCompatibilityNotice {
  level: 'warn' | 'info';
  message: string;
}

const CAPABILITY_LABELS: Record<string, string> = {
  progress: '进度同步',
  shares: '外部分享',
  archive: '项目归档',
  taskList: '任务清单',
  roles: '团队角色'
};

export function parseServerHealthPayload(
  payload: unknown,
  probedAt: number = Date.now()
): ServerHealthInfo {
  if (!payload || typeof payload !== 'object') {
    return {
      ok: true,
      version: null,
      commit: null,
      dbOk: null,
      capabilities: null,
      probedAt
    };
  }
  const obj = payload as Record<string, unknown>;
  const ok = obj.status === undefined ? true : String(obj.status).toLowerCase() === 'ok';
  const version = typeof obj.version === 'string' && obj.version.trim() ? obj.version.trim() : null;
  const commit = typeof obj.commit === 'string' && obj.commit.trim() ? obj.commit.trim() : null;

  let dbOk: boolean | null = null;
  if (typeof obj.db === 'boolean') {
    dbOk = obj.db;
  } else if (typeof obj.db === 'string') {
    dbOk = obj.db.toLowerCase() === 'ok';
  } else if (obj.db && typeof obj.db === 'object') {
    const dbObj = obj.db as Record<string, unknown>;
    if (typeof dbObj.ok === 'boolean') dbOk = dbObj.ok;
    else if (typeof dbObj.status === 'string') dbOk = dbObj.status.toLowerCase() === 'ok';
  } else if (typeof obj.dbOk === 'boolean') {
    dbOk = obj.dbOk;
  }

  let capabilities: ServerCapabilities | null = null;
  if (obj.capabilities && typeof obj.capabilities === 'object' && !Array.isArray(obj.capabilities)) {
    const parsed: ServerCapabilities = {};
    for (const [key, value] of Object.entries(obj.capabilities as Record<string, unknown>)) {
      if (typeof value === 'boolean') parsed[key] = value;
    }
    if (Object.keys(parsed).length > 0) capabilities = parsed;
  }

  return { ok, version, commit, dbOk, capabilities, probedAt };
}

export function parseSemver(version: string): [number, number, number] | null {
  const match = String(version || '').trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isServerVersionLagging(
  serverVersion: string | null | undefined,
  clientVersion: string | null | undefined
): boolean {
  if (!serverVersion || !clientVersion) return false;
  const s = parseSemver(serverVersion);
  const c = parseSemver(clientVersion);
  if (!s || !c) return false;
  if (s[0] !== c[0]) return s[0] < c[0];
  return s[1] < c[1];
}

export function serverCompatibilityNotice(
  info: ServerHealthInfo | null | undefined,
  clientVersion?: string | null
): ServerCompatibilityNotice | null {
  if (!info || !info.ok) return null;

  if (info.dbOk === false) {
    return {
      level: 'warn',
      message: '服务端数据库连接异常，部分读写操作可能受影响，请联系管理员检查服务端状态。'
    };
  }

  if (info.capabilities) {
    const missing = Object.entries(info.capabilities)
      .filter(([, enabled]) => enabled === false)
      .map(([key]) => CAPABILITY_LABELS[key] || key);
    if (missing.length > 0) {
      return {
        level: 'warn',
        message: `当前服务端暂不支持部分功能（${missing.join('、')}），建议联系管理员升级服务端。${info.version ? `（服务端 v${info.version.replace(/^v/i, '')}）` : ''}`
      };
    }
  }

  if (isServerVersionLagging(info.version, clientVersion)) {
    const sVer = info.version!.replace(/^v/i, '');
    const cVer = String(clientVersion || '').replace(/^v/i, '');
    return {
      level: 'info',
      message: `当前服务端版本（v${sVer}）落后于桌面端（v${cVer}），部分新功能可能不可用，建议适时升级服务端。`
    };
  }

  return null;
}
