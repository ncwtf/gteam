export type TestFeedbackItemStatus = 'pending' | 'fixed' | 'retest_passed' | 'retest_failed';

export const TEST_FEEDBACK_ITEM_STATUSES: { value: TestFeedbackItemStatus; label: string }[] = [
  { value: 'pending', label: '待处理' },
  { value: 'fixed', label: '已修复' },
  { value: 'retest_passed', label: '复测通过' },
  { value: 'retest_failed', label: '复测不通过' }
];

export type TaskListItem = {
  line: number;
  checked: boolean;
  text: string;
  /** 去掉状态注解后的可见文案 */
  displayText: string;
  status: TestFeedbackItemStatus;
  marker: '-' | '*';
  indent: string;
  /** 缩进空格数，用于嵌套预览 */
  indentLevel: number;
};

export type TaskListSection = {
  heading: string | null;
  headingLevel: number;
  startLine: number;
  items: TaskListItem[];
};

export type TaskListBlock = {
  heading: string | null;
  headingLevel: number;
  from: number;
  to: number;
};

const TASK_LINE = /^(\s*)([-*])\s+\[([ xX])\]\s+(.*)$/;
const HEADING_LINE = /^(#{1,6})\s+(.+?)\s*$/;
const STATUS_ANNOTATION = /\s*<!--gteam-status:(pending|fixed|retest_passed|retest_failed)-->\s*$/;
const STATUS_SET = new Set(['pending', 'fixed', 'retest_passed', 'retest_failed']);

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

function indentLevelOf(indent: string): number {
  // 每 2 个空格或 1 个 tab 算一层
  const expanded = indent.replace(/\t/g, '  ');
  return Math.floor(expanded.length / 2);
}

export function parseTaskList(markdown: string): TaskListSection[] {
  const sections: TaskListSection[] = [{ heading: null, headingLevel: 0, startLine: 0, items: [] }];
  const lines = markdown.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const heading = lines[index].match(HEADING_LINE);
    if (heading) {
      sections.push({
        heading: heading[2],
        headingLevel: heading[1].length,
        startLine: index,
        items: []
      });
      continue;
    }
    const task = lines[index].match(TASK_LINE);
    if (task) {
      const rawText = task[4];
      sections[sections.length - 1].items.push({
        line: index,
        checked: task[3].toLowerCase() === 'x',
        text: rawText,
        displayText: stripItemStatus(rawText),
        status: parseItemStatus(rawText),
        marker: task[2] as '-' | '*',
        indent: task[1],
        indentLevel: indentLevelOf(task[1])
      });
    }
  }
  return sections;
}

export function toggleTaskAtLine(
  markdown: string,
  line: number,
  checked?: boolean,
  status?: TestFeedbackItemStatus
): string {
  const lines = markdown.split(/\r?\n/);
  if (line < 0 || line >= lines.length) return markdown;
  const match = lines[line].match(TASK_LINE);
  if (!match) return markdown;
  const nextChecked = checked ?? match[3].toLowerCase() !== 'x';
  const body = status ? applyItemStatus(match[4], status) : match[4];
  lines[line] = `${match[1]}${match[2]} [${nextChecked ? 'x' : ' '}] ${body}`;
  return lines.join('\n');
}

export function setTaskStatusAtLine(markdown: string, line: number, status: TestFeedbackItemStatus): string {
  const lines = markdown.split(/\r?\n/);
  if (line < 0 || line >= lines.length) return markdown;
  const match = lines[line].match(TASK_LINE);
  if (!match) return markdown;
  lines[line] = `${match[1]}${match[2]} [${match[3]}] ${applyItemStatus(match[4], status)}`;
  return lines.join('\n');
}

export function compareTaskGroupName(a: string, b: string): number {
  return a.localeCompare(b, 'zh-CN', { numeric: true, sensitivity: 'base' });
}

export function sortParsedTaskGroups(sections: TaskListSection[]): TaskListSection[] {
  const preamble = sections.filter((section) => section.heading == null);
  const groups = sections
    .filter((section) => section.heading != null)
    .sort((a, b) => compareTaskGroupName(a.heading || '', b.heading || ''));
  return [...preamble, ...groups];
}

export function taskListBlocks(markdown: string): TaskListBlock[] {
  const lines = markdown.split(/\r?\n/);
  const blocks: TaskListBlock[] = [{ heading: null, headingLevel: 0, from: 0, to: lines.length }];
  for (let index = 0; index < lines.length; index += 1) {
    const heading = lines[index].match(HEADING_LINE);
    if (!heading) continue;
    blocks[blocks.length - 1].to = index;
    blocks.push({
      heading: heading[2],
      headingLevel: heading[1].length,
      from: index,
      to: lines.length
    });
  }
  return blocks;
}

function joinMarkdownLines(lines: string[], original: string): string {
  const text = lines.join('\n');
  if (original.endsWith('\n') && !text.endsWith('\n')) return `${text}\n`;
  return text;
}

export function sortTaskListByHeading(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const blocks = taskListBlocks(markdown);
  if (blocks.length <= 1) return markdown;
  const [preamble, ...groups] = blocks;
  const sorted = [...groups].sort((a, b) => compareTaskGroupName(a.heading || '', b.heading || ''));
  return joinMarkdownLines(
    [...lines.slice(preamble.from, preamble.to), ...sorted.flatMap((block) => lines.slice(block.from, block.to))],
    markdown
  );
}

export function removeTaskListSection(markdown: string, startLine: number): string {
  const lines = markdown.split(/\r?\n/);
  const block = taskListBlocks(markdown).find((item) => item.heading != null && item.from === startLine);
  if (!block) return markdown;
  return joinMarkdownLines([...lines.slice(0, block.from), ...lines.slice(block.to)], markdown);
}

export const DEFAULT_TASK_LIST_MARKDOWN = `## 待办

- [ ] 第一项任务
`;
