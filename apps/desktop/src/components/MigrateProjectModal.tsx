import { useEffect, useState } from 'react';
import type { Project, TeamConnection } from '@gteam/shared';
import { useStore } from '../store';
import {
  migrateProject,
  migrationTargets,
  resolveConnectionTeam,
  sameServer,
  type MigrationTarget
} from '../lib/projectMigration';
import { reloadProjects } from '../lib/teamData';
import ErrorBanner from './ErrorBanner';
import Modal from './Modal';

function MigrateProjectModal({
  connection,
  project,
  onClose,
  onMigrated
}: {
  connection: TeamConnection;
  project: { id: string; name: string };
  onClose: () => void;
  onMigrated: (project: Project, target: MigrationTarget) => void;
}) {
  const connections = useStore((state) => state.connections);
  const [targets, setTargets] = useState<MigrationTarget[]>([]);
  const [targetId, setTargetId] = useState('');
  const [loadingTargets, setLoadingTargets] = useState(true);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoadingTargets(true);
      const resolved = await Promise.all(connections.map(async (item) => {
        if (item.teamId?.trim()) return item;
        const team = await resolveConnectionTeam(item);
        if (!team) return item;
        useStore.getState().updateConnection(item.id, {
          teamId: team.teamId,
          teamName: team.teamName || item.teamName,
          ...(typeof team.isAdmin === 'boolean' ? { isAdmin: team.isAdmin } : {})
        });
        return { ...item, teamId: team.teamId, teamName: team.teamName || item.teamName };
      }));
      if (cancelled) return;
      const current = resolved.find((item) => item.id === connection.id) ?? connection;
      const next = migrationTargets(resolved, current, current.teamId);
      setTargets(next);
      setTargetId(next[0]?.teamId ?? '');
      setLoadingTargets(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [connections, connection.id]);

  const selected = targets.find((item) => item.teamId === targetId) ?? null;

  const submit = async () => {
    if (!selected) return;
    if (!confirming) {
      setConfirming(true);
      setError('');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const moved = await migrateProject(connection, project.id, selected.teamId);
      const peers = connections.filter((item) => sameServer(item.serverUrl, connection.serverUrl));
      await Promise.all(peers.map((item) => reloadProjects(item)));
      onMigrated(moved, selected);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '迁移项目组失败');
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="迁移项目组" onClose={onClose}>
      <ErrorBanner message={error} />
      <p style={{ marginBottom: 12, lineHeight: 1.6 }}>
        把项目组「{project.name}」迁到同一台服务器上的另一个空间。里面的文件夹、文档和记录仍挂在原项目组上，不会复制一份。
      </p>
      {loadingTargets ? (
        <div className="loading">正在读取可迁移的空间...</div>
      ) : targets.length === 0 ? (
        <div className="preview-placeholder">
          没有可迁移的目标空间。请先在本客户端添加同一台服务器上的另一个空间。服务端没有列出全部团队的接口。
        </div>
      ) : (
        <div className="form-group">
          <label>目标空间</label>
          <select
            value={targetId}
            onChange={(event) => {
              setTargetId(event.target.value);
              setConfirming(false);
            }}
            disabled={busy}
          >
            {targets.map((item) => (
              <option key={item.teamId} value={item.teamId}>{item.teamName}</option>
            ))}
          </select>
        </div>
      )}
      {confirming && selected && (
        <p style={{ marginTop: 12, lineHeight: 1.6 }}>
          确认把「{project.name}」从当前空间迁移到「{selected.teamName}」？需要你同时是这两个空间的管理员。
        </p>
      )}
      <div className="detail-actions" style={{ marginTop: 16 }}>
        <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>取消</button>
        <button
          type="button"
          className="btn"
          onClick={() => void submit()}
          disabled={busy || loadingTargets || !selected}
        >
          {busy ? '迁移中...' : confirming ? '确认迁移' : '下一步'}
        </button>
      </div>
    </Modal>
  );
}

export default MigrateProjectModal;
