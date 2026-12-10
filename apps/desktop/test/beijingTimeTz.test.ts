import assert from 'node:assert/strict';
import test from 'node:test';

// 模拟用户电脑在别的时区：显示仍须是上海时间、24 小时制
process.env.TZ = 'America/Los_Angeles';
const { formatBeijingDateTime, formatBeijingClock, formatBeijingRelative, formatBeijingYmd } = await import('../src/lib/beijingTime.ts');
const { formatDate, formatModifiedTime } = await import('../src/lib/normalize.ts');
const { archivedProjectLabel } = await import('../src/lib/projectArchive.ts');

test('进程时区不是上海时（洛杉矶），显示仍按上海时间、24 小时制', () => {
  assert.equal(new Date('2026-12-10T07:33:00Z').getHours(), 23, '确认本测试确实跑在非上海时区');
  assert.equal(formatBeijingDateTime('2026-12-10T07:33:09Z'), '2026/12/10 15:33:09');
  assert.equal(formatDate('2026-12-10T07:33:09Z'), '2026/12/10 15:33:09');
  assert.equal(formatBeijingClock('2026-12-10T13:05:00Z'), '21:05:00');
  assert.doesNotMatch(formatDate('2026-12-10T13:05:00Z'), /上午|下午|AM|PM/i);
  assert.equal(formatBeijingYmd('2026-12-09T16:30:00Z'), '2026-12-10');
  assert.equal(archivedProjectLabel('演示项目', '2026-12-09T16:30:00Z'), '2026-12-10 演示项目');
});

test('今天/昨天按上海日历日（不按本机日历日）', () => {
  const now = new Date('2026-12-10T01:00:00Z'); // 上海 09:00，洛杉矶仍是 12-09
  assert.equal(formatModifiedTime('2026-12-09T16:10:00Z', now), '今天 00:10');
  assert.equal(formatModifiedTime('2026-12-09T15:50:00Z', now), '昨天 23:50');
  assert.equal(formatBeijingRelative('2026-12-03T02:00:00Z', now), '2026/12/3 10:00');
});

test('存储的 UTC 时间显示不会多/少 8 小时（s5 样本）', () => {
  // s5 库 TIMESTAMP 原值 2026-12-10 02:28:52.468（库时区 UTC），接口返回 …Z
  assert.equal(formatDate('2026-12-10T02:28:52.468Z'), '2026/12/10 10:28:52');
  assert.equal(formatDate('2026-12-11T01:54:37.839Z'), '2026/12/11 09:54:37');
});
