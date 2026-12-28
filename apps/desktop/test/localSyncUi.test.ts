import assert from 'node:assert/strict';
import test from 'node:test';
import {
  conflictCopyName,
  isNestedPath,
  joinLocalPath,
  localFolderToOpen,
  localItemPath,
  parentPath,
  pathsEqual,
  relativeSyncSegments,
  sanitizePathSegment,
  moveSyncRoot
} from '../src/lib/localSyncUi.ts';

test('按本地根路径的分隔符拼接，并去掉非法文件名字符', () => {
  assert.equal(joinLocalPath('/home/user/sync', '项目组', '说明.md'), '/home/user/sync/项目组/说明.md');
  assert.equal(joinLocalPath('C:\\Users\\me\\sync', '项目组', 'a/b'), 'C:\\Users\\me\\sync\\项目组\\a b');
  assert.equal(sanitizePathSegment('a:b?c'), 'a_b_c');
});

test('项目组树映射到本地相对路径', () => {
  assert.deepEqual(
    relativeSyncSegments({ projectName: '桌面端', locationType: 'global', itemName: '说明.md' }),
    ['桌面端', '全局文档', '说明.md']
  );
  const folders = [
    { id: 'f1', name: '设计', parentType: 'global', parentId: null },
    { id: 'f2', name: '图标', parentType: 'folder', parentId: 'f1' }
  ];
  assert.deepEqual(
    relativeSyncSegments({
      projectName: '桌面端',
      locationType: 'folder',
      folder: folders[1],
      folders,
      itemName: 'logo.png'
    }),
    ['桌面端', '全局文档', '设计', '图标', 'logo.png']
  );
});

test('文件打开父文件夹，文件夹打开自身路径', () => {
  const root = '/tmp/sync';
  const filePath = localItemPath(root, ['桌面端', '说明.md']);
  assert.equal(filePath, '/tmp/sync/桌面端/说明.md');
  assert.equal(localFolderToOpen(root, ['桌面端', '说明.md'], true), '/tmp/sync/桌面端');
  assert.equal(localFolderToOpen(root, ['桌面端', '设计'], false), '/tmp/sync/桌面端/设计');
});

test('识别相等路径和嵌套路径，计算父目录', () => {
  assert.equal(pathsEqual('/tmp/sync/', '/tmp/sync'), true);
  assert.equal(pathsEqual('C:\\a\\b', 'C:\\A\\b'), true);
  assert.equal(isNestedPath('/tmp/sync', '/tmp/sync/proj'), true);
  assert.equal(isNestedPath('/tmp/sync/proj', '/tmp/sync'), false);
  assert.equal(isNestedPath('/tmp/sync', '/tmp/sync'), false);
  assert.equal(parentPath('/tmp/sync/proj/a.md'), '/tmp/sync/proj');
});

test('冲突文件名不加覆盖，而是追加来自旧目录标记', () => {
  const existing = new Set(['说明.md', '说明（来自旧目录）.md']);
  assert.equal(conflictCopyName('说明.md', existing), '说明（来自旧目录）2.md');
});

test('搬迁同步根目录时不覆盖已有文件，也不允许把新路径放到原路径里面', async () => {
  await assert.rejects(() => moveSyncRoot('/tmp/sync', '/tmp/sync/inner', {
    async exists() { return true; },
    async mkdir() {},
    async readDir() { return []; },
    async rename() {},
    async copyFile() {},
    async remove() {}
  }), /不能位于/);

  const files = new Map<string, 'file' | 'dir'>([
    ['/old', 'dir'],
    ['/old/a.md', 'file'],
    ['/new', 'dir'],
    ['/new/a.md', 'file']
  ]);
  const fs = {
    async exists(path: string) { return files.has(path); },
    async mkdir(path: string) { files.set(path, 'dir'); },
    async readDir(path: string) {
      if (files.get(path) === 'file') throw new Error('not a directory');
      const prefix = path.endsWith('/') ? path : path + '/';
      return [...files.keys()].filter((key) => key.startsWith(prefix) && !key.slice(prefix.length).includes('/')).map((key) => {
        const name = key.slice(prefix.length);
        return { name, isDirectory: files.get(key) === 'dir' };
      });
    },
    async rename(from: string, to: string) {
      const kind = files.get(from);
      if (!kind) throw new Error('missing');
      if (files.has(to)) throw new Error('exists');
      files.delete(from);
      files.set(to, kind);
    },
    async copyFile(from: string, to: string) {
      if (!files.has(from)) throw new Error('missing');
      files.set(to, 'file');
    },
    async remove(path: string) { files.delete(path); }
  };
  const result = await moveSyncRoot('/old', '/new', fs);
  assert.equal(result.moved, true);
  assert.match(result.warning || '', /未覆盖已有文件/);
  assert.equal(files.has('/new/a.md'), true);
  assert.equal(files.has('/new/a（来自旧目录）.md'), true);
  assert.equal(files.has('/old/a.md'), false);
});
