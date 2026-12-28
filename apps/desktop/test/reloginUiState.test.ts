import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { serverStatusView, shouldClearStaleTeamMessage } from '../src/lib/serverStatus.ts';
import { classifyLocationError } from '../src/lib/locationErrors.ts';

test('登录失效时服务器状态不显示「在线」，也不显示 WebSocket 已连接', () => {
  const v = serverStatusView({ authFailed: true, serverOnline: true, ws: true });
  assert.doesNotMatch(v.label, /在线/);
  assert.match(v.label, /登录已失效/);
  assert.equal(v.showWs, false);
  assert.equal(serverStatusView({ authFailed: false, serverOnline: true, ws: true }).label, '● 在线');
});

test('重新登录成功后清掉残留的失败提示', () => {
  assert.equal(shouldClearStaleTeamMessage(true, false, false), true);
  assert.equal(shouldClearStaleTeamMessage(true, false, true), false);
  assert.equal(shouldClearStaleTeamMessage(false, true, false), false);
});

test('换服务器后旧项目组 404「项目组不存在」：清选中位置，不弹红条；登录失效时不重复报错', () => {
  const gone = { response: { status: 404, data: { error: '项目组不存在' } } };
  assert.equal(classifyLocationError(gone, { authFailed: false, projectId: 'old', knownProjectIds: ['new'] }), 'reset-location');
  assert.equal(classifyLocationError({ response: { status: 401 } }, { authFailed: true, projectId: 'p', knownProjectIds: ['p'] }), 'hide');
  assert.equal(classifyLocationError({ response: { status: 500 } }, { authFailed: false, projectId: 'p', knownProjectIds: ['p'] }), 'show');
  const fm = readFileSync(new URL('../src/components/FileManagerApp.tsx', import.meta.url), 'utf8');
  assert.match(fm, /classifyLocationError\(err/);
  assert.match(fm, /\[connection\.serverUrl\]/);
});
