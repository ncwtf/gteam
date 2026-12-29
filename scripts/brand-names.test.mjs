// 产品对外只叫 GTeam，不带任何展开（God Team / GodTeam / Group Team …）。
// 技术标识符（包名、二进制名、目录名 gteam）不受影响，这里只拦「长名」。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// God Team / God-Team / GodTeam / Group Team / GroupTeam / gteam (God ...) / 团队之神
const FORBIDDEN = /god[\s_-]*team|group[\s_-]*team|gteam\s*[(（]\s*(god|group)|团队之神|上帝团队/i;
const SKIP_FILE = new Set(['scripts/brand-names.test.mjs']);
const BINARY = /\.(png|jpe?g|gif|ico|icns|woff2?|ttf|otf|zip|gz|exe|dmg|msi|deb|rpm|AppImage)$/i;

function trackedFiles() {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return out.split('\0').filter(Boolean);
}

test('仓库里没有 God Team / GodTeam / Group Team 之类的产品长名', () => {
  const hits = [];
  for (const rel of trackedFiles()) {
    if (SKIP_FILE.has(rel) || BINARY.test(rel)) continue;
    const full = path.join(root, rel);
    let text;
    try {
      if (!fs.statSync(full).isFile()) continue;
      text = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    if (text.includes('\u0000')) continue;
    text.split(/\r?\n/).forEach((line, index) => {
      if (FORBIDDEN.test(line)) hits.push(`${rel}:${index + 1}: ${line.trim().slice(0, 120)}`);
    });
  }
  assert.deepEqual(hits, [], `产品只叫 GTeam，不要带展开：\n${hits.join('\n')}`);
});

test('守卫本身认得出各种写法', () => {
  for (const bad of ['God Team', 'god team', 'GodTeam', 'God-Team', 'Group Team', 'GroupTeam', 'gteam (God Team)', 'gteam（Group Team）', '团队之神']) {
    assert.ok(FORBIDDEN.test(bad), bad);
  }
  for (const ok of ['GTeam', 'gteam', 'gteam (desktop)', 'team of gods?', 'Godot team', 'gteam-mcp', 'Good team']) {
    assert.ok(!FORBIDDEN.test(ok), ok);
  }
});

test('界面里的产品名是 GTeam', () => {
  const settings = [
    fs.readFileSync(path.join(root, 'apps/desktop/src/components/SettingsView.tsx'), 'utf8'),
    fs.readFileSync(path.join(root, 'apps/desktop/src/components/settings/SettingsAboutTab.tsx'), 'utf8'),
  ].join('\n');
  assert.ok(settings.includes('关于 GTeam'));
  assert.ok(settings.includes('GTeam 是一个去中心化的团队协作工具'));
  const conf = JSON.parse(fs.readFileSync(path.join(root, 'apps/desktop/src-tauri/tauri.conf.json'), 'utf8'));
  assert.equal(conf.app.windows[0].title, 'GTeam');
  // 技术标识不变
  assert.equal(conf.productName, 'gteam');
  assert.equal(conf.identifier, 'com.gteam.desktop');
});
