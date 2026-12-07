import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearSyncEngineState,
  getSyncedItemIds,
  listPendingConflicts,
  planSyncActions,
  resolveSyncConflict,
  runSyncPlan,
  type SyncIo,
  type SyncLocalNode,
  type SyncManifest,
  type SyncRemoteNode
} from '../src/lib/localSyncEngine.ts';

function node(partial: Partial<SyncRemoteNode> & Pick<SyncRemoteNode, 'id' | 'relativePath' | 'name'>): SyncRemoteNode {
  return {
    kind: 'file',
    uiId: `library-${partial.id}`,
    ...partial
  };
}

function local(partial: Partial<SyncLocalNode> & Pick<SyncLocalNode, 'relativePath' | 'name'>): SyncLocalNode {
  return { kind: 'file', ...partial };
}

function ioFor(files: Map<string, Uint8Array>, remote: Map<string, Uint8Array>): SyncIo & { uploaded: string[] } {
  const uploaded: string[] = [];
  return {
    uploaded,
    async readFile(relativePath) {
      const bytes = files.get(relativePath);
      if (!bytes) throw new Error('missing local ' + relativePath);
      return bytes;
    },
    async writeFile(relativePath, bytes) {
      files.set(relativePath, bytes);
    },
    async ensureDir() {},
    async remove(relativePath) {
      files.delete(relativePath);
    },
    async download(documentId) {
      const bytes = remote.get(documentId);
      if (!bytes) throw new Error('missing remote ' + documentId);
      return bytes;
    },
    async upload(input) {
      uploaded.push(input.name);
      const id = input.documentId || `new-${input.name}`;
      remote.set(id, input.bytes);
      files.set(input.relativePath, input.bytes);
      return { id, updatedAt: '2026-12-03T00:00:00.000Z', size: input.bytes.byteLength };
    }
  };
}

test('服务端新文件会被拉到本地，且标记为已同步', async () => {
  clearSyncEngineState();
  const files = new Map<string, Uint8Array>();
  const remote = new Map([['doc-1', new TextEncoder().encode('hello')]]);
  const actions = planSyncActions({
    projectId: 'p1',
    projectName: '桌面端',
    root: '/tmp/sync',
    remote: [node({ id: 'doc-1', name: '说明.md', relativePath: '桌面端/说明.md', size: 5, checksum: 'aaa' })],
    local: []
  });
  assert.equal(actions[0]?.type, 'pull');
  const result = await runSyncPlan({
    projectId: 'p1',
    projectName: '桌面端',
    root: '/tmp/sync',
    actions,
    io: ioFor(files, remote)
  });
  assert.equal(result.pulled, 1);
  assert.equal(result.conflicts.length, 0);
  assert.equal(new TextDecoder().decode(files.get('桌面端/说明.md')), 'hello');
  assert.deepEqual(getSyncedItemIds('p1'), ['library-doc-1']);
});

test('本地新文件会被推到服务端', async () => {
  clearSyncEngineState();
  const payload = new TextEncoder().encode('local-new');
  const files = new Map([['桌面端/新建.md', payload]]);
  const remote = new Map<string, Uint8Array>();
  const adapter = ioFor(files, remote);
  const actions = planSyncActions({
    projectId: 'p1',
    projectName: '桌面端',
    root: '/tmp/sync',
    remote: [],
    local: [local({ relativePath: '桌面端/新建.md', name: '新建.md', size: payload.byteLength, checksum: 'loc' })]
  });
  assert.equal(actions[0]?.type, 'push');
  const result = await runSyncPlan({
    projectId: 'p1',
    projectName: '桌面端',
    root: '/tmp/sync',
    actions,
    io: adapter
  });
  assert.equal(result.pushed, 1);
  assert.equal(adapter.uploaded.includes('新建.md'), true);
  assert.equal(result.conflicts.length, 0);
});

test('两侧都改过时暂停等待选择，不会自动覆盖任何一侧', async () => {
  clearSyncEngineState();
  const localBytes = new TextEncoder().encode('local-edit');
  const serverBytes = new TextEncoder().encode('server-edit');
  const files = new Map([['桌面端/说明.md', localBytes]]);
  const remote = new Map([['doc-1', serverBytes]]);
  const manifest: SyncManifest = {
    version: 1,
    projectId: 'p1',
    projectName: '桌面端',
    root: '/tmp/sync',
    items: {
      '桌面端/说明.md': {
        kind: 'file',
        documentId: 'doc-1',
        serverUpdatedAt: '2026-12-01T00:00:00.000Z',
        serverSize: 4,
        serverChecksum: 'old-server',
        localChecksum: 'old-local',
        localSize: 4
      }
    }
  };
  const actions = planSyncActions({
    projectId: 'p1',
    projectName: '桌面端',
    root: '/tmp/sync',
    remote: [node({
      id: 'doc-1',
      name: '说明.md',
      relativePath: '桌面端/说明.md',
      updatedAt: '2026-12-03T00:00:00.000Z',
      size: serverBytes.byteLength,
      checksum: 'new-server'
    })],
    local: [local({
      relativePath: '桌面端/说明.md',
      name: '说明.md',
      size: localBytes.byteLength,
      checksum: 'new-local'
    })],
    manifest
  });
  assert.equal(actions[0]?.type, 'conflict');
  const result = await runSyncPlan({
    projectId: 'p1',
    projectName: '桌面端',
    root: '/tmp/sync',
    actions,
    manifest,
    io: ioFor(files, remote)
  });
  assert.equal(result.pulled, 0);
  assert.equal(result.pushed, 0);
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.conflicts[0].reason, 'both-changed');
  assert.equal(new TextDecoder().decode(files.get('桌面端/说明.md')), 'local-edit');
  assert.equal(new TextDecoder().decode(remote.get('doc-1')), 'server-edit');

  const skipped = await resolveSyncConflict(result.conflicts[0].id, 'skip', ioFor(files, remote));
  assert.equal(skipped.conflicts.length, 1);
  assert.equal(new TextDecoder().decode(files.get('桌面端/说明.md')), 'local-edit');
  assert.equal(new TextDecoder().decode(remote.get('doc-1')), 'server-edit');

  const usedLocal = await resolveSyncConflict(result.conflicts[0].id, 'local', ioFor(files, remote));
  assert.equal(usedLocal.conflicts.length, 0);
  assert.equal(new TextDecoder().decode(remote.get('doc-1')), 'local-edit');
  assert.equal(new TextDecoder().decode(files.get('桌面端/说明.md')), 'local-edit');
  assert.deepEqual(getSyncedItemIds('p1'), ['library-doc-1']);
});

test('冲突选择使用服务端时覆盖本地，选择跳过则保持双方不变', async () => {
  clearSyncEngineState();
  const localBytes = new TextEncoder().encode('L');
  const serverBytes = new TextEncoder().encode('S');
  const files = new Map([['桌面端/a.md', localBytes]]);
  const remote = new Map([['doc-2', serverBytes]]);
  const manifest: SyncManifest = {
    version: 1,
    projectId: 'p2',
    projectName: '桌面端',
    root: '/tmp/sync',
    items: {
      '桌面端/a.md': {
        kind: 'file',
        documentId: 'doc-2',
        serverUpdatedAt: 'old',
        serverChecksum: 'old',
        localChecksum: 'old',
        localSize: 1,
        serverSize: 1
      }
    }
  };
  const actions = planSyncActions({
    projectId: 'p2',
    projectName: '桌面端',
    root: '/tmp/sync',
    remote: [node({ id: 'doc-2', name: 'a.md', relativePath: '桌面端/a.md', updatedAt: 'new', checksum: 'server-new', size: 1 })],
    local: [local({ relativePath: '桌面端/a.md', name: 'a.md', checksum: 'local-new', size: 1 })],
    manifest
  });
  await runSyncPlan({ projectId: 'p2', projectName: '桌面端', root: '/tmp/sync', actions, manifest, io: ioFor(files, remote) });
  const conflict = listPendingConflicts('p2')[0];
  assert.ok(conflict);
  const usedServer = await resolveSyncConflict(conflict.id, 'server', ioFor(files, remote));
  assert.equal(usedServer.conflicts.length, 0);
  assert.equal(new TextDecoder().decode(files.get('桌面端/a.md')), 'S');
  assert.equal(new TextDecoder().decode(remote.get('doc-2')), 'S');
});

test('首次两侧都有但校验和不同时进入 inspect/冲突，不自动覆盖', async () => {
  clearSyncEngineState();
  const files = new Map([['桌面端/b.md', new TextEncoder().encode('L')]]);
  const remote = new Map([['doc-3', new TextEncoder().encode('S')]]);
  const actions = planSyncActions({
    projectId: 'p3',
    projectName: '桌面端',
    root: '/tmp/sync',
    remote: [node({ id: 'doc-3', name: 'b.md', relativePath: '桌面端/b.md', size: 1 })],
    local: [local({ relativePath: '桌面端/b.md', name: 'b.md', size: 1 })]
  });
  assert.equal(actions[0]?.type, 'inspect');
  const result = await runSyncPlan({
    projectId: 'p3',
    projectName: '桌面端',
    root: '/tmp/sync',
    actions,
    io: ioFor(files, remote)
  });
  assert.equal(result.pulled, 0);
  assert.equal(result.pushed, 0);
  assert.equal(result.conflicts.length, 1);
  assert.equal(result.conflicts[0].reason, 'content-mismatch');
  assert.equal(new TextDecoder().decode(files.get('桌面端/b.md')), 'L');
  assert.equal(new TextDecoder().decode(remote.get('doc-3')), 'S');
});

test('同步会把旧路径上的全局文档挪到约定目录', async () => {
  clearSyncEngineState();
  const payload = new TextEncoder().encode('pic');
  const files = new Map([['01_标签管理/封面.png', payload]]);
  const remote = new Map([['doc-1', payload]]);
  const actions = planSyncActions({
    projectId: 'p1',
    projectName: '01_标签管理',
    root: '/tmp/sync',
    remote: [node({
      id: 'doc-1',
      name: '封面.png',
      relativePath: '01_标签管理/全局文档/封面.png',
      checksum: 'abc',
      size: 3
    })],
    local: [local({
      relativePath: '01_标签管理/封面.png',
      name: '封面.png',
      checksum: 'abc',
      size: 3
    })]
  });
  const result = await runSyncPlan({
    projectId: 'p1',
    projectName: '01_标签管理',
    root: '/tmp/sync',
    actions,
    io: ioFor(files, remote)
  });
  assert.equal(result.conflicts.length, 0);
  assert.equal(files.has('01_标签管理/封面.png'), false);
  assert.equal(new TextDecoder().decode(files.get('01_标签管理/全局文档/封面.png')), 'pic');
  assert.deepEqual(getSyncedItemIds('p1'), ['library-doc-1']);
});

