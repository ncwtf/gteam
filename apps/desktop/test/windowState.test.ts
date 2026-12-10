import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));

test('桌面端接入 tauri-plugin-window-state，主窗口与预览窗记住位置尺寸', () => {
  const cargo = readFileSync(path.join(here, '../src-tauri/Cargo.toml'), 'utf8');
  assert.match(cargo, /tauri-plugin-window-state\s*=\s*"2"/);

  const main = readFileSync(path.join(here, '../src-tauri/src/main.rs'), 'utf8');
  assert.match(main, /tauri_plugin_window_state::Builder/);
  assert.match(main, /StateFlags::SIZE/);
  assert.match(main, /StateFlags::POSITION/);
  assert.match(main, /StateFlags::MAXIMIZED/);
  // 托盘隐藏主窗口，不能把 VISIBLE 一并还原，否则下次启动可能看不见
  assert.doesNotMatch(main, /StateFlags::VISIBLE/);
  assert.match(main, /with_filter\(\|label\|/);
  assert.match(main, /label == "main" \|\| label\.starts_with\("preview-"\)/);
  assert.match(main, /"preview"/);

  const defaultCap = readFileSync(path.join(here, '../src-tauri/capabilities/default.json'), 'utf8');
  const previewCap = readFileSync(path.join(here, '../src-tauri/capabilities/preview.json'), 'utf8');
  assert.match(defaultCap, /"window-state:default"/);
  assert.match(previewCap, /"window-state:default"/);
});

test('启动时兜底异常窗口状态：最小化/细条/屏外恢复默认尺寸居中', () => {
  const main = readFileSync(path.join(here, '../src-tauri/src/main.rs'), 'utf8');
  assert.match(main, /window_guard::restore_main_window\(/);
  const guard = readFileSync(path.join(here, '../src-tauri/src/window_guard.rs'), 'utf8');
  assert.match(guard, /-30000/);
  assert.match(guard, /window\.center\(\)/);
  // 0.3.0 贴边收起留下的细条（旧 window-state）仍按异常状态兜底
  assert.match(guard, /fn legacy_edge_docked_strip_is_reset/);
});

test('贴边收起已整体移除（与 Windows 窗口化冲突）：无监听线程、不再改动最大化/窗口化几何', () => {
  assert.equal(existsSync(path.join(here, '../src-tauri/src/edge_dock.rs')), false);
  const main = readFileSync(path.join(here, '../src-tauri/src/main.rs'), 'utf8');
  assert.doesNotMatch(main, /edge_dock|EdgeDock|start_edge_dock_watcher|restore_docked_main/);
  // 托盘/全局快捷键保留，只做显示/隐藏
  assert.match(main, /register\("CommandOrControl\+Shift\+G"\)/);
  assert.match(main, /TrayIconBuilder/);
  const toggle = main.slice(main.indexOf('fn toggle_main_visibility'));
  assert.doesNotMatch(toggle, /set_position|set_size|maximize|set_fullscreen/);
  // 除启动兜底外，Rust 侧没有任何代码再调用 set_position/set_size/maximize
  const srcDir = path.join(here, '../src-tauri/src');
  for (const f of readdirSync(srcDir).filter((n) => n.endsWith('.rs') && n !== 'window_guard.rs')) {
    const text = readFileSync(path.join(srcDir, f), 'utf8');
    assert.doesNotMatch(text, /\.set_position\(|\.set_size\(|\.maximize\(|\.unmaximize\(|cursor_position|GetCursorPos/, f);
  }
});
