import axios from 'axios';
import { MAX_UPLOAD_BYTES, TeamConnection } from '@gteam/shared';
import { getApiErrorMessage } from './apiError';
import { allowUserFsPath } from './localSyncUi';

export type LibraryParent =
  | { type: 'project' }
  | { type: 'global' }
  | { type: 'requirement'; requirementId: string }
  | { type: 'stage'; requirementId: string; stage: string }
  | { type: 'folder'; folderId: string };

export function parentFormFields(parent: LibraryParent): Record<string, string> {
  if (parent.type === 'project') return { parentType: 'project' };
  if (parent.type === 'global') return { parentType: 'global' };
  if (parent.type === 'requirement') return { parentType: 'requirement', parentId: parent.requirementId };
  if (parent.type === 'stage') {
    return { parentType: 'stage', parentId: parent.requirementId, stage: parent.stage };
  }
  return { parentType: 'folder', parentId: parent.folderId };
}

export function libraryListPath(projectId: string, parent: LibraryParent): string {
  const params = new URLSearchParams({ projectId, ...parentFormFields(parent) });
  return `/api/documents?${params.toString()}`;
}

function serverBase(connection: TeamConnection): string {
  return connection.serverUrl.replace(/\/$/, '');
}

async function errorText(err: unknown, fallback: string): Promise<string> {
  if (axios.isAxiosError(err)) {
    const data = err.response?.data;
    if (data instanceof Blob) {
      try {
        const parsed = JSON.parse(await data.text()) as { error?: unknown };
        if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error.trim();
      } catch {
        // 错误体不是 JSON 时走通用提示。
      }
    }
    if (data instanceof ArrayBuffer) {
      try {
        const parsed = JSON.parse(new TextDecoder().decode(data)) as { error?: unknown };
        if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error.trim();
      } catch {
        // 二进制错误体不是 JSON。
      }
    }
  }
  return getApiErrorMessage(err, fallback);
}

function isAborted(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (axios.isCancel(err)) return true;
  return axios.isAxiosError(err) && err.code === 'ERR_CANCELED';
}

export function filesFromDataTransfer(data: DataTransfer | null): File[] {
  if (!data) return [];
  const found: File[] = [];
  if (data.files?.length) {
    found.push(...Array.from(data.files));
  }
  if (found.length === 0 && data.items) {
    for (const item of Array.from(data.items)) {
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file) found.push(file);
    }
  }
  return found;
}

export type ByteProgress = { loaded: number; total?: number };

export function transferPercent(progress: ByteProgress): number | null {
  if (!progress.total || progress.total <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((progress.loaded / progress.total) * 100)));
}

function reportProgress(
  onProgress: ((progress: ByteProgress) => void) | undefined,
  event: { loaded: number; total?: number }
) {
  onProgress?.({
    loaded: event.loaded,
    total: typeof event.total === 'number' && event.total > 0 ? event.total : undefined
  });
}

/**
 * 分片大小和会话上限与服务端 apps/server/src/files.ts 一致。
 * @gteam/shared 只导出 MAX_UPLOAD_BYTES（100MB），没有这两个常量。
 */
export const UPLOAD_CHUNK_BYTES = 5 * 1024 * 1024;
export const MAX_UPLOAD_SESSION_BYTES = 1024 * 1024 * 1024;

export type UploadSessionView = {
  sessionId: string;
  status: 'open' | 'completed';
  chunkSize: number;
  chunkCount: number;
  receivedIndexes: number[];
  receivedBytes: number;
  totalBytes: number;
  size: number;
  documentId?: string | null;
};

export function rejectUploadLocally(file: File): string | null {
  const label = file.name || '未命名文件';
  if (file.size === 0) return `${label}：文件内容为空`;
  if (file.size > MAX_UPLOAD_SESSION_BYTES) return `${label}：文件超过大小限制（最大 1024MB）`;
  return null;
}

export function usesUploadSession(file: File): boolean {
  return file.size > MAX_UPLOAD_BYTES && file.size <= MAX_UPLOAD_SESSION_BYTES;
}

export type UploadedLibraryDocument = {
  id: string;
  title?: string;
  fileName?: string | null;
  updatedAt?: string | null;
  size?: number | null;
};

export function readUploadedDocument(data: unknown, fallbackError = '上传成功但未返回文档'): UploadedLibraryDocument {
  const row = data as { id?: unknown; title?: unknown; fileName?: unknown; updatedAt?: unknown; size?: unknown } | null;
  if (!row || typeof row.id !== 'string' || !row.id.trim()) throw new Error(fallbackError);
  return {
    id: row.id,
    title: typeof row.title === 'string' ? row.title : undefined,
    fileName: typeof row.fileName === 'string' ? row.fileName : null,
    updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : null,
    size: typeof row.size === 'number' ? row.size : null
  };
}

/** multipart 上传。不设置 Content-Type，让浏览器自己带 boundary。 */
export async function uploadLibraryFile(
  connection: TeamConnection,
  file: File,
  projectId: string,
  parent: LibraryParent,
  onProgress?: (progress: ByteProgress) => void,
  signal?: AbortSignal,
  options?: { title?: string }
): Promise<UploadedLibraryDocument> {
  const label = file.name || '未命名文件';
  if (file.size === 0) throw new Error(`${label}：文件内容为空`);
  if (file.size > MAX_UPLOAD_BYTES) throw new Error(`${label}：文件超过大小限制（最大 100MB）`);

  const form = new FormData();
  form.append('file', file, file.name || 'file');
  form.append('projectId', projectId);
  if (file.name) {
    form.append('filename', file.name);
    form.append('fileName', file.name);
  }
  if (options?.title) form.append('title', options.title);
  if (file.type) form.append('mimeType', file.type);
  for (const [key, value] of Object.entries(parentFormFields(parent))) {
    form.append(key, value);
  }

  try {
    const response = await axios.post(`${serverBase(connection)}/api/documents/upload`, form, {
      headers: { Authorization: `Bearer ${connection.token}` },
      signal,
      onUploadProgress: (event) => reportProgress(onProgress, event)
    });
    if (response.data?.success === false) {
      throw new Error(response.data.error || '上传失败');
    }
    return readUploadedDocument(response.data?.data, '上传成功但未返回文档');
  } catch (err) {
    if (isAborted(err, signal)) throw new Error('已取消');
    if (err instanceof Error && !axios.isAxiosError(err)) throw err;
    throw new Error(await errorText(err, '上传失败'));
  }
}

function bearer(connection: TeamConnection): { Authorization: string } {
  return { Authorization: `Bearer ${connection.token}` };
}

async function sessionData(response: { data?: { success?: boolean; error?: string; data?: UploadSessionView } }): Promise<UploadSessionView> {
  if (response.data?.success === false) throw new Error(response.data.error || '上传失败');
  const data = response.data?.data;
  if (!data?.sessionId || !data.chunkSize || !data.chunkCount) throw new Error('上传会话无效');
  return data;
}

export async function cancelUploadSession(connection: TeamConnection, sessionId: string): Promise<void> {
  try {
    await axios.delete(`${serverBase(connection)}/api/documents/upload-sessions/${sessionId}`, {
      headers: bearer(connection),
      validateStatus: (status) => status === 200 || status === 404
    });
  } catch (err) {
    throw new Error(await errorText(err, '取消上传失败'));
  }
}

async function getUploadSession(connection: TeamConnection, sessionId: string, signal?: AbortSignal): Promise<UploadSessionView> {
  try {
    const response = await axios.get(`${serverBase(connection)}/api/documents/upload-sessions/${sessionId}`, {
      headers: bearer(connection),
      signal
    });
    return sessionData(response);
  } catch (err) {
    if (isAborted(err, signal)) throw new Error('已取消');
    throw new Error(await errorText(err, '查询上传会话失败'));
  }
}

const CHUNK_ATTEMPTS = 3;

export async function uploadLibrarySession(
  connection: TeamConnection,
  file: File,
  projectId: string,
  parent: LibraryParent,
  options?: {
    onProgress?: (progress: ByteProgress) => void;
    signal?: AbortSignal;
    sessionId?: string;
    onSession?: (sessionId: string) => void;
    title?: string;
  }
): Promise<UploadedLibraryDocument> {
  const rejected = rejectUploadLocally(file);
  if (rejected) throw new Error(rejected);
  if (file.size <= MAX_UPLOAD_BYTES) {
    throw new Error(`${file.name || '未命名文件'}：文件未超过 100MB，请使用普通上传`);
  }
  const signal = options?.signal;
  const report = (loaded: number, total: number) => options?.onProgress?.({ loaded, total });

  let session: UploadSessionView;
  if (options?.sessionId) {
    session = await getUploadSession(connection, options.sessionId, signal);
  } else {
    if (signal?.aborted) throw new Error('已取消');
    try {
      const response = await axios.post(`${serverBase(connection)}/api/documents/upload-sessions`, {
        projectId,
        fileName: file.name || 'file',
        mimeType: file.type || undefined,
        size: file.size,
        ...(options?.title ? { title: options.title } : {}),
        ...parentFormFields(parent)
      }, { headers: bearer(connection), signal });
      session = await sessionData(response);
    } catch (err) {
      if (isAborted(err, signal)) throw new Error('已取消');
      if (err instanceof Error && !axios.isAxiosError(err)) throw err;
      throw new Error(await errorText(err, '创建上传会话失败'));
    }
  }
  options?.onSession?.(session.sessionId);
  const total = session.totalBytes || session.size || file.size;
  report(session.receivedBytes || 0, total);

  const stop = async () => {
    await cancelUploadSession(connection, session.sessionId).catch(() => undefined);
    throw new Error('已取消');
  };

  if (session.status !== 'completed') {
    const received = new Set(session.receivedIndexes || []);
    for (let index = 0; index < session.chunkCount; index += 1) {
      if (signal?.aborted) await stop();
      if (received.has(index)) continue;
      const start = index * session.chunkSize;
      const end = Math.min(start + session.chunkSize, file.size);
      const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
      const baseline = session.receivedBytes || 0;
      let sent = false;
      let lastError: unknown;
      for (let attempt = 1; attempt <= CHUNK_ATTEMPTS && !sent; attempt += 1) {
        if (signal?.aborted) await stop();
        try {
          // 裸 axios：默认 API 客户端会带 application/json，分片必须是原始字节。
          const response = await axios.put(
            `${serverBase(connection)}/api/documents/upload-sessions/${session.sessionId}/chunks/${index}`,
            bytes,
            {
              headers: { ...bearer(connection), 'Content-Type': 'application/octet-stream' },
              transformRequest: [(data) => data],
              maxBodyLength: Infinity,
              maxContentLength: Infinity,
              signal,
              onUploadProgress: (event) => report(Math.min(total, baseline + event.loaded), total)
            }
          );
          const view = await sessionData(response);
          session = view;
          report(view.receivedBytes || end, total);
          sent = true;
        } catch (err) {
          if (isAborted(err, signal)) await stop();
          lastError = err;
          const latest = await getUploadSession(connection, session.sessionId, signal).catch(() => null);
          if (latest?.receivedIndexes?.includes(index)) {
            session = latest;
            report(latest.receivedBytes || end, total);
            sent = true;
          }
        }
      }
      if (!sent) throw new Error(await errorText(lastError, '上传分片失败'));
    }
  }

  if (signal?.aborted) await stop();
  try {
    const response = await axios.post(
      `${serverBase(connection)}/api/documents/upload-sessions/${session.sessionId}/complete`,
      undefined,
      { headers: bearer(connection), signal }
    );
    if (response.data?.success === false) throw new Error(response.data.error || '上传失败');
    report(total, total);
    return readUploadedDocument(response.data?.data, '上传成功但未返回文档');
  } catch (err) {
    if (isAborted(err, signal)) await stop();
    if (err instanceof Error && !axios.isAxiosError(err)) throw err;
    throw new Error(await errorText(err, '上传文件失败'));
  }
}

async function fetchWholeDocument(
  connection: TeamConnection,
  documentId: string,
  disposition: 'attachment' | undefined,
  onProgress?: (progress: ByteProgress) => void
): Promise<Blob> {
  const suffix = disposition === 'attachment' ? '?disposition=attachment' : '';
  const response = await axios.get(
    `${serverBase(connection)}/api/documents/${documentId}/content${suffix}`,
    {
      headers: bearer(connection),
      responseType: 'blob',
      onDownloadProgress: (event) => reportProgress(onProgress, event)
    }
  );
  return response.data as Blob;
}

async function fetchDocumentRange(
  connection: TeamConnection,
  documentId: string,
  start: number,
  end: number,
  disposition: 'attachment' | undefined,
  onChunk: (loaded: number) => void
): Promise<{ buffer: ArrayBuffer; completeFile: boolean }> {
  const suffix = disposition === 'attachment' ? '?disposition=attachment' : '';
  const response = await axios.get(
    `${serverBase(connection)}/api/documents/${documentId}/content${suffix}`,
    {
      headers: { ...bearer(connection), Range: `bytes=${start}-${end}` },
      responseType: 'arraybuffer',
      validateStatus: (status) => status === 206 || status === 200,
      onDownloadProgress: (event) => onChunk(event.loaded)
    }
  );
  const buffer = response.data as ArrayBuffer;
  if (response.status === 200) {
    if (start !== 0) throw new Error('服务器未按范围返回');
    return { buffer, completeFile: true };
  }
  if (buffer.byteLength !== end - start + 1) throw new Error('下载长度不符');
  return { buffer, completeFile: false };
}

/** 大于 100MB 且知道总长度时按 Range 分段下载，失败的分段会重试。 */
export async function fetchDocumentBytes(
  connection: TeamConnection,
  documentId: string,
  disposition?: 'attachment',
  onProgress?: (progress: ByteProgress) => void,
  options?: { size?: number }
): Promise<Blob> {
  const size = options?.size;
  if (!size || size <= MAX_UPLOAD_BYTES) {
    try {
      return await fetchWholeDocument(connection, documentId, disposition, onProgress);
    } catch (err) {
      throw new Error(await errorText(err, '读取文件失败'));
    }
  }

  const parts: ArrayBuffer[] = [];
  let offset = 0;
  try {
    while (offset < size) {
      const end = Math.min(offset + UPLOAD_CHUNK_BYTES, size) - 1;
      let piece: ArrayBuffer | null = null;
      let completeFile = false;
      let lastError: unknown;
      for (let attempt = 1; attempt <= CHUNK_ATTEMPTS && !piece; attempt += 1) {
        try {
          const range = await fetchDocumentRange(
            connection,
            documentId,
            offset,
            end,
            disposition,
            (loaded) => onProgress?.({ loaded: offset + loaded, total: size })
          );
          piece = range.buffer;
          completeFile = range.completeFile;
        } catch (err) {
          lastError = err;
        }
      }
      if (!piece) throw new Error(await errorText(lastError, '读取文件失败'));
      if (completeFile) return new Blob([piece]);
      parts.push(piece);
      offset += piece.byteLength;
      onProgress?.({ loaded: offset, total: size });
    }
    return new Blob(parts);
  } catch (err) {
    if (err instanceof Error && !axios.isAxiosError(err)) throw err;
    throw new Error(await errorText(err, '读取文件失败'));
  }
}

function browserDownloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename || 'file';
  link.click();
  URL.revokeObjectURL(url);
}

/** 另存为：桌面端弹出保存对话框并写入；非 Tauri 环境回退到浏览器下载。 */
export async function saveBlob(blob: Blob, filename: string): Promise<void> {
  const name = filename || 'file';
  try {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const { writeFile, mkdir } = await import('@tauri-apps/plugin-fs');
    const target = await save({
      defaultPath: name,
      title: '另存为'
    });
    if (!target) return;
    await allowUserFsPath(target, 'file');
    const parent = target.replace(/[\\/][^\\/]+$/, '');
    if (parent && parent !== target) {
      try {
        await mkdir(parent, { recursive: true });
      } catch {
        // 父目录已存在或无权限时，交给 writeFile 报错。
      }
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    await writeFile(target, bytes);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err || '');
    const lower = message.toLowerCase();
    // 非 Tauri / 插件不可用时回退；真正的权限错误要抛出去。
    if (
      lower.includes('scope') ||
      lower.includes('not allowed') ||
      lower.includes('forbidden') ||
      lower.includes('denied') ||
      lower.includes('permission')
    ) {
      throw new Error(
        `没有权限保存到所选位置。原错误：${message}`
      );
    }
    if (lower.includes('plugin') || lower.includes('not available') || lower.includes('webview')) {
      browserDownloadBlob(blob, name);
      return;
    }
    // dialog 取消以外的失败：再试浏览器下载一次，仍失败则抛出
    try {
      browserDownloadBlob(blob, name);
    } catch {
      throw new Error(message || '另存失败');
    }
  }
}
