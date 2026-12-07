export type TaskListItem = {
  line: number;
  checked: boolean;
  text: string;
  marker: '-' | '*';
  indent: string;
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
      sections[sections.length - 1].items.push({
        line: index,
        checked: task[3].toLowerCase() === 'x',
        text: task[4],
        marker: task[2] as '-' | '*',
        indent: task[1]
      });
    }
  }
  return sections;
}

export function toggleTaskAtLine(markdown: string, line: number, checked?: boolean): string {
  const lines = markdown.split(/\r?\n/);
  if (line < 0 || line >= lines.length) return markdown;
  const match = lines[line].match(TASK_LINE);
  if (!match) return markdown;
  const nextChecked = checked ?? match[3].toLowerCase() !== 'x';
  lines[line] = `${match[1]}${match[2]} [${nextChecked ? 'x' : ' '}] ${match[4]}`;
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
