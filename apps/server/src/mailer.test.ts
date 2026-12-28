import {
  buildPasswordResetCodeEmail,
  buildSmtpTestEmail,
  escapeHtml,
  formatShanghaiTime,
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

const SMTP_CONFIG = {
  host: 'smtp.local',
  port: 587,
  secure: false,
  user: 'bot@local',
  pass: 'secret',
  from: 'GTeam <bot@local>',
  source: 'db' as const
};

function captureDeps(sent: any[]) {
  return {
    getSmtpConfig: async () => SMTP_CONFIG,
    createTransport: () => ({
      sendMail: async (msg: any) => {
        sent.push(msg);
        return {} as any;
      }
    })
  };
}

describe('formatShanghaiTime', () => {
  test('formats UTC instants as Beijing time (UTC+8) YYYY-MM-DD HH:mm:ss', () => {
    expect(formatShanghaiTime(new Date('2026-12-22T02:48:26.685Z'))).toBe('2026-12-22 10:48:26');
  });

  test('rolls over the date across midnight and never prints 24:00:00', () => {
    expect(formatShanghaiTime(new Date('2026-12-31T16:00:00.000Z'))).toBe('2027-01-01 00:00:00');
    expect(formatShanghaiTime(new Date('2026-12-22T15:59:59.999Z'))).toBe('2026-12-22 23:59:59');
    expect(formatShanghaiTime(new Date('2026-12-22T16:00:00.000Z'))).toBe('2026-12-23 00:00:00');
  });

  test('does not depend on the server local timezone', () => {
    const original = process.env.TZ;
    try {
      process.env.TZ = 'America/New_York';
      expect(formatShanghaiTime(new Date('2026-12-22T02:48:26.000Z'))).toBe('2026-12-22 10:48:26');
      process.env.TZ = 'UTC';
      expect(formatShanghaiTime(new Date('2026-12-22T02:48:26.000Z'))).toBe('2026-12-22 10:48:26');
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
  });
});

describe('escapeHtml', () => {
  test('escapes HTML special characters', () => {
    expect(escapeHtml('<b a="1">\'&\'</b>')).toBe('&lt;b a=&quot;1&quot;&gt;&#39;&amp;&#39;&lt;/b&gt;');
  });
});

describe('email templates', () => {
  test('password reset code email sends text and html with code, expiry and UTC+8 time', async () => {
    const sent: any[] = [];
    const before = Date.now();
    await sendPasswordResetCodeEmail('alice@example.com', '654321', 10, captureDeps(sent));
    const after = Date.now();

    expect(sent).toHaveLength(1);
    const { text, html } = sent[0];
    expect(typeof html).toBe('string');
    for (const body of [text, html]) {
      expect(body).toContain('654321');
      expect(body).toContain('10 分钟');
      expect(body).toContain('北京时间 UTC+8');
    }
    const m = /发送时间：(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})（北京时间 UTC\+8）/.exec(text);
    expect(m).not.toBeNull();
    expect(html).toContain(m![1]);
    const candidates = [formatShanghaiTime(new Date(before)), formatShanghaiTime(new Date(after))];
    expect(candidates).toContain(m![1]);
    expect(html).toContain('user-select: all');
    expect(html).toContain('点击或双击验证码即可直接复制');
    expect(html).toContain('密码重置验证码');
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).not.toContain('<img');
  });

  test('password reset code html escapes the code', () => {
    const { html } = buildPasswordResetCodeEmail('<script>', 5, '2026-12-22 10:48:26');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });

  test('SMTP test email sends text and html with Beijing time instead of UTC ISO time', async () => {
    const sent: any[] = [];
    await sendSmtpTestEmail('admin@example.com', captureDeps(sent));

    expect(sent).toHaveLength(1);
    const { text, html } = sent[0];
    expect(typeof html).toBe('string');
    for (const body of [text, html]) {
      expect(body).toContain('北京时间 UTC+8');
      expect(body).not.toContain('UTC）');
      expect(body).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    }
    const m = /发送时间（北京时间 UTC\+8）：(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/.exec(text);
    expect(m).not.toBeNull();
    expect(html).toContain(m![1]);
    expect(html).toContain('SMTP 测试邮件');
    expect(html).toContain('发信配置正常');
  });

  test('builders use the provided Shanghai timestamp', () => {
    const t = buildSmtpTestEmail('2026-12-22 10:48:26');
    expect(t.text).toContain('发送时间（北京时间 UTC+8）：2026-12-22 10:48:26');
    const c = buildPasswordResetCodeEmail('123456', 0, '2026-12-22 10:48:26');
    expect(c.text).toContain('1 分钟');
    expect(c.html).toContain('发送时间：2026-12-22 10:48:26（北京时间 UTC+8）');
  });
});
