/**
 * 把同步引擎接到现有桌面端：本地根路径、library 上传下载接口，以及可选的 sync-tree。
 * 冲突 API 由 localSyncEngine 导出，供前端弹窗绑定，这里不实现冲突 UI。
 */
import axios from 'axios';
import type { ProjectFolder, Requirement, TeamConnection } from '@gteam/shared';
import { createApiClient } from '../store';
import { buildSyncTreeRelativePath, formatLocalFsError } from './localSyncUi';
import {
  fetchDocumentBytes,
  type LibraryParent,
  uploadLibraryFile,
  uploadLibrarySession,
  usesUploadSession
} from './libraryFiles';
import { replaceBinaryDocument } from './localSyncReplace';
import {
  documentRelativePath,
  folderRelativePath,
  getStoredManifest,
  isReservedVirtualDirectory,
  isSkippedName,
  localPathFor,
  manifestRelativePath,
  normalizeRelative,
  parseManifest,
  planSyncActions,
  runSyncPlan,
  setStoredManifest,
  type SyncIo,
  type SyncLocalNode,
  type SyncManifest,
  type SyncRemoteNode,
  type SyncRunResult,
  resolveSyncConflict,
  type SyncConflictChoice
} from './localSyncEngine';

export type RuntimeFs = {
  exists: (path: string) => Promise<boolean>;
  mkdir: (path: string, opts?: { recursive?: boolean }) => Promise<void>;
  readDir: (path: string) => Promise<Array<{ name?: string; isDirectory: boolean }>>;
  readFile: (path: string) => Promise<Uint8Array>;
  writeFile: (path: string, data: Uint8Array) => Promise<void>;
  remove: (path: string, opts?: { recursive?: boolean }) => Promise<void>;
};

async function pluginFs(): Promise<RuntimeFs> {
  const fs = await import('@tauri-apps/plugin-fs');
  return {
    exists: (path) => fs.exists(path),
    mkdir: (path, opts) => fs.mkdir(path, opts),
    readDir: (path) => fs.readDir(path) as Promise<Array<{ name?: string; isDirectory: boolean }>>,
    readFile: async (path) => {
      const bytes = await fs.readFile(path);
      return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    },
    writeFile: async (path, data) => {
      await fs.writeFile(path, data);
    },
    remove: (path, opts) => fs.remove(path, opts)
  };
}

async function hashBytes(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
}

async function loadManifest(fs: RuntimeFs, root: string, projectId: string, projectName: string): Promise<SyncManifest> {
  const fallback = { version: 1 as const, projectId, projectName, root, items: {} };
  const relative = manifestRelativePath(projectId);
  const path = localPathFor(root, relative);
  if (!(await fs.exists(path))) {
    const stored = getStoredManifest(projectId);
    return stored ? { ...stored, root, projectName } : fallback;
  }
  const raw = new TextDecoder().decode(await fs.readFile(path));
  const parsed = parseManifest(raw, fallback);
  return { ...parsed, root, projectName, projectId };
}

async function saveManifest(fs: RuntimeFs, manifest: SyncManifest) {
  const relative = manifestRelativePath(manifest.projectId);
  const parent = `.gteam/sync`;
  await fs.mkdir(localPathFor(manifest.root, parent), { recursive: true }).catch(() => undefined);
  await fs.writeFile(localPathFor(manifest.root, relative), new TextEncoder().encode(JSON.stringify(manifest, null, 2)));
  setStoredManifest(manifest);
}

/** 扫描本地同步树。读目录或读文件失败时抛错，不能当成「本地没有文件」。 */
export async function walkLocal(fs: RuntimeFs, root: string, relative: string): Promise<SyncLocalNode[]> {
  const path = relative ? localPathFor(root, relative) : root;
  let entries: Array<{ name?: string; isDirectory: boolean }>;
  try {
    entries = await fs.readDir(path);
  } catch (err) {
    throw new Error(formatLocalFsError(err, path, '读取'));
  }
  const nodes: SyncLocalNode[] = [];
  for (const entry of entries) {
    if (!entry.name || isSkippedName(entry.name)) continue;
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory) {
      nodes.push({ relativePath: normalizeRelative(child), name: entry.name, kind: 'folder' });
      nodes.push(...await walkLocal(fs, root, child));
    } else {
      const filePath = localPathFor(root, child);
      let bytes: Uint8Array;
      try {
        bytes = await fs.readFile(filePath);
      } catch (err) {
        throw new Error(formatLocalFsError(err, filePath, '读取'));
      }
      nodes.push({
        relativePath: normalizeRelative(child),
        name: entry.name,
        kind: 'file',
        size: bytes.byteLength,
        checksum: await hashBytes(bytes)
      });
    }
  }
  return nodes;
}

/** 把一轮同步的 result.errors 说成界面文案；没有错误时返回 null。 */
export function formatSyncRunErrors(errors: string[]): string | null {
  const messages = errors.map((item) => item.trim()).filter(Boolean);
  if (messages.length === 0) return null;
  return `同步失败：${messages.join('；')}`;
}

type SyncTreeNode = {
  id: string;
  parent?: string | null;
  name: string;
  updatedAt?: string | null;
  size?: number | null;
  checksum?: string | null;
  kind?: string | null;
  type?: string | null;
  parentType?: string | null;
  parentId?: string | null;
  stage?: string | null;
};

function nodesFromSyncTree(
  projectName: string,
  rows: SyncTreeNode[],
  requirements: Requirement[] = []
): SyncRemoteNode[] | null {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const byId = new Map(rows.map((row) => [row.id, row]));
  const nodes: SyncRemoteNode[] = [];
  for (const row of rows) {
    const ancestors: SyncTreeNode[] = [];
    const seen = new Set<string>();
    let current: SyncTreeNode | undefined = row;
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      ancestors.unshift(current);
      const ancestorId: string | null = current.parent ?? current.parentId ?? null;
      current = ancestorId ? byId.get(ancestorId) : undefined;
    }
    const relativePath = buildSyncTreeRelativePath(projectName, ancestors, requirements);
    const kindRaw = row.kind || row.type;
    const isFolder = kindRaw === 'folder' || (kindRaw !== 'file' && kindRaw !== 'text' && row.size == null && !row.checksum && rows.some((item) => (item.parent ?? item.parentId) === row.id));
    nodes.push({
      id: row.id,
      kind: isFolder ? 'folder' : kindRaw === 'text' ? 'text' : 'file',
      name: row.name,
      relativePath,
      uiId: isFolder ? `folder-${row.id}` : `library-${row.id}`,
      parentType: row.parentType,
      parentId: row.parentId ?? row.parent ?? null,
      stage: row.stage,
      updatedAt: row.updatedAt ?? null,
      size: row.size ?? null,
      checksum: row.checksum ?? null
    });
  }
  return nodes;
}

function nodesFromLists(
  projectName: string,
  folders: ProjectFolder[],
  requirements: Requirement[],
  documents: Array<{
    id: string;
    title: string;
    kind?: string | null;
    fileName?: string | null;
    parentType?: string | null;
    parentId?: string | null;
    stage?: string | null;
    updatedAt?: string | null;
    size?: number | null;
    checksum?: string | null;
  }>
): SyncRemoteNode[] {
  const folderInfos = folders.map((folder) => ({
    id: folder.id,
    name: folder.name,
    parentType: folder.parentType,
    parentId: folder.parentId ?? null,
    stage: folder.stage
  }));
  const reqs = requirements.map((item) => ({ id: item.id, title: item.title }));
  const nodes: SyncRemoteNode[] = [];
  for (const folder of folders) {
    const relativePath = folderRelativePath({ projectName, folder, folders: folderInfos, requirements: reqs });
    nodes.push({
      id: folder.id,
      kind: 'folder',
      name: folder.name,
      relativePath,
      uiId: `folder-${folder.id}`,
      parentType: folder.parentType,
      parentId: folder.parentId,
      stage: folder.stage,
      updatedAt: folder.updatedAt ? String(folder.updatedAt) : null
    });
  }
  for (const doc of documents) {
    const relativePath = documentRelativePath({ projectName, doc, folders: folderInfos, requirements: reqs });
    nodes.push({
      id: doc.id,
      kind: doc.kind === 'text' ? 'text' : 'file',
      name: doc.kind === 'file' ? (doc.fileName || doc.title) : doc.title,
      relativePath,
      uiId: `library-${doc.id}`,
      parentType: doc.parentType,
      parentId: doc.parentId,
      stage: doc.stage,
      updatedAt: doc.updatedAt,
      size: doc.size,
      checksum: doc.checksum
    });
  }
  return nodes;
}

function parentForRelative(
  relativePath: string,
  projectName: string,
  remote: SyncRemoteNode[]
): LibraryParent {
  const parts = normalizeRelative(relativePath).split('/');
  if (parts[0] === projectName) parts.shift();
  parts.pop();
  if (parts.length === 0) return { type: 'project' };
  if (parts[0] === '全局文档') {
    if (parts.length === 1) return { type: 'global' };
    const folderPath = [projectName, ...parts].join('/');
    const folder = remote.find((node) => node.kind === 'folder' && node.relativePath === folderPath);
    if (folder) return { type: 'folder', folderId: folder.id };
    return { type: 'global' };
  }
  const folder = remote.find((item) => item.kind === 'folder' && item.relativePath === [projectName, ...parts].join('/'));
  if (folder) return { type: 'folder', folderId: folder.id };
  return { type: 'project' };
}

async function uploadNewFile(
  connection: TeamConnection,
  projectId: string,
  parent: LibraryParent,
  name: string,
  bytes: Uint8Array,
  title?: string
) {
  const file = new File([bytes as BlobPart], name);
  if (usesUploadSession(file)) {
    return uploadLibrarySession(connection, file, projectId, parent, title ? { title } : undefined);
  }
  return uploadLibraryFile(connection, file, projectId, parent, undefined, undefined, title ? { title } : undefined);
}

async function uploadBytes(
  connection: TeamConnection,
  projectId: string,
  parent: LibraryParent,
  name: string,
  bytes: Uint8Array,
  documentId: string | undefined,
  kind: 'file' | 'text' | 'folder',
  api: ReturnType<typeof createApiClient>
): Promise<{ id: string; updatedAt?: string | null; size?: number | null; checksum?: string | null }> {
  if (kind === 'text' && documentId) {
    const content = new TextDecoder().decode(bytes);
    const response = await api.put(`/api/documents/${documentId}`, { content });
    const data = response.data?.data;
    return { id: data?.id || documentId, updatedAt: data?.updatedAt, size: data?.size ?? bytes.byteLength };
  }
  // 二进制无法原地覆盖：必须先上传新文件，成功后再删旧文档。上传失败则保留原件。
  if (kind !== 'text' && documentId) {
    return replaceBinaryDocument({
      oldDocumentId: documentId,
      finalTitle: name,
      upload: (tempTitle) => uploadNewFile(connection, projectId, parent, name, bytes, tempTitle),
      deleteDocument: async (id) => {
        await api.delete(`/api/documents/${id}`);
      },
      renameDocument: async (id, title) => {
        const response = await api.put(`/api/documents/${id}`, { title });
        const data = response.data?.data;
        return {
          id: data?.id || id,
          title: data?.title || title,
          fileName: data?.fileName,
          updatedAt: data?.updatedAt,
          size: data?.size ?? bytes.byteLength
        };
      }
    });
  }
  const uploaded = await uploadNewFile(connection, projectId, parent, name, bytes);
  return {
    id: uploaded.id,
    updatedAt: uploaded.updatedAt,
    size: uploaded.size ?? bytes.byteLength
  };
}

export type ProjectSyncRequest = {
  connection: TeamConnection;
  projectId: string;
  projectName: string;
  root: string;
  folders: ProjectFolder[];
  requirements: Requirement[];
};

const running = new Set<string>();

export async function startProjectSync(request: ProjectSyncRequest): Promise<SyncRunResult> {
  if (running.has(request.projectId)) {
    const { getProjectSyncStatuses, listPendingConflicts } = await import('./localSyncEngine');
    return {
      projectId: request.projectId,
      pulled: 0,
      pushed: 0,
      conflicts: listPendingConflicts(request.projectId),
      errors: [],
      statuses: getProjectSyncStatuses(request.projectId)
    };
  }
  running.add(request.projectId);
  try {
    return await runProjectSync(request);
  } finally {
    running.delete(request.projectId);
  }
}

async function runProjectSync(request: ProjectSyncRequest): Promise<SyncRunResult> {
  const fs = await pluginFs();
  const api = createApiClient(request.connection);
  const manifest = await loadManifest(fs, request.root, request.projectId, request.projectName);

  let remote: SyncRemoteNode[] | null = null;
  try {
    const tree = await api.get(`/api/projects/${request.projectId}/sync-tree`);
    if (tree.data?.success !== false && Array.isArray(tree.data?.data)) {
      remote = nodesFromSyncTree(request.projectName, tree.data.data, request.requirements);
    }
  } catch (error) {
    if (axios.isAxiosError(error) && error.response?.status && error.response.status !== 404) {
      // 非 404 时仍回退到现有列表接口。
    }
  }
  if (!remote) {
    const docs = await api.get(`/api/documents?projectId=${encodeURIComponent(request.projectId)}`);
    const rows = Array.isArray(docs.data?.data) ? docs.data.data : [];
    remote = nodesFromLists(request.projectName, request.folders, request.requirements, rows);
  }

  // 确保引擎 root（团队目录）和项目组子目录都存在；选了根却不同步常见于目录未建或无权写入。
  try {
    await fs.mkdir(request.root, { recursive: true });
  } catch (error) {
    throw new Error(formatLocalFsError(error, request.root, '创建'));
  }
  const projectRel = request.projectName;
  if (!(await fs.exists(localPathFor(request.root, projectRel)))) {
    await fs.mkdir(localPathFor(request.root, projectRel), { recursive: true });
  }
  const local = await walkLocal(fs, request.root, projectRel);
  const actions = planSyncActions({
    projectId: request.projectId,
    projectName: request.projectName,
    root: request.root,
    remote,
    local,
    manifest,
    requirements: request.requirements
  });

  const io: SyncIo = {
    async readFile(relativePath) {
      return fs.readFile(localPathFor(request.root, relativePath));
    },
    async writeFile(relativePath, bytes) {
      const parent = normalizeRelative(relativePath).split('/').slice(0, -1).join('/');
      if (parent) await fs.mkdir(localPathFor(request.root, parent), { recursive: true });
      await fs.writeFile(localPathFor(request.root, relativePath), bytes);
    },
    async ensureDir(relativePath) {
      await fs.mkdir(localPathFor(request.root, relativePath), { recursive: true });
    },
    async remove(relativePath) {
      const path = localPathFor(request.root, relativePath);
      if (await fs.exists(path)) await fs.remove(path, { recursive: true });
    },
    hash: hashBytes,
    async download(documentId) {
      const blob = await fetchDocumentBytes(request.connection, documentId);
      const buffer = await blob.arrayBuffer();
      return new Uint8Array(buffer);
    },
    async upload(input) {
      const existing = remote?.find((node) => node.id === input.documentId);
      const kind = existing?.kind === 'text' || (input.kind === 'text') ? 'text' : 'file';
      const parent = parentForRelative(input.relativePath, request.projectName, remote || []);
      return uploadBytes(
        request.connection,
        request.projectId,
        parent,
        input.name,
        input.bytes,
        input.documentId,
        kind,
        api
      );
    },
    async createFolder(relativePath, name) {
      if (isReservedVirtualDirectory(relativePath, request.projectName, request.requirements)) {
        return { id: '' };
      }
      const parts = normalizeRelative(relativePath).split('/');
      const parentPath = parts.slice(0, -1).join('/');
      const parentNode = remote?.find((node) => node.kind === 'folder' && node.relativePath === parentPath);
      let body: Record<string, string> = { name };
      if (parentNode) {
        body = { name, parentType: 'folder', parentId: parentNode.id };
      } else if (parts[1] === '全局文档' && parts.length === 3) {
        body = { name, parentType: 'global' };
      } else {
        body = { name, parentType: 'project' };
      }
      const response = await api.post(`/api/projects/${request.projectId}/folders`, body);
      const data = response.data?.data;
      if (data?.id) {
        remote = [
          ...(remote || []),
          {
            id: data.id,
            kind: 'folder',
            name,
            relativePath,
            uiId: `folder-${data.id}`,
            parentType: data.parentType,
            parentId: data.parentId
          }
        ];
      }
      return { id: data?.id };
    }
  };

  const result = await runSyncPlan({
    projectId: request.projectId,
    projectName: request.projectName,
    root: request.root,
    actions,
    manifest,
    io
  });
  const next = getStoredManifest(request.projectId) || manifest;
  await saveManifest(fs, next);
  return result;
}

export async function resolveProjectConflict(
  conflictId: string,
  choice: SyncConflictChoice,
  request: ProjectSyncRequest
): Promise<SyncRunResult> {
  const fs = await pluginFs();
  const api = createApiClient(request.connection);
  let remote: SyncRemoteNode[] = nodesFromLists(request.projectName, request.folders, request.requirements, []);
  const io: SyncIo = {
    async readFile(relativePath) {
      return fs.readFile(localPathFor(request.root, relativePath));
    },
    async writeFile(relativePath, bytes) {
      const parent = normalizeRelative(relativePath).split('/').slice(0, -1).join('/');
      if (parent) await fs.mkdir(localPathFor(request.root, parent), { recursive: true });
      await fs.writeFile(localPathFor(request.root, relativePath), bytes);
    },
    async ensureDir(relativePath) {
      await fs.mkdir(localPathFor(request.root, relativePath), { recursive: true });
    },
    async remove(relativePath) {
      const path = localPathFor(request.root, relativePath);
      if (await fs.exists(path)) await fs.remove(path, { recursive: true });
    },
    hash: hashBytes,
    async download(documentId) {
      const blob = await fetchDocumentBytes(request.connection, documentId);
      return new Uint8Array(await blob.arrayBuffer());
    },
    async upload(input) {
      const parent = parentForRelative(input.relativePath, request.projectName, remote);
      return uploadBytes(request.connection, request.projectId, parent, input.name, input.bytes, input.documentId, input.kind, api);
    }
  };
  const result = await resolveSyncConflict(conflictId, choice, io);
  const manifest = getStoredManifest(request.projectId);
  if (manifest) await saveManifest(fs, { ...manifest, root: request.root, projectName: request.projectName });
  return result;
}

export { resolveSyncConflict, listPendingConflicts, getSyncedItemIds, getProjectSyncStatuses, subscribeSyncEngine, SYNC_CONFLICTS_EVENT, SYNC_STATUS_EVENT } from './localSyncEngine';
export type { SyncConflict, SyncConflictChoice, SyncSideInfo, SyncItemStatus, SyncRunResult } from './localSyncEngine';
