import { randomBytes } from 'crypto';
import { createReadStream, type ReadStream } from 'fs';
import { mkdir, readFile, rm, stat, writeFile } from 'fs/promises';
import path from 'path';
import { MAX_UPLOAD_BYTES } from '@gteam/shared';
import { isUuid } from './http';

/**
 * 分片上传的单片大小（5 MiB）。
 * 客户端约定，只写在这里，服务端不拿它当 100MB 下限：
 * 不超过 MAX_UPLOAD_BYTES（100MB）的文件继续走 POST /api/documents/upload；
 * 大于 100MB、且不超过会话上限的文件走上传会话。会话本身接受 1 字节到上限。
 */
export const UPLOAD_CHUNK_BYTES = 5 * 1024 * 1024;

/** 分片会话硬上限（1 GiB）。环境变量只能把实际上限调低，不能抬高。 */
export const MAX_UPLOAD_SESSION_BYTES = 1024 * 1024 * 1024;

const INVALID_NAME = /[\\/\u0000-\u001F\u007F]/;
const WEAK_STEMS = new Set([
  'blob',
  'file',
  'untitled',
  'paste',
  'clipboard',
  'image',
  'unknown',
  'noname',
  'download',
  'pasted'
]);

const MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'application/json': 'json',
  'application/zip': 'zip',
  'application/msword': 'doc',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx'
};

/** 上传根目录。重启后仍然在，且和数据库不是同一次清空。 */
export function dataDir(): string {
  const configured = process.env.GTEAM_DATA_DIR?.trim();
  return configured || path.join(process.cwd(), 'data');
}

/** 实际上限。环境变量只能把 100MB 硬上限调低。 */
export function uploadByteLimit(): number {
  const raw = Number(process.env.GTEAM_UPLOAD_MAX_BYTES);
  if (!Number.isFinite(raw) || raw < 1) return MAX_UPLOAD_BYTES;
  return Math.min(Math.floor(raw), MAX_UPLOAD_BYTES);
}

export function formatByteLimit(bytes: number): string {
  if (bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)}MB`;
  if (bytes % 1024 === 0) return `${bytes / 1024}KB`;
  return `${bytes} 字节`;
}

export function uploadLimitError(): string {
  return `文件超过大小限制（最大 ${formatByteLimit(uploadByteLimit())}）`;
}

/** 会话上限。GTEAM_UPLOAD_SESSION_MAX_BYTES 只能调低，且不影响整文件 100MB 上限。 */
export function uploadSessionByteLimit(): number {
  const raw = Number(process.env.GTEAM_UPLOAD_SESSION_MAX_BYTES);
  if (!Number.isFinite(raw) || raw < 1) return MAX_UPLOAD_SESSION_BYTES;
  return Math.min(Math.floor(raw), MAX_UPLOAD_SESSION_BYTES);
}

export function uploadSessionLimitError(): string {
  return `文件超过大小限制（最大 ${formatByteLimit(uploadSessionByteLimit())}）`;
}

export function normalizeMime(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.split(';')[0].trim().toLowerCase() : '';
  if (/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(text) && !/[\r\n]/.test(text)) return text;
  return 'application/octet-stream';
}

export function extensionForMime(mime: string): string {
  const normalized = normalizeMime(mime);
  if (MIME_EXT[normalized]) return MIME_EXT[normalized];
  const slash = normalized.indexOf('/');
  const subtype = slash >= 0 ? normalized.slice(slash + 1) : '';
  const cleaned = subtype.replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '');
  return cleaned.slice(0, 8) || 'bin';
}

const EXT_MIME = Object.fromEntries(Object.entries(MIME_EXT).map(([mime, ext]) => [ext, mime]));
EXT_MIME.jpg = 'image/jpeg';
EXT_MIME.svg = 'image/svg+xml';
EXT_MIME.md = 'text/markdown';
EXT_MIME.csv = 'text/csv';
EXT_MIME.json = 'application/json';
EXT_MIME.txt = 'text/plain';
EXT_MIME.doc = 'application/msword';
EXT_MIME.xls = 'application/vnd.ms-excel';
EXT_MIME.ppt = 'application/vnd.ms-powerpoint';
EXT_MIME.docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
EXT_MIME.xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
EXT_MIME.pptx = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

export function mimeFromFilename(name: string): string {
  const base = name.replace(/^.*[\\/]/, '');
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return 'application/octet-stream';
  const ext = base.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8);
  return EXT_MIME[ext] || 'application/octet-stream';
}

export function isZipArchive(fileName: unknown, mimeType: unknown): boolean {
  const mime = normalizeMime(mimeType);
  if (mime === 'application/zip' || mime === 'application/x-zip-compressed' || mime === 'application/x-zip') {
    return true;
  }
  const name = typeof fileName === 'string' ? fileName.replace(/^.*[\\/]/, '').toLowerCase() : '';
  return name.endsWith('.zip');
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * busboy 会把 Content-Disposition 里的 UTF-8 文件名按 latin1 交给我们。
 * 纯 ASCII 转完还是原样；已经是 Unicode 的名字不再转。
 */
export function filenameFromPart(name: string | undefined): string | undefined {
  if (!name) return name;
  if ([...name].some((ch) => ch.charCodeAt(0) > 255)) return name;
  const decoded = Buffer.from(name, 'latin1').toString('utf8');
  if (decoded.includes('\uFFFD')) return name;
  const roundTrip = Buffer.from(decoded, 'utf8');
  if (!roundTrip.equals(Buffer.from(name, 'latin1'))) return name;
  return decoded;
}

function trimFilename(name: string): string {
  const max = 255;
  if (name.length <= max) return name;
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || name.length - dot > 16) return name.slice(0, max);
  const ext = name.slice(dot);
  return `${name.slice(0, max - ext.length)}${ext}`;
}

/**
 * 保留拖进来的正常文件名。
 * 粘贴常见的 blob / image.png 这类弱文件名，按 MIME 生成「粘贴-时间-随机.扩展名」。
 */
export function normalizeUploadFilename(original: unknown, mime: string, now = new Date()): string {
  const raw = typeof original === 'string' ? original : '';
  const base = raw.replace(/^.*[\\/]/, '').replace(/[\u0000-\u001F\u007F]/g, '').trim();
  const dot = base.lastIndexOf('.');
  const hasExt = dot > 0;
  const stem = (hasExt ? base.slice(0, dot) : base).trim();
  const extFromName = hasExt ? base.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) : '';
  const weak = !stem || stem.startsWith('.') || WEAK_STEMS.has(stem.toLowerCase()) || stem === '.' || stem === '..';
  const ext = extFromName || extensionForMime(mime);
  if (!weak && !INVALID_NAME.test(base) && base !== '.' && base !== '..') {
    return trimFilename(hasExt ? base : `${base}.${ext}`);
  }
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const suffix = randomBytes(2).toString('hex');
  return trimFilename(`粘贴-${stamp}-${suffix}.${ext}`);
}

export type ByteRangeResult =
  | { kind: 'full' }
  | { kind: 'partial'; start: number; end: number }
  | { kind: 'unsatisfiable' };

/**
 * 解析单个 Range。未知单位忽略，按整文件返回。
 * 多个范围、空范围、起点越界视为无法满足。
 * bytes=start- 和 bytes=-n 按开放范围夹到文件末尾。
 */
export function resolveByteRange(header: string | undefined, size: number): ByteRangeResult {
  if (header == null) return { kind: 'full' };
  const value = header.trim();
  if (!value) return { kind: 'full' };
  const match = /^bytes=(.*)$/i.exec(value);
  if (!match) return { kind: 'full' };
  const spec = match[1].trim();
  if (!spec || spec.includes(',')) return { kind: 'unsatisfiable' };
  const parts = /^(\d*)-(\d*)$/.exec(spec);
  if (!parts || (parts[1] === '' && parts[2] === '')) return { kind: 'unsatisfiable' };
  if (!Number.isFinite(size) || size < 0) return { kind: 'unsatisfiable' };
  if (size === 0) return { kind: 'unsatisfiable' };

  if (parts[1] === '') {
    const suffix = Number(parts[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'unsatisfiable' };
    const length = Math.min(suffix, size);
    return { kind: 'partial', start: size - length, end: size - 1 };
  }

  const start = Number(parts[1]);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return { kind: 'unsatisfiable' };
  const end = parts[2] === '' ? size - 1 : Number(parts[2]);
  if (!Number.isSafeInteger(end) || end < start) return { kind: 'unsatisfiable' };
  return { kind: 'partial', start, end: Math.min(end, size - 1) };
}

export function contentDisposition(filename: string, disposition: 'inline' | 'attachment'): string {
  const cleaned = filename.replace(/[\r\n"]/g, '_');
  const ascii = cleaned.replace(/[^\x20-\x7E]/g, '_') || 'file';
  const star = encodeURIComponent(cleaned).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${star}`;
}

export function resolveStored(relative: string): string | null {
  if (!relative || relative.includes('\0') || relative.split(/[\\/]/).includes('..')) return null;
  const root = path.resolve(dataDir());
  const absolute = path.resolve(root, relative);
  if (absolute !== root && !absolute.startsWith(root + path.sep)) return null;
  return absolute;
}

export async function saveUpload(projectId: string, documentId: string, bytes: Buffer): Promise<string> {
  if (!isUuid(projectId) || !isUuid(documentId)) {
    throw new Error('非法存储路径');
  }
  const relative = `uploads/${projectId}/${documentId}`;
  const absolute = resolveStored(relative);
  if (!absolute) throw new Error('非法存储路径');
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, bytes);
  return relative;
}

export async function readStoredFile(relative: string): Promise<Buffer | null> {
  const absolute = resolveStored(relative);
  if (!absolute) return null;
  try {
    return await readFile(absolute);
  } catch (error: any) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

export async function statStoredFile(relative: string): Promise<{ size: number; absolute: string } | null> {
  const absolute = resolveStored(relative);
  if (!absolute) return null;
  try {
    const info = await stat(absolute);
    if (!info.isFile()) return null;
    return { size: info.size, absolute };
  } catch (error: any) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

/** end 含在范围内，与 HTTP Range 一致。长度为 0 时不打开文件。 */
export function openStoredRange(absolute: string, start: number, end: number): ReadStream | null {
  if (end < start) return null;
  return createReadStream(absolute, { start, end });
}

export async function removeStoredFiles(relatives: Array<string | null | undefined>) {
  await Promise.all(relatives.map(async (relative) => {
    if (!relative) return;
    const absolute = resolveStored(String(relative));
    if (!absolute) return;
    await rm(absolute, { force: true });
  }));
}
