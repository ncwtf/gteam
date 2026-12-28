import { useEffect, useRef, useState } from 'react';
import Modal from './Modal';
import type { ProjectSyncRequest } from '../lib/localSyncRuntime';
import { resolveProjectConflict } from '../lib/localSyncRuntime';
import {
  applyConflictChoice,
  attachSyncConflictListeners,
  createConflictDialogState,
  describeSyncSide,
  dismissConflictDialog,
  receivePendingConflicts,
  selectConflict,
  syncConflictReasonLabel,
  visibleConflicts,
  type SyncConflictChoice,
  type SyncConflictDialogState
} from '../lib/syncConflictDialog';

type SyncConflictDialogProps = {
  getRequest: (projectId: string) => ProjectSyncRequest | null;
  projectNames?: Record<string, string>;
};

function SyncConflictDialog({ getRequest, projectNames = {} }: SyncConflictDialogProps) {
  const [state, setState] = useState<SyncConflictDialogState>(() => createConflictDialogState());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const getRequestRef = useRef(getRequest);
  getRequestRef.current = getRequest;

  useEffect(() => {
    return attachSyncConflictListeners((pending) => {
      setState((current) => receivePendingConflicts(current, pending));
    });
  }, []);

  const visible = visibleConflicts(state.pending, state.deferredIds);
  const current = visible.find((item) => item.id === state.currentId) || visible[0] || null;
  const currentIndex = current ? visible.findIndex((item) => item.id === current.id) : -1;

  const handleResolve = async (choice: SyncConflictChoice) => {
    if (!current || busy) return;
    const request = getRequestRef.current(current.projectId);
    if (!request) {
      setError('请先在设置中选择该项目组的本地同步路径');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await resolveProjectConflict(current.id, choice, request);
      setState((currentState) => applyConflictChoice(currentState, current.id, choice, result.conflicts));
    } catch (err) {
      setError(err instanceof Error ? err.message : '处理同步冲突失败');
    } finally {
      setBusy(false);
    }
  };

  const handleClose = () => {
    if (busy) return;
    setError('');
    setState((currentState) => dismissConflictDialog(currentState));
  };

  if (!state.open || !current) return null;

  const local = describeSyncSide(current.local);
  const server = describeSyncSide(current.server);
  const projectLabel = projectNames[current.projectId] || current.projectId;
  const title = visible.length > 1
    ? `同步冲突（第 ${currentIndex + 1} 项，共 ${visible.length} 项）`
    : '同步冲突';

  return (
    <Modal title={title} onClose={handleClose} wide>
      <div className="sync-conflict-intro">
        {syncConflictReasonLabel(current.reason)}。先停在这里，请选择保留哪一边，不会自动覆盖。
      </div>
      <div className="sync-conflict-hint">
        项目组：{projectLabel}　相对路径：{current.relativePath || '未知'}
      </div>
      {visible.length > 1 && (
        <div className="sync-conflict-list" role="list">
          {visible.map((item, index) => (
            <button
              key={item.id}
              type="button"
              className={item.id === current.id ? 'active' : ''}
              disabled={busy}
              onClick={() => setState((currentState) => selectConflict(currentState, item.id))}
            >
              {index + 1}. {item.local.name || item.server.name || item.relativePath}
            </button>
          ))}
        </div>
      )}
      <div className="sync-conflict-compare">
        <section className="sync-conflict-side">
          <h3>本地</h3>
          <dl>
            <dt>名称</dt>
            <dd>{local.name}</dd>
            <dt>路径</dt>
            <dd>{local.path}</dd>
            <dt>大小</dt>
            <dd>{local.size}</dd>
            <dt>修改时间</dt>
            <dd>{local.updatedAt}</dd>
          </dl>
        </section>
        <section className="sync-conflict-side">
          <h3>服务器</h3>
          <dl>
            <dt>名称</dt>
            <dd>{server.name}</dd>
            <dt>路径</dt>
            <dd>{server.path}</dd>
            <dt>大小</dt>
            <dd>{server.size}</dd>
            <dt>修改时间</dt>
            <dd>{server.updatedAt}</dd>
          </dl>
        </section>
      </div>
      <div className="sync-conflict-hint">
        选择「跳过」后，两边文件都保持原样，这项仍留在待处理里，本轮不再弹出。关掉窗口也不会改任何文件。
      </div>
      {error && <div className="sync-conflict-error">{error}</div>}
      <div className="sync-conflict-actions">
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void handleResolve('skip')}>
          跳过
        </button>
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void handleResolve('local')}>
          用本地
        </button>
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void handleResolve('server')}>
          用服务器
        </button>
      </div>
    </Modal>
  );
}

export default SyncConflictDialog;
