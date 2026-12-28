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
  /** 本条待办自己的紧急程度（行内 <!--gteam-urgency:…-->），无则为空串 */
  urgency: TaskItemUrgency | '';
  /** 本条待办自己的标签（行内 <!--gteam-tags:a,b-->） */
  tags: string[];
};

export type TaskItemUrgency = 'low' | 'medium' | 'high' | 'urgent';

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
const URGENCY_ANNOTATION = /\s*<!--gteam-urgency:(low|medium|high|urgent)-->/;
const TAGS_ANNOTATION = /\s*<!--gteam-tags:([^>]*?)-->/;
const ANY_ITEM_ANNOTATION = /\s*<!--gteam-(?:status|urgency|tags):[^>]*?-->/g;

export function parseItemUrgency(text: string): TaskItemUrgency | '' {
  const match = text.match(URGENCY_ANNOTATION);
  return match ? (match[1] as TaskItemUrgency) : '';
}

export function parseItemTags(text: string): string[] {
  const match = text.match(TAGS_ANNOTATION);
  if (!match) return [];
  return match[1]
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);
}

/** 去掉所有 gteam 行内注解（状态/紧急程度/标签），得到可见文案。 */
export function stripItemAnnotations(text: string): string {
  return text.replace(ANY_ITEM_ANNOTATION, '').trimEnd();
}

function sanitizeTag(tag: string): string {
  return tag.replace(/-{2,}/g, ' ').replace(/[,<>]/g, ' ').trim();
}

/**
 * 按行改写一条待办的紧急程度/标签；状态注解保持在行尾（服务端/MCP 按行尾解析状态）。
 */
export function applyItemMeta(
  text: string,
  patch: { urgency?: TaskItemUrgency | ''; tags?: string[] }
): string {
  const hadStatus = STATUS_ANNOTATION.test(text);
  const status = parseItemStatus(text);
  const urgency = patch.urgency !== undefined ? patch.urgency : parseItemUrgency(text);
  const tags = (patch.tags !== undefined ? patch.tags : parseItemTags(text)).map(sanitizeTag).filter(Boolean);
  let next = stripItemAnnotations(text);
  if (urgency) next += ` <!--gteam-urgency:${urgency}-->`;
  if (tags.length > 0) next += ` <!--gteam-tags:${Array.from(new Set(tags)).join(',')}-->`;
  if (hadStatus) next += ` <!--gteam-status:${status}-->`;
  return next;
}

export function setTaskMetaAtLine(
  markdown: string,
  line: number,
  patch: { urgency?: TaskItemUrgency | ''; tags?: string[] }
): string {
  const lines = markdown.split(/\r?\n/);
  if (line < 0 || line >= lines.length) return markdown;
  const match = lines[line].match(TASK_LINE);
  if (!match) return markdown;
  lines[line] = `${match[1]}${match[2]} [${match[3]}] ${applyItemMeta(match[4], patch)}`;
  return lines.join('\n');
}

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

/** 不带复选框的列表行（例如 AI 回填写进来的子项）：去掉列表符号、保留缩进层级，预览里当备注显示。 */
export function parseNoteLine(line: string): { indentLevel: number; text: string } | null {
  if (TASK_LINE.test(line)) return null;
  const match = line.match(/^(\s*)[-*+]\s+(.+)$/);
  if (!match) return null;
  return { indentLevel: indentLevelOf(match[1]), text: match[2].trim() };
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
        displayText: stripItemAnnotations(rawText),
        status: parseItemStatus(rawText),
        urgency: parseItemUrgency(rawText),
        tags: parseItemTags(rawText),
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

/**
 * 预览里某个分组覆盖的行范围。无标题的前言只到第一个标题为止
 * （修复：文档首行就是标题时，前言曾把整段原文再渲染一遍）。
 */
export function taskSectionRange(
  section: Pick<TaskListSection, 'heading' | 'startLine'>,
  sections: Pick<TaskListSection, 'heading' | 'startLine'>[],
  lineCount: number
): { from: number; to: number } {
  const starts = sections
    .filter((item) => item.heading != null)
    .map((item) => item.startLine)
    .sort((a, b) => a - b);
  const next =
    section.heading == null
      ? starts.find((start) => start >= section.startLine)
      : starts.find((start) => start > section.startLine);
  return { from: section.startLine, to: next ?? lineCount };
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
