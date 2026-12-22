import http from 'http';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { createHash } from 'crypto';
import { getClient, query } from '../db';
import { createApp } from '../index';
import * as mailer from '../mailer';
import * as websocket from '../websocket';
import {
  checkForgotPasswordRateLimit,
  checkResetPasswordRateLimit,
  hashResetCode,
  isIssuedBeforeTokenValidAfter,
  resetCodeMatches,
  resetPasswordResetRateLimits
} from '../passwordReset';

jest.mock('../db', () => ({
  query: jest.fn(),
  getClient: jest.fn(),
  checkDatabaseHealth: jest.fn(async () => ({ ok: true, latencyMs: 1 }))
}));

jest.mock('../mailer', () => {
  const actual = jest.requireActual('../mailer');
  return { ...actual, sendPasswordResetCodeEmail: jest.fn(async () => undefined) };
});

jest.mock('../websocket', () => ({
  broadcastEvent: jest.fn(),
  pushToUsers: jest.fn(),
  disconnectByToken: jest.fn(() => 0),
  disconnectUser: jest.fn(() => 1),
  removeUserFromTeamSockets: jest.fn(() => 0),
  removeTeamFromAllSockets: jest.fn(() => 0),
  getOnlineWebSocketCount: jest.fn(() => 0),
  setupWebSocket: jest.fn(),
  closeAllWebSockets: jest.fn(async () => undefined)
}));

const mockQuery = query as jest.MockedFunction<typeof query>;
const mockGetClient = getClient as jest.MockedFunction<typeof getClient>;
const mockSendCode = mailer.sendPasswordResetCodeEmail as jest.MockedFunction<typeof mailer.sendPasswordResetCodeEmail>;
const mockDisconnectUser = websocket.disconnectUser as jest.MockedFunction<typeof websocket.disconnectUser>;

const SECRET = 'dev-secret-change-in-production';
const HUMAN_ID = '11111111-1111-4111-8111-111111111111';
const AGENT_ID = '55555555-5555-4555-8555-555555555555';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

interface CodeRow {
  id: string;
  user_id: string;
  email: string;
  code_hash: string;
  attempts: number;
  expires_at: Date;
  used_at: Date | null;
  created_at: number;
}

const db = {
  users: [] as Array<{ id: string; email: string; kind: string; password_hash: string; token_valid_after: Date | null }>,
  codes: [] as CodeRow[],
  settings: new Map<string, string>(),
  seq: 0
};
const txLog: string[] = [];

function norm(sql: string) {
  return sql.replace(/\s+/g, ' ').trim();
}

async function exec(sql: string, params: any[] = []): Promise<any> {
  const text = norm(sql);
  if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') {
    txLog.push(text);
    return { rows: [] };
  }
  if (text.includes('revoked_tokens')) return { rows: [] };
  if (text.includes('FROM system_settings')) {
    return { rows: Array.from(db.settings.entries()).map(([key, value]) => ({ key, value })) };
  }
  if (text.startsWith('SELECT token_valid_after FROM users WHERE id = $1')) {
    const u = db.users.find((x) => x.id === params[0]);
    return { rows: u ? [{ token_valid_after: u.token_valid_after }] : [] };
  }
  if (text.includes('FROM users') && text.includes('LOWER(email) = $1')) {
    const u = db.users.find((x) => x.email.toLowerCase() === params[0]);
    return { rows: u ? [{ id: u.id, email: u.email, kind: u.kind }] : [] };
  }
  if (text.startsWith('SELECT id FROM users WHERE id = $1 FOR UPDATE')) return { rows: [{ id: params[0] }] };
  if (text.startsWith('UPDATE password_reset_codes SET used_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND used_at IS NULL')) {
    db.codes.filter((c) => c.user_id === params[0] && !c.used_at).forEach((c) => (c.used_at = new Date()));
    return { rows: [] };
  }
  if (text.startsWith('UPDATE password_reset_codes SET used_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND code_hash = $2')) {
    db.codes
      .filter((c) => c.user_id === params[0] && c.code_hash === params[1] && !c.used_at)
      .forEach((c) => (c.used_at = new Date()));
    return { rows: [] };
  }
  if (text.startsWith('INSERT INTO password_reset_codes')) {
    db.seq += 1;
    db.codes.push({
      id: `code-${db.seq}`,
      user_id: params[0],
      email: params[1],
      code_hash: params[2],
      attempts: 0,
      expires_at: params[3],
      used_at: null,
      created_at: db.seq
    });
    return { rows: [] };
  }
  if (text.includes('FROM password_reset_codes') && text.includes('used_at IS NULL')) {
    const rows = db.codes
      .filter((c) => c.user_id === params[0] && !c.used_at)
      .sort((a, b) => b.created_at - a.created_at)
      .slice(0, 1);
    return { rows };
  }
  if (text.startsWith('UPDATE password_reset_codes SET used_at = CURRENT_TIMESTAMP WHERE id = $1')) {
    db.codes.filter((c) => c.id === params[0]).forEach((c) => (c.used_at = new Date()));
    return { rows: [] };
  }
  if (text.startsWith('UPDATE password_reset_codes SET attempts = $1, used_at = CURRENT_TIMESTAMP WHERE id = $2')) {
    db.codes.filter((c) => c.id === params[1]).forEach((c) => {
      c.attempts = params[0];
      c.used_at = new Date();
    });
    return { rows: [] };
  }
  if (text.startsWith('UPDATE password_reset_codes SET attempts = $1 WHERE id = $2')) {
    db.codes.filter((c) => c.id === params[1]).forEach((c) => (c.attempts = params[0]));
    return { rows: [] };
  }
  if (text.startsWith('UPDATE users SET password_hash = $1')) {
    db.users.filter((u) => u.id === params[1]).forEach((u) => {
      u.password_hash = params[0];
      u.token_valid_after = new Date();
    });
    return { rows: [] };
  }
  throw new Error(`未模拟的 SQL: ${text}`);
}

let server: http.Server;
let base = '';

async function call(method: string, path: string, body?: unknown, token?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, headers: res.headers, body: data as any };
}

function configureSmtp() {
  db.settings.set('smtp.host', 'smtp.test.local');
  db.settings.set('smtp.from', 'noreply@test.local');
}

async function issueCode(email = 'alice@example.com'): Promise<string> {
  const res = await call('POST', '/api/auth/forgot-password', { email });
  expect(res.status).toBe(200);
  const calls = mockSendCode.mock.calls;
  return String(calls[calls.length - 1][1]);
}

beforeAll(async () => {
  server = http.createServer(createApp());
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no port');
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  delete process.env.ENABLE_RATE_LIMIT_IN_TEST;
});

beforeEach(() => {
  db.users = [
    { id: HUMAN_ID, email: 'Alice@Example.com', kind: 'human', password_hash: 'old', token_valid_after: null },
    { id: AGENT_ID, email: 'bot@example.com', kind: 'agent', password_hash: 'x', token_valid_after: null }
  ];
  db.codes = [];
  db.settings = new Map();
  db.seq = 0;
  txLog.length = 0;
  resetPasswordResetRateLimits();
  mockSendCode.mockReset();
  mockSendCode.mockResolvedValue(undefined);
  mockDisconnectUser.mockClear();
  mockQuery.mockImplementation(((sql: string, params?: any[]) => exec(sql, params)) as any);
  mockGetClient.mockImplementation(
    (async () => ({
      query: (sql: string, params?: any[]) => exec(sql, params),
      release: jest.fn()
    })) as any
  );
});

describe('POST /api/auth/forgot-password', () => {
  test('SMTP 未配置时返回 503 + SMTP_NOT_CONFIGURED', async () => {
    const res = await call('POST', '/api/auth/forgot-password', { email: 'alice@example.com' });
    expect(res.status).toBe(503);
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe('SMTP_NOT_CONFIGURED');
    expect(mockSendCode).not.toHaveBeenCalled();
  });

  test('防枚举：存在 / 不存在 / AI 成员邮箱都返回相同 200 响应，只给人类用户发信', async () => {
    configureSmtp();
    const a = await call('POST', '/api/auth/forgot-password', { email: '  ALICE@example.com ' });
    const b = await call('POST', '/api/auth/forgot-password', { email: 'nobody@example.com' });
    const c = await call('POST', '/api/auth/forgot-password', { email: 'bot@example.com' });
    for (const r of [a, b, c]) {
      expect(r.status).toBe(200);
      expect(r.body.success).toBe(true);
      expect(r.body.data.cooldownSeconds).toBe(60);
    }
    expect(a.body).toEqual(b.body);
    expect(a.body).toEqual(c.body);
    expect(mockSendCode).toHaveBeenCalledTimes(1);
    expect(mockSendCode.mock.calls[0][0]).toBe('Alice@Example.com');
    expect(db.codes.every((x) => x.user_id === HUMAN_ID)).toBe(true);
  });

  test('验证码为 6 位数字，库里只存 SHA-256 哈希，有效期取设置并限制在 5–30 分钟', async () => {
    configureSmtp();
    db.settings.set('general.reset_code_ttl_minutes', '90');
    const before = Date.now();
    const code = await issueCode();
    expect(code).toMatch(/^\d{6}$/);
    expect(mockSendCode.mock.calls[0][2]).toBe(30);
    expect(db.codes).toHaveLength(1);
    expect(db.codes[0].code_hash).toBe(hashResetCode(code, HUMAN_ID));
    expect(db.codes[0].code_hash).not.toBe(sha(code));
    expect(hashResetCode(code, HUMAN_ID)).not.toBe(hashResetCode(code, AGENT_ID));
    expect(resetCodeMatches(code, db.codes[0].code_hash, HUMAN_ID)).toBe(true);
    expect(resetCodeMatches(code, db.codes[0].code_hash, AGENT_ID)).toBe(false);
    expect(db.codes[0].code_hash).not.toBe(code);
    expect(JSON.stringify(db.codes)).not.toContain(`"${code}"`);
    const ttl = db.codes[0].expires_at.getTime() - before;
    expect(ttl).toBeGreaterThan(29 * 60 * 1000);
    expect(ttl).toBeLessThanOrEqual(30 * 60 * 1000 + 5000);
  });

  test('重发时作废旧验证码', async () => {
    configureSmtp();
    const oldCode = await issueCode();
    const newCode = await issueCode();
    expect(db.codes).toHaveLength(2);
    expect(db.codes[0].used_at).not.toBeNull();
    expect(db.codes[1].used_at).toBeNull();
    if (oldCode !== newCode) {
      const res = await call('POST', '/api/auth/reset-password', {
        email: 'alice@example.com',
        code: oldCode,
        newPassword: 'newpassword1'
      });
      expect(res.status).toBe(400);
    }
  });

  test('发信失败仍返回统一 200，不泄露内部错误，并作废该验证码', async () => {
    configureSmtp();
    mockSendCode.mockRejectedValueOnce(new mailer.MailerError('SMTP 连接失败', 'SMTP_SEND_FAILED'));
    const res = await call('POST', '/api/auth/forgot-password', { email: 'alice@example.com' });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain('SMTP 连接失败');
    expect(db.codes[0].used_at).not.toBeNull();
  });

  test('邮箱格式无效返回 400', async () => {
    const res = await call('POST', '/api/auth/forgot-password', { email: 'not-an-email' });
    expect(res.status).toBe(400);
  });

  test('限流：同一邮箱 60 秒冷却（大小写归一），IP 维度窗口上限', async () => {
    configureSmtp();
    process.env.ENABLE_RATE_LIMIT_IN_TEST = 'true';
    try {
      const first = await call('POST', '/api/auth/forgot-password', { email: 'nobody@example.com' });
      expect(first.status).toBe(200);
      const second = await call('POST', '/api/auth/forgot-password', { email: 'NOBODY@example.com' });
      expect(second.status).toBe(429);
      expect(second.body.code).toBe('RATE_LIMITED');
    } finally {
      delete process.env.ENABLE_RATE_LIMIT_IN_TEST;
    }
    resetPasswordResetRateLimits();
    const t0 = 1_000_000;
    expect(checkForgotPasswordRateLimit('1.1.1.1', 'a@x.com', t0, true).allowed).toBe(true);
    expect(checkForgotPasswordRateLimit('1.1.1.1', 'a@x.com', t0 + 59_000, true).allowed).toBe(false);
    expect(checkForgotPasswordRateLimit('1.1.1.1', 'a@x.com', t0 + 60_000, true).allowed).toBe(true);
    resetPasswordResetRateLimits();
    for (let i = 0; i < 20; i++) {
      expect(checkForgotPasswordRateLimit('9.9.9.9', `u${i}@x.com`, t0, true).allowed).toBe(true);
    }
    expect(checkForgotPasswordRateLimit('9.9.9.9', 'u99@x.com', t0, true).allowed).toBe(false);
    expect(checkForgotPasswordRateLimit('8.8.8.8', 'u99@x.com', t0, true).allowed).toBe(true);
  });
});

describe('POST /api/auth/reset-password', () => {
  beforeEach(() => configureSmtp());

  test('正确验证码重置成功：更新密码哈希与 token_valid_after，标记 used_at，断开 WS，no-store', async () => {
    const code = await issueCode();
    const res = await call('POST', '/api/auth/reset-password', {
      email: 'alice@example.com',
      code,
      newPassword: 'brand-new-pass'
    });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const user = db.users[0];
    expect(await bcrypt.compare('brand-new-pass', user.password_hash)).toBe(true);
    expect(user.token_valid_after).toBeInstanceOf(Date);
    expect(db.codes[0].used_at).not.toBeNull();
    expect(mockDisconnectUser).toHaveBeenCalledWith(HUMAN_ID, '密码已重置');
    expect(txLog).toContain('COMMIT');
  });

  test('验证码只能使用一次', async () => {
    const code = await issueCode();
    const body = { email: 'alice@example.com', code, newPassword: 'brand-new-pass' };
    expect((await call('POST', '/api/auth/reset-password', body)).status).toBe(200);
    const again = await call('POST', '/api/auth/reset-password', { ...body, newPassword: 'another-pass-1' });
    expect(again.status).toBe(400);
  });

  test('过期验证码被拒绝并作废', async () => {
    const code = await issueCode();
    db.codes[0].expires_at = new Date(Date.now() - 1000);
    const res = await call('POST', '/api/auth/reset-password', {
      email: 'alice@example.com',
      code,
      newPassword: 'brand-new-pass'
    });
    expect(res.status).toBe(400);
    expect(db.codes[0].used_at).not.toBeNull();
    expect(db.users[0].password_hash).toBe('old');
  });

  test('连续错 5 次后验证码作废，之后正确验证码也无效', async () => {
    const code = await issueCode();
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      const r = await call('POST', '/api/auth/reset-password', {
        email: 'alice@example.com',
        code: wrong,
        newPassword: 'brand-new-pass'
      });
      expect(r.status).toBe(400);
    }
    expect(db.codes[0].attempts).toBe(5);
    expect(db.codes[0].used_at).not.toBeNull();
    const ok = await call('POST', '/api/auth/reset-password', {
      email: 'alice@example.com',
      code,
      newPassword: 'brand-new-pass'
    });
    expect(ok.status).toBe(400);
    expect(mockDisconnectUser).not.toHaveBeenCalled();
  });

  test('参数校验：短密码、验证码格式、不存在邮箱', async () => {
    const code = await issueCode();
    expect(
      (await call('POST', '/api/auth/reset-password', { email: 'alice@example.com', code, newPassword: 'short' })).status
    ).toBe(400);
    expect(
      (
        await call('POST', '/api/auth/reset-password', {
          email: 'alice@example.com',
          code: '12ab56',
          newPassword: 'brand-new-pass'
        })
      ).status
    ).toBe(400);
    expect(db.codes[0].attempts).toBe(0);
    const missing = await call('POST', '/api/auth/reset-password', {
      email: 'nobody@example.com',
      code,
      newPassword: 'brand-new-pass'
    });
    expect(missing.status).toBe(400);
  });

  test('提交重置按邮箱限流', () => {
    const t0 = 5_000_000;
    for (let i = 0; i < 10; i++) {
      expect(checkResetPasswordRateLimit(`10.0.0.${i}`, 'a@x.com', t0, true).allowed).toBe(true);
    }
    expect(checkResetPasswordRateLimit('10.0.0.200', 'a@x.com', t0, true).allowed).toBe(false);
  });
});

describe('token_valid_after 校验', () => {
  test('秒精度比较：重置后同秒签发的新令牌可用，之前秒签发的旧令牌失效', () => {
    const tva = new Date(1_700_000_000_500);
    expect(isIssuedBeforeTokenValidAfter(1_699_999_999, tva)).toBe(true);
    expect(isIssuedBeforeTokenValidAfter(1_700_000_000, tva)).toBe(false);
    expect(isIssuedBeforeTokenValidAfter(1_700_000_001, tva)).toBe(false);
    expect(isIssuedBeforeTokenValidAfter(1_699_999_999, null)).toBe(false);
  });

  test('HTTP authenticateToken：旧 JWT 被拒，重置后新签发 JWT 可用', async () => {
    const oldToken = jwt.sign({ userId: HUMAN_ID, email: 'alice@example.com' }, SECRET);
    db.users[0].token_valid_after = new Date(Date.now() + 5000);
    const rejected = await call('GET', '/api/auth/me', undefined, oldToken);
    expect(rejected.status).toBe(401);
    expect(rejected.body.code).toBe('TOKEN_INVALIDATED');

    db.users[0].token_valid_after = new Date();
    const fresh = jwt.sign({ userId: HUMAN_ID, email: 'alice@example.com' }, SECRET);
    mockQuery.mockImplementation((async (sql: string, params?: any[]) => {
      if (norm(sql).startsWith('SELECT id, email, name, created_at FROM users')) {
        return { rows: [{ id: HUMAN_ID, email: 'alice@example.com', name: 'Alice' }] };
      }
      return exec(sql, params);
    }) as any);
    const accepted = await call('GET', '/api/auth/me', undefined, fresh);
    expect(accepted.status).toBe(200);
  });
});
