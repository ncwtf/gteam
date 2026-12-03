import assert from 'node:assert/strict';
import test from 'node:test';
import { nextSelection, selectionModeFromEvent } from '../src/lib/fileSelection.ts';

const ids = ['a', 'b', 'c', 'd'];

test('识别 Ctrl/Cmd 和 Shift 选择模式', () => {
  assert.equal(selectionModeFromEvent({}), 'replace');
  assert.equal(selectionModeFromEvent({ ctrlKey: true }), 'toggle');
  assert.equal(selectionModeFromEvent({ metaKey: true }), 'toggle');
  assert.equal(selectionModeFromEvent({ shiftKey: true }), 'range');
});

test('普通点击只保留当前项', () => {
  assert.deepEqual(
    nextSelection({ ids, current: ['a', 'c'], anchorId: 'a', targetId: 'b', mode: 'replace' }),
    { selectedIds: ['b'], anchorId: 'b' }
  );
});

test('Ctrl 点击切换选中，Shift 点击按范围选择', () => {
  const toggled = nextSelection({ ids, current: ['a'], anchorId: 'a', targetId: 'c', mode: 'toggle' });
  assert.deepEqual(toggled.selectedIds, ['a', 'c']);
  const range = nextSelection({ ids, current: ['a'], anchorId: 'a', targetId: 'c', mode: 'range' });
  assert.deepEqual(range.selectedIds, ['a', 'b', 'c']);
  assert.equal(range.anchorId, 'a');
});
