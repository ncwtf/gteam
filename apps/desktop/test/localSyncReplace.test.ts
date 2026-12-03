import assert from 'node:assert/strict';
import test from 'node:test';
import { replaceBinaryDocument, syncReplaceTempTitle } from '../src/lib/localSyncReplace.ts';
import {
  clearSyncEngineState,
  getStoredManifest,
  planSyncActions,
  runSyncPlan,
  type SyncIo,
  type SyncManifest
} from '../src/lib/localSyncEngine.ts';

test('临时标题与原名不同，避免同名 409', () => {
  const temp = syncReplaceTempTitle('说明.bin', 'abc123');
  assert.equal(temp, '说明.bin.gteam-sync-abc123');
  assert.notEqual(temp, '说明.bin');
});

test('上传失败或中止时不删除原来的服务端文件', async () => {
  const server = new Map<string, { title: string }>([['old-id', { title: 'a.bin' }]]);
  const order: string[] = [];

  await assert.rejects(
    () => replaceBinaryDocument({
      oldDocumentId: 'old-id',
      finalTitle: 'a.bin',
      nonce: 'n1',
      async upload() {
        order.push('upload');
        throw new Error('上传失败');
      },
      async deleteDocument() {
        order.push('delete');
        server.delete('old-id');
      },
      async renameDocument() {
        order.push('rename');
      }
    }),
    /上传失败/
  );
  assert.deepEqual(order, ['upload']);
  assert.equal(server.has('old-id'), true);
  assert.equal(server.size, 1);

  await assert.rejects(
    () => replaceBinaryDocument({
      oldDocumentId: 'old-id',
      finalTitle: 'a.bin',
      nonce: 'n2',
      async upload() {
        order.push('upload-aborted');
        throw new Error('已取消');
      },
      async deleteDocument() {
        order.push('delete');
        server.delete('old-id');
      },
      async renameDocument() {
        order.push('rename');
      }
    }),
    /已取消/
  );
  assert.deepEqual(order, ['upload', 'upload-aborted']);
  assert.equal(server.has('old-id'), true);
  assert.equal(server.get('old-id')?.title, 'a.bin');
});

test('成功替换时先上传新文件，确认新文件存在后再删旧文件，并改回原名', async () => {
  const server = new Map<string, { title: string }>([['old-id', { title: 'a.bin' }]]);
  const order: string[] = [];
  const result = await replaceBinaryDocument({
    oldDocumentId: 'old-id',
    finalTitle: 'a.bin',
    nonce: 'ok1',
    async upload(tempTitle) {
      order.push('upload');
      assert.equal(tempTitle, 'a.bin.gteam-sync-ok1');
      assert.equal(server.has('old-id'), true);
      server.set('new-id', { title: tempTitle });
      return { id: 'new-id', title: tempTitle, size: 4 };
    },
    async deleteDocument(id) {
      order.push('delete');
      assert.equal(id, 'old-id');
      assert.equal(server.has('new-id'), true);
      assert.equal(server.get('new-id')?.title, 'a.bin.gteam-sync-ok1');
      server.delete(id);
    },
    async renameDocument(id, title) {
      order.push('rename');
      assert.equal(id, 'new-id');
      assert.equal(title, 'a.bin');
      server.set(id, { title });
      return { id, title, size: 4 };
    }
  });
  assert.deepEqual(order, ['upload', 'delete', 'rename']);
  assert.equal(server.has('old-id'), false);
  assert.equal(server.get('new-id')?.title, 'a.bin');
  assert.equal(result.id, 'new-id');
});

test('成功替换后，同步清单把文档 id 改成新文件的 id', async () => {
  clearSyncEngineState();
  const payload = new TextEncoder().encode('updated');
  const files = new Map([['桌面端/a.bin', payload]]);
  const remote = new Map<string, Uint8Array>([['old-id', new TextEncoder().encode('old')]]);
  const manifest: SyncManifest = {
    version: 1,
    projectId: 'p-replace',
    projectName: '桌面端',
    root: '/tmp/sync',
    items: {
      '桌面端/a.bin': {
        kind: 'file',
        documentId: 'old-id',
        serverUpdatedAt: '2026-12-01T00:00:00.000Z',
        serverChecksum: 'old',
        localChecksum: 'old',
        localSize: 3,
        serverSize: 3
      }
    }
  };
  const io: SyncIo = {
    async readFile(relativePath) {
      const bytes = files.get(relativePath);
      if (!bytes) throw new Error('missing ' + relativePath);
      return bytes;
    },
    async writeFile() {},
    async ensureDir() {},
    async remove() {},
    async download() {
      throw new Error('should not download');
    },
    async upload(input) {
      const id = 'new-id';
      remote.set(id, input.bytes);
      return { id, updatedAt: '2026-12-03T00:00:00.000Z', size: input.bytes.byteLength };
    }
  };
  const actions = planSyncActions({
    projectId: 'p-replace',
    projectName: '桌面端',
    root: '/tmp/sync',
    remote: [{
      id: 'old-id',
      kind: 'file',
      name: 'a.bin',
      relativePath: '桌面端/a.bin',
      uiId: 'library-old-id',
      updatedAt: '2026-12-01T00:00:00.000Z',
      size: 3,
      checksum: 'old'
    }],
    local: [{
      relativePath: '桌面端/a.bin',
      name: 'a.bin',
      kind: 'file',
      size: payload.byteLength,
      checksum: 'new-local'
    }],
    manifest
  });
  assert.equal(actions[0]?.type, 'push');
  const result = await runSyncPlan({
    projectId: 'p-replace',
    projectName: '桌面端',
    root: '/tmp/sync',
    actions,
    manifest,
    io
  });
  assert.equal(result.pushed, 1);
  const stored = getStoredManifest('p-replace');
  assert.equal(stored?.items['桌面端/a.bin']?.documentId, 'new-id');
  assert.equal(result.statuses.some((item) => item.id === 'library-new-id' && item.state === 'synced'), true);
});
