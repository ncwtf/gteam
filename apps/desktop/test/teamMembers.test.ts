import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectMentionedUserIds,
  insertMention,
  mentionToken,
  mergeMembersWithAgents,
  normalizeTeamMember,
  type TeamMemberInfo
} from '../src/lib/teamMembers.ts';

test('normalizeTeamMember 映射服务端 isAgent/kind/mention', () => {
  const human = normalizeTeamMember({
    userId: 'u1',
    name: '产品同学',
    role: '产品',
    isAdmin: true,
    isAgent: false,
    kind: 'human',
    mention: '@产品同学',
    canBeMentioned: true,
    canBeAssigned: true
  });
  assert.deepEqual(human, {
    userId: 'u1',
    name: '产品同学',
    role: '产品',
    isAdmin: true,
    isAgent: false,
    kind: 'human',
    mention: '@产品同学',
    canBeMentioned: true,
    canBeAssigned: true
  });

  const agent = normalizeTeamMember({
    user_id: 'a1',
    name: 'Hunter 的 AI',
    kind: 'agent',
    role: '其他'
  });
  assert.equal(agent?.isAgent, true);
  assert.equal(agent?.kind, 'agent');
  assert.equal(agent?.mention, '@Hunter的AI');
  assert.equal(agent?.canBeAssigned, true);
});

test('mentionToken 优先用服务端 mention', () => {
  const member: TeamMemberInfo = {
    userId: 'a1',
    name: 'Code Bot',
    role: null,
    isAdmin: false,
    isAgent: true,
    kind: 'agent',
    mention: '@CodeBot',
    canBeMentioned: true,
    canBeAssigned: true
  };
  assert.equal(mentionToken(member), '@CodeBot');
  assert.equal(insertMention('你好', member), '你好 @CodeBot ');
});

test('collectMentionedUserIds 解析正文 @ 与显式 ID', () => {
  const members: TeamMemberInfo[] = [
    {
      userId: 'u1',
      name: '产品同学',
      role: null,
      isAdmin: false,
      isAgent: false,
      kind: 'human',
      mention: '@产品同学',
      canBeMentioned: true,
      canBeAssigned: true
    },
    {
      userId: 'a1',
      name: 'Hunter 的 AI',
      role: null,
      isAdmin: false,
      isAgent: true,
      kind: 'agent',
      mention: '@Hunter的AI',
      canBeMentioned: true,
      canBeAssigned: true
    }
  ];
  assert.deepEqual(
    collectMentionedUserIds('请看 @Hunter的AI 和 @产品同学', members),
    ['a1', 'u1']
  );
  assert.deepEqual(
    collectMentionedUserIds('无标签', members, ['a1']),
    ['a1']
  );
});

test('mergeMembersWithAgents 合并并保留正式字段', () => {
  const members: TeamMemberInfo[] = [
    {
      userId: 'u1',
      name: '人',
      role: null,
      isAdmin: false,
      isAgent: false,
      kind: 'human',
      mention: '@人',
      canBeMentioned: true,
      canBeAssigned: true
    },
    {
      userId: 'a1',
      name: '旧名',
      role: 'qa',
      isAdmin: false,
      isAgent: false,
      kind: 'human',
      mention: '@旧名',
      canBeMentioned: true,
      canBeAssigned: true
    }
  ];
  const agents: TeamMemberInfo[] = [
    {
      userId: 'a1',
      name: '代理',
      role: null,
      isAdmin: false,
      isAgent: true,
      kind: 'agent',
      mention: '@代理',
      canBeMentioned: true,
      canBeAssigned: true
    },
    {
      userId: 'a2',
      name: '新代理',
      role: null,
      isAdmin: false,
      isAgent: true,
      kind: 'agent',
      mention: '@新代理',
      canBeMentioned: true,
      canBeAssigned: true
    }
  ];
  const merged = mergeMembersWithAgents(members, agents);
  assert.equal(merged.length, 3);
  const a1 = merged.find((item) => item.userId === 'a1');
  assert.equal(a1?.isAgent, true);
  assert.equal(a1?.name, '旧名');
  assert.equal(a1?.role, 'qa');
  assert.ok(merged.some((item) => item.userId === 'a2' && item.isAgent));
});
