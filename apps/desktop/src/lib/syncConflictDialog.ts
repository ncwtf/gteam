/**
 * 同步冲突对话框的纯逻辑：监听引擎事件、整理待处理列表、处理跳过/关闭后的展示。
 * 实际写入仍走 localSyncRuntime.resolveProjectConflict，这里不改引擎。
 */
import {
  listPendingConflicts,
  SYNC_CONFLICTS_EVENT,
  SYNC_STATUS_EVENT,
  type SyncConflict,
  type SyncConflictChoice,
  type SyncSideInfo
} from './localSyncRuntime';
import type { SyncConflictReason } from './localSyncEngine';

export type SyncConflictDialogState = {
  pending: SyncConflict[];
  deferredIds: string[];
  currentId: string | null;
  open: boolean;
};

export const SYNC_CONFLICT_REASON_LABELS: Record<SyncConflictReason, string> = {
  'both-changed': '本地和服务器都改过这份文件',
  'content-mismatch': '本地和服务器的内容不一致',
  'local-missing-server-present': '本地没有这份文件，服务器上还有',
  'server-missing-local-present': '服务器没有这份文件，本地还有'
};

export function syncConflictReasonLabel(reason: SyncConflictReason): string {
  return SYNC_CONFLICT_REASON_LABELS[reason] || '需要你选择保留哪一边';
}

export function formatSyncSize(size?: number | null): string {
  if (size == null || Number.isNaN(Number(size))) return '未知大小';
  const value = Number(size);
  if (value < 1024) return `${value} 字节`;
  if (value < 1024 * 1024) {
    const kb = value / 1024;
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  }
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatSyncTime(updatedAt?: string | null, timeZone = 'Asia/Shanghai'): string {
  if (!updatedAt) return '时间未知';
  const date = new Date(updatedAt);
  if (Number.isNaN(date.getTime())) return updatedAt;
  const formatted = new Intl.DateTimeFormat('zh-CN', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).format(date);
  return `${formatted}（上海时间）`;
}

export function describeSyncSide(side: SyncSideInfo, missingLabel = '没有这个文件'): {
  name: string;
  path: string;
  size: string;
  updatedAt: string;
  missing: boolean;
} {
  const missing = !side.path && !side.documentId && !side.name;
  return {
    name: side.name || missingLabel,
    path: side.path || missingLabel,
    size: formatSyncSize(side.size),
    updatedAt: formatSyncTime(side.updatedAt),
    missing
  };
}

export function visibleConflicts(pending: SyncConflict[], deferredIds: Iterable<string>): SyncConflict[] {
  const deferred = new Set(deferredIds);
  return pending.filter((item) => !deferred.has(item.id));
}

function currentOrFirst(visible: SyncConflict[], currentId: string | null): string | null {
  if (currentId && visible.some((item) => item.id === currentId)) return currentId;
  return visible[0]?.id ?? null;
}

export function createConflictDialogState(pending: SyncConflict[] = [], deferredIds: string[] = []): SyncConflictDialogState {
  const visible = visibleConflicts(pending, deferredIds);
  return {
    pending,
    deferredIds,
    currentId: visible[0]?.id ?? null,
    open: visible.length > 0
  };
}

/** 引擎事件或 listPendingConflicts 刷新后合并。已跳过/关掉的项不立刻再弹出；出现新的冲突 id 时重新打开。 */
export function receivePendingConflicts(
  state: SyncConflictDialogState,
  incoming: SyncConflict[]
): SyncConflictDialogState {
  const stillPending = new Set(incoming.map((item) => item.id));
  const deferredIds = state.deferredIds.filter((id) => stillPending.has(id));
  const visible = visibleConflicts(incoming, deferredIds);
  const hadNew = visible.some((item) => !state.deferredIds.includes(item.id) && !state.pending.some((prev) => prev.id === item.id));
  const open = visible.length > 0 && (state.open || hadNew || !state.pending.length);
  return {
    pending: incoming,
    deferredIds,
    currentId: currentOrFirst(visible, state.currentId),
    open: open && visible.length > 0
  };
}

export function selectConflict(state: SyncConflictDialogState, conflictId: string): SyncConflictDialogState {
  if (!state.pending.some((item) => item.id === conflictId)) return state;
  if (state.deferredIds.includes(conflictId)) {
    return {
      ...state,
      deferredIds: state.deferredIds.filter((id) => id !== conflictId),
      currentId: conflictId,
      open: true
    };
  }
  return { ...state, currentId: conflictId, open: true };
}

/**
 * 选择「跳过」后双方文件不变，该项仍留在 pending 里，只是本轮不再弹出。
 * 选择「用本地 / 用服务器」后，用引擎返回的冲突列表替换 pending。
 */
export function applyConflictChoice(
  state: SyncConflictDialogState,
  conflictId: string,
  choice: SyncConflictChoice,
  nextPending?: SyncConflict[]
): SyncConflictDialogState {
  if (choice === 'skip') {
    const deferredIds = state.deferredIds.includes(conflictId)
      ? state.deferredIds
      : [...state.deferredIds, conflictId];
    const visible = visibleConflicts(state.pending, deferredIds);
    return {
      pending: state.pending,
      deferredIds,
      currentId: currentOrFirst(visible, null),
      open: visible.length > 0
    };
  }
  const pending = nextPending ?? state.pending.filter((item) => item.id !== conflictId);
  const stillPending = new Set(pending.map((item) => item.id));
  const deferredIds = state.deferredIds.filter((id) => stillPending.has(id));
  const visible = visibleConflicts(pending, deferredIds);
  return {
    pending,
    deferredIds,
    currentId: currentOrFirst(visible, null),
    open: visible.length > 0
  };
}

/** 关掉窗口不调用 resolve，文件不动，当前可见冲突本轮不再自动弹出。 */
export function dismissConflictDialog(state: SyncConflictDialogState): SyncConflictDialogState {
  const visible = visibleConflicts(state.pending, state.deferredIds);
  const deferredIds = [...state.deferredIds];
  for (const item of visible) {
    if (!deferredIds.includes(item.id)) deferredIds.push(item.id);
  }
  return {
    pending: state.pending,
    deferredIds,
    currentId: null,
    open: false
  };
}

export function attachSyncConflictListeners(
  onChange: (conflicts: SyncConflict[]) => void,
  options?: {
    listPending?: (projectId?: string) => SyncConflict[];
    target?: EventTarget;
  }
): () => void {
  const listPending = options?.listPending ?? listPendingConflicts;
  const target = options?.target ?? (typeof window !== 'undefined' ? window : undefined);
  const refresh = () => {
    onChange(listPending());
  };
  if (!target) {
    refresh();
    return () => undefined;
  }
  target.addEventListener(SYNC_CONFLICTS_EVENT, refresh);
  target.addEventListener(SYNC_STATUS_EVENT, refresh);
  refresh();
  return () => {
    target.removeEventListener(SYNC_CONFLICTS_EVENT, refresh);
    target.removeEventListener(SYNC_STATUS_EVENT, refresh);
  };
}

export { listPendingConflicts, SYNC_CONFLICTS_EVENT, SYNC_STATUS_EVENT };
export type { SyncConflict, SyncConflictChoice, SyncSideInfo };
