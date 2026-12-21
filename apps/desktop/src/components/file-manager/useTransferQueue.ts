import { useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { TeamConnection } from '@gteam/shared';
import {
  cancelUploadSession,
  filesFromDataTransfer,
  rejectUploadLocally,
  uploadLibraryFile,
  uploadLibrarySession,
  usesUploadSession,
  type LibraryParent
} from '../../lib/libraryFiles';
import {
  childParentFor,
  collectDataTransferTree,
  planUploadTree,
  treeNeedsFolders
} from '../../lib/folderDrop';
import { ensureLibraryFolder, folderToParent } from '../../lib/libraryFolders';
import { getApiErrorMessage } from '../../lib/apiError';
import type { Location, TransferItem, UploadJob } from './types';
import { libraryParentOf, samePlace } from './utils';

interface UseTransferQueueOptions {
  connection: TeamConnection;
  currentLocation: Location | null;
  currentLocationRef: MutableRefObject<Location | null>;
  loadLocation: (location: Location) => Promise<void>;
  setError: Dispatch<SetStateAction<string>>;
}

export function useTransferQueue({
  connection,
  currentLocation,
  currentLocationRef,
  loadLocation,
  setError
}: UseTransferQueueOptions) {
  const [transfers, setTransfers] = useState<TransferItem[]>([]);
  const uploadJobs = useRef(new Map<string, UploadJob>());
  const uploadAborts = useRef(new Map<string, AbortController>());
  const cancelledTransfers = useRef(new Set<string>());
  const [transfersCollapsed, setTransfersCollapsed] = useState(() => {
    try {
      return localStorage.getItem('fileManager.transfersCollapsed') === '1';
    } catch {
      return false;
    }
  });

  const patchTransfer = (id: string, patch: Partial<TransferItem>) => {
    setTransfers((prev) => prev.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  };

  const chooseTransfersCollapsed = (collapsed: boolean) => {
    setTransfersCollapsed(collapsed);
    try {
      localStorage.setItem('fileManager.transfersCollapsed', collapsed ? '1' : '0');
    } catch {
      // 记不住时仍切换当前这次。
    }
  };

  const uploadBatchWithParent = async (
    location: Location,
    parent: LibraryParent,
    incoming: File[],
    options?: { reloadOnFinish?: boolean; appendError?: boolean }
  ) => {
    if (!('projectId' in location) || incoming.length === 0) return;
    const stamp = Date.now();
    const rows: TransferItem[] = incoming.map((file, index) => ({
      id: `${stamp}-${index}`,
      name: file.name || '未命名文件',
      status: 'queued',
      loaded: 0,
      total: file.size > 0 ? file.size : undefined
    }));
    setTransfers((prev) => [...rows, ...prev].slice(0, 30));
    const errors: string[] = [];

    for (let index = 0; index < incoming.length; index += 1) {
      const file = incoming[index];
      const id = rows[index].id;
      const label = file.name || '未命名文件';
      if (cancelledTransfers.current.has(id)) {
        patchTransfer(id, { status: 'cancelled', error: '已取消', resumable: false });
        continue;
      }
      const rejected = rejectUploadLocally(file);
      if (rejected) {
        errors.push(rejected);
        patchTransfer(id, { status: 'error', error: rejected });
        continue;
      }
      uploadJobs.current.set(id, { file, projectId: location.projectId, parent, location });
      const controller = new AbortController();
      uploadAborts.current.set(id, controller);
      if (cancelledTransfers.current.has(id)) {
        controller.abort();
        uploadJobs.current.delete(id);
        uploadAborts.current.delete(id);
        patchTransfer(id, { status: 'cancelled', error: '已取消', resumable: false });
        continue;
      }
      patchTransfer(id, { status: 'active' });
      try {
        const onProgress = (progress: { loaded: number; total?: number }) => {
          setTransfers((prev) => prev.map((item) => (
            item.id === id
              ? { ...item, status: 'active', loaded: progress.loaded, total: progress.total ?? item.total }
              : item
          )));
        };
        if (usesUploadSession(file)) {
          await uploadLibrarySession(connection, file, location.projectId, parent, {
            signal: controller.signal,
            onProgress,
            onSession: (sessionId) => {
              const job = uploadJobs.current.get(id);
              if (job) job.sessionId = sessionId;
              patchTransfer(id, { sessionId, resumable: true });
            }
          });
        } else {
          await uploadLibraryFile(connection, file, location.projectId, parent, onProgress, controller.signal);
        }
        uploadJobs.current.delete(id);
        uploadAborts.current.delete(id);
        setTransfers((prev) => prev.map((item) => (
          item.id === id ? { ...item, status: 'done', loaded: item.total ?? item.loaded, resumable: false } : item
        )));
      } catch (err) {
        const message = err instanceof Error ? err.message : '上传失败';
        uploadAborts.current.delete(id);
        if (message === '已取消') {
          uploadJobs.current.delete(id);
          patchTransfer(id, { status: 'cancelled', error: '已取消', resumable: false });
          continue;
        }
        const detail = message.startsWith(label) ? message : `${label}：${message}`;
        errors.push(detail);
        const resumable = Boolean(uploadJobs.current.get(id)?.sessionId);
        if (!resumable) uploadJobs.current.delete(id);
        patchTransfer(id, { status: 'error', error: detail, resumable });
      }
    }

    if (options?.reloadOnFinish && samePlace(currentLocationRef.current, location)) {
      await loadLocation(location);
    }
    if (errors.length > 0) {
      if (options?.appendError) {
        setError((prev) => (prev ? `${prev}；${errors.join('；')}` : errors.join('；')));
      } else {
        setError(errors.join('；'));
      }
    }
  };

  const uploadFilesToLocation = async (location: Location, incoming: File[]) => {
    const parent = libraryParentOf(location);
    if (!parent || !('projectId' in location) || incoming.length === 0) return;
    await uploadBatchWithParent(location, parent, incoming, { reloadOnFinish: true, appendError: false });
  };

  const uploadPlanToLocation = async (
    location: Location,
    plan: ReturnType<typeof planUploadTree>
  ) => {
    const rootParent = libraryParentOf(location);
    if (!rootParent || !('projectId' in location)) return;
    const created: Record<string, LibraryParent> = {};
    const errors: string[] = [];
    for (const folder of plan.folders) {
      try {
        const parent = childParentFor(folder.parentRelativePath, rootParent, created);
        const row = await ensureLibraryFolder(connection, location.projectId, folder.name, parent);
        created[folder.relativePath] = folderToParent(row);
      } catch (err) {
        errors.push(`${folder.relativePath}：${err instanceof Error ? err.message : '创建文件夹失败'}`);
      }
    }
    const pending = plan.files.filter((item) => {
      if (!item.parentRelativePath) return true;
      if (created[item.parentRelativePath]) return true;
      errors.push(`${item.relativePath}：上级文件夹未能创建`);
      return false;
    });
    for (const item of pending) {
      const parent = childParentFor(item.parentRelativePath, rootParent, created);
      const renamed = item.file.name === item.name
        ? item.file
        : new File([item.file], item.name, { type: item.file.type, lastModified: item.file.lastModified });
      await uploadBatchWithParent(location, parent, [renamed], { reloadOnFinish: false, appendError: true });
    }
    if (samePlace(currentLocationRef.current, location)) {
      await loadLocation(location);
    }
    if (errors.length > 0) setError(errors.join('；'));
  };

  const handleDropUpload = async (location: Location, data: DataTransfer | null) => {
    const tree = await collectDataTransferTree(data);
    const plan = planUploadTree(tree.files, tree.emptyDirs);
    if (plan.files.length === 0 && plan.folders.length === 0) {
      const fallback = filesFromDataTransfer(data);
      if (fallback.length) await uploadFilesToLocation(location, fallback);
      return;
    }
    if (!treeNeedsFolders(plan)) {
      await uploadFilesToLocation(location, plan.files.map((item) => item.file));
      return;
    }
    await uploadPlanToLocation(location, plan);
  };

  const cancelTransfer = async (id: string) => {
    cancelledTransfers.current.add(id);
    uploadAborts.current.get(id)?.abort();
    const job = uploadJobs.current.get(id);
    uploadJobs.current.delete(id);
    if (job?.sessionId) {
      try {
        await cancelUploadSession(connection, job.sessionId);
      } catch (err) {
        setError(getApiErrorMessage(err, '取消上传失败'));
      }
    }
    patchTransfer(id, { status: 'cancelled', error: '已取消', resumable: false });
  };

  const retryTransfer = async (id: string) => {
    const job = uploadJobs.current.get(id);
    if (!job) return;
    const controller = new AbortController();
    uploadAborts.current.set(id, controller);
    patchTransfer(id, { status: 'active', error: undefined });
    try {
      const onProgress = (progress: { loaded: number; total?: number }) => {
        patchTransfer(id, { status: 'active', loaded: progress.loaded, total: progress.total, error: undefined });
      };
      if (job.sessionId) {
        await uploadLibrarySession(connection, job.file, job.projectId, job.parent, {
          sessionId: job.sessionId,
          signal: controller.signal,
          onProgress
        });
      } else {
        await uploadLibraryFile(connection, job.file, job.projectId, job.parent, onProgress, controller.signal);
      }
      uploadJobs.current.delete(id);
      uploadAborts.current.delete(id);
      patchTransfer(id, { status: 'done', resumable: false });
      if (samePlace(currentLocationRef.current, job.location)) {
        await loadLocation(job.location);
      }
    } catch (err) {
      uploadAborts.current.delete(id);
      const message = err instanceof Error ? err.message : '上传失败';
      if (message === '已取消') {
        uploadJobs.current.delete(id);
        patchTransfer(id, { status: 'cancelled', error: '已取消', resumable: false });
        return;
      }
      const label = job.file.name || '未命名文件';
      const detail = message.startsWith(label) ? message : `${label}：${message}`;
      const gone = detail.includes('上传会话不存在');
      if (gone) uploadJobs.current.delete(id);
      setError(detail);
      patchTransfer(id, { status: 'error', error: detail, resumable: gone ? false : Boolean(job.sessionId) });
    }
  };

  const clearCompletedTransfers = () => {
    setTransfers((prev) => prev.filter((item) => item.status === 'queued' || item.status === 'active' || item.status === 'error'));
  };

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, [contenteditable="true"]')) return;
      if (!currentLocation || !libraryParentOf(currentLocation)) return;
      const files = filesFromDataTransfer(event.clipboardData);
      if (files.length === 0) return;
      event.preventDefault();
      void uploadFilesToLocation(currentLocation, files);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [currentLocation, connection]);

  return {
    transfers,
    transfersCollapsed,
    chooseTransfersCollapsed,
    clearCompletedTransfers,
    uploadFilesToLocation,
    uploadPlanToLocation,
    handleDropUpload,
    cancelTransfer,
    retryTransfer
  };
}
