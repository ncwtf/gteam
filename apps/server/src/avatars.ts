import { createReadStream, type ReadStream } from 'fs';
import { mkdir, rm, stat, writeFile } from 'fs/promises';
import path from 'path';
import { dataDir } from './files';

export const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
export const MAX_DISPLAY_NAME_LENGTH = 60;

export function avatarsDir(): string {
  const configured = process.env.GTEAM_AVATARS_DIR?.trim();
  return configured || path.resolve(dataDir(), 'avatars');
}

/** 将头像 storage_key 解析为绝对路径，严格限制在头像目录内，防止目录穿越。 */
export function resolveAvatarPath(storageKey: string): string {
  const key = String(storageKey || '');
  if (
    !key ||
    key.includes('/') ||
    key.includes('\\') ||
    key.includes('\0') ||
    key.includes('..')
  ) {
    throw new Error('非法的头像存储键');
  }
  const dir = path.resolve(avatarsDir());
  const resolved = path.resolve(dir, key);
  const relative = path.relative(dir, resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('头像路径超出存储目录');
  }
  return resolved;
}

export async function saveAvatarFile(storageKey: string, buffer: Buffer): Promise<string> {
  const target = resolveAvatarPath(storageKey);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, buffer);
  return target;
}

export async function removeAvatarFile(storageKey: string | null | undefined): Promise<void> {
  if (!storageKey) return;
  try {
    const target = resolveAvatarPath(storageKey);
    await rm(target, { force: true });
  } catch {
    // 忽略清理异常
  }
}

export async function statAvatarFile(
  storageKey: string
): Promise<{ size: number; absolute: string } | null> {
  try {
    const absolute = resolveAvatarPath(storageKey);
    const info = await stat(absolute);
    if (!info.isFile()) return null;
    return { size: info.size, absolute };
  } catch {
    return null;
  }
}

export function openAvatarStream(absolute: string): ReadStream {
  return createReadStream(absolute);
}

/** 为有头像的用户生成带版本戳的相对 URL，无头像返回 null（客户端回退首字色块）。 */
export function avatarUrlForUser(
  userId: unknown,
  storageKey: unknown,
  updatedAt?: unknown
): string | null {
  const uid = typeof userId === 'string' ? userId.trim() : '';
  const key = typeof storageKey === 'string' ? storageKey.trim() : '';
  if (!uid || !key) return null;
  const base = `/api/auth/users/${uid}/avatar`;
  if (updatedAt == null || updatedAt === '') return base;
  const date = updatedAt instanceof Date ? updatedAt : new Date(String(updatedAt));
  const ms = date.getTime();
  if (Number.isNaN(ms)) return base;
  return `${base}?v=${ms}`;
}

export function normalizeDisplayName(
  raw: unknown
): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') return { ok: false, error: '昵称不能为空' };
  const name = raw.replace(/\s+/g, ' ').trim();
  if (!name) return { ok: false, error: '昵称不能为空' };
  if (name.length > MAX_DISPLAY_NAME_LENGTH) {
    return { ok: false, error: `昵称不能超过 ${MAX_DISPLAY_NAME_LENGTH} 个字符` };
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    return { ok: false, error: '昵称不能包含控制字符' };
  }
  if (/<!--|-->/.test(name)) {
    return { ok: false, error: '昵称不能包含 <!-- 或 -->' };
  }
  return { ok: true, name };
}
