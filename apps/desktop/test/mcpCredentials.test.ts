import assert from 'node:assert/strict';
import test from 'node:test';
import {
  defaultMcpCredentialsPath,
  mcpCredentialsJson,
  removeCredentialsTeam
} from '../src/lib/mcpCredentials.ts';

test('凭据文件路径在用户目录下', () => {
  assert.equal(defaultMcpCredentialsPath('/home/hunter', 'linux'), '/home/hunter/.gteam/mcp-credentials.json');
  assert.equal(defaultMcpCredentialsPath('C:\\Users\\hunter', 'windows'), 'C:\\Users\\hunter\\.gteam\\mcp-credentials.json');
});

test('凭据 JSON 含令牌，删除指定团队后不再出现', () => {
  const raw = mcpCredentialsJson([
    { serverUrl: 'http://192.168.1.200:3000/', token: 'aaa', teamName: 'qkk' },
    { serverUrl: 'http://example.com', token: 'bbb', teamName: 'other' }
  ]);
  const parsed = JSON.parse(raw);
  assert.equal(parsed.teams[0].serverUrl, 'http://192.168.1.200:3000');
  assert.equal(parsed.teams[0].token, 'aaa');
  const next = JSON.parse(removeCredentialsTeam(raw, 'http://192.168.1.200:3000'));
  assert.deepEqual(next.teams.map((item: { teamName: string }) => item.teamName), ['other']);
});
