import assert from 'node:assert/strict';
import test from 'node:test';
import { formatModifiedTime } from '../src/lib/normalize.ts';

const sh = (s: string) => new Date(`${s}+08:00`);

test('修改时间按上海日历日判断今天/昨天，不再把昨天下午显示成今天', () => {
  const now = sh('2026-12-10T15:33:00');
  assert.equal(formatModifiedTime(sh('2026-12-10T09:05:00'), now), '今天 09:05');
  // 昨天 16:50 距今不到 24 小时，以前会显示成「今天 16:50」
  assert.equal(formatModifiedTime(sh('2026-12-09T16:50:00'), now), '昨天 16:50');
  assert.equal(formatModifiedTime(sh('2026-12-07T08:00:00'), now), '3 天前 08:00');
  assert.equal(formatModifiedTime(sh('2026-11-01T08:00:00'), now), '2026/11/1 08:00');
  assert.equal(formatModifiedTime(null, now), '-');
  assert.equal(formatModifiedTime('not a date', now), '-');
});

test('服务端 ISO（Z 结尾）按上海时间显示', () => {
  assert.equal(formatModifiedTime('2026-12-10T07:33:00.000Z', sh('2026-12-10T23:00:00')), '今天 15:33');
  // UTC 16:30 已是上海次日 00:30
  assert.equal(formatModifiedTime('2026-12-09T16:30:00.000Z', sh('2026-12-10T08:00:00')), '今天 00:30');
});
