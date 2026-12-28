import { inflateRawSync } from 'zlib';

const SIG_EOCD = 0x06054b50;
const SIG_CEN = 0x02014b50;
const SIG_LOC = 0x04034b50;

export const MAX_ARCHIVE_ENTRIES = 2000;

export interface ZipLimits {
  maxEntries?: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

export interface ZipEntry {
  path: string;
  segments: string[];
  directory: boolean;
  data?: Buffer;
}

export type ZipReadResult =
  | { ok: true; entries: ZipEntry[] }
  | { ok: false; error: string };

function u16(buf: Buffer, offset: number): number {
  if (offset < 0 || offset + 2 > buf.length) return -1;
  return buf.readUInt16LE(offset);
}

function u32(buf: Buffer, offset: number): number {
  if (offset < 0 || offset + 4 > buf.length) return -1;
  return buf.readUInt32LE(offset);
}

function findEocd(buf: Buffer): number {
  const min = Math.max(0, buf.length - 22 - 65535);
  for (let offset = buf.length - 22; offset >= min; offset--) {
    if (u32(buf, offset) !== SIG_EOCD) continue;
    const comment = u16(buf, offset + 20);
    if (comment < 0) continue;
    if (offset + 22 + comment === buf.length) return offset;
  }
  return -1;
}

/** 只保留相对路径里的安全分段。绝对路径、盘符和 `..` 一律丢掉。 */
export function safeZipSegments(name: string): string[] | null {
  if (!name || name.includes('\0')) return null;
  const unified = name.replace(/\\/g, '/');
  if (/^[a-zA-Z]:/.test(unified) || unified.startsWith('/') || unified.startsWith('//')) {
    return null;
  }
  const segments: string[] = [];
  for (const part of unified.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') return null;
    if (/[\u0000-\u001F\u007F]/.test(part)) return null;
    segments.push(part);
  }
  return segments;
}

function decodeName(raw: Buffer, flags: number): string {
  if (flags & 0x800) return raw.toString('utf8');
  const utf8 = raw.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  return raw.toString('latin1');
}

function inflate(method: number, compressed: Buffer, size: number): Buffer | null {
  if (method === 0) {
    return compressed.length === size ? compressed : null;
  }
  if (method !== 8) return null;
  try {
    const out = inflateRawSync(compressed, { maxOutputLength: size });
    return out.length === size ? out : null;
  } catch {
    return null;
  }
}

export function readZipArchive(buf: Buffer, limits: ZipLimits): ZipReadResult {
  if (!buf || buf.length < 22) return { ok: false, error: '不是可解压的压缩包' };
  const eocd = findEocd(buf);
  if (eocd < 0) return { ok: false, error: '不是可解压的压缩包' };
  if (u16(buf, eocd + 4) !== 0 || u16(buf, eocd + 6) !== 0) {
    return { ok: false, error: '暂不支持分卷压缩包' };
  }
  const entryCount = u16(buf, eocd + 10);
  const cdSize = u32(buf, eocd + 12);
  const cdOffset = u32(buf, eocd + 16);
  if (entryCount < 0 || cdSize < 0 || cdOffset < 0) {
    return { ok: false, error: '不是可解压的压缩包' };
  }
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    return { ok: false, error: '暂不支持 ZIP64 压缩包' };
  }
  const maxEntries = limits.maxEntries ?? MAX_ARCHIVE_ENTRIES;
  if (entryCount > maxEntries) {
    return { ok: false, error: `压缩包条目过多（最多 ${maxEntries} 个）` };
  }
  if (cdOffset + cdSize > buf.length) return { ok: false, error: '不是可解压的压缩包' };

  const entries: ZipEntry[] = [];
  let total = 0;
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > cdEnd || u32(buf, cursor) !== SIG_CEN) {
      return { ok: false, error: '不是可解压的压缩包' };
    }
    const flags = u16(buf, cursor + 8);
    const method = u16(buf, cursor + 10);
    const compressedSize = u32(buf, cursor + 20);
    const uncompressedSize = u32(buf, cursor + 24);
    const nameLen = u16(buf, cursor + 28);
    const extraLen = u16(buf, cursor + 30);
    const commentLen = u16(buf, cursor + 32);
    const localOffset = u32(buf, cursor + 42);
    if ([flags, method, compressedSize, uncompressedSize, nameLen, extraLen, commentLen, localOffset].some((n) => n < 0)) {
      return { ok: false, error: '不是可解压的压缩包' };
    }
    if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff) {
      return { ok: false, error: '暂不支持 ZIP64 压缩包' };
    }
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd + extraLen + commentLen > cdEnd) return { ok: false, error: '不是可解压的压缩包' };
    const name = decodeName(buf.subarray(nameStart, nameEnd), flags);
    cursor = nameEnd + extraLen + commentLen;

    const segments = safeZipSegments(name);
    if (!segments) {
      return { ok: false, error: '压缩包包含非法路径' };
    }
    const directory = name.endsWith('/') || name.endsWith('\\');
    if (segments.length === 0) continue;
    if (directory) {
      entries.push({ path: segments.join('/'), segments, directory: true });
      continue;
    }
    if (uncompressedSize > limits.maxFileBytes) {
      return { ok: false, error: '压缩包内文件超过大小限制' };
    }
    total += uncompressedSize;
    if (total > limits.maxTotalBytes) {
      return { ok: false, error: '压缩包解压后超过大小限制' };
    }
    if (localOffset + 30 > buf.length || u32(buf, localOffset) !== SIG_LOC) {
      return { ok: false, error: '不是可解压的压缩包' };
    }
    const localNameLen = u16(buf, localOffset + 26);
    const localExtraLen = u16(buf, localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (localNameLen < 0 || localExtraLen < 0 || dataEnd > buf.length) {
      return { ok: false, error: '不是可解压的压缩包' };
    }
    const inflated = inflate(method, buf.subarray(dataStart, dataEnd), uncompressedSize);
    if (!inflated) {
      return { ok: false, error: method === 0 || method === 8 ? '压缩包损坏' : '暂不支持该压缩方式' };
    }
    entries.push({
      path: segments.join('/'),
      segments,
      directory: false,
      data: inflated
    });
  }

  return { ok: true, entries };
}
