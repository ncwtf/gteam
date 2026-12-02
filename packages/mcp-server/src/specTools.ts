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

/** 已有正文不覆盖。标记已在则跳过。三个文件各自追加一次。 */
export function ensureRepoRules(root: string, template: string): string[] {
  const written: string[] = [];
  for (const name of ['AGENTS.md', 'CLAUDE.md', '.cursorrules']) {
    const file = path.join(root, name);
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (current.includes(RULE_MARKER)) continue;
    const separator = current.length === 0 ? '' : current.endsWith('\n') ? '\n' : '\n\n';
    const body = template.endsWith('\n') ? template : `${template}\n`;
    fs.writeFileSync(file, `${current}${separator}${body}`);
    written.push(name);
  }
  return written;
}

export function injectRulesIntoRepo(cwd: string): string[] {
  const root = repoRoot(cwd);
  if (!root) return [];
  return ensureRepoRules(root, readTemplate('AGENTS.md'));
}
