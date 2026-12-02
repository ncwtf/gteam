import axios from 'axios';
import { MAX_UPLOAD_BYTES, TeamConnection } from '@gteam/shared';
import { getApiErrorMessage } from './apiError';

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
  if (axios.isAxiosError(err) && err.response?.data instanceof Blob) {
    try {
      const parsed = JSON.parse(await err.response.data.text()) as { error?: unknown };
      if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error.trim();
    } catch {
      // 错误体不是 JSON 时走通用提示。
    }
  }
  return getApiErrorMessage(err, fallback);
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

export function rejectUploadLocally(file: File): string | null {
  const label = file.name || '未命名文件';
  if (file.size === 0) return `${label}：文件内容为空`;
  if (file.size > MAX_UPLOAD_BYTES) return `${label}：文件超过大小限制（最大 100MB）`;
  return null;
}

/** multipart 上传。不设置 Content-Type，让浏览器自己带 boundary。 */
export async function uploadLibraryFile(
  connection: TeamConnection,
  file: File,
  projectId: string,
  parent: LibraryParent
): Promise<void> {
  const rejected = rejectUploadLocally(file);
  if (rejected) throw new Error(rejected);

  const form = new FormData();
  form.append('file', file, file.name || 'file');
  form.append('projectId', projectId);
  if (file.name) {
    form.append('filename', file.name);
    form.append('fileName', file.name);
  }
  if (file.type) form.append('mimeType', file.type);
  for (const [key, value] of Object.entries(parentFormFields(parent))) {
    form.append(key, value);
  }

  try {
    const response = await axios.post(`${serverBase(connection)}/api/documents/upload`, form, {
      headers: { Authorization: `Bearer ${connection.token}` }
    });
    if (response.data?.success === false) {
      throw new Error(response.data.error || '上传失败');
    }
  } catch (err) {
    if (err instanceof Error && !axios.isAxiosError(err)) throw err;
    throw new Error(await errorText(err, '上传失败'));
  }
}

export async function fetchDocumentBytes(
  connection: TeamConnection,
  documentId: string,
  disposition?: 'attachment'
): Promise<Blob> {
  const suffix = disposition === 'attachment' ? '?disposition=attachment' : '';
  try {
    const response = await axios.get(
      `${serverBase(connection)}/api/documents/${documentId}/content${suffix}`,
      {
        headers: { Authorization: `Bearer ${connection.token}` },
        responseType: 'blob'
      }
    );
    return response.data as Blob;
  } catch (err) {
    throw new Error(await errorText(err, '读取文件失败'));
  }
}

export function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename || 'file';
  link.click();
  URL.revokeObjectURL(url);
}
