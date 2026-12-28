/**
 * 统一应用内确认弹窗状态管理（替代原生浏览器确认弹窗）。
 * 纯状态控制器，便于组件订阅与单元测试。
 */

export interface ConfirmOptions {
  title?: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
}

export interface ConfirmRequest extends Required<ConfirmOptions> {
  id: number;
}

interface InternalEntry {
  request: ConfirmRequest;
  resolve: (confirmed: boolean) => void;
}

type Listener = (current: ConfirmRequest | null) => void;

let nextId = 1;
const queue: InternalEntry[] = [];
const listeners = new Set<Listener>();

function emit(): void {
  const current = queue[0]?.request ?? null;
  listeners.forEach((listener) => listener(current));
}

export function getActiveConfirmRequest(): ConfirmRequest | null {
  return queue[0]?.request ?? null;
}

export function subscribeConfirmDialog(listener: Listener): () => void {
  listeners.add(listener);
  listener(getActiveConfirmRequest());
  return () => {
    listeners.delete(listener);
  };
}

export function confirmAction(options: ConfirmOptions | string): Promise<boolean> {
  const normalized: ConfirmOptions = typeof options === 'string' ? { message: options } : options;
  const request: ConfirmRequest = {
    id: nextId++,
    title: normalized.title || '请确认',
    message: normalized.message,
    confirmText: normalized.confirmText || '确定',
    cancelText: normalized.cancelText || '取消',
    danger: Boolean(normalized.danger)
  };
  return new Promise<boolean>((resolve) => {
    queue.push({ request, resolve });
    if (queue.length === 1) emit();
  });
}

export function resolveActiveConfirm(confirmed: boolean): void {
  const current = queue.shift();
  if (!current) return;
  current.resolve(confirmed);
  emit();
}

export function resetConfirmDialogState(): void {
  while (queue.length > 0) {
    const entry = queue.shift();
    entry?.resolve(false);
  }
  emit();
}
