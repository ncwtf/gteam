import { useEffect, useRef, useState } from 'react';
import axios from 'axios';
import { platform } from '@tauri-apps/plugin-os';
import { normalizeServerUrl } from '@gteam/shared';
import { useStore } from '../../store';
import { confirmAction } from '../../lib/confirmDialog';
import { checkServerConnection, insecureHttpHint } from '../../lib/connectionCheck';
import { serverStatusView, shouldClearStaleTeamMessage } from '../../lib/serverStatus';
import { rememberToken, forgetLocalToken } from '../../lib/session';
import { refreshTeamInfo, reloadProjects } from '../../lib/teamData';

export default function SettingsTeamTab() {
  const { connections, activeConnectionId, getActiveConnection, removeConnection, updateConnection, teamData } = useStore();
  const activeConnection = getActiveConnection();
  const [editingTeam, setEditingTeam] = useState(false);
  const [editServerUrl, setEditServerUrl] = useState('');
  const [teamMessage, setTeamMessage] = useState('');
  const [teamMessageOk, setTeamMessageOk] = useState(true);
  const activeAuthFailed = useStore((state) => Boolean(activeConnectionId && state.authFailed[activeConnectionId]));
  const prevAuthFailedRef = useRef(activeAuthFailed);

  useEffect(() => {
    // 重新登录成功后，清掉「服务器可达，但登录已失效…」这类残留提示
    if (shouldClearStaleTeamMessage(prevAuthFailedRef.current, activeAuthFailed, teamMessageOk)) setTeamMessage('');
    prevAuthFailedRef.current = activeAuthFailed;
  }, [activeAuthFailed, teamMessageOk]);

  return (
    <div>
      {teamMessage && (
        <div
          className="card"
          style={{
            marginBottom: '16px',
            backgroundColor: teamMessageOk ? 'var(--bg-secondary)' : '#fee',
            color: teamMessageOk ? 'var(--text-primary)' : '#c00'
          }}
        >
          {teamMessage}
        </div>
      )}

      <div className="card">
        <div className="card-title">当前团队</div>
        {activeConnection ? (
          <div className="card-content">
            <div style={{ marginBottom: '12px' }}>
              <div style={{ fontSize: '14px', color: 'var(--text-secondary)', marginBottom: '4px' }}>团队名称</div>
              <div style={{ fontSize: '16px', fontWeight: 600 }}>{activeConnection.teamName}</div>
            </div>
            <div style={{ marginBottom: '12px' }}>
              <div style={{ fontSize: '14px', color: 'var(--text-secondary)', marginBottom: '4px' }}>服务器地址</div>
              {editingTeam ? (
                <input
                  type="text"
                  value={editServerUrl}
                  onChange={(e) => setEditServerUrl(e.target.value)}
                  placeholder="https://..."
                  style={{
                    width: '100%',
                    padding: '6px 12px',
                    fontSize: '14px',
                    border: '1px solid var(--border-color)',
                    borderRadius: '4px'
                  }}
                />
              ) : null}
              {editingTeam && insecureHttpHint(editServerUrl.trim(), typeof navigator !== 'undefined' ? navigator.userAgent : '') ? (
                <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '4px' }}>
                  {insecureHttpHint(editServerUrl.trim(), typeof navigator !== 'undefined' ? navigator.userAgent : '')}
                </div>
              ) : null}
              {editingTeam ? null : (
                <div style={{ fontSize: '14px' }}>{activeConnection.serverUrl}</div>
              )}
            </div>
            <div style={{ marginBottom: '12px' }}>
              <div style={{ fontSize: '14px', color: 'var(--text-secondary)', marginBottom: '4px' }}>用户</div>
              <div style={{ fontSize: '14px' }}>
                {activeConnection.userName || activeConnection.email}
                {activeConnection.isAdmin && <span style={{ marginLeft: 8, color: 'var(--accent)' }}>（管理员）</span>}
              </div>
            </div>
            <div style={{ marginBottom: '12px' }}>
              <div style={{ fontSize: '14px', color: 'var(--text-secondary)', marginBottom: '4px' }}>服务器状态</div>
              <div style={{ fontSize: '14px' }}>
                {(() => {
                  const bucket = teamData[activeConnection.id];
                  const view = serverStatusView({
                    authFailed: activeAuthFailed,
                    serverOnline: bucket?.serverOnline,
                    ws: Boolean(bucket?.ws)
                  });
                  const serverVersion = bucket?.serverHealth?.version;
                  return (
                    <>
                      <span style={{ color: view.color }}>{view.label}</span>
                      {view.showWs && (
                        <span style={{ marginLeft: 8, fontSize: '12px', color: 'var(--text-secondary)' }}>
                          (WebSocket 已连接)
                        </span>
                      )}
                      {serverVersion && (
                        <span style={{ marginLeft: 8, fontSize: '12px', color: 'var(--text-secondary)' }}>
                          服务端 v{serverVersion.replace(/^v/i, '')}
                        </span>
                      )}
                    </>
                  );
                })()}
              </div>
            </div>
            <div style={{ display: 'flex', gap: '8px', marginTop: '16px' }}>
              {editingTeam ? (
                <>
                  <button
                    className="btn"
                    onClick={async () => {
                      const normalizedUrl = editServerUrl.trim();
                      if (!normalizedUrl) {
                        setTeamMessage('服务器地址不能为空');
                        setTeamMessageOk(false);
                        return;
                      }

                      const finalUrl = normalizeServerUrl(normalizedUrl);
                      if (!finalUrl) {
                        setTeamMessage('服务器地址格式无效');
                        setTeamMessageOk(false);
                        return;
                      }

                      const oldUrl = activeConnection.serverUrl;
                      const urlChanged = finalUrl !== oldUrl;

                      // Migrate token if URL changed
                      if (urlChanged && activeConnection.token) {
                        const notice = await rememberToken(finalUrl, activeConnection.token);
                        if (notice) {
                          setTeamMessage(notice);
                          setTeamMessageOk(false);
                        }

                        // 只清本机旧地址条目；不能在服务端作废——令牌已迁到新地址继续使用（同一台服务器换地址时会被自己作废）
                        const forgetNotice = await forgetLocalToken(oldUrl);
                        if (forgetNotice) {
                          console.warn('清理旧 token 时出现提示:', forgetNotice);
                        }
                      }

                      updateConnection(activeConnection.id, { serverUrl: finalUrl });
                      setEditingTeam(false);
                      setTeamMessage('服务器地址已更新，正在检查连接...');
                      setTeamMessageOk(true);

                      const { disconnectWebSocket, connectWebSocket, setRealtimeError, setAuthFailed, probeServerHealth } = useStore.getState();
                      disconnectWebSocket(activeConnection.id);
                      setRealtimeError(activeConnection.id, null);
                      let os: string | null = null;
                      try { os = platform(); } catch { os = null; }
                      const result = await checkServerConnection(
                        (url, config) => axios.get(url, config),
                        finalUrl,
                        activeConnection.token,
                        os
                      );
                      setTeamMessage(result.ok ? `${result.message}，实时连接已重连。` : result.message);
                      setTeamMessageOk(result.ok);
                      if (result.ok) {
                        setAuthFailed(activeConnection.id, false);
                        const updated = useStore.getState().connections.find((item) => item.id === activeConnection.id);
                        connectWebSocket(activeConnection.id);
                        void probeServerHealth(activeConnection.id);
                        if (updated) {
                          void reloadProjects(updated);
                          void refreshTeamInfo(updated);
                        }
                      } else if (result.kind === 'auth') {
                        // 显示顶部「重新登录」表单
                        setAuthFailed(activeConnection.id, true);
                      } else {
                        void probeServerHealth(activeConnection.id);
                      }
                    }}
                  >
                    保存
                  </button>
                  <button
                    className="btn btn-secondary"
                    onClick={() => {
                      setEditingTeam(false);
                      setEditServerUrl(activeConnection.serverUrl);
                    }}
                  >
                    取消
                  </button>
                </>
              ) : (
                <>
                  <button
                    className="btn btn-secondary"
                    onClick={() => {
                      setEditingTeam(true);
                      setEditServerUrl(activeConnection.serverUrl);
                    }}
                  >
                    编辑服务器地址
                  </button>
                  <button
                    className="btn btn-secondary"
                    title="令牌失效、认证失败或换了账号时，重新输入密码登录"
                    onClick={() => {
                      useStore.getState().setAuthFailed(activeConnection.id, true);
                      setTeamMessage('请在页面顶部的「重新登录」表单里输入密码。');
                      setTeamMessageOk(true);
                    }}
                  >
                    重新登录
                  </button>
                  <button
                    className="btn btn-secondary"
                    style={{ color: '#c00' }}
                    onClick={() => {
                      void confirmAction({
                        title: '退出团队',
                        message: `确认要退出团队「${activeConnection.teamName}」吗？\n\n这将从本机移除该团队的连接信息。`,
                        confirmText: '退出团队',
                        danger: true
                      }).then((confirmed) => {
                        if (!confirmed) return;
                        removeConnection(activeConnection.id);
                        setTeamMessage('已退出团队');
                        setTeamMessageOk(true);
                      });
                    }}
                  >
                    退出团队
                  </button>
                </>
              )}
            </div>
          </div>
        ) : (
          <div className="card-content">
            <div style={{ color: 'var(--text-secondary)' }}>未选择团队</div>
          </div>
        )}
      </div>

      {connections.length > 1 && (
        <div className="card" style={{ marginTop: '16px' }}>
          <div className="card-title">所有团队</div>
          <div className="card-content">
            {connections.map((conn) => (
              <div
                key={conn.id}
                style={{
                  padding: '12px',
                  marginBottom: '8px',
                  backgroundColor: conn.id === activeConnectionId ? 'var(--accent)' : 'var(--bg-secondary)',
                  color: conn.id === activeConnectionId ? 'white' : 'inherit',
                  borderRadius: '4px',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center'
                }}
              >
                <div>
                  <div style={{ fontWeight: 600 }}>{conn.teamName}</div>
                  <div style={{ fontSize: '12px', opacity: 0.8 }}>{conn.serverUrl}</div>
                </div>
                <div style={{ fontSize: '12px' }}>
                  {teamData[conn.id]?.serverOnline === true ? (
                    <span style={{ color: conn.id === activeConnectionId ? 'white' : '#0a0' }}>● 在线</span>
                  ) : teamData[conn.id]?.serverOnline === false ? (
                    <span style={{ color: conn.id === activeConnectionId ? '#fcc' : '#c00' }}>● 离线</span>
                  ) : (
                    <span style={{ opacity: 0.6 }}>○ 检测中</span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
