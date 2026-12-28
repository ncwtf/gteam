import fs from 'node:fs';
import os from 'node:os';
import type { AxiosInstance } from 'axios';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { resolveCredHelper } from './credentials.js';
import { hasTeamsEnv, legacyTeamsFromEnv } from './legacyEnv.js';
import { classifyTeamError } from './teamErrors.js';

export const gteamDoctorTool: Tool = {
  name: 'gteam_doctor',
  description:
    '诊断本机 GTeam MCP 配置、环境（Windows/WSL/Linux/macOS）、凭据助手与各已连接团队的连通性和登录状态，给出可执行修复指引（绝不输出任何 Token、密码或密钥）。也支持旧别名 doctor。',
  inputSchema: {
    type: 'object',
    properties: {
      team: {
        type: 'string',
        description: '可选：仅诊断指定团队（serverUrl 或 teamName）；省略则诊断全部已配置团队'
      }
    },
    required: []
  }
};

export interface DoctorTeamConfig {
  serverUrl: string;
  token: string;
  teamName?: string;
}

export interface RunDoctorInput {
  teams: DoctorTeamConfig[];
  defaultTeam?: string;
  getApiClient: (teamIdentifier?: string) => { api: AxiosInstance; teamConfig: DoctorTeamConfig };
  targetTeam?: string;
  env?: NodeJS.ProcessEnv;
  mcpVersion: string;
  profile: string;
  toolCount: number;
  compactToolNames: readonly string[];
}

function detectIsWsl(env: NodeJS.ProcessEnv): boolean {
  if (process.platform !== 'linux') return false;
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  try {
    const ver = fs.readFileSync('/proc/version', 'utf8').toLowerCase();
    return ver.includes('microsoft') || ver.includes('wsl');
  } catch {
    return false;
  }
}

export async function runGteamDoctor(input: RunDoctorInput) {
  const env = input.env ?? process.env;
  const isWsl = detectIsWsl(env);
  const credHelperPath = resolveCredHelper(env);
  const credHelperExists = credHelperPath ? fs.existsSync(credHelperPath) : false;

  const selectedTeams = input.targetTeam
    ? input.teams.filter(
        (t) => t.serverUrl === input.targetTeam || t.teamName === input.targetTeam
      )
    : input.teams;

  if (input.targetTeam && selectedTeams.length === 0) {
    throw new Error(`未找到团队: ${input.targetTeam}`);
  }

  const allTeamNames = input.teams.map((t) => t.teamName || t.serverUrl);

  const teamResults = await Promise.all(
    selectedTeams.map(async (team) => {
      const teamName = team.teamName || team.serverUrl;
      const isDefault =
        team.serverUrl === input.defaultTeam || team.teamName === input.defaultTeam;
      const hasToken = Boolean(team.token && team.token.trim());
      if (!hasToken) {
        return {
          teamName,
          serverUrl: team.serverUrl,
          isDefault,
          hasToken: false,
          connectivity: 'skipped' as const,
          auth: 'missing_token' as const,
          code: 'TOKEN_MISSING' as const,
          latencyMs: 0,
          user: null,
          hint: `未从系统凭据库读取到「${teamName}」的令牌。请先在 GTeam 桌面客户端登录该服务器，并检查 GTEAM_CRED_HELPER 是否指向有效的 gteam-cred 可执行文件。`
        };
      }

      const started = Date.now();
      try {
        const { api } = input.getApiClient(team.serverUrl);
        const res = await api.get('/api/auth/me');
        const latencyMs = Date.now() - started;
        const userData = res.data?.data ?? res.data?.user ?? res.data ?? null;
        return {
          teamName,
          serverUrl: team.serverUrl,
          isDefault,
          hasToken: true,
          connectivity: 'ok' as const,
          auth: 'ok' as const,
          code: 'OK' as const,
          latencyMs,
          user: userData && typeof userData === 'object'
            ? {
                id: (userData as any).id ?? null,
                name: (userData as any).name ?? null,
                email: (userData as any).email ?? null
              }
            : null,
          hint: null
        };
      } catch (error) {
        const latencyMs = Date.now() - started;
        const info = classifyTeamError(error, team, allTeamNames);
        const connectivity =
          info.code === 'TIMEOUT'
            ? 'timeout'
            : info.code === 'UNREACHABLE'
              ? 'unreachable'
              : info.code === 'AUTH_EXPIRED' || info.code === 'FORBIDDEN' || info.code === 'HTTP_ERROR'
                ? 'ok'
                : 'error';
        const auth =
          info.code === 'AUTH_EXPIRED'
            ? 'expired'
            : info.code === 'FORBIDDEN'
              ? 'forbidden'
              : 'error';
        return {
          teamName,
          serverUrl: team.serverUrl,
          isDefault,
          hasToken: true,
          connectivity,
          auth,
          code: info.code,
          status: info.status ?? null,
          latencyMs,
          user: null,
          message: info.message,
          hint: info.hint
        };
      }
    })
  );

  const healthyTeams = teamResults.filter((t) => t.code === 'OK').length;
  const unhealthyTeams = teamResults.length - healthyTeams;

  const warnings: string[] = [];
  if (isWsl && credHelperPath && !credHelperPath.endsWith('.exe')) {
    warnings.push('当前处于 WSL 环境，建议将 GTEAM_CRED_HELPER 指向 Windows 侧的 /mnt/<drive>/.../gteam-cred.exe，以便读取 Windows 凭据管理器中的登录态。');
  }
  if (credHelperPath && !credHelperExists) {
    warnings.push(`GTEAM_CRED_HELPER 指向的路径不存在：${credHelperPath}`);
  }
  if (!hasTeamsEnv(env) && Boolean(legacyTeamsFromEnv(env))) {
    warnings.push('当前正在使用旧环境变量 GTEAM_SERVER_URL 兼容模式；建议迁移到 GTEAM_TEAMS + GTEAM_CRED_HELPER（不要把 Token 写进 mcp.json）。');
  }

  return {
    ok: unhealthyTeams === 0 && teamResults.length > 0,
    anyHealthy: healthyTeams > 0,
    healthyTeams,
    unhealthyTeams,
    mcp: {
      version: input.mcpVersion,
      profile: input.profile,
      toolCount: input.toolCount,
      compactTools: [...input.compactToolNames],
      legacyAliasesSupported: true,
      defaultWrapUp: 'report_progress (or gteam_tasks action=report_progress)'
    },
    runtime: {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      isWsl,
      hostname: os.hostname()
    },
    config: {
      hasTeamsEnv: hasTeamsEnv(env),
      usedLegacyEnv: !hasTeamsEnv(env) && Boolean(legacyTeamsFromEnv(env)),
      defaultTeam: input.defaultTeam ?? null,
      teamCount: input.teams.length,
      credHelper: {
        configured: Boolean(env.GTEAM_CRED_HELPER),
        path: credHelperPath,
        exists: credHelperExists
      }
    },
    teams: teamResults,
    warnings
  };
}
