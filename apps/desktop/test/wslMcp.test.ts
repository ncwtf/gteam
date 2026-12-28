import assert from 'node:assert/strict';
import test from 'node:test';
import type { TeamConnection } from '@gteam/shared';
import {
  canWslReachServerUrl,
  decodeWslListBuffer,
  parseWslListOutput,
  rewriteTeamsForWsl,
  windowsPathToWsl,
  mcpJsonContainsToken,
  summarizeWslTag,
  wslMcpEntry,
  wslReachableServerUrl
} from '../src/lib/wslMcp.ts';

test('qkk.local 换成可在 WSL 访问的 IP', () => {
  assert.equal(wslReachableServerUrl('http://qkk.local:3000', '192.168.1.200'), 'http://192.168.1.200:3000');
  assert.equal(wslReachableServerUrl('http://192.168.1.200:3000/', '10.0.0.1'), 'http://192.168.1.200:3000');
  assert.equal(wslReachableServerUrl('http://127.0.0.1:3000', '192.168.1.200'), 'http://192.168.1.200:3000');
});

test('HTTPS 域名在 WSL 配置中保持原域名，不改写成 IP', () => {
  assert.equal(
    wslReachableServerUrl('https://s5.qikangkang.com:18443', '198.18.5.190'),
    'https://s5.qikangkang.com:18443',
  );
  assert.equal(
    wslReachableServerUrl('https://s5.qikangkang.com:18443/', '198.18.5.190'),
    'https://s5.qikangkang.com:18443',
  );
  assert.equal(canWslReachServerUrl('https://s5.qikangkang.com:18443', null), true);
  assert.equal(canWslReachServerUrl('https://localhost:18443', '192.168.1.200'), false);
  assert.equal(canWslReachServerUrl('http://qkk.local:3000', null), false);
  assert.equal(canWslReachServerUrl('http://qkk.local:3000', '192.168.1.200'), true);

  let resolvedCalled = false;
  const rewritten = rewriteTeamsForWsl(
    [
      { serverUrl: 'https://s5.qikangkang.com:18443/', teamName: '苏商E家' },
      { serverUrl: 'http://qkk.local:3000', teamName: 'qkk' },
    ],
    (host) => {
      if (host === 's5.qikangkang.com') resolvedCalled = true;
      return host === 'qkk.local' ? '192.168.1.200' : '198.18.5.190';
    },
  );
  assert.equal(resolvedCalled, false);
  assert.equal(rewritten[0].serverUrl, 'https://s5.qikangkang.com:18443');
  assert.equal(rewritten[0].credentialUrl, undefined);
  assert.equal(rewritten[1].serverUrl, 'http://192.168.1.200:3000');
  assert.equal(rewritten[1].credentialUrl, 'http://qkk.local:3000');

  const connections: TeamConnection[] = [{
    id: 'https-1',
    serverUrl: 'https://s5.qikangkang.com:18443',
    token: 'secret-token',
    teamName: '苏商E家',
    userId: 'u',
    userName: 'n',
    isActive: true,
    joinedAt: new Date(),
  }];
  const entry = wslMcpEntry(connections, 'https-1', () => '198.18.5.190');
  const teams = JSON.parse(entry.env.GTEAM_TEAMS);
  assert.equal(teams[0].serverUrl, 'https://s5.qikangkang.com:18443');
  assert.equal(teams[0].credentialUrl, undefined);
  assert.equal(teams[0].token, undefined);
});

test('写入 WSL 的 MCP 条目使用 Linux 程序路径和解析后的地址', () => {
  const connections: TeamConnection[] = [{
    id: '1',
    serverUrl: 'http://qkk.local:3000',
    token: 'secret-token',
    teamName: 'qkk',
    userId: 'u',
    userName: 'n',
    isActive: true,
    joinedAt: new Date()
  }];
  const entry = wslMcpEntry(connections, '1', (host) => host === 'qkk.local' ? '192.168.1.200' : null);
  assert.equal(entry.command, '~/.local/share/gteam/gteam-mcp');
  assert.deepEqual(entry.args, []);
  const teams = JSON.parse(entry.env.GTEAM_TEAMS);
  assert.equal(teams[0].serverUrl, 'http://192.168.1.200:3000');
  assert.equal(teams[0].credentialUrl, 'http://qkk.local:3000');
  assert.equal(teams[0].token, undefined);
  assert.equal(JSON.stringify(entry.env).includes('secret-token'), false);
  const withHelper = wslMcpEntry(connections, '1', (host) => host === 'qkk.local' ? '192.168.1.200' : null, '/mnt/c/Program Files/gteam/gteam-cred.exe');
  assert.equal(withHelper.env.GTEAM_CRED_HELPER, '/mnt/c/Program Files/gteam/gteam-cred.exe');
});

test('解析 wsl -l -v 文本，跳过 docker-desktop', () => {
  const text = '  NAME              STATE           VERSION\n* Ubuntu            Running         2\n  docker-desktop    Running         2\n  Debian            Stopped         2\n';
  const distros = parseWslListOutput(text);
  assert.deepEqual(distros.map((item) => item.name), ['Ubuntu', 'Debian']);
  assert.equal(distros[0].isDefault, true);
  assert.equal(distros[0].running, true);
  assert.equal(distros[1].running, false);
});

test('UTF-16LE 的 WSL 列表也能解码', () => {
  const source = '* Ubuntu  Running  2\n';
  const bytes = new Uint8Array(source.length * 2);
  for (let i = 0; i < source.length; i += 1) {
    bytes[i * 2] = source.charCodeAt(i);
    bytes[i * 2 + 1] = 0;
  }
  const distros = parseWslListOutput(decodeWslListBuffer(bytes));
  assert.equal(distros[0]?.name, 'Ubuntu');
});

test('Windows 路径转成 WSL 的 /mnt 路径', () => {
  assert.equal(windowsPathToWsl('C:\\Users\\hunter\\gteam-mcp-linux'), '/mnt/c/Users/hunter/gteam-mcp-linux');
  assert.equal(
    windowsPathToWsl('\\\\?\\D:\\Users\\hunter\\AppData\\Local\\gteam\\binaries\\gteam-mcp-x86_64-unknown-linux-gnu'),
    '/mnt/d/Users/hunter/AppData/Local/gteam/binaries/gteam-mcp-x86_64-unknown-linux-gnu',
  );
  assert.equal(
    windowsPathToWsl('//?/D:/Users/hunter/AppData/Local/gteam/binaries/gteam-mcp-x86_64-unknown-linux-gnu'),
    '/mnt/d/Users/hunter/AppData/Local/gteam/binaries/gteam-mcp-x86_64-unknown-linux-gnu',
  );
});

test('mcp.json 不得带令牌', () => {
  const clean = JSON.stringify({ mcpServers: { gteam: { env: { GTEAM_TEAMS: JSON.stringify([{ serverUrl: 'http://192.168.1.200:3000', teamName: 'qkk' }]) } } } });
  assert.equal(mcpJsonContainsToken(clean), false);
  const dirty = JSON.stringify({ mcpServers: { gteam: { env: { GTEAM_TEAMS: JSON.stringify([{ serverUrl: 'http://192.168.1.200:3000', token: 'secret-token' }]) } } } });
  assert.equal(mcpJsonContainsToken(dirty), true);
});

test('WSL 小标签按检查结果汇总', () => {
  assert.deepEqual(summarizeWslTag([], true, ''), { label: 'WSL 检查中', kind: 'wait' });
  assert.equal(summarizeWslTag([], false, ''), null);
  assert.deepEqual(summarizeWslTag([], false, 'timeout'), { label: 'WSL 检查失败', kind: 'fail' });
  const ubuntu = { distro: { running: true }, status: 'configured' };
  const stopped = { distro: { running: false }, status: 'unconfigured', inspectNote: '发行版未运行' };
  assert.deepEqual(summarizeWslTag([ubuntu], false, ''), { label: 'WSL 已同步', kind: 'ok' });
  assert.deepEqual(summarizeWslTag([stopped], false, ''), { label: 'WSL 未检查', kind: 'off' });
  assert.deepEqual(summarizeWslTag([{ distro: { running: true }, status: 'unconfigured' }], false, ''), { label: 'WSL 未同步', kind: 'off' });
});
