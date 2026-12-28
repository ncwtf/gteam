import { createHash, randomUUID } from 'crypto';
import { createReadStream, mkdirSync } from 'fs';
import { copyFile, mkdir, readFile, rename, rm, stat, unlink, writeFile } from 'fs/promises';
import path from 'path';
import { dataDir } from './files';

export const MAX_CHAT_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_CHAT_AUDIO_BYTES = 25 * 1024 * 1024;
export const MAX_CHAT_VIDEO_BYTES = 50 * 1024 * 1024;
export const MAX_CHAT_FILE_BYTES = 50 * 1024 * 1024;
/** multer 硬上限：单文件允许的最大体积，具体类型限制在识别后再校验。 */
export const MAX_CHAT_ATTACHMENT_BYTES = MAX_CHAT_VIDEO_BYTES;
export const DEFAULT_CHAT_TEAM_QUOTA_BYTES = 500 * 1024 * 1024;

const INSPECT_HEADER_BYTES = 64 * 1024;
const INSPECT_TAIL_BYTES = 64;

export type ChatMediaKind = 'image' | 'audio' | 'video' | 'file';

export const DANGEROUS_INLINE_MIMES = new Set([
  'text/html',
  'image/svg+xml',
  'application/xhtml+xml',
  'text/javascript',
  'application/javascript',
  'application/x-javascript',
  'text/xml',
  'application/xml'
]);

const SAFE_FILE_EXT_MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.py': 'text/x-python',
  '.rs': 'text/plain',
  '.ts': 'text/plain',
  '.tsx': 'text/plain',
  '.go': 'text/plain',
  '.java': 'text/plain',
  '.c': 'text/plain',
  '.cpp': 'text/plain',
  '.h': 'text/plain',
  '.sh': 'text/plain',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.toml': 'text/plain',
  '.sql': 'text/plain',
  '.log': 'text/plain',
  '.css': 'text/css'
};

export interface DetectedChatMedia {
  mimeType: string;
  ext: string;
  mediaKind: ChatMediaKind;
  maxBytes: number;
}

export type ChatImageMediaKind = 'image';

export interface DetectedChatImage extends DetectedChatMedia {
  mediaKind: 'image';
}

export interface DetectChatMediaOptions {
  declaredMime?: string;
  fullSize?: number;
  tail?: Buffer;
}

const MP4_AUDIO_BRANDS = new Set(['M4A ', 'M4B ', 'f4a ']);
const MP4_VIDEO_BRANDS = new Set([
  'isom',
  'iso2',
  'mp41',
  'mp42',
  'avc1',
  'M4V ',
  'qt  ',
  'MSNV',
  'mp71'
]);

function hasDangerousMarkup(buffer: Buffer): boolean {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return false;
  const lowered = buffer.toString('latin1').toLowerCase();
  // 允许真实 PNG/JPEG/WebP 内的 XMP 元数据（<?xml / <?xpacket），但仍严格拒绝 HTML/SVG/Script 多态载荷
  // （以 <?xml 开头的纯 XML 文件已由下方 headText.startsWith('<?xml') 拦截）
  return (
    lowered.includes('<html') ||
    lowered.includes('<script') ||
    lowered.includes('<svg') ||
    lowered.includes('<!doctype')
  );
}

function isEbmlHeader(buffer: Buffer): boolean {
  return (
    buffer.length >= 4 &&
    buffer[0] === 0x1a &&
    buffer[1] === 0x45 &&
    buffer[2] === 0xdf &&
    buffer[3] === 0xa3
  );
}

function isMp3FrameSync(buffer: Buffer): boolean {
  if (buffer.length < 2) return false;
  return (
    buffer[0] === 0xff &&
    (buffer[1] & 0xe0) === 0xe0 &&
    (buffer[1] & 0x06) !== 0x00
  );
}

/**
 * 严格按文件头魔数识别图片/音频/视频类型，不信任文件名后缀和 Content-Type。
 * SVG、HTML、XML、JS、PDF、可执行文件等一律返回 null。
 */
export function detectChatMediaType(
  header: Buffer,
  opts: DetectChatMediaOptions = {}
): DetectedChatMedia | null {
  if (!Buffer.isBuffer(header) || header.length < 3) return null;

  const declaredMime = String(opts.declaredMime ?? '').trim().toLowerCase();

  // 明确拒绝常见脚本/文档/可执行文件前缀，避免多态载荷被后续宽松规则误收。
  const headText = header.subarray(0, Math.min(header.length, 512)).toString('latin1').trimStart().toLowerCase();
  if (
    headText.startsWith('<svg') ||
    headText.startsWith('<html') ||
    headText.startsWith('<script') ||
    headText.startsWith('<?xml') ||
    headText.startsWith('<!doctype') ||
    headText.startsWith('%pdf-') ||
    (header.length >= 2 && header[0] === 0x4d && header[1] === 0x5a)
  ) {
    return null;
  }

  // ---------- Images ----------
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    header.length >= 8 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47 &&
    header[4] === 0x0d &&
    header[5] === 0x0a &&
    header[6] === 0x1a &&
    header[7] === 0x0a &&
    !hasDangerousMarkup(header)
  ) {
    return { mimeType: 'image/png', ext: '.png', mediaKind: 'image', maxBytes: MAX_CHAT_IMAGE_BYTES };
  }

  // JPEG: FF D8 FF
  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff && !hasDangerousMarkup(header)) {
    return { mimeType: 'image/jpeg', ext: '.jpg', mediaKind: 'image', maxBytes: MAX_CHAT_IMAGE_BYTES };
  }

  // GIF: 'GIF87a' / 'GIF89a'，要求合法逻辑屏幕尺寸、结尾 trailer 字节，并拒绝 HTML/SVG 多态载荷。
  if (header.length >= 14) {
    const heading = header.subarray(0, 6).toString('ascii');
    if (heading === 'GIF87a' || heading === 'GIF89a') {
      const width = header.readUInt16LE(6);
      const height = header.readUInt16LE(8);
      const tail = opts.tail && opts.tail.length > 0 ? opts.tail : header;
      const trailingByte = tail[tail.length - 1];
      const isPolyglot = hasDangerousMarkup(header) || hasDangerousMarkup(tail);
      if (width > 0 && height > 0 && trailingByte === 0x3b && !isPolyglot) {
        return { mimeType: 'image/gif', ext: '.gif', mediaKind: 'image', maxBytes: MAX_CHAT_IMAGE_BYTES };
      }
    }
  }

  // WebP: 'RIFF' at 0..4 and 'WEBP' at 8..12
  if (
    header.length >= 12 &&
    header.subarray(0, 4).toString('ascii') === 'RIFF' &&
    header.subarray(8, 12).toString('ascii') === 'WEBP' &&
    !hasDangerousMarkup(header)
  ) {
    return { mimeType: 'image/webp', ext: '.webp', mediaKind: 'image', maxBytes: MAX_CHAT_IMAGE_BYTES };
  }

  // BMP: 'BM' (42 4D) + 合法 DIB 头长度（Windows 常见截屏/画图位图）
  if (
    header.length >= 26 &&
    header[0] === 0x42 &&
    header[1] === 0x4d &&
    !hasDangerousMarkup(header)
  ) {
    const dibSize = header.readUInt32LE(14);
    if (dibSize === 12 || dibSize === 40 || dibSize === 52 || dibSize === 56 || dibSize === 108 || dibSize === 124) {
      return { mimeType: 'image/bmp', ext: '.bmp', mediaKind: 'image', maxBytes: MAX_CHAT_IMAGE_BYTES };
    }
  }

  // ---------- Audio ----------
  // WAV: 'RIFF' at 0..4 and 'WAVE' at 8..12
  if (
    header.length >= 12 &&
    header.subarray(0, 4).toString('ascii') === 'RIFF' &&
    header.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return { mimeType: 'audio/wav', ext: '.wav', mediaKind: 'audio', maxBytes: MAX_CHAT_AUDIO_BYTES };
  }

  // OGG: 'OggS' at 0..4
  if (header.length >= 4 && header.subarray(0, 4).toString('ascii') === 'OggS') {
    return { mimeType: 'audio/ogg', ext: '.ogg', mediaKind: 'audio', maxBytes: MAX_CHAT_AUDIO_BYTES };
  }

  // MP4/M4A family: 'ftyp' at 4..8 + major brand at 8..12
  if (header.length >= 12 && header.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = header.subarray(8, 12).toString('ascii');
    if (MP4_AUDIO_BRANDS.has(brand)) {
      return { mimeType: 'audio/mp4', ext: '.m4a', mediaKind: 'audio', maxBytes: MAX_CHAT_AUDIO_BYTES };
    }
    if (MP4_VIDEO_BRANDS.has(brand)) {
      return { mimeType: 'video/mp4', ext: '.mp4', mediaKind: 'video', maxBytes: MAX_CHAT_VIDEO_BYTES };
    }
    return null;
  }

  // MP3: 'ID3' tag OR MPEG frame sync
  if (
    (header.length >= 3 && header.subarray(0, 3).toString('ascii') === 'ID3') ||
    isMp3FrameSync(header)
  ) {
    return { mimeType: 'audio/mpeg', ext: '.mp3', mediaKind: 'audio', maxBytes: MAX_CHAT_AUDIO_BYTES };
  }

  // WebM: EBML magic. 仅当声明为 audio/* 时按音频处理，否则按视频处理。
  if (isEbmlHeader(header)) {
    if (declaredMime.startsWith('audio/')) {
      return { mimeType: 'audio/webm', ext: '.webm', mediaKind: 'audio', maxBytes: MAX_CHAT_AUDIO_BYTES };
    }
    return { mimeType: 'video/webm', ext: '.webm', mediaKind: 'video', maxBytes: MAX_CHAT_VIDEO_BYTES };
  }

  return null;
}

export interface DetectChatAttachmentOptions extends DetectChatMediaOptions {
  filename?: string;
}

export function safeFileExtension(filename: unknown): string {
  const raw = typeof filename === 'string' ? filename.replace(/\\/g, '/') : '';
  const ext = path.extname(path.basename(raw)).toLowerCase();
  if (/^\.[a-z0-9]{1,16}$/.test(ext)) return ext;
  return '.bin';
}

export function sanitizeDownloadMime(mime: unknown): string {
  const normalized = String(mime ?? '').split(';')[0].trim().toLowerCase();
  if (!normalized || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(normalized)) {
    return 'application/octet-stream';
  }
  if (DANGEROUS_INLINE_MIMES.has(normalized)) {
    return 'application/octet-stream';
  }
  return normalized;
}

/**
 * 识别聊天附件类型：
 * 1) 先严格按魔数识别 image/audio/video（防伪造媒体载荷）；
 * 2) 其余任意格式按通用文件 mediaKind='file' 放行，危险脚本/HTML/SVG MIME 一律降级为 application/octet-stream，
 *    配合 GET 响应的 Content-Disposition: attachment + nosniff + CSP: sandbox 安全下载。
 */
export function detectChatAttachmentType(
  header: Buffer,
  opts: DetectChatAttachmentOptions = {}
): DetectedChatMedia {
  const media = detectChatMediaType(header, opts);
  if (media) return media;

  const ext = safeFileExtension(opts.filename);
  const declared = sanitizeDownloadMime(opts.declaredMime);
  const extMime = SAFE_FILE_EXT_MIME[ext];
  // 伪造媒体声明（如把 HTML/PDF 标成 image/png 或 video/mp4）不能沿用声称的媒体 MIME
  const declaredIsMedia =
    declared.startsWith('image/') ||
    declared.startsWith('audio/') ||
    declared.startsWith('video/');
  const mimeType =
    declared !== 'application/octet-stream' && !declaredIsMedia
      ? declared
      : extMime || 'application/octet-stream';

  return {
    mimeType,
    ext,
    mediaKind: 'file',
    maxBytes: MAX_CHAT_FILE_BYTES
  };
}

/** 兼容 M1 的图片识别入口：仅返回 image 类型。 */
export function detectChatImageType(buffer: Buffer): DetectedChatImage | null {
  const detected = detectChatMediaType(buffer);
  if (!detected || detected.mediaKind !== 'image') return null;
  return detected as DetectedChatImage;
}

export function legacyChatAttachmentsDir(): string {
  return path.resolve(process.cwd(), 'data', 'chat-attachments');
}

export function chatAttachmentsDir(): string {
  const configured = process.env.CHAT_ATTACHMENTS_DIR?.trim();
  if (configured) return path.resolve(configured);
  return path.resolve(dataDir(), 'chat-attachments');
}

export function chatAttachmentTmpDir(): string {
  const dir = path.join(chatAttachmentsDir(), '.tmp');
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function chatTeamQuotaBytes(): number {
  const raw = Number(process.env.CHAT_TEAM_QUOTA_BYTES);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_CHAT_TEAM_QUOTA_BYTES;
  return Math.floor(raw);
}

export function buildChatAttachmentStorageKey(detected: DetectedChatMedia): string {
  return `${randomUUID()}${detected.ext}`;
}

function resolveChatAttachmentPathInDir(baseDir: string, storageKey: string): string {
  const key = String(storageKey || '');
  if (
    !key ||
    key.includes('/') ||
    key.includes('\\') ||
    key.includes('\0') ||
    key.includes('..')
  ) {
    throw new Error('非法的附件存储键');
  }
  const dir = path.resolve(baseDir);
  const resolved = path.resolve(dir, key);
  const relative = path.relative(dir, resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('附件路径超出存储目录');
  }
  return resolved;
}

/** 把 storage_key 解析为绝对路径，并强制留在附件目录内，防止目录穿越。 */
export function resolveChatAttachmentPath(storageKey: string): string {
  return resolveChatAttachmentPathInDir(chatAttachmentsDir(), storageKey);
}

/** 读取时优先查 GTEAM_DATA_DIR，不存在时兼容回退到历史 cwd/data/chat-attachments。 */
export async function resolveExistingChatAttachmentPath(
  storageKey: string
): Promise<{ filePath: string; size: number }> {
  const primary = resolveChatAttachmentPath(storageKey);
  try {
    const info = await stat(primary);
    return { filePath: primary, size: info.size };
  } catch (err: any) {
    if (err && err.code && err.code !== 'ENOENT') throw err;
  }
  const legacyDir = legacyChatAttachmentsDir();
  if (path.resolve(chatAttachmentsDir()) !== legacyDir) {
    const fallback = resolveChatAttachmentPathInDir(legacyDir, storageKey);
    const info = await stat(fallback);
    return { filePath: fallback, size: info.size };
  }
  throw Object.assign(new Error('附件文件不存在'), { code: 'ENOENT' });
}

export async function saveChatAttachmentFile(storageKey: string, buffer: Buffer): Promise<string> {
  const target = resolveChatAttachmentPath(storageKey);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, buffer);
  return target;
}

export async function readChatAttachmentFile(storageKey: string): Promise<Buffer> {
  const { filePath } = await resolveExistingChatAttachmentPath(storageKey);
  return readFile(filePath);
}

export async function removeChatAttachmentFile(storageKey: string): Promise<void> {
  const target = resolveChatAttachmentPath(storageKey);
  await rm(target, { force: true });
}

export function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/** 流式读取文件做魔数识别、大小统计与 sha256，避免把大文件整块读入内存。 */
export async function inspectChatMediaFile(
  filePath: string,
  declaredMime?: string
): Promise<{ detected: DetectedChatMedia | null; sizeBytes: number; sha256: string }> {
  const hash = createHash('sha256');
  let sizeBytes = 0;
  const headerChunks: Buffer[] = [];
  let headerLength = 0;
  let tail = Buffer.alloc(0);

  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buf);
      sizeBytes += buf.length;
      if (headerLength < INSPECT_HEADER_BYTES) {
        const need = INSPECT_HEADER_BYTES - headerLength;
        const part = buf.length > need ? buf.subarray(0, need) : buf;
        if (part.length > 0) {
          headerChunks.push(Buffer.from(part));
          headerLength += part.length;
        }
      }
      if (buf.length >= INSPECT_TAIL_BYTES) {
        tail = Buffer.from(buf.subarray(buf.length - INSPECT_TAIL_BYTES));
      } else if (buf.length > 0) {
        const combined = Buffer.concat([tail, buf]);
        tail = Buffer.from(combined.subarray(Math.max(0, combined.length - INSPECT_TAIL_BYTES)));
      }
    });
    stream.on('error', reject);
    stream.on('end', () => resolve());
  });

  const header = Buffer.concat(headerChunks);
  const detected = detectChatMediaType(header, {
    declaredMime,
    fullSize: sizeBytes,
    tail
  });
  return { detected, sizeBytes, sha256: hash.digest('hex') };
}

/** 流式读取任意聊天附件：优先按魔数识别音视频/图片，其余作为通用文件（mediaKind='file'）返回。 */
export async function inspectChatAttachmentFile(
  filePath: string,
  opts: { declaredMime?: string; filename?: string } = {}
): Promise<{ detected: DetectedChatMedia; sizeBytes: number; sha256: string }> {
  const hash = createHash('sha256');
  let sizeBytes = 0;
  const headerChunks: Buffer[] = [];
  let headerLength = 0;
  let tail = Buffer.alloc(0);

  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buf);
      sizeBytes += buf.length;
      if (headerLength < INSPECT_HEADER_BYTES) {
        const need = INSPECT_HEADER_BYTES - headerLength;
        const part = buf.length > need ? buf.subarray(0, need) : buf;
        if (part.length > 0) {
          headerChunks.push(Buffer.from(part));
          headerLength += part.length;
        }
      }
      if (buf.length >= INSPECT_TAIL_BYTES) {
        tail = Buffer.from(buf.subarray(buf.length - INSPECT_TAIL_BYTES));
      } else if (buf.length > 0) {
        const combined = Buffer.concat([tail, buf]);
        tail = Buffer.from(combined.subarray(Math.max(0, combined.length - INSPECT_TAIL_BYTES)));
      }
    });
    stream.on('error', reject);
    stream.on('end', () => resolve());
  });

  const header = Buffer.concat(headerChunks);
  const detected = detectChatAttachmentType(header, {
    declaredMime: opts.declaredMime,
    filename: opts.filename,
    fullSize: sizeBytes,
    tail
  });
  return { detected, sizeBytes, sha256: hash.digest('hex') };
}

/** 将临时上传文件移动到最终存储目录：UUID + 安全扩展名，并防止目录穿越。 */
export async function moveTempAttachmentToStorage(
  tmpPath: string,
  ext: string
): Promise<string> {
  const rawExt = String(ext ?? '');
  const normalizedExt = rawExt.startsWith('.') ? rawExt : rawExt ? `.${rawExt}` : '';
  const safeExt = /^\.[a-zA-Z0-9]{1,16}$/.test(normalizedExt)
    ? normalizedExt.toLowerCase()
    : '';
  const storageKey = `${randomUUID()}${safeExt}`;
  const target = resolveChatAttachmentPath(storageKey);

  const dir = path.resolve(chatAttachmentsDir());
  const relative = path.relative(dir, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('附件路径超出存储目录');
  }

  await mkdir(path.dirname(target), { recursive: true });
  try {
    await rename(tmpPath, target);
  } catch (error: any) {
    if (error && error.code === 'EXDEV') {
      await copyFile(tmpPath, target);
      await unlink(tmpPath);
    } else {
      throw error;
    }
  }
  return storageKey;
}

export type ParsedChatByteRange =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'range'; start: number; end: number };

/** 严格单区间 Range 解析：只支持 bytes=start-end、bytes=start-、bytes=-suffix。 */
export function parseSingleByteRange(
  rangeHeader: string | undefined,
  totalSize: number
): ParsedChatByteRange {
  if (rangeHeader === undefined || rangeHeader === null) return { kind: 'none' };
  const raw = String(rangeHeader).trim();
  if (!raw) return { kind: 'none' };
  if (!Number.isFinite(totalSize) || totalSize <= 0) return { kind: 'invalid' };
  if (!/^bytes=/i.test(raw)) return { kind: 'invalid' };

  const spec = raw.slice(raw.indexOf('=') + 1).trim();
  if (!spec || spec.includes(',')) return { kind: 'invalid' };
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) return { kind: 'invalid' };
  const startRaw = match[1];
  const endRaw = match[2];
  if (!startRaw && !endRaw) return { kind: 'invalid' };

  const total = Math.floor(totalSize);

  if (!startRaw) {
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'invalid' };
    const start = suffix >= total ? 0 : total - suffix;
    return { kind: 'range', start, end: total - 1 };
  }

  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start < 0 || start >= total) {
    return { kind: 'invalid' };
  }
  if (!endRaw) {
    return { kind: 'range', start, end: total - 1 };
  }
  const parsedEnd = Number(endRaw);
  if (!Number.isSafeInteger(parsedEnd) || parsedEnd < 0 || start > parsedEnd) {
    return { kind: 'invalid' };
  }
  const end = Math.min(parsedEnd, total - 1);
  if (end < start) return { kind: 'invalid' };
  return { kind: 'range', start, end };
}

/** 只保留展示用的纯文件名，去掉路径、控制字符并限制长度；类型永远来自魔数检测。 */
export function normalizeChatAttachmentFilename(raw: unknown, detected: DetectedChatMedia): string {
  const source = typeof raw === 'string' ? raw.replace(/\\/g, '/') : '';
  const base = path
    .basename(source)
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();
  const fallback = `${detected.mediaKind}${detected.ext}`;
  const name = base || fallback;
  return name.slice(0, 255) || fallback;
}
