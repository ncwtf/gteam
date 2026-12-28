import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_APP_PATH,
  FIRST_LAUNCH_NOTE,
  appendQuarantineWarning,
  postConfigureWarning,
  quarantineHint,
  quarantineStillPresent,
  shellQuote,
  xattrCommand,
  type QuarantineStatus,
} from '../src/lib/quarantineCore.ts';

function status(partial: Partial<QuarantineStatus> = {}): QuarantineStatus {
  return {
    applicable: true,
    appPath: '/Applications/gteam.app',
    mcpPath: '/Applications/gteam.app/Contents/MacOS/gteam-mcp',
    appQuarantined: false,
    mcpQuarantined: false,
    command: 'xattr -dr com.apple.quarantine /Applications/gteam.app',
    startup: 'removed',
    startupDetail: null,
    ...partial,
  };
}

test('手动命令用实际安装路径，未知时用 /Applications/gteam.app，特殊字符加引号', () => {
  assert.equal(xattrCommand(), 'xattr -dr com.apple.quarantine /Applications/gteam.app');
  assert.equal(xattrCommand(null), 'xattr -dr com.apple.quarantine ' + DEFAULT_APP_PATH);
  assert.equal(xattrCommand('/Users/me/Apps/gteam.app'), 'xattr -dr com.apple.quarantine /Users/me/Apps/gteam.app');
  assert.equal(xattrCommand('/Users/me/My Apps/gteam.app'), "xattr -dr com.apple.quarantine '/Users/me/My Apps/gteam.app'");
  assert.equal(shellQuote("/a/it's.app"), "'/a/it'\\''s.app'");
  assert.equal(shellQuote('/a/$(rm -rf x).app'), "'/a/$(rm -rf x).app'");
});

test('非 Mac：不显示提示，也不会报警', () => {
  for (const os of ['windows', 'linux', null, undefined]) {
    assert.equal(quarantineHint(null, os).show, false);
    assert.equal(quarantineHint(status({ applicable: false }), os).show, false);
  }
  assert.equal(quarantineHint(status({ applicable: false }), 'macos').show, false);
  assert.equal(postConfigureWarning(status({ applicable: false, appQuarantined: true })), null);
});

test('Mac：始终显示提示和命令；标记仍在或自动清理失败时是醒目样式', () => {
  const calm = quarantineHint(status(), 'macos');
  assert.equal(calm.show, true);
  assert.equal(calm.urgent, false);
  assert.equal(calm.command, 'xattr -dr com.apple.quarantine /Applications/gteam.app');

  const unknown = quarantineHint(null, 'macos');
  assert.equal(unknown.show, true);
  assert.equal(unknown.command, 'xattr -dr com.apple.quarantine /Applications/gteam.app');

  const still = quarantineHint(
    status({ mcpQuarantined: true, command: "xattr -dr com.apple.quarantine '/Users/me/My Apps/gteam.app'" }),
    'macos',
  );
  assert.equal(still.urgent, true);
  assert.ok(still.command.includes('/Users/me/My Apps/gteam.app'));

  const failed = quarantineHint(status({ startup: 'failed', startupDetail: 'Operation not permitted' }), 'macos');
  assert.equal(failed.urgent, true);
  assert.ok(failed.body.includes('Operation not permitted'));
});

test('配置完成后检测：标记还在就警告并带命令，没有就保持原提示', () => {
  const ok = status();
  assert.equal(quarantineStillPresent(ok), false);
  assert.equal(appendQuarantineWarning('已写入 x', ok), '已写入 x');
  assert.equal(appendQuarantineWarning('已写入 x', null), '已写入 x');

  const bad = status({ mcpQuarantined: true });
  const text = appendQuarantineWarning('已写入 x', bad);
  assert.ok(text.startsWith('已写入 x；'));
  assert.ok(text.includes('gteam-mcp'));
  assert.ok(text.includes('xattr -dr com.apple.quarantine /Applications/gteam.app'));

  const app = postConfigureWarning(status({ appQuarantined: true }))!;
  assert.ok(app.includes('gteam.app'));
});

test('第一次打开需要在「隐私与安全性」里允许一次；说明里保留手动命令作兜底', () => {
  assert.ok(FIRST_LAUNCH_NOTE.includes('系统设置 → 隐私与安全性'));
  assert.ok(FIRST_LAUNCH_NOTE.includes('不会再被拦住'));
});

const here = path.dirname(fileURLToPath(import.meta.url));

test('接线：启动时只在后台线程清理自己的 bundle；前端只调只读的 quarantine_status，从不移除标记', () => {
  const main = readFileSync(path.join(here, '../src-tauri/src/main.rs'), 'utf8');
  assert.match(main, /quarantine::run_startup_cleanup/);
  assert.match(main, /quarantine::quarantine_status/);
  assert.match(main, /std::thread::spawn/);
  const ide = readFileSync(path.join(here, '../src/lib/ideConfig.ts'), 'utf8');
  assert.match(ide, /invoke<QuarantineStatus>\('quarantine_status'\)/);
  const settings = readFileSync(path.join(here, '../src/components/SettingsView.tsx'), 'utf8');
  for (const src of [ide, settings]) {
    assert.doesNotMatch(src, /removexattr|remove_quarantine|xattr -dr[^'"`]*exec|Command\.create/);
  }
  // 命令里没有 sudo，也不递归处理 bundle 以外的东西
  assert.doesNotMatch(xattrCommand('/Applications/gteam.app'), /sudo|\s\/\s/);
});
