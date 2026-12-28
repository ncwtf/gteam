import type { SourceTeam } from './credentialLoader.js';

/**
 * 兼容 v0.6.6 / v0.6.7 原生客户端（apps/desktop-cpui）写出的旧格式 MCP 配置：
 * 只有 GTEAM_SERVER_URL 和 GTEAM_TOKEN="${GTEAM_TOKEN}"（占位符），没有 GTEAM_TEAMS。
 *
 * 规则：
 * - GTEAM_TEAMS 非空时完全不介入（行为保持不变）；
 * - GTEAM_TEAMS 缺失或为空、且 GTEAM_SERVER_URL 去空白后非空时，合成单团队配置；
 * - GTEAM_TOKEN 只有在非空且不是占位符（${GTEAM_TOKEN} / $GTEAM_TOKEN / %GTEAM_TOKEN%）时才作为内联令牌，
 *   否则不设置 token，交给 gteam-cred 从系统凭据库读取。
 */

export function hasTeamsEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(String(env.GTEAM_TEAMS ?? '').trim());
}

export function isPlaceholderToken(value: string | undefined): boolean {
  const token = String(value ?? '').trim().replace(/^["']|["']$/g, '').trim();
  if (!token) return false;
  return /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(token) || /^%[A-Za-z_][A-Za-z0-9_]*%$/.test(token);
}

/** 旧格式环境变量合成的单团队配置；不适用时返回 null。 */
export function legacyTeamsFromEnv(env: NodeJS.ProcessEnv = process.env): SourceTeam[] | null {
  if (hasTeamsEnv(env)) return null;
  const serverUrl = String(env.GTEAM_SERVER_URL ?? '').trim();
  if (!serverUrl) return null;
  const team: SourceTeam = { serverUrl };
  const teamName = String(env.GTEAM_TEAM_NAME ?? '').trim();
  if (teamName) team.teamName = teamName;
  const token = String(env.GTEAM_TOKEN ?? '').trim();
  if (token && !isPlaceholderToken(token)) team.token = token;
  return [team];
}
