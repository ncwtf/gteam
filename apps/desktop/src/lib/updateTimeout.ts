import { UpdateTimeoutError } from './updateErrors';

/** 检查更新最多等 40 秒；下载 60 秒内没有任何进度就当超时，下载超过 60 秒还在走则提示「较慢」。 */
export const CHECK_TIMEOUT_MS = 40_000;
export const DOWNLOAD_STALL_MS = 60_000;
export const DOWNLOAD_SLOW_HINT_MS = 60_000;

export type TimerApi = {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (id: unknown) => void;
};

const realTimers: TimerApi = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
};

/** 给一个 promise 加总时限；超时抛 UpdateTimeoutError（原 promise 的后续结果被忽略）。 */
export function withUpdateTimeout<T>(
  promise: Promise<T>,
  stage: 'check' | 'install',
  ms: number,
  timers: TimerApi = realTimers,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const id = timers.setTimeout(() => reject(new UpdateTimeoutError(stage, Math.round(ms / 1000))), ms);
    promise.then(
      (value) => {
        timers.clearTimeout(id);
        resolve(value);
      },
      (error: unknown) => {
        timers.clearTimeout(id);
        reject(error);
      },
    );
  });
}

export type DownloadWatchdog = {
  /** 每收到一次下载事件（开始/进度）就调用，重置「无进度」计时 */
  touch(): void;
  /** 下载结束（成功或失败）后调用，停掉计时 */
  stop(): void;
  /** 无进度超时时 reject 的 promise，和下载 promise 一起 race */
  readonly stalled: Promise<never>;
};

/** 下载「停滞」看门狗：stallMs 内没有任何事件就 reject UpdateTimeoutError；总时长超过 slowMs 时调用一次 onSlow。 */
export function createDownloadWatchdog(
  onSlow: () => void,
  stallMs = DOWNLOAD_STALL_MS,
  slowMs = DOWNLOAD_SLOW_HINT_MS,
  timers: TimerApi = realTimers,
): DownloadWatchdog {
  let stallId: unknown;
  let slowId: unknown;
  let done = false;
  let rejectStalled: (error: Error) => void = () => {};
  const stalled = new Promise<never>((_, reject) => {
    rejectStalled = reject;
  });
  stalled.catch(() => {});
  const arm = () => {
    timers.clearTimeout(stallId);
    stallId = timers.setTimeout(() => {
      if (!done) {
        done = true;
        timers.clearTimeout(slowId);
        rejectStalled(new UpdateTimeoutError('install', Math.round(stallMs / 1000)));
      }
    }, stallMs);
  };
  arm();
  slowId = timers.setTimeout(() => {
    if (!done) onSlow();
  }, slowMs);
  return {
    touch() {
      if (!done) arm();
    },
    stop() {
      done = true;
      timers.clearTimeout(stallId);
      timers.clearTimeout(slowId);
    },
    stalled,
  };
}
