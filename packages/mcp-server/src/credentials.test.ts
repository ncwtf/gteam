import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { mergeTeamsWithCredentials, publicTeams, resolveCredHelper } from './credentials.ts';
import { normalizeGitUrl, gitUrlsEquivalent } from '@gteam/shared';
import { readTemplate } from './specTools.ts';
import { migrateCursorText, syncWslCursor } from './wslCursor.ts';

const legacyCursor = '~/.local/share/gteam/gteam-mcp';
const packaged = '/mnt/d/GTeam Desktop/binaries/gteam-mcp-x86_64-unknown-linux-gnu';
function cursorFixture(command: string) {
  const env = {
    GTEAM_TEAMS: JSON.stringify([{ teamName: '测试团队', serverUrl: 'https://example.test', credentialUrl: 'https://example.org' }]),
    GTEAM_DEFAULT_TEAM: '测试团队',
    GTEAM_CRED_HELPER: '/home/test/my-helper',
  };
  return JSON.stringify({
    mcpServers: {
      other: { command: '/opt/tool', env: { KEEP: 'yes' } },
      gteam: { command, args: ['--flag'], env, disabled: true },
    },
  }, null, 2).replaceAll('\n', '\r\n') + '\r\n';
}

test('WSL Cursor 只替换旧版启动路径，保留团队、凭据助手、参数、其他服务和原始格式', () => {
  for (const command of [legacyCursor, '/home/test/.local/share/gteam/gteam-mcp', packaged.replace('/mnt/d/', '/mnt/c/')]) {
    const original = '\uFEFF' + cursorFixture(command);
    const result = migrateCursorText(original, '/home/test', packaged);
    assert.equal(result, original.replace(command, packaged));
    assert.equal(migrateCursorText(result!, '/home/test', packaged), undefined);
  }
});

test('WSL Cursor 跳过自定义命令、其他用户及未配置 GTeam 的文件，拒绝歧义替换', () => {
  for (const value of ['/opt/custom/gteam-mcp', '/home/other/.local/share/gteam/gteam-mcp', 'node', 'bash', 'gteam-mcp']) {
    assert.equal(migrateCursorText(cursorFixture(value), '/home/test', packaged), undefined);
  }
  assert.equal(migrateCursorText('{}', '/home/test', packaged), undefined);
  const duplicate = cursorFixture(legacyCursor).replace('/opt/tool', legacyCursor);
  assert.throws(() => migrateCursorText(duplicate, '/home/test', packaged));
});

test('WSL Cursor 不新建配置、不跟随链接，安全替换并保留权限', { skip: process.platform !== 'linux' }, (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-wsl-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.cursor');
  const file = path.join(dir, 'mcp.json');
  const original = cursorFixture(legacyCursor);
  assert.equal(syncWslCursor(home, packaged), 'skipped');
  assert.ok(!fs.existsSync(dir));
  fs.mkdirSync(dir);
  const target = path.join(home, 'other');
  fs.writeFileSync(target, original);
  fs.symlinkSync(target, file);
  assert.equal(syncWslCursor(home, packaged), 'skipped');
  assert.equal(fs.readFileSync(target, 'utf8'), original);
  fs.unlinkSync(file);
  fs.writeFileSync(file, '{broken', { mode: 0o600 });
  assert.throws(() => syncWslCursor(home, packaged));
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
  fs.writeFileSync(file, original);
  assert.equal(syncWslCursor(home, packaged), 'updated');
  const stat = fs.statSync(file);
  assert.equal(stat.mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(file, 'utf8'), original.replace(legacyCursor, packaged));
  assert.equal(syncWslCursor(home, packaged), 'unchanged');
  assert.equal(fs.statSync(file).ino, stat.ino);
  assert.deepEqual(fs.readdirSync(dir), ['mcp.json']);
});

test('WSL 已使用新版命令时，只修复失效的 Windows 凭据助手路径', { skip: process.platform !== 'linux' }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam wsl-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binary = path.join(root, 'binaries', path.basename(packaged));
  const helper = path.join(root, 'gteam-cred.exe');
  const stale = '/mnt/q/gteam-old/gteam-cred.exe';
  const original = cursorFixture(binary).replace('/home/test/my-helper', stale);
  assert.equal(migrateCursorText(original, '/home/test', binary), undefined);
  fs.writeFileSync(helper, 'fixture');
  const migrated = migrateCursorText(original, '/home/test', binary);
  assert.equal(migrated, original.replace(stale, helper));
  assert.equal(migrateCursorText(migrated!, '/home/test', binary), undefined);
});

test('内嵌模板不依赖磁盘上的 docs/templates', () => {
  const previous = process.cwd();
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-tmpl-'));
  try {
    process.chdir(empty);
    const agents = readTemplate('AGENTS.md');
    const handoff = readTemplate('handoff.md');
    assert.match(agents, /gteam/);
    assert.match(handoff, /交接|做了什么/);
  } finally {
    process.chdir(previous);
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

function writeHelper(dir: string, script: string): string {
  const file = path.join(dir, process.platform === 'win32' ? 'gteam-cred.cmd' : 'gteam-cred');
  if (process.platform === 'win32') {
    fs.writeFileSync(file, `@echo off\r\n${script}\r\n`);
  } else {
    fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  }
  return file;
}

test('从系统凭据助手读取令牌，公开列表不含令牌；旧配置里的明文令牌仍然可用', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-creds-'));
  try {
    const helper = writeHelper(dir, process.platform === 'win32'
      ? 'if /I "%~1"=="get" if /I "%~2"=="http://192.168.1.200:3000" (echo from-keyring & exit /b 0)\r\nexit /b 2'
      : 'if [ "$1" = "get" ] && [ "$2" = "http://192.168.1.200:3000" ]; then echo from-keyring; exit 0; fi; exit 2');
    const merged = mergeTeamsWithCredentials([
      { serverUrl: 'http://192.168.1.200:3000/', teamName: 'qkk' },
      { serverUrl: 'http://example.com', token: 'inline', teamName: 'other' },
      { serverUrl: 'http://192.168.1.200:3000', credentialUrl: 'http://qkk.local:3000', teamName: 'alias' }
    ], { helper });
    assert.equal(merged[0].token, 'from-keyring');
    assert.equal(merged[1].token, 'inline');
    assert.equal(merged[2].token, 'from-keyring');
    assert.deepEqual(publicTeams(merged).map((item) => Object.keys(item).sort()), [
      ['serverUrl', 'teamName'],
      ['serverUrl', 'teamName'],
      ['credentialUrl', 'serverUrl', 'teamName']
    ]);
    assert.equal(publicTeams(merged)[2].credentialUrl, 'http://qkk.local:3000');
    assert.equal(resolveCredHelper({ GTEAM_CRED_HELPER: helper }), helper);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('没有助手也没有明文令牌时补不上令牌', () => {
  const merged = mergeTeamsWithCredentials(
    [{ serverUrl: 'http://192.168.1.200:3000', teamName: 'qkk' }],
    { helper: path.join(os.tmpdir(), 'gteam-cred-missing-binary') }
  );
  assert.equal(merged[0].token, '');
});

test('Git 远程地址忽略协议和 .git 后可比较', () => {
  assert.equal(
    gitUrlsEquivalent('git@github.com:ncwtf/gteam.git', 'https://github.com/ncwtf/gteam'),
    true
  );
  assert.equal(normalizeGitUrl('https://github.com/ncwtf/gteam.git/'), 'github.com/ncwtf/gteam');
});
