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

/** http 地址的主机是否属于 ATS「本地网络」例外（IP、localhost、.local、无点主机名）。 */
export function isLocalNetworkHost(serverUrl: string): boolean {
  let host = '';
  try {
    host = new URL(String(serverUrl || '').trim()).hostname.toLowerCase();
  } catch {
    return false;
  }
  host = host.replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.local') || !host.includes('.') ) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true; // IPv4
  return host.includes(':'); // IPv6
}

/** 把 http 地址换成 https 的建议写法（保留主机，端口去掉让用户按管理员给的 https 端口填）。 */
export function suggestedHttpsUrl(serverUrl: string): string {
  try {
    const url = new URL(String(serverUrl || '').trim());
    return `https://${url.hostname}`;
  } catch {
    return 'https://服务器域名';
  }
}

/**
 * http 地址的提示（只对 http 地址给出）。
 * macOS 只放开了局域网（NSAllowsLocalNetworking），http 域名会被 ATS 拦截，必须改用 https。
 */
export function insecureHttpHint(serverUrl: string, platform: string | null | undefined): string {
  if (!isPlainHttpUrl(serverUrl)) return '';
  const mac = /mac|darwin|ios/i.test(String(platform || ''));
  if (mac && !isLocalNetworkHost(serverUrl)) {
    return `macOS 不允许用 http 明文连接域名（App Transport Security），请改用 https 地址，例如 ${suggestedHttpsUrl(serverUrl)}:18443（端口以管理员提供的 https 端口为准）。`;
  }
  return '当前是 http 明文地址；如服务端已提供 https，建议改用 https。';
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
