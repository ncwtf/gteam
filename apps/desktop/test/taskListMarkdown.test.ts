import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_TASK_LIST_MARKDOWN,
  parseTaskList,
  removeTaskListSection,
  sortParsedTaskGroups,
  sortTaskListByHeading,
  toggleTaskAtLine,
  setTaskStatusAtLine
} from '../src/lib/taskListMarkdown.ts';
import {
  canAutoSaveTaskList,
  isPlaceholderTaskList,
  loadLocalTaskList,
  pickOpenedTaskList,
  saveLocalTaskList,
  taskListStorageKey
} from '../src/lib/taskListStore.ts';
import { isTaskListApiMissing } from '../src/lib/taskListApi.ts';
import {
  canCreateTaskList,
  isTaskListDocument,
  taskListCreatePayload,
  taskListParentFields
} from '../src/lib/taskListDocument.ts';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

test('按标题分组，并识别 * / - 的勾选任务', () => {
  const markdown = `## 0.2.10

- [ ] 做方案
* [x] 已完成
普通一行

## 以后

- [ ] 再做一项
`;
  const sections = parseTaskList(markdown);
  assert.equal(sections[1]?.heading, '0.2.10');
  assert.equal(sections[1]?.items.length, 2);
  assert.equal(sections[1]?.items[0]?.text, '做方案');
  assert.equal(sections[1]?.items[0]?.checked, false);
  assert.equal(sections[1]?.items[1]?.checked, true);
  assert.equal(sections[2]?.heading, '以后');
  assert.equal(sections[2]?.items[0]?.text, '再做一项');
});

test('按行切换勾选状态，不改其它行', () => {
  const markdown = '## 0.2.10\n\n- [ ] 做方案\n* [x] 已完成\n';
  const checked = toggleTaskAtLine(markdown, 2, true);
  assert.equal(checked, '## 0.2.10\n\n- [x] 做方案\n* [x] 已完成\n');
  const unchecked = toggleTaskAtLine(checked, 3, false);
  assert.equal(unchecked, '## 0.2.10\n\n- [x] 做方案\n* [ ] 已完成\n');
});

test('本机按服务器和用户分别保存任务清单', () => {
  const store: Record<string, string> = {};
  const memory = {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => {
      store[key] = value;
    }
  };
  (globalThis as { localStorage?: typeof memory }).localStorage = memory;
  saveLocalTaskList('http://s', 'u1', '## A\n\n- [ ] x\n');
  assert.equal(loadLocalTaskList('http://s', 'u1'), '## A\n\n- [ ] x\n');
  assert.equal(loadLocalTaskList('http://s', 'u2'), null);
  assert.equal(taskListStorageKey('http://s', 'u1'), 'gteam.task-list:http://s:u1');
  assert.ok(DEFAULT_TASK_LIST_MARKDOWN.includes('## 待办'));
  delete (globalThis as { localStorage?: typeof memory }).localStorage;
});

test('分享接口尚未提供时按缺失处理', () => {
  assert.equal(isTaskListApiMissing({ response: { status: 404 } }), true);
  assert.equal(isTaskListApiMissing({ response: { status: 501 } }), true);
  assert.equal(isTaskListApiMissing({ response: { status: 500 } }), false);
});

test('任务清单可在项目组、全局文档、需求、阶段和文件夹下新建，并用 metadata 识别', () => {
  const project = taskListParentFields({ type: 'project' });
  const global = taskListParentFields({ type: 'global' });
  const requirement = taskListParentFields({ type: 'requirement', requirement: { id: 'r1' } });
  const stage = taskListParentFields({ type: 'stage', requirement: { id: 'r1' }, stageName: '开发' });
  const folder = taskListParentFields({ type: 'folder', folder: { id: 'f1' } });
  assert.deepEqual(project, { parentType: 'project', parentId: null });
  assert.deepEqual(global, { parentType: 'global', parentId: null });
  assert.deepEqual(requirement, { parentType: 'requirement', parentId: 'r1' });
  assert.deepEqual(stage, { parentType: 'stage', parentId: 'r1', stage: '开发' });
  assert.deepEqual(folder, { parentType: 'folder', parentId: 'f1' });
  assert.equal(canCreateTaskList({ type: 'project' }), true);
  assert.equal(canCreateTaskList({ type: 'settings' }), false);
  assert.equal(isTaskListDocument({ metadata: { taskList: true } }), true);
  assert.equal(isTaskListDocument({ metadata: { testFeedback: true } }), true);
  assert.equal(isTaskListDocument({ metadata: {} }), false);
  const payload = taskListCreatePayload('p1', '本周任务', { type: 'project' }, 'collaborative');
  assert.equal(payload?.parentType, 'project');
  assert.deepEqual(payload?.metadata, { taskList: true, testFeedback: true });
  assert.match(String(payload?.content), /问题描述/);
});

test('文件页在当前目录新建任务清单，不再从树空白处打开个人总清单', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(path.join(here, '../src/components/FileManagerApp.tsx'), 'utf8');
  assert.match(src, /新建测试反馈/);
  assert.match(src, /handleNewTaskList/);
  assert.match(src, /taskListCreatePayload/);
  assert.match(src, /api\.post\('\/api\/documents'/);
  assert.doesNotMatch(src, /打开任务清单/);
  assert.doesNotMatch(src, /treeBlank/);
  assert.doesNotMatch(src, /topView === 'task-list'/);
});

test('任务清单按文档保存和分享，不走个人 \/me 接口', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const view = readFileSync(path.join(here, '../src/components/TaskListView.tsx'), 'utf8');
  const api = readFileSync(path.join(here, '../src/lib/taskListApi.ts'), 'utf8');
  assert.match(view, /saveTaskListDocument/);
  assert.match(view, /setTaskMetaAtLine/);
  assert.match(view, /handlePaste/);
  assert.match(view, /createTaskListShare\(api, document\.id/);
  assert.match(api, /\/api\/documents\/\$\{documentId\}/);
  assert.match(api, /\/api\/task-lists\/\$\{documentId\}\/shares/);
  assert.doesNotMatch(api, /\/api\/task-lists\/me/);
});

test('任务组按名称自动排序，保留标题前的说明', () => {
  const markdown = `说明一行

## 杂项

- [ ] 后面做

## 0.2.10

- [x] 先做
`;
  const sorted = sortTaskListByHeading(markdown);
  assert.equal(
    sorted,
    `说明一行

## 0.2.10

- [x] 先做

## 杂项

- [ ] 后面做
`
  );
  const headings = sortParsedTaskGroups(parseTaskList(markdown))
    .map((section) => section.heading)
    .filter((heading) => heading != null);
  assert.deepEqual(headings, ['0.2.10', '杂项']);
});

test('删除任务组只在确认后从原文去掉该组', () => {
  const markdown = `## 甲

- [ ] 一

## 乙

- [ ] 二
`;
  const start = parseTaskList(markdown).find((section) => section.heading === '甲')?.startLine;
  assert.equal(start, 0);
  assert.equal(removeTaskListSection(markdown, start!), '## 乙\n\n- [ ] 二\n');
});

test('删除任务组要先弹出确认，确认后才改原文', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(path.join(here, '../src/components/TaskListView.tsx'), 'utf8');
  const askAt = src.indexOf('const askDeleteGroup');
  const confirmAt = src.indexOf('const confirmDeleteGroup');
  assert.ok(askAt >= 0 && confirmAt > askAt);
  assert.ok(src.includes('setPendingDelete(section)'));
  assert.match(src, /是否删除任务组/);
  assert.doesNotMatch(src.slice(askAt, confirmAt), /removeTaskListSection/);
  assert.match(src.slice(confirmAt), /removeTaskListSection/);
});

test('识别嵌套 * [ ] 子任务与按行状态注解', () => {
  const markdown = `## 组\n\n* [ ] 父任务 <!--gteam-status:pending-->\n  * [ ] 子任务 <!--gteam-status:fixed-->\n`;
  const sections = parseTaskList(markdown);
  const items = sections[1]?.items || [];
  assert.equal(items.length, 2);
  assert.equal(items[0]?.indentLevel, 0);
  assert.equal(items[1]?.indentLevel, 1);
  assert.equal(items[0]?.status, 'pending');
  assert.equal(items[1]?.status, 'fixed');
  assert.equal(items[1]?.displayText, '子任务');
  const next = setTaskStatusAtLine(markdown, items[0].line, 'retest_failed');
  assert.match(next, /<!--gteam-status:retest_failed-->/);
});

test('首行就是标题时，前言不再把整段原文渲染一遍', async () => {
  const { taskSectionRange } = await import('../src/lib/taskListMarkdown.ts');
  const markdown = '## 待办\n\n- [ ] a\n  * [ ] a1\n\n## next version\n- [ ] b\n';
  const sections = parseTaskList(markdown);
  const lineCount = markdown.split('\n').length;
  const preamble = sections.find((s) => s.heading == null)!;
  assert.deepEqual(taskSectionRange(preamble, sections, lineCount), { from: 0, to: 0 });
  const todo = sections.find((s) => s.heading === '待办')!;
  assert.deepEqual(taskSectionRange(todo, sections, lineCount), { from: 0, to: 5 });
  const nested = todo.items.find((item) => item.displayText === 'a1')!;
  assert.equal(nested.indentLevel, 1);
});

test('紧急程度和标签按每条待办存储，状态仍在行尾', async () => {
  const { setTaskMetaAtLine } = await import('../src/lib/taskListMarkdown.ts');
  let md = '- [ ] 甲 <!--gteam-status:fixed-->\n- [ ] 乙\n';
  md = setTaskMetaAtLine(md, 0, { urgency: 'high', tags: ['UI', 'mac'] });
  assert.equal(md.split('\n')[0], '- [ ] 甲 <!--gteam-urgency:high--> <!--gteam-tags:UI,mac--> <!--gteam-status:fixed-->');
  const items = parseTaskList(md)[0].items;
  assert.equal(items[0].urgency, 'high');
  assert.deepEqual(items[0].tags, ['UI', 'mac']);
  assert.equal(items[0].status, 'fixed');
  assert.equal(items[0].displayText, '甲');
  assert.equal(items[1].urgency, '');
  assert.deepEqual(items[1].tags, []);
  md = setTaskStatusAtLine(md, 0, 'retest_passed');
  assert.equal(parseTaskList(md)[0].items[0].urgency, 'high');
  md = setTaskMetaAtLine(md, 0, { urgency: '', tags: [] });
  assert.equal(md.split('\n')[0], '- [ ] 甲 <!--gteam-status:retest_passed-->');
});
