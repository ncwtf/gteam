import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSyncTreeRelativePath,
  legacyPathWithoutVirtualPrefix,
  parentForRelativePath,
  reservedVirtualDirectoryPaths,
  virtualPrefixSegments
} from '../src/lib/localSyncUi.ts';
import { isReservedVirtualDirectory, planSyncActions } from '../src/lib/localSyncEngine.ts';

const requirements = [
  {
    id: 'req-1',
    title: '登录',
    stages: [{ name: '产品原型' }, { name: '前端开发' }]
  }
];

test('sync-tree 全局文件夹要补上「全局文档」这一段', () => {
  const path = buildSyncTreeRelativePath(
    '01_标签管理',
    [{ name: '截图', parentType: 'global', parentId: null }],
    requirements
  );
  assert.equal(path, '01_标签管理/全局文档/截图');
});

test('sync-tree 全局文件夹下的文件也要带上「全局文档」', () => {
  const path = buildSyncTreeRelativePath(
    '01_标签管理',
    [
      { name: '截图', parentType: 'global', parentId: null },
      { name: '封面.png', parentType: 'folder', parentId: 'folder-1' }
    ],
    requirements
  );
  assert.equal(path, '01_标签管理/全局文档/截图/封面.png');
});

test('sync-tree 需求和阶段要补上标题和阶段名', () => {
  const reqPath = buildSyncTreeRelativePath(
    '01_标签管理',
    [{ name: '草稿.md', parentType: 'requirement', parentId: 'req-1' }],
    requirements
  );
  assert.equal(reqPath, '01_标签管理/登录/草稿.md');

  const stagePath = buildSyncTreeRelativePath(
    '01_标签管理',
    [{ name: '界面.png', parentType: 'stage', parentId: 'req-1', stage: '前端开发' }],
    requirements
  );
  assert.equal(stagePath, '01_标签管理/登录/前端开发/界面.png');
});

test('项目组根下的普通文件夹不插入虚拟层', () => {
  const path = buildSyncTreeRelativePath(
    '01_标签管理',
    [{ name: '参考资料', parentType: 'project', parentId: null }],
    requirements
  );
  assert.equal(path, '01_标签管理/参考资料');
});

test('约定的全局文档、需求、阶段目录是保留路径', () => {
  assert.deepEqual(reservedVirtualDirectoryPaths('01_标签管理', requirements), [
    '01_标签管理/全局文档',
    '01_标签管理/登录',
    '01_标签管理/登录/产品原型',
    '01_标签管理/登录/前端开发'
  ]);
  assert.equal(isReservedVirtualDirectory('01_标签管理/全局文档', '01_标签管理', requirements), true);
  assert.equal(isReservedVirtualDirectory('01_标签管理/全局文档/截图', '01_标签管理', requirements), false);
  assert.equal(isReservedVirtualDirectory('01_标签管理/登录', '01_标签管理', requirements), true);
});

test('本地已有约定的「全局文档」目录时，不会再建成服务端文件夹', () => {
  const actions = planSyncActions({
    projectId: 'p1',
    projectName: '01_标签管理',
    root: '/tmp/sync',
    requirements,
    remote: [],
    local: [
      { relativePath: '01_标签管理/全局文档', name: '全局文档', kind: 'folder' },
      { relativePath: '01_标签管理/全局文档/截图', name: '截图', kind: 'folder' }
    ]
  });
  assert.equal(actions.some((item) => item.type === 'mkdir-server' && item.relativePath === '01_标签管理/全局文档'), false);
  const shot = actions.find((item) => item.type === 'mkdir-server' && item.relativePath === '01_标签管理/全局文档/截图');
  assert.equal(shot?.type, 'mkdir-server');
});

test('virtualPrefixSegments 在 parentType=global 时只补项目名和全局文档', () => {
  assert.deepEqual(virtualPrefixSegments('01_标签管理', { parentType: 'global' }), ['01_标签管理', '全局文档']);
});

test('往需求、阶段、全局文档下新建时，父级不能落到项目组根', () => {
  const project = '01_标签管理';
  assert.deepEqual(
    parentForRelativePath(`${project}/登录/草稿.md`, project, [], requirements),
    { type: 'requirement', requirementId: 'req-1' }
  );
  assert.deepEqual(
    parentForRelativePath(`${project}/登录/前端开发/界面.png`, project, [], requirements),
    { type: 'stage', requirementId: 'req-1', stage: '前端开发' }
  );
  assert.deepEqual(
    parentForRelativePath(`${project}/登录/资料`, project, [], requirements),
    { type: 'requirement', requirementId: 'req-1' }
  );
  assert.deepEqual(
    parentForRelativePath(`${project}/登录/前端开发/截图`, project, [], requirements),
    { type: 'stage', requirementId: 'req-1', stage: '前端开发' }
  );
  assert.deepEqual(
    parentForRelativePath(`${project}/全局文档/封面.png`, project, [], requirements),
    { type: 'global' }
  );
  assert.deepEqual(
    parentForRelativePath(`${project}/参考资料/说明.md`, project, [], requirements),
    { type: 'project' }
  );
  const remote = [{ id: 'folder-1', kind: 'folder', relativePath: `${project}/登录/前端开发/截图` }];
  assert.deepEqual(
    parentForRelativePath(`${project}/登录/前端开发/截图/界面.png`, project, remote, requirements),
    { type: 'folder', folderId: 'folder-1' }
  );
});

test('legacyPathWithoutVirtualPrefix 去掉约定的虚拟层', () => {
  assert.equal(
    legacyPathWithoutVirtualPrefix('01_标签管理/全局文档/封面.png', '01_标签管理', requirements),
    '01_标签管理/封面.png'
  );
  assert.equal(
    legacyPathWithoutVirtualPrefix('01_标签管理/全局文档/截图/封面.png', '01_标签管理', requirements),
    '01_标签管理/截图/封面.png'
  );
  assert.equal(
    legacyPathWithoutVirtualPrefix('01_标签管理/登录/草稿.md', '01_标签管理', requirements),
    '01_标签管理/草稿.md'
  );
  assert.equal(
    legacyPathWithoutVirtualPrefix('01_标签管理/登录/前端开发/界面.png', '01_标签管理', requirements),
    '01_标签管理/界面.png'
  );
  assert.equal(
    legacyPathWithoutVirtualPrefix('01_标签管理/普通/文件.md', '01_标签管理', requirements),
    null
  );
});

test('以前落在项目组根下的全局文档，同步时会挪到约定目录，不会当成根上的新文件', () => {
  const actions = planSyncActions({
    projectId: 'p1',
    projectName: '01_标签管理',
    root: '/tmp/sync',
    requirements,
    remote: [{
      id: 'doc-1',
      kind: 'file',
      name: '封面.png',
      relativePath: '01_标签管理/全局文档/封面.png',
      uiId: 'library-doc-1',
      checksum: 'abc',
      size: 3
    }],
    local: [{
      kind: 'file',
      name: '封面.png',
      relativePath: '01_标签管理/封面.png',
      checksum: 'abc',
      size: 3
    }]
  });
  const move = actions.find((item) => item.type === 'move-local');
  assert.equal(move && move.type === 'move-local' ? move.fromPath : '', '01_标签管理/封面.png');
  assert.equal(move && move.type === 'move-local' ? move.relativePath : '', '01_标签管理/全局文档/封面.png');
  assert.equal(actions.some((item) => item.type === 'push' && item.relativePath === '01_标签管理/封面.png'), false);
  assert.equal(actions.some((item) => item.type === 'pull' && item.relativePath === '01_标签管理/全局文档/封面.png'), false);
  assert.equal(actions.some((item) => item.type === 'synced' && item.relativePath === '01_标签管理/全局文档/封面.png'), true);
});

test('项目组根下另一份不同文件不会被挪进全局文档', () => {
  const actions = planSyncActions({
    projectId: 'p1',
    projectName: '01_标签管理',
    root: '/tmp/sync',
    requirements,
    remote: [{
      id: 'doc-global',
      kind: 'file',
      name: '封面.png',
      relativePath: '01_标签管理/全局文档/封面.png',
      uiId: 'library-doc-global',
      checksum: 'abc',
      size: 3
    }],
    local: [{
      kind: 'file',
      name: '封面.png',
      relativePath: '01_标签管理/封面.png',
      checksum: 'xyz',
      size: 3
    }],
    manifest: {
      version: 1,
      projectId: 'p1',
      projectName: '01_标签管理',
      root: '/tmp/sync',
      items: {
        '01_标签管理/封面.png': { kind: 'file', documentId: 'other-doc', localChecksum: 'xyz', localSize: 3 }
      }
    }
  });
  assert.equal(actions.some((item) => item.type === 'move-local'), false);
  assert.equal(actions.some((item) => item.type === 'pull' && item.relativePath === '01_标签管理/全局文档/封面.png'), true);
});

test('旧路径下的全局文件夹不会再被建成项目组根上的服务端文件夹', () => {
  const actions = planSyncActions({
    projectId: 'p1',
    projectName: '01_标签管理',
    root: '/tmp/sync',
    requirements,
    remote: [
      {
        id: 'folder-1',
        kind: 'folder',
        name: '截图',
        relativePath: '01_标签管理/全局文档/截图',
        uiId: 'folder-folder-1'
      },
      {
        id: 'doc-1',
        kind: 'file',
        name: '封面.png',
        relativePath: '01_标签管理/全局文档/截图/封面.png',
        uiId: 'library-doc-1',
        checksum: 'abc',
        size: 3
      }
    ],
    local: [
      { kind: 'folder', name: '截图', relativePath: '01_标签管理/截图' },
      { kind: 'file', name: '封面.png', relativePath: '01_标签管理/截图/封面.png', checksum: 'abc', size: 3 }
    ]
  });
  assert.equal(actions.some((item) => item.type === 'mkdir-server' && item.relativePath === '01_标签管理/截图'), false);
  const move = actions.find((item) => item.type === 'move-local');
  assert.equal(move && move.type === 'move-local' ? move.fromPath : '', '01_标签管理/截图/封面.png');
  assert.equal(move && move.type === 'move-local' ? move.relativePath : '', '01_标签管理/全局文档/截图/封面.png');
  assert.equal(actions.some((item) => item.type === 'remove-local-if-empty' && item.relativePath === '01_标签管理/截图'), true);
});
