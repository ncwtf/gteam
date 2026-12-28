import assert from 'node:assert/strict';
import test from 'node:test';
import {
  basenamePath,
  findByResolvedPath,
  parseMarkdownDocLink,
  renderSimpleMarkdown,
  resolveMarkdownLinkPath,
  slugifyHeading
} from '../src/lib/simpleMarkdown.ts';

test('表格渲染成 table，而不是原始竖线', () => {
  const md = `| 功能 | 说明 |
| --- | --- |
| 预览 | 支持表格 |
| 链接 | 可跳转 |`;
  const html = renderSimpleMarkdown(md);
  assert.match(html, /<table class="md-table">/);
  assert.match(html, /<th>功能<\/th>/);
  assert.match(html, /<td>支持表格<\/td>/);
  assert.equal(html.includes('| 功能 |'), false);
});

test('常用 GFM：标题锚点、列表、代码块、图片与外链', () => {
  const md = `# 交互说明

## 目录

- 一项
- 二项

1. 先做
2. 再做

\`\`\`ts
const ok = true;
\`\`\`

![图](https://example.com/a.png)

请看 [官网](https://example.com) 与 [小节](#目录)。
`;
  const html = renderSimpleMarkdown(md);
  assert.match(html, /<h1 id="交互说明">/);
  assert.match(html, /<h2 id="目录">/);
  assert.match(html, /<ul>/);
  assert.match(html, /<ol>/);
  assert.match(html, /<pre><code class="language-ts">/);
  assert.match(html, /const ok = true;/);
  assert.match(html, /<img src="https:\/\/example.com\/a.png"/);
  assert.match(html, /href="https:\/\/example.com"/);
  assert.match(html, /href="#目录"/);
});

test('文档间 .md 链接解析与标记', () => {
  assert.deepEqual(parseMarkdownDocLink('./角色说明.md#安装'), {
    path: '角色说明.md',
    hash: '安装'
  });
  assert.deepEqual(parseMarkdownDocLink('../父目录/说明.md#节'), {
    path: '../父目录/说明.md',
    hash: '节'
  });
  assert.deepEqual(parseMarkdownDocLink('subdir/bar.md'), {
    path: 'subdir/bar.md',
    hash: null
  });
  assert.equal(parseMarkdownDocLink('https://a.com/x.md'), null);
  assert.equal(parseMarkdownDocLink('#only'), null);
  const html = renderSimpleMarkdown('详见 [角色说明](角色说明.md) 与 [第二节](./其它.md#二)。');
  assert.match(html, /class="md-doc-link"/);
  assert.match(html, /data-md-doc="角色说明.md"/);
  assert.match(html, /data-md-doc="其它.md"/);
  assert.match(html, /data-md-hash="二"/);
  assert.equal(basenamePath('docs/交互说明.md'), '交互说明.md');
});

test('相对路径解析与精确匹配，不用 basename 兜底', () => {
  assert.equal(resolveMarkdownLinkPath('交互说明.md', '../角色/安装.md'), '../角色/安装.md');
  assert.equal(resolveMarkdownLinkPath('docs/a.md', '../b.md'), 'b.md');
  assert.equal(resolveMarkdownLinkPath('docs/a.md', 'subdir/bar.md'), 'docs/subdir/bar.md');
  assert.equal(resolveMarkdownLinkPath('a.md', './b.md'), 'b.md');

  const files = [
    { path: 'bar.md', id: 'same-dir' },
    { path: 'subdir/bar.md', id: 'nested' },
    { path: '../foo.md', id: 'parent' }
  ];
  assert.equal(findByResolvedPath(files, 'subdir/bar.md')?.id, 'nested');
  assert.equal(findByResolvedPath(files, '../foo.md')?.id, 'parent');
  // 不能把 subdir/bar.md 误匹配成同目录 bar.md
  assert.equal(
    findByResolvedPath([{ path: 'bar.md', id: 'only-base' }], 'subdir/bar.md'),
    null
  );
  assert.equal(findByResolvedPath(files, 'bar.md')?.id, 'same-dir');
});

test('slugify 稳定', () => {
  assert.equal(slugifyHeading('交互说明'), '交互说明');
  assert.equal(slugifyHeading('Hello World'), 'hello-world');
});

test('任务列表仍可用', () => {
  const html = renderSimpleMarkdown('- [ ] 待办\n- [x] 完成');
  assert.match(html, /md-task-list/);
  assert.match(html, /md-task checked/);
  assert.match(html, /☐/);
  assert.match(html, /☑/);
});

test('嵌套子任务按缩进渲染成父任务下面的子列表', () => {
  const html = renderSimpleMarkdown('- [x] 父任务\n  * [ ] 子任务一\n  * [ ] 子任务二\n- [ ] 下一条');
  assert.match(html, /父任务<\/span><ul class="md-task-list"><li class="md-task"><span class="md-task-box">☐<\/span> <span class="md-task-text">子任务一/);
  assert.equal((html.match(/<ul class="md-task-list">/g) || []).length, 2);
  assert.match(html, /下一条<\/span><\/li><\/ul>$/);
});
