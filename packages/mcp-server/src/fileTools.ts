import { enrichFoldersWithPath, normalizePathString, resolveFolderByPath, type FolderLike } from './folderPath.js';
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
  folderPath?: string;
  parentPath?: string;
};

export type CreateFolderArgs = ParentFields & {
  projectId: string;
  name: string;
};

export type UploadFileArgs = ParentFields & {
  replaceDocumentId?: string;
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
  description:
    '在项目组中创建文件夹。parentType=global 进全局文档树；parentType=project（或省略）与项目组根并列；parentType=folder 时用 parentId 挂到已有文件夹。调用 POST /api/projects/:projectId/folders；未指定 parentType/parentId/stage 时默认放进项目组根目录下与你工作角色同名的文件夹（不存在会自动创建，角色为空或「其他/管理员」时不套用；传 useRoleFolder=false 或显式 parentType=project 可放回根目录）',
  inputProperties: {
    useRoleFolder: { type: 'boolean', description: '默认 true：未指定位置时放进与自己工作角色同名的目录；false 则放项目组根目录' },
    projectId: { type: 'string', description: '项目组 ID' },
    name: { type: 'string', description: '文件夹名称' },
    parentType: {
      type: 'string',
      enum: ['project', 'global', 'requirement', 'stage', 'folder'],
      description:
        '父级类型。global=全局文档区；project=项目组根（与需求并列，省略时默认）；folder=挂到 parentId 文件夹；requirement/stage=挂到需求或阶段'
    },
    parentId: { type: 'string', description: '父级 ID。父级为文件夹、需求或阶段时需要' },
    stage: { type: 'string', description: '父级为阶段时的阶段名称' }
  },
  required: ['projectId', 'name']
};

export const uploadFileTool = {
  name: 'upload_file',
  description:
    '把本地文件上传到项目组指定目录（图书馆文件）。未显式传 mimeType 时按扩展名推断：.md/.markdown → text/markdown，避免落成 application/octet-stream。不超过 100MB 走 POST /api/documents/upload；大于 100MB 且不超过 1GB 走分片上传会话（5MB 一片，最后一片可以更短）。通过 parentType / parentId 放到指定文件夹。写 Markdown 正文文本文档请用 write_doc；MIME 归属在本工具。；未指定 parentType/parentId/stage 时默认放进项目组根目录下与你工作角色同名的文件夹（不存在会自动创建，角色为空或「其他/管理员」时不套用；传 useRoleFolder=false 或显式 parentType=project 可放回根目录）',
  inputProperties: {
    useRoleFolder: { type: 'boolean', description: '默认 true：未指定位置时放进与自己工作角色同名的目录；false 则放项目组根目录' },
    projectId: { type: 'string', description: '项目组 ID' },
    filePath: { type: 'string', description: '本机文件路径' },
    replaceDocumentId: { type: 'string', description: '显式替代同一位置、同分区、本人上传的同名文件，保留旧版和旧链接' },
    parentType: {
      type: 'string',
      enum: ['project', 'global', 'requirement', 'stage', 'folder'],
      description: '父级类型。放到用户文件夹时为 folder'
    },
    parentId: { type: 'string', description: '父级 ID。父级为文件夹、需求或阶段时需要' },
    stage: { type: 'string', description: '父级为阶段时的阶段名称' },
    title: { type: 'string', description: '文档标题，默认使用文件名' },
    fileName: { type: 'string', description: '上传文件名，默认使用路径中的文件名' },
    mimeType: {
      type: 'string',
      description: 'MIME 类型；省略时按扩展名推断（.md/.markdown → text/markdown）。这是 upload_file 的职责，不是 write_doc'
    },
    partition: {
      type: 'string',
      enum: ['personal', 'shared', 'collaborative'],
      description: '文档分区'
    },
    metadata: { type: 'object', description: '文档元数据' }
  },
  required: ['projectId', 'filePath']
};

export type ListFoldersArgs = {
  projectId: string;
  parentType?: string;
  parentId?: string;
  stage?: string;
  path?: string;
  folderPath?: string;
};

export type MoveFolderArgs = ParentFields & {
  projectId: string;
  folderId: string;
  name?: string;
};

export const listFoldersTool = {
  name: 'list_folders',
  description:
    '列出项目组文件夹（每个目录自带完整 path 字段，如 前端/2026-12-28）。支持按 parentType/parentId/stage 或 folderPath 过滤。',
  inputProperties: {
    projectId: { type: 'string', description: '项目组 ID' },
    parentType: {
      type: 'string',
      enum: ['project', 'global', 'requirement', 'stage', 'folder'],
      description: '按父级类型过滤；省略则返回全部'
    },
    parentId: { type: 'string', description: '父级 ID' },
    stage: { type: 'string', description: '父级为阶段时的阶段名称' },
    folderPath: { type: 'string', description: '可选：按路径前缀过滤目录（如 前端/2026-12-28）' }
  },
  required: ['projectId']
};

export const moveFolderTool = {
  name: 'move_folder',
  description:
    '移动（并可重命名）文件夹到新的父级位置。parentType=global 移到全局文档区，project 移到项目组根，folder 移到另一文件夹下。调用 PATCH /api/projects/:projectId/folders/:folderId',
  inputProperties: {
    projectId: { type: 'string', description: '项目组 ID' },
    folderId: { type: 'string', description: '要移动的文件夹 ID' },
    parentType: {
      type: 'string',
      enum: ['project', 'global', 'requirement', 'stage', 'folder'],
      description: '新的父级类型'
    },
    parentId: { type: 'string', description: '新父级 ID。父级为文件夹、需求或阶段时需要' },
    stage: { type: 'string', description: '父级为阶段时的阶段名称' },
    name: { type: 'string', description: '可选，同时重命名' }
  },
  required: ['projectId', 'folderId', 'parentType']
};

/** 未显式传 mimeType 时按扩展名推断，避免 .md 落成 application/octet-stream。 */
export function guessUploadMimeType(fileName: string, explicit?: string): string | undefined {
  if (hasText(explicit)) return String(explicit);
  const base = fileName.replace(/^.*[\\/]/, '').toLowerCase();
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return undefined;
  const ext = base.slice(dot + 1);
  const map: Record<string, string> = {
    md: 'text/markdown',
    markdown: 'text/markdown',
    txt: 'text/plain',
    csv: 'text/csv',
    json: 'application/json',
    sql: 'text/plain',
    log: 'text/plain',
    ini: 'text/plain',
    yaml: 'text/plain',
    yml: 'text/plain',
    toml: 'text/plain',
    html: 'text/html',
    htm: 'text/html',
    css: 'text/css',
    xml: 'application/xml',
    pdf: 'application/pdf',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    zip: 'application/zip'
  };
  return map[ext];
}

export async function listFolders(api: AxiosInstance, args: ListFoldersArgs) {
  if (!hasText(args.projectId)) throw new Error('缺少必要字段');
  const params = new URLSearchParams();
  if (hasText(args.parentType)) params.set('parentType', String(args.parentType));
  if (hasText(args.parentId)) params.set('parentId', String(args.parentId));
  if (hasText(args.stage)) params.set('stage', String(args.stage));
  const pathFilter = hasText(args.folderPath) ? normalizePathString(args.folderPath) : hasText(args.path) ? normalizePathString(args.path) : '';
  if (pathFilter) params.set('path', pathFilter);
  const query = params.toString();
  const response = await api.get(
    `/api/projects/${args.projectId}/folders${query ? `?${query}` : ''}`
  );
  const body = response.data;
  if (body && Array.isArray(body.data)) {
    let enriched = enrichFoldersWithPath(body.data as FolderLike[]);
    if (pathFilter) {
      const wanted = pathFilter.toLowerCase();
      enriched = enriched.filter((f) => f.path.toLowerCase() === wanted || f.path.toLowerCase().startsWith(`${wanted}/`));
    }
    return { ...body, data: enriched };
  }
  return body;
}

export async function moveFolder(api: AxiosInstance, args: MoveFolderArgs) {
  if (!hasText(args.projectId) || !hasText(args.folderId)) {
    throw new Error('缺少必要字段');
  }
  const parent = await resolveParentWithPath(api, args.projectId, args);
  if (!parent.parentType) {
    throw new Error('缺少必要字段');
  }
  const body: Record<string, string> = {
    ...parent
  };
  if (hasText(args.name)) body.name = String(args.name);
  const response = await api.patch(
    `/api/projects/${args.projectId}/folders/${args.folderId}`,
    body
  );
  return response.data;
}

async function resolveParentWithPath(api: AxiosInstance, projectId: string, args: ParentFields): Promise<Record<string, string>> {
  const pathArg = hasText(args.parentPath) ? args.parentPath : hasText(args.folderPath) ? args.folderPath : '';
  if (pathArg && !hasText(args.parentId)) {
    const normalized = normalizePathString(pathArg);
    if (normalized === '全局') return { parentType: 'global' };
    const folder = await resolveFolderByPath(api, projectId, normalized);
    return { parentType: 'folder', parentId: folder.id };
  }
  return parentPayload(args);
}

export async function createFolder(api: AxiosInstance, args: CreateFolderArgs) {
  if (!hasText(args.projectId) || args.name == null) {
    throw new Error('缺少必要字段');
  }
  const parent = await resolveParentWithPath(api, args.projectId, args);
  const response = await api.post(`/api/projects/${args.projectId}/folders`, {
    name: args.name,
    ...parent
  });
  return response.data;
}

export async function uploadFile(
  api: AxiosInstance,
  args: UploadFileArgs,
  options?: { file?: LocalUploadFile }
) {
  if (!hasText(args.projectId)) throw new Error('缺少必要字段');
  const resolvedParent = await resolveParentWithPath(api, args.projectId, args);
  const nextArgs: UploadFileArgs = { ...args, ...resolvedParent };
  const file = options?.file ?? (await openLocalUpload(nextArgs));
  try {
    const mode = uploadMode(file.size);
    if (mode === 'direct' || mode === 'empty') {
      return await uploadDirect(api, nextArgs, file);
    }
    return await uploadSession(api, nextArgs, file, mode);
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
    mimeType: guessUploadMimeType(
      hasText(args.fileName) ? String(args.fileName) : path.basename(filePath) || 'file',
      hasText(args.mimeType) ? String(args.mimeType) : undefined
    ),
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
  const mimeType = guessUploadMimeType(fileName, hasText(args.mimeType) ? String(args.mimeType) : file.mimeType);
  form.append('file', new File([bytes], fileName, mimeType ? { type: mimeType } : undefined));
  form.append('projectId', args.projectId);
  form.append('filename', fileName);
  form.append('fileName', fileName);
  if (args.replaceDocumentId) form.append('replaceDocumentId', args.replaceDocumentId);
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
  if (args.replaceDocumentId) body.replaceDocumentId = args.replaceDocumentId;
  const mimeType = guessUploadMimeType(fileName, hasText(args.mimeType) ? String(args.mimeType) : file.mimeType);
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

export type RepairDocumentMimesArgs = {
  projectId: string;
};

export const repairDocumentMimesTool = {
  name: 'repair_document_mimes',
  description:
    '校正项目组图书馆中已入库、MIME 仍为 application/octet-stream 的文件：按扩展名把 .md/.markdown 等改成正确类型（如 text/markdown）。调用 POST /api/documents/repair-mimes。成员可执行；不改文件字节。',
  inputProperties: {
    projectId: { type: 'string', description: '项目组 ID' }
  },
  required: ['projectId'] as string[]
};

export async function repairDocumentMimes(api: AxiosInstance, args: RepairDocumentMimesArgs) {
  if (!hasText(args.projectId)) throw new Error('缺少必要字段');
  const response = await api.post('/api/documents/repair-mimes', { projectId: args.projectId });
  return response.data;
}

