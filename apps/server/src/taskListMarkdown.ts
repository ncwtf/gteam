/** 与 apps/desktop/src/lib/taskListMarkdown.ts 中 TASK_LINE / toggleTaskAtLine 行为对齐，不从 desktop 导入。 */

export const TEST_FEEDBACK_ITEM_STATUSES = [
  'pending',
  'fixed',
  'retest_passed',
  'retest_failed'
] as const;

export type TestFeedbackItemStatus = (typeof TEST_FEEDBACK_ITEM_STATUSES)[number];

const STATUS_SET = new Set<string>(TEST_FEEDBACK_ITEM_STATUSES);

/** 待办行：缩进 + 标记 + 勾选 + 正文（正文可含 <!--gteam-status:…-->）。 */
export const TASK_LINE = /^(\s*)([-*])\s+\[([ xX])\]\s+(.*)$/;
const STATUS_ANNOTATION = /\s*<!--gteam-status:(pending|fixed|retest_passed|retest_failed)-->\s*$/;

export type ToggleTaskResult =
  | { ok: true; markdown: string }
  | { ok: false; error: string };

export function parseItemStatus(text: string): TestFeedbackItemStatus {
  const match = text.match(STATUS_ANNOTATION);
  if (match && STATUS_SET.has(match[1])) return match[1] as TestFeedbackItemStatus;
  return 'pending';
}

export function stripItemStatus(text: string): string {
  return text.replace(STATUS_ANNOTATION, '').trimEnd();
}

export function applyItemStatus(text: string, status: TestFeedbackItemStatus): string {
  const base = stripItemStatus(text);
  return `${base} <!--gteam-status:${status}-->`;
}

export function normalizeItemStatus(raw: unknown): { ok: true; value: TestFeedbackItemStatus } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: 'pending' };
  }
  if (typeof raw !== 'string' || !STATUS_SET.has(raw)) {
    return { ok: false, error: '测试反馈状态无效' };
  }
  return { ok: true, value: raw as TestFeedbackItemStatus };
}

export function toggleTaskAtLine(
  markdown: string,
  line: number,
  checked?: boolean,
  status?: TestFeedbackItemStatus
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
  const body = status ? applyItemStatus(match[4], status) : match[4];
  lines[line] = `${match[1]}${match[2]} [${nextChecked ? 'x' : ' '}] ${body}`;
  return { ok: true, markdown: lines.join('\n') };
}
