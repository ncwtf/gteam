import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_TASK_LIST_MARKDOWN,
  parseTaskList,
  toggleTaskAtLine
} from '../src/lib/taskListMarkdown.ts';
import {
  loadLocalTaskList,
  saveLocalTaskList,
  taskListStorageKey
} from '../src/lib/taskListStore.ts';
import { isTaskListApiMissing } from '../src/lib/taskListApi.ts';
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

test('左侧项目组树空白处右键会打开任务清单，不绑项目组', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(path.join(here, '../src/components/FileManagerApp.tsx'), 'utf8');
  assert.match(src, /打开任务清单/);
  assert.match(src, /treeBlank/);
  assert.match(src, /TaskListView/);
  assert.match(src, /topView === 'task-list'/);
});
