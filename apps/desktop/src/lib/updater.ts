import { getVersion } from '@tauri-apps/api/app';
import { relaunch } from '@tauri-apps/plugin-process';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { describeUpdateError, type UpdateErrorInfo } from './updateErrors';
import { CHECK_TIMEOUT_MS, createDownloadWatchdog, withUpdateTimeout } from './updateTimeout';

export type UpdateCheck =
  | { status: 'update'; update: Update }
  | { status: 'latest' }
  | { status: 'unavailable'; reason?: UpdateErrorInfo };

export { describeUpdateError } from './updateErrors';
export type { UpdateErrorInfo } from './updateErrors';

export type UpdateProgress = {
  phase: 'downloading' | 'installing' | 'relaunching';
  percent: number | null;
  /** 下载超过 60 秒还没完成（但还在走）：提示「较慢」 */
  slow?: boolean;
};

export function formatVersion(version: string): string {
  return version.startsWith('v') ? version : `v${version}`;
}

export function formatProgress(progress: UpdateProgress): string {
  if (progress.phase === 'downloading') {
    const base = progress.percent === null ? '正在下载...' : `正在下载 ${progress.percent}%`;
    return progress.slow ? `${base}（下载较慢，仍在继续；60 秒没有进度会自动停止）` : base;
  }
  if (progress.phase === 'installing') return '正在安装...';
  return '正在重启...';
}

function isDesktopApp(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export async function getCurrentVersion(): Promise<string | null> {
  if (!isDesktopApp()) return null;
  try {
    return await getVersion();
  } catch (error) {
    console.warn('读取版本失败', error);
    return null;
  }
}

export async function checkForUpdate(): Promise<UpdateCheck> {
  if (!isDesktopApp()) return { status: 'unavailable' };
  try {
    const update = await withUpdateTimeout(check(), 'check', CHECK_TIMEOUT_MS);
    return update ? { status: 'update', update } : { status: 'latest' };
  } catch (error) {
    const reason = describeUpdateError(error, 'check');
    console.warn('检查更新失败', reason.kind, reason.detail);
    return { status: 'unavailable', reason };
  }
}

const listeners = new Set<(progress: UpdateProgress) => void>();
let installPromise: Promise<void> | null = null;

function emit(progress: UpdateProgress) {
  for (const listener of listeners) listener(progress);
}

async function runInstall(update: Update): Promise<void> {
  let downloaded = 0;
  let total = 0;
  let percent: number | null = null;
  const watchdog = createDownloadWatchdog(() => emit({ phase: 'downloading', percent, slow: true }));
  emit({ phase: 'downloading', percent: null });
  try {
    await Promise.race([
      update.downloadAndInstall((event) => {
        watchdog.touch();
        switch (event.event) {
          case 'Started':
            total = event.data.contentLength ?? 0;
            downloaded = 0;
            percent = total > 0 ? 0 : null;
            emit({ phase: 'downloading', percent });
            break;
          case 'Progress':
            downloaded += event.data.chunkLength;
            percent = total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : null;
            emit({ phase: 'downloading', percent });
            break;
          case 'Finished':
            watchdog.stop();
            emit({ phase: 'installing', percent: null });
            break;
        }
      }),
      watchdog.stalled,
    ]);
  } catch (error) {
    // 超时后后台下载可能还在跑，尽量关掉，下次重试从头开始
    void update.close().catch(() => {});
    throw error;
  } finally {
    watchdog.stop();
  }
  emit({ phase: 'relaunching', percent: null });
  await relaunch();
}

export function installAndRelaunch(
  update: Update,
  onProgress: (progress: UpdateProgress) => void,
): Promise<void> {
  listeners.add(onProgress);
  if (!installPromise) {
    installPromise = runInstall(update).catch((error: unknown) => {
      installPromise = null;
      throw error;
    });
  }
  return installPromise.finally(() => {
    listeners.delete(onProgress);
  });
}
