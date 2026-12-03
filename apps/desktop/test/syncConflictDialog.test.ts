import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SYNC_CONFLICTS_EVENT,
  SYNC_STATUS_EVENT,
  type SyncConflict
} from '../src/lib/localSyncRuntime.ts';
import {
  applyConflictChoice,
  attachSyncConflictListeners,
  createConflictDialogState,
  describeSyncSide,
  dismissConflictDialog,
  formatSyncSize,
  formatSyncTime,
  receivePendingConflicts,
  selectConflict,
  syncConflictReasonLabel,
  visibleConflicts
} from '../src/lib/syncConflictDialog.ts';

function conflict(partial: Partial<SyncConflict> & Pick<SyncConflict, 'id'>): SyncConflict {
  return {
    projectId: 'p1',
    relativePath: '桌面端/说明.md',
    reason: 'both-changed',
    local: {
      path: '/tmp/sync/桌面端/说明.md',
      name: '说明.md',
      size: 12,
      updatedAt: '2026-12-03T09:00:00.000Z',
      checksum: 'local'
    },
    server: {
      path: '桌面端/说明.md',
      name: '说明.md',
      documentId: 'doc-1',
      size: 15,
      updatedAt: '2026-12-03T09:05:00.000Z',
      checksum: 'server'
    },
    ...partial
  };
}

test('冲突原因、大小和时间按中文和上海时区展示', () => {
  assert.equal(syncConflictReasonLabel('both-changed'), '本地和服务器都改过这份文件');
  assert.equal(syncConflictReasonLabel('content-mismatch'), '本地和服务器的内容不一致');
  assert.equal(formatSyncSize(800), '800 字节');
  assert.equal(formatSyncSize(2048), '2.0 KB');
  assert.equal(formatSyncSize(null), '未知大小');
  assert.match(formatSyncTime('2026-12-03T09:00:00.000Z'), /17:00:00（上海时间）/);
  assert.equal(formatSyncTime(null), '时间未知');
  const side = describeSyncSide({ path: '/tmp/a.md', name: 'a.md', size: 800, updatedAt: '2026-12-03T09:00:00.000Z' });
  assert.equal(side.name, 'a.md');
  assert.equal(side.size, '800 字节');
  assert.match(side.updatedAt, /17:00:00（上海时间）/);
});

test('跳过不会从待处理列表里拿掉该项，只是本轮不再弹出', () => {
  const first = conflict({ id: 'p1:a.md', relativePath: '桌面端/a.md', local: { path: '/tmp/a.md', name: 'a.md' }, server: { path: 'a.md', name: 'a.md', documentId: 'd1' } });
  const second = conflict({ id: 'p1:b.md', relativePath: '桌面端/b.md', local: { path: '/tmp/b.md', name: 'b.md' }, server: { path: 'b.md', name: 'b.md', documentId: 'd2' } });
  let state = createConflictDialogState([first, second]);
  assert.equal(state.open, true);
  assert.equal(state.currentId, first.id);
  assert.equal(visibleConflicts(state.pending, state.deferredIds).length, 2);

  state = applyConflictChoice(state, first.id, 'skip');
  assert.deepEqual(state.pending.map((item) => item.id), [first.id, second.id]);
  assert.deepEqual(state.deferredIds, [first.id]);
  assert.equal(state.currentId, second.id);
  assert.equal(state.open, true);
  assert.equal(visibleConflicts(state.pending, state.deferredIds).length, 1);

  state = applyConflictChoice(state, second.id, 'skip');
  assert.deepEqual(state.pending.map((item) => item.id), [first.id, second.id]);
  assert.equal(state.open, false);
  assert.equal(visibleConflicts(state.pending, state.deferredIds).length, 0);

  // 引擎再次上报同一批冲突时，不要自动再弹出已跳过的项
  state = receivePendingConflicts(state, [first, second]);
  assert.equal(state.open, false);
  assert.deepEqual(state.deferredIds, [first.id, second.id]);
});

test('用本地或用服务器后，按引擎返回的待处理列表更新，不自动处理其余冲突', () => {
  const first = conflict({ id: 'p1:a.md' });
  const second = conflict({ id: 'p1:b.md', relativePath: '桌面端/b.md' });
  let state = createConflictDialogState([first, second]);
  state = applyConflictChoice(state, first.id, 'local', [second]);
  assert.deepEqual(state.pending.map((item) => item.id), [second.id]);
  assert.equal(state.currentId, second.id);
  assert.equal(state.open, true);

  state = applyConflictChoice(state, second.id, 'server', []);
  assert.deepEqual(state.pending, []);
  assert.equal(state.open, false);
});

test('关掉窗口不改文件，本轮不再自动弹出；出现新的冲突时再打开', () => {
  const first = conflict({ id: 'p1:a.md' });
  const second = conflict({ id: 'p1:c.md', relativePath: '桌面端/c.md' });
  let state = createConflictDialogState([first]);
  state = dismissConflictDialog(state);
  assert.equal(state.open, false);
  assert.deepEqual(state.pending.map((item) => item.id), [first.id]);
  assert.deepEqual(state.deferredIds, [first.id]);

  state = receivePendingConflicts(state, [first]);
  assert.equal(state.open, false);

  state = receivePendingConflicts(state, [first, second]);
  assert.equal(state.open, true);
  assert.equal(state.currentId, second.id);
});

test('可从列表里选中另一项冲突', () => {
  const first = conflict({ id: 'p1:a.md' });
  const second = conflict({ id: 'p1:b.md', relativePath: '桌面端/b.md' });
  const state = selectConflict(createConflictDialogState([first, second]), second.id);
  assert.equal(state.currentId, second.id);
  assert.equal(state.open, true);
});

test('监听 gteam-sync-conflicts 和 gteam-sync-status，并以 listPendingConflicts 刷新列表', () => {
  const first = conflict({ id: 'p1:a.md' });
  const second = conflict({ id: 'p1:b.md', relativePath: '桌面端/b.md' });
  let listed: SyncConflict[] = [first];
  const target = new EventTarget();
  const seen: SyncConflict[][] = [];
  const stop = attachSyncConflictListeners((conflicts) => {
    seen.push(conflicts);
  }, {
    listPending: () => listed,
    target
  });

  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].map((item) => item.id), [first.id]);

  listed = [first, second];
  target.dispatchEvent(new CustomEvent(SYNC_CONFLICTS_EVENT, { detail: { type: 'conflicts', projectId: 'p1', conflicts: listed } }));
  listed = [second];
  target.dispatchEvent(new CustomEvent(SYNC_STATUS_EVENT, { detail: { type: 'status', projectId: 'p1', statuses: [], syncedIds: [] } }));

  assert.equal(SYNC_CONFLICTS_EVENT, 'gteam-sync-conflicts');
  assert.equal(SYNC_STATUS_EVENT, 'gteam-sync-status');
  assert.deepEqual(seen[1].map((item) => item.id), [first.id, second.id]);
  assert.deepEqual(seen[2].map((item) => item.id), [second.id]);

  stop();
  listed = [first];
  target.dispatchEvent(new CustomEvent(SYNC_CONFLICTS_EVENT));
  assert.equal(seen.length, 3);
});
