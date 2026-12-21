import { useEffect, useState } from 'react';
import type { Update } from '@tauri-apps/plugin-updater';
import { useStore } from '../../store';
import InviteCard from '../InviteCard';
import {
  checkForUpdate,
  describeUpdateError,
  formatProgress,
  formatVersion,
  getCurrentVersion,
  installAndRelaunch,
} from '../../lib/updater';

export default function SettingsAboutTab() {
  const { connections, getActiveConnection } = useStore();
  const activeConnection = getActiveConnection();
  const [appVersion, setAppVersion] = useState('…');
  const [updateMessage, setUpdateMessage] = useState('');
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [availableUpdate, setAvailableUpdate] = useState<Update | null>(null);

  useEffect(() => {
    getCurrentVersion().then((version) => {
      setAppVersion(version ? formatVersion(version) : '未知');
    });
  }, []);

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

  return (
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
  );
}
