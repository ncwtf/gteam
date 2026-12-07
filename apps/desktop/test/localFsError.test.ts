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

test('非 Tauri 环境不调用授权命令', async () => {
  const { allowUserFsPath } = await import('../src/lib/localSyncUi.ts');
  await allowUserFsPath('/tmp/gteam-sync', 'dir');
  await allowUserFsPath('D:\\DATA\\gteam', 'dir');
});

test('未授权也说成权限问题', () => {
  const message = formatLocalFsError(
    new Error('路径未授权，无法打开'),
    'D:\\DATA\\gteam\\Mi_team\\01_标签管理\\全局文档\\截图',
    '打开',
  );
  assert.match(message, /没有权限打开/);
  assert.match(message, /截图/);
});
