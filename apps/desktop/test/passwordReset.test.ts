import assert from 'node:assert/strict';
import test from 'node:test';
import axios from 'axios';
import {
  DEFAULT_RESET_COOLDOWN_SECONDS,
  requestPasswordResetCode,
  submitPasswordReset,
  validateResetPasswordInput
} from '../src/lib/passwordReset.ts';
import { canResetMemberPassword, resetMemberPassword } from '../src/lib/memberAdmin.ts';

test('validateResetPasswordInput 校验邮箱、6 位数字验证码与密码长度', () => {
  assert.equal(validateResetPasswordInput({ email: '', code: '123456', newPassword: 'password123' }), '请填写邮箱');
  assert.equal(validateResetPasswordInput({ email: 'a@b.com', code: '12345', newPassword: 'password123' }), '请输入 6 位数字验证码');
  assert.equal(validateResetPasswordInput({ email: 'a@b.com', code: '12ab56', newPassword: 'password123' }), '请输入 6 位数字验证码');
  assert.equal(validateResetPasswordInput({ email: 'a@b.com', code: '123456', newPassword: 'short' }), '新密码至少 8 位');
  assert.equal(
    validateResetPasswordInput({ email: 'a@b.com', code: '123456', newPassword: 'a'.repeat(129) }),
    '新密码长度不能超过 128 位'
  );
  assert.equal(validateResetPasswordInput({ email: 'a@b.com', code: '123456', newPassword: 'password123' }), null);
});

test('requestPasswordResetCode 返回冷却时间，并在 SMTP_NOT_CONFIGURED 时给出明确引导', async () => {
  const originalPost = axios.post;
  try {
    (axios as { post: typeof axios.post }).post = (async () => ({
      data: { success: true, data: { cooldownSeconds: 45 } }
    })) as unknown as typeof axios.post;
    const ok = await requestPasswordResetCode('https://team.example.com', 'user@example.com');
    assert.equal(ok.cooldownSeconds, 45);
    assert.match(ok.message, /6 位验证码/);

    (axios as { post: typeof axios.post }).post = (async () => ({
      data: { success: true, data: {} }
    })) as unknown as typeof axios.post;
    const fallback = await requestPasswordResetCode('https://team.example.com', 'user@example.com');
    assert.equal(fallback.cooldownSeconds, DEFAULT_RESET_COOLDOWN_SECONDS);

    (axios as { post: typeof axios.post }).post = (async () => {
      const err = new Error('Service Unavailable') as Error & {
        isAxiosError: boolean;
        response: { status: number; data: { success: false; code: string; error: string } };
      };
      err.isAxiosError = true;
      err.response = {
        status: 503,
        data: { success: false, code: 'SMTP_NOT_CONFIGURED', error: 'SMTP 未配置' }
      };
      throw err;
    }) as unknown as typeof axios.post;
    await assert.rejects(
      () => requestPasswordResetCode('https://team.example.com', 'user@example.com'),
      /尚未配置邮件服务/
    );
  } finally {
    (axios as { post: typeof axios.post }).post = originalPost;
  }
});

test('submitPasswordReset 调用 /api/auth/reset-password 并透传修剪后的参数', async () => {
  const originalPost = axios.post;
  let capturedUrl = '';
  let capturedBody: unknown = null;
  try {
    (axios as { post: typeof axios.post }).post = (async (url: string, body: unknown) => {
      capturedUrl = url;
      capturedBody = body;
      return { data: { success: true } };
    }) as unknown as typeof axios.post;
    await submitPasswordReset('https://team.example.com/', {
      email: ' user@example.com ',
      code: ' 654321 ',
      newPassword: 'NewPassword123'
    });
    assert.equal(capturedUrl, 'https://team.example.com/api/auth/reset-password');
    assert.deepEqual(capturedBody, {
      email: 'user@example.com',
      code: '654321',
      newPassword: 'NewPassword123'
    });
  } finally {
    (axios as { post: typeof axios.post }).post = originalPost;
  }
});

test('canResetMemberPassword：仅管理员可见、禁止 AI、保护其他团队所有者', () => {
  const adminConn = { isAdmin: true, userId: 'u-admin' };
  const memberConn = { isAdmin: false, userId: 'u-member' };

  assert.equal(canResetMemberPassword(memberConn, { userId: 'u-1', isAgent: false, isOwner: false }), false);
  assert.equal(canResetMemberPassword(adminConn, { userId: 'u-ai', isAgent: true, isOwner: false }), false);
  assert.equal(canResetMemberPassword(adminConn, { userId: 'u-owner', isAgent: false, isOwner: true }), false);
  assert.equal(canResetMemberPassword(adminConn, { userId: 'u-admin', isAgent: false, isOwner: true }), true);
  assert.equal(canResetMemberPassword(adminConn, { userId: 'u-1', isAgent: false, isOwner: false }), true);
  assert.equal(
    canResetMemberPassword(adminConn, { userId: 'u-1', isAgent: false, isOwner: false, canResetPassword: false }),
    false
  );
});

test('resetMemberPassword 校验密码长度并返回一次性临时密码', async () => {
  const conn = {
    id: 'c1',
    serverUrl: 'https://team.example.com',
    teamName: 'Team',
    token: 'tok-1',
    userId: 'u-admin',
    userName: 'Admin',
    email: 'admin@example.com',
    isActive: true,
    joinedAt: new Date(),
    teamId: 'team-1',
    isAdmin: true
  };

  await assert.rejects(() => resetMemberPassword(conn, 'u-2', '1234567'), /至少 8 位/);

  const originalPost = axios.post;
  try {
    (axios as { post: typeof axios.post }).post = (async () => ({
      data: { success: true, data: { userId: 'u-2', temporaryPassword: 'Temp#Password16!' } }
    })) as unknown as typeof axios.post;
    const res = await resetMemberPassword(conn, 'u-2');
    assert.deepEqual(res, { userId: 'u-2', temporaryPassword: 'Temp#Password16!' });
  } finally {
    (axios as { post: typeof axios.post }).post = originalPost;
  }
});
