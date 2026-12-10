import { getVersion } from '@tauri-apps/api/app';
import { relaunch } from '@tauri-apps/plugin-process';
import { check, type Update } from '@tauri-apps/plugin-updater';
import { describeUpdateError, type UpdateErrorInfo } from './updateErrors';
import { runUpdateInstall } from './updateInstall';
import { CHECK_TIMEOUT_MS, withUpdateTimeout } from './updateTimeout';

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
    return progress.slow ? `${base}（下载较慢，仍在继续；60 秒没有进度会自动放弃本次下载）` : base;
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

function runInstall(update: Update): Promise<void> {
  return runUpdateInstall(update, { emit, relaunch });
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
