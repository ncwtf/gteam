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

/**
 * 与 docs/templates 保持一致。单文件安装包是 CJS，import.meta.url 为空，
 * 旁边也没有仓库目录，创建草稿和追加规则时用这里的正文。
 */
const TEMPLATE_FALLBACKS: Record<string, string> = {
  'AGENTS.md': "<!-- gteam-rules -->\n\n# gteam 阅读和发布\n\n当前仓库登记在一个 gteam 项目组里。已完成的文档在服务器上，不在本仓库里。\n\n开工时：\n\n1. 用 MCP 读取这个需求上一阶段的最新已完成文档。\n2. 读取项目组的全局文档。\n3. 用 `list_my_todos` 看点名到本角色的待办。\n\n收工时：\n\n1. 用 `create_draft` 生成草稿。它会带上 git diff 和这次会话的摘要。\n2. 请人补上「没验证什么」和「需要确认的点」。这两项不能空。\n3. 用 `publish` 发布。发布后的版本不能再改。\n\n不要阅读别人的草稿。默认只读已完成版本。\n\n<!-- /gteam-rules -->\n",
  'handoff.md': "# 交接\n\n## 做了什么\n\n由 git diff 和会话摘要生成。\n\n## 对下游的影响\n\n由改动文件推断。推断不了就留空，发布前由人看过。\n\n## 没验证什么\n\n待填写\n\n## 需要确认的点\n\n待填写\n\n## 下游需要做什么\n\n对应需求的下一阶段。没有下一阶段时写「无」。\n"
};

/** 源码和 dist 能定位到仓库里的 docs/templates。打包后拿不到模块路径时返回空列表。 */
export function templatePaths(name: string, moduleUrl?: string): string[] {
  if (typeof moduleUrl !== 'string' || moduleUrl.length === 0) return [];
  try {
    const here = path.dirname(fileURLToPath(moduleUrl));
    return [path.resolve(here, '../../../docs/templates', name)];
  } catch {
    return [];
  }
}

export function readTemplate(name: string, files = templatePaths(name, import.meta.url)): string {
  for (const file of files) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      // 安装包里没有这份目录，继续找内嵌正文
    }
  }
  const fallback = TEMPLATE_FALLBACKS[name];
  if (typeof fallback === 'string') return fallback;
  throw new Error(`找不到模板 ${name}`);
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
