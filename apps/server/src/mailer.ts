import nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';
import { getEffectiveSmtpConfig, type EffectiveSmtpConfig } from './settings';

const EMAIL_RE = /^[^\s@<>(),;:"\\[\]\r\n]+@[^\s@<>(),;:"\\[\]\r\n]+\.[^\s@<>(),;:"\\[\]\r\n]+$/;

export class MailerError extends Error {
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = 'MailerError';
    this.code = code;
  }
}

export function isValidEmailAddress(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 254) return false;
  if (/[\r\n]/.test(trimmed)) return false;
  return EMAIL_RE.test(trimmed);
}

export interface SendMailOptions {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface MailerDeps {
  getSmtpConfig?: () => Promise<EffectiveSmtpConfig | null>;
  createTransport?: (config: EffectiveSmtpConfig) => Pick<Transporter, 'sendMail'>;
}

function defaultCreateTransport(config: EffectiveSmtpConfig): Pick<Transporter, 'sendMail'> {
  return nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: config.user ? { user: config.user, pass: config.pass } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000
  });
}

/** 将底层 SMTP 错误脱敏成可读摘要，避免透出凭据或原始堆栈。 */
export function sanitizeSmtpError(error: unknown): string {
  if (error instanceof MailerError) return error.message;
  const err = error as { code?: string; responseCode?: number; message?: string } | null;
  const code = err?.code ? String(err.code) : '';
  const responseCode = typeof err?.responseCode === 'number' ? err.responseCode : undefined;
  if (code === 'EAUTH' || responseCode === 535) {
    return 'SMTP 认证失败，请检查用户名与密码';
  }
  if (code === 'ETIMEDOUT' || code === 'ESOCKET') {
    return '连接 SMTP 服务器超时，请检查主机地址、端口与网络连通性';
  }
  if (code === 'ECONNREFUSED') {
    return 'SMTP 服务器拒绝连接，请检查主机地址与端口';
  }
  if (code === 'ENOTFOUND') {
    return '无法解析 SMTP 主机域名，请检查主机地址';
  }
  if (responseCode) {
    return `SMTP 服务器返回错误（状态码 ${responseCode}）`;
  }
  return '发送邮件失败，请检查 SMTP 配置后重试';
}

export async function sendMail(options: SendMailOptions, deps?: MailerDeps): Promise<void> {
  if (!isValidEmailAddress(options.to)) {
    throw new MailerError('收件人邮箱格式无效', 'INVALID_RECIPIENT');
  }
  const config = await (deps?.getSmtpConfig ?? getEffectiveSmtpConfig)();
  if (!config || !config.host) {
    throw new MailerError('尚未配置 SMTP 邮件服务，请联系管理员', 'SMTP_NOT_CONFIGURED');
  }
  const from = config.from || config.user;
  if (!from) {
    throw new MailerError('SMTP 缺少发件人地址（from），请先在系统设置中补全', 'SMTP_MISSING_FROM');
  }

  const transport = (deps?.createTransport ?? defaultCreateTransport)(config);
  try {
    await transport.sendMail({
      from,
      to: options.to.trim(),
      subject: options.subject.replace(/[\r\n]+/g, ' ').trim(),
      text: options.text,
      ...(options.html ? { html: options.html } : {})
    });
  } catch (error) {
    if (error instanceof MailerError) throw error;
    throw new MailerError(sanitizeSmtpError(error), 'SMTP_SEND_FAILED');
  }
}

export async function sendPasswordResetCodeEmail(
  to: string,
  code: string,
  ttlMinutes: number,
  deps?: MailerDeps
): Promise<void> {
  const safeMinutes = Math.max(1, Math.round(ttlMinutes));
  await sendMail(
    {
      to,
      subject: '[GTeam] 密码重置验证码',
      text: [
        '您好，',
        '',
        `您的 GTeam 密码重置验证码为：${code}`,
        '',
        `该验证码在 ${safeMinutes} 分钟内有效，且仅可使用一次。`,
        '如果这不是您本人的操作，请忽略此邮件。'
      ].join('\n')
    },
    deps
  );
}

export async function sendSmtpTestEmail(to: string, deps?: MailerDeps): Promise<void> {
  await sendMail(
    {
      to,
      subject: '[GTeam] SMTP 测试邮件',
      text: [
        '这是一封来自 GTeam 管理后台的测试邮件。',
        '',
        `发送时间（UTC）：${new Date().toISOString()}`,
        '收到此邮件说明当前已保存的 SMTP 配置可以正常发信。'
      ].join('\n')
    },
    deps
  );
}
