import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  archivedProjectLabel,
  isProjectArchived,
  sortArchivedProjects
} from '../src/lib/projectArchive';
import {
  documentIdFromImageSrc,
  documentImageMarkdown,
  parseMarkdownImageLine,
  TEST_FEEDBACK_LABEL,
  testFeedbackMetadataPatch,
    testFeedbackTags,
  testFeedbackUrgency
} from '../src/lib/testFeedback';

test('测试反馈紧急程度和自定义标签写在文档 metadata；状态按行', () => {
  assert.equal(TEST_FEEDBACK_LABEL, '测试反馈');
  assert.equal(testFeedbackUrgency({}), '');
  assert.equal(testFeedbackUrgency({ urgency: 'urgent' }), 'urgent');
  assert.deepEqual(testFeedbackTags({ tags: ['登录', '  ', '支付'] }), ['登录', '支付']);
  const metadata = testFeedbackMetadataPatch({ taskList: true, tags: ['旧'], status: 'fixed' }, { urgency: 'high', tags: ['登录'] });
  assert.equal(metadata.testFeedback, true);
  assert.equal(metadata.taskList, true);
  assert.equal(metadata.status, undefined);
  assert.equal(metadata.urgency, 'high');
  assert.deepEqual(metadata.tags, ['登录']);
});

test('粘贴图片写入指向文档内容的 Markdown', () => {
  const markdown = documentImageMarkdown('截图.png', '11111111-1111-4111-8111-111111111111');
  assert.equal(markdown, '![截图.png](/api/documents/11111111-1111-4111-8111-111111111111/content)');
  assert.equal(documentIdFromImageSrc('/api/documents/11111111-1111-4111-8111-111111111111/content'), '11111111-1111-4111-8111-111111111111');
  assert.deepEqual(parseMarkdownImageLine(markdown), {
    alt: '截图.png',
    src: '/api/documents/11111111-1111-4111-8111-111111111111/content'
  });
});

test('归档项目组按时间排序，名称以年月日为前缀且不改本名', () => {
  assert.equal(archivedProjectLabel('演示项目', '2026-12-07T16:00:00+08:00'), '2026-12-07 演示项目');
  assert.equal(isProjectArchived({ archivedAt: null }), false);
  assert.equal(isProjectArchived({ archivedAt: '2026-12-07T08:00:00.000Z' }), true);
  const sorted = sortArchivedProjects([
    { id: 'old', archivedAt: '2026-12-01T00:00:00.000Z' },
    { id: 'new', archivedAt: '2026-12-07T00:00:00.000Z' }
  ]);
  assert.deepEqual(sorted.map((item) => item.id), ['new', 'old']);
});

test('文件页提供归档和文件文件夹分享入口', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(path.join(here, '../src/components/FileManagerApp.tsx'), 'utf8')
    + readFileSync(path.join(here, '../src/components/file-manager/FileTreeSidebar.tsx'), 'utf8')
    + readFileSync(path.join(here, '../src/components/file-manager/FileManagerModals.tsx'), 'utf8');
  const share = readFileSync(path.join(here, '../src/lib/libraryShare.ts'), 'utf8');
  const archive = readFileSync(path.join(here, '../src/lib/projectArchive.ts'), 'utf8');
  assert.match(src, /归档/);
  assert.match(src, /取消归档/);
  assert.match(src, /已归档/);
  assert.match(src, /生成分享链接/);
  assert.match(src, /ShareLinkDialog/);
  assert.match(src, /handleArchiveProject/);
  assert.match(share, /\/api\/shares/);
  assert.match(archive, /\/api\/projects\/\$\{projectId\}\/archive/);
  assert.match(archive, /\/api\/projects\/\$\{projectId\}\/unarchive/);
});

test('项目组树头部有「归档」按钮，「已归档」分组常驻并可折叠', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/components/FileManagerApp.tsx', import.meta.url), 'utf8')
    + readFileSync(new URL('../src/components/file-manager/FileTreeSidebar.tsx', import.meta.url), 'utf8');
  assert.match(src, /tree-archive-btn/);
  assert.match(src, /已归档（\{archivedNodes\.length\}）/);
  assert.match(src, /setShowArchivedProjects/);
});
