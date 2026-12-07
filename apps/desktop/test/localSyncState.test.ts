import test from 'node:test';
import assert from 'node:assert/strict';
import {
  engineRootForProject,
  normalizeSyncState,
  projectSyncDirectory,
  projectSyncPathFromState,
  syncDirName
} from '../src/lib/localSyncState.ts';

test('旧版每项目组路径会迁成启用列表 + legacyRoots', () => {
  const state = normalizeSyncState({
    'proj-1': '/tmp/old/root',
    'proj-2': '/tmp/other'
  });
  assert.equal(state.version, 2);
  assert.equal(state.globalRoot, null);
  assert.deepEqual(state.enabledProjectIds.sort(), ['proj-1', 'proj-2']);
  assert.equal(state.legacyRoots['proj-1'], '/tmp/old/root');
});

test('全局根下自动拼团队名/项目组名，并清理非法字符', () => {
  assert.equal(
    projectSyncDirectory('/tmp/sync', 'Acme/Team', '桌面:端', { teamId: 't1', projectId: 'p1' }),
    '/tmp/sync/Acme_Team/桌面_端'
  );
});

test('重名目录名用 id 后缀区分', () => {
  const used = new Set<string>();
  assert.equal(syncDirName('Team', 'aaaaaaaa-bbbb', used), 'Team');
  assert.equal(syncDirName('Team', 'cccccccc-dddd', used), 'Team_cccccccc');
});

test('启用且有全局根时，引擎 root 是团队层，用户目录是团队/项目组', () => {
  const state = normalizeSyncState({
    version: 2,
    globalRoot: '/tmp/sync',
    enabledProjectIds: ['p1'],
    legacyRoots: {}
  });
  assert.equal(
    engineRootForProject(state, { projectId: 'p1', projectName: '桌面端', teamName: 'GTeam', teamId: 't1' }),
    '/tmp/sync/GTeam'
  );
  assert.equal(
    projectSyncPathFromState(state, { projectId: 'p1', projectName: '桌面端', teamName: 'GTeam', teamId: 't1' }),
    '/tmp/sync/GTeam/桌面端'
  );
});

test('未启用时不返回路径', () => {
  const state = normalizeSyncState({
    version: 2,
    globalRoot: '/tmp/sync',
    enabledProjectIds: [],
    legacyRoots: {}
  });
  assert.equal(
    engineRootForProject(state, { projectId: 'p1', projectName: '桌面端', teamName: 'GTeam' }),
    null
  );
});
