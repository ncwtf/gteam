import type { DesktopOs, McpTeam } from './ideConfigCore';
import { joinHome } from './ideConfigCore';

export const WSL_MCP_CREDENTIALS_PATH = '~/.gteam/mcp-credentials.json';

export function defaultMcpCredentialsPath(home: string, os: DesktopOs): string {
  return joinHome(home, os, '.gteam', 'mcp-credentials.json');
}

export function mcpCredentialsJson(teams: McpTeam[]): string {
  return `${JSON.stringify({
    teams: teams
      .map((team) => ({
        serverUrl: team.serverUrl.replace(/\/+$/, ''),
        token: team.token,
        teamName: team.teamName || ''
      }))
      .filter((team) => team.serverUrl && team.token)
  }, null, 2)}\n`;
}

export function removeCredentialsTeam(raw: string | null, serverUrl: string): string {
  const wanted = serverUrl.replace(/\/+$/, '');
  let teams: McpTeam[] = [];
  if (raw && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : parsed?.teams;
      if (Array.isArray(list)) teams = list as McpTeam[];
    } catch {
      teams = [];
    }
  }
  const next = teams.filter((team) => String(team.serverUrl || '').replace(/\/+$/, '') !== wanted);
  return mcpCredentialsJson(next);
}
