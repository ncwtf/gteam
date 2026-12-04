import assert from 'node:assert/strict';
import test from 'node:test';
import { directoryPathsFor, planUploadTree, sanitizeRelativePath } from '../src/lib/folderDrop.ts';

test('相对路径去掉 .. 和绝对路径', () => {
  assert.equal(sanitizeRelativePath('foo/bar.txt'), 'foo/bar.txt');
  assert.equal(sanitizeRelativePath('foo\\bar.txt'), 'foo/bar.txt');
  assert.equal(sanitizeRelativePath('../secret'), null);
  assert.equal(sanitizeRelativePath('/etc/passwd'), null);
  assert.equal(sanitizeRelativePath('C:\\\\Windows\\\\a.txt'), null);
});

test('按目录层级规划上传树', () => {
  const file = (name: string) => ({ name, size: 1 } as File);
  const plan = planUploadTree([
    { relativePath: 'docs/a/readme.md', file: file('readme.md') },
    { relativePath: 'docs/b/notes.txt', file: file('notes.txt') }
  ], ['empty']);
  assert.deepEqual(plan.folders.map((item) => item.relativePath), ['docs', 'empty', 'docs/a', 'docs/b']);
  assert.equal(plan.folders[2].parentRelativePath, 'docs');
  assert.equal(plan.files[0].parentRelativePath, 'docs/a');
  assert.equal(plan.files[0].name, 'readme.md');
});

test('空目录也会被收进规划', () => {
  assert.deepEqual(directoryPathsFor(['a/b.txt'], ['a/c']), ['a', 'a/c']);
});
