import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  shouldAlsoConfigureWsl,
  summarizeWslConfigureResults,
} from '../src/lib/wslMcp.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

test('只有 Windows 写入 IDE 时才顺带写 WSL', () => {
  assert.equal(shouldAlsoConfigureWsl('windows'), true);
  assert.equal(shouldAlsoConfigureWsl('linux'), false);
  assert.equal(shouldAlsoConfigureWsl('macos'), false);
});

test('汇总 WSL 多发行版写入结果', () => {
  assert.deepEqual(summarizeWslConfigureResults([]), {
    success: true,
    message: '未检测到 WSL 发行版，已跳过 WSL 配置',
  });
  assert.equal(
    summarizeWslConfigureResults([
      { distro: 'Ubuntu', success: true, message: 'ok' },
      { distro: 'Debian', success: true, message: 'ok' },
    ]).message.includes('Ubuntu'),
    true,
  );
  const failed = summarizeWslConfigureResults([
    { distro: 'Ubuntu', success: false, message: 'no sidecar' },
  ]);
  assert.equal(failed.success, false);
  assert.match(failed.message, /Ubuntu/);
  const mixed = summarizeWslConfigureResults([
    { distro: 'Ubuntu', success: true, message: 'ok' },
    { distro: 'Debian', success: false, message: 'boom' },
  ]);
  assert.equal(mixed.success, true);
  assert.match(mixed.message, /Ubuntu/);
  assert.match(mixed.message, /Debian/);
});

test('configureIde 在 Windows 成功写入后调用 configureAllWslCursors', () => {
  const src = readFileSync(path.join(here, '../src/lib/ideConfig.ts'), 'utf8');
  assert.match(src, /shouldAlsoConfigureWsl\(os\)/);
  assert.match(src, /configureAllWslCursors\(connections, activeConnectionId\)/);
  assert.match(src, /export async function configureAllWslCursors/);
  assert.match(src, /install_wsl_cursor_mcp/);
});

test('WSL 调用继续带 CREATE_NO_WINDOW', () => {
  const src = readFileSync(path.join(here, '../src-tauri/src/process_win.rs'), 'utf8');
  assert.match(src, /CREATE_NO_WINDOW/);
  assert.match(src, /creation_flags/);
});
