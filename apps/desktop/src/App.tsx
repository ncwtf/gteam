import { useEffect, useState } from 'react';
import { WSEventType } from '@gteam/shared';
import Login from './components/Login';
import FileManagerApp from './components/FileManagerApp';
import McpBootstrapConsentModal from './components/McpBootstrapConsentModal';
import AddTeamModal from './components/AddTeamModal';
import UpdateBanner from './components/UpdateBanner';
import ErrorBanner from './components/ErrorBanner';
import { reloadProjects } from './lib/teamData';
import { restoreConnection } from './lib/session';
import { useGitProgressSync } from './lib/gitSync';
import { answerMcpBootstrap, listPendingMcpBootstraps, type PendingBootstrap } from './lib/mcpBootstrapConsent';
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
    tokenRestore
  } = useStore();
  const [showAddTeam, setShowAddTeam] = useState(false);
  const [hydrated, setHydrated] = useState(() => useStore.persist.hasHydrated());
  const [bootstrapRequest, setBootstrapRequest] = useState<PendingBootstrap | null>(null);

  useEffect(() => {
    void requestTrayNotificationPermission();
  }, []);

  useEffect(() => {
    if (connections.length === 0) {
      setBootstrapRequest(null);
      return;
    }
    let cancelled = false;
    const refresh = () => {
      listPendingMcpBootstraps()
        .then((pending) => {
          if (!cancelled) setBootstrapRequest(pending[0] || null);
        })
        .catch(() => {
          if (!cancelled) setBootstrapRequest(null);
        });
    };
    refresh();
    const timer = window.setInterval(refresh, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [connections.length]);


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
  }, [connectionKey, projectEventKey]);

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

  const needsReconnect = !!(activeConnection && !activeConnection.token && tokenRestore[activeConnection.id] === 'missing');
  
  return (
    <div className="container">
      <UpdateBanner />
      <div className="file-manager-main">
        <ErrorBanner message={sessionNotice} onRetry={() => setSessionNotice(null)} retryLabel="知道了" />
        <ErrorBanner message={activeConnectionId ? teamData[activeConnectionId]?.realtimeError : null} />
        {activeConnection && !activeConnection.token && tokenRestore[activeConnection.id] !== 'missing' && (
          <div className="loading">正在恢复登录状态...</div>
        )}
        {activeConnection && (
          <FileManagerApp 
            connection={activeConnection} 
            onAddTeam={() => setShowAddTeam(true)}
            needsReconnect={needsReconnect}
          />
        )}
      </div>
      {showAddTeam && <AddTeamModal onClose={() => setShowAddTeam(false)} />}
      {bootstrapRequest && (
        <McpBootstrapConsentModal
          request={bootstrapRequest}
          onAgree={() => {
            const root = bootstrapRequest.root;
            void answerMcpBootstrap(root, 'granted').finally(() => setBootstrapRequest(null));
          }}
          onDecline={() => {
            const root = bootstrapRequest.root;
            void answerMcpBootstrap(root, 'denied').finally(() => setBootstrapRequest(null));
          }}
          onDismiss={() => setBootstrapRequest(null)}
        />
      )}
    </div>
  );
}

export default App;
