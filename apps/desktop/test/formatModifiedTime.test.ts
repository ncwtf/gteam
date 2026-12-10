import assert from 'node:assert/strict';
import test from 'node:test';
import { formatModifiedTime } from '../src/lib/normalize.ts';

test('修改时间按本地日历日判断今天/昨天，不再把昨天下午显示成今天', () => {
  const now = new Date(2026, 11, 10, 15, 33);
  assert.equal(formatModifiedTime(new Date(2026, 11, 10, 9, 5), now), '今天 09:05');
  // 昨天 16:50 距今不到 24 小时，以前会显示成「今天 16:50」
  assert.equal(formatModifiedTime(new Date(2026, 11, 9, 16, 50), now), '昨天 16:50');
  assert.equal(formatModifiedTime(new Date(2026, 11, 7, 8, 0), now), '3 天前 08:00');
  assert.equal(formatModifiedTime(new Date(2026, 10, 1, 8, 0), now), '2026/11/1 08:00');
  assert.equal(formatModifiedTime(null, now), '-');
  assert.equal(formatModifiedTime('not a date', now), '-');
});

test('服务端 ISO（Z 结尾）按本机时区显示', () => {
  const iso = '2026-12-10T07:33:00.000Z';
  const local = new Date(iso);
  const now = new Date(local.getFullYear(), local.getMonth(), local.getDate(), 23, 0);
  const hh = String(local.getHours()).padStart(2, '0');
  assert.equal(formatModifiedTime(iso, now), `今天 ${hh}:33`);
});
