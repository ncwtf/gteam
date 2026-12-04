import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultMcpCredentialsPath } from '../src/lib/mcpCredentials.ts';

test('旧明文凭据文件路径仍指向用户目录，便于清理', () => {
  assert.equal(defaultMcpCredentialsPath('/home/hunter', 'linux'), '/home/hunter/.gteam/mcp-credentials.json');
  assert.equal(defaultMcpCredentialsPath('C:\\Users\\hunter', 'windows'), 'C:\\Users\\hunter\\.gteam\\mcp-credentials.json');
});
