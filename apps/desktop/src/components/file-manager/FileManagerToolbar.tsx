import type { RefObject } from 'react';
import type { TeamConnection } from '@gteam/shared';

interface FileManagerToolbarProps {
  connection: TeamConnection;
  connections: TeamConnection[];
  onSelectConnection: (id: string) => void;
  onAddTeam: () => void;
  onOpenRoleOnboarding: () => void;
  shareManagerOpen: boolean;
  onToggleShareManager: () => void;
  topView: 'files' | 'messages' | 'issues' | 'settings';
  onSelectTopView: (view: 'files' | 'messages' | 'issues' | 'settings') => void;
  unreadCount: number;
  searchQuery: string;
  onSearchChange: (value: string) => void;
  searchInputRef: RefObject<HTMLInputElement>;
}

export default function FileManagerToolbar({
  connection,
  connections,
  onSelectConnection,
  onAddTeam,
  onOpenRoleOnboarding,
  shareManagerOpen,
  onToggleShareManager,
  topView,
  onSelectTopView,
  unreadCount,
  searchQuery,
  onSearchChange,
  searchInputRef
}: FileManagerToolbarProps) {
  return (
    <div className="file-manager-toolbar">
      <div className="toolbar-left">
        <select
          className="team-switcher"
          value={connection.id}
          onChange={(e) => {
            const conn = connections.find((c) => c.id === e.target.value);
            if (conn) onSelectConnection(conn.id);
          }}
        >
          {connections.map((conn) => (
            <option key={conn.id} value={conn.id}>
              {conn.teamName || conn.userName || conn.serverUrl}
            </option>
          ))}
        </select>
        <button
          className="toolbar-button"
          onClick={onAddTeam}
          title="添加团队"
        >
          + 添加团队
        </button>
        <span className="toolbar-team-divider" aria-hidden="true" />
        <button
          type="button"
          className="toolbar-button"
          onClick={onOpenRoleOnboarding}
          title="选择角色、配置 MCP、生成项目规则文件（Ctrl/⌘+Shift+M）"
        >
          角色教程
        </button>
        <button
          type="button"
          className={`toolbar-button ${shareManagerOpen ? 'active' : ''}`}
          onClick={onToggleShareManager}
          aria-pressed={shareManagerOpen}
          title="查看全部已生成的分享链接：续期、改只读/读写、重新生成链接"
        >
          我的分享
        </button>
      </div>

      <div className="toolbar-center">
        <button
          className={`toolbar-button ${topView === 'files' ? 'active' : ''}`}
          onClick={() => onSelectTopView('files')}
        >
          文件
        </button>
        <button
          className={`toolbar-button ${topView === 'messages' ? 'active' : ''}`}
          onClick={() => onSelectTopView('messages')}
          style={{ position: 'relative' }}
        >
          消息
          {unreadCount > 0 && (
            <span className="unread-badge">{unreadCount}</span>
          )}
        </button>
        <button
          className={`toolbar-button ${topView === 'issues' ? 'active' : ''}`}
          onClick={() => onSelectTopView('issues')}
        >
          问题
        </button>
        <button
          className={`toolbar-button ${topView === 'settings' ? 'active' : ''}`}
          onClick={() => onSelectTopView('settings')}
        >
          设置
        </button>
      </div>

      <div className="toolbar-right">
        <input
          type="text"
          className="toolbar-search"
          ref={searchInputRef}
          placeholder="搜索...（Ctrl/⌘+K）"
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
        />
      </div>
    </div>
  );
}
