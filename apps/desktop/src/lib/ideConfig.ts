import { homeDir } from '@tauri-apps/api/path';
import { invoke } from '@tauri-apps/api/core';
import { exists, mkdir, readTextFile, remove, writeTextFile } from '@tauri-apps/plugin-fs';
import { platform } from '@tauri-apps/plugin-os';
import type { TeamConnection } from '@gteam/shared';
import {
  claudeCodeStatus,
  codeBuddyStatus,
  codeBuddyWritePath,
  codexStatus,
  commandPaths,
  ideTargets,
  jsonStatus,
  mcpEntry,
  normalizeEntry,
  parentDir,
  readCodexGteam,
  stripVerbatimPrefix,
  removeClaudeConfig,
  removeCodexConfig,
  removeJsonMcp,
  teamsForMcp,
  upsertClaudeConfig,
  upsertCodexConfig,
  upsertJsonMcp,
  type CodeBuddyFile,
  type DesktopOs,
  type ExpectedMcpConfig,
  type IdeConfigStatus,
  type IdeId,
  type IdeTarget,
  type McpLaunch,
  type McpServerEntry,
} from './ideConfigCore';
import {
  WSL_LINUX_CONFIG_PATHS,
  WSL_MCP_COMMAND,
  assertMcpJsonHasNoToken,
  isIpAddress,
  isLoopbackHost,
  mergeWslCursorConfig,
  parseWslListOutput,
  shouldAlsoConfigureWsl,
  summarizeWslConfigureResults,
  combineNativeAndWsl,
  wslMcpEntry,
  wslReachableServerUrl,
  type WslDistro,
  rewriteTeamsForWsl,
  windowsPathToWsl,
} from './wslMcp';
import { appendQuarantineWarning, type QuarantineStatus } from './quarantineCore';
import { defaultMcpCredentialsPath } from './mcpCredentials';
import { loadMcpAgentChoices } from './mcpAgentChoice';
import { storeTeamToken } from './keyring';

export type { IdeConfigStatus, IdeId, IdeTarget };
export { shouldAlsoConfigureWsl, summarizeWslConfigureResults } from './wslMcp';

export interface IdeInspection extends IdeTarget {
  status: IdeConfigStatus;
  configPath: string;
}

function desktopOs(value: string): DesktopOs {
  if (value === 'windows' || value === 'macos' || value === 'linux') return value;
  return 'linux';
}

async function currentOs(): Promise<DesktopOs> {
  return desktopOs(platform());
}

export async function resolveMcpLaunch(): Promise<McpLaunch> {
  if (inTauri()) {
    try {
      // The command written into Cursor's mcp.json is this absolute path.
      // Installed builds resolve gteam-mcp(.exe) beside the app, not the
      // target-triple filename used before packaging.
      const command = await invoke<string>('mcp_server_path');
      if (command) return { command: stripVerbatimPrefix(command), args: [] };
    } catch (error) {
      if (!import.meta.env.DEV) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(message || '未找到随应用安装的 MCP 程序');
      }
    }
  }
  if (import.meta.env.DEV) {
    const home = (await homeDir()).replace(/[\\/]+$/, '');
    const sep = home.includes('\\') ? '\\' : '/';
    return {
      command: 'node',
      args: [`${home}${sep}gteam${sep}packages${sep}mcp-server${sep}dist${sep}cli.js`],
    };
  }
  throw new Error('未找到随应用安装的 MCP 程序，请重新安装 gteam');
}

function inTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

async function pathExists(filePath: string): Promise<boolean> {
  if (!filePath) return false;
  if (inTauri()) {
    try {
      const [existsOnDisk] = await invoke<boolean[]>('paths_exist', { paths: [filePath] });
      return Boolean(existsOnDisk);
    } catch {
      // Fall through to the fs plugin for paths inside the home scope.
    }
  }
  try {
    return await exists(filePath);
  } catch {
    return false;
  }
}

async function pathExistsMap(paths: string[]): Promise<(filePath: string) => boolean> {
  const unique = [...new Set(paths)];
  const found = new Map<string, boolean>();
  if (unique.length === 0) return () => false;
  if (inTauri()) {
    try {
      const flags = await invoke<boolean[]>('paths_exist', { paths: unique });
      unique.forEach((filePath, index) => found.set(filePath, Boolean(flags[index])));
      return (filePath) => found.get(filePath) ?? false;
    } catch {
      // checked one by one below
    }
  }
  await Promise.all(
    unique.map(async (filePath) => {
      found.set(filePath, await pathExists(filePath));
    }),
  );
  return (filePath) => found.get(filePath) ?? false;
}

async function readIfExists(filePath: string): Promise<string | null> {
  if (!(await exists(filePath))) return null;
  return readTextFile(filePath);
}

function expectedConfig(connections: TeamConnection[], activeConnectionId: string | null, launch: McpLaunch): ExpectedMcpConfig {
  const { teams, defaultTeam } = teamsForMcp(connections, activeConnectionId, loadMcpAgentChoices());
  return { launch, teams, defaultTeam };
}

async function resolveCredHelper(): Promise<string | undefined> {
  if (!inTauri()) return undefined;
  try {
    const command = await invoke<string>('cred_helper_path');
    return command ? stripVerbatimPrefix(command) : undefined;
  } catch {
    return undefined;
  }
}

function entryFor(
  connections: TeamConnection[],
  activeConnectionId: string | null,
  launch: McpLaunch,
  credHelper?: string,
): McpServerEntry {
  const { teams, defaultTeam } = teamsForMcp(connections, activeConnectionId, loadMcpAgentChoices());
  return mcpEntry(launch, teams, defaultTeam, { credHelper });
}

async function deleteLegacyCredentialsFile(home: string, os: DesktopOs): Promise<void> {
  const filePath = defaultMcpCredentialsPath(home, os);
  if (!(await exists(filePath).catch(() => false))) return;
  await remove(filePath);
}

export async function inspectIdes(
  connections: TeamConnection[],
  activeConnectionId: string | null,
): Promise<IdeInspection[]> {
  const os = await currentOs();
  const home = await homeDir();
  const targets = ideTargets(os, home);
  let launch: McpLaunch | null = null;
  try {
    launch = await resolveMcpLaunch();
  } catch {
    launch = null;
  }
  const expected = launch
    ? expectedConfig(connections, activeConnectionId, launch)
    : expectedConfig(connections, activeConnectionId, { command: '', args: [] });

  const inspections: IdeInspection[] = [];
  for (const target of targets) {
    const files = await Promise.all(
      target.paths.map(async (filePath) => ({
        path: filePath,
        exists: await exists(filePath).catch(() => false),
        text: null as string | null,
      })),
    );
    for (const file of files) {
      if (file.exists) file.text = await readTextFile(file.path);
    }
    const texts = files.map((file) => file.text ?? '');
    const pathArgs = collectCommandPaths(target.id, files.map((file) => (file.exists ? file.text : null)));
    const existsAt = await pathExistsMap(pathArgs);
    let status: IdeConfigStatus = 'unconfigured';
    if (!launch) {
      status = texts.some((text) => text.includes('"gteam"') || text.includes('mcp_servers.gteam'))
        ? 'needs_repair'
        : 'unconfigured';
    } else if (target.id === 'claude-code') {
      status = claudeCodeStatus(files[0].exists ? files[0].text : null, expected, existsAt);
    } else if (target.id === 'codex') {
      status = codexStatus(files[0].exists ? files[0].text : null, expected, existsAt);
    } else if (target.id === 'codebuddy') {
      status = codeBuddyStatus(files, expected, existsAt);
    } else {
      status = jsonStatus(files[0].exists ? files[0].text : null, expected, existsAt);
    }
    const configPath = target.id === 'codebuddy' ? codeBuddyWritePath(files) : target.paths[0];
    inspections.push({ ...target, status, configPath });
  }
  return inspections;
}

function collectCommandPaths(id: IdeId, texts: Array<string | null>): string[] {
  const paths: string[] = [];
  for (const text of texts) {
    if (!text) continue;
    try {
      if (id === 'codex') {
        const entry = readCodexGteam(text);
        if (entry) paths.push(...commandPaths(entry));
        continue;
      }
      const doc = JSON.parse(text) as { mcpServers?: { gteam?: unknown }; projects?: Record<string, { mcpServers?: { gteam?: unknown } }> };
      const entries = [normalizeEntry(doc?.mcpServers?.gteam)];
      for (const project of Object.values(doc?.projects ?? {})) {
        entries.push(normalizeEntry(project?.mcpServers?.gteam));
      }
      for (const entry of entries) {
        if (entry) paths.push(...commandPaths(entry));
      }
    } catch {
      // The status helpers report a file that cannot be parsed.
    }
  }
  return paths;
}


async function writeConfig(filePath: string, contents: string): Promise<void> {
  await mkdir(parentDir(filePath), { recursive: true });
  await writeTextFile(filePath, contents);
}


export async function configureAllWslCursors(
  connections: TeamConnection[],
  activeConnectionId: string | null,
): Promise<{
  success: boolean;
  message: string;
  results: Array<{ distro: string; success: boolean; message: string }>;
}> {
  const distros = await listWslDistros();
  const results: Array<{ distro: string; success: boolean; message: string }> = [];
  for (const distro of distros) {
    const result = await configureWslCursor(distro.name, connections, activeConnectionId);
    results.push({ distro: distro.name, success: result.success, message: result.message });
  }
  return { ...summarizeWslConfigureResults(results), results };
}

export interface ConfigureResult {
  success: boolean;
  message: string;
  /** macOS：写完配置后检测到的隔离标记状态（只读检测）。其他平台为空。 */
  quarantine?: QuarantineStatus;
}

/** 只读检测，永远不会移除标记。失败（不在 Tauri 里、命令不可用）返回 null。 */
export async function fetchQuarantineStatus(): Promise<QuarantineStatus | null> {
  if (!inTauri()) return null;
  try {
    return await invoke<QuarantineStatus>('quarantine_status');
  } catch {
    return null;
  }
}

/**
 * 本机配置已经写成功之后的收尾：
 * - Windows：顺带写 WSL，但 WSL 的失败只做提示，不能把本机的成功显示成失败；
 * - macOS：检测 gteam-mcp / gteam.app 是否仍带 com.apple.quarantine，有就警告并给出命令（不自动移除）。
 */
async function finishConfigure(
  os: DesktopOs,
  nativeMessage: string,
  connections: TeamConnection[],
  activeConnectionId: string | null,
): Promise<ConfigureResult> {
  let result = { success: true, message: nativeMessage };
  if (shouldAlsoConfigureWsl(os)) {
    try {
      const wsl = await configureAllWslCursors(connections, activeConnectionId);
      result = combineNativeAndWsl(nativeMessage, wsl);
    } catch (error) {
      result = combineNativeAndWsl(nativeMessage, { error });
    }
  }
  if (os === 'macos') {
    const quarantine = await fetchQuarantineStatus();
    if (quarantine) {
      return { ...result, message: appendQuarantineWarning(result.message, quarantine), quarantine };
    }
  }
  return result;
}

export async function configureIde(
  id: IdeId,
  connections: TeamConnection[],
  activeConnectionId: string | null,
): Promise<ConfigureResult> {
  if (connections.length === 0) {
    return { success: false, message: '请先添加团队，再配置 IDE' };
  }
  try {
    const launch = await resolveMcpLaunch();
    const credHelper = await resolveCredHelper();
    const entry = entryFor(connections, activeConnectionId, launch, credHelper);
    const os = await currentOs();
    const home = await homeDir();
    const target = ideTargets(os, home).find((item) => item.id === id);
    if (!target) return { success: false, message: '未知的 IDE' };

    if (id === 'codebuddy') {
      const files: CodeBuddyFile[] = await Promise.all(
        target.paths.map(async (filePath) => ({
          path: filePath,
          exists: await exists(filePath).catch(() => false),
          text: null,
        })),
      );
      for (const file of files) {
        if (file.exists) file.text = await readTextFile(file.path);
      }
      const destination = codeBuddyWritePath(files);
      const current = files.find((file) => file.path === destination);
      await writeConfig(destination, upsertJsonMcp(current?.exists ? current.text : null, entry));
      for (const file of files) {
        if (file.path === destination || !file.exists || file.text === null) continue;
        if (!file.text.includes('"gteam"')) continue;
        await writeConfig(file.path, removeJsonMcp(file.text));
      }
      await deleteLegacyCredentialsFile(home, os).catch(() => undefined);
      return finishConfigure(os, `已写入 ${destination}`, connections, activeConnectionId);
    }

    const filePath = target.paths[0];
    const current = await readIfExists(filePath);
    const next =
      id === 'claude-code'
        ? upsertClaudeConfig(current, entry)
        : id === 'codex'
          ? upsertCodexConfig(current, entry)
          : upsertJsonMcp(current, entry);
    await writeConfig(filePath, next);
    await deleteLegacyCredentialsFile(home, os).catch(() => undefined);
    return finishConfigure(os, `已写入 ${filePath}`, connections, activeConnectionId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, message: `写入失败: ${message}` };
  }
}

export async function removeIde(id: IdeId): Promise<{ success: boolean; message: string }> {
  try {
    const os = await currentOs();
    const home = await homeDir();
    const target = ideTargets(os, home).find((item) => item.id === id);
    if (!target) return { success: false, message: '未知的 IDE' };
    let removed = 0;
    for (const filePath of target.paths) {
      if (!(await exists(filePath).catch(() => false))) continue;
      const current = await readTextFile(filePath);
      const hasGteam =
        id === 'codex'
          ? /\[mcp_servers\.gteam(?:[.\]])/.test(current)
          : current.includes('"gteam"');
      if (!hasGteam) continue;
      const next =
        id === 'claude-code'
          ? removeClaudeConfig(current)
          : id === 'codex'
            ? removeCodexConfig(current)
            : removeJsonMcp(current);
      await writeTextFile(filePath, next);
      removed += 1;
    }
    if (removed === 0) return { success: true, message: `${target.name} 里没有 gteam 配置` };
    return { success: true, message: `已从 ${target.name} 移除 gteam` };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, message: `移除失败: ${message}` };
  }
}

/** 生成可手动粘贴的 MCP 配置片段（不含令牌）。 */
export async function ideConfigSnippet(
  id: IdeId,
  connections: TeamConnection[],
  activeConnectionId: string | null,
): Promise<string> {
  const launch = await resolveMcpLaunch();
  const credHelper = await resolveCredHelper();
  const entry = entryFor(connections, activeConnectionId, launch, credHelper);
  return id === 'codex'
    ? upsertCodexConfig('', entry)
    : JSON.stringify({ mcpServers: { gteam: entry } }, null, 2);
}

export async function copyIdeConfig(
  id: IdeId,
  connections: TeamConnection[],
  activeConnectionId: string | null,
): Promise<void> {
  await navigator.clipboard.writeText(await ideConfigSnippet(id, connections, activeConnectionId));
}

export function statusLabel(status: IdeConfigStatus): string {
  if (status === 'configured') return '已配置';
  if (status === 'needs_repair') return '需要修复';
  return '未配置';
}


export type { WslDistro };

export interface WslCursorInspection {
  distro: WslDistro;
  status: IdeConfigStatus;
  configPath: string;
  command: string;
  /** 已停止未检查，或检查失败时的说明。有值且 status 为未配置时，界面显示「未检查」而不是「未配置」。 */
  inspectNote?: string;
}

async function resolveHostIp(host: string): Promise<string | null> {
  if (!host || !inTauri()) return null;
  try {
    const ips = await invoke<string[]>('resolve_host_ips', { host });
    const usable = ips.find((ip) => ip && !isLoopbackHost(ip));
    return usable || null;
  } catch {
    return null;
  }
}

async function resolveHosts(hosts: string[]): Promise<(host: string) => string | null> {
  const unique = [...new Set(hosts.filter(Boolean))];
  const found = new Map<string, string | null>();
  await Promise.all(unique.map(async (host) => {
    found.set(host, await resolveHostIp(host));
  }));
  return (host) => found.get(host) ?? null;
}

function teamHosts(connections: TeamConnection[]): string[] {
  return connections.map((connection) => {
    try {
      return new URL(connection.serverUrl).hostname;
    } catch {
      return '';
    }
  }).filter(Boolean);
}

export async function listWslDistros(): Promise<WslDistro[]> {
  if (!inTauri()) return [];
  const raw = await invoke<string>('list_wsl_distros_raw');
  return parseWslListOutput(raw || '');
}

export async function inspectWslCursor(
  connections: TeamConnection[],
  activeConnectionId: string | null,
): Promise<WslCursorInspection[]> {
  const distros = await listWslDistros();
  if (distros.length === 0) return [];
  const resolve = await resolveHosts(teamHosts(connections));
  const expected = {
    launch: { command: WSL_MCP_COMMAND, args: [] as string[] },
    ...(() => {
      const entry = wslMcpEntry(connections, activeConnectionId, resolve);
      const { teams, defaultTeam } = { teams: JSON.parse(entry.env.GTEAM_TEAMS || '[]'), defaultTeam: entry.env.GTEAM_DEFAULT_TEAM || '' };
      return { teams, defaultTeam };
    })(),
  };
  return Promise.all(distros.map(async (distro) => {
    const base = {
      distro,
      status: 'unconfigured' as IdeConfigStatus,
      configPath: `${distro.name}: ~/.cursor/mcp.json`,
      command: WSL_MCP_COMMAND,
    };
    // 已停止的发行版不要为了检查而启动，否则设置页会卡很久。
    if (!distro.running) {
      return { ...base, inspectNote: '发行版未运行，未检查配置。点「一键配置」时会启动并写入。' };
    }
    try {
      const snapshot = await invoke<{ mcpJson: string | null; binaryExists: boolean }>('inspect_wsl_cursor_mcp', {
        distro: distro.name,
      });
      const existsAt = (filePath: string) => filePath === WSL_MCP_COMMAND && Boolean(snapshot.binaryExists);
      const status = connections.length === 0
        ? 'unconfigured'
        : jsonStatus(snapshot.mcpJson ?? null, expected, existsAt);
      return { ...base, status };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ...base, inspectNote: message || '检查 WSL 配置失败' };
    }
  }));
}

export async function configureWslCursor(
  distroName: string,
  connections: TeamConnection[],
  activeConnectionId: string | null,
): Promise<{ success: boolean; message: string }> {
  if (connections.length === 0) {
    return { success: false, message: '请先添加团队，再配置 WSL 中的 Cursor' };
  }
  try {
    const resolve = await resolveHosts(teamHosts(connections));
    for (const connection of connections) {
      let host = '';
      try { host = new URL(connection.serverUrl).hostname; } catch { host = ''; }
      const ip = resolve(host);
      const reachable = wslReachableServerUrl(connection.serverUrl, ip);
      let reachableHost = '';
      try { reachableHost = new URL(reachable).hostname; } catch { reachableHost = ''; }
      if (!reachableHost || isLoopbackHost(reachableHost) || (!isIpAddress(reachableHost) && !ip)) {
        return {
          success: false,
          message: `无法把 ${host || connection.serverUrl} 解析成 WSL 能访问的 IP，请改用例如 192.168.1.200 这样的地址`,
        };
      }
    }
    const credHelperWin = await resolveCredHelper();
    const credHelper = credHelperWin ? windowsPathToWsl(credHelperWin) : undefined;
    const entry = wslMcpEntry(connections, activeConnectionId, resolve, credHelper);
    const { teams } = teamsForMcp(connections, activeConnectionId);
    const rewritten = rewriteTeamsForWsl(teams, resolve);
    for (const team of rewritten) {
      if (team.token && team.serverUrl) {
        try {
          await storeTeamToken(team.serverUrl, team.token);
        } catch {
          // 原地址已在凭据库时，MCP 仍可通过 credentialUrl 回退查找。
        }
      }
    }
    const existingMap: Record<string, string | null> = {};
    try {
      const values = await invoke<Array<string | null>>('read_wsl_home_files', {
        distro: distroName,
        relativePaths: [...WSL_LINUX_CONFIG_PATHS],
      });
      WSL_LINUX_CONFIG_PATHS.forEach((relativePath, index) => {
        existingMap[relativePath] = values[index] ?? null;
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { success: false, message: `读取 WSL 现有配置失败: ${message || '未知错误'}` };
    }
    const files = [
      { relativePath: '.cursor/mcp.json', contents: mergeWslCursorConfig(existingMap['.cursor/mcp.json'] ?? null, entry) },
      { relativePath: '.claude.json', contents: upsertClaudeConfig(existingMap['.claude.json'] ?? null, entry) },
      { relativePath: '.codex/config.toml', contents: upsertCodexConfig(existingMap['.codex/config.toml'] ?? null, entry) },
      { relativePath: '.codebuddy/.mcp.json', contents: upsertJsonMcp(existingMap['.codebuddy/.mcp.json'] ?? null, entry) },
    ];
    for (const file of files) {
      if (!file.relativePath.endsWith('.toml')) assertMcpJsonHasNoToken(file.contents);
      for (const connection of connections) {
        if (connection.token && file.contents.includes(connection.token)) {
          return { success: false, message: '配置文件里不能写入令牌' };
        }
      }
    }
    const cursor = files.find((file) => file.relativePath === '.cursor/mcp.json');
    if (!cursor) return { success: false, message: '缺少 Cursor 的 Linux 配置' };
    const message = await invoke<string>('install_wsl_cursor_mcp', {
      distro: distroName,
      mcpJson: cursor.contents,
      extraFiles: files.filter((file) => file.relativePath !== '.cursor/mcp.json'),
    });
    return { success: true, message };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, message: `写入失败: ${message}` };
  }
}
