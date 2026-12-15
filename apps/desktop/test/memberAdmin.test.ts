import assert from 'node:assert/strict';
import test from 'node:test';
import { adminToggleFor, canManageMemberAdmins, isMemberAdminEvent } from '../src/lib/memberAdmin.ts';
import { teamInfoUpdates } from '../src/lib/teamData.ts';

const human = (isAdmin: boolean) => ({ isAdmin, isAgent: false });
const agent = (isAdmin: boolean) => ({ isAdmin, isAgent: true });

test('按钮可见性：只有管理员能看到「设为管理员 / 取消管理员」', () => {
  assert.equal(canManageMemberAdmins({ isAdmin: true }), true);
  assert.equal(canManageMemberAdmins({ isAdmin: false }), false);
  assert.equal(canManageMemberAdmins({ isAdmin: undefined }), false);

  assert.deepEqual(adminToggleFor({ isAdmin: true }, human(false)), { show: true, nextIsAdmin: true, label: '设为管理员' });
  assert.deepEqual(adminToggleFor({ isAdmin: true }, human(true)), { show: true, nextIsAdmin: false, label: '取消管理员' });
  assert.equal(adminToggleFor({ isAdmin: false }, human(false)).show, false);
  assert.equal(adminToggleFor({ isAdmin: false }, human(true)).show, false);
  assert.equal(adminToggleFor({ isAdmin: undefined }, human(true)).show, false);
});

test('按钮可见性：AI 成员不能被设为管理员；已经是管理员的 AI 可以被取消', () => {
  assert.equal(adminToggleFor({ isAdmin: true }, agent(false)).show, false);
  assert.equal(adminToggleFor({ isAdmin: true }, agent(true)).label, '取消管理员');
});

test('实时事件：只有 reason=member-admin 的 team:updated 才触发刷新权限', () => {
  assert.equal(isMemberAdminEvent({ reason: 'member-admin', userId: 'u', isAdmin: true }), true);
  assert.equal(isMemberAdminEvent({ name: '新团队名' }), false);
  assert.equal(isMemberAdminEvent(undefined), false);
  assert.equal(isMemberAdminEvent('member-admin'), false);
});

test('提升 / 取消后重新拉 team-info：本机连接的 isAdmin 跟着变（提升后能新建项目组，取消后管理员界面消失）', () => {
  // 被提升：本地 false，服务端 true
  assert.deepEqual(
    teamInfoUpdates({ teamName: 'A', teamId: 't1', isAdmin: false }, { id: 't1', name: 'A', isAdmin: true }),
    { isAdmin: true }
  );
  // 被取消：本地 true，服务端 false
  assert.deepEqual(
    teamInfoUpdates({ teamName: 'A', teamId: 't1', isAdmin: true }, { id: 't1', name: 'A', isAdmin: false }),
    { isAdmin: false }
  );
  // 没变：不更新
  assert.equal(teamInfoUpdates({ teamName: 'A', teamId: 't1', isAdmin: true }, { id: 't1', name: 'A', isAdmin: true }), null);
});

test('提升 / 取消后，按钮和提示随之变化', () => {
  // 我是管理员，看一个普通成员
  assert.equal(adminToggleFor({ isAdmin: true }, human(false)).label, '设为管理员');
  // 该成员被提升后
  assert.equal(adminToggleFor({ isAdmin: true }, human(true)).label, '取消管理员');
  // 我自己被取消管理员后，所有按钮都消失
  assert.equal(adminToggleFor({ isAdmin: false }, human(true)).show, false);
  assert.equal(adminToggleFor({ isAdmin: false }, human(false)).show, false);
});
