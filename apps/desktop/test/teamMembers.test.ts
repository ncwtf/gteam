import test from 'node:test';
import assert from 'node:assert/strict';
import {
  insertMention,
  mentionToken,
  mergeMembersWithAgents,
  normalizeTeamMember,
  type TeamMemberInfo
} from '../src/lib/teamMembers.ts';

test('normalizeTeamMember 识别 AI 标记与角色', () => {
  const human = normalizeTeamMember({
    user_id: 'u1',
    name: '张三',
    role: 'frontend',
    is_admin: true
  });
  assert.deepEqual(human, {
    userId: 'u1',
    name: '张三',
    role: 'frontend',
    isAdmin: true,
    isAgent: false,
    kind: null
  });

  const agent = normalizeTeamMember({
    userId: 'a1',
    userName: 'CodeBot',
    kind: 'agent',
    role: 'backend'
  });
  assert.equal(agent?.isAgent, true);
  assert.equal(agent?.kind, 'agent');
  assert.equal(agent?.name, 'CodeBot');
});

test('mentionToken 与 insertMention', () => {
  const member: TeamMemberInfo = {
    userId: 'a1',
    name: 'Code Bot',
    role: null,
    isAdmin: false,
    isAgent: true,
    kind: 'agent'
  };
  assert.equal(mentionToken(member), '@CodeBot');
  assert.equal(insertMention('', member), '@CodeBot ');
  assert.equal(insertMention('你好', member), '你好 @CodeBot ');
  assert.equal(insertMention('ab', member, 1), 'a@CodeBot b');
});

test('mergeMembersWithAgents 合并并标记已有成员', () => {
  const members: TeamMemberInfo[] = [
    { userId: 'u1', name: '人', role: null, isAdmin: false, isAgent: false, kind: null },
    { userId: 'a1', name: '旧名', role: 'qa', isAdmin: false, isAgent: false, kind: null }
  ];
  const agents: TeamMemberInfo[] = [
    { userId: 'a1', name: '代理', role: null, isAdmin: false, isAgent: true, kind: 'agent' },
    { userId: 'a2', name: '新代理', role: null, isAdmin: false, isAgent: true, kind: 'agent' }
  ];
  const merged = mergeMembersWithAgents(members, agents);
  assert.equal(merged.length, 3);
  const a1 = merged.find((item) => item.userId === 'a1');
  assert.equal(a1?.isAgent, true);
  assert.equal(a1?.name, '旧名');
  assert.equal(a1?.role, 'qa');
  assert.ok(merged.some((item) => item.userId === 'a2' && item.isAgent));
});
