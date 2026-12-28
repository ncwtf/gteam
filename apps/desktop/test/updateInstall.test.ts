import test from 'node:test';
import assert from 'node:assert/strict';
import { runUpdateInstall, type DownloadEvent, type InstallProgress, type UpdateLike } from '../src/lib/updateInstall.ts';
import { UpdateTimeoutError, describeUpdateError } from '../src/lib/updateErrors.ts';
import { formatProgress } from '../src/lib/updater.ts';
import { fakeTimers } from './helpers/fakeTimers.ts';

type Ctl = {
  calls: string[];
  emitted: InstallProgress[];
  update: UpdateLike;
  fire: (event: DownloadEvent) => void;
  finishDownload: () => void;
  failDownload: (error: Error) => void;
};

function setup(): Ctl {
  const calls: string[] = [];
  let onEvent: (event: DownloadEvent) => void = () => {};
  let resolveDownload: () => void = () => {};
  let rejectDownload: (e: Error) => void = () => {};
  const update: UpdateLike = {
    download(cb) {
      calls.push('download');
      onEvent = cb;
      return new Promise<void>((resolve, reject) => {
        resolveDownload = resolve;
        rejectDownload = reject;
      });
    },
    async install() {
      calls.push('install');
    },
    async close() {
      calls.push('close');
    },
  };
  return {
    calls,
    emitted: [],
    update,
    fire: (e) => onEvent(e),
    finishDownload: () => resolveDownload(),
    failDownload: (e) => rejectDownload(e),
  };
}

const tick = () => new Promise((r) => setImmediate(r));

test('正常流程：先下载、再安装、最后重启，顺序固定', async () => {
  const t = fakeTimers();
  const c = setup();
  const order: string[] = [];
  const done = runUpdateInstall(c.update, {
    emit: (p) => {
      c.emitted.push(p);
      order.push(p.phase);
    },
    relaunch: async () => {
      order.push('relaunch-called');
    },
    timers: t,
  });
  await tick();
  c.fire({ event: 'Started', data: { contentLength: 100 } });
  c.fire({ event: 'Progress', data: { chunkLength: 50 } });
  c.fire({ event: 'Finished' });
  c.finishDownload();
  await done;
  assert.deepEqual(c.calls, ['download', 'install']);
  assert.deepEqual(order.slice(-3), ['installing', 'relaunching', 'relaunch-called']);
  assert.equal(c.emitted.find((p) => p.percent === 50)?.phase, 'downloading');
  assert.equal(t.count(), 0, '计时器都清掉了');
});

test('下载停滞超时：放弃下载，后台之后下完也绝不会安装', async () => {
  const t = fakeTimers();
  const c = setup();
  let relaunched = false;
  const done = runUpdateInstall(c.update, { emit: (p) => c.emitted.push(p), relaunch: async () => { relaunched = true; }, timers: t });
  const settled = done.then(() => 'ok', (e: unknown) => e);
  await tick();
  c.fire({ event: 'Started', data: { contentLength: 1000 } });
  c.fire({ event: 'Progress', data: { chunkLength: 100 } });
  await t.advance(60_001);
  const error = await settled;
  assert.ok(error instanceof UpdateTimeoutError);
  assert.match(describeUpdateError(error, 'install').message, /已放弃本次下载（不会安装/);
  assert.ok(c.calls.includes('close'), '尽力关掉资源');
  // 之后后台那次下载居然完成了、甚至还有进度事件：不安装、不重启、不刷新界面
  const emittedBefore = c.emitted.length;
  c.fire({ event: 'Progress', data: { chunkLength: 900 } });
  c.fire({ event: 'Finished' });
  c.finishDownload();
  await tick();
  assert.ok(!c.calls.includes('install'), '放弃之后绝不能 install');
  assert.equal(relaunched, false);
  assert.equal(c.emitted.length, emittedBefore, '放弃的下载不再刷新界面');
});

test('下载本身报错：原样抛出，不安装', async () => {
  const t = fakeTimers();
  const c = setup();
  const done = runUpdateInstall(c.update, { emit: () => {}, relaunch: async () => {}, timers: t });
  const settled = done.then(() => 'ok', (e: unknown) => e);
  await tick();
  c.failDownload(new Error('Download request failed with status: 404 Not Found'));
  const error = await settled;
  assert.match(String(error), /404/);
  assert.ok(!c.calls.includes('install'));
  assert.equal(t.count(), 0);
});

test('「下载较慢」提示一旦出现，后面的每次进度刷新都带着，不会被覆盖', async () => {
  const t = fakeTimers();
  const c = setup();
  const done = runUpdateInstall(c.update, { emit: (p) => c.emitted.push(p), relaunch: async () => {}, timers: t });
  await tick();
  c.fire({ event: 'Started', data: { contentLength: 1000 } });
  for (let i = 0; i < 6; i += 1) {
    await t.advance(10_000);
    c.fire({ event: 'Progress', data: { chunkLength: 10 } }); // 一直有进度，不会触发停滞
  }
  // 60 秒时出现 slow
  const slowIndex = c.emitted.findIndex((p) => p.slow);
  assert.ok(slowIndex >= 0, '超过 60 秒出现 slow 提示');
  const after = c.emitted.slice(slowIndex);
  assert.ok(after.length >= 1);
  assert.ok(after.every((p) => p.slow === true), '之后每次刷新都带 slow');
  // 再来一次进度刷新：界面文字仍然是「较慢」
  c.fire({ event: 'Progress', data: { chunkLength: 10 } });
  const last = c.emitted[c.emitted.length - 1];
  assert.equal(last.slow, true);
  assert.match(formatProgress({ ...last, phase: 'downloading' }), /下载较慢，仍在继续/);
  // 慢之前的刷新不带 slow
  assert.ok(c.emitted.slice(0, slowIndex).every((p) => !p.slow));
  c.fire({ event: 'Finished' });
  c.finishDownload();
  await done;
  assert.deepEqual(c.calls, ['download', 'install']);
});
