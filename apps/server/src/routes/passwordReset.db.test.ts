/**
 * 密码重置：真实 PostgreSQL（只在 DATABASE_URL 的库名以 _test 结尾时运行）。
 */
import http from 'http';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import pool, { query, initDatabase } from '../db';
import { createApp } from '../index';
import * as mailer from '../mailer';
import { resetPasswordResetRateLimits } from '../passwordReset';

jest.mock('../mailer', () => {
  const actual = jest.requireActual('../mailer');
  return { ...actual, sendPasswordResetCodeEmail: jest.fn(async () => undefined) };
});
const mockSendCode = mailer.sendPasswordResetCodeEmail as jest.MockedFunction<typeof mailer.sendPasswordResetCodeEmail>;

const dbName = (() => {
  try {
    return new URL(process.env.DATABASE_URL || '').pathname.replace(/^\//, '');
  } catch {
    return '';
  }
})();
const describeDb = dbName.endsWith('_test') ? describe : describe.skip;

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
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
}

describeDb('密码重置（真实 PostgreSQL）', () => {
  beforeAll(async () => {
    await initDatabase();
    server = http.createServer(createApp());
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no port');
    base = `http://127.0.0.1:${addr.port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  });

  beforeEach(async () => {
    resetPasswordResetRateLimits();
    mockSendCode.mockClear();
    await query('TRUNCATE password_reset_codes, system_settings, team_members, teams, users CASCADE');
    await query(`INSERT INTO system_settings (key, value) VALUES ('smtp.host', 'smtp.test.local'), ('smtp.from', 'noreply@test.local')`);
  });

  it('自助重置全流程 + 旧 JWT 失效 + 同秒新登录可用；团队成员重置与 owner 保护', async () => {
    const setup = await call('POST', '/api/auth/setup', {
      teamName: 'T',
      email: 'owner@example.com',
      password: 'owner-pass-1',
      name: 'Owner'
    });
    expect(setup.status).toBe(200);
    const ownerToken = setup.body.data.token;
    const teamId = setup.body.data.teamId;

    const hash = await bcrypt.hash('member-pass-1', 10);
    const m = await query(
      `INSERT INTO users (email, password_hash, name) VALUES ('Member@Example.com', $1, 'Member') RETURNING id`,
      [hash]
    );
    const memberId = m.rows[0].id;
    await query(`INSERT INTO team_members (team_id, user_id, role, is_admin) VALUES ($1, $2, '成员', FALSE)`, [
      teamId,
      memberId
    ]);
    const login1 = await call('POST', '/api/auth/login', { email: 'Member@Example.com', password: 'member-pass-1' });
    expect(login1.status).toBe(200);
    const oldToken = login1.body.data.token;

    const forgot = await call('POST', '/api/auth/forgot-password', { email: ' member@example.com ' });
    expect(forgot.status).toBe(200);
    const code = String(mockSendCode.mock.calls[0][1]);
    const stored = await query('SELECT code_hash FROM password_reset_codes WHERE user_id = $1', [memberId]);
    expect(stored.rows[0].code_hash).toHaveLength(64);
    expect(stored.rows[0].code_hash).not.toBe(code);

    const reset = await call('POST', '/api/auth/reset-password', {
      email: 'MEMBER@example.com',
      code,
      newPassword: 'member-pass-2'
    });
    expect(reset.status).toBe(200);

    // JWT iat 只有秒精度：同一秒内签发的旧令牌按设计仍可用（见 passwordReset.ts 注释），这里模拟 5 秒前签发的旧令牌
    const decodedOld = jwt.decode(oldToken) as any;
    const earlierToken = jwt.sign(
      { userId: decodedOld.userId, email: decodedOld.email, iat: decodedOld.iat - 5 },
      process.env.JWT_SECRET || 'dev-secret-change-in-production'
    );
    expect((await call('GET', '/api/auth/me', undefined, earlierToken)).status).toBe(401);
    expect((await call('GET', '/api/auth/me', undefined, oldToken)).status).toBe(200);
    const login2 = await call('POST', '/api/auth/login', { email: 'Member@Example.com', password: 'member-pass-2' });
    expect(login2.status).toBe(200);
    expect((await call('GET', '/api/auth/me', undefined, login2.body.data.token)).status).toBe(200);
    expect(
      (await call('POST', '/api/auth/reset-password', { email: 'member@example.com', code, newPassword: 'member-pass-3' }))
        .status
    ).toBe(400);

    // 成员列表带 isOwner / canResetPassword
    const list = await call('GET', `/api/teams/${teamId}/members`, undefined, ownerToken);
    expect(list.body.data.find((x: any) => x.userId === memberId)).toMatchObject({ isOwner: false, canResetPassword: true });

    const memberToken = login2.body.data.token;
    const adminReset = await call(
      'POST',
      `/api/teams/${teamId}/members/${memberId}/reset-password`,
      {},
      ownerToken
    );
    expect(adminReset.status).toBe(200);
    const temp = adminReset.body.data.temporaryPassword;
    expect(typeof temp).toBe('string');
    const dMember = jwt.decode(memberToken) as any;
    const earlierMemberToken = jwt.sign(
      { userId: dMember.userId, email: dMember.email, iat: dMember.iat - 5 },
      process.env.JWT_SECRET || 'dev-secret-change-in-production'
    );
    expect((await call('GET', '/api/auth/me', undefined, earlierMemberToken)).status).toBe(401);
    expect((await call('POST', '/api/auth/login', { email: 'Member@Example.com', password: temp })).status).toBe(200);

    // 普通成员不能重置；owner 受保护（把成员提为管理员后仍不能重置 owner）
    await query('UPDATE team_members SET is_admin = TRUE WHERE team_id = $1 AND user_id = $2', [teamId, memberId]);
    const ownerId = setup.body.data.user.id;
    const memberLogin = await call('POST', '/api/auth/login', { email: 'Member@Example.com', password: temp });
    const denied = await call(
      'POST',
      `/api/teams/${teamId}/members/${ownerId}/reset-password`,
      {},
      memberLogin.body.data.token
    );
    expect(denied.status).toBe(403);
  });
});
