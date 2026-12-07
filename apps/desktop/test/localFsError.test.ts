import test from 'node:test';
import assert from 'node:assert/strict';
import { formatLocalFsError } from '../src/lib/localSyncUi.ts';

test('把 scope/forbidden 说成权限问题，并带上路径', () => {
  const message = formatLocalFsError(new Error('path not allowed on the configured scope: D:\\DATA\\gteam'), 'D:\\DATA\\gteam', '创建');
  assert.match(message, /没有权限创建/);
  assert.match(message, /D:\\DATA\\gteam/);
});

test('找不到路径时提示检查目录', () => {
  const message = formatLocalFsError(new Error('os error 2'), 'D:\\DATA\\gteam\\Mi_team', '打开');
  assert.match(message, /找不到路径/);
});

test('其它错误保留原消息', () => {
  const message = formatLocalFsError(new Error('disk full'), 'D:\\DATA\\gteam', '写入');
  assert.match(message, /disk full/);
});
