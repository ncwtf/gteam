import { File } from 'node:buffer';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AxiosInstance, AxiosRequestConfig } from 'axios';
import { MAX_UPLOAD_BYTES } from '@gteam/shared';

/**
 * 分片大小和会话上限与 apps/server/src/files.ts、桌面端 libraryFiles.ts 一致。
 * 不超过 100MB 走 POST /api/documents/upload；更大且不超过 1GB 走分片会话。
 */
export const UPLOAD_CHUNK_BYTES = 5 * 1024 * 1024;
export const MAX_UPLOAD_SESSION_BYTES = 1024 * 1024 * 1024;
export { MAX_UPLOAD_BYTES };

const CHUNK_ATTEMPTS = 3;

export type ParentFields = {
  parentType?: string;
  parentId?: string;
  stage?: string;
};

export type CreateFolderArgs = ParentFields & {
  projectId: string;
  name: string;
};

export type UploadFileArgs = ParentFields & {
  projectId: string;
  filePath?: string;
  title?: string;
  fileName?: string;
  mimeType?: string;
  partition?: string;
  metadata?: unknown;
};

export type LocalUploadFile = {
  fileName: string;
  size: number;
  mimeType?: string;
  read: (start: number, end: number) => Promise<Buffer>;
  close?: () => Promise<void>;
};

export type UploadMode = 'empty' | 'direct' | 'session' | 'too_large';

export function parentPayload(parent: ParentFields): Record<string, string> {
  const body: Record<string, string> = {};
  if (hasText(parent.parentType)) body.parentType = String(parent.parentType);
  if (hasText(parent.parentId)) body.parentId = String(parent.parentId);
  if (hasText(parent.stage)) body.stage = String(parent.stage);
  return body;
}

export function uploadMode(size: number): UploadMode {
  if (!Number.isSafeInteger(size) || size < 0) throw new Error('文件大小无效');
  if (size === 0) return 'empty';
  if (size <= MAX_UPLOAD_BYTES) return 'direct';
  if (size <= MAX_UPLOAD_SESSION_BYTES) return 'session';
  return 'too_large';
}

export function toolTextResult(data: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(data, null, 2)
      }
    ]
  };
}

export const createFolderTool = {
  name: 'create_folder',
  description: '在项目组中创建文件夹，可指定父级文件夹。调用 POST /api/projects/:projectId/folders',
  inputProperties: {
    projectId: { type: 'string', description: '项目组 ID' },
    name: { type: 'string', description: '文件夹名称' },
    parentType: {
      type: 'string',
      enum: ['project', 'global', 'requirement', 'stage', 'folder'],
      description: '父级类型。省略时按现有接口默认放到项目组下'
    },
    parentId: { type: 'string', description: '父级 ID。父级为文件夹、需求或阶段时需要' },
    stage: { type: 'string', description: '父级为阶段时的阶段名称' }
  },
  required: ['projectId', 'name']
};

export const uploadFileTool = {
  name: 'upload_file',
  description:
    '把本地文件上传到项目组指定目录。不超过 100MB 走 POST /api/documents/upload；大于 100MB 且不超过 1GB 走分片上传会话（5MB 一片，最后一片可以更短）。通过 parentType / parentId 放到指定文件夹',
  inputProperties: {
    projectId: { type: 'string', description: '项目组 ID' },
    filePath: { type: 'string', description: '本机文件路径' },
    parentType: {
      type: 'string',
      enum: ['project', 'global', 'requirement', 'stage', 'folder'],
      description: '父级类型。放到用户文件夹时为 folder'
    },
    parentId: { type: 'string', description: '父级 ID。父级为文件夹、需求或阶段时需要' },
    stage: { type: 'string', description: '父级为阶段时的阶段名称' },
    title: { type: 'string', description: '文档标题，默认使用文件名' },
    fileName: { type: 'string', description: '上传文件名，默认使用路径中的文件名' },
    mimeType: { type: 'string', description: 'MIME 类型' },
    partition: {
      type: 'string',
      enum: ['personal', 'shared', 'collaborative'],
      description: '文档分区'
    },
    metadata: { type: 'object', description: '文档元数据' }
  },
  required: ['projectId', 'filePath']
};

export async function createFolder(api: AxiosInstance, args: CreateFolderArgs) {
  if (!hasText(args.projectId) || args.name == null) {
    throw new Error('缺少必要字段');
  }
  const response = await api.post(`/api/projects/${args.projectId}/folders`, {
    name: args.name,
    ...parentPayload(args)
  });
  return response.data;
}

export async function uploadFile(
  api: AxiosInstance,
  args: UploadFileArgs,
  options?: { file?: LocalUploadFile }
) {
  if (!hasText(args.projectId)) throw new Error('缺少必要字段');
  const file = options?.file ?? (await openLocalUpload(args));
  try {
    const mode = uploadMode(file.size);
    if (mode === 'direct' || mode === 'empty') {
      return await uploadDirect(api, args, file);
    }
    return await uploadSession(api, args, file, mode);
  } finally {
    await file.close?.();
  }
}

export async function openLocalUpload(args: UploadFileArgs): Promise<LocalUploadFile> {
  if (!hasText(args.filePath)) throw new Error('缺少必要字段');
  const filePath = path.resolve(args.filePath);
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'ENOENT') throw new Error('文件不存在');
    throw error;
  }
  if (!stat.isFile()) throw new Error('文件不存在');

  const handle = await fs.open(filePath, 'r');
  return {
    fileName: hasText(args.fileName) ? String(args.fileName) : path.basename(filePath) || 'file',
    size: stat.size,
    mimeType: hasText(args.mimeType) ? String(args.mimeType) : undefined,
    async read(start, end) {
      const length = Math.max(0, end - start);
      if (length === 0) return Buffer.alloc(0);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      return bytesRead === length ? buffer : buffer.subarray(0, bytesRead);
    },
    close: () => handle.close()
  };
}

async function uploadDirect(api: AxiosInstance, args: UploadFileArgs, file: LocalUploadFile) {
  const bytes = await file.read(0, file.size);
  const form = new FormData();
  const fileName = hasText(args.fileName) ? String(args.fileName) : file.fileName || 'file';
  const mimeType = hasText(args.mimeType) ? String(args.mimeType) : file.mimeType;
  form.append('file', new File([bytes], fileName, mimeType ? { type: mimeType } : undefined));
  form.append('projectId', args.projectId);
  form.append('filename', fileName);
  form.append('fileName', fileName);
  if (hasText(args.title)) form.append('title', String(args.title));
  if (mimeType) form.append('mimeType', mimeType);
  if (hasText(args.partition)) form.append('partition', String(args.partition));
  if (args.metadata != null && args.metadata !== '') {
    form.append('metadata', stringifyMetadata(args.metadata));
  }
  for (const [key, value] of Object.entries(parentPayload(args))) {
    form.append(key, value);
  }

  const response = await api.post('/api/documents/upload', form, multipartConfig());
  return response.data;
}

async function uploadSession(
  api: AxiosInstance,
  args: UploadFileArgs,
  file: LocalUploadFile,
  mode: UploadMode
) {
  const fileName = hasText(args.fileName) ? String(args.fileName) : file.fileName || 'file';
  const body: Record<string, unknown> = {
    projectId: args.projectId,
    fileName,
    size: file.size,
    ...parentPayload(args)
  };
  if (hasText(args.title)) body.title = args.title;
  const mimeType = hasText(args.mimeType) ? String(args.mimeType) : file.mimeType;
  if (mimeType) body.mimeType = mimeType;
  if (hasText(args.partition)) body.partition = args.partition;
  if (args.metadata != null && args.metadata !== '') body.metadata = args.metadata;

  const created = await api.post('/api/documents/upload-sessions', body);
  const session = readSession(created.data?.data);
  if (mode === 'too_large') {
    if (session?.sessionId) {
      await api.delete(`/api/documents/upload-sessions/${session.sessionId}`).catch(() => undefined);
    }
    throw new Error('文件超过大小限制（最大 1024MB）');
  }
  if (!session) throw new Error('上传会话无效');

  try {
    const received = new Set(session.receivedIndexes || []);
    for (let index = 0; index < session.chunkCount; index += 1) {
      if (received.has(index)) continue;
      const start = index * session.chunkSize;
      const end = Math.min(start + session.chunkSize, file.size);
      const bytes = await file.read(start, end);
      let sent = false;
      let lastError: unknown;
      for (let attempt = 1; attempt <= CHUNK_ATTEMPTS && !sent; attempt += 1) {
        try {
          const response = await api.put(
            `/api/documents/upload-sessions/${session.sessionId}/chunks/${index}`,
            bytes,
            chunkConfig()
          );
          const updated = readSession(response.data?.data);
          if (updated) {
            session.chunkSize = updated.chunkSize;
            session.chunkCount = updated.chunkCount;
            session.receivedIndexes = updated.receivedIndexes;
          }
          sent = true;
        } catch (error) {
          lastError = error;
        }
      }
      if (!sent) throw lastError ?? new Error('上传分片失败');
    }

    const completed = await api.post(`/api/documents/upload-sessions/${session.sessionId}/complete`);
    return completed.data;
  } catch (error) {
    await api.delete(`/api/documents/upload-sessions/${session.sessionId}`).catch(() => undefined);
    throw error;
  }
}

function readSession(data: unknown): {
  sessionId: string;
  chunkSize: number;
  chunkCount: number;
  receivedIndexes: number[];
} | null {
  const row = data as {
    sessionId?: unknown;
    chunkSize?: unknown;
    chunkCount?: unknown;
    receivedIndexes?: unknown;
  } | null;
  if (!row || typeof row.sessionId !== 'string' || !row.sessionId) return null;
  if (!Number.isSafeInteger(row.chunkSize) || !Number.isSafeInteger(row.chunkCount)) return null;
  const receivedIndexes = Array.isArray(row.receivedIndexes)
    ? row.receivedIndexes.filter((item): item is number => Number.isSafeInteger(item))
    : [];
  return {
    sessionId: row.sessionId,
    chunkSize: row.chunkSize as number,
    chunkCount: row.chunkCount as number,
    receivedIndexes
  };
}

function multipartConfig(): AxiosRequestConfig {
  return {
    // 清掉实例默认的 application/json，让 FormData 自己带 boundary。
    headers: { 'Content-Type': undefined },
    maxBodyLength: Infinity,
    maxContentLength: Infinity
  };
}

function chunkConfig(): AxiosRequestConfig {
  return {
    headers: { 'Content-Type': 'application/octet-stream' },
    transformRequest: [(data) => data],
    maxBodyLength: Infinity,
    maxContentLength: Infinity
  };
}

function stringifyMetadata(metadata: unknown): string {
  if (typeof metadata === 'string') return metadata;
  return JSON.stringify(metadata);
}

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}
