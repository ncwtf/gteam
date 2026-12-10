import test from 'node:test';
import assert from 'node:assert/strict';
import { describeUpdateError, UpdateTimeoutError } from '../src/lib/updateErrors.ts';
import {
  CHECK_TIMEOUT_MS,
  DOWNLOAD_SLOW_HINT_MS,
  DOWNLOAD_STALL_MS,
  createDownloadWatchdog,
  withUpdateTimeout,
} from '../src/lib/updateTimeout.ts';
import { formatProgress } from '../src/lib/updater.ts';

/** 手动推进的假计时器 */
function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimeout(fn: () => void, ms: number) {
      const id = nextId++;
      pending.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(id: unknown) {
      pending.delete(id as number);
    },
    async advance(ms: number) {
      const target = now + ms;
      for (;;) {
        const due = [...pending.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        now = due[1].at;
        pending.delete(due[0]);
        due[1].fn();
        await Promise.resolve();
      }
      now = target;
      await new Promise((r) => setImmediate(r));
    },
    count: () => pending.size,
  };
}

test('超时常量：检查 40 秒，下载 60 秒', () => {
  assert.equal(CHECK_TIMEOUT_MS, 40_000);
  assert.equal(DOWNLOAD_STALL_MS, 60_000);
  assert.equal(DOWNLOAD_SLOW_HINT_MS, 60_000);
});

test('检查更新：40 秒没响应 → 超时错误，带用户可读的提示', async () => {
  const t = fakeTimers();
  const never = new Promise<never>(() => {});
  const result = withUpdateTimeout(never, 'check', CHECK_TIMEOUT_MS, t);
  const settled = result.then(() => 'ok', (e: unknown) => e);
  await t.advance(39_999);
  assert.equal(t.count(), 1, '39.999 秒还没超时');
  await t.advance(2);
  const error = await settled;
  assert.ok(error instanceof UpdateTimeoutError);
  const info = describeUpdateError(error, 'check');
  assert.equal(info.kind, 'timeout');
  assert.match(info.message, /检查更新超时/);
});

test('检查更新：及时返回就不会超时，计时器被清掉', async () => {
  const t = fakeTimers();
  const value = await withUpdateTimeout(Promise.resolve('latest'), 'check', CHECK_TIMEOUT_MS, t);
  assert.equal(value, 'latest');
  assert.equal(t.count(), 0);
  const t2 = fakeTimers();
  await assert.rejects(withUpdateTimeout(Promise.reject(new Error('boom')), 'check', 1000, t2), /boom/);
  assert.equal(t2.count(), 0);
});

test('下载：60 秒没有任何进度 → 超时；有进度就一直重置', async () => {
  const t = fakeTimers();
  let slow = 0;
  const dog = createDownloadWatchdog(() => slow++, DOWNLOAD_STALL_MS, DOWNLOAD_SLOW_HINT_MS, t);
  const settled = dog.stalled.then(() => 'ok', (e: unknown) => e);
  await t.advance(50_000);
  dog.touch();
  await t.advance(50_000); // 距离上次进度 50 秒，不超时
  dog.touch();
  assert.equal(slow, 1, '总时长超过 60 秒，提示一次「较慢」');
  await t.advance(59_000);
  dog.touch();
  await t.advance(60_001);
  const error = await settled;
  assert.ok(error instanceof UpdateTimeoutError);
  assert.equal(describeUpdateError(error, 'install').kind, 'timeout');
  assert.equal(slow, 1, '只提示一次');
});

test('下载：完成后看门狗停止，不再触发', async () => {
  const t = fakeTimers();
  let slow = 0;
  const dog = createDownloadWatchdog(() => slow++, 60_000, 60_000, t);
  dog.stop();
  await t.advance(120_000);
  assert.equal(slow, 0);
  assert.equal(t.count(), 0);
});

test('下载一开始就卡住（连「开始」事件都没有）也会在 60 秒后超时', async () => {
  const t = fakeTimers();
  const dog = createDownloadWatchdog(() => {}, 60_000, 60_000, t);
  const settled = dog.stalled.then(() => 'ok', (e: unknown) => e);
  await t.advance(60_001);
  assert.ok((await settled) instanceof UpdateTimeoutError);
});

test('进度文案：较慢时给出提示，说明 60 秒无进度会停止', () => {
  assert.equal(formatProgress({ phase: 'downloading', percent: 40 }), '正在下载 40%');
  const slow = formatProgress({ phase: 'downloading', percent: 40, slow: true });
  assert.match(slow, /正在下载 40%（下载较慢/);
  assert.match(slow, /60 秒没有进度/);
});
