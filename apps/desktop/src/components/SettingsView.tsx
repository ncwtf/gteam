import { useState, useEffect, type CSSProperties } from 'react';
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
  configureWslCursor,
  removeIde,
  statusLabel,
  type IdeConfigStatus,
  type IdeId,
  type IdeInspection,
  type WslCursorInspection,
} from '../lib/ideConfig';
import { platform } from '@tauri-apps/plugin-os';
import {
  checkForUpdate,
  formatProgress,
  formatVersion,
  getCurrentVersion,
  installAndRelaunch,
} from '../lib/updater';
import { rememberToken, forgetToken } from '../lib/session';
import {
  changeProjectSyncRoot,
  chooseLocalDirectory,
  loadSyncRoots,
  type LocalSyncRoots
} from '../lib/localSyncUi';
import { ROLE_PROMPT_ROLES, fetchRoleInitialPrompt } from '../lib/rolePrompts';

function SettingsView({ onSyncRootsChange }: { onSyncRootsChange?: (roots: LocalSyncRoots) => void } = {}) {
  const { connections, activeConnectionId, getActiveConnection, removeConnection, updateConnection, teamData } = useStore();
  const activeConnection = getActiveConnection();
  const [activeTab, setActiveTab] = useState<'team' | 'ide' | 'git' | 'sync' | 'prompts' | 'about'>('team');
  const [syncRoots, setSyncRoots] = useState<LocalSyncRoots>({});
  const [syncMessage, setSyncMessage] = useState('');
  const [syncMessageOk, setSyncMessageOk] = useState(true);
  const [syncBusy, setSyncBusy] = useState<string | null>(null);
  const [promptMessage, setPromptMessage] = useState('');
  const [promptSource, setPromptSource] = useState('');
  const [ideMessage, setIdeMessage] = useState('');
  const [ideMessageOk, setIdeMessageOk] = useState(true);
  const [ideInspections, setIdeInspections] = useState<IdeInspection[]>([]);
  const [ideBusy, setIdeBusy] = useState<IdeId | null>(null);
  const [wslInspections, setWslInspections] = useState<WslCursorInspection[]>([]);
  const [wslBusy, setWslBusy] = useState<string | null>(null);
  const [showWsl, setShowWsl] = useState(false);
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
      try {
        setWslInspections(await inspectWslCursor(connections, activeConnectionId));
      } catch (error) {
        console.warn('读取 WSL Cursor 配置失败', error);
      }
    }
  };

  useEffect(() => {
    if (activeTab !== 'ide') return;
    let cancelled = false;
    (async () => {
      try {
        const os = await platform();
        if (!cancelled) setShowWsl(os === 'windows');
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
    let cancelled = false;
    loadSyncRoots().then((roots) => {
      if (!cancelled) setSyncRoots(roots);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [activeTab, activeConnectionId]);

  const showIdeResult = (success: boolean, message: string) => {
    setIdeMessageOk(success);
    setIdeMessage(message);
    setTimeout(() => setIdeMessage(''), 5000);
  };

  const handleConfigureIde = async (id: IdeId) => {
    setIdeBusy(id);
    const result = await configureIde(id, connections, activeConnectionId);
    showIdeResult(result.success, result.message);
    await refreshIdes();
    setIdeBusy(null);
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
      setUpdateMessage('暂时无法检查更新');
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
      console.warn('安装更新失败', error);
      setUpdateMessage('更新失败');
      setInstallingUpdate(false);
    }
  };

  return (
    <div>
      <div className="header">
        <h1>设置</h1>
      </div>

      <div style={{ display: 'flex', gap: '8px', marginBottom: '24px' }}>
        <button
          className={activeTab === 'team' ? 'btn' : 'btn btn-secondary'}
          onClick={() => setActiveTab('team')}
        >
          团队管理
        </button>
        <button
          className={activeTab === 'ide' ? 'btn' : 'btn btn-secondary'}
          onClick={() => setActiveTab('ide')}
        >
          IDE 连接
        </button>
        <button
          className={activeTab === 'git' ? 'btn' : 'btn btn-secondary'}
          onClick={() => setActiveTab('git')}
        >
          Git 监控
        </button>
        <button
          className={activeTab === 'sync' ? 'btn' : 'btn btn-secondary'}
          onClick={() => setActiveTab('sync')}
        >
          本地同步
        </button>
        <button
          className={activeTab === 'prompts' ? 'btn' : 'btn btn-secondary'}
          onClick={() => setActiveTab('prompts')}
        >
          角色提示词
        </button>
        <button
          className={activeTab === 'about' ? 'btn' : 'btn btn-secondary'}
          onClick={() => setActiveTab('about')}
        >
          关于
        </button>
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
                  ) : (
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
                    {teamData[activeConnection.id]?.serverOnline === true ? (
                      <span style={{ color: '#0a0' }}>● 在线</span>
                    ) : teamData[activeConnection.id]?.serverOnline === false ? (
                      <span style={{ color: '#c00' }}>● 离线</span>
                    ) : (
                      <span style={{ color: '#888' }}>○ 检测中...</span>
                    )}
                    {teamData[activeConnection.id]?.ws && (
                      <span style={{ marginLeft: 8, fontSize: '12px', color: 'var(--text-secondary)' }}>
                        (WebSocket 已连接)
                      </span>
                    )}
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
                            
                            // Clean up old token (don't block on failure)
                            const forgetNotice = await forgetToken(oldUrl);
                            if (forgetNotice) {
                              console.warn('清理旧 token 时出现提示:', forgetNotice);
                            }
                          }
                          
                          updateConnection(activeConnection.id, { serverUrl: finalUrl });
                          setEditingTeam(false);
                          setTeamMessage('服务器地址已更新，重新连接中...');
                          setTeamMessageOk(true);
                          
                          // Reconnect WebSocket with new URL
                          setTimeout(() => {
                            const { disconnectWebSocket, connectWebSocket } = useStore.getState();
                            disconnectWebSocket(activeConnection.id);
                            setTimeout(() => connectWebSocket(activeConnection.id), 500);
                          }, 100);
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

          <div className="card">
            <div className="card-title">🔌 IDE MCP 配置</div>
            <div className="card-content" style={{ marginBottom: '16px' }}>
              把当前 {connections.length} 个团队写进 IDE 的用户级 MCP 配置。程序随 gteam 一起安装，不需要本机另装 Node.js，也不会指向源码目录。已有的 gteam 项会被更新，其他 MCP 服务器保持原样。
            </div>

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

          {showWsl && (
            <div className="card" style={{ marginTop: '16px' }}>
              <div className="card-title">WSL 中的 Cursor</div>
              <div className="card-content" style={{ marginBottom: '16px', color: 'var(--text-secondary)', lineHeight: 1.6 }}>
                把同一套 MCP 工具写进 WSL 发行版的 ~/.cursor/mcp.json，并安装 Linux 版 gteam-mcp。服务地址会写成 WSL 能解析的 IP，不只写 qkk.local。mcp.json 里不写令牌；令牌放在 Windows 凭据管理器，WSL 里通过 Windows 的 gteam-cred 读取，不会在发行版里再写明文凭据文件。
              </div>
              {wslInspections.length === 0 ? (
                <div className="card-content">没有发现 WSL 发行版。若已安装 WSL，请确认本机可以运行 wsl.exe。</div>
              ) : wslInspections.map((item) => (
                <div key={item.distro.name} style={{ marginBottom: '16px', padding: '16px', backgroundColor: 'var(--bg-secondary)', borderRadius: '8px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'start', gap: '12px' }}>
                    <div>
                      <h3 style={{ marginBottom: '4px', fontSize: '16px', fontWeight: 600 }}>
                        {item.distro.name}{item.distro.isDefault ? '（默认）' : ''}
                        <span style={statusStyle(item.status)}>{statusLabel(item.status)}</span>
                      </h3>
                      <div style={{ fontSize: '14px', color: 'var(--text-secondary)' }}>
                        {item.distro.running ? '正在运行' : '未运行'} · 配置文件: <code style={{ backgroundColor: 'white', padding: '2px 6px', borderRadius: '4px' }}>{item.configPath}</code>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn"
                      style={{ fontSize: '14px', padding: '8px 16px', flexShrink: 0 }}
                      disabled={wslBusy !== null || connections.length === 0}
                      onClick={async () => {
                        setWslBusy(item.distro.name);
                        const result = await configureWslCursor(item.distro.name, connections, activeConnectionId);
                        showIdeResult(result.success, result.message);
                        await refreshIdes();
                        setWslBusy(null);
                      }}
                    >
                      {wslBusy === item.distro.name ? '写入中...' : configureLabel(item.status)}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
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
          <div className="card">
            <div className="card-title">项目组本地路径</div>
            <div className="card-content" style={{ color: 'var(--text-secondary)', marginBottom: '16px', lineHeight: 1.6 }}>
              为每个项目组选择一个本地目录。已经同步过的文件会显示绿色对号，右键可以打开对应的本地文件夹。修改路径后，会把原目录里已有的同步文件搬到新位置；如遇同名文件，不会覆盖，而是另存为「来自旧目录」。
            </div>
            {!activeConnection ? (
              <div className="card-content">请先加入或选择一个团队。</div>
            ) : (teamData[activeConnection.id]?.projects || []).length === 0 ? (
              <div className="card-content">当前团队还没有项目组。</div>
            ) : (
              (teamData[activeConnection.id]?.projects || []).map((project) => (
                <div key={project.id} className="sync-path-row">
                  <div>
                    <div className="sync-path-name">{project.name}</div>
                    <div className="sync-path-value">{syncRoots[project.id] || '尚未设置本地路径'}</div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={syncBusy === project.id}
                    onClick={async () => {
                      setSyncMessage('');
                      try {
                        const selected = await chooseLocalDirectory(`选择「${project.name}」的本地同步目录`);
                        if (!selected) return;
                        setSyncBusy(project.id);
                        const result = await changeProjectSyncRoot(project.id, selected);
                        setSyncRoots(result.roots);
                        onSyncRootsChange?.(result.roots);
                        setSyncMessageOk(true);
                        if (result.moved) {
                          setSyncMessage(result.warning ? `已改到新路径，并搬移已有文件。${result.warning}` : '已改到新路径，并把已同步文件搬了过去。');
                        } else {
                          setSyncMessage(result.warning || '已保存本地路径。');
                        }
                      } catch (error) {
                        setSyncMessageOk(false);
                        setSyncMessage(error instanceof Error ? error.message : '设置本地路径失败');
                      } finally {
                        setSyncBusy(null);
                      }
                    }}
                  >
                    {syncBusy === project.id ? '处理中...' : (syncRoots[project.id] ? '修改路径' : '选择路径')}
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {activeTab === 'prompts' && (
        <div>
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

      {activeTab === 'about' && (
        <div>
          <div className="card">
            <div className="card-title">关于 gteam (God Team)</div>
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
                gteam (God Team) 是一个去中心化的团队协作工具，采用 Discord 风格的多团队架构。每个团队自托管独立服务器，桌面客户端可同时连接多个团队，帮助团队成员和他们的 AI 助手之间无缝共享上下文信息。
              </p>
            </div>
          </div>
        </div>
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
