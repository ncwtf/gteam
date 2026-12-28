import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampZoom,
  MAX_ZOOM,
  MIN_ZOOM,
  neighborIndex,
  neighborSibling,
  payloadFromSibling,
  previewSiblingsFromFolderItems,
  stepZoom,
  type PreviewSibling
} from '../src/lib/previewNav';

test('缩放会限制在范围内并按步长加减', () => {
  assert.equal(clampZoom(0), MIN_ZOOM);
  assert.equal(clampZoom(99), MAX_ZOOM);
  assert.equal(stepZoom(1, 1), 1.25);
  assert.equal(stepZoom(MIN_ZOOM, -1), MIN_ZOOM);
});

test('上一个下一个不会越过列表两端', () => {
  assert.equal(neighborIndex(3, 1, -1), 0);
  assert.equal(neighborIndex(3, 1, 1), 2);
  assert.equal(neighborIndex(3, 0, -1), null);
  assert.equal(neighborIndex(3, 2, 1), null);

  const siblings: PreviewSibling[] = [
    { id: 'a', title: 'A', kind: 'image' },
    { id: 'b', title: 'B', kind: 'image' },
    { id: 'c', title: 'C', kind: 'pdf' }
  ];
  assert.equal(neighborSibling(siblings, 'b', -1)?.id, 'a');
  assert.equal(neighborSibling(siblings, 'b', 1)?.id, 'c');
  assert.equal(neighborSibling(siblings, 'a', -1), null);
});

test('同一目录里可预览的图书馆文件会进入上一张下一张列表', () => {
  const siblings = previewSiblingsFromFolderItems([
    {
      itemType: 'library',
      name: 'shot.png',
      data: { id: 'img-1', title: 'shot', fileName: 'shot.png', mimeType: 'image/png', size: 12 }
    },
    {
      itemType: 'library',
      name: 'notes.zip',
      data: { id: 'zip-1', title: 'notes', fileName: 'notes.zip', mimeType: 'application/zip' }
    },
    {
      itemType: 'library',
      name: 'next.jpg',
      data: { id: 'img-2', title: 'next', fileName: 'next.jpg', mimeType: 'image/jpeg' }
    }
  ], 'conn-1');
  assert.deepEqual(siblings.map((item) => item.id), ['img-1', 'img-2']);
  const payload = payloadFromSibling(siblings[0], siblings);
  assert.equal(payload.documentId, 'img-1');
  assert.deepEqual(payload.siblings?.map((item) => item.id), ['img-1', 'img-2']);
});
