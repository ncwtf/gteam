import { restErrorMessage } from './specTools.js';

export type TeamErrorCode =
  | 'AUTH_EXPIRED'
  | 'TOKEN_MISSING'
  | 'TIMEOUT'
  | 'UNREACHABLE'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'HTTP_ERROR'
  | 'UNKNOWN';

export interface TeamErrorInfo {
  teamName: string;
  serverUrl: string;
  code: TeamErrorCode;
  status?: number;
  message: string;
  hint: string;
  otherTeams?: string[];
}

export function classifyTeamError(
  error: unknown,
  team: { teamName?: string; serverUrl: string },
  otherTeams?: string[]
): TeamErrorInfo {
  const teamName = team.teamName || team.serverUrl;
  const err = error as {
    code?: unknown;
    message?: unknown;
    response?: { status?: number; data?: { error?: unknown } };
  };
  const status = err?.response?.status;
  const code = typeof err?.code === 'string' ? err.code : '';
  const msg = typeof err?.message === 'string' ? err.message : '';
  const others = otherTeams?.filter((name) => name && name !== teamName && name !== team.serverUrl);
  const othersSuffix = others && others.length > 0
    ? `其他已连接团队（${others.join('、')}）不受影响，仍可继续查询。`
    : '';

  if (status === 401) {
    return {
      teamName,
      serverUrl: team.serverUrl,
      code: 'AUTH_EXPIRED',
      status: 401,
      message: `团队「${teamName}」令牌已失效（401 Unauthorized）`,
      hint: `请在 GTeam 桌面客户端重新登录 / 重新连接「${teamName}」（${team.serverUrl}）；凭据库更新后 MCP 会自动热加载。${othersSuffix}`.trim(),
      ...(others && others.length > 0 ? { otherTeams: others } : {})
    };
  }
  if (status === 403) {
    return {
      teamName,
      serverUrl: team.serverUrl,
      code: 'FORBIDDEN',
      status: 403,
      message: typeof err?.response?.data?.error === 'string' ? err.response.data.error : `无权访问团队「${teamName}」的该资源（403）`,
      hint: `请确认当前账号已是「${teamName}」对应项目组成员。${othersSuffix}`.trim(),
      ...(others && others.length > 0 ? { otherTeams: others } : {})
    };
  }
  if (code === 'ECONNABORTED' || code === 'ETIMEDOUT' || /timeout of \d+ms exceeded/i.test(msg)) {
    return {
      teamName,
      serverUrl: team.serverUrl,
      code: 'TIMEOUT',
      message: `连接团队「${teamName}」（${team.serverUrl}）超时`,
      hint: `请检查网络或服务端状态（可通过 GTEAM_API_TIMEOUT_MS 调整超时）。${othersSuffix}`.trim(),
      ...(others && others.length > 0 ? { otherTeams: others } : {})
    };
  }
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH') {
    return {
      teamName,
      serverUrl: team.serverUrl,
      code: 'UNREACHABLE',
      message: `无法连接到团队「${teamName}」（${team.serverUrl}）`,
      hint: `请检查服务器地址是否可达，或运行 gteam_doctor 自检。${othersSuffix}`.trim(),
      ...(others && others.length > 0 ? { otherTeams: others } : {})
    };
  }
  if (status === 404) {
    return {
      teamName,
      serverUrl: team.serverUrl,
      code: 'NOT_FOUND',
      status: 404,
      message: restErrorMessage(error),
      hint: '请检查目标 ID 是否正确，或确认服务端版本是否需要升级。',
      ...(others && others.length > 0 ? { otherTeams: others } : {})
    };
  }
  if (typeof status === 'number') {
    return {
      teamName,
      serverUrl: team.serverUrl,
      code: 'HTTP_ERROR',
      status,
      message: restErrorMessage(error),
      hint: `服务端返回 HTTP ${status}，请稍后重试或运行 gteam_doctor 自检。${othersSuffix}`.trim(),
      ...(others && others.length > 0 ? { otherTeams: others } : {})
    };
  }
  return {
    teamName,
    serverUrl: team.serverUrl,
    code: 'UNKNOWN',
    message: restErrorMessage(error),
    hint: `请运行 gteam_doctor 检查本地配置与连接状态。${othersSuffix}`.trim(),
    ...(others && others.length > 0 ? { otherTeams: others } : {})
  };
}

/** 格式化单团队调用失败返回：401 时输出结构化 JSON，明确指出失效团队与其他可用团队。 */
export function formatTeamToolError(
  error: unknown,
  team?: { teamName?: string; serverUrl: string },
  otherTeams?: string[]
): string {
  const status = (error as { response?: { status?: number } })?.response?.status;
  if (status === 401 && team) {
    const info = classifyTeamError(error, team, otherTeams);
    return JSON.stringify({ ok: false, error: info }, null, 2);
  }
  return restErrorMessage(error);
}
