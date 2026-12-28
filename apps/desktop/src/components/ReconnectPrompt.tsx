import { useState } from 'react';
import axios from 'axios';
import { normalizeServerUrl, TeamConnection } from '@gteam/shared';
import { getConnectionError } from '../lib/apiError';
import { appendHttpHint } from '../lib/connectionCheck';
import { reloginPrefill } from '../lib/legacySession';
import { rememberToken } from '../lib/session';
import { useStore } from '../store';
import ForgotPasswordForm from './ForgotPasswordForm';

interface ReconnectPromptProps {
  connection: TeamConnection;
}

function ReconnectPrompt({ connection }: ReconnectPromptProps) {
  const prefill = reloginPrefill(connection);
  const [email, setEmail] = useState(prefill.email);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [editingUrl, setEditingUrl] = useState(false);
  const [editUrl, setEditUrl] = useState(prefill.serverUrl);
  const [resetting, setResetting] = useState(false);
  const [notice, setNotice] = useState('');
  const { connections, updateConnection, setTokenRestore, setSessionNotice, setActiveConnection, setAuthFailed, setRealtimeError } = useStore();
  
  // 显示所有其他团队，不仅是有 token 的
  const otherTeams = connections.filter(c => c.id !== connection.id);

  const handleSaveUrl = async () => {
    setError('');
    const newUrl = normalizeServerUrl(editUrl);
    if (!newUrl) {
      setError('服务器地址格式无效');
      return;
    }
    
    // 如果 URL 变了且有 token，迁移 token
    const oldUrl = connection.serverUrl;
    if (newUrl !== oldUrl && connection.token) {
      const notice = await rememberToken(newUrl, connection.token);
      if (notice) {
        setSessionNotice(notice);
      }
      await rememberToken(oldUrl, '').catch(() => {});
    }
    
    updateConnection(connection.id, { serverUrl: newUrl });
    setEditingUrl(false);
    setSessionNotice('服务器地址已更新');
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    setLoading(true);
    const serverUrl = normalizeServerUrl(editingUrl ? editUrl : prefill.serverUrl);
    try {
      const response = await axios.post(`${serverUrl}/api/auth/login`, { email, password });
      if (!response.data.success) {
        setError(response.data.error || '登录失败');
        return;
      }
      const { user, token } = response.data.data;
      const teamResponse = await axios.get(`${serverUrl}/api/auth/team-info`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (teamResponse.data?.success === false || !teamResponse.data?.data?.id) {
        throw new Error(teamResponse.data?.error || '未找到团队');
      }
      const team = teamResponse.data.data;
      const warning = await rememberToken(serverUrl, token);
      updateConnection(connection.id, {
        serverUrl,
        token,
        email: user.email || email,
        userId: user.id,
        userName: user.name,
        teamName: team.name || connection.teamName,
        teamId: team.id,
        isAdmin: Boolean(team.isAdmin)
      });
      setTokenRestore(connection.id, 'ready');
      setAuthFailed(connection.id, false);
      setRealtimeError(connection.id, null);
      // 用新令牌重连实时通道
      const { disconnectWebSocket, connectWebSocket } = useStore.getState();
      disconnectWebSocket(connection.id);
      setTimeout(() => connectWebSocket(connection.id), 300);
      if (warning) setSessionNotice(warning);
    } catch (err: unknown) {
      setError(appendHttpHint(getConnectionError(err, '无法连接服务器，请检查地址和端口'), serverUrl, err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="card" style={{ maxWidth: 640 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}>
        <h1 className="card-title" style={{ marginBottom: 0 }}>{resetting ? '重置密码' : '重新登录到 ' + connection.teamName}</h1>
      </div>
      
      {resetting ? (
        <ForgotPasswordForm
          initialServerUrl={editingUrl ? editUrl : prefill.serverUrl}
          initialEmail={email}
          idPrefix="relogin-reset"
          onBack={({ serverUrl, email: mail }) => {
            setEditUrl(serverUrl);
            // 重置表单里改过地址时，回到登录表单后继续使用改过的地址
            if (serverUrl !== prefill.serverUrl) setEditingUrl(true);
            setEmail(mail);
            setResetting(false);
            setError('');
            setNotice('');
          }}
          onSuccess={({ serverUrl, email: mail }) => {
            setEditUrl(serverUrl);
            setEmail(mail);
            // 重置表单里改过地址时，回到登录表单后继续使用改过的地址
            if (serverUrl !== prefill.serverUrl) setEditingUrl(true);
            setPassword('');
            setResetting(false);
            setError('');
            setNotice('密码已重置，请使用新密码登录。');
          }}
        />
      ) : (
      <>
      {otherTeams.length > 0 && (
        <div style={{ marginBottom: 16, padding: '12px', background: 'var(--surface-secondary)', borderRadius: 6 }}>
          <div style={{ fontSize: '13px', color: 'var(--text-secondary)', marginBottom: 8 }}>
            或者切换到其他团队:
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {otherTeams.map(team => (
              <button
                key={team.id}
                onClick={() => setActiveConnection(team.id)}
                className="btn-secondary"
                style={{ fontSize: '13px', padding: '6px 12px' }}
              >
                {team.teamName || team.userName || '未命名团队'}
              </button>
            ))}
          </div>
        </div>
      )}
      <p className="card-content" style={{ marginBottom: 16 }}>
        登录状态已失效。如果服务器地址正确，输入密码后即可重新登录。
        如果看到网络错误，可能需要修改服务器地址。
      </p>
      {connection.userName && (
        <p className="card-content" style={{ marginBottom: 16 }}>当前账号：{connection.userName}</p>
      )}
      {error && <div className="error" role="alert">{error}</div>}
      {notice && (
        <div
          role="status"
          style={{
            marginBottom: '16px',
            padding: '10px 12px',
            borderRadius: '8px',
            backgroundColor: '#ecfdf5',
            color: '#065f46',
            border: '1px solid #a7f3d0',
            fontSize: '13px',
            lineHeight: 1.5
          }}
        >
          {notice}
        </div>
      )}
      <form onSubmit={handleSubmit}>
        <div className="form-group">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
            <label htmlFor="relogin-server">服务器地址</label>
            {!editingUrl ? (
              <button
                type="button"
                onClick={() => setEditingUrl(true)}
                className="btn-secondary"
                style={{ fontSize: '12px', padding: '4px 8px' }}
              >
                修改地址
              </button>
            ) : (
              <div style={{ display: 'flex', gap: 4 }}>
                <button
                  type="button"
                  onClick={handleSaveUrl}
                  className="btn"
                  style={{ fontSize: '12px', padding: '4px 8px' }}
                >
                  保存
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setEditingUrl(false);
                    setEditUrl(prefill.serverUrl);
                  }}
                  className="btn-secondary"
                  style={{ fontSize: '12px', padding: '4px 8px' }}
                >
                  取消
                </button>
              </div>
            )}
          </div>
          <input
            id="relogin-server"
            type="text"
            value={editingUrl ? editUrl : prefill.serverUrl}
            onChange={(e) => setEditUrl(e.target.value)}
            readOnly={!editingUrl}
            style={{ backgroundColor: editingUrl ? 'var(--surface-primary)' : 'var(--bg-secondary)' }}
          />
        </div>
        <div className="form-group">
          <label htmlFor="relogin-email">邮箱</label>
          <input
            id="relogin-email"
            type="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            autoComplete="username"
            required
          />
        </div>
        <div className="form-group">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
            <label htmlFor="relogin-password" style={{ marginBottom: 0 }}>密码</label>
            <button
              type="button"
              onClick={() => {
                setResetting(true);
                setError('');
                setNotice('');
              }}
              style={{
                border: 'none',
                background: 'none',
                color: 'var(--primary-color, #2563eb)',
                fontSize: '12px',
                cursor: 'pointer',
                padding: 0
              }}
            >
              忘记密码？
            </button>
          </div>
          <input
            id="relogin-password"
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="current-password"
            required
          />
        </div>
        <button type="submit" className="btn" disabled={loading}>
          {loading ? '登录中...' : '登录'}
        </button>
      </form>
      </>
      )}
    </div>
  );
}

export default ReconnectPrompt;
