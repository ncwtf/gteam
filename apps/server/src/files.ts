import { randomBytes } from 'crypto';
import { mkdir, readFile, rm, writeFile } from 'fs/promises';
import path from 'path';
import { MAX_UPLOAD_BYTES } from '@gteam/shared';
import { isUuid } from './http';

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

export async function removeStoredFiles(relatives: Array<string | null | undefined>) {
  await Promise.all(relatives.map(async (relative) => {
    if (!relative) return;
    const absolute = resolveStored(String(relative));
    if (!absolute) return;
    await rm(absolute, { force: true });
  }));
}
