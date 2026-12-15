import { useState, useEffect, useRef, type CSSProperties } from 'react';
import type { Update } from '@tauri-apps/plugin-updater';
import { normalizeServerUrl } from '@gteam/shared';
import { createApiClient, useStore } from '../store';
import InviteCard from './InviteCard';
import GitMonitorPanel from './GitMonitorPanel';
import {
  configureIde,
  copyIdeConfig,
  inspectIdes,
  inspectWslCursor,
  removeIde,
  statusLabel,
  type IdeConfigStatus,
  type IdeId,
  type IdeInspection,
  type WslCursorInspection,
  fetchQuarantineStatus,
} from '../lib/ideConfig';
import { quarantineHint, FIRST_LAUNCH_NOTE, type QuarantineStatus } from '../lib/quarantineCore';
import { summarizeWslTag } from '../lib/wslMcp';
import { platform } from '@tauri-apps/plugin-os';
import {
  checkForUpdate,
  describeUpdateError,
  formatProgress,
  formatVersion,
  getCurrentVersion,
  installAndRelaunch,
} from '../lib/updater';
import { rememberToken, forgetLocalToken } from '../lib/session';
import axios from 'axios';
import { checkServerConnection, insecureHttpHint } from '../lib/connectionCheck';
import { serverStatusView, shouldClearStaleTeamMessage } from '../lib/serverStatus';
import { refreshTeamInfo, reloadProjects } from '../lib/teamData';
import { chooseLocalDirectory, openLocalFolder } from '../lib/localSyncUi';
import {
  changeGlobalSyncRoot,
  loadSyncState,
  projectSyncPathFromState,
  setProjectSyncEnabled,
  type LocalSyncState
} from '../lib/localSyncState';
import { ROLE_PROMPT_ROLES, fetchRoleInitialPrompt } from '../lib/rolePrompts';
import { WORK_ROLES, fetchMyWorkRole, setMyWorkRole } from '../lib/memberRole';
import FeedbackModal from './FeedbackModal';
import { SHORTCUTS, SHORTCUT_EVENT, consumeRequestedSettingsTab, peekRequestedSettingsTab, formatShortcut, shortcutPlatform } from '../lib/shortcuts';
import TeamMembersPanel from './TeamMembersPanel';
import AgentActivityPanel from './AgentActivityPanel';
import { fetchConnectedAgents, type TeamMemberInfo } from '../lib/teamMembers';
import { loadMcpAgentChoices, saveMcpAgentChoice, type McpAgentChoice } from '../lib/mcpAgentChoice';

function SettingsView({ onSyncStateChange }: { onSyncStateChange?: (state: LocalSyncState) => void } = {}) {
  const { connections, activeConnectionId, getActiveConnection, removeConnection, updateConnection, teamData } = useStore();
  const activeConnection = getActiveConnection();
  type SettingsTab = 'team' | 'members' | 'agents' | 'ide' | 'git' | 'sync' | 'prompts' | 'shortcuts' | 'about';
  const [activeTab, setActiveTab] = useState<SettingsTab>(() => (peekRequestedSettingsTab() === 'shortcuts' ? 'shortcuts' : 'team'));
  useEffect(() => {
    if (consumeRequestedSettingsTab() === 'shortcuts') setActiveTab('shortcuts');
    const onShortcut = (event: Event) => {
      if ((event as CustomEvent).detail === 'shortcut-help') {
        consumeRequestedSettingsTab();
        setActiveTab('shortcuts');
      }
    };
    window.addEventListener(SHORTCUT_EVENT, onShortcut);
    return () => window.removeEventListener(SHORTCUT_EVENT, onShortcut);
  }, []);
  const [syncState, setSyncState] = useState<LocalSyncState>({
    version: 2,
    globalRoot: null,
    enabledProjectIds: [],
    legacyRoots: {}
  });
  const shortcutOs = shortcutPlatform((() => { try { return platform(); } catch { return null; } })());
  const [syncMessage, setSyncMessage] = useState('');
  const [syncMessageOk, setSyncMessageOk] = useState(true);
  const [syncBusy, setSyncBusy] = useState<string | null>(null);
  const [showFeedback, setShowFeedback] = useState(false);
  const [myRole, setMyRole] = useState('');
  const [roleMessage, setRoleMessage] = useState('');
  const [roleBusy, setRoleBusy] = useState(false);
  const [promptMessage, setPromptMessage] = useState('');
  const [promptSource, setPromptSource] = useState('');
  const [ideMessage, setIdeMessage] = useState('');
  const [ideMessageOk, setIdeMessageOk] = useState(true);
  const [ideInspections, setIdeInspections] = useState<IdeInspection[]>([]);
  const [ideBusy, setIdeBusy] = useState<IdeId | null>(null);
  const [wslInspections, setWslInspections] = useState<WslCursorInspection[]>([]);
  const [wslChecking, setWslChecking] = useState(false);
  const [wslInspectError, setWslInspectError] = useState('');
  const [showWsl, setShowWsl] = useState(false);
  const [isMac, setIsMac] = useState(false);
  const [quarantine, setQuarantine] = useState<QuarantineStatus | null>(null);
  const [quarantineCopied, setQuarantineCopied] = useState(false);
  const ideMessageTimer = useRef<number | null>(null);
  const [mcpAgentChoices, setMcpAgentChoices] = useState<Record<string, McpAgentChoice>>({});
  const [mcpAgentsByConnection, setMcpAgentsByConnection] = useState<Record<string, TeamMemberInfo[]>>({});
  const [mcpAgentsNote, setMcpAgentsNote] = useState('');
  const [appVersion, setAppVersion] = useState('…');
  const [updateMessage, setUpdateMessage] = useState('');
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [availableUpdate, setAvailableUpdate] = useState<Update | null>(null);
  
  // Team management state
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

  useEffect(() => {
    getCurrentVersion().then((version) => {
      setAppVersion(version ? formatVersion(version) : '未知');
    });
  }, []);

  const refreshIdes = async () => {
    try {
      setIdeInspections(await inspectIdes(connections, activeConnectionId));
    } catch (error) {
      console.warn('读取 IDE 配置失败', error);
    }
    if (showWsl) {
      setWslChecking(true);
      try {
        setWslInspections(await inspectWslCursor(connections, activeConnectionId));
        setWslInspectError('');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setWslInspections([]);
        setWslInspectError(message || '读取 WSL 配置失败');
      } finally {
        setWslChecking(false);
      }
    }
  };

  useEffect(() => {
    if (activeTab !== 'ide') return;
    let cancelled = false;
    (async () => {
      try {
        const os = await platform();
        if (!cancelled) {
          const windows = os === 'windows';
          setShowWsl(windows);
          setIsMac(os === 'macos');
          if (windows) setWslChecking(true);
        }
        if (os === 'macos') {
          const status = await fetchQuarantineStatus();
          if (!cancelled) setQuarantine(status);
        }
      } catch {
        if (!cancelled) setShowWsl(false);
      }
    })();
    return () => { cancelled = true; };
  }, [activeTab]);

  useEffect(() => {
    if (activeTab !== 'ide') return;
    refreshIdes();
  }, [activeTab, connections, activeConnectionId, showWsl]);

  useEffect(() => {
    if (activeTab !== 'ide') return;
    setMcpAgentChoices(loadMcpAgentChoices());
    let cancelled = false;
    (async () => {
      const next: Record<string, TeamMemberInfo[]> = {};
      const notes: string[] = [];
      for (const connection of connections) {
        if (!connection.token) {
          next[connection.id] = [];
          continue;
        }
        try {
          const result = await fetchConnectedAgents(connection);
          if (cancelled) return;
          next[connection.id] = result.agents;
          if (result.unavailableReason) notes.push(`${connection.teamName || '团队'}：${result.unavailableReason}`);
        } catch (error) {
          if (cancelled) return;
          next[connection.id] = [];
          notes.push(`${connection.teamName || '团队'}：${error instanceof Error ? error.message : '加载 AI 成员失败'}`);
        }
      }
      if (!cancelled) {
        setMcpAgentsByConnection(next);
        setMcpAgentsNote(notes.join(' '));
      }
    })();
    return () => { cancelled = true; };
  }, [activeTab, connections]);

  useEffect(() => {
    let cancelled = false;
    loadSyncState().then((state) => {
      if (!cancelled) {
        setSyncState(state);
        onSyncStateChange?.(state);
      }
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [activeTab, activeConnectionId]);

  useEffect(() => {
    let cancelled = false;
    if (!activeConnection?.token) {
      setMyRole('');
      return;
    }
    fetchMyWorkRole(activeConnection).then((role) => {
      if (!cancelled) setMyRole(role || '');
    }).catch(() => {
      if (!cancelled) setMyRole('');
    });
    return () => { cancelled = true; };
  }, [activeConnection?.id, activeConnection?.token]);

  const showIdeResult = (success: boolean, message: string, options?: { lingerSuccessMs?: number }) => {
    if (ideMessageTimer.current != null) {
      window.clearTimeout(ideMessageTimer.current);
      ideMessageTimer.current = null;
    }
    setIdeMessageOk(success);
    setIdeMessage(message);
    if (success) {
      const wait = options?.lingerSuccessMs ?? 20_000;
      ideMessageTimer.current = window.setTimeout(() => setIdeMessage(''), wait);
    }
  };

  const handleConfigureIde = async (id: IdeId) => {
    setIdeBusy(id);
    setIdeMessage('');
    try {
      const result = await configureIde(id, connections, activeConnectionId);
      if (result.quarantine) setQuarantine(result.quarantine);
      // 有警告时不要 20 秒后自动消失，用户需要时间复制命令
      showIdeResult(result.success, result.message, result.quarantine && (result.quarantine.appQuarantined || result.quarantine.mcpQuarantined) ? { lingerSuccessMs: 120_000 } : undefined);
      await refreshIdes();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      showIdeResult(false, message || '写入失败');
    } finally {
      setIdeBusy(null);
    }
  };

  const handleRemoveIde = async (id: IdeId) => {
    setIdeBusy(id);
    const result = await removeIde(id);
    showIdeResult(result.success, result.message);
    await refreshIdes();
    setIdeBusy(null);
  };

  const handleCopyIde = async (id: IdeId) => {
    try {
      await copyIdeConfig(id, connections, activeConnectionId);
      const name = ideInspections.find((ide) => ide.id === id)?.name ?? id;
      showIdeResult(true, `${name} 配置已复制到剪贴板`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      showIdeResult(false, `复制失败: ${message}`);
    }
  };

  const configureLabel = (status: IdeConfigStatus) => {
    if (status === 'needs_repair') return '修复';
    if (status === 'configured') return '更新配置';
    return '一键配置';
  };

  const handleCheckUpdate = async () => {
    setCheckingUpdate(true);
    setUpdateMessage('');
    const result = await checkForUpdate();
    if (result.status === 'latest') {
      setAvailableUpdate(null);
      setUpdateMessage('已是最新版本');
    } else if (result.status === 'update') {
      setAvailableUpdate(result.update);
      setUpdateMessage(`发现新版本 ${formatVersion(result.update.version)}`);
    } else {
      setAvailableUpdate(null);
      setUpdateMessage(result.reason?.message ?? '暂时无法检查更新');
    }
    setCheckingUpdate(false);
  };

  const handleInstallUpdate = async () => {
    if (!availableUpdate) return;
    setInstallingUpdate(true);
    setUpdateMessage('正在下载...');
    try {
      await installAndRelaunch(availableUpdate, (progress) => {
        setUpdateMessage(formatProgress(progress));
      });
    } catch (error) {
      const reason = describeUpdateError(error, 'install');
      console.warn('安装更新失败', reason.kind, reason.detail);
      setUpdateMessage(reason.message);
      setInstallingUpdate(false);
    }
  };

  const tabBtn = (id: typeof activeTab, label: string) => (
    <button
      type="button"
      className={`btn settings-nav-btn ${activeTab === id ? '' : 'btn-secondary'}`}
      onClick={() => setActiveTab(id)}
    >
      {label}
    </button>
  );

  const syncProjects = activeConnection
    ? (teamData[activeConnection.id]?.projects || []).map((project) => ({
        projectId: project.id,
        projectName: project.name,
        teamName: activeConnection.teamName || '团队',
        teamId: activeConnection.teamId
      }))
    : [];

  return (
    <div className="settings-layout">
      <aside className="settings-nav">
        {tabBtn('team', '团队管理')}
        {tabBtn('members', '成员')}
        {tabBtn('agents', '代理动态')}
        {tabBtn('ide', 'IDE 连接')}
        {tabBtn('git', 'Git 监控')}
        {tabBtn('sync', '本地同步')}
        {tabBtn('prompts', '角色提示词')}
        {tabBtn('shortcuts', '快捷键')}
        {tabBtn('about', '关于')}
      </aside>

      <div className="settings-main">
      <div className="settings-header-row">
        <div className="header" style={{ marginBottom: 0 }}>
          <h1 style={{ margin: 0 }}>设置</h1>
        </div>
        <div className="settings-header-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={!activeConnection?.token}
            onClick={() => setShowFeedback(true)}
          >
            意见反馈
          </button>
        </div>
      </div>

      {activeTab === 'team' && (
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
                      const view = serverStatusView({
                        authFailed: activeAuthFailed,
                        serverOnline: teamData[activeConnection.id]?.serverOnline,
                        ws: Boolean(teamData[activeConnection.id]?.ws)
                      });
                      return (
                        <>
                          <span style={{ color: view.color }}>{view.label}</span>
                          {view.showWs && (
                            <span style={{ marginLeft: 8, fontSize: '12px', color: 'var(--text-secondary)' }}>
                              (WebSocket 已连接)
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
                          if (confirm(`确认要退出团队「${activeConnection.teamName}」吗？\n\n这将从本机移除该团队的连接信息。`)) {
                            removeConnection(activeConnection.id);
                            setTeamMessage('已退出团队');
                            setTeamMessageOk(true);
                          }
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
      )}

      {activeTab === 'members' && (
        activeConnection
          ? <TeamMembersPanel connection={activeConnection} />
          : <div className="card-content">请先加入或选择一个团队。</div>
      )}

      {activeTab === 'agents' && (
        activeConnection
          ? <AgentActivityPanel connection={activeConnection} />
          : <div className="card-content">请先加入或选择一个团队。</div>
      )}

      {activeTab === 'ide' && (
        <div>
          {ideMessage && (
            <div
              className="card"
              style={{
                backgroundColor: ideMessageOk ? '#e6f4ea' : '#fdecea',
                borderColor: ideMessageOk ? '#00aa00' : '#d93025',
                marginBottom: '16px',
              }}
            >
              {ideMessage}
            </div>
          )}

          {isMac && (() => {
            const hint = quarantineHint(quarantine, 'macos');
            if (!hint.show) return null;
            return (
              <div
                className="card"
                style={{
                  marginBottom: '16px',
                  backgroundColor: hint.urgent ? '#fff4e5' : undefined,
                  borderColor: hint.urgent ? '#e08600' : undefined,
                }}
              >
                <div className="card-title" style={{ fontSize: '14px' }}>{hint.title}</div>
                <div className="card-content" style={{ lineHeight: 1.6 }}>
                  <div>{hint.body}</div>
                  <div style={{ display: 'flex', gap: '8px', alignItems: 'center', marginTop: '8px', flexWrap: 'wrap' }}>
                    <code style={{ backgroundColor: 'white', padding: '4px 8px', borderRadius: '4px', wordBreak: 'break-all' }}>{hint.command}</code>
                    <button
                      className="btn btn-secondary"
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(hint.command);
                          setQuarantineCopied(true);
                          window.setTimeout(() => setQuarantineCopied(false), 3000);
                        } catch {
                          setQuarantineCopied(false);
                        }
                      }}
                    >
                      {quarantineCopied ? '已复制' : '复制命令'}
                    </button>
                  </div>
                  <div style={{ marginTop: '8px', color: 'var(--text-secondary)', fontSize: '12px' }}>{FIRST_LAUNCH_NOTE}</div>
                </div>
              </div>
            );
          })()}

          <div className="card">
            <div className="card-title" style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              🔌 IDE MCP 配置
              {showWsl && (() => {
                const tag = summarizeWslTag(wslInspections, wslChecking, wslInspectError);
                return tag ? (
                  <span
                    style={{
                      fontSize: '12px',
                      fontWeight: 500,
                      padding: '2px 8px',
                      borderRadius: '999px',
                      backgroundColor: tag.kind === 'ok' ? '#e8f5e9' : tag.kind === 'fail' ? '#fdecea' : 'var(--bg-tertiary, #eee)',
                      color: tag.kind === 'ok' ? '#1b5e20' : tag.kind === 'fail' ? '#c00' : 'var(--text-secondary)',
                    }}
                  >
                    {tag.label}
                  </span>
                ) : null;
              })()}
            </div>
            <div className="card-content" style={{ marginBottom: '16px' }}>
              把当前 {connections.length} 个团队写进 IDE 的用户级 MCP 配置。程序随 gteam 一起安装，不需要本机另装 Node.js，也不会指向源码目录。已有的 gteam 项会被更新，其他 MCP 服务器保持原样。
            </div>
            {showWsl ? (
              <div className="card-content" style={{ marginBottom: '16px', color: 'var(--text-secondary)' }}>
                检测到 WSL 时，一键配置会同时写入 Linux MCP，供 WSL 里的 AI 工具使用。
              </div>
            ) : null}
            {showWsl && wslInspectError ? (
              <div className="card-content" style={{ marginBottom: '16px', color: '#c00' }}>{wslInspectError}</div>
            ) : null}

            <div className="card-content" style={{ marginBottom: '16px', color: 'var(--text-secondary)', lineHeight: 1.6 }}>
              可为每个团队选一个已登记的 AI，写入配置里的 agentName / agentId。令牌仍由 MCP 换取，只放内存，不会写入配置文件或仓库。改完后请重新写入 IDE 配置。
            </div>
            {connections.length === 0 ? (
              <div className="card-content" style={{ marginBottom: '16px' }}>还没有已连接的团队。</div>
            ) : connections.map((connection) => {
              const agents = mcpAgentsByConnection[connection.id] || [];
              const chosen = mcpAgentChoices[connection.id];
              const selectedId = chosen?.agentId || '';
              const selectedInList = selectedId && agents.some((agent) => agent.userId === selectedId);
              return (
                <div key={connection.id} className="sync-path-row" style={{ marginBottom: '12px' }}>
                  <div style={{ flex: 1 }}>
                    <div className="sync-path-name">{connection.teamName || connection.serverUrl}</div>
                    <select
                      value={selectedId}
                      onChange={async (event) => {
                        const agentId = event.target.value;
                        const agent = agents.find((item) => item.userId === agentId);
                        const next = saveMcpAgentChoice(
                          connection.id,
                          agent ? { agentId: agent.userId, agentName: agent.name } : null,
                        );
                        setMcpAgentChoices(next);
                        await refreshIdes();
                        showIdeResult(true, '已保存 AI 选择。请重新写入 IDE 配置后生效；令牌不会写入配置文件。');
                      }}
                      style={{ marginTop: 6, maxWidth: 360, width: '100%', padding: '6px 8px' }}
                    >
                      <option value="">不对准 AI（不上报动态）</option>
                      {chosen && selectedId && !selectedInList && (
                        <option value={selectedId}>{chosen.agentName || selectedId}（已保存）</option>
                      )}
                      {agents.map((agent) => (
                        <option key={agent.userId} value={agent.userId}>
                          {agent.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              );
            })}
            {mcpAgentsNote && (
              <div className="card-content" style={{ marginBottom: '16px', color: 'var(--text-secondary)' }}>{mcpAgentsNote}</div>
            )}

            {ideInspections.map((ide) => (
              <div key={ide.id} style={{ marginBottom: '24px', padding: '16px', backgroundColor: 'var(--bg-secondary)', borderRadius: '8px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'start', gap: '12px' }}>
                  <div>
                    <h3 style={{ marginBottom: '4px', fontSize: '16px', fontWeight: 600 }}>
                      {ide.name}
                      <span style={statusStyle(ide.status)}>{statusLabel(ide.status)}</span>
                    </h3>
                    <div style={{ fontSize: '14px', color: 'var(--text-secondary)' }}>
                      {ide.description}
                    </div>
                    <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '4px' }}>
                      配置文件: <code style={{ backgroundColor: 'white', padding: '2px 6px', borderRadius: '4px' }}>{ide.configPath}</code>
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: '8px', flexShrink: 0 }}>
                    <button
                      onClick={() => handleConfigureIde(ide.id)}
                      className="btn"
                      style={{ fontSize: '14px', padding: '8px 16px' }}
                      disabled={ideBusy !== null || connections.length === 0}
                    >
                      {ideBusy === ide.id ? '写入中...' : configureLabel(ide.status)}
                    </button>
                    <button
                      onClick={() => handleRemoveIde(ide.id)}
                      className="btn btn-secondary"
                      style={{ fontSize: '14px', padding: '8px 16px' }}
                      disabled={ideBusy !== null || ide.status === 'unconfigured'}
                    >
                      移除
                    </button>
                    <button
                      onClick={() => handleCopyIde(ide.id)}
                      className="btn btn-secondary"
                      style={{ fontSize: '14px', padding: '8px 16px' }}
                      disabled={ideBusy !== null || connections.length === 0}
                    >
                      复制配置
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>

        </div>
      )}

      {activeTab === 'git' && <GitMonitorPanel />}

      {activeTab === 'sync' && (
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
      )}

      {activeTab === 'prompts' && (
        <div>
          <div className="card" style={{ marginBottom: '16px' }}>
            <div className="card-title">我的工作角色</div>
            <div className="card-content" style={{ color: 'var(--text-secondary)', marginBottom: '12px', lineHeight: 1.6 }}>
              每个登录用户为自己选择工作角色（不是管理员权限）。MCP 连接的 AI 也需要能选角色；查询/设置接口由霍金提供，桌面先接账号侧接口。
            </div>
            {roleMessage && (
              <div className="card-content" style={{ marginBottom: 12, color: roleMessage.includes('失败') || roleMessage.includes('尚未') ? '#c00' : 'var(--text-primary)' }}>
                {roleMessage}
              </div>
            )}
            <div className="form-group">
              <label>当前角色</label>
              <select
                value={myRole}
                disabled={!activeConnection?.token || roleBusy}
                onChange={async (event) => {
                  const next = event.target.value;
                  setMyRole(next);
                  if (!activeConnection) return;
                  setRoleBusy(true);
                  setRoleMessage('');
                  try {
                    const saved = await setMyWorkRole(activeConnection, next);
                    setMyRole(saved.role);
                    setRoleMessage(`已保存为「${saved.role}」`);
                  } catch (error) {
                    setRoleMessage(error instanceof Error ? error.message : '设置角色失败');
                  } finally {
                    setRoleBusy(false);
                  }
                }}
              >
                <option value="">未选择</option>
                {WORK_ROLES.map((role) => (
                  <option key={role} value={role}>{role}</option>
                ))}
              </select>
            </div>
          </div>
          {promptMessage && (
            <div className="card" style={{ marginBottom: '16px', backgroundColor: 'var(--bg-secondary)' }}>
              {promptMessage}{promptSource ? `（${promptSource}）` : ''}
            </div>
          )}
          <div className="card">
            <div className="card-title">按角色复制初始提示词</div>
            <div className="card-content" style={{ color: 'var(--text-secondary)', marginBottom: '16px', lineHeight: 1.6 }}>
              复制后可以贴到 Cursor 或其他 AI 工具里，作为该角色的初始约定，包括用 MCP 创建文档和目录、往指定目录上传文件，以及在项目里为 AGENTS.md 建软链接并写入 gitignore 排除。单篇文档仍可在预览里使用「复制 AI 提示词」。
            </div>
            {ROLE_PROMPT_ROLES.map((role) => (
              <div key={role} className="role-prompt-row">
                <div className="role-prompt-name">{role}</div>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={async () => {
                    const project = activeConnection ? (teamData[activeConnection.id]?.projects || [])[0] : undefined;
                    let source: 'server' | 'local' = 'local';
                    let text = '';
                    if (activeConnection && project) {
                      const api = createApiClient(activeConnection);
                      const result = await fetchRoleInitialPrompt(
                        (path) => api.get(path),
                        project.id,
                        role,
                        { teamName: activeConnection.teamName, projectName: project.name }
                      );
                      text = result.text;
                      source = result.source;
                    } else {
                      text = (await fetchRoleInitialPrompt(async () => ({ data: null }), 'local', role)).text;
                    }
                    try {
                      await navigator.clipboard.writeText(text);
                      setPromptMessage(`已复制「${role}」初始提示词`);
                      setPromptSource(source === 'server' ? '来自团队接口' : '本地模板');
                    } catch (error) {
                      setPromptMessage(error instanceof Error ? error.message : '复制失败');
                      setPromptSource('');
                    }
                  }}
                >
                  复制提示词
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {activeTab === 'shortcuts' && (
        <div className="card shortcuts-card">
          <div className="card-title">快捷键</div>
          <div className="card-content">
            <p style={{ color: 'var(--text-secondary)', marginTop: 0 }}>
              {shortcutOs === 'mac' ? 'macOS 用 ⌘；' : 'Windows / Linux 用 Ctrl；'}除「显示/隐藏主窗口」是全局快捷键外，其余在 gteam 窗口获得焦点时生效，在输入框里也能用。
            </p>
            <table className="shortcuts-table">
              <tbody>
                {SHORTCUTS.map((item) => (
                  <tr key={item.action}>
                    <td><kbd>{formatShortcut(item, shortcutOs)}</kbd></td>
                    <td>{item.label}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {activeTab === 'about' && (
        <div>
          <div className="card">
            <div className="card-title">关于 GTeam</div>
            <div className="card-content">
              <p style={{ marginBottom: '12px' }}>
                <strong>版本:</strong> {appVersion}
              </p>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center', marginBottom: '12px' }}>
                <button
                  className="btn"
                  onClick={handleCheckUpdate}
                  disabled={checkingUpdate || installingUpdate}
                >
                  {checkingUpdate ? '检查中...' : '检查更新'}
                </button>
                {availableUpdate && (
                  <button
                    className="btn btn-secondary"
                    onClick={handleInstallUpdate}
                    disabled={installingUpdate}
                  >
                    立即更新
                  </button>
                )}
              </div>
              {updateMessage && (
                <p style={{ marginBottom: '12px' }}>{updateMessage}</p>
              )}
              <p style={{ marginBottom: '12px' }}>
                <strong>已连接团队:</strong> {connections.length} 个
              </p>
              <p style={{ marginBottom: '12px' }}>
                <strong>当前团队:</strong> {activeConnection?.teamName}
              </p>
              <p style={{ marginBottom: '12px' }}>
                <strong>当前用户:</strong> {activeConnection?.userName}
              </p>
              {activeConnection && <InviteCard connection={activeConnection} />}
              <p style={{ color: 'var(--text-secondary)', lineHeight: 1.6, marginTop: '16px' }}>
                GTeam 是一个去中心化的团队协作工具，采用 Discord 风格的多团队架构。每个团队自托管独立服务器，桌面客户端可同时连接多个团队，帮助团队成员和他们的 AI 助手之间无缝共享上下文信息。
              </p>
            </div>
          </div>
        </div>
      )}
      </div>

      {showFeedback && activeConnection && (
        <FeedbackModal
          connection={activeConnection}
          onClose={() => setShowFeedback(false)}
        />
      )}
    </div>
  );
}

function statusStyle(status: IdeConfigStatus): CSSProperties {
  const color = status === 'configured' ? '#0d7a32' : status === 'needs_repair' ? '#b06000' : '#666';
  const background = status === 'configured' ? '#e6f4ea' : status === 'needs_repair' ? '#fff4e5' : '#f1f3f4';
  return {
    marginLeft: '8px',
    fontSize: '12px',
    fontWeight: 600,
    color,
    background,
    borderRadius: '999px',
    padding: '2px 8px',
    verticalAlign: 'middle',
  };
}

export default SettingsView;
