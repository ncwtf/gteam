import { DEFAULT_TASK_LIST_MARKDOWN } from './taskListMarkdown';

const STORAGE_PREFIX = 'gteam.task-list:';

export function taskListStorageKey(serverUrl: string, userId: string): string {
  return `${STORAGE_PREFIX}${serverUrl}:${userId}`;
}

export function loadLocalTaskList(serverUrl: string, userId: string): string | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(taskListStorageKey(serverUrl, userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { markdown?: unknown };
    return typeof parsed.markdown === 'string' ? parsed.markdown : null;
  } catch {
    return null;
  }
}

export function saveLocalTaskList(serverUrl: string, userId: string, markdown: string): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(
      taskListStorageKey(serverUrl, userId),
      JSON.stringify({ markdown, updatedAt: Date.now() })
    );
  } catch {
    // 测试环境或隐私模式可能没有可用的 localStorage。
  }
}


/** 本机还没有用户自己的稿，只有空值或打开时的默认模板。 */
export function isPlaceholderTaskList(markdown: string | null | undefined): boolean {
  return markdown == null || markdown === DEFAULT_TASK_LIST_MARKDOWN;
}

/**
 * 远程结果返回后，再决定显示哪份稿。
 * 用户已经改过的内容优先；本机只有默认模板时，不要挡住云端已有清单。
 */
export function pickOpenedTaskList(
  local: string | null,
  remote: string | null,
  dirty: string | null = null
): string {
  if (dirty != null) return dirty;
  if (local != null && !isPlaceholderTaskList(local)) return local;
  if (remote != null) return remote;
  return local ?? DEFAULT_TASK_LIST_MARKDOWN;
}

/** 尚未确认云端是否有稿时，不要自动把默认模板写到本地或服务端。 */
export function canAutoSaveTaskList(remoteResolved: boolean): boolean {
  return remoteResolved;
}
