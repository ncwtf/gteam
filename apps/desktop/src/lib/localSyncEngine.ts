/**
 * 项目组本地双向同步引擎。
 *
 * 前端可绑定的名称：
 * - 类型：SyncConflict、SyncSideInfo、SyncConflictChoice（'local' | 'server' | 'skip'）、
 *   SyncItemStatus、SyncRunResult、SyncEngineEvent
 * - 函数：planSyncActions、runSyncPlan、resolveSyncConflict、listPendingConflicts、
 *   getProjectSyncStatuses、getSyncedItemIds、subscribeSyncEngine、clearSyncEngineState
 * - 事件：SYNC_CONFLICTS_EVENT = 'gteam-sync-conflicts'
 *         SYNC_STATUS_EVENT = 'gteam-sync-status'
 *
 * 内容冲突时引擎会暂停该项并放入 listPendingConflicts，不会自动覆盖任何一侧。
 * 等 UI 调用 resolveSyncConflict(conflictId, 'local' | 'server' | 'skip') 后再继续该项。
 * 不要在此模块里做冲突弹窗。
 */

import { joinLocalPath, legacyPathWithoutVirtualPrefix, pathSeparator, relativeSyncSegments, reservedVirtualDirectoryPaths, type FolderPathInfo, type VirtualPathRequirement } from './localSyncUi';

export const SYNC_CONFLICTS_EVENT = 'gteam-sync-conflicts';
export const SYNC_STATUS_EVENT = 'gteam-sync-status';

export type SyncConflictChoice = 'local' | 'server' | 'skip';

export type SyncSideInfo = {
  path: string;
  documentId?: string | null;
  folderId?: string | null;
  name: string;
  updatedAt?: string | null;
  size?: number | null;
  checksum?: string | null;
};

export type SyncConflictReason =
  | 'both-changed'
  | 'content-mismatch'
  | 'local-missing-server-present'
  | 'server-missing-local-present';

export type SyncConflict = {
  id: string;
  projectId: string;
  relativePath: string;
  local: SyncSideInfo;
  server: SyncSideInfo;
  reason: SyncConflictReason;
};

export type SyncItemState = 'synced' | 'pending-pull' | 'pending-push' | 'conflict' | 'error';

export type SyncItemStatus = {
  id: string;
  documentId?: string;
  folderId?: string;
  relativePath: string;
  localPath: string;
  state: SyncItemState;
};

export type SyncManifestItem = {
  documentId?: string;
  folderId?: string;
  kind: 'file' | 'folder';
  serverUpdatedAt?: string | null;
  serverSize?: number | null;
  serverChecksum?: string | null;
  localChecksum?: string | null;
  localSize?: number | null;
};

export type SyncManifest = {
  version: 1;
  projectId: string;
  projectName: string;
  root: string;
  items: Record<string, SyncManifestItem>;
};

export type SyncRemoteNode = {
  id: string;
  kind: 'file' | 'folder' | 'text';
  name: string;
  relativePath: string;
  uiId: string;
  parentType?: string | null;
  parentId?: string | null;
  stage?: string | null;
  updatedAt?: string | null;
  size?: number | null;
  checksum?: string | null;
};

export type SyncLocalNode = {
  relativePath: string;
  name: string;
  kind: 'file' | 'folder';
  size?: number | null;
  checksum?: string | null;
  updatedAt?: string | null;
};

export type SyncAction =
  | { type: 'pull'; relativePath: string; node: SyncRemoteNode }
  | { type: 'push'; relativePath: string; local: SyncLocalNode; documentId?: string; remote?: SyncRemoteNode }
  | { type: 'mkdir-local'; relativePath: string; node: SyncRemoteNode }
  | { type: 'mkdir-server'; relativePath: string; local: SyncLocalNode }
  | { type: 'inspect'; relativePath: string; node: SyncRemoteNode; local: SyncLocalNode }
  | { type: 'move-local'; fromPath: string; relativePath: string; node: SyncRemoteNode; local: SyncLocalNode }
  | { type: 'remove-local-if-empty'; relativePath: string }
  | { type: 'conflict'; conflict: SyncConflict }
  | { type: 'synced'; relativePath: string; uiId: string; documentId?: string; folderId?: string };

export type SyncRunResult = {
  projectId: string;
  pulled: number;
  pushed: number;
  conflicts: SyncConflict[];
  errors: string[];
  statuses: SyncItemStatus[];
};

export type SyncEngineEvent =
  | { type: 'conflicts'; projectId: string; conflicts: SyncConflict[] }
  | { type: 'status'; projectId: string; statuses: SyncItemStatus[]; syncedIds: string[] };

export type SyncIo = {
  readFile(relativePath: string): Promise<Uint8Array>;
  writeFile(relativePath: string, bytes: Uint8Array): Promise<void>;
  ensureDir(relativePath: string): Promise<void>;
  remove(relativePath: string): Promise<void>;
  removeDirIfEmpty?(relativePath: string): Promise<void>;
  hash?(bytes: Uint8Array): Promise<string>;
  download(documentId: string): Promise<Uint8Array>;
  upload(input: {
    relativePath: string;
    name: string;
    bytes: Uint8Array;
    documentId?: string;
    kind: 'file' | 'text' | 'folder';
  }): Promise<{ id: string; updatedAt?: string | null; size?: number | null; checksum?: string | null }>;
  createFolder?(relativePath: string, name: string): Promise<{ id: string }>;
};

const SKIP_NAMES = new Set(['.gteam', '.git', 'node_modules', '.DS_Store', 'Thumbs.db']);

type Listener = (event: SyncEngineEvent) => void;

const listeners = new Set<Listener>();
const pendingConflicts = new Map<string, SyncConflict>();
const statusesByProject = new Map<string, SyncItemStatus[]>();
const manifests = new Map<string, SyncManifest>();

export function subscribeSyncEngine(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function emit(event: SyncEngineEvent) {
  for (const listener of listeners) listener(event);
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    const name = event.type === 'conflicts' ? SYNC_CONFLICTS_EVENT : SYNC_STATUS_EVENT;
    window.dispatchEvent(new CustomEvent(name, { detail: event }));
  }
}

export function clearSyncEngineState(projectId?: string) {
  if (projectId) {
    for (const [id, conflict] of [...pendingConflicts.entries()]) {
      if (conflict.projectId === projectId) pendingConflicts.delete(id);
    }
    statusesByProject.delete(projectId);
    manifests.delete(projectId);
    return;
  }
  pendingConflicts.clear();
  statusesByProject.clear();
  manifests.clear();
}

export function listPendingConflicts(projectId?: string): SyncConflict[] {
  const all = [...pendingConflicts.values()];
  return projectId ? all.filter((item) => item.projectId === projectId) : all;
}

export function getProjectSyncStatuses(projectId: string): SyncItemStatus[] {
  return statusesByProject.get(projectId) || [];
}

export function getSyncedItemIds(projectId: string): string[] {
  return getProjectSyncStatuses(projectId)
    .filter((item) => item.state === 'synced')
    .map((item) => item.id);
}

export function conflictId(projectId: string, relativePath: string): string {
  return `${projectId}:${normalizeRelative(relativePath)}`;
}

export function normalizeRelative(relativePath: string): string {
  return relativePath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
}

export type { VirtualPathRequirement };

export function isReservedVirtualDirectory(
  relativePath: string,
  projectName: string,
  requirements: VirtualPathRequirement[] = []
): boolean {
  const path = normalizeRelative(relativePath);
  return reservedVirtualDirectoryPaths(projectName, requirements).some((item) => normalizeRelative(item) === path);
}


export function isSkippedName(name: string): boolean {
  return SKIP_NAMES.has(name);
}

export function assertInsideRoot(root: string, target: string): string {
  const norm = (value: string) => value.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
  const from = norm(root);
  const to = norm(target);
  if (!from || (to !== from && !to.startsWith(from + '/'))) {
    throw new Error('同步路径超出了设置的本地根目录');
  }
  return target;
}

export function manifestRelativePath(projectId: string): string {
  return `.gteam/sync/${projectId}.json`;
}

export function emptyManifest(projectId: string, projectName: string, root: string): SyncManifest {
  return { version: 1, projectId, projectName, root, items: {} };
}

export function localPathFor(root: string, relativePath: string): string {
  const parts = normalizeRelative(relativePath).split('/').filter(Boolean);
  const path = joinLocalPath(root, ...parts);
  assertInsideRoot(root, path);
  return path;
}

function sideFromRemote(root: string, node: SyncRemoteNode): SyncSideInfo {
  return {
    path: localPathFor(root, node.relativePath),
    documentId: node.kind === 'folder' ? null : node.id,
    folderId: node.kind === 'folder' ? node.id : null,
    name: node.name,
    updatedAt: node.updatedAt ?? null,
    size: node.size ?? null,
    checksum: node.checksum ?? null
  };
}

function sideFromLocal(root: string, local: SyncLocalNode, documentId?: string, folderId?: string): SyncSideInfo {
  return {
    path: localPathFor(root, local.relativePath),
    documentId: documentId ?? null,
    folderId: folderId ?? null,
    name: local.name,
    updatedAt: local.updatedAt ?? null,
    size: local.size ?? null,
    checksum: local.checksum ?? null
  };
}

function emptySide(root: string, relativePath: string, name: string): SyncSideInfo {
  return {
    path: localPathFor(root, relativePath),
    documentId: null,
    folderId: null,
    name,
    updatedAt: null,
    size: null,
    checksum: null
  };
}

function serverChanged(item: SyncManifestItem | undefined, node: SyncRemoteNode): boolean {
  if (!item) return true;
  if (node.checksum && item.serverChecksum) return node.checksum !== item.serverChecksum;
  if (node.updatedAt && item.serverUpdatedAt) return node.updatedAt !== item.serverUpdatedAt;
  if (node.size != null && item.serverSize != null) return node.size !== item.serverSize;
  return false;
}

function localChanged(item: SyncManifestItem | undefined, local: SyncLocalNode): boolean {
  if (!item) return true;
  if (local.checksum && item.localChecksum) return local.checksum !== item.localChecksum;
  if (local.size != null && item.localSize != null) return local.size !== item.localSize;
  return item.localChecksum == null && item.localSize == null;
}

function shouldRelocateLegacy(
  remote: SyncRemoteNode,
  local: SyncLocalNode,
  fromPath: string,
  remoteByPath: Map<string, SyncRemoteNode>,
  manifest: SyncManifest
): boolean {
  if (remoteByPath.has(fromPath)) return false;
  if ((remote.kind === 'folder') !== (local.kind === 'folder')) return false;
  if (remote.kind === 'folder') return true;
  const item = manifest.items[fromPath];
  if (item?.documentId && item.documentId === remote.id) return true;
  if (item?.documentId && item.documentId !== remote.id) return false;
  if (remote.checksum && local.checksum && remote.checksum === local.checksum) return true;
  if (remote.size === 0 && local.size === 0) return true;
  return false;
}

export function planSyncActions(input: {
  projectId: string;
  projectName: string;
  root: string;
  remote: SyncRemoteNode[];
  local: SyncLocalNode[];
  manifest?: SyncManifest | null;
  requirements?: VirtualPathRequirement[];
}): SyncAction[] {
  const sourceManifest = input.manifest && input.manifest.projectId === input.projectId
    ? input.manifest
    : emptyManifest(input.projectId, input.projectName, input.root);
  const manifest: SyncManifest = { ...sourceManifest, items: { ...sourceManifest.items } };
  const remoteByPath = new Map(input.remote.map((node) => [normalizeRelative(node.relativePath), node]));
  const localByPath = new Map(input.local.map((node) => [normalizeRelative(node.relativePath), node]));
  const requirements = input.requirements || [];
  const moveActions: Extract<SyncAction, { type: 'move-local' }>[] = [];
  const cleanupSet = new Set<string>();
  const projectRoot = normalizeRelative(input.projectName);

  for (const remote of input.remote) {
    if (remote.kind === 'folder') continue;
    const toPath = normalizeRelative(remote.relativePath);
    if (localByPath.has(toPath)) continue;
    const fromPath = legacyPathWithoutVirtualPrefix(toPath, input.projectName, requirements);
    if (!fromPath) continue;
    const local = localByPath.get(fromPath);
    if (!local || local.kind === 'folder') continue;
    if (!shouldRelocateLegacy(remote, local, fromPath, remoteByPath, manifest)) continue;
    localByPath.delete(fromPath);
    localByPath.set(toPath, { ...local, relativePath: toPath });
    if (manifest.items[fromPath]) {
      manifest.items[toPath] = manifest.items[fromPath];
      delete manifest.items[fromPath];
    }
    moveActions.push({ type: 'move-local', fromPath, relativePath: toPath, node: remote, local });
    let parent = parentRelative(fromPath);
    while (parent && parent !== projectRoot) {
      cleanupSet.add(parent);
      parent = parentRelative(parent);
    }
  }

  for (const remote of input.remote) {
    if (remote.kind !== 'folder') continue;
    const toPath = normalizeRelative(remote.relativePath);
    const fromPath = legacyPathWithoutVirtualPrefix(toPath, input.projectName, requirements);
    if (!fromPath || remoteByPath.has(fromPath)) continue;
    const local = localByPath.get(fromPath);
    if (local?.kind === 'folder') cleanupSet.add(fromPath);
  }

  const cleanupActions: Extract<SyncAction, { type: 'remove-local-if-empty' }>[] = [...cleanupSet]
    .sort((a, b) => b.split('/').length - a.split('/').length || b.localeCompare(a))
    .map((relativePath) => {
      const local = localByPath.get(relativePath);
      if (local?.kind === 'folder' && !remoteByPath.has(relativePath)) {
        localByPath.delete(relativePath);
        if (manifest.items[relativePath] && !manifest.items[relativePath].documentId) {
          delete manifest.items[relativePath];
        }
      }
      return { type: 'remove-local-if-empty' as const, relativePath };
    });

  const paths = new Set([...remoteByPath.keys(), ...localByPath.keys(), ...Object.keys(manifest.items)]);
  const actions: SyncAction[] = [];

  const sorted = [...paths].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  for (const relativePath of sorted) {
    const remote = remoteByPath.get(relativePath);
    const local = localByPath.get(relativePath);
    const item = manifest.items[relativePath];
    if (remote?.kind === 'folder' || local?.kind === 'folder') {
      if (remote && !local) {
        actions.push({ type: 'mkdir-local', relativePath, node: remote });
      } else if (local && !remote && !item) {
        if (isReservedVirtualDirectory(relativePath, input.projectName, input.requirements)) {
          continue;
        }
        actions.push({ type: 'mkdir-server', relativePath, local });
      } else if (remote && local) {
        actions.push({
          type: 'synced',
          relativePath,
          uiId: remote.uiId,
          folderId: remote.id
        });
      }
      continue;
    }

    if (remote && !local) {
      if (item?.localChecksum || item?.localSize != null) {
        actions.push({
          type: 'conflict',
          conflict: {
            id: conflictId(input.projectId, relativePath),
            projectId: input.projectId,
            relativePath,
            local: emptySide(input.root, relativePath, remote.name),
            server: sideFromRemote(input.root, remote),
            reason: 'local-missing-server-present'
          }
        });
      } else {
        actions.push({ type: 'pull', relativePath, node: remote });
      }
      continue;
    }

    if (local && !remote) {
      if (item?.documentId || item?.serverUpdatedAt) {
        actions.push({
          type: 'conflict',
          conflict: {
            id: conflictId(input.projectId, relativePath),
            projectId: input.projectId,
            relativePath,
            local: sideFromLocal(input.root, local, item.documentId),
            server: emptySide(input.root, relativePath, local.name),
            reason: 'server-missing-local-present'
          }
        });
      } else {
        actions.push({ type: 'push', relativePath, local, documentId: item?.documentId });
      }
      continue;
    }

    if (!remote || !local) continue;

    const remoteDirty = serverChanged(item, remote);
    const localDirty = localChanged(item, local);
    if (!item) {
      if (remote.checksum && local.checksum && remote.checksum === local.checksum) {
        actions.push({ type: 'synced', relativePath, uiId: remote.uiId, documentId: remote.id });
      } else if (
        remote.checksum && local.checksum && remote.checksum !== local.checksum
      ) {
        actions.push({
          type: 'conflict',
          conflict: {
            id: conflictId(input.projectId, relativePath),
            projectId: input.projectId,
            relativePath,
            local: sideFromLocal(input.root, local, remote.id),
            server: sideFromRemote(input.root, remote),
            reason: 'content-mismatch'
          }
        });
      } else {
        actions.push({ type: 'inspect', relativePath, node: remote, local });
      }
      continue;
    }
    if (!remoteDirty && !localDirty) {
      actions.push({ type: 'synced', relativePath, uiId: remote.uiId, documentId: remote.id });
    } else if (remoteDirty && !localDirty) {
      actions.push({ type: 'pull', relativePath, node: remote });
    } else if (!remoteDirty && localDirty) {
      actions.push({ type: 'push', relativePath, local, documentId: remote.id, remote });
    } else {
      actions.push({
        type: 'conflict',
        conflict: {
          id: conflictId(input.projectId, relativePath),
          projectId: input.projectId,
          relativePath,
          local: sideFromLocal(input.root, local, remote.id),
          server: sideFromRemote(input.root, remote),
          reason: 'both-changed'
        }
      });
    }
  }

  const mkdirs = actions.filter((action) => action.type === 'mkdir-local');
  const rest = actions.filter((action) => action.type !== 'mkdir-local');
  return [...mkdirs, ...moveActions, ...rest, ...cleanupActions];
}

export async function hashBytes(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
}

function rememberConflict(conflict: SyncConflict) {
  pendingConflicts.set(conflict.id, conflict);
}

function statusesFromResult(projectId: string, root: string, statuses: SyncItemStatus[]) {
  statusesByProject.set(projectId, statuses);
  emit({ type: 'status', projectId, statuses, syncedIds: statuses.filter((item) => item.state === 'synced').map((item) => item.id) });
  const conflicts = listPendingConflicts(projectId);
  emit({ type: 'conflicts', projectId, conflicts });
  void root;
}

function upsertStatus(statuses: SyncItemStatus[], next: SyncItemStatus) {
  const index = statuses.findIndex((item) => item.relativePath === next.relativePath || item.id === next.id);
  if (index >= 0) statuses[index] = next;
  else statuses.push(next);
}

export async function runSyncPlan(input: {
  projectId: string;
  projectName: string;
  root: string;
  actions: SyncAction[];
  manifest?: SyncManifest | null;
  io: SyncIo;
}): Promise<SyncRunResult> {
  const manifest = input.manifest
    ? { ...input.manifest, items: { ...input.manifest.items }, root: input.root, projectName: input.projectName }
    : emptyManifest(input.projectId, input.projectName, input.root);
  const statuses: SyncItemStatus[] = getProjectSyncStatuses(input.projectId).slice();
  const errors: string[] = [];
  let pulled = 0;
  let pushed = 0;
  const hash = input.io.hash || hashBytes;

  const mark = (partial: SyncItemStatus) => {
    upsertStatus(statuses, {
      ...partial,
      localPath: localPathFor(input.root, partial.relativePath)
    });
  };

  for (const action of input.actions) {
    try {
      if (action.type === 'synced') {
        mark({
          id: action.uiId,
          documentId: action.documentId,
          folderId: action.folderId,
          relativePath: action.relativePath,
          localPath: '',
          state: 'synced'
        });
        continue;
      }
      if (action.type === 'conflict') {
        rememberConflict(action.conflict);
        mark({
          id: action.conflict.server.documentId
            ? `library-${action.conflict.server.documentId}`
            : action.conflict.server.folderId
              ? `folder-${action.conflict.server.folderId}`
              : action.conflict.id,
          documentId: action.conflict.server.documentId || action.conflict.local.documentId || undefined,
          relativePath: action.conflict.relativePath,
          localPath: '',
          state: 'conflict'
        });
        continue;
      }
      if (action.type === 'mkdir-local') {
        await input.io.ensureDir(action.relativePath);
        pulled += 1;
        manifest.items[action.relativePath] = { kind: 'folder', folderId: action.node.id };
        mark({
          id: action.node.uiId,
          folderId: action.node.id,
          relativePath: action.relativePath,
          localPath: '',
          state: 'synced'
        });
        continue;
      }
      if (action.type === 'mkdir-server') {
        const created = await input.io.createFolder?.(action.relativePath, action.local.name);
        pushed += 1;
        manifest.items[action.relativePath] = { kind: 'folder', folderId: created?.id };
        mark({
          id: created?.id ? `folder-${created.id}` : action.relativePath,
          folderId: created?.id,
          relativePath: action.relativePath,
          localPath: '',
          state: 'synced'
        });
        continue;
      }
      if (action.type === 'inspect') {
        const localBytes = await input.io.readFile(action.relativePath);
        const serverBytes = await input.io.download(action.node.id);
        const localHash = await hash(localBytes);
        const serverHash = action.node.checksum || await hash(serverBytes);
        if (localHash === serverHash) {
          manifest.items[action.relativePath] = {
            kind: 'file',
            documentId: action.node.id,
            serverUpdatedAt: action.node.updatedAt,
            serverSize: action.node.size ?? serverBytes.byteLength,
            serverChecksum: serverHash,
            localChecksum: localHash,
            localSize: localBytes.byteLength
          };
          mark({
            id: action.node.uiId,
            documentId: action.node.id,
            relativePath: action.relativePath,
            localPath: '',
            state: 'synced'
          });
        } else {
          const conflict: SyncConflict = {
            id: conflictId(input.projectId, action.relativePath),
            projectId: input.projectId,
            relativePath: action.relativePath,
            local: sideFromLocal(input.root, { ...action.local, checksum: localHash, size: localBytes.byteLength }, action.node.id),
            server: {
              ...sideFromRemote(input.root, action.node),
              checksum: serverHash,
              size: serverBytes.byteLength
            },
            reason: 'content-mismatch'
          };
          rememberConflict(conflict);
          mark({
            id: action.node.uiId,
            documentId: action.node.id,
            relativePath: action.relativePath,
            localPath: '',
            state: 'conflict'
          });
        }
        continue;
      }
      if (action.type === 'move-local') {
        const parent = parentRelative(action.relativePath);
        if (parent) await input.io.ensureDir(parent);
        const bytes = await input.io.readFile(action.fromPath);
        await input.io.writeFile(action.relativePath, bytes);
        await input.io.remove(action.fromPath);
        if (manifest.items[action.fromPath]) {
          manifest.items[action.relativePath] = manifest.items[action.fromPath];
          delete manifest.items[action.fromPath];
        }
        continue;
      }
      if (action.type === 'remove-local-if-empty') {
        try {
          await input.io.removeDirIfEmpty?.(action.relativePath);
        } catch {
          // 目录不空或已经不在了，不必当成同步失败
        }
        continue;
      }
      if (action.type === 'pull') {
        const bytes = await input.io.download(action.node.id);
        const parent = parentRelative(action.relativePath);
        if (parent) await input.io.ensureDir(parent);
        await input.io.writeFile(action.relativePath, bytes);
        const checksum = action.node.checksum || await hash(bytes);
        pulled += 1;
        manifest.items[action.relativePath] = {
          kind: 'file',
          documentId: action.node.id,
          serverUpdatedAt: action.node.updatedAt,
          serverSize: action.node.size ?? bytes.byteLength,
          serverChecksum: checksum,
          localChecksum: checksum,
          localSize: bytes.byteLength
        };
        mark({
          id: action.node.uiId,
          documentId: action.node.id,
          relativePath: action.relativePath,
          localPath: '',
          state: 'synced'
        });
        continue;
      }
      if (action.type === 'push') {
        const bytes = await input.io.readFile(action.relativePath);
        const uploaded = await input.io.upload({
          relativePath: action.relativePath,
          name: action.local.name,
          bytes,
          documentId: action.documentId,
          kind: 'file'
        });
        const checksum = uploaded.checksum || await hash(bytes);
        pushed += 1;
        manifest.items[action.relativePath] = {
          kind: 'file',
          documentId: uploaded.id,
          serverUpdatedAt: uploaded.updatedAt,
          serverSize: uploaded.size ?? bytes.byteLength,
          serverChecksum: checksum,
          localChecksum: checksum,
          localSize: bytes.byteLength
        };
        mark({
          id: `library-${uploaded.id}`,
          documentId: uploaded.id,
          relativePath: action.relativePath,
          localPath: '',
          state: 'synced'
        });
      }
    } catch (error) {
      const relativePath = 'relativePath' in action ? action.relativePath : '';
      const message = error instanceof Error ? error.message : '同步失败';
      errors.push(relativePath ? `${relativePath}: ${message}` : message);
      if (relativePath) {
        mark({
          id: relativePath,
          relativePath,
          localPath: '',
          state: 'error'
        });
      }
    }
  }

  manifests.set(input.projectId, manifest);
  const conflicts = listPendingConflicts(input.projectId);
  const result: SyncRunResult = { projectId: input.projectId, pulled, pushed, conflicts, errors, statuses };
  statusesFromResult(input.projectId, input.root, statuses);
  return result;
}

export async function resolveSyncConflict(
  conflictIdValue: string,
  choice: SyncConflictChoice,
  io: SyncIo
): Promise<SyncRunResult> {
  const conflict = pendingConflicts.get(conflictIdValue);
  if (!conflict) {
    throw new Error('找不到这个同步冲突');
  }
  if (choice === 'skip') {
    const statuses = getProjectSyncStatuses(conflict.projectId);
    return {
      projectId: conflict.projectId,
      pulled: 0,
      pushed: 0,
      conflicts: listPendingConflicts(conflict.projectId),
      errors: [],
      statuses
    };
  }
  const manifest = manifests.get(conflict.projectId) || emptyManifest(conflict.projectId, '', '');
  const root = manifest.root || parentOfFile(conflict.local.path, conflict.relativePath);
  pendingConflicts.delete(conflictIdValue);
  const node: SyncRemoteNode = {
    id: conflict.server.documentId || conflict.local.documentId || '',
    kind: 'file',
    name: conflict.server.name || conflict.local.name,
    relativePath: conflict.relativePath,
    uiId: conflict.server.documentId ? `library-${conflict.server.documentId}` : conflict.id,
    updatedAt: conflict.server.updatedAt,
    size: conflict.server.size,
    checksum: conflict.server.checksum
  };
  const local: SyncLocalNode = {
    relativePath: conflict.relativePath,
    name: conflict.local.name || node.name,
    kind: 'file',
    size: conflict.local.size,
    checksum: conflict.local.checksum,
    updatedAt: conflict.local.updatedAt
  };
  const action: SyncAction = choice === 'server'
    ? (conflict.server.documentId
      ? { type: 'pull', relativePath: conflict.relativePath, node }
      : { type: 'conflict', conflict: { ...conflict, reason: 'server-missing-local-present' } })
    : { type: 'push', relativePath: conflict.relativePath, local, documentId: conflict.server.documentId || conflict.local.documentId || undefined, remote: node };

  if (choice === 'server' && !conflict.server.documentId) {
    // 服务端已无此文件，选用服务端意味着删除本地副本（仅该相对路径，且必须在根目录内）。
    await io.remove(conflict.relativePath);
    delete manifest.items[conflict.relativePath];
    manifests.set(conflict.projectId, manifest);
    const statuses = getProjectSyncStatuses(conflict.projectId).filter((item) => item.relativePath !== conflict.relativePath);
    statusesFromResult(conflict.projectId, root, statuses);
    return { projectId: conflict.projectId, pulled: 0, pushed: 0, conflicts: listPendingConflicts(conflict.projectId), errors: [], statuses };
  }
  if (choice === 'local' && conflict.reason === 'local-missing-server-present') {
    // 本地已无此文件，选用本地时不自动删除服务端，只结束该项冲突。
    const statuses = getProjectSyncStatuses(conflict.projectId).filter((item) => item.relativePath !== conflict.relativePath);
    statusesFromResult(conflict.projectId, root, statuses);
    return { projectId: conflict.projectId, pulled: 0, pushed: 0, conflicts: listPendingConflicts(conflict.projectId), errors: [], statuses };
  }
  return runSyncPlan({
    projectId: conflict.projectId,
    projectName: manifest.projectName,
    root,
    actions: [action],
    manifest,
    io
  });
}

function parentRelative(relativePath: string): string {
  const parts = normalizeRelative(relativePath).split('/');
  parts.pop();
  return parts.join('/');
}

function parentOfFile(absolute: string, relativePath: string): string {
  const rel = normalizeRelative(relativePath).replace(/\//g, pathSeparator(absolute));
  if (absolute.endsWith(rel)) return absolute.slice(0, absolute.length - rel.length).replace(/[\\/]+$/, '');
  return absolute;
}

export function documentSyncName(doc: { kind?: string | null; fileName?: string | null; title: string }): string {
  if (doc.kind === 'file') return doc.fileName || doc.title;
  return doc.title;
}

export function documentRelativePath(input: {
  projectName: string;
  doc: {
    id: string;
    title: string;
    kind?: string | null;
    fileName?: string | null;
    parentType?: string | null;
    parentId?: string | null;
    stage?: string | null;
  };
  folders: FolderPathInfo[];
  requirements: Array<{ id: string; title: string }>;
}): string {
  const itemName = documentSyncName(input.doc);
  const requirement = input.requirements.find((item) => item.id === input.doc.parentId);
  const folder = input.folders.find((item) => item.id === input.doc.parentId);
  const top = folder ? folderChainTop(folder, input.folders) : null;
  const requirementTitle = requirement?.title
    || (top && (top.parentType === 'requirement' || top.parentType === 'stage')
      ? input.requirements.find((item) => item.id === top.parentId)?.title
      : undefined);
  const stageName = input.doc.stage || (top?.parentType === 'stage' ? top.stage : undefined);
  let locationType: 'project' | 'global' | 'requirement' | 'stage' | 'folder' = 'project';
  if (input.doc.parentType === 'global') locationType = 'global';
  else if (input.doc.parentType === 'requirement') locationType = 'requirement';
  else if (input.doc.parentType === 'stage') locationType = 'stage';
  else if (input.doc.parentType === 'folder') locationType = 'folder';
  return relativeSyncSegments({
    projectName: input.projectName,
    locationType,
    requirementTitle,
    stageName,
    folder,
    folders: input.folders,
    itemName
  }).join('/');
}

export function folderRelativePath(input: {
  projectName: string;
  folder: FolderPathInfo;
  folders: FolderPathInfo[];
  requirements: Array<{ id: string; title: string }>;
}): string {
  const top = folderChainTop(input.folder, input.folders);
  const requirementTitle = top && (top.parentType === 'requirement' || top.parentType === 'stage')
    ? input.requirements.find((item) => item.id === top.parentId)?.title
    : undefined;
  const stageName = top?.parentType === 'stage' ? top.stage : undefined;
  return relativeSyncSegments({
    projectName: input.projectName,
    locationType: 'folder',
    requirementTitle,
    stageName,
    folder: input.folder,
    folders: input.folders
  }).join('/');
}

function folderChainTop(folder: FolderPathInfo, folders: FolderPathInfo[]): FolderPathInfo {
  const byId = new Map(folders.map((item) => [item.id, item]));
  const seen = new Set<string>();
  let current = folder;
  while (current.parentType === 'folder' && current.parentId && !seen.has(current.id)) {
    seen.add(current.id);
    const next = byId.get(current.parentId);
    if (!next) break;
    current = next;
  }
  return current;
}

export function getStoredManifest(projectId: string): SyncManifest | undefined {
  return manifests.get(projectId);
}

export function setStoredManifest(manifest: SyncManifest) {
  manifests.set(manifest.projectId, manifest);
}

export function parseManifest(raw: string, fallback: SyncManifest): SyncManifest {
  try {
    const parsed = JSON.parse(raw) as SyncManifest;
    if (!parsed || parsed.version !== 1 || typeof parsed.items !== 'object') return fallback;
    return { ...fallback, ...parsed, items: parsed.items || {} };
  } catch {
    return fallback;
  }
}
