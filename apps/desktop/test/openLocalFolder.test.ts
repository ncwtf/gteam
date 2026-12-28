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

test('Rust 命令源码只打开已授权目录，Windows 走 explorer 而不是 ShellExecute', () => {
  const src = readFileSync(path.join(here, '../src-tauri/src/local_fs_scope.rs'), 'utf8');
  assert.match(src, /fn validate_open_user_fs_path/);
  assert.match(src, /只能由主窗口打开本地路径/);
  assert.match(src, /pub fn open_user_fs_path/);
  assert.match(src, /is_allowed/);
  assert.match(src, /assert_existing_directory/);
  assert.match(src, /只能打开目录/);
  assert.match(src, /explorer\.exe/);
  assert.match(src, /fn open_directory_in_file_manager/);
  // Windows 分支必须用 explorer，且不得调用 that_detached（会走 ShellExecute）
  const fnStart = src.indexOf('pub fn open_directory_in_file_manager');
  const fnEnd = src.indexOf('#[tauri::command]', fnStart);
  const body = src.slice(fnStart, fnEnd);
  const win = body.slice(body.indexOf('#[cfg(windows)]'), body.indexOf('#[cfg(not(windows))]'));
  assert.match(win, /explorer\.exe/);
  assert.doesNotMatch(win, /that_detached/);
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
