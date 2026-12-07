import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatLocalFsError } from '../src/lib/localSyncUi.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

test('openLocalFolder 源码走 open_user_fs_path，不直接 plugin-shell open', () => {
  const src = readFileSync(path.join(here, '../src/lib/localSyncUi.ts'), 'utf8');
  const start = src.indexOf('export async function openLocalFolder');
  assert.ok(start >= 0);
  const end = src.indexOf('\nexport ', start + 1);
  const body = src.slice(start, end > start ? end : undefined);
  assert.match(body, /open_user_fs_path/);
  assert.doesNotMatch(body, /plugin-shell/);
  assert.match(body, /getCurrentWindow\(\)\.label !== 'main'/);
});

test('Rust 命令源码拒绝非主窗口与盘符根，并用 open::that_detached', () => {
  const src = readFileSync(path.join(here, '../src-tauri/src/local_fs_scope.rs'), 'utf8');
  assert.match(src, /fn validate_open_user_fs_path/);
  assert.match(src, /只能由主窗口打开本地路径/);
  assert.match(src, /pub fn open_user_fs_path/);
  assert.match(src, /is_allowed/);
  assert.match(src, /open::that_detached/);
});

test('打开未授权路径的错误文案', () => {
  const message = formatLocalFsError(
    new Error('没有权限打开该路径，请确认已授权同步根目录'),
    'D:\\DATA\\gteam\\Mi_team\\01_标签管理\\全局文档\\截图',
    '打开',
  );
  assert.match(message, /没有权限打开/);
});

test('空路径打开直接失败', async () => {
  const { openLocalFolder } = await import('../src/lib/localSyncUi.ts');
  await assert.rejects(() => openLocalFolder(''), /未设置本地路径/);
});
