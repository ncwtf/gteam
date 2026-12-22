import {
  isValidEmailAddress,
  MailerError,
  sanitizeSmtpError,
  sendPasswordResetCodeEmail,
  sendSmtpTestEmail
} from './mailer';

describe('mailer', () => {
  test('validates email format and blocks header injection', () => {
    expect(isValidEmailAddress('user@example.com')).toBe(true);
    expect(isValidEmailAddress('bad-email')).toBe(false);
    expect(isValidEmailAddress('user@example.com\r\nBcc: evil@example.com')).toBe(false);
  });

  test('throws SMTP_NOT_CONFIGURED when no SMTP config exists', async () => {
    await expect(
      sendSmtpTestEmail('user@example.com', {
        getSmtpConfig: async () => null
      })
    ).rejects.toMatchObject({
      name: 'MailerError',
      code: 'SMTP_NOT_CONFIGURED'
    });
  });

  test('sends password reset code email via injected transport', async () => {
    const sent: any[] = [];
    await sendPasswordResetCodeEmail('alice@example.com', '654321', 10, {
      getSmtpConfig: async () => ({
        host: 'smtp.local',
        port: 587,
        secure: false,
        user: 'bot@local',
        pass: 'secret',
        from: 'GTeam <bot@local>',
        source: 'db'
      }),
      createTransport: () => ({
        sendMail: async (msg: any) => {
          sent.push(msg);
          return {} as any;
        }
      })
    });

    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('alice@example.com');
    expect(sent[0].subject).toContain('GTeam');
    expect(sent[0].text).toContain('654321');
    expect(sent[0].text).toContain('10 分钟');
  });

  test('sanitizes SMTP errors without leaking credentials', () => {
    expect(sanitizeSmtpError({ code: 'EAUTH', message: 'Invalid login for pass=my-secret' })).toBe(
      'SMTP 认证失败，请检查用户名与密码'
    );
    expect(sanitizeSmtpError(new Error('raw stack with secret'))).not.toContain('secret');
    expect(sanitizeSmtpError(new MailerError('自定义提示', 'CUSTOM'))).toBe('自定义提示');
  });
});
