import { useEffect, useState } from 'react';
import { WSEventType } from '@gteam/shared';
import Login from './components/Login';
import FileManagerApp from './components/FileManagerApp';
import AddTeamModal from './components/AddTeamModal';
import UpdateBanner from './components/UpdateBanner';
import ErrorBanner from './components/ErrorBanner';
import ErrorBoundary from './components/ErrorBoundary';
import { ConfirmDialogHost } from './components/ConfirmDialog';
import { projectReloadKey, refreshTeamInfo, reloadProjects } from './lib/teamData';
import { restoreConnection } from './lib/session';
import { serverCompatibilityNotice } from './lib/serverHealth';
import pkg from '../package.json';
import { useGitProgressSync } from './lib/gitSync';
import { requestTrayNotificationPermission } from './lib/trayNotifications';
import { legacyTokenSnapshot, useStore } from './store';

function App() {
  useGitProgressSync();
  const {
    connections,
    activeConnectionId,
    teamData,
    sessionNotice,
    setSessionNotice,
    getActiveConnection,
    connectWebSocket,
    disconnectAllWebSockets,
    tokenRestore,
    authFailed,
    setAuthFailed
  } = useStore();
  const [showAddTeam, setShowAddTeam] = useState(false);
  const [dismissedCompatKey, setDismissedCompatKey] = useState<string | null>(null);
  const [hydrated, setHydrated] = useState(() => useStore.persist.hasHydrated());
  useEffect(() => {
    void requestTrayNotificationPermission();
  }, []);

  // 禁用浏览器默认右键菜单
  useEffect(() => {
    const handleContextMenu = (e: MouseEvent) => {
      // 检查是否点击在我们自定义的上下文菜单上
      const target = e.target as HTMLElement;
      const isCustomMenu = target.closest('.context-menu');
      
      // 如果不是自定义菜单，阻止默认行为
      if (!isCustomMenu) {
        e.preventDefault();
      }
    };

    document.addEventListener('contextmenu', handleContextMenu);
    return () => {
      document.removeEventListener('contextmenu', handleContextMenu);
    };
  }, []);

  const activeConnection = getActiveConnection();
  const connectionKey = connections.map((connection) => `${connection.id}:${connection.token ? '1' : '0'}`).join('|');
  // 地址、空间、令牌任一变化都要重新拉项目组（以前只看「有没有令牌」，改地址重新登录后列表一直是旧服务器的缓存或空）
  const projectSourceKey = connections.map((connection) => projectReloadKey(connection)).join('|');
  const projectEventKey = connections.map((connection) => {
    const event = teamData[connection.id]?.notifications?.find((item) =>
      item.type === WSEventType.ProjectCreated ||
      item.type === WSEventType.ProjectUpdated ||
      item.type === WSEventType.ProjectDeleted
    );
    return event ? `${connection.id}:${event.type}:${String(event.timestamp)}` : '';
  }).join('|');

  useEffect(() => {
    connections.forEach((conn) => {
      useStore.getState().ensureTeamData(conn.id);
      connectWebSocket(conn.id);
    });
    
    // Start health probes
    const { startHealthProbes, stopHealthProbes } = useStore.getState();
    startHealthProbes();

    return () => {
      disconnectAllWebSockets();
      stopHealthProbes();
    };
  }, [connectionKey]);

  useEffect(() => {
    if (useStore.persist.hasHydrated()) setHydrated(true);
    return useStore.persist.onFinishHydration(() => setHydrated(true));
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    let cancelled = false;
    const pending = useStore.getState().connections.filter((connection) => (
      useStore.getState().tokenRestore[connection.id] !== 'ready'
    ));
    pending.forEach((connection) => {
      useStore.getState().ensureTeamData(connection.id);
      restoreConnection(connection, legacyTokenSnapshot)
        .then((restored) => {
          if (cancelled) return;
          const current = useStore.getState().connections.find((item) => item.id === connection.id);
          if (!current) return;
          if (restored.notice) useStore.getState().setSessionNotice(restored.notice);
          if (restored.status === 'ready') {
            useStore.getState().updateConnection(connection.id, {
              token: restored.token,
              ...(restored.email ? { email: restored.email } : {})
            });
            useStore.getState().setTokenRestore(connection.id, 'ready');
            return;
          }
          if (!current.token) useStore.getState().setTokenRestore(connection.id, 'missing');
        })
        .catch(() => {
          if (cancelled) return;
          const current = useStore.getState().connections.find((item) => item.id === connection.id);
          if (current && !current.token) {
            useStore.getState().setSessionNotice('无法读取系统密钥链，请重新登录');
            useStore.getState().setTokenRestore(connection.id, 'missing');
          }
        });
    });
    return () => {
      cancelled = true;
    };
  }, [connectionKey, hydrated]);

  useEffect(() => {
    // 项目组事件可能落在同一台服务器的任意连接上（迁移时旧空间 project:deleted、新空间 project:created）。
    // 重新拉取每个已连接空间，列表才不会留下已迁走的项目组。
    connections.forEach((connection) => {
      if (connection.token) void reloadProjects(connection);
    });
  }, [projectSourceKey, projectEventKey]);

  useEffect(() => {
    // 团队名以服务端为准：启动/重连时刷新一次（以前只在加入团队时缓存，服务端改名后一直显示旧名）
    connections.forEach((connection) => {
      if (connection.token) void refreshTeamInfo(connection);
    });
  }, [connectionKey]);

  if (!hydrated) {
    return <div className="loading">正在恢复登录状态...</div>;
  }

  // 如果没有任何团队连接，显示添加团队界面
  if (connections.length === 0) {
    return (
      <>
        <UpdateBanner />
        <Login onAddTeam={() => setShowAddTeam(true)} />
        {showAddTeam && <AddTeamModal onClose={() => setShowAddTeam(false)} />}
      </>
    );
  }

  // 如果没有激活的团队，选择第一个
  if (!activeConnection && connections.length > 0) {
    useStore.getState().setActiveConnection(connections[0].id);
    return null;
  }

  const needsReconnect = !!(activeConnection && (
    (!activeConnection.token && tokenRestore[activeConnection.id] === 'missing') ||
    (activeConnection.token && authFailed[activeConnection.id])
  ));
  const realtimeError = activeConnectionId ? teamData[activeConnectionId]?.realtimeError : null;
  const activeServerHealth = activeConnectionId ? teamData[activeConnectionId]?.serverHealth : null;
  const compatNotice = !needsReconnect ? serverCompatibilityNotice(activeServerHealth, pkg.version) : null;
  const compatKey = compatNotice && activeConnectionId ? `${activeConnectionId}:${compatNotice.message}` : null;
  
  return (
    <div className="container">
      <UpdateBanner />
      <div className="file-manager-main">
        <ErrorBanner message={sessionNotice} onRetry={() => setSessionNotice(null)} retryLabel="知道了" />
        <ErrorBanner
          message={needsReconnect ? null : realtimeError}
          onRetry={activeConnection && realtimeError && /认证|登录|令牌/.test(realtimeError)
            ? () => setAuthFailed(activeConnection.id, true)
            : undefined}
          retryLabel="重新登录"
        />
        {compatNotice && compatKey && dismissedCompatKey !== compatKey && (
          <div className={`server-compat-banner server-compat-${compatNotice.level}`} role="status">
            <span>{compatNotice.message}</span>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setDismissedCompatKey(compatKey)}
            >
              知道了
            </button>
          </div>
        )}
        {activeConnection && !activeConnection.token && tokenRestore[activeConnection.id] !== 'missing' && (
          <div className="loading">正在恢复登录状态...</div>
        )}
        {activeConnection && (
          <ErrorBoundary title="主工作区渲染异常" resetKey={activeConnection.id}>
            <FileManagerApp 
              connection={activeConnection} 
              onAddTeam={() => setShowAddTeam(true)}
              needsReconnect={needsReconnect}
            />
          </ErrorBoundary>
        )}
      </div>
      {showAddTeam && <AddTeamModal onClose={() => setShowAddTeam(false)} />}
      <ConfirmDialogHost />
    </div>
  );
}

export default App;
