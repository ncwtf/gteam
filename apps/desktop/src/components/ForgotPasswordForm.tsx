import { useEffect, useState } from 'react';
import { getConnectionError } from '../lib/apiError';
import { appendHttpHint } from '../lib/connectionCheck';
import { requestPasswordResetCode, submitPasswordReset } from '../lib/passwordReset';

export interface ForgotPasswordValues {
  serverUrl: string;
  email: string;
}

interface ForgotPasswordFormProps {
  /** 打开时预填的服务器地址（添加团队弹窗 / 重新登录卡片当前填写或连接的地址） */
  initialServerUrl: string;
  /** 打开时预填的邮箱 */
  initialEmail: string;
  /** 服务器地址输入框的 id 前缀，避免同一页面多个表单 id 冲突 */
  idPrefix?: string;
  /** 点「返回登录」，带回用户在重置表单里改过的地址和邮箱 */
  onBack: (values: ForgotPasswordValues) => void;
  /** 重置成功，带回地址和邮箱；调用方负责回到登录表单并提示「密码已重置，请使用新密码登录。」 */
  onSuccess: (values: ForgotPasswordValues) => void;
}

/**
 * 邮箱验证码自助重置密码表单。
 * 「添加团队 → 已有账号登录」和「重新登录到 xxx」卡片共用，保证两处流程和样式一致。
 */
function ForgotPasswordForm({
  initialServerUrl,
  initialEmail,
  idPrefix = 'reset',
  onBack,
  onSuccess
}: ForgotPasswordFormProps) {
  const [serverUrl, setServerUrl] = useState(initialServerUrl);
  const [email, setEmail] = useState(initialEmail);
  const [resetCode, setResetCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(false);
  const [sendingCode, setSendingCode] = useState(false);
  const [cooldown, setCooldown] = useState(0);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setInterval(() => {
      setCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldown]);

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
      onSuccess({ serverUrl, email });
    } catch (err: unknown) {
      setError(appendHttpHint(getConnectionError(err, '重置密码失败'), serverUrl, err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <>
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
      <form onSubmit={handleResetPassword}>
        <p style={{ fontSize: '13px', color: 'var(--text-secondary)', marginTop: 0, lineHeight: 1.6 }}>
          输入注册邮箱获取 6 位验证码完成重置；若账号未绑定邮箱或服务器未配置邮件服务，请联系团队管理员重置密码。
        </p>
        <div className="form-group">
          <label htmlFor={idPrefix + '-server'}>团队服务器 URL</label>
          <input
            id={idPrefix + '-server'}
            type="text"
            value={serverUrl}
            onChange={(e) => setServerUrl(e.target.value)}
            placeholder="https://team.example.com 或 http://host:3000"
            required
          />
        </div>
        <div className="form-group">
          <label htmlFor={idPrefix + '-email'}>注册邮箱</label>
          <div style={{ display: 'flex', gap: '8px' }}>
            <input
              id={idPrefix + '-email'}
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
              {sendingCode ? '发送中...' : cooldown > 0 ? (cooldown + 's 后重发') : '发送验证码'}
            </button>
          </div>
        </div>
        <div className="form-group">
          <label htmlFor={idPrefix + '-code'}>6 位验证码</label>
          <input
            id={idPrefix + '-code'}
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
          <label htmlFor={idPrefix + '-new-password'}>新密码（至少 8 位）</label>
          <input
            id={idPrefix + '-new-password'}
            type="password"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            minLength={8}
            maxLength={128}
            autoComplete="new-password"
            required
          />
        </div>
        <div className="form-group">
          <label htmlFor={idPrefix + '-confirm-password'}>确认新密码</label>
          <input
            id={idPrefix + '-confirm-password'}
            type="password"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            minLength={8}
            maxLength={128}
            autoComplete="new-password"
            required
          />
        </div>
        <div style={{ display: 'flex', gap: '8px' }}>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => onBack({ serverUrl, email })}
            disabled={loading}
          >
            返回登录
          </button>
          <button type="submit" className="btn" disabled={loading} style={{ flex: 1 }}>
            {loading ? '重置中...' : '确认重置密码'}
          </button>
        </div>
      </form>
    </>
  );
}

export default ForgotPasswordForm;
