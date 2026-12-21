import { useEffect, useState } from 'react';
import { useStore } from '../store';
import type { LocalSyncState } from '../lib/localSyncState';
import { SHORTCUT_EVENT, consumeRequestedSettingsTab, peekRequestedSettingsTab } from '../lib/shortcuts';
import GitMonitorPanel from './GitMonitorPanel';
import TeamMembersPanel from './TeamMembersPanel';
import AgentActivityPanel from './AgentActivityPanel';
import FeedbackModal from './FeedbackModal';
import SettingsTeamTab from './settings/SettingsTeamTab';
import SettingsIdeTab from './settings/SettingsIdeTab';
import SettingsSyncTab from './settings/SettingsSyncTab';
import SettingsPromptsTab from './settings/SettingsPromptsTab';
import SettingsShortcutsTab from './settings/SettingsShortcutsTab';
import SettingsAboutTab from './settings/SettingsAboutTab';

type SettingsTab = 'team' | 'members' | 'agents' | 'ide' | 'git' | 'sync' | 'prompts' | 'shortcuts' | 'about';

function SettingsView({ onSyncStateChange }: { onSyncStateChange?: (state: LocalSyncState) => void } = {}) {
  const { getActiveConnection } = useStore();
  const activeConnection = getActiveConnection();
  const [activeTab, setActiveTab] = useState<SettingsTab>(() => (peekRequestedSettingsTab() === 'shortcuts' ? 'shortcuts' : 'team'));
  const [showFeedback, setShowFeedback] = useState(false);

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

  const tabBtn = (id: SettingsTab, label: string) => (
    <button
      type="button"
      className={`btn settings-nav-btn ${activeTab === id ? '' : 'btn-secondary'}`}
      onClick={() => setActiveTab(id)}
    >
      {label}
    </button>
  );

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

        {activeTab === 'team' && <SettingsTeamTab />}
        {activeTab === 'members' && activeConnection && <TeamMembersPanel connection={activeConnection} />}
        {activeTab === 'agents' && activeConnection && <AgentActivityPanel connection={activeConnection} />}
        {activeTab === 'ide' && <SettingsIdeTab />}
        {activeTab === 'git' && <GitMonitorPanel />}
        {activeTab === 'sync' && <SettingsSyncTab onSyncStateChange={onSyncStateChange} />}
        {activeTab === 'prompts' && <SettingsPromptsTab />}
        {activeTab === 'shortcuts' && <SettingsShortcutsTab />}
        {activeTab === 'about' && <SettingsAboutTab />}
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

export default SettingsView;
