import axios from 'axios';
import { normalizeServerUrl } from '@gteam/shared';
import { getApiErrorMessage } from './apiError';

export const DEFAULT_RESET_COOLDOWN_SECONDS = 60;
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;

export interface ForgotPasswordResult {
  cooldownSeconds: number;
  message: string;
}

export interface ResetPasswordInput {
  email: string;
  code: string;
  newPassword: string;
}

/** 校验 6 位数字验证码与新密码长度，返回错误文案或 null。 */
export function validateResetPasswordInput(input: ResetPasswordInput): string | null {
  if (!input.email.trim()) return '请填写邮箱';
  const code = input.code.trim();
  if (!/^\d{6}$/.test(code)) return '请输入 6 位数字验证码';
  if (input.newPassword.length < MIN_PASSWORD_LENGTH) {
    return `新密码至少 ${MIN_PASSWORD_LENGTH} 位`;
  }
  if (input.newPassword.length > MAX_PASSWORD_LENGTH) {
    return `新密码长度不能超过 ${MAX_PASSWORD_LENGTH} 位`;
  }
  return null;
}

function getApiErrorCode(err: unknown): string {
  if (!axios.isAxiosError(err)) return '';
  const data = err.response?.data as { code?: unknown } | undefined;
  return typeof data?.code === 'string' ? data.code.trim() : '';
}

/** 向注册邮箱发送 6 位密码重置验证码。 */
export async function requestPasswordResetCode(
  serverUrl: string,
  email: string
): Promise<ForgotPasswordResult> {
  const trimmedEmail = email.trim();
  if (!trimmedEmail) throw new Error('请先填写邮箱');
  const base = normalizeServerUrl(serverUrl);
  try {
    const response = await axios.post(`${base}/api/auth/forgot-password`, {
      email: trimmedEmail
    });
    if (response.data?.success === false) {
      if (response.data?.code === 'SMTP_NOT_CONFIGURED') {
        throw new Error('当前服务器尚未配置邮件服务（SMTP），请联系团队管理员为你重置密码。');
      }
      throw new Error(response.data?.error || '发送验证码失败');
    }
    const payload = (response.data?.data ?? {}) as {
      cooldownSeconds?: unknown;
      message?: unknown;
    };
    const cooldownRaw = Number(payload.cooldownSeconds);
    const cooldownSeconds =
      Number.isFinite(cooldownRaw) && cooldownRaw > 0
        ? Math.round(cooldownRaw)
        : DEFAULT_RESET_COOLDOWN_SECONDS;
    const message =
      typeof payload.message === 'string' && payload.message.trim()
        ? payload.message.trim()
        : '如果该邮箱已注册，我们已发送 6 位验证码，请查收邮件。';
    return { cooldownSeconds, message };
  } catch (err) {
    if (getApiErrorCode(err) === 'SMTP_NOT_CONFIGURED') {
      throw new Error('当前服务器尚未配置邮件服务（SMTP），请联系团队管理员为你重置密码。');
    }
    if (err instanceof Error && !axios.isAxiosError(err)) throw err;
    throw new Error(getApiErrorMessage(err, '发送验证码失败'));
  }
}

/** 提交邮箱、6 位验证码和新密码完成自助重置。 */
export async function submitPasswordReset(
  serverUrl: string,
  input: ResetPasswordInput
): Promise<void> {
  const validationError = validateResetPasswordInput(input);
  if (validationError) throw new Error(validationError);
  const base = normalizeServerUrl(serverUrl);
  try {
    const response = await axios.post(`${base}/api/auth/reset-password`, {
      email: input.email.trim(),
      code: input.code.trim(),
      newPassword: input.newPassword
    });
    if (response.data?.success === false) {
      throw new Error(response.data?.error || '重置密码失败');
    }
  } catch (err) {
    if (err instanceof Error && !axios.isAxiosError(err)) throw err;
    throw new Error(getApiErrorMessage(err, '重置密码失败'));
  }
}
