/** 与 apps/desktop/src/lib/taskListMarkdown.ts 中 TASK_LINE / toggleTaskAtLine 行为对齐，不从 desktop 导入。 */

export const TASK_LINE = /^(\s*)([-*])\s+\[([ xX])\]\s+(.*)$/;

export type ToggleTaskResult =
  | { ok: true; markdown: string }
  | { ok: false; error: string };

export function toggleTaskAtLine(
  markdown: string,
  line: number,
  checked?: boolean
): ToggleTaskResult {
  const lines = markdown.split(/\r?\n/);
  if (!Number.isInteger(line) || line < 0 || line >= lines.length) {
    return { ok: false, error: '行号无效' };
  }
  const match = lines[line].match(TASK_LINE);
  if (!match) {
    return { ok: false, error: '该行不是任务勾选行' };
  }
  const nextChecked = checked ?? match[3].toLowerCase() !== 'x';
  lines[line] = `${match[1]}${match[2]} [${nextChecked ? 'x' : ' '}] ${match[4]}`;
  return { ok: true, markdown: lines.join('\n') };
}
