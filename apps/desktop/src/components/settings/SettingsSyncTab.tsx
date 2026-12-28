import { useEffect, useState } from 'react';
import { useStore } from '../../store';
import { chooseLocalDirectory, openLocalFolder } from '../../lib/localSyncUi';
import {
  changeGlobalSyncRoot,
  loadSyncState,
  projectSyncPathFromState,
  setProjectSyncEnabled,
  type LocalSyncState
} from '../../lib/localSyncState';

export default function SettingsSyncTab({ onSyncStateChange }: { onSyncStateChange?: (state: LocalSyncState) => void }) {
  const { activeConnectionId, getActiveConnection, teamData } = useStore();
  const activeConnection = getActiveConnection();
  const [syncState, setSyncState] = useState<LocalSyncState>({
    version: 2,
    globalRoot: null,
    enabledProjectIds: [],
    legacyRoots: {}
  });
  const [syncMessage, setSyncMessage] = useState('');
  const [syncMessageOk, setSyncMessageOk] = useState(true);
  const [syncBusy, setSyncBusy] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    loadSyncState().then((state) => {
      if (!cancelled) {
        setSyncState(state);
        onSyncStateChange?.(state);
      }
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [activeConnectionId]);

  const syncProjects = activeConnection
    ? (teamData[activeConnection.id]?.projects || []).map((project) => ({
        projectId: project.id,
        projectName: project.name,
        teamName: activeConnection.teamName || '团队',
        teamId: activeConnection.teamId
      }))
    : [];

  return (
    <div>
      {syncMessage && (
        <div className="card" style={{ marginBottom: '16px', backgroundColor: syncMessageOk ? 'var(--bg-secondary)' : '#fee', color: syncMessageOk ? 'var(--text-primary)' : '#c00' }}>
          {syncMessage}
        </div>
      )}
      <div className="card" style={{ marginBottom: '16px' }}>
        <div className="card-title">全局同步根目录</div>
        <div className="card-content" style={{ color: 'var(--text-secondary)', marginBottom: '12px', lineHeight: 1.6 }}>
          本机只选一个根目录。启用某个项目组的同步后，会自动在根下创建「团队名/项目组名/」，真正同步的是这个子目录。改根目录时，会把已启用项目组的数据按新规则搬家。
        </div>
        <div className="sync-path-row">
          <div>
            <div className="sync-path-name">当前根目录</div>
            <div className="sync-path-value">{syncState.globalRoot || '尚未选择'}</div>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={syncBusy === 'global'}
            onClick={async () => {
              setSyncMessage('');
              try {
                const selected = await chooseLocalDirectory('选择全局同步根目录');
                if (!selected) return;
                setSyncBusy('global');
                const result = await changeGlobalSyncRoot(selected, syncProjects.map((project) => ({
                  id: project.projectId,
                  name: project.projectName,
                  teamName: project.teamName,
                  teamId: project.teamId
                })));
                setSyncState(result.state);
                onSyncStateChange?.(result.state);
                setSyncMessageOk(true);
                const parts = [];
                if (result.moved) parts.push(`已搬家 ${result.moved} 个项目组`);
                if (result.warnings.length) parts.push(result.warnings.join('；'));
                setSyncMessage(parts.join('。') || '已保存全局同步根目录。');
              } catch (error) {
                setSyncMessageOk(false);
                setSyncMessage(error instanceof Error ? error.message : '设置全局根目录失败');
              } finally {
                setSyncBusy(null);
              }
            }}
          >
            {syncBusy === 'global' ? '处理中...' : (syncState.globalRoot ? '修改根目录' : '选择根目录')}
          </button>
        </div>
      </div>
      <div className="card">
        <div className="card-title">项目组同步开关</div>
        <div className="card-content" style={{ color: 'var(--text-secondary)', marginBottom: '16px', lineHeight: 1.6 }}>
          每个项目组只需启停同步，不必再单独选路径。已同步的文件会显示绿色对号；可打开实际的「团队名/项目组名」目录。
        </div>
        {!activeConnection ? (
          <div className="card-content">请先加入或选择一个团队。</div>
        ) : syncProjects.length === 0 ? (
          <div className="card-content">当前团队还没有项目组。</div>
        ) : (
          syncProjects.map((project) => {
            const enabled = syncState.enabledProjectIds.includes(project.projectId);
            const path = projectSyncPathFromState(syncState, project);
            return (
              <div key={project.projectId} className="sync-path-row">
                <div>
                  <div className="sync-path-name">{project.projectName}</div>
                  <div className="sync-path-value">{enabled ? (path || '等待创建目录…') : '未启用'}</div>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  {enabled && path && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        void openLocalFolder(path).catch((error) => {
                          setSyncMessageOk(false);
                          setSyncMessage(error instanceof Error ? error.message : '打开本地目录失败');
                        });
                      }}
                    >
                      打开目录
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={syncBusy === project.projectId}
                    onClick={async () => {
                      setSyncMessage('');
                      setSyncBusy(project.projectId);
                      try {
                        const result = await setProjectSyncEnabled(project.projectId, !enabled, project);
                        setSyncState(result.state);
                        onSyncStateChange?.(result.state);
                        setSyncMessageOk(!result.warning);
                        if (!enabled) {
                          setSyncMessage(result.warning || (result.projectPath ? `已启用，目录：${result.projectPath}` : '已启用同步'));
                        } else {
                          setSyncMessage('已停止该项目组的同步');
                        }
                      } catch (error) {
                        setSyncMessageOk(false);
                        setSyncMessage(error instanceof Error ? error.message : '更新同步开关失败');
                      } finally {
                        setSyncBusy(null);
                      }
                    }}
                  >
                    {syncBusy === project.projectId ? '处理中...' : (enabled ? '停用同步' : '启用同步')}
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
