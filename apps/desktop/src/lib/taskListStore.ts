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
