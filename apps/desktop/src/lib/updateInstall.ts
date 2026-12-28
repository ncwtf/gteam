import { createDownloadWatchdog, type TimerApi } from './updateTimeout';

export type DownloadEvent =
  | { event: 'Started'; data: { contentLength?: number } }
  | { event: 'Progress'; data: { chunkLength: number } }
  | { event: 'Finished' };

/** 只用到 Update 的这几个方法，方便测试时用假对象。 */
export type UpdateLike = {
  download(onEvent: (event: DownloadEvent) => void): Promise<void>;
  install(): Promise<void>;
  close(): Promise<void>;
};

export type InstallProgress = {
  phase: 'downloading' | 'installing' | 'relaunching';
  percent: number | null;
  slow?: boolean;
};

export type InstallDeps = {
  emit: (progress: InstallProgress) => void;
  relaunch: () => Promise<void>;
  stallMs?: number;
  slowMs?: number;
  timers?: TimerApi;
};

/**
 * 下载 → 安装 → 重启。
 *
 * 下载和安装分两步（update.download / update.install），而不是 downloadAndInstall：
 * 插件没有取消下载的接口，下载一旦「停滞超时」我们只能放弃它。分两步以后，
 * 放弃的下载哪怕之后在后台下完了，也只是一份没人用的字节，不会被安装、不会悄悄替换应用。
 *
 * 「下载较慢」的提示一旦出现就一直带在后续每一次进度刷新里，不会被下一次进度覆盖掉。
 */
export async function runUpdateInstall(update: UpdateLike, deps: InstallDeps): Promise<void> {
  let downloaded = 0;
  let total = 0;
  let percent: number | null = null;
  let slow = false;
  let abandoned = false;
  const emitDownloading = () => deps.emit({ phase: 'downloading', percent, ...(slow ? { slow: true } : {}) });
  const watchdog = createDownloadWatchdog(
    () => {
      slow = true;
      emitDownloading();
    },
    deps.stallMs,
    deps.slowMs,
    deps.timers,
  );
  emitDownloading();
  try {
    await Promise.race([
      update.download((event) => {
        if (abandoned) return; // 已放弃的下载不再刷新界面
        watchdog.touch();
        switch (event.event) {
          case 'Started':
            total = event.data.contentLength ?? 0;
            downloaded = 0;
            percent = total > 0 ? 0 : null;
            emitDownloading();
            break;
          case 'Progress':
            downloaded += event.data.chunkLength;
            percent = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : null;
            emitDownloading();
            break;
          case 'Finished':
            watchdog.stop();
            break;
        }
      }),
      watchdog.stalled,
    ]);
  } catch (error) {
    abandoned = true;
    // 放弃这次下载：不会安装。后台那次下载如果之后下完，字节也不会被用到。
    void update.close().catch(() => {});
    throw error;
  } finally {
    watchdog.stop();
  }
  deps.emit({ phase: 'installing', percent: null });
  await update.install();
  deps.emit({ phase: 'relaunching', percent: null });
  await deps.relaunch();
}
