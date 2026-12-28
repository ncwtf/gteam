import assert from 'node:assert/strict';
import test from 'node:test';
import {
  childFolderLocationOf,
  docRelativePathInFolder,
  folderNameChain,
  linkContextFromLibraryDoc,
  matchByMarkdownLink,
  parentLinkLocationOf,
  parseResolvedMdPath,
  resolveLinkLocation,
  shouldResolveOutsideCurrentFolder,
  type FolderLike
} from '../src/lib/markdownLinkResolve.ts';
import { resolveMarkdownLinkPath } from '../src/lib/simpleMarkdown.ts';

const folders: FolderLike[] = [
  { id: 'g1', projectId: 'p1', name: '说明', parentType: 'global', parentId: null, stage: null },
  { id: 'g2', projectId: 'p1', name: '角色', parentType: 'folder', parentId: 'g1', stage: null },
  { id: 'g3', projectId: 'p1', name: '安装', parentType: 'folder', parentId: 'g2', stage: null },
  { id: 'g4', projectId: 'p1', name: '其它', parentType: 'global', parentId: null, stage: null }
];

test('parseResolvedMdPath 解析多级 ../ 与子目录', () => {
  assert.deepEqual(parseResolvedMdPath('../../其它/a.md'), { ups: 2, dirs: ['其它'], fileName: 'a.md' });
  assert.deepEqual(parseResolvedMdPath('subdir/bar.md'), { ups: 0, dirs: ['subdir'], fileName: 'bar.md' });
  assert.deepEqual(parseResolvedMdPath('../x.md'), { ups: 1, dirs: [], fileName: 'x.md' });
  assert.equal(parseResolvedMdPath('..'), null);
});

test('多级 ../ 按完整文件夹链上溯，不靠半截树猜 basename', () => {
  const start = { type: 'folder' as const, projectId: 'p1', folderId: 'g3' };
  // 安装 → 角色 → 说明 → 全局，再进「其它」
  const hit = resolveLinkLocation(start, '../../../其它/指南.md', folders);
  assert.ok(hit);
  assert.equal(hit!.fileName, '指南.md');
  assert.deepEqual(hit!.location, { type: 'folder', projectId: 'p1', folderId: 'g4' });

  const upThree = resolveLinkLocation(start, '../../../交互说明.md', folders);
  assert.ok(upThree);
  assert.equal(upThree!.fileName, '交互说明.md');
  assert.deepEqual(upThree!.location, { type: 'global', projectId: 'p1' });

  // 两级回到「说明」文件夹内
  const upTwo = resolveLinkLocation(start, '../../同层.md', folders);
  assert.ok(upTwo);
  assert.equal(upTwo!.fileName, '同层.md');
  assert.deepEqual(upTwo!.location, { type: 'folder', projectId: 'p1', folderId: 'g1' });
});

test('缺父文件夹时多级上溯失败（调用方应先拉全量再试）', () => {
  const start = { type: 'folder' as const, projectId: 'p1', folderId: 'g3' };
  const partial = folders.filter((folder) => folder.id === 'g3');
  // 上一级仍能靠 parentId 跳出；再上一级需要父文件夹记录，因此多级失败
  assert.deepEqual(parentLinkLocationOf(start, partial), { type: 'folder', projectId: 'p1', folderId: 'g2' });
  assert.equal(resolveLinkLocation(start, '../../../交互说明.md', partial), null);
  assert.equal(resolveLinkLocation(start, '../../同层.md', partial), null);
});

test('子目录下降与 folder 链拼 relativePath', () => {
  const global = { type: 'global' as const, projectId: 'p1' };
  const child = childFolderLocationOf(global, '说明', folders);
  assert.deepEqual(child, { type: 'folder', projectId: 'p1', folderId: 'g1' });
  assert.deepEqual(folderNameChain('g3', folders), ['说明', '角色', '安装']);
  assert.equal(docRelativePathInFolder('g3', '安装.md', folders), '说明/角色/安装/安装.md');
});

test('浮动窗候选按相对路径精确匹配，不用 basename 兜底', () => {
  const siblings = [
    { item: { id: 'same' }, path: 'bar.md' },
    { item: { id: 'nested' }, path: 'subdir/bar.md' },
    { item: { id: 'parent' }, path: '../foo.md' }
  ];
  assert.equal(matchByMarkdownLink(siblings, 'a.md', 'subdir/bar.md')?.id, 'nested');
  assert.equal(matchByMarkdownLink(siblings, 'docs/a.md', '../subdir/bar.md')?.id, 'nested');
  assert.equal(matchByMarkdownLink(siblings, 'a.md', '../foo.md')?.id, 'parent');
  assert.equal(matchByMarkdownLink([{ item: { id: 'only' }, path: 'bar.md' }], 'a.md', 'subdir/bar.md'), null);
});

test('同目录 miss 后：多级 ../ 即使规范化掉斜杠也要外抛', () => {
  assert.equal(shouldResolveOutsideCurrentFolder('a.md', '../b.md'), true);
  assert.equal(shouldResolveOutsideCurrentFolder('a.md', '../../b.md'), true);
  assert.equal(shouldResolveOutsideCurrentFolder('说明/角色/a.md', '../../b.md'), true);
  assert.equal(shouldResolveOutsideCurrentFolder('a.md', 'b.md'), false);
  assert.equal(shouldResolveOutsideCurrentFolder('a.md', 'subdir/b.md'), true);
  // 带目录前缀的当前文件 + 同名链接，解析后离开 basename 范围
  assert.equal(shouldResolveOutsideCurrentFolder('dir/a.md', 'b.md'), true);
});

test('位置 walk 与 resolveMarkdownLinkPath(basename) 对齐（浮动窗跨目录）', () => {
  const current = '安装说明.md';
  const link = '../../../其它/指南.md';
  const resolved = resolveMarkdownLinkPath(current, link);
  assert.equal(resolved, '../../../其它/指南.md');
  const hit = resolveLinkLocation({ type: 'folder', projectId: 'p1', folderId: 'g3' }, resolved, folders);
  assert.equal(hit?.location.type, 'folder');
  assert.equal(hit && hit.location.type === 'folder' ? hit.location.folderId : null, 'g4');
});

test('linkContextFromLibraryDoc 从文档父级还原起点', () => {
  assert.deepEqual(
    linkContextFromLibraryDoc({ projectId: 'p1', parentType: 'folder', parentId: 'g3' }),
    { projectId: 'p1', location: { type: 'folder', projectId: 'p1', folderId: 'g3' } }
  );
  assert.deepEqual(
    linkContextFromLibraryDoc({ projectId: 'p1', parentType: 'global' }),
    { projectId: 'p1', location: { type: 'global', projectId: 'p1' } }
  );
});
