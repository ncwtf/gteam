export const PREVIEW_STORAGE_PREFIX = 'gteam.preview.';

export type PreviewPayload = {
  title: string;
  kind: string;
  connectionId?: string;
  documentId?: string;
  text?: string;
  mimeType?: string | null;
  fileName?: string | null;
  size?: number | null;
  itemType?: string;
};

export function previewStorageKey(id: string): string {
  return `${PREVIEW_STORAGE_PREFIX}${id}`;
}

export function savePreviewPayload(id: string, payload: PreviewPayload): void {
  localStorage.setItem(previewStorageKey(id), JSON.stringify(payload));
}

export function readPreviewPayload(id: string): PreviewPayload | null {
  const raw = localStorage.getItem(previewStorageKey(id));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as PreviewPayload;
  } catch {
    return null;
  }
}

export function previewHash(id: string): string {
  return `#/preview/${encodeURIComponent(id)}`;
}

export function parsePreviewHash(hash: string): string | null {
  const match = /^#\/preview\/(.+)$/.exec(hash);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function previewWindowLabel(id: string): string {
  return `preview-${id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'file'}`;
}

function inTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export async function openPreviewWindow(id: string, payload: PreviewPayload): Promise<void> {
  savePreviewPayload(id, payload);
  const hash = previewHash(id);
  const title = payload.title || '预览';
  if (inTauri()) {
    const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
    const label = previewWindowLabel(id);
    const existing = await WebviewWindow.getByLabel(label);
    if (existing) {
      await existing.unminimize();
      await existing.show();
      await existing.setFocus();
      return;
    }
    const url = import.meta.env.DEV ? `http://localhost:1420/${hash}` : `index.html${hash}`;
    const created = new WebviewWindow(label, {
      url,
      title,
      width: 960,
      height: 720,
      dragDropEnabled: false,
      focus: true
    });
    await new Promise<void>((resolve, reject) => {
      created.once('tauri://created', () => resolve());
      created.once('tauri://error', (event) => {
        const message = typeof event.payload === 'string' ? event.payload : '无法打开预览窗口';
        reject(new Error(message));
      });
    });
    return;
  }
  const opened = window.open(hash, previewWindowLabel(id), 'width=960,height=720,noopener');
  if (!opened) throw new Error('浏览器拦截了预览窗口');
}
