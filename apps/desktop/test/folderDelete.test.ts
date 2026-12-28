import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FOLDER_NOT_EMPTY_ERROR,
  isFolderNotEmptyError,
  planFolderCascade,
  runFolderCascade,
  type CascadeFolder
} from '../src/lib/folderDelete.ts';

const root: CascadeFolder = { id: 'root', projectId: 'p1', parentType: 'project', parentId: null };
const child: CascadeFolder = { id: 'child', projectId: 'p1', parentType: 'folder', parentId: 'root' };
const leaf: CascadeFolder = { id: 'leaf', projectId: 'p1', parentType: 'folder', parentId: 'child' };

test('识别服务端「文件夹不为空」错误', () => {
  assert.equal(isFolderNotEmptyError(FOLDER_NOT_EMPTY_ERROR), true);
  assert.equal(isFolderNotEmptyError('删除失败'), false);
});

test('递归删除计划先删子孙文档和文件夹，最后删自己', () => {
  const ops = planFolderCascade(root, [root, child, leaf], [
    { id: 'doc-leaf', parentType: 'folder', parentId: 'leaf' },
    { id: 'doc-root', parentType: 'folder', parentId: 'root' },
    { id: 'ignored', parentType: 'project', parentId: null }
  ]);
  assert.deepEqual(ops, [
    { type: 'document', id: 'doc-leaf' },
    { type: 'folder', projectId: 'p1', folderId: 'leaf' },
    { type: 'folder', projectId: 'p1', folderId: 'child' },
    { type: 'document', id: 'doc-root' },
    { type: 'folder', projectId: 'p1', folderId: 'root' }
  ]);
});

test('执行级联删除时，已经不存在的对象不当作失败', async () => {
  const deleted: string[] = [];
  await runFolderCascade([
    { type: 'document', id: 'doc-1' },
    { type: 'folder', projectId: 'p1', folderId: 'f-1' }
  ], {
    async deleteDocument(id) {
      deleted.push(`doc:${id}`);
      throw new Error('文档不存在');
    },
    async deleteFolder(projectId, folderId) {
      deleted.push(`folder:${projectId}/${folderId}`);
    }
  });
  assert.deepEqual(deleted, ['doc:doc-1', 'folder:p1/f-1']);
});
