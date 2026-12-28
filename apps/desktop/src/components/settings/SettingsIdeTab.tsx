import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { platform } from '@tauri-apps/plugin-os';
import { useStore } from '../../store';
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
} from '../../lib/ideConfig';
import { quarantineHint, FIRST_LAUNCH_NOTE, type QuarantineStatus } from '../../lib/quarantineCore';
import { summarizeWslTag } from '../../lib/wslMcp';
import { fetchConnectedAgents, type TeamMemberInfo } from '../../lib/teamMembers';
import { loadMcpAgentChoices, saveMcpAgentChoice, type McpAgentChoice } from '../../lib/mcpAgentChoice';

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

export default function SettingsIdeTab() {
  const { connections, activeConnectionId } = useStore();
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
  }, []);

  useEffect(() => {
    void refreshIdes();
  }, [connections, activeConnectionId, showWsl]);

  useEffect(() => {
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
  }, [connections]);

  useEffect(() => () => {
    if (ideMessageTimer.current != null) window.clearTimeout(ideMessageTimer.current);
  }, []);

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
      showIdeResult(
        result.success,
        result.message,
        result.quarantine && (result.quarantine.appQuarantined || result.quarantine.mcpQuarantined)
          ? { lingerSuccessMs: 120_000 }
          : undefined
      );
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

  return (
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
  );
}
