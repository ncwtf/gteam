import test from 'node:test';
import assert from 'node:assert/strict';
import { isStaleProjectsResponse, projectReloadKey, projectSourceChanged } from '../src/lib/projectSource.ts';

test('改服务器地址/换空间才算项目组来源变化（大小写、末尾斜杠不算）', () => {
  const before = { serverUrl: 'http://127.0.0.1:19420', teamId: 'team-b' };
  assert.equal(projectSourceChanged(before, { serverUrl: 'http://127.0.0.1:19410' }), true);
  assert.equal(projectSourceChanged(before, { serverUrl: 'HTTP://127.0.0.1:19420/' }), false);
  assert.equal(projectSourceChanged(before, { teamId: 'team-a' }), true);
  assert.equal(projectSourceChanged(before, { teamId: 'team-b', teamName: 'x' } as any), false);
  assert.equal(projectSourceChanged({ serverUrl: before.serverUrl, teamId: undefined as any }, { teamId: 'team-b' }), false, '第一次补上 teamId 不清缓存');
  assert.equal(projectSourceChanged(before, { token: 't2' } as any), false);
});

test('重拉 key 覆盖地址、空间、令牌；令牌只留指纹', () => {
  const base = { id: 'c1', serverUrl: 'http://a', teamId: 't1', token: 'aaaaaaaaaaaaaaaaaaaa-secret' };
  const key = projectReloadKey(base);
  assert.ok(!key.includes('aaaaaaaaaaaa'), '不含完整令牌');
  assert.notEqual(projectReloadKey({ ...base, serverUrl: 'http://b' }), key);
  assert.notEqual(projectReloadKey({ ...base, teamId: 't2' }), key);
  assert.notEqual(projectReloadKey({ ...base, token: 'bbbbbbbbbbbbbbbbbbbb-other1' }), key);
  assert.equal(projectReloadKey({ ...base }), key);
});

test('旧地址/旧令牌的响应回来晚了要丢弃', () => {
  const req = { serverUrl: 'http://a', token: 't1' };
  assert.equal(isStaleProjectsResponse(req, { serverUrl: 'http://a', token: 't1' }), false);
  assert.equal(isStaleProjectsResponse(req, { serverUrl: 'http://b', token: 't1' }), true);
  assert.equal(isStaleProjectsResponse(req, { serverUrl: 'http://a', token: 't2' }), true);
  assert.equal(isStaleProjectsResponse(req, undefined), true);
});
