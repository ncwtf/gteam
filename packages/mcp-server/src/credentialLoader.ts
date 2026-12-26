import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalServerUrl, mergeTeamsWithCredentials, readKeyringToken, resolveCredHelper } from './credentials.js';
import { legacyTeamsFromEnv } from './legacyEnv.js';

/**
 * 令牌 / 团队配置热加载。
 *
 * gteam-mcp 由 IDE（Cursor 等）拉起后会长期运行。启动时令牌来自：
 * - 环境变量 GTEAM_TEAMS（桌面端一键配置写入 IDE 的 mcp 配置；只含 serverUrl / teamName / credentialUrl，不含令牌）
 * - 系统凭据库：通过 gteam-cred 助手读取（本机 Windows/macOS/Linux 直接调用；WSL 里的 Linux gteam-mcp 调用
 *   GTEAM_CRED_HELPER 指向的 /mnt/c/.../gteam-cred.exe，读的是同一个 Windows 凭据管理器）
 * - 旧配置里 GTEAM_TEAMS 内联的明文 token
 *
 * 用户重新登录或客户端升级后，凭据库里的令牌会更新，但 IDE 配置内容往往不变，IDE 不会重启 gteam-mcp。
 * 这里负责：
 * 1. 找到写出本进程 GTEAM_TEAMS 的 IDE 配置文件（~/.cursor/mcp.json、WSL 的 ~/.cursor/mcp.json、~/.claude.json、
 *    ~/.codex/config.toml、CodeBuddy 配置，或 GTEAM_CONFIG 指定的文件），按 mtime/size 变化重新读取团队列表；
 * 2. 重新调用 gteam-cred 读取最新令牌；
 * 3. 合并并发重载，避免同时多个 401 重复拉起 gteam-cred。
 * 令牌只放内存，不写盘、不打日志。
 */

export interface SourceTeam {
  serverUrl: string;
  token?: string;
  teamName?: string;
  credentialUrl?: string;
  agentId?: string;
  agentName?: string;
  [key: string]: unknown;
}

export interface LoadedTeam extends SourceTeam {
  serverUrl: string;
  token: string;
}

export interface LoadedConfig {
  teams: LoadedTeam[];
  defaultTeam?: string;
  /** 各团队令牌是否来自配置里的内联明文（否则来自凭据库） */
  inlineTokens: boolean[];
  /** 各团队在配置定义里的明文令牌（用于判断配置文件是否改了明文令牌） */
  sourceInline: string[];
}

export interface FileStamp {
  mtimeMs: number;
  size: number;
}

export function fileStamp(file: string): FileStamp | null {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return null;
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return null;
  }
}

export function sameStamp(a: FileStamp | null, b: FileStamp | null): boolean {
  if (!a || !b) return a === b;
  return a.mtimeMs === b.mtimeMs && a.size === b.size;
}

function unescapeTomlBasic(value: string): string {
  return value.replace(/\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g, (_all, esc: string) => {
    if (esc[0] === 'u' || esc[0] === 'U') return String.fromCodePoint(parseInt(esc.slice(1), 16));
    const map: Record<string, string> = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', b: '\b', f: '\f' };
    return map[esc] ?? esc;
  });
}

/** 从 Codex 的 config.toml 中取出 [mcp_servers.gteam.env]（或内联 env = {...}）里的 GTEAM_* 值。 */
export function parseCodexGteamEnv(raw: string): Record<string, string> | null {
  const env: Record<string, string> = {};
  let found = false;
  let section = '';
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const header = /^\s*\[([^\]]+)\]\s*(#.*)?$/.exec(line);
    if (header) {
      section = header[1].replace(/\s+/g, '').replace(/["']/g, '');
      continue;
    }
    if (section === 'mcp_servers.gteam.env' || section === 'mcp_servers.gteam') {
      const kv = /^\s*(GTEAM_[A-Z_]+|env)\s*=\s*(.+?)\s*$/.exec(line);
      if (!kv) continue;
      found = true;
      const value = kv[2];
      if (kv[1] === 'env') {
        // 内联表：env = { GTEAM_TEAMS = "...", ... }
        const re = /(GTEAM_[A-Z_]+)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(value))) {
          env[m[1]] = m[2][0] === '"' ? unescapeTomlBasic(m[2].slice(1, -1)) : m[2].slice(1, -1);
        }
        continue;
      }
      if (section !== 'mcp_servers.gteam.env') continue;
      if (value.startsWith('"')) {
        const m = /^"((?:[^"\\]|\\.)*)"/.exec(value);
        if (m) env[kv[1]] = unescapeTomlBasic(m[1]);
      } else if (value.startsWith("'")) {
        const m = /^'([^']*)'/.exec(value);
        if (m) env[kv[1]] = m[1];
      }
    }
  }
  return found ? env : null;
}

function envFromJsonEntry(entry: unknown): Record<string, string> | null {
  if (!entry || typeof entry !== 'object') return null;
  const env = (entry as { env?: unknown }).env;
  if (!env || typeof env !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

/** 读取某个 IDE 配置文件里 gteam 条目的环境变量；文件不存在、写了一半或格式不对时返回 null。 */
export function readGteamEnvFromConfigFile(file: string, cwd = process.cwd()): Record<string, string> | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  if (file.toLowerCase().endsWith('.toml')) {
    try {
      return parseCodexGteamEnv(raw);
    } catch {
      return null;
    }
  }
  let doc: any;
  try {
    doc = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
  if (!doc || typeof doc !== 'object') return null;
  const candidates: Record<string, string>[] = [];
  const top = envFromJsonEntry(doc.mcpServers?.gteam ?? doc.servers?.gteam);
  if (top) candidates.push(top);
  if (doc.projects && typeof doc.projects === 'object') {
    // Claude Code 的 ~/.claude.json：优先当前工作目录对应的项目配置
    const projects = doc.projects as Record<string, any>;
    const keys = Object.keys(projects);
    const resolvedCwd = path.resolve(cwd);
    keys.sort((a, b) => Number(path.resolve(b) === resolvedCwd) - Number(path.resolve(a) === resolvedCwd));
    for (const key of keys) {
      const env = envFromJsonEntry(projects[key]?.mcpServers?.gteam);
      if (env) candidates.push(env);
    }
  }
  return candidates.find((env) => typeof env.GTEAM_TEAMS === 'string') ?? candidates[0] ?? null;
}

export function ideConfigCandidates(env: NodeJS.ProcessEnv = process.env, home = os.homedir(), cwd = process.cwd()): string[] {
  const list: string[] = [];
  const push = (file: string) => {
    if (file && !list.includes(file)) list.push(file);
  };
  if (env.GTEAM_CONFIG) push(path.resolve(env.GTEAM_CONFIG));
  push(path.join(cwd, '.cursor', 'mcp.json'));
  push(path.join(cwd, '.mcp.json'));
  push(path.join(home, '.cursor', 'mcp.json'));
  push(path.join(home, '.claude.json'));
  push(path.join(home, '.codex', 'config.toml'));
  push(path.join(home, '.codebuddy', '.mcp.json'));
  push(path.join(home, '.codebuddy', 'mcp.json'));
  push(path.join(home, '.codebuddy.json'));
  return list;
}

function normalizeTeamsJson(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return JSON.stringify(parsed.map((team: any) => ({
      serverUrl: canonicalServerUrl(team?.serverUrl || ''),
      teamName: String(team?.teamName || ''),
      credentialUrl: canonicalServerUrl(team?.credentialUrl || '')
    })));
  } catch {
    return null;
  }
}

/**
 * 找出写出了本进程 GTEAM_TEAMS 的 IDE 配置文件。
 * 显式指定 GTEAM_CONFIG 时只用它；否则选团队列表（serverUrl/teamName/credentialUrl）与启动环境一致的文件。
 */
export function discoverConfigFiles(
  startupTeamsRaw: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
  cwd = process.cwd()
): string[] {
  if (env.GTEAM_CONFIG) {
    const file = path.resolve(env.GTEAM_CONFIG);
    return fs.existsSync(file) ? [file] : [];
  }
  const wanted = normalizeTeamsJson(startupTeamsRaw);
  if (!wanted) return [];
  return ideConfigCandidates(env, home, cwd).filter((file) => {
    if (!fs.existsSync(file)) return false;
    const found = readGteamEnvFromConfigFile(file, cwd);
    return Boolean(found && normalizeTeamsJson(found.GTEAM_TEAMS) === wanted);
  });
}

export interface CredentialLoaderOptions {
  env?: NodeJS.ProcessEnv;
  configFiles?: string[];
  /** 测试注入：替代 gteam-cred 读取 */
  readKeyring?: (serverUrl: string) => string;
  home?: string;
  cwd?: string;
}

export class CredentialLoader {
  private readonly env: NodeJS.ProcessEnv;
  private readonly cwd: string;
  private readonly explicitKeyring?: (serverUrl: string) => string;
  private sourceTeams: SourceTeam[];
  private sourceDefaultTeam?: string;
  private configFiles: string[];
  private stamps = new Map<string, FileStamp | null>();
  private inflight: Promise<LoadedConfig> | null = null;
  /** 上一次成功加载的结果，配置文件临时不可读时继续使用 */
  private lastGood: LoadedConfig | null = null;
  reloadCount = 0;

  constructor(options: CredentialLoaderOptions = {}) {
    this.env = options.env || process.env;
    this.cwd = options.cwd || process.cwd();
    this.explicitKeyring = options.readKeyring;
    const raw = this.env.GTEAM_TEAMS;
    const legacy = legacyTeamsFromEnv(this.env);
    this.sourceTeams = legacy ?? (raw ? (JSON.parse(raw) as SourceTeam[]) : []);
    this.sourceDefaultTeam = this.env.GTEAM_DEFAULT_TEAM || undefined;
    this.configFiles = options.configFiles
      ?? discoverConfigFiles(raw, this.env, options.home || os.homedir(), this.cwd);
    for (const file of this.configFiles) this.stamps.set(file, fileStamp(file));
  }

  get watchedFiles(): string[] {
    return [...this.configFiles];
  }

  private readKeyring(serverUrl: string): string {
    if (this.explicitKeyring) return this.explicitKeyring(serverUrl);
    return readKeyringToken(serverUrl, undefined, this.env);
  }

  /** 读取配置文件中的团队定义；任何一个被监视的文件可读且合法即采用。 */
  private readTeamsFromFiles(): { teams: SourceTeam[]; defaultTeam?: string } | null {
    for (const file of this.configFiles) {
      const found = readGteamEnvFromConfigFile(file, this.cwd);
      if (!found || typeof found.GTEAM_TEAMS !== 'string') continue;
      try {
        const teams = JSON.parse(found.GTEAM_TEAMS);
        if (!Array.isArray(teams) || teams.length === 0) continue;
        if (teams.some((team: any) => !team || typeof team.serverUrl !== 'string' || !team.serverUrl.trim())) continue;
        return { teams, defaultTeam: found.GTEAM_DEFAULT_TEAM || undefined };
      } catch {
        continue;
      }
    }
    return null;
  }

  private resolve(teams: SourceTeam[], defaultTeam: string | undefined, previous: LoadedConfig | null): LoadedConfig {
    const helper = this.explicitKeyring ? undefined : resolveCredHelper(this.env);
    const inlineTokens: boolean[] = [];
    const sourceInline: string[] = [];
    const loaded = teams.map((team, index) => {
      const url = canonicalServerUrl(team.serverUrl);
      const credentialUrl = canonicalServerUrl(team.credentialUrl || '');
      const inline = String(team.token || '').trim();
      const prevIndex = previous
        ? previous.teams.findIndex((item) => item.serverUrl === url)
        : -1;
      const prevByName = previous && prevIndex < 0 && team.teamName
        ? previous.teams.findIndex((item) => item.teamName === team.teamName)
        : prevIndex;
      const pi = prevByName;
      const prev = previous && pi >= 0 ? previous.teams[pi] : undefined;
      const prevInline = previous && pi >= 0 ? String(previous.sourceInline[pi] || '').trim() : '';
      const keyring = () => (this.explicitKeyring
        ? (this.readKeyring(url) || (credentialUrl && credentialUrl !== url ? this.readKeyring(credentialUrl) : ''))
        : mergeTeamsWithCredentials([{ ...team, token: '' }], { helper, env: this.env })[0].token);
      let token = '';
      let fromInline = false;
      if (!inline) {
        token = keyring();
      } else if (!prev) {
        // 启动时与原逻辑一致：配置里的明文令牌优先
        token = inline;
        fromInline = true;
      } else if (inline !== prevInline) {
        // 配置文件里的明文令牌被改成了新值
        token = inline;
        fromInline = true;
      } else {
        // 明文令牌没变：凭据库里若已有不同的新令牌则以凭据库为准，否则继续用明文令牌
        const fresh = keyring();
        if (fresh && fresh !== inline) {
          token = fresh;
        } else {
          token = inline;
          fromInline = true;
        }
      }
      // 凭据库临时读不到时保留上次的令牌，避免把可用状态清空
      if (!token && prev?.token) token = prev.token;
      inlineTokens[index] = fromInline;
      sourceInline[index] = inline;
      return { ...team, serverUrl: url, token };
    });
    return {
      teams: loaded,
      defaultTeam: defaultTeam || loaded[0]?.serverUrl,
      inlineTokens,
      sourceInline
    };
  }

  /** 首次加载（启动时）。 */
  loadInitial(): LoadedConfig {
    const fromFile = this.configFiles.length ? this.readTeamsFromFiles() : null;
    const teams = fromFile?.teams ?? this.sourceTeams;
    const loaded = this.resolve(teams, fromFile?.defaultTeam ?? this.sourceDefaultTeam, null);
    this.lastGood = loaded;
    return loaded;
  }

  /** 配置文件 mtime/size 是否变化（文件被删除或正在重写时不算变化，保留上次状态）。 */
  configChanged(): boolean {
    let changed = false;
    for (const file of this.configFiles) {
      const now = fileStamp(file);
      if (!now) continue;
      if (!sameStamp(now, this.stamps.get(file) ?? null)) changed = true;
    }
    return changed;
  }

  private markStamps() {
    for (const file of this.configFiles) {
      const now = fileStamp(file);
      if (now) this.stamps.set(file, now);
    }
  }

  /** 重新读取配置文件与凭据库；并发调用共享同一次重载。 */
  reload(): Promise<LoadedConfig> {
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      // 让并发的 401 有机会汇入同一次重载
      await new Promise((resolve) => setImmediate(resolve));
      this.reloadCount += 1;
      this.markStamps();
      const fromFile = this.configFiles.length ? this.readTeamsFromFiles() : null;
      if (fromFile) {
        this.sourceTeams = fromFile.teams;
        if (fromFile.defaultTeam) this.sourceDefaultTeam = fromFile.defaultTeam;
      }
      const teams = fromFile?.teams ?? this.sourceTeams;
      const loaded = this.resolve(teams, fromFile?.defaultTeam ?? this.sourceDefaultTeam, this.lastGood);
      this.lastGood = loaded;
      return loaded;
    })().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }
}
