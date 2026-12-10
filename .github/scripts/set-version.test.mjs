import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { applyVersion, nextPatchVersion, setVersionInText } from './set-version.mjs';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'set-version.mjs');

function fixture(version, { tags = [], omit = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-setver-'));
  const w = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  w('apps/desktop/package.json', `{\n  "name": "@gteam/desktop",\n  "version": "${version}"\n}\n`);
  w('apps/desktop/src-tauri/tauri.conf.json', omit === 'conf' ? '{\n  "productName": "gteam"\n}\n' : `{\n  "productName": "gteam",\n  "version": "${version}"\n}\n`);
  w('apps/desktop/src-tauri/Cargo.toml', omit === 'cargo' ? '[package]\nname = "gteam"\n' : `[package]\nname = "gteam"\nversion = "${version}"\n`);
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=x', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: root });
  for (const tag of tags) execFileSync('git', ['tag', tag], { cwd: root });
  return root;
}
const run = (root, args = []) => spawnSync('node', [script, '--root', root, ...args], { encoding: 'utf8' });
const versions = (root) => ({
  pkg: JSON.parse(fs.readFileSync(path.join(root, 'apps/desktop/package.json'), 'utf8')).version,
  conf: JSON.parse(fs.readFileSync(path.join(root, 'apps/desktop/src-tauri/tauri.conf.json'), 'utf8')).version,
  cargo: fs.readFileSync(path.join(root, 'apps/desktop/src-tauri/Cargo.toml'), 'utf8').match(/^version = "([^"]+)"/m)?.[1],
});

test('0.3.1 → 0.3.2（最新 tag v0.3.1）：三处都改成 0.3.2', () => {
  const root = fixture('0.3.1', { tags: ['v0.3.0', 'v0.3.1'] });
  const r = run(root);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Next version v0\.3\.2 \(from v0\.3\.1\)/);
  assert.deepEqual(versions(root), { pkg: '0.3.2', conf: '0.3.2', cargo: '0.3.2' });
});

test('0.3.2 → 0.3.2（源码已经是目标版本）：通过，不报 version field not found，退出码 0', () => {
  const root = fixture('0.3.2', { tags: ['v0.3.0', 'v0.3.1'] });
  const r = run(root);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /not found/);
  assert.match(r.stdout, /已经是 0\.3\.2，无需改动/);
  assert.deepEqual(versions(root), { pkg: '0.3.2', conf: '0.3.2', cargo: '0.3.2' });
});

test('没有版本字段：失败（退出码 1），指出是哪个文件', () => {
  for (const omit of ['conf', 'cargo']) {
    const root = fixture('0.3.1', { tags: ['v0.3.1'], omit });
    const r = run(root);
    assert.equal(r.status, 1, `${omit}: ${r.stdout}`);
    assert.match(r.stderr, omit === 'conf' ? /version field not found in apps\/desktop\/src-tauri\/tauri\.conf\.json/ : /version field not found in apps\/desktop\/src-tauri\/Cargo\.toml/);
  }
});

test('一部分已经是目标版本、一部分不是：只改不一致的', () => {
  const root = fixture('0.3.1', { tags: ['v0.3.1'] });
  const pkgPath = path.join(root, 'apps/desktop/package.json');
  fs.writeFileSync(pkgPath, fs.readFileSync(pkgPath, 'utf8').replace('0.3.1', '0.3.2'));
  const r = run(root);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(versions(root), { pkg: '0.3.2', conf: '0.3.2', cargo: '0.3.2' });
});

test('推 tag：版本取这个 tag（源码是 0.3.2、tag 是 v0.3.3 时改成 0.3.3；一致时不改）', () => {
  const root = fixture('0.3.2', { tags: ['v0.3.1', 'v0.3.3'] });
  const r = run(root, ['--tag', 'v0.3.3']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(versions(root), { pkg: '0.3.3', conf: '0.3.3', cargo: '0.3.3' });
  const same = fixture('0.3.2', { tags: ['v0.3.2'] });
  const r2 = run(same, ['--tag', 'v0.3.2']);
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /无需改动/);
  assert.equal(run(same, ['--tag', 'latest']).status, 1);
});

test('没有任何 vX.Y.Z tag：失败', () => {
  const root = fixture('0.3.1', { tags: ['nightly'] });
  const r = run(root);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /No vX\.Y\.Z tag found/);
});

test('单元：nextPatchVersion 按数值排序（v0.3.10 大于 v0.3.9）；setVersionInText 的几种结果', () => {
  assert.deepEqual(nextPatchVersion(['v0.3.9', 'v0.3.10', 'x']), { version: '0.3.11', from: 'v0.3.10' });
  assert.equal(setVersionInText('{"version": "1.0.0"}', '1.0.0', 'json').status, 'unchanged');
  assert.equal(setVersionInText('{"version": "1.0.0"}', '1.0.1', 'json').text, '{"version": "1.0.1"}');
  assert.throws(() => setVersionInText('{}', '1.0.1', 'json', 'x.json'), /version field not found in x\.json/);
  assert.equal(setVersionInText('[package]\nversion = "1.0.0"\n', '1.0.1', 'toml').text, '[package]\nversion = "1.0.1"\n');
  assert.ok(typeof applyVersion === 'function');
});
