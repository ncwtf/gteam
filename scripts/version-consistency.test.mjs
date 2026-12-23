// 桌面端版本号在四个地方各写一份，必须一致（CI 发版时按最新 v* tag +1 或指定预发布 tag 会统一改写这几处）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('桌面端版本号：package.json / tauri.conf.json / Cargo.toml / Cargo.lock 一致', () => {
  const pkg = JSON.parse(read('apps/desktop/package.json')).version;
  const conf = JSON.parse(read('apps/desktop/src-tauri/tauri.conf.json')).version;
  const cargo = read('apps/desktop/src-tauri/Cargo.toml').match(/^version = "([^"]+)"/m)?.[1];
  const lock = read('apps/desktop/src-tauri/Cargo.lock').match(/name = "gteam"\nversion = "([^"]+)"/)?.[1];
  assert.match(pkg, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/);
  assert.deepEqual({ pkg, conf, cargo, lock }, { pkg, conf: pkg, cargo: pkg, lock: pkg });
});

test('CPUI 版本号：Cargo.toml / Cargo.lock 与桌面端 package.json 一致', () => {
  const pkg = JSON.parse(read('apps/desktop/package.json')).version;
  const cargo = read('apps/desktop-cpui/Cargo.toml').match(/^version = "([^"]+)"/m)?.[1];
  const lock = read('apps/desktop-cpui/Cargo.lock').match(/name = "gteam-desktop-cpui"\nversion = "([^"]+)"/)?.[1];
  assert.deepEqual({ cargo, lock }, { cargo: pkg, lock: pkg });
});

test('有对应版本的发布说明草稿时，标题里的版本和源码一致', () => {
  const version = JSON.parse(read('apps/desktop/package.json')).version;
  const file = path.join(root, 'docs/release-notes', `${version}.md`);
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(text, new RegExp(`^# GTeam ${escaped}$`, 'm'));
  assert.match(text, /deb/);
  assert.match(text, /rpm/);
  assert.match(text, /MSI/i);
  assert.match(text, /手动/);
});
