import { useEffect, useState } from 'react';
import axios from 'axios';
import { normalizeServerUrl, parseInviteTarget, TeamConnection } from '@gteam/shared';
import { useStore } from '../store';
import { getConnectionError } from '../lib/apiError';
import { appendHttpHint } from '../lib/connectionCheck';
import { rememberToken } from '../lib/session';
import { requestPasswordResetCode, submitPasswordReset } from '../lib/passwordReset';

interface AddTeamModalProps {
  onClose: () => void;
}

function AddTeamModal({ onClose }: AddTeamModalProps) {
  const [serverUrl, setServerUrl] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(false);
  const [mode, setMode] = useState<'login' | 'invite' | 'setup' | 'reset'>('login');
  const [teamName, setTeamName] = useState('');
  const [userName, setUserName] = useState('');
  const [resetCode, setResetCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [sendingCode, setSendingCode] = useState(false);
  const [cooldown, setCooldown] = useState(0);

  const { addConnection } = useStore();

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setInterval(() => {
      setCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldown]);

  const switchMode = (next: 'login' | 'invite' | 'setup' | 'reset') => {
    setMode(next);
    setError('');
    setNotice('');
  };

  const finishConnection = async (connection: TeamConnection) => {
    const warning = await rememberToken(connection.serverUrl, connection.token);
    addConnection(connection);
    if (warning) useStore.getState().setSessionNotice(warning);
    onClose();
  };

  const handleSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    setLoading(true);
    try {
      const normalizedUrl = normalizeServerUrl(serverUrl);
      const response = await axios.post(`${normalizedUrl}/api/auth/setup`, {
        teamName,
        name: userName || undefined,
        email,
        password
      });
      if (response.data.success) {
        const { user, token, teamName: createdTeam, teamId, isAdmin } = response.data.data;
        await finishConnection({
          id: `${normalizedUrl}-${user.id}`,
          serverUrl: normalizedUrl,
          teamName: createdTeam || teamName,
          token,
          userId: user.id,
          userName: user.name,
          email: user.email,
          isActive: false,
          joinedAt: new Date(),
          teamId,
          isAdmin: isAdmin !== false
        });
      } else {
        setError(response.data.error || '创建失败');
      }
    } catch (err: unknown) {
      setError(appendHttpHint(getConnectionError(err, '无法连接服务器，请检查地址和端口'), serverUrl, err));
    } finally {
      setLoading(false);
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    setLoading(true);

    try {
      const normalizedUrl = normalizeServerUrl(serverUrl);
      const response = await axios.post(`${normalizedUrl}/api/auth/login`, {
        email,
        password
      });

      if (!response.data.success) {
        setError(response.data.error || '连接失败');
        return;
      }

      const { user, token } = response.data.data;
      const teamResponse = await axios.get(`${normalizedUrl}/api/auth/team-info`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (teamResponse.data?.success === false || !teamResponse.data?.data?.id) {
        throw new Error(teamResponse.data?.error || '未找到团队');
      }
      const team = teamResponse.data.data;

      await finishConnection({
        id: `${normalizedUrl}-${user.id}`,
        serverUrl: normalizedUrl,
        teamName: team.name || 'Team',
        token,
        userId: user.id,
        userName: user.name,
        email: user.email,
        isActive: false,
        joinedAt: new Date(),
        teamId: team.id,
        isAdmin: Boolean(team.isAdmin)
      });
    } catch (err: unknown) {
      setError(appendHttpHint(getConnectionError(err), serverUrl, err));
    } finally {
      setLoading(false);
    }
  };

  const handleSendResetCode = async () => {
    setError('');
    setNotice('');
    if (!serverUrl.trim()) {
      setError('请先填写团队服务器 URL');
      return;
    }
    if (!email.trim()) {
      setError('请先填写注册邮箱');
      return;
    }
    setSendingCode(true);
    try {
      const result = await requestPasswordResetCode(serverUrl, email);
      setCooldown(result.cooldownSeconds);
      setNotice(result.message);
    } catch (err: unknown) {
      setError(appendHttpHint(getConnectionError(err, '发送验证码失败'), serverUrl, err));
    } finally {
      setSendingCode(false);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    if (newPassword !== confirmPassword) {
      setError('两次输入的新密码不一致');
      return;
    }
    setLoading(true);
    try {
      await submitPasswordReset(serverUrl, {
        email,
        code: resetCode,
        newPassword
      });
      setPassword('');
      setResetCode('');
      setNewPassword('');
      setConfirmPassword('');
      setCooldown(0);
      setMode('login');
      setNotice('密码已重置，请使用新密码登录。');
    } catch (err: unknown) {
      setError(appendHttpHint(getConnectionError(err, '重置密码失败'), serverUrl, err));
    } finally {
      setLoading(false);
    }
  };

  const handleInviteJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    setLoading(true);

    try {
      const parsed = parseInviteTarget(serverUrl, inviteCode);
      if (!parsed.serverUrl) {
        setError('无法识别服务器地址');
        setLoading(false);
        return;
      }
      if (!parsed.inviteCode) {
        setError('请填写邀请码，或使用包含邀请码的链接');
        setLoading(false);
        return;
      }

      const response = await axios.post(`${parsed.serverUrl}/api/auth/join-invite`, {
        inviteCode: parsed.inviteCode,
        email,
        password
      });

      if (!response.data.success) {
        setError(response.data.error || '加入失败');
        return;
      }

      const { user, token, teamName, teamId, isAdmin } = response.data.data;
      await finishConnection({
        id: `${parsed.serverUrl}-${user.id}`,
        serverUrl: parsed.serverUrl,
        teamName: teamName || 'Team',
        token,
        userId: user.id,
        userName: user.name,
        email: user.email,
        isActive: false,
        joinedAt: new Date(),
        teamId,
        isAdmin: Boolean(isAdmin)
      });
    } catch (err: unknown) {
      setError(appendHttpHint(getConnectionError(err), serverUrl, err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div style={{
      position: 'fixed',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: 'rgba(0, 0, 0, 0.5)',
      display: 'flex',
      justifyContent: 'center',
      alignItems: 'center',
      zIndex: 9999
    }}>
      <div style={{
        backgroundColor: 'white',
        borderRadius: '12px',
        padding: '32px',
        width: '90%',
        maxWidth: '500px',
        maxHeight: '90vh',
        overflow: 'auto'
      }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '24px' }}>
          <h2 style={{ margin: 0 }}>{mode === 'reset' ? '重置密码' : '添加团队'}</h2>
          <button type="button" onClick={onClose} style={{ fontSize: '24px', border: 'none', background: 'none', cursor: 'pointer' }}>×</button>
        </div>

        <div style={{ display: 'flex', gap: '8px', marginBottom: '24px', flexWrap: 'wrap' }}>
          <button
            type="button"
            className={mode === 'login' || mode === 'reset' ? 'btn' : 'btn btn-secondary'}
            onClick={() => switchMode('login')}
          >
            已有账号登录
          </button>
          <button
            type="button"
            className={mode === 'invite' ? 'btn' : 'btn btn-secondary'}
            onClick={() => switchMode('invite')}
          >
            使用邀请码
          </button>
          <button
            type="button"
            className={mode === 'setup' ? 'btn' : 'btn btn-secondary'}
            onClick={() => switchMode('setup')}
          >
            新服务器创建团队
          </button>
        </div>

        {error && <div className="error">{error}</div>}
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

        {mode === 'setup' ? (
          <form onSubmit={handleSetup}>
            <p style={{ fontSize: '13px', color: 'var(--text-secondary)', marginTop: 0 }}>
              仅适用于刚部署、还没有任何账号的服务器。你会成为团队管理员，之后可在设置里生成邀请码邀请队友。
            </p>
            <div className="form-group">
              <label>团队服务器 URL</label>
              <input type="text" value={serverUrl} onChange={(e) => setServerUrl(e.target.value)} placeholder="https://team.example.com 或 http://host:3000" required />
            </div>
            <div className="form-group">
              <label>团队名称</label>
              <input type="text" value={teamName} onChange={(e) => setTeamName(e.target.value)} required />
            </div>
            <div className="form-group">
              <label>你的昵称</label>
              <input type="text" value={userName} onChange={(e) => setUserName(e.target.value)} placeholder="可选" />
            </div>
            <div className="form-group">
              <label>邮箱</label>
              <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
            </div>
            <div className="form-group">
              <label>设置密码（至少 8 位）</label>
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} minLength={8} required />
            </div>
            <button type="submit" className="btn" disabled={loading} style={{ width: '100%' }}>
              {loading ? '创建中...' : '创建团队'}
            </button>
          </form>
        ) : mode === 'reset' ? (
          <form onSubmit={handleResetPassword}>
            <p style={{ fontSize: '13px', color: 'var(--text-secondary)', marginTop: 0, lineHeight: 1.6 }}>
              输入注册邮箱获取 6 位验证码完成重置；若账号未绑定邮箱或服务器未配置邮件服务，请联系团队管理员重置密码。
            </p>
            <div className="form-group">
              <label>团队服务器 URL</label>
              <input
                type="text"
                value={serverUrl}
                onChange={(e) => setServerUrl(e.target.value)}
                placeholder="https://team.example.com 或 http://host:3000"
                required
              />
            </div>
            <div className="form-group">
              <label>注册邮箱</label>
              <div style={{ display: 'flex', gap: '8px' }}>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@example.com"
                  required
                  style={{ flex: 1 }}
                />
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={sendingCode || cooldown > 0 || !serverUrl.trim() || !email.trim()}
                  onClick={() => void handleSendResetCode()}
                  style={{ whiteSpace: 'nowrap' }}
                >
                  {sendingCode ? '发送中...' : cooldown > 0 ? `${cooldown}s 后重发` : '发送验证码'}
                </button>
              </div>
            </div>
            <div className="form-group">
              <label>6 位验证码</label>
              <input
                type="text"
                inputMode="numeric"
                maxLength={6}
                value={resetCode}
                onChange={(e) => setResetCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="请输入邮件中的 6 位数字验证码"
                required
              />
            </div>
            <div className="form-group">
              <label>新密码（至少 8 位）</label>
              <input
                type="password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                minLength={8}
                maxLength={128}
                required
              />
            </div>
            <div className="form-group">
              <label>确认新密码</label>
              <input
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                minLength={8}
                maxLength={128}
                required
              />
            </div>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => switchMode('login')}
                disabled={loading}
              >
                返回登录
              </button>
              <button type="submit" className="btn" disabled={loading} style={{ flex: 1 }}>
                {loading ? '重置中...' : '确认重置密码'}
              </button>
            </div>
          </form>
        ) : mode === 'login' ? (
          <form onSubmit={handleLogin}>
            <div className="form-group">
              <label>团队服务器 URL</label>
              <input
                type="text"
                value={serverUrl}
                onChange={(e) => setServerUrl(e.target.value)}
                placeholder="https://team.example.com 或 http://host:3000"
                required
              />
            </div>

            <div className="form-group">
              <label>邮箱</label>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>

            <div className="form-group">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <label style={{ marginBottom: 0 }}>密码</label>
                <button
                  type="button"
                  onClick={() => switchMode('reset')}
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
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                style={{ marginTop: '6px' }}
              />
            </div>

            <button type="submit" className="btn" disabled={loading} style={{ width: '100%' }}>
              {loading ? '连接中...' : '连接团队'}
            </button>
          </form>
        ) : (
          <form onSubmit={handleInviteJoin}>
            <div className="form-group">
              <label>邀请链接或服务器 URL</label>
              <input
                type="text"
                value={serverUrl}
                onChange={(e) => setServerUrl(e.target.value)}
                placeholder="gteam://team.example.com?invite=abc123 或 https://team.example.com"
                required
              />
              <small style={{ color: 'var(--text-secondary)', marginTop: '4px', display: 'block' }}>
                支持 gteam:// 深链接
              </small>
            </div>

            <div className="form-group">
              <label>邀请码（如果链接未包含）</label>
              <input
                type="text"
                value={inviteCode}
                onChange={(e) => setInviteCode(e.target.value)}
                placeholder="abc123"
              />
            </div>

            <div className="form-group">
              <label>邮箱（用于注册）</label>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>

            <div className="form-group">
              <label>设置密码</label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </div>

            <button type="submit" className="btn" disabled={loading} style={{ width: '100%' }}>
              {loading ? '加入中...' : '加入团队'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

export default AddTeamModal;
