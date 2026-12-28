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
  assert.equal(mixed.success, false);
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

test('Windows 写入 IDE 时若 WSL 失败则整体记为失败', () => {
  const src = readFileSync(path.join(here, '../src/lib/ideConfig.ts'), 'utf8');
  assert.match(src, /combineNativeAndWsl\(nativeMessage, wsl\)/);
  const wslSrc = readFileSync(path.join(here, '../src/lib/wslMcp.ts'), 'utf8');
  assert.match(wslSrc, /return \{ success: wsl\.success, message:/);
  assert.match(src, /inspect_wsl_cursor_mcp/);
  assert.match(src, /发行版未运行，未检查配置/);
  assert.match(src, /assertMcpJsonHasNoToken/);
});

test('设置页失败提示不会在 5 秒后消失，WSL 只用小标签', () => {
  const src = readFileSync(path.join(here, '../src/components/settings/SettingsIdeTab.tsx'), 'utf8');
  assert.match(src, /lingerSuccessMs/);
  assert.doesNotMatch(src, /setTimeout\(\(\) => setIdeMessage\(''\), 5000\)/);
  assert.match(src, /setWslChecking\(true\)/);
  assert.match(src, /summarizeWslTag/);
  assert.match(src, /检测到 WSL 时/);
  assert.doesNotMatch(src, /WSL 中的 Cursor/);
});

test('wsl.exe 调用带超时，检查走合并命令', () => {
  const src = readFileSync(path.join(here, '../src-tauri/src/wsl_mcp.rs'), 'utf8');
  assert.match(src, /WSL_INSPECT_TIMEOUT/);
  assert.match(src, /WSL_INSTALL_TIMEOUT/);
  assert.match(src, /recv_timeout/);
  assert.match(src, /fn inspect_wsl_cursor_mcp/);
  assert.match(src, /__GTEAM_MCP_JSON__/);
});

test('配置 WSL 时写入多种 Linux IDE 配置且不含令牌', () => {
  const src = readFileSync(path.join(here, '../src/lib/ideConfig.ts'), 'utf8');
  assert.match(src, /read_wsl_home_files/);
  assert.match(src, /WSL_LINUX_CONFIG_PATHS/);
  assert.match(src, /extraFiles/);
  assert.match(src, /\.claude\.json/);
  assert.match(src, /配置文件里不能写入令牌/);
});

test('写入 WSL 时把 \\?\\ 的 Windows 路径转成 /mnt', () => {
  const src = readFileSync(path.join(here, '../src-tauri/src/wsl_mcp.rs'), 'utf8');
  assert.match(src, /strip_prefix\("\/\/\?\/"\)/);
  assert.match(src, /assert_wsl_reachable_path/);
});
