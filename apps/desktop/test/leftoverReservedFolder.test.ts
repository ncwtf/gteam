import assert from 'node:assert/strict';
import test from 'node:test';
import {
  leftoverReservedFolderHint,
  leftoverReservedFolderLabel,
  leftoverReservedFolderName,
  reservedFolderCreateError
} from '../src/lib/localSyncUi.ts';

const requirements = [
  {
    id: 'req-1',
    title: '登录',
    stages: [{ name: '产品原型' }, { name: '前端开发' }]
  }
];

test('项目组根下误建的「全局文档」文件夹要标出来', () => {
  assert.equal(
    leftoverReservedFolderName({ name: '全局文档', parentType: 'project', parentId: null }, requirements),
    '全局文档'
  );
  assert.equal(leftoverReservedFolderLabel('全局文档'), '全局文档（重复，可手动删除）');
  assert.ok(leftoverReservedFolderHint(true)?.includes('重复，可手动删除'));
  assert.equal(leftoverReservedFolderHint(false), null);
});

test('约定的需求、阶段同名文件夹也要标出来，普通文件夹不用', () => {
  assert.equal(
    leftoverReservedFolderName({ name: '登录', parentType: 'project', parentId: null }, requirements),
    '登录'
  );
  assert.equal(
    leftoverReservedFolderName(
      { name: '前端开发', parentType: 'requirement', parentId: 'req-1' },
      requirements
    ),
    '前端开发'
  );
  assert.equal(
    leftoverReservedFolderName({ name: '截图', parentType: 'project', parentId: null }, requirements),
    null
  );
  assert.equal(
    leftoverReservedFolderName({ name: '全局文档', parentType: 'global', parentId: null }, requirements),
    null
  );
});

test('约定虚拟目录所在层级不能再新建同名文件夹', () => {
  assert.ok(reservedFolderCreateError('全局文档', { type: 'project' }, requirements));
  assert.ok(reservedFolderCreateError('登录', { type: 'project' }, requirements));
  assert.ok(
    reservedFolderCreateError(
      '前端开发',
      { type: 'requirement', requirement: { id: 'req-1', title: '登录', stages: [{ name: '前端开发' }] } },
      requirements
    )
  );
  assert.equal(reservedFolderCreateError('截图', { type: 'project' }, requirements), null);
  assert.equal(reservedFolderCreateError('全局文档', { type: 'global' }, requirements), null);
});
