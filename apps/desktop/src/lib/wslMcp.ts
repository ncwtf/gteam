import type { McpServerEntry, McpTeam } from './ideConfigCore';
import { mcpEntry, teamsForMcp, upsertJsonMcp, type McpLaunch } from './ideConfigCore';
import type { TeamConnection } from '@gteam/shared';
import { loadMcpAgentChoices } from './mcpAgentChoice';

export const WSL_MCP_COMMAND = '~/.local/share/gteam/gteam-mcp';
export const WSL_CURSOR_MCP_PATH = '~/.cursor/mcp.json';
export const WSL_LINUX_CONFIG_PATHS = [
  '.cursor/mcp.json',
  '.claude.json',
  '.codex/config.toml',
  '.codebuddy/.mcp.json',
] as const;

export type WslDistro = {
  name: string;
  running: boolean;
  isDefault: boolean;
  version?: string;
};

const SKIP_DISTROS = new Set(['docker-desktop', 'docker-desktop-data']);

export function isIpAddress(host: string): boolean {
  if (/^\[\s*[0-9a-fA-F:]+\s*\]$/.test(host)) return true;
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host)) {
    return host.split('.').every((part) => {
      const n = Number(part);
      return n >= 0 && n <= 255;
    });
  }
  return false;
}

export function isLoopbackHost(host: string): boolean {
  const value = host.replace(/^\[|\]$/g, '').toLowerCase();
  return value === 'localhost' || value === '127.0.0.1' || value === '::1' || value === '0.0.0.0';
}

/**
 * 把服务地址写成 WSL 能访问的地址：
 * - `https://` 保留原域名，不改写成 IP，避免 TLS SNI / 证书 SAN 不匹配以及代理 IP 失效；
 * - `http://` 下的局域网/mDNS 域名（如 qkk.local）或回环地址改写成解析出的 IP。
 */
export function wslReachableServerUrl(serverUrl: string, resolvedIp?: string | null): string {
  const trimmed = serverUrl.trim();
  try {
    const url = new URL(trimmed);
    const host = url.hostname;
    if (url.protocol === 'https:') {
      return url.toString().replace(/\/+$/, '');
    }
    if (isIpAddress(host) && !isLoopbackHost(host)) {
      return url.toString().replace(/\/+$/, '');
    }
    const ip = resolvedIp?.trim();
    if (ip && isIpAddress(ip) && !isLoopbackHost(ip)) {
      url.hostname = ip;
      return url.toString().replace(/\/+$/, '');
    }
  } catch {
    // 非法 URL 保持原样，由调用方报错。
  }
  return trimmed.replace(/\/+$/, '');
}

export function canWslReachServerUrl(serverUrl: string, resolvedIp?: string | null): boolean {
  const reachable = wslReachableServerUrl(serverUrl, resolvedIp);
  try {
    const parsed = new URL(reachable);
    const host = parsed.hostname;
    if (!host || isLoopbackHost(host)) return false;
    if (parsed.protocol === 'https:') return true;
    return isIpAddress(host) || Boolean(resolvedIp?.trim());
  } catch {
    return false;
  }
}

export function rewriteTeamsForWsl(teams: McpTeam[], resolveHost: (host: string) => string | null | undefined): McpTeam[] {
  return teams.map((team) => {
    let host = '';
    let isHttps = false;
    try {
      const parsed = new URL(team.serverUrl);
      host = parsed.hostname;
      isHttps = parsed.protocol === 'https:';
    } catch {
      host = '';
    }
    const ip = isHttps
      ? null
      : (host && !isIpAddress(host) ? resolveHost(host) : (isLoopbackHost(host) ? resolveHost(host) : host));
    const original = team.serverUrl.replace(/\/+$/, '');
    const serverUrl = wslReachableServerUrl(team.serverUrl, ip || null);
    const next: McpTeam = { ...team, serverUrl };
    if (serverUrl !== original) next.credentialUrl = original;
    return next;
  });
}

export function wslMcpEntry(
  connections: TeamConnection[],
  activeConnectionId: string | null,
  resolveHost: (host: string) => string | null | undefined,
  credHelper?: string,
): McpServerEntry {
  const { teams, defaultTeam } = teamsForMcp(connections, activeConnectionId, loadMcpAgentChoices());
  const rewritten = rewriteTeamsForWsl(teams, resolveHost);
  const launch: McpLaunch = { command: WSL_MCP_COMMAND, args: [] };
  return mcpEntry(launch, rewritten, defaultTeam, { credHelper });
}

export function mergeWslCursorConfig(existing: string | null, entry: McpServerEntry): string {
  return upsertJsonMcp(existing, entry);
}

export function stripUtf16Bom(text: string): string {
  return text.replace(/^\uFEFF/, '');
}

export function decodeWslListBuffer(bytes: Uint8Array): string {
  if (bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] !== 0 && bytes[1] === 0))) {
    const count = Math.floor(bytes.length / 2);
    const units = new Uint16Array(count);
    const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
    for (let i = 0; i < count; i += 1) units[i] = view.getUint16(i * 2, true);
    return stripUtf16Bom(String.fromCharCode(...units));
  }
  return stripUtf16Bom(new TextDecoder('utf-8').decode(bytes));
}

export function parseWslListOutput(text: string): WslDistro[] {
  const lines = stripUtf16Bom(text).replace(/\r/g, '').split('\n');
  const distros: WslDistro[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^NAME\b/i.test(line) || /^Subscriptions/i.test(line)) continue;
    if (/没有可分发|no (installed|registered)/i.test(line)) continue;
    let isDefault = line.startsWith('*');
    const body = (isDefault ? line.slice(1) : line).trim();
    const parts = body.split(/\s+/);
    if (parts.length === 0 || !parts[0]) continue;
    const name = parts[0];
    if (SKIP_DISTROS.has(name.toLowerCase())) continue;
    if (/^wsl(?:\.exe)?$/i.test(name) && parts.length === 1) continue;
    let running = false;
    let version: string | undefined;
    if (parts.length >= 2) {
      const state = parts[1].toLowerCase();
      running = state === 'running' || state === 'started';
      if (parts[2]) version = parts[2];
    }
    distros.push({ name, running, isDefault, version });
  }
  return distros;
}

export function windowsPathToWsl(winPath: string): string {
  let normalized = winPath.replace(/\\/g, '/');
  if (normalized.startsWith('//?/')) normalized = normalized.slice(4);
  else if (normalized.startsWith('//./')) normalized = normalized.slice(4);
  normalized = normalized.replace(/\/+/g, '/');
  const match = /^([a-zA-Z]):(\/.*)?$/.exec(normalized);
  if (!match) return normalized;
  const rest = match[2] || '';
  return `/mnt/${match[1].toLowerCase()}${rest}`;
}

export function wslInstallHomeFiles(): { binary: string; config: string } {
  return { binary: WSL_MCP_COMMAND, config: WSL_CURSOR_MCP_PATH };
}

/** Windows 写入 IDE/MCP 配置时，同时把 Linux sidecar 写入各 WSL 发行版的 Cursor mcp.json。 */
export function shouldAlsoConfigureWsl(os: string): boolean {
  return os === 'windows';
}

export function summarizeWslConfigureResults(
  results: Array<{ distro: string; success: boolean; message: string }>,
): { success: boolean; message: string } {
  if (results.length === 0) {
    return { success: true, message: '未检测到 WSL 发行版，已跳过 WSL 配置' };
  }
  const ok = results.filter((item) => item.success);
  const fail = results.filter((item) => !item.success);
  if (fail.length === 0) {
    return {
      success: true,
      message: `同时已写入 WSL（${ok.map((item) => item.distro).join('、')}）的 Cursor mcp.json`,
    };
  }
  if (ok.length === 0) {
    return {
      success: false,
      message: `WSL 写入失败：${fail.map((item) => `${item.distro}: ${item.message}`).join('；')}`,
    };
  }
  return {
    success: false,
    message: `部分写入成功（${ok.map((item) => item.distro).join('、')}），失败：${fail
      .map((item) => `${item.distro}: ${item.message}`)
      .join('；')}`,
  };
}

/** 写入前检查：mcp.json 里的 GTEAM_TEAMS 不得带令牌。 */
export function mcpJsonContainsToken(mcpJson: string): boolean {
  try {
    const doc = JSON.parse(mcpJson) as {
      mcpServers?: { gteam?: { env?: { GTEAM_TEAMS?: unknown } } };
    };
    const raw = doc?.mcpServers?.gteam?.env?.GTEAM_TEAMS;
    const teams = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!Array.isArray(teams)) return false;
    return teams.some((team) => team && typeof team === 'object' && typeof (team as { token?: unknown }).token === 'string' && (team as { token: string }).token.length > 0);
  } catch {
    return /"token"\s*:/.test(mcpJson);
  }
}

export function assertMcpJsonHasNoToken(mcpJson: string): void {
  if (mcpJsonContainsToken(mcpJson)) {
    throw new Error('mcp.json 里不能写入令牌');
  }
}

export type WslTagKind = 'ok' | 'off' | 'wait' | 'fail';
export type WslSyncTag = { label: string; kind: WslTagKind };

/** 设置页 IDE 标题旁的小标签。未检测到发行版时不显示。 */
export function summarizeWslTag(
  inspections: Array<{ distro: { running: boolean }; status: string; inspectNote?: string }>,
  checking: boolean,
  error = '',
): WslSyncTag | null {
  if (checking && inspections.length === 0 && !error) return { label: 'WSL 检查中', kind: 'wait' };
  if (error) return { label: 'WSL 检查失败', kind: 'fail' };
  if (inspections.length === 0) return null;
  const runnable = inspections.filter((item) => item.distro.running && !item.inspectNote);
  const configured = runnable.filter((item) => item.status === 'configured');
  if (runnable.length === 0) return { label: 'WSL 未检查', kind: 'off' };
  if (configured.length === runnable.length) return { label: 'WSL 已同步', kind: 'ok' };
  if (configured.length === 0) return { label: 'WSL 未同步', kind: 'off' };
  return { label: 'WSL 未全部同步', kind: 'fail' };
}

/**
 * Windows 上「一键配置」先写本机 IDE 配置，再顺带写 WSL。
 * - WSL 根本用不了（没装 WSL、wsl.exe 超时或报错、没有发行版）：整次调用会抛错。本机已经写成功，
 *   这时整体算成功，只在提示里说明 WSL 没配置；以前这种情况会把成功的本机写入显示成「写入失败」。
 * - WSL 可用但写入失败：保持原有约定，整体记为失败（用户需要知道 WSL 里没配好），
 *   提示以「已写入 <本机路径>」开头，说明本机那份是好的。
 */
export function combineNativeAndWsl(
  nativeMessage: string,
  wsl: { success: boolean; message: string } | { error: unknown },
): { success: boolean; message: string } {
  if ('error' in wsl) {
    const detail = wsl.error instanceof Error ? wsl.error.message : String(wsl.error);
    return { success: true, message: `${nativeMessage}；WSL 未配置（${detail || '无法访问 WSL'}），不影响 Windows 上的 IDE` };
  }
  return { success: wsl.success, message: `${nativeMessage}；${wsl.message}` };
}
