// 把规则文件写进用户选的代码目录（运行时只授权这一个目录）
import { allowUserFsPath } from './localSyncUi';
import { AGENTS_BLOCK_START, CURSOR_RULE_PATH, buildAgentsMdBlock, buildCursorRule, canWriteCursorRule, mergeAgentsMd, type RuleFileOptions } from './ruleFiles';

function join(dir: string, ...parts: string[]): string {
  const sep = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  return [dir.replace(/[\\/]+$/, ''), ...parts].join(sep);
}

export async function chooseRepoDirectory(): Promise<string | null> {
  const { open } = await import('@tauri-apps/plugin-dialog');
  const selected = await open({ directory: true, multiple: false, title: '选择代码仓库根目录（写入 AGENTS.md 和 .cursor/rules/gteam.mdc）' });
  return typeof selected === 'string' && selected.trim() ? selected.trim() : null;
}

export async function writeRuleFiles(dir: string, role: string, options: RuleFileOptions = {}): Promise<string[]> {
  await allowUserFsPath(dir, 'repo');
  const { exists, readTextFile, writeTextFile, mkdir } = await import('@tauri-apps/plugin-fs');
  const notes: string[] = [];
  const agentsPath = join(dir, 'AGENTS.md');
  const existing = (await exists(agentsPath)) ? await readTextFile(agentsPath) : null;
  await writeTextFile(agentsPath, mergeAgentsMd(existing, buildAgentsMdBlock(role, options)));
  notes.push(existing == null ? '已新建 AGENTS.md' : existing.includes(AGENTS_BLOCK_START) ? '已更新 AGENTS.md 里的 gteam 段落（其余内容未动）' : '已在 AGENTS.md 末尾追加 gteam 段落（原有内容未动）');

  const rulesDir = join(dir, '.cursor', 'rules');
  const rulePath = join(dir, ...CURSOR_RULE_PATH.split('/'));
  await mkdir(rulesDir, { recursive: true });
  const ruleExisting = (await exists(rulePath)) ? await readTextFile(rulePath) : null;
  if (canWriteCursorRule(ruleExisting)) {
    await writeTextFile(rulePath, buildCursorRule(role, options));
    notes.push(ruleExisting == null ? `已新建 ${CURSOR_RULE_PATH}` : `已更新 ${CURSOR_RULE_PATH}`);
  } else {
    notes.push(`${CURSOR_RULE_PATH} 已存在且不是 gteam 生成的，没有覆盖`);
  }
  return notes;
}
