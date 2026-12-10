/**
 * 修改服务器地址后实际探测一次：/health 是否可达、令牌是否仍被接受。
 * 以前保存后只显示「服务器地址已更新，重新连接中...」，从不更新结果。
 */

export type ConnectionCheckResult =
  | { ok: true; message: string }
  | { ok: false; kind: 'network' | 'auth' | 'http'; message: string };

type HttpGet = (url: string, config?: { headers?: Record<string, string>; timeout?: number }) => Promise<{ status: number; data: any }>;

export function isPlainHttpUrl(serverUrl: string): boolean {
  return /^http:\/\//i.test(String(serverUrl || '').trim());
}

/** macOS 上 http 地址被 ATS 拦截时的提示（只对 http 地址 + 网络错误给出）。 */
export function insecureHttpHint(serverUrl: string, platform: string | null | undefined): string {
  if (!isPlainHttpUrl(serverUrl)) return '';
  const mac = /mac|darwin|ios/i.test(String(platform || ''));
  return mac
    ? 'macOS 可能拦截 http 明文连接（App Transport Security）。请让管理员提供 https 地址后改用 https，例如 https://服务器:18443。'
    : '当前是 http 明文地址；如服务端已提供 https，建议改用 https。';
}

export async function checkServerConnection(
  get: HttpGet,
  serverUrl: string,
  token: string | null | undefined,
  platform?: string | null
): Promise<ConnectionCheckResult> {
  const base = String(serverUrl || '').replace(/\/+$/, '');
  try {
    await get(`${base}/health`, { timeout: 8000 });
  } catch (error: any) {
    const status = error?.response?.status as number | undefined;
    if (!status) {
      const hint = insecureHttpHint(base, platform);
      return {
        ok: false,
        kind: 'network',
        message: `连不上 ${base}（网络错误，请检查地址、端口和协议 http/https）${hint ? `。${hint}` : ''}`
      };
    }
    // 旧服务端可能没有 /health，继续用登录接口判断
    if (status !== 404) {
      return { ok: false, kind: 'http', message: `服务器返回 ${status}，请确认地址指向 GTeam 服务端` };
    }
  }
  if (!token) {
    return { ok: false, kind: 'auth', message: '服务器可达，但本机没有登录令牌，请重新登录' };
  }
  try {
    await get(`${base}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` }, timeout: 8000 });
    return { ok: true, message: `已连接 ${base}` };
  } catch (error: any) {
    const status = error?.response?.status as number | undefined;
    if (status === 401 || status === 403) {
      return { ok: false, kind: 'auth', message: '服务器可达，但登录已失效（新地址可能是另一台服务器），请重新登录' };
    }
    if (!status) return { ok: false, kind: 'network', message: `连不上 ${base}（网络错误）` };
    return { ok: false, kind: 'http', message: `验证登录失败（HTTP ${status}）` };
  }
}

/** 网络错误（无响应）且是 http 地址时，在错误后面补上 https/ATS 提示。 */
export function appendHttpHint(message: string, serverUrl: string, error: unknown, platform?: string | null): string {
  const hasResponse = Boolean((error as any)?.response);
  if (hasResponse || !isPlainHttpUrl(serverUrl.includes('://') ? serverUrl : `http://${serverUrl}`)) return message;
  const os = platform ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  const hint = insecureHttpHint(serverUrl.includes('://') ? serverUrl : `http://${serverUrl}`, os);
  return hint ? `${message}。${hint}` : message;
}
