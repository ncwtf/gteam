import { createHash, randomUUID } from 'crypto';
import { mkdir, readFile, rm, writeFile } from 'fs/promises';
import path from 'path';

export const MAX_CHAT_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const DEFAULT_CHAT_TEAM_QUOTA_BYTES = 500 * 1024 * 1024;

export type ChatImageMediaKind = 'image';

export interface DetectedChatImage {
  mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  ext: '.png' | '.jpg' | '.gif' | '.webp';
  mediaKind: ChatImageMediaKind;
}

/**
 * 严格按文件头魔数识别图片类型，不信任文件名后缀和 Content-Type。
 * 仅允许 PNG / JPEG / GIF / WebP；SVG、HTML、XML、JS、PDF、可执行文件等一律返回 null。
 */
export function detectChatImageType(buffer: Buffer): DetectedChatImage | null {
  if (!Buffer.isBuffer(buffer) || buffer.length < 3) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { mimeType: 'image/png', ext: '.png', mediaKind: 'image' };
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: '.jpg', mediaKind: 'image' };
  }

  // GIF: 'GIF87a' / 'GIF89a'，要求合法逻辑屏幕尺寸、结尾 trailer 字节，并拒绝 HTML/SVG 多态载荷。
  if (buffer.length >= 14) {
    const header = buffer.subarray(0, 6).toString('ascii');
    if (header === 'GIF87a' || header === 'GIF89a') {
      const width = buffer.readUInt16LE(6);
      const height = buffer.readUInt16LE(8);
      const trailingByte = buffer[buffer.length - 1];
      const lowered = buffer.toString('latin1').toLowerCase();
      const isPolyglot =
        lowered.includes('<html') ||
        lowered.includes('<script') ||
        lowered.includes('<svg') ||
        lowered.includes('<!doctype');
      if (width > 0 && height > 0 && trailingByte === 0x3b && !isPolyglot) {
        return { mimeType: 'image/gif', ext: '.gif', mediaKind: 'image' };
      }
    }
  }

  // WebP: 'RIFF' at 0..4 and 'WEBP' at 8..12
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mimeType: 'image/webp', ext: '.webp', mediaKind: 'image' };
  }

  return null;
}

export function chatAttachmentsDir(): string {
  const configured = process.env.CHAT_ATTACHMENTS_DIR?.trim();
  return configured || path.resolve(process.cwd(), 'data', 'chat-attachments');
}

export function chatTeamQuotaBytes(): number {
  const raw = Number(process.env.CHAT_TEAM_QUOTA_BYTES);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_CHAT_TEAM_QUOTA_BYTES;
  return Math.floor(raw);
}

export function buildChatAttachmentStorageKey(detected: DetectedChatImage): string {
  return `${randomUUID()}${detected.ext}`;
}

/** 把 storage_key 解析为绝对路径，并强制留在附件目录内，防止目录穿越。 */
export function resolveChatAttachmentPath(storageKey: string): string {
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
  const dir = path.resolve(chatAttachmentsDir());
  const resolved = path.resolve(dir, key);
  const relative = path.relative(dir, resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('附件路径超出存储目录');
  }
  return resolved;
}

export async function saveChatAttachmentFile(storageKey: string, buffer: Buffer): Promise<string> {
  const target = resolveChatAttachmentPath(storageKey);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, buffer);
  return target;
}

export async function readChatAttachmentFile(storageKey: string): Promise<Buffer> {
  const target = resolveChatAttachmentPath(storageKey);
  return readFile(target);
}

export async function removeChatAttachmentFile(storageKey: string): Promise<void> {
  const target = resolveChatAttachmentPath(storageKey);
  await rm(target, { force: true });
}

export function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/** 只保留展示用的纯文件名，去掉路径、控制字符并限制长度；类型永远来自魔数检测。 */
export function normalizeChatAttachmentFilename(raw: unknown, detected: DetectedChatImage): string {
  const source = typeof raw === 'string' ? raw.replace(/\\/g, '/') : '';
  const base = path
    .basename(source)
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();
  const name = base || `image${detected.ext}`;
  return name.slice(0, 255) || `image${detected.ext}`;
}
