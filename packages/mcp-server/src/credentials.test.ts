import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { mergeTeamsWithCredentials, publicTeams } from './credentials.ts';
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

test('旧配置里的明文令牌仍然可用，公开列表不含令牌', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-creds-'));
  const file = path.join(dir, 'mcp-credentials.json');
  fs.writeFileSync(file, JSON.stringify({
    teams: [{ serverUrl: 'http://192.168.1.200:3000', token: 'from-file', teamName: 'qkk' }]
  }));
  process.env.GTEAM_CREDENTIALS_FILE = file;
  try {
    const merged = mergeTeamsWithCredentials([
      { serverUrl: 'http://192.168.1.200:3000/', teamName: 'qkk' },
      { serverUrl: 'http://example.com', token: 'inline', teamName: 'other' }
    ]);
    assert.equal(merged[0].token, 'from-file');
    assert.equal(merged[1].token, 'inline');
    assert.deepEqual(publicTeams(merged).map((item) => Object.keys(item).sort()), [
      ['serverUrl', 'teamName'],
      ['serverUrl', 'teamName']
    ]);
  } finally {
    delete process.env.GTEAM_CREDENTIALS_FILE;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Git 远程地址忽略协议和 .git 后可比较', () => {
  assert.equal(
    gitUrlsEquivalent('git@github.com:ncwtf/gteam.git', 'https://github.com/ncwtf/gteam'),
    true
  );
  assert.equal(normalizeGitUrl('https://github.com/ncwtf/gteam.git/'), 'github.com/ncwtf/gteam');
});
