import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parsePublicKey, verifyFile } from './verify-updater.mjs';

const here = path.dirname(new URL(import.meta.url).pathname);
const script = path.join(here, 'release-updater.mjs');
const verifier = path.join(here, 'verify-updater.mjs');
const repoRoot = path.resolve(here, '..', '..');

// ---- 测试用的一次性密钥（只在内存里，和发布密钥无关）----
const keyId = crypto.randomBytes(8);
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const rawPub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
const pubkeyConfig = Buffer.from(
  `untrusted comment: minisign public key: TEST\n${Buffer.concat([Buffer.from('Ed'), keyId, rawPub]).toString('base64')}\n`,
).toString('base64');

/** 按 minisign 的 ED（预哈希）格式给文件内容签名，再按 Tauri 的习惯整份 base64 一次。 */
function signField(bytes, comment = 'timestamp:1\tfile:x\tversion:9.9.9') {
  const digest = crypto.createHash('blake2b512').update(bytes).digest();
  const sig = crypto.sign(null, digest, privateKey);
  const sigLine = Buffer.concat([Buffer.from('ED'), keyId, sig]).toString('base64');
  const global = crypto.sign(null, Buffer.concat([sig, Buffer.from(comment)]), privateKey).toString('base64');
  const text = `untrusted comment: signature from tauri secret key\n${sigLine}\ntrusted comment: ${comment}\n${global}\n`;
  return Buffer.from(text).toString('base64');
}

test('验签：对得上的文件通过，改过一个字节就不通过', () => {
  const bytes = Buffer.from('gteam.app.tar.gz 内容');
  const field = signField(bytes);
  assert.equal(verifyFile(pubkeyConfig, field, bytes).ok, true);
  const tampered = Buffer.concat([bytes, Buffer.from(' ')]);
  const result = verifyFile(pubkeyConfig, field, tampered);
  assert.equal(result.ok, false);
  assert.match(result.reason, /重新生成 \.sig/);
});

test('验签：重新 ad-hoc 签名后文件变了，旧 .sig 必须被拦下', () => {
  const original = Buffer.from('app tar before codesign');
  const field = signField(original);
  const resigned = Buffer.from('app tar after codesign --force --sign -');
  assert.equal(verifyFile(pubkeyConfig, field, resigned).ok, false);
  // 对重新打包后的文件重新生成 .sig（需要私钥，只能在 CI 里做）才通过
  assert.equal(verifyFile(pubkeyConfig, signField(resigned), resigned).ok, true);
});

test('验签：密钥 ID 对不上要说清楚', () => {
  const other = crypto.generateKeyPairSync('ed25519');
  const field = (() => {
    const bytes = Buffer.from('x');
    const digest = crypto.createHash('blake2b512').update(bytes).digest();
    const sig = crypto.sign(null, digest, other.privateKey);
    const line = Buffer.concat([Buffer.from('ED'), crypto.randomBytes(8), sig]).toString('base64');
    return Buffer.from(`untrusted comment: s\n${line}\ntrusted comment: t\n${crypto.sign(null, Buffer.concat([sig, Buffer.from('t')]), other.privateKey).toString('base64')}\n`).toString('base64');
  })();
  const result = verifyFile(pubkeyConfig, field, Buffer.from('x'));
  assert.equal(result.ok, false);
  assert.match(result.reason, /密钥 ID/);
});

test('仓库里 tauri.conf.json 的公钥是合法的 minisign Ed25519 公钥', () => {
  const conf = JSON.parse(fs.readFileSync(path.join(repoRoot, 'apps/desktop/src-tauri/tauri.conf.json'), 'utf8'));
  const parsed = parsePublicKey(conf.plugins.updater.pubkey);
  assert.equal(parsed.publicKey.length, 32);
  assert.equal(Buffer.from(parsed.keyId).reverse().toString('hex').toUpperCase(), 'AAC61B75550F4BEB');
  assert.deepEqual(conf.plugins.updater.endpoints, ['https://github.com/ncwtf/gteam/releases/latest/download/latest.json']);
});

test('tauri.conf.json：发布包必须生成更新包签名，macOS 在打包时就 ad-hoc 签名整个 app', () => {
  const conf = JSON.parse(fs.readFileSync(path.join(repoRoot, 'apps/desktop/src-tauri/tauri.conf.json'), 'utf8'));
  assert.equal(conf.bundle.createUpdaterArtifacts, true);
  assert.equal(conf.bundle.macOS?.signingIdentity, '-');
});

function makeDist() {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-dist-'));
  const files = {
    'gteam-macos-latest-aarch64-apple-darwin/macos/gteam.app.tar.gz': 'mac-arm',
    'gteam-macos-latest-aarch64-apple-darwin/dmg/gteam_9.9.9_aarch64.dmg': 'dmg-arm',
    'gteam-macos-latest-x86_64-apple-darwin/macos/gteam.app.tar.gz': 'mac-x64',
    'gteam-macos-latest-x86_64-apple-darwin/dmg/gteam_9.9.9_x64.dmg': 'dmg-x64',
    'gteam-windows-latest-x86_64-pc-windows-msvc/nsis/gteam_9.9.9_x64-setup.exe': 'win',
    'gteam-ubuntu-22.04-x86_64-unknown-linux-gnu/appimage/gteam_9.9.9_amd64.AppImage': 'linux',
  };
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dist, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    if (/tar\.gz$|setup\.exe$|AppImage$/.test(rel)) fs.writeFileSync(`${full}.sig`, signField(Buffer.from(content)));
  }
  return dist;
}

test('stage + latest：四个平台都生成，latest.json 的签名能验过', () => {
  const dist = makeDist();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-rel-'));
  const out = path.join(work, 'assets');
  const manifest = path.join(work, 'platforms.json');
  execFileSync('node', [script, 'stage', '--dist', dist, '--out', out, '--manifest', manifest]);
  fs.writeFileSync(path.join(work, 'notes.txt'), '更新说明');
  execFileSync('node', [script, 'latest', '--manifest', manifest, '--version', 'v9.9.9', '--notes-file', path.join(work, 'notes.txt'), '--tag', 'v9.9.9', '--repo', 'ncwtf/gteam', '--out', path.join(work, 'latest.json')]);
  const latest = JSON.parse(fs.readFileSync(path.join(work, 'latest.json'), 'utf8'));
  assert.equal(latest.version, '9.9.9');
  assert.deepEqual(Object.keys(latest.platforms).sort(), ['darwin-aarch64', 'darwin-x86_64', 'linux-x86_64', 'windows-x86_64']);
  assert.match(latest.platforms['darwin-aarch64'].url, /\/v9\.9\.9\/gteam_aarch64\.app\.tar\.gz$/);
  assert.ok(fs.existsSync(path.join(out, 'gteam_aarch64.app.tar.gz.sig')));

  // 用校验脚本整体验一遍（自己造一份带测试公钥的配置）
  const conf = path.join(work, 'tauri.conf.json');
  fs.writeFileSync(conf, JSON.stringify({ plugins: { updater: { pubkey: pubkeyConfig } } }));
  const ok = spawnSync('node', [verifier, '--latest', path.join(work, 'latest.json'), '--assets', out, '--config', conf, '--version', 'v9.9.9'], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /4 个平台签名全部验过/);

  // 模拟「签名后又重新打包了 mac 压缩包」：必须失败并指出是哪个文件
  fs.writeFileSync(path.join(out, 'gteam_x86_64.app.tar.gz'), 'mac-x64 re-signed locally');
  const bad = spawnSync('node', [verifier, '--latest', path.join(work, 'latest.json'), '--assets', out, '--config', conf], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /darwin-x86_64.*gteam_x86_64\.app\.tar\.gz.*对不上/);
});

test('stage：更新包缺 .sig 时报明确的错（createUpdaterArtifacts 没开会这样）', () => {
  const dist = makeDist();
  fs.rmSync(path.join(dist, 'gteam-windows-latest-x86_64-pc-windows-msvc/nsis/gteam_9.9.9_x64-setup.exe.sig'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-rel-'));
  const result = spawnSync('node', [script, 'stage', '--dist', dist, '--out', path.join(work, 'a'), '--manifest', path.join(work, 'm.json')], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing updater signature/);
});
