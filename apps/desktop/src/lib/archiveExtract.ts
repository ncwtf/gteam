import { unzipSync } from 'fflate';
import { directoryPathsFor, pathBaseName, sanitizeRelativePath } from './folderDrop';
import { isZipArchiveName, unsupportedArchiveLabel } from './storedPreview';

export type ExtractedFile = {
  relativePath: string;
  name: string;
  parentRelativePath: string | null;
  bytes: Uint8Array;
};

export type ExtractPlan = {
  folders: Array<{ relativePath: string; name: string; parentRelativePath: string | null }>;
  files: ExtractedFile[];
};

const SKIP_SEGMENTS = new Set(['__MACOSX']);
const SKIP_NAMES = new Set(['.ds_store', 'thumbs.db']);

export function canExtractInApp(name: string): { ok: true } | { ok: false; reason: string } {
  if (isZipArchiveName(name)) return { ok: true };
  const unsupported = unsupportedArchiveLabel(name);
  if (unsupported) return { ok: false, reason: unsupported };
  return { ok: false, reason: '此文件不是可解压的压缩包' };
}

export function shouldSkipArchivePath(path: string): boolean {
  const parts = path.split('/');
  if (parts.some((part) => SKIP_SEGMENTS.has(part))) return true;
  const base = pathBaseName(path).toLowerCase();
  return SKIP_NAMES.has(base);
}

export function unzipToPlan(data: Uint8Array): ExtractPlan {
  const unpacked = unzipSync(data);
  const files: ExtractedFile[] = [];
  const emptyDirs: string[] = [];
  for (const [rawPath, bytes] of Object.entries(unpacked)) {
    const isDir = rawPath.endsWith('/') || bytes.length === 0 && rawPath.endsWith('/');
    const cleaned = sanitizeRelativePath(rawPath.replace(/\/+$/, ''));
    if (!cleaned || shouldSkipArchivePath(cleaned)) continue;
    if (isDir || (bytes.length === 0 && rawPath.endsWith('/'))) {
      emptyDirs.push(cleaned);
      continue;
    }
    const parent = cleaned.includes('/') ? cleaned.slice(0, cleaned.lastIndexOf('/')) : null;
    files.push({
      relativePath: cleaned,
      name: pathBaseName(cleaned),
      parentRelativePath: parent,
      bytes
    });
  }
  const folders = directoryPathsFor(
    files.map((item) => item.relativePath),
    emptyDirs
  ).map((relativePath) => ({
    relativePath,
    name: pathBaseName(relativePath),
    parentRelativePath: relativePath.includes('/') ? relativePath.slice(0, relativePath.lastIndexOf('/')) : null
  }));
  return { folders, files };
}

export function defaultExtractFolderName(archiveName: string): string {
  const base = pathBaseName(archiveName).replace(/\.zip$/i, '');
  return base || '解压内容';
}

export function bytesToFile(bytes: Uint8Array, name: string): File {
  const copy = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes
    : bytes.slice();
  const buffer = copy.buffer as ArrayBuffer;
  return new File([buffer], name);
}
