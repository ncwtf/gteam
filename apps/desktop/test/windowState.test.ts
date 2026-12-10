import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

test('启动时兜底异常窗口状态：最小化/细条/屏外恢复默认尺寸居中；贴边不处理最小化/最大化', () => {
  const main = readFileSync(path.join(here, '../src-tauri/src/main.rs'), 'utf8');
  assert.match(main, /window_guard::sanitize_main_window\(app\.handle\(\)\)/);
  assert.match(main, /edge_dock::restore_docked_main\(app\)/);
  const guard = readFileSync(path.join(here, '../src-tauri/src/window_guard.rs'), 'utf8');
  assert.match(guard, /-30000/);
  assert.match(guard, /window\.center\(\)/);
  const dock = readFileSync(path.join(here, '../src-tauri/src/edge_dock.rs'), 'utf8');
  assert.match(dock, /is_minimized\(\)/);
  assert.match(dock, /is_maximized\(\)/);
});
