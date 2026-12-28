import { useState } from 'react';
import { platform } from '@tauri-apps/plugin-os';
import {
  SHORTCUTS,
  formatShortcut,
  isInAppShortcutsEnabled,
  setInAppShortcutsEnabled,
  shortcutPlatform
} from '../../lib/shortcuts';

export default function SettingsShortcutsTab() {
  const [inAppShortcutsEnabled, setInAppShortcutsEnabledState] = useState<boolean>(() => isInAppShortcutsEnabled());
  const shortcutOs = shortcutPlatform((() => { try { return platform(); } catch { return null; } })());

  return (
    <div className="card shortcuts-card">
      <div className="card-title">快捷键与窗口行为</div>
      <div className="card-content">
        <label className="shortcuts-toggle-row">
          <input
            type="checkbox"
            checked={inAppShortcutsEnabled}
            onChange={(e) => {
              const next = e.target.checked;
              setInAppShortcutsEnabledState(next);
              setInAppShortcutsEnabled(next);
            }}
          />
          <span>启用应用内快捷键（切页、搜索、角色教程、我的分享等）</span>
        </label>
        <p style={{ color: 'var(--text-secondary)', marginTop: '8px' }}>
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
        <div className="shortcuts-window-note">
          <div className="shortcuts-window-note-title">全局快捷键与 Windows 窗口说明</div>
          <ul>
            <li>全局显示/隐藏快捷键固定为 <kbd>{shortcutOs === 'mac' ? '⌘ ⇧ G' : 'Ctrl+Shift+G'}</kbd>（Linux Wayland 若系统限制全局热键，可通过托盘图标切换）。</li>
            <li>主窗口与独立预览窗会自动记住上次的位置与尺寸；为避免与 Windows 贴边分屏和最大化冲突，旧版贴边自动收起热区已移除，建议使用全局快捷键或系统托盘控制显隐。</li>
          </ul>
        </div>
      </div>
    </div>
  );
}
