import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface CredentialTeam {
  serverUrl: string;
  token: string;
  teamName?: string;
  credentialUrl?: string;
}

export function canonicalServerUrl(serverUrl: string): string {
  return String(serverUrl || '').trim().replace(/\/+$/, '');
}

export function credHelperNames(execPath = process.execPath): string[] {
  const ext = process.platform === 'win32' || execPath.toLowerCase().endsWith('.exe') ? '.exe' : '';
  const names = [`gteam-cred${ext}`, 'gteam-cred.exe', 'gteam-cred'];
  const triples = [
    'x86_64-pc-windows-msvc',
    'aarch64-pc-windows-msvc',
    'x86_64-unknown-linux-gnu',
    'aarch64-unknown-linux-gnu',
    'x86_64-apple-darwin',
    'aarch64-apple-darwin',
  ];
  for (const triple of triples) {
    const suffix = triple.includes('windows') ? '.exe' : '';
    names.push(`gteam-cred-${triple}${suffix}`);
  }
  return [...new Set(names)];
}

export function credHelperCandidates(env = process.env, execPath = process.execPath): string[] {
  const paths: string[] = [];
  const push = (value?: string) => {
    if (value && !paths.includes(value)) paths.push(value);
  };
  if (env.GTEAM_CRED_HELPER) push(env.GTEAM_CRED_HELPER);
  const dir = path.dirname(execPath);
  const parent = path.dirname(dir);
  for (const name of credHelperNames(execPath)) {
    push(path.join(dir, name));
    push(path.join(dir, 'binaries', name));
    push(path.join(parent, name));
    push(path.join(parent, 'binaries', name));
  }
  return paths;
}

export function resolveCredHelper(env = process.env, execPath = process.execPath): string | undefined {
  return credHelperCandidates(env, execPath).find((candidate) => {
    try {
      return fs.existsSync(candidate) && fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

/** 调用系统凭据助手；找不到条目时返回空字符串，不把令牌写进日志。 */
export function readKeyringToken(serverUrl: string, helper?: string, env = process.env, execPath = process.execPath): string {
  const url = canonicalServerUrl(serverUrl);
  if (!url) return '';
  const command = helper || resolveCredHelper(env, execPath);
  if (!command) return '';
  const result = spawnSync(command, ['get', url], {
    encoding: 'utf8',
    timeout: 8000,
    windowsHide: true,
  });
  if (result.status !== 0) return '';
  return String(result.stdout || '').trim();
}

export function mergeTeamsWithCredentials<T extends { serverUrl: string; token?: string; teamName?: string; credentialUrl?: string }>(
  teams: T[],
  options?: { helper?: string; env?: NodeJS.ProcessEnv; execPath?: string }
): Array<T & { token: string }> {
  const env = options?.env || process.env;
  const helper = options?.helper || resolveCredHelper(env, options?.execPath);
  return teams.map((team) => {
    const url = canonicalServerUrl(team.serverUrl);
    const credentialUrl = canonicalServerUrl(team.credentialUrl || '');
    const inline = String(team.token || '').trim();
    const token = inline
      || readKeyringToken(url, helper, env, options?.execPath)
      || (credentialUrl && credentialUrl !== url ? readKeyringToken(credentialUrl, helper, env, options?.execPath) : '');
    return { ...team, serverUrl: url, token };
  });
}

export function publicTeams<T extends {
  serverUrl: string;
  token?: string;
  teamName?: string;
  credentialUrl?: string;
  agentId?: string;
  agentName?: string;
}>(
  teams: T[]
): Array<{ serverUrl: string; teamName: string; credentialUrl?: string; agentId?: string; agentName?: string }> {
  return teams.map((team) => {
    const serverUrl = canonicalServerUrl(team.serverUrl);
    const credentialUrl = canonicalServerUrl(team.credentialUrl || '');
    const row: { serverUrl: string; teamName: string; credentialUrl?: string; agentId?: string; agentName?: string } = {
      serverUrl,
      teamName: String(team.teamName || '')
    };
    if (credentialUrl && credentialUrl !== serverUrl) row.credentialUrl = credentialUrl;
    if (String(team.agentId || '').trim()) row.agentId = String(team.agentId).trim();
    if (String(team.agentName || '').trim()) row.agentName = String(team.agentName).trim();
    return row;
  });
}

/** @deprecated 仅用于清理旧的明文凭据文件，不再作为令牌来源。 */
export function defaultCredentialsPath(configDir?: string): string {
  if (process.env.GTEAM_CREDENTIALS_FILE) return process.env.GTEAM_CREDENTIALS_FILE;
  const root = configDir || process.env.GTEAM_CONFIG_DIR || path.join(os.homedir(), '.gteam');
  return path.join(root, 'mcp-credentials.json');
}
