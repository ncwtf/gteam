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
  items: TaskListItem[];
};

const TASK_LINE = /^(\s*)([-*])\s+\[([ xX])\]\s+(.*)$/;
const HEADING_LINE = /^(#{1,6})\s+(.+?)\s*$/;

export function parseTaskList(markdown: string): TaskListSection[] {
  const sections: TaskListSection[] = [{ heading: null, headingLevel: 0, items: [] }];
  const lines = markdown.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const heading = lines[index].match(HEADING_LINE);
    if (heading) {
      sections.push({
        heading: heading[2],
        headingLevel: heading[1].length,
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

export const DEFAULT_TASK_LIST_MARKDOWN = `## 待办

- [ ] 第一项任务
`;
