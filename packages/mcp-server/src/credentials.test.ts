import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { mergeTeamsWithCredentials, publicTeams, resolveCredHelper } from './credentials.ts';
import { normalizeGitUrl, gitUrlsEquivalent } from '@gteam/shared';
import { readTemplate } from './specTools.ts';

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
