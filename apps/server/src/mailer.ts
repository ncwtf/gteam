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

/** 将任意时间格式化为北京时间（Asia/Shanghai，UTC+8）的 YYYY-MM-DD HH:mm:ss，不依赖服务器本地时区。 */
export function formatShanghaiTime(date: Date = new Date()): string {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  if (Number.isNaN(shifted.getTime())) {
    throw new RangeError('Invalid time value');
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    String(shifted.getUTCFullYear()).padStart(4, '0') +
    '-' + pad(shifted.getUTCMonth() + 1) +
    '-' + pad(shifted.getUTCDate()) +
    ' ' + pad(shifted.getUTCHours()) +
    ':' + pad(shifted.getUTCMinutes()) +
    ':' + pad(shifted.getUTCSeconds())
  );
}

/** 转义 HTML 特殊字符，避免邮件内容被当作标签解析。 */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const FONT_STACK = "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', Roboto, Helvetica, Arial, sans-serif";
const MONO_STACK = "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', monospace";

/** 通用邮件外壳：纯内联 CSS、表格布局，不引用任何外部图片、字体或 CDN。 */
function renderEmailLayout(options: { preheader: string; title: string; bodyHtml: string; footerHtml: string }): string {
  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="color-scheme" content="light">',
    '<meta name="supported-color-schemes" content="light">',
    '<title>' + escapeHtml(options.title) + '</title>',
    '</head>',
    '<body style="margin: 0; padding: 0; background: #f5f7fb; font-family: ' + FONT_STACK + '; -webkit-text-size-adjust: 100%;">',
    '<div style="display: none; max-height: 0; overflow: hidden; opacity: 0; color: transparent;">' + escapeHtml(options.preheader) + '</div>',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background: #f5f7fb;">',
    '<tr>',
    '<td align="center" style="padding: 32px 16px;">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width: 520px; width: 100%; background: #ffffff; border: 1px solid #e5eaf3; border-radius: 14px; overflow: hidden;">',
    '<tr>',
    '<td style="padding: 24px 32px 0 32px;">',
    '<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>',
    '<td style="background: #2563eb; color: #ffffff; font-size: 14px; font-weight: 700; letter-spacing: 0.5px; border-radius: 8px; padding: 6px 12px; line-height: 1;">GTeam</td>',
    '<td style="padding-left: 10px; color: #6b7280; font-size: 13px;">团队协作平台</td>',
    '</tr></table>',
    '</td>',
    '</tr>',
    '<tr>',
    '<td style="padding: 20px 32px 0 32px;">',
    '<h1 style="margin: 0; font-size: 22px; line-height: 1.4; font-weight: 700; color: #111827;">' + escapeHtml(options.title) + '</h1>',
    '</td>',
    '</tr>',
    '<tr>',
    '<td style="padding: 16px 32px 0 32px; font-size: 15px; line-height: 1.7; color: #374151;">' + options.bodyHtml + '</td>',
    '</tr>',
    '<tr>',
    '<td style="padding: 20px 32px 28px 32px;"><div style="border-top: 1px solid #eef1f6; padding-top: 16px; font-size: 12px; line-height: 1.7; color: #9ca3af;">' + options.footerHtml + '</div></td>',
    '</tr>',
    '</table>',
    '<div style="max-width: 520px; padding-top: 16px; font-size: 12px; color: #9ca3af; text-align: center;">此邮件由 GTeam 系统自动发送，请勿直接回复。</div>',
    '</td>',
    '</tr>',
    '</table>',
    '</body>',
    '</html>'
  ].join('\n');
}

export function buildPasswordResetCodeEmail(
  code: string,
  ttlMinutes: number,
  sentAt: string = formatShanghaiTime()
): { subject: string; text: string; html: string } {
  const safeMinutes = Math.max(1, Math.round(ttlMinutes));
  const text = [
    '您好，',
    '',
    '您的 GTeam 密码重置验证码为：' + code,
    '',
    '该验证码在 ' + safeMinutes + ' 分钟内有效，且仅可使用一次。',
    '发送时间：' + sentAt + '（北京时间 UTC+8）',
    '',
    '如果这不是您本人的操作，请忽略此邮件，您的账号密码不会被修改。'
  ].join('\n');

  const safeCode = escapeHtml(code);
  const bodyHtml = [
    '<p style="margin: 0 0 16px 0;">您好，您正在重置 GTeam 账号密码，请在验证码输入框中填写以下验证码：</p>',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">',
    '<tr><td align="center" style="padding: 4px 0 8px 0;">',
    '<div style="display: inline-block; font-size: 32px; font-weight: 700; letter-spacing: 6px; font-family: ' + MONO_STACK + '; color: #111827; background: #f3f6fb; border: 1px solid #d0dcf0; border-radius: 10px; padding: 16px 24px 16px 30px; user-select: all; -webkit-user-select: all; -moz-user-select: all; -ms-user-select: all; cursor: text;">' + safeCode + '</div>',
    '</td></tr>',
    '<tr><td align="center" style="padding: 0 0 12px 0; font-size: 12px; color: #6b7280;">点击或双击验证码即可直接复制；若无法选中，也可长按或手动输入。</td></tr>',
    '</table>',
    '<p style="margin: 8px 0 0 0; text-align: center; font-size: 14px; color: #374151;">验证码 <strong style="color: #111827;">' + safeMinutes + ' 分钟内有效，仅可使用一次</strong></p>',
    '<p style="margin: 6px 0 0 0; text-align: center; font-size: 13px; color: #6b7280;">发送时间：' + escapeHtml(sentAt) + '（北京时间 UTC+8）</p>'
  ].join('\n');

  const html = renderEmailLayout({
    preheader: '您的 GTeam 密码重置验证码：' + code + '，' + safeMinutes + ' 分钟内有效',
    title: '密码重置验证码',
    bodyHtml,
    footerHtml: '如果这不是您本人的操作，请忽略此邮件，您的账号密码不会被修改。请勿将验证码透露给任何人。'
  });

  return { subject: '[GTeam] 密码重置验证码', text, html };
}

export function buildSmtpTestEmail(sentAt: string = formatShanghaiTime()): { subject: string; text: string; html: string } {
  const text = [
    '这是一封来自 GTeam 管理后台的测试邮件。',
    '',
    '发送时间（北京时间 UTC+8）：' + sentAt,
    '收到此邮件说明当前已保存的 SMTP 配置可以正常发信。'
  ].join('\n');

  const bodyHtml = [
    '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin: 0 0 16px 0;"><tr>',
    '<td style="background: #ecfdf5; border: 1px solid #a7f3d0; color: #047857; font-size: 13px; font-weight: 600; border-radius: 999px; padding: 4px 12px;">✓ 发信配置正常</td>',
    '</tr></table>',
    '<p style="margin: 0 0 16px 0;">这是一封来自 GTeam 管理后台的测试邮件。收到此邮件说明当前已保存的 SMTP 配置可以正常发信。</p>',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background: #f3f6fb; border: 1px solid #d0dcf0; border-radius: 10px;">',
    '<tr>',
    '<td style="padding: 12px 16px; font-size: 13px; color: #6b7280; white-space: nowrap;">发送时间（北京时间 UTC+8）</td>',
    '<td align="right" style="padding: 12px 16px; font-size: 14px; font-weight: 600; color: #111827; font-family: ' + MONO_STACK + ';">' + escapeHtml(sentAt) + '</td>',
    '</tr>',
    '</table>'
  ].join('\n');

  const html = renderEmailLayout({
    preheader: 'GTeam SMTP 测试邮件：发信配置正常',
    title: 'SMTP 测试邮件',
    bodyHtml,
    footerHtml: '此测试邮件由 GTeam 管理后台触发，无需进行任何操作。'
  });

  return { subject: '[GTeam] SMTP 测试邮件', text, html };
}

export async function sendPasswordResetCodeEmail(
  to: string,
  code: string,
  ttlMinutes: number,
  deps?: MailerDeps
): Promise<void> {
  await sendMail({ to, ...buildPasswordResetCodeEmail(code, ttlMinutes) }, deps);
}

export async function sendSmtpTestEmail(to: string, deps?: MailerDeps): Promise<void> {
  await sendMail({ to, ...buildSmtpTestEmail() }, deps);
}
