import assert from 'node:assert/strict';
import test from 'node:test';
import { authorLabel, isUsableDisplayName, membersByUserId } from '../src/lib/authorLabel.ts';

test('空值、UUID 和邮箱都不能当昵称', () => {
  assert.equal(isUsableDisplayName(null), false);
  assert.equal(isUsableDisplayName(''), false);
  assert.equal(isUsableDisplayName('   '), false);
  assert.equal(isUsableDisplayName('9c3a0b7e-1c44-4f21-9c3a-0b7e1c44af21'), false);
  assert.equal(isUsableDisplayName('dev@example.com'), false);
  assert.equal(isUsableDisplayName('产品同学'), true);
});

test('优先用接口返回的昵称，不回退到邮箱', () => {
  assert.equal(authorLabel({ authorName: '产品同学', authorEmail: 'dev@example.com' }), '产品同学');
  assert.equal(authorLabel({ authorName: 'dev@example.com', authorEmail: 'dev@example.com' }), '—');
});

test('图书馆文档只有 ownerId 时，用成员表解析昵称', () => {
  const members = membersByUserId([
    { userId: 'u-1', name: '小王' },
    { userId: 'u-2', name: 'dev@example.com' }
  ]);
  assert.equal(members['u-1'], '小王');
  assert.equal(members['u-2'], undefined);
  assert.equal(authorLabel({ ownerId: 'u-1', members }), '小王');
  assert.equal(authorLabel({ createdBy: 'u-1', members }), '小王');
  assert.equal(authorLabel({ ownerId: 'missing', members }), '—');
});

test('当前用户没有昵称字段时，用连接里的用户名', () => {
  assert.equal(authorLabel({
    authorId: 'me',
    currentUserId: 'me',
    currentUserName: '我自己'
  }), '我自己');
  assert.equal(authorLabel({
    authorId: 'other',
    currentUserId: 'me',
    currentUserName: '我自己'
  }), '—');
});
