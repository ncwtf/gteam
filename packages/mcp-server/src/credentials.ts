import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface CredentialTeam {
  serverUrl: string;
  token: string;
  teamName?: string;
}

export function defaultCredentialsPath(configDir?: string): string {
  if (process.env.GTEAM_CREDENTIALS_FILE) return process.env.GTEAM_CREDENTIALS_FILE;
  const root = configDir || process.env.GTEAM_CONFIG_DIR || path.join(os.homedir(), '.gteam');
  return path.join(root, 'mcp-credentials.json');
}

export function canonicalServerUrl(serverUrl: string): string {
  return String(serverUrl || '').trim().replace(/\/+$/, '');
}

function readCredentialsFile(filePath: string): CredentialTeam[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const teams = Array.isArray(parsed) ? parsed : parsed?.teams;
    if (!Array.isArray(teams)) return [];
    return teams
      .map((item) => ({
        serverUrl: canonicalServerUrl((item as CredentialTeam)?.serverUrl),
        token: String((item as CredentialTeam)?.token || ''),
        teamName: String((item as CredentialTeam)?.teamName || '')
      }))
      .filter((item) => item.serverUrl && item.token);
  } catch {
    return [];
  }
}

export function loadCredentialTeams(configDir?: string): CredentialTeam[] {
  return readCredentialsFile(defaultCredentialsPath(configDir));
}

export function publicTeams<T extends { serverUrl: string; token?: string; teamName?: string }>(
  teams: T[]
): Array<{ serverUrl: string; teamName: string }> {
  return teams.map((team) => ({
    serverUrl: canonicalServerUrl(team.serverUrl),
    teamName: String(team.teamName || '')
  }));
}

/** 环境变量里的团队可以没有令牌；从凭据文件补上。环境里若仍带令牌（旧配置），继续可用。 */
export function mergeTeamsWithCredentials<T extends { serverUrl: string; token?: string; teamName?: string }>(
  teams: T[],
  configDir?: string
): Array<T & { token: string }> {
  const stored = loadCredentialTeams(configDir);
  return teams.map((team) => {
    const url = canonicalServerUrl(team.serverUrl);
    const inline = String(team.token || '').trim();
    const matched = stored.find((item) => item.serverUrl === url)
      || stored.find((item) => item.teamName && item.teamName === team.teamName);
    const token = inline || matched?.token || '';
    return { ...team, serverUrl: url, token };
  });
}
