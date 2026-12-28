import { createHash, randomUUID } from 'crypto';
import { createReadStream, createWriteStream } from 'fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'fs/promises';
import path from 'path';
import { isUuid } from './http';
import {
  UPLOAD_CHUNK_BYTES,
  dataDir,
  resolveStored
} from './files';

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

export interface SessionRecord {
  replaceDocumentId?: string;
  id: string;
  projectId: string;
  ownerId: string;
  parentType: string | null;
  parentId: string | null;
  stage: string | null;
  partition: string;
  title: string;
  fileName: string;
  mimeType: string;
  size: number;
  chunkSize: number;
  chunkCount: number;
  checksum: string | null;
  checksumAlgorithm: 'sha256' | null;
  metadata: string;
  createdAt: string;
  expiresAt: string;
  status: 'open' | 'completed';
  documentId: string | null;
  receivedIndexes: number[];
}

export interface SessionView {
  sessionId: string;
  status: 'open' | 'completed';
  chunkSize: number;
  chunkCount: number;
  expiresAt: string;
  receivedIndexes: number[];
  receivedBytes: number;
  totalBytes: number;
  projectId: string;
  parentType: string | null;
  parentId: string | null;
  stage: string | null;
  fileName: string;
  mimeType: string;
  title: string;
  size: number;
  checksumAlgorithm: 'sha256' | null;
  documentId: string | null;
}

export interface PreparedUpload {
  replaceDocumentId?: string;
  projectId: string;
  ownerId: string;
  parentType: string | null;
  parentId: string | null;
  stage: string | null;
  partition: string;
  title: string;
  fileName: string;
  mimeType: string;
  size: number;
  checksum: string | null;
  checksumAlgorithm: 'sha256' | null;
  metadata: string;
}

const tails = new Map<string, Promise<void>>();

function withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = tails.get(id) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  tails.set(id, gate);
  return prev.then(() => fn()).finally(() => {
    release();
    if (tails.get(id) === gate) tails.delete(id);
  });
}

function sessionRelative(id: string): string | null {
  if (!isUuid(id)) return null;
  return `sessions/${id}`;
}

function metaPath(id: string): string | null {
  const relative = sessionRelative(id);
  if (!relative) return null;
  return resolveStored(`${relative}/meta.json`);
}

function chunkPath(id: string, index: number): string | null {
  const relative = sessionRelative(id);
  if (!relative || !Number.isInteger(index) || index < 0) return null;
  return resolveStored(`${relative}/chunks/${index}`);
}

export function chunkCountFor(size: number, chunkSize = UPLOAD_CHUNK_BYTES): number {
  if (size <= 0) return 0;
  return Math.floor((size + chunkSize - 1) / chunkSize);
}

/** 最后一片是余数；整除时最后一片也是完整的 chunkSize。越界返回 null。 */
export function expectedChunkLength(session: Pick<SessionRecord, 'size' | 'chunkSize' | 'chunkCount'>, index: number): number | null {
  if (!Number.isInteger(index) || index < 0 || index >= session.chunkCount) return null;
  if (index < session.chunkCount - 1) return session.chunkSize;
  return session.size - (session.chunkCount - 1) * session.chunkSize;
}

function isExpired(session: SessionRecord, now = Date.now()): boolean {
  const expires = Date.parse(session.expiresAt);
  return !Number.isFinite(expires) || expires <= now;
}

async function writeMeta(session: SessionRecord) {
  const file = metaPath(session.id);
  if (!file) throw new Error('非法存储路径');
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(session));
  await rename(temp, file);
}

async function readMeta(id: string): Promise<SessionRecord | null> {
  const file = metaPath(id);
  if (!file) return null;
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as SessionRecord;
    if (!parsed || parsed.id !== id) return null;
    if (parsed.status !== 'open' && parsed.status !== 'completed') return null;
    if (parsed.chunkSize !== UPLOAD_CHUNK_BYTES) return null;
    return parsed;
  } catch (error: any) {
    if (error?.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

export async function deleteSessionFiles(id: string) {
  const relative = sessionRelative(id);
  if (!relative) return;
  const absolute = resolveStored(relative);
  if (!absolute) return;
  await rm(absolute, { recursive: true, force: true });
}

async function receivedState(session: SessionRecord): Promise<{ indexes: number[]; bytes: number }> {
  if (session.status === 'completed') {
    const indexes = session.receivedIndexes.length === session.chunkCount
      ? [...session.receivedIndexes]
      : Array.from({ length: session.chunkCount }, (_, index) => index);
    return { indexes, bytes: session.size };
  }
  const indexes: number[] = [];
  let bytes = 0;
  for (let index = 0; index < session.chunkCount; index += 1) {
    const file = chunkPath(session.id, index);
    if (!file) continue;
    try {
      const info = await stat(file);
      if (!info.isFile()) continue;
      indexes.push(index);
      bytes += info.size;
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  return { indexes, bytes };
}

export async function presentSession(session: SessionRecord): Promise<SessionView> {
  const received = await receivedState(session);
  return {
    sessionId: session.id,
    status: session.status,
    chunkSize: session.chunkSize,
    chunkCount: session.chunkCount,
    expiresAt: session.expiresAt,
    receivedIndexes: received.indexes,
    receivedBytes: received.bytes,
    totalBytes: session.size,
    projectId: session.projectId,
    parentType: session.parentType,
    parentId: session.parentId,
    stage: session.stage,
    fileName: session.fileName,
    mimeType: session.mimeType,
    title: session.title,
    size: session.size,
    checksumAlgorithm: session.checksumAlgorithm,
    documentId: session.documentId
  };
}

export async function createStoredSession(input: PreparedUpload): Promise<SessionRecord> {
  const id = randomUUID();
  return withLock(id, async () => {
    const now = new Date();
    const session: SessionRecord = {
      id,
      projectId: input.projectId,
      ownerId: input.ownerId,
      parentType: input.parentType,
      parentId: input.parentId,
      stage: input.stage,
      partition: input.partition,
      title: input.title,
      replaceDocumentId: input.replaceDocumentId,
      fileName: input.fileName,
      mimeType: input.mimeType,
      size: input.size,
      chunkSize: UPLOAD_CHUNK_BYTES,
      chunkCount: chunkCountFor(input.size),
      checksum: input.checksum,
      checksumAlgorithm: input.checksumAlgorithm,
      metadata: input.metadata,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
      status: 'open',
      documentId: null,
      receivedIndexes: []
    };
    await writeMeta(session);
    const chunks = resolveStored(`sessions/${id}/chunks`);
    if (!chunks) throw new Error('非法存储路径');
    await mkdir(chunks, { recursive: true });
    return session;
  });
}

const MISSING = { ok: false as const, status: 404, error: '上传会话不存在' };

/** 过期会话在这里删掉，调用方一律按不存在处理。文档本体不在这个目录里。 */
export async function useSession<T>(
  id: string,
  fn: (session: SessionRecord) => Promise<T>
): Promise<T | typeof MISSING> {
  if (!isUuid(id)) return MISSING;
  return withLock(id, async (): Promise<T | typeof MISSING> => {
    const session = await readMeta(id);
    if (!session || isExpired(session)) {
      await deleteSessionFiles(id);
      return MISSING;
    }
    return fn(session);
  });
}

export async function storeChunk(session: SessionRecord, index: number, bytes: Buffer): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  if (session.status === 'completed') return { ok: false, status: 409, error: '上传已完成' };
  const expected = expectedChunkLength(session, index);
  if (expected == null) return { ok: false, status: 400, error: '分片序号无效' };
  if (!Buffer.isBuffer(bytes) || bytes.length !== expected) {
    return { ok: false, status: 400, error: '分片长度无效' };
  }
  const dest = chunkPath(session.id, index);
  if (!dest) return { ok: false, status: 400, error: '分片序号无效' };
  await mkdir(path.dirname(dest), { recursive: true });
  const temp = `${dest}.partial`;
  await writeFile(temp, bytes);
  await rename(temp, dest);
  return { ok: true };
}

async function inspectChunks(session: SessionRecord): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  let sum = 0;
  for (let index = 0; index < session.chunkCount; index += 1) {
    const file = chunkPath(session.id, index);
    if (!file) return { ok: false, status: 400, error: '分片不完整' };
    try {
      const info = await stat(file);
      const expected = expectedChunkLength(session, index);
      if (!info.isFile() || info.size !== expected) {
        return { ok: false, status: 400, error: '文件大小与分片不一致' };
      }
      sum += info.size;
    } catch (error: any) {
      if (error?.code === 'ENOENT') return { ok: false, status: 400, error: '分片不完整' };
      throw error;
    }
  }
  if (sum !== session.size) return { ok: false, status: 400, error: '文件大小与分片不一致' };
  return { ok: true };
}

async function concatChunks(session: SessionRecord, absolute: string): Promise<string> {
  const temp = `${absolute}.partial`;
  const hash = createHash('sha256');
  const output = createWriteStream(temp);
  let outputError: Error | null = null;
  output.on('error', (error) => {
    outputError = error;
  });
  try {
    for (let index = 0; index < session.chunkCount; index += 1) {
      const file = chunkPath(session.id, index);
      if (!file) throw new Error('分片不完整');
      await new Promise<void>((resolve, reject) => {
        const input = createReadStream(file);
        const fail = (error: Error) => {
          input.destroy();
          reject(error);
        };
        input.on('error', fail);
        input.on('data', (chunk: Buffer | string) => {
          if (outputError) {
            input.destroy();
            reject(outputError);
            return;
          }
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          hash.update(bytes);
          if (!output.write(bytes)) {
            input.pause();
            output.once('drain', () => input.resume());
          }
        });
        input.on('end', () => {
          input.off('error', fail);
          resolve();
        });
      });
    }
    if (outputError) throw outputError;
    await new Promise<void>((resolve, reject) => {
      output.once('error', reject);
      output.end(() => resolve());
    });
    await rename(temp, absolute);
    return hash.digest('hex');
  } catch (error) {
    output.destroy();
    await rm(temp, { force: true });
    throw error;
  }
}

export async function assembleSession(
  session: SessionRecord,
  documentId: string
): Promise<{ ok: true; relative: string; sha256: string } | { ok: false; status: number; error: string }> {
  const inspected = await inspectChunks(session);
  if (!inspected.ok) return inspected;
  if (!isUuid(session.projectId) || !isUuid(documentId)) {
    return { ok: false, status: 500, error: '上传文件失败' };
  }
  const relative = `uploads/${session.projectId}/${documentId}`;
  const absolute = resolveStored(relative);
  if (!absolute) return { ok: false, status: 500, error: '上传文件失败' };
  await mkdir(path.dirname(absolute), { recursive: true });
  const sha256 = await concatChunks(session, absolute);
  return { ok: true, relative, sha256 };
}

export async function discardAssembled(relative: string | null) {
  if (!relative) return;
  const absolute = resolveStored(relative);
  if (!absolute) return;
  await rm(absolute, { force: true });
  await rm(`${absolute}.partial`, { force: true });
}

export async function markSessionCompleted(session: SessionRecord, documentId: string) {
  session.status = 'completed';
  session.documentId = documentId;
  session.receivedIndexes = Array.from({ length: session.chunkCount }, (_, index) => index);
  await writeMeta(session);
  const chunks = resolveStored(`sessions/${session.id}/chunks`);
  if (chunks) await rm(chunks, { recursive: true, force: true });
}

/** 过期会话可以直接删。已完成会话的文件在 uploads/，不在这里。 */
export async function sweepExpiredUploadSessions(now = Date.now()) {
  const root = path.join(dataDir(), 'sessions');
  let names: string[];
  try {
    names = await readdir(root);
  } catch (error: any) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  for (const name of names) {
    if (!isUuid(name)) continue;
    try {
      await withLock(name, async () => {
        const session = await readMeta(name);
        if (!session || isExpired(session, now)) await deleteSessionFiles(name);
      });
    } catch (error) {
      console.error('清理上传会话失败:', name, error);
    }
  }
}
