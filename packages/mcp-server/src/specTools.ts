import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { publishFieldsRejected } from '@gteam/shared';

export const TOKEN_EXPIRED = '令牌已失效，请在 gteam 客户端重新连接';
export const PUBLISH_FIELDS_REQUIRED = '没验证什么和需要确认的点需要填写';

export function restErrorMessage(error: unknown): string {
  const response = (error as { response?: { status?: number; data?: { error?: unknown } } })?.response;
  if (response?.status === 401) return TOKEN_EXPIRED;
  if (typeof response?.data?.error === 'string' && response.data.error.trim()) return response.data.error;
  const message = (error as { message?: unknown })?.message;
  if (typeof message === 'string' && message.trim()) return message;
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
export function ensureAgentsSymlink(root: string, template: string): 'symlink' | 'file' | 'kept' {
  const dest = path.join(root, 'AGENTS.md');
  const existing = lstat(dest);
  if (existing?.isSymbolicLink()) return 'kept';
  if (existing) {
    appendOnce(dest, template);
    return 'kept';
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
  if (agents === 'symlink' || agents === 'file') written.push('AGENTS.md');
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

export function injectRulesIntoRepo(cwd: string): string[] {
  const root = repoRoot(cwd);
  if (!root) return [];
  return bootstrapRepoRules(root, readTemplate('AGENTS.md'));
}
