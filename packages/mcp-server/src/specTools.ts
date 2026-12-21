import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { publishFieldsRejected } from '@gteam/shared';
import { EMBEDDED_TEMPLATES } from './embeddedTemplates.js';

export const TOKEN_EXPIRED = '令牌已失效，请在 gteam 客户端重新连接';
export const PUBLISH_FIELDS_REQUIRED = '没验证什么和需要确认的点需要填写';

export function restErrorMessage(error: unknown): string {
  const err = error as {
    code?: unknown;
    message?: unknown;
    config?: { url?: unknown };
    response?: { status?: number; data?: { error?: unknown } };
  };
  const response = err?.response;
  if (response?.status === 401) return TOKEN_EXPIRED;
  if (typeof response?.data?.error === 'string' && response.data.error.trim()) {
    return response.data.error;
  }

  const code = typeof err?.code === 'string' ? err.code : '';
  const message = typeof err?.message === 'string' ? err.message : '';

  if (code === 'ECONNABORTED' || code === 'ETIMEDOUT' || /timeout of \d+ms exceeded/i.test(message)) {
    return '请求服务端超时，请检查网络连接或服务端状态（可通过环境变量 GTEAM_API_TIMEOUT_MS 调整超时时间）';
  }
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH') {
    return '无法连接到 GTeam 服务端，请检查服务地址和网络状态';
  }
  if (response?.status === 404) {
    const reqUrl = typeof err?.config?.url === 'string' ? err.config.url : '';
    if (reqUrl.includes('/api/progress')) {
      return '服务端返回 404（当前服务端不支持 /api/progress 进度回填接口），请升级 GTeam 服务端到最新版本';
    }
    return '服务端接口不存在（404），可能是服务端版本过旧，请升级 GTeam 服务端后重试';
  }

  if (message.trim()) return message;
  return '请求失败';
}

export function assertPublishFields(unverified: unknown, needsConfirmation: unknown) {
  if (publishFieldsRejected(unverified, needsConfirmation)) {
    throw new Error(PUBLISH_FIELDS_REQUIRED);
  }
}

export function templateFile(name: string): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '../../../docs/templates', name);
}

export function readTemplate(name: string): string {
  const embedded = EMBEDDED_TEMPLATES[name];
  if (typeof embedded === 'string' && embedded.length > 0) return embedded;
  return fs.readFileSync(templateFile(name), 'utf8');
}

export function buildHandoffBody(template: string, summary: string, paths: string[]): string {
  const done = summary.trim() || '由 git diff 和会话摘要生成。';
  const impact = paths.length > 0
    ? paths.map((item) => `- ${item}`).join('\n')
    : '由改动文件推断。推断不了就留空，发布前由人看过。';
  return template
    .replace('由 git diff 和会话摘要生成。', done)
    .replace('由改动文件推断。推断不了就留空，发布前由人看过。', impact);
}

/** 摘要放会话说明，diff 只记录路径，不上传文件内容。 */
export function draftSummary(summary: string, paths: string[]): string {
  return [summary.trim(), ...paths].filter(Boolean).join('\n');
}

export const CREATE_DRAFT_REQUIREMENT_PAIR =
  'requirementId 与 stage 需同时提供，或同时省略以创建项目组级草稿';

/**
 * 组装 create_draft 的 POST /api/docs 载荷。
 * requirementId/stage 可同时省略，写成项目组级草稿；只给其中一个则报错。
 */
export function buildCreateDraftApiPayload(args: {
  projectId: string;
  requirementId?: string | null;
  stage?: string | null;
  title: string;
  summary: string;
  body: string;
}): Record<string, unknown> {
  const requirementId = typeof args.requirementId === 'string' ? args.requirementId.trim() : '';
  const stage = typeof args.stage === 'string' ? args.stage.trim() : '';
  if ((requirementId && !stage) || (!requirementId && stage)) {
    throw new Error(CREATE_DRAFT_REQUIREMENT_PAIR);
  }
  const payload: Record<string, unknown> = {
    projectId: args.projectId,
    title: args.title,
    summary: args.summary,
    body: args.body
  };
  if (requirementId) {
    payload.requirementId = requirementId;
    payload.stage = stage;
  }
  return payload;
}

export function repoRoot(cwd: string): string | null {
  try {
    const output = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    return output || null;
  } catch {
    return null;
  }
}

export function localDiffPaths(cwd: string): string[] {
  try {
    const output = execFileSync('git', ['diff', '--name-only', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
    return [...new Set(output.split('\n').map((item) => item.trim()).filter(Boolean))];
  } catch {
    return [];
  }
}

const RULE_MARKER = '<!-- gteam-rules -->';
const IGNORE_MARKER = '<!-- gteam-ignore -->';
const MANAGED_AGENTS = path.join('.gteam', 'AGENTS.md');

function lstat(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file);
  } catch {
    return null;
  }
}

function readIfPresent(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function appendOnce(file: string, template: string): boolean {
  const current = lstat(file)?.isSymbolicLink() ? readIfPresent(file) : (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  if (current.includes(RULE_MARKER)) return false;
  const separator = current.length === 0 ? '' : current.endsWith('\n') ? '\n' : '\n\n';
  const body = template.endsWith('\n') ? template : `${template}\n`;
  fs.writeFileSync(file, `${current}${separator}${body}`);
  return true;
}

function isGitTracked(root: string, rel: string): boolean {
  try {
    const output = execFileSync('git', ['ls-files', '--', rel], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    return output.length > 0;
  } catch {
    return false;
  }
}

/** 已有正文不覆盖。标记已在则跳过。三个文件各自追加一次。 */
export function ensureRepoRules(root: string, template: string): string[] {
  const written: string[] = [];
  for (const name of ['AGENTS.md', 'CLAUDE.md', '.cursorrules']) {
    if (appendOnce(path.join(root, name), template)) written.push(name);
  }
  return written;
}

/**
 * 把规则正文写入 `.gteam/AGENTS.md`。已有标记则不覆盖。
 */
export function ensureManagedAgents(root: string, template: string): boolean {
  const dir = path.join(root, '.gteam');
  fs.mkdirSync(dir, { recursive: true });
  return appendOnce(path.join(root, MANAGED_AGENTS), template);
}

/**
 * 在仓库根创建 `AGENTS.md` -> `.gteam/AGENTS.md` 的相对软链接。
 * 已有普通文件时不改成链接（避免毁掉用户自己的 AGENTS.md）。
 * 软链接失败时（常见于未开开发人员模式的 Windows）退回写成规则文件副本。
 */
export function ensureAgentsSymlink(root: string, template: string): 'symlink' | 'file' | 'appended' | 'kept' {
  const dest = path.join(root, 'AGENTS.md');
  const existing = lstat(dest);
  if (existing?.isSymbolicLink()) return 'kept';
  if (existing) {
    // 已有普通文件时追加规则；写入成功也要记入 written，避免根 AGENTS.md 漏报
    return appendOnce(dest, template) ? 'appended' : 'kept';
  }
  try {
    fs.symlinkSync(MANAGED_AGENTS, dest);
    return 'symlink';
  } catch {
    appendOnce(dest, template);
    return 'file';
  }
}

/**
 * 在 `.gitignore` 追加带标记的排除段：`.gteam/` 必加；
 * 若根目录 `AGENTS.md` 是本次管理的链接且未被 git 跟踪，再加 `/AGENTS.md`。
 * 已有标记则只在需要时补上 `/AGENTS.md`，不覆盖用户其它规则。
 */
export function ensureGteamGitignore(root: string, ignoreAgentsLink: boolean): boolean {
  const file = path.join(root, '.gitignore');
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const needAgents = ignoreAgentsLink && !/(^|[\n\r])\/?AGENTS\.md(\n|$)/.test(
    current.includes(IGNORE_MARKER)
      ? current.slice(current.indexOf(IGNORE_MARKER))
      : ''
  );
  if (current.includes(IGNORE_MARKER) && !needAgents) return false;

  if (current.includes(IGNORE_MARKER) && needAgents) {
    const updated = current.replace(
      /(#\s*<!-- \/gteam-ignore -->)/,
      '/AGENTS.md\n$1'
    );
    if (updated !== current) {
      fs.writeFileSync(file, updated);
      return true;
    }
    const suffix = current.endsWith('\n') ? '/AGENTS.md\n' : '\n/AGENTS.md\n';
    fs.writeFileSync(file, `${current}${suffix}`);
    return true;
  }

  const lines = [
    `# ${IGNORE_MARKER}`,
    '# gteam MCP 写入的本地规则副本和 AGENTS.md 链接，不提交。',
    '.gteam/'
  ];
  if (ignoreAgentsLink) lines.push('/AGENTS.md');
  lines.push('# <!-- /gteam-ignore -->', '');
  const separator = current.length === 0 ? '' : current.endsWith('\n') ? '' : '\n';
  fs.writeFileSync(file, `${current}${separator}${lines.join('\n')}`);
  return true;
}

/**
 * 首次带项目组的 MCP 调用时，在 Git 仓库根目录落地规则（不是只写 MCP 进程 cwd）：
 * - 规则正文写入 `.gteam/AGENTS.md`（已有标记不覆盖）
 * - 若还没有 AGENTS.md，创建指向 `.gteam/AGENTS.md` 的相对软链接
 * - 无法建软链接时，退回写成普通文件副本
 * - 已有普通 AGENTS.md 时不改成链接，只在没有标记时追加
 * - CLAUDE.md、.cursorrules 仍追加规则，不做链接
 * - .gitignore 排除 `.gteam/`；未被跟踪的 AGENTS.md 链接再排除 `/AGENTS.md`
 *
 * 当前目录不在 Git 仓库内时什么都不写。
 */
export function bootstrapRepoRules(root: string, template: string): string[] {
  const written: string[] = [];
  if (ensureManagedAgents(root, template)) written.push(MANAGED_AGENTS);
  const agents = ensureAgentsSymlink(root, template);
  if (agents === 'symlink' || agents === 'file' || agents === 'appended') written.push('AGENTS.md');
  for (const name of ['CLAUDE.md', '.cursorrules']) {
    if (appendOnce(path.join(root, name), template)) written.push(name);
  }
  const ignoreLink = (() => {
    const st = lstat(path.join(root, 'AGENTS.md'));
    return Boolean(st?.isSymbolicLink()) && !isGitTracked(root, 'AGENTS.md');
  })();
  if (ensureGteamGitignore(root, ignoreLink)) written.push('.gitignore');
  return written;
}

export type BootstrapChange = {
  path: string;
  action: 'create' | 'symlink' | 'append' | 'update';
  detail: string;
};

export type BootstrapConsentStatus = 'granted' | 'denied' | 'pending' | 'none';

export type BootstrapInspection = {
  root: string | null;
  needed: boolean;
  changes: BootstrapChange[];
  consent: BootstrapConsentStatus;
  summary: string;
};

export type BootstrapStore = {
  repos: Record<string, {
    status: Exclude<BootstrapConsentStatus, 'none'>;
    changes: BootstrapChange[];
    summary: string;
    updatedAt: string;
  }>;
};

export const BOOTSTRAP_STATE_FILE = 'mcp-bootstrap.json';

export function bootstrapConfigDir(): string {
  return process.env.GTEAM_CONFIG_DIR || path.join(os.homedir(), '.gteam');
}

export function bootstrapStatePath(configDir = bootstrapConfigDir()): string {
  return path.join(configDir, BOOTSTRAP_STATE_FILE);
}

function readStore(configDir: string): BootstrapStore {
  try {
    const raw = fs.readFileSync(bootstrapStatePath(configDir), 'utf8');
    const parsed = JSON.parse(raw) as BootstrapStore;
    if (!parsed || typeof parsed !== 'object' || !parsed.repos) return { repos: {} };
    return parsed;
  } catch {
    return { repos: {} };
  }
}

function writeStore(store: BootstrapStore, configDir: string) {
  fs.mkdirSync(configDir, { recursive: true });
  const file = bootstrapStatePath(configDir);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function fileHasMarker(root: string, rel: string): boolean {
  const file = path.join(root, rel);
  if (rel === 'AGENTS.md') {
    const st = lstat(file);
    if (st?.isSymbolicLink()) return true;
  }
  const current = readIfPresent(file);
  return current.includes(RULE_MARKER);
}

function gitignoreHasBlock(root: string): boolean {
  return readIfPresent(path.join(root, '.gitignore')).includes(IGNORE_MARKER);
}

/**
 * 只检查仓库需要哪些首次规则改动，不写仓库里的任何文件。
 */
export function inspectRepoBootstrap(cwd: string, template = readTemplate('AGENTS.md'), configDir = bootstrapConfigDir()): BootstrapInspection {
  const root = repoRoot(cwd);
  if (!root) {
    return { root: null, needed: false, changes: [], consent: 'none', summary: '当前目录不是 Git 仓库，不会改任何文件。' };
  }
  const changes: BootstrapChange[] = [];
  if (!fileHasMarker(root, MANAGED_AGENTS)) {
    changes.push({ path: MANAGED_AGENTS, action: 'create', detail: '写入 gteam 规则正文' });
  }
  const agents = lstat(path.join(root, 'AGENTS.md'));
  if (!agents) {
    changes.push({
      path: 'AGENTS.md',
      action: 'symlink',
      detail: '创建指向 .gteam/AGENTS.md 的相对软链接；若系统不允许软链接，则写成规则文件副本'
    });
  } else if (!agents.isSymbolicLink() && !readIfPresent(path.join(root, 'AGENTS.md')).includes(RULE_MARKER)) {
    changes.push({ path: 'AGENTS.md', action: 'append', detail: '已有普通文件，不改成链接，仅在文件末尾追加规则' });
  }
  for (const name of ['CLAUDE.md', '.cursorrules']) {
    if (!fileHasMarker(root, name)) {
      changes.push({ path: name, action: 'append', detail: '在文件末尾追加 gteam 规则（已有正文不覆盖）' });
    }
  }
  if (!gitignoreHasBlock(root)) {
    changes.push({
      path: '.gitignore',
      action: 'append',
      detail: '追加排除段：.gteam/；若 AGENTS.md 是未跟踪的链接，再排除 /AGENTS.md'
    });
  } else {
    const ignore = readIfPresent(path.join(root, '.gitignore'));
    const willLink = !agents;
    const tracked = willLink ? false : isGitTracked(root, 'AGENTS.md');
    const hasAgentsIgnore = /(^|[\n\r])\/?AGENTS\.md(\n|$)/.test(ignore.slice(ignore.indexOf(IGNORE_MARKER)));
    if (willLink && !tracked && !hasAgentsIgnore) {
      changes.push({ path: '.gitignore', action: 'update', detail: '在已有 gteam 排除段中补上 /AGENTS.md' });
    }
  }
  const record = readStore(configDir).repos[root];
  const consent: BootstrapConsentStatus = record?.status ?? 'none';
  const summary = changes.length === 0
    ? '仓库规则已就绪，不需要再改文件。'
    : `将在仓库 ${root} 做这些修改：\n${changes.map((item) => `- ${item.path}：${item.detail}`).join('\n')}`;
  return { root, needed: changes.length > 0, changes, consent, summary };
}

export function listPendingBootstraps(configDir = bootstrapConfigDir()): BootstrapInspection[] {
  const store = readStore(configDir);
  return Object.entries(store.repos)
    .filter(([, value]) => value.status === 'pending')
    .map(([root, value]) => ({
      root,
      needed: value.changes.length > 0,
      changes: value.changes,
      consent: 'pending' as const,
      summary: value.summary
    }));
}

export function recordBootstrapPending(inspection: BootstrapInspection, configDir = bootstrapConfigDir()): void {
  if (!inspection.root || !inspection.needed) return;
  const store = readStore(configDir);
  const current = store.repos[inspection.root];
  if (current?.status === 'granted' || current?.status === 'denied') return;
  store.repos[inspection.root] = {
    status: 'pending',
    changes: inspection.changes,
    summary: inspection.summary,
    updatedAt: new Date().toISOString()
  };
  writeStore(store, configDir);
}

export function setBootstrapConsent(root: string, status: 'granted' | 'denied', configDir = bootstrapConfigDir()): void {
  const store = readStore(configDir);
  const current = store.repos[root];
  store.repos[root] = {
    status,
    changes: current?.changes || [],
    summary: current?.summary || '',
    updatedAt: new Date().toISOString()
  };
  writeStore(store, configDir);
}

export function getBootstrapConsent(root: string, configDir = bootstrapConfigDir()): BootstrapConsentStatus {
  return readStore(configDir).repos[root]?.status ?? 'none';
}

/**
 * 只预览将要改哪些文件，绝不写仓库，也不再写 mcp-bootstrap pending（不再依赖桌面弹窗）。
 * AI 应把 summary 展示给用户，用户口头同意后再调用 applyRepoBootstrap。
 */
export function previewRepoBootstrap(cwd: string, configDir = bootstrapConfigDir()): { written: string[]; inspection: BootstrapInspection } {
  const inspection = inspectRepoBootstrap(cwd, readTemplate('AGENTS.md'), configDir);
  return { written: [], inspection };
}

/** @deprecated 旧桌面弹窗同意流；现改为 previewRepoBootstrap，不再写 pending。 */
export function requestRepoBootstrap(cwd: string, configDir = bootstrapConfigDir()): { written: string[]; inspection: BootstrapInspection } {
  return previewRepoBootstrap(cwd, configDir);
}

/**
 * 在用户已于对话中确认后写入仓库规则。不读桌面 pending/consent 状态。
 */
export function applyRepoBootstrap(cwd: string, configDir = bootstrapConfigDir()): { written: string[]; inspection: BootstrapInspection } {
  const inspection = inspectRepoBootstrap(cwd, readTemplate('AGENTS.md'), configDir);
  if (!inspection.root || !inspection.needed) {
    return { written: [], inspection };
  }
  const written = bootstrapRepoRules(inspection.root, readTemplate('AGENTS.md'));
  return { written, inspection };
}

/** @deprecated 旧「先桌面 granted 再写」；现直接 applyRepoBootstrap。 */
export function applyRepoBootstrapIfGranted(cwd: string, configDir = bootstrapConfigDir()): { written: string[]; inspection: BootstrapInspection } {
  return applyRepoBootstrap(cwd, configDir);
}

/** create_draft 等路径不再自动写规则；保留空实现以免旧调用方崩溃。 */
export function injectRulesIntoRepo(_cwd: string, _configDir = bootstrapConfigDir()): string[] {
  return [];
}
