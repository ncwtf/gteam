import assert from 'node:assert/strict';
import test from 'node:test';
import { parse as parseToml } from 'smol-toml';
import type { TeamConnection } from '@gteam/shared';
import {
  commandPaths,
  entryStatus,
  ideTargets,
  mcpEntry,
  parentDir,
  readCodexGteam,
  readJsonGteam,
  stripVerbatimPrefix,
  teamsForMcp,
  upsertClaudeConfig,
  upsertCodexConfig,
  upsertJsonMcp,
} from '../src/lib/ideConfigCore.ts';
import { combineNativeAndWsl } from '../src/lib/wslMcp.ts';

const SECRET = 'tok_SECRET_0123456789abcdef';

function conn(partial: Partial<TeamConnection> & Pick<TeamConnection, 'id' | 'serverUrl' | 'teamName'>): TeamConnection {
  return { token: SECRET, userId: 'u', userName: 'n', isActive: true, joinedAt: new Date(), ...partial };
}

const connections = [
  conn({ id: '1', serverUrl: 'http://192.168.1.200:3000/', teamName: '团队 "A"' }),
];
const { teams, defaultTeam } = teamsForMcp(connections, '1', null);

const WIN_VERBATIM = '\\\\?\\C:\\Program Files\\gteam\\gteam-mcp.exe';
const WIN_COMMAND = 'C:\\Program Files\\gteam\\gteam-mcp.exe';
const WIN_CRED = 'C:\\Program Files\\gteam\\gteam-cred.exe';
const MAC_COMMAND = '/Applications/gteam.app/Contents/MacOS/gteam-mcp';

test('verbatim 前缀被去掉：盘符路径和 UNC 路径；普通路径原样', () => {
  assert.equal(stripVerbatimPrefix(WIN_VERBATIM), WIN_COMMAND);
  assert.equal(stripVerbatimPrefix('\\\\?\\UNC\\nas\\share\\gteam-mcp.exe'), '\\\\nas\\share\\gteam-mcp.exe');
  for (const plain of [WIN_COMMAND, MAC_COMMAND, '/usr/bin/gteam-mcp', '\\\\?\\Volume{1}\\x.exe']) {
    assert.equal(stripVerbatimPrefix(plain), plain);
  }
});

test('0.3.0 / 0.3.1 写下的 verbatim 命令路径会被标成需要修复，重新写入后恢复正常', () => {
  const expected = { launch: { command: WIN_COMMAND, args: [] as string[] }, teams, defaultTeam };
  const old = mcpEntry({ command: WIN_VERBATIM, args: [] }, teams, defaultTeam);
  assert.equal(entryStatus(old, expected, () => true), 'needs_repair');
  const fixed = mcpEntry({ command: WIN_COMMAND, args: [] }, teams, defaultTeam);
  assert.equal(entryStatus(fixed, expected, () => true), 'configured');
});

test('Windows：JSON 里的反斜杠转义后能原样读回，命令不带 verbatim 前缀', () => {
  const entry = mcpEntry({ command: stripVerbatimPrefix(WIN_VERBATIM), args: [] }, teams, defaultTeam, {
    credHelper: stripVerbatimPrefix('\\\\?\\C:\\Program Files\\gteam\\gteam-cred.exe'),
  });
  const text = upsertJsonMcp(null, entry);
  assert.ok(text.includes('C:\\\\Program Files\\\\gteam\\\\gteam-mcp.exe'), '文件里是双反斜杠');
  assert.ok(!text.includes('?\\\\'), '没有 verbatim 前缀');
  const back = readJsonGteam(text)!;
  assert.equal(back.command, WIN_COMMAND);
  assert.equal(back.env.GTEAM_CRED_HELPER, WIN_CRED);
  assert.deepEqual(commandPaths(back), [WIN_COMMAND]);
});

test('Windows：Codex TOML 里的路径和 GTEAM_TEAMS 转义后能解析回原值', () => {
  const entry = mcpEntry({ command: WIN_COMMAND, args: [] }, teams, defaultTeam, { credHelper: WIN_CRED });
  const toml = upsertCodexConfig(null, entry);
  const parsed = parseToml(toml) as any;
  assert.equal(parsed.mcp_servers.gteam.command, WIN_COMMAND);
  assert.equal(parsed.mcp_servers.gteam.env.GTEAM_CRED_HELPER, WIN_CRED);
  const back = readCodexGteam(toml)!;
  assert.equal(JSON.parse(back.env.GTEAM_TEAMS)[0].teamName, '团队 "A"');
  assert.equal(back.env.GTEAM_DEFAULT_TEAM, defaultTeam);
});

test('macOS：命令指向 .app/Contents/MacOS/gteam-mcp，不带 target triple', () => {
  const entry = mcpEntry({ command: MAC_COMMAND, args: [] }, teams, defaultTeam);
  const text = upsertJsonMcp(null, entry);
  const back = readJsonGteam(text)!;
  assert.equal(back.command, MAC_COMMAND);
  assert.ok(!/aarch64|x86_64/.test(back.command));
  assert.equal(back.args.length, 0);
});

test('任何平台、任何 IDE 的写入内容和复制文本都不含令牌', () => {
  const entry = mcpEntry({ command: MAC_COMMAND, args: [] }, teams, defaultTeam, { credHelper: '/Applications/gteam.app/Contents/MacOS/gteam-cred' });
  const outputs = [
    upsertJsonMcp(null, entry),
    upsertClaudeConfig(null, entry),
    upsertCodexConfig(null, entry),
    JSON.stringify({ mcpServers: { gteam: entry } }, null, 2),
    // 已有的旧配置里带令牌时，重写后也不能把令牌留在 gteam 条目里
    upsertJsonMcp(JSON.stringify({ mcpServers: { gteam: { command: 'x', env: { GTEAM_TEAMS: JSON.stringify([{ serverUrl: 'u', token: SECRET }]) } } } }), entry),
  ];
  for (const text of outputs) {
    assert.ok(!text.includes(SECRET), '令牌出现在配置文本里');
    assert.ok(!/"token"/.test(text), '配置文本里有 token 字段');
  }
});

test('合并：保留其他 MCP 服务器和无关设置，只更新 gteam；坏 JSON 不覆盖', () => {
  const existing = JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'node', args: ['x.js'] }, gteam: { command: 'old' } } }, null, 2);
  const entry = mcpEntry({ command: MAC_COMMAND, args: [] }, teams, defaultTeam);
  const next = JSON.parse(upsertJsonMcp(existing, entry));
  assert.equal(next.theme, 'dark');
  assert.deepEqual(next.mcpServers.other, { command: 'node', args: ['x.js'] });
  assert.equal(next.mcpServers.gteam.command, MAC_COMMAND);

  const toml = 'model = "gpt"\n\n[mcp_servers.other]\ncommand = "node"\n\n[mcp_servers.gteam]\ncommand = "old"\n';
  const nextToml = parseToml(upsertCodexConfig(toml, entry)) as any;
  assert.equal(nextToml.model, 'gpt');
  assert.equal(nextToml.mcp_servers.other.command, 'node');
  assert.equal(nextToml.mcp_servers.gteam.command, MAC_COMMAND);

  assert.throws(() => upsertJsonMcp('{ not json', entry));
  assert.throws(() => upsertCodexConfig('this is = = not toml', entry));
});

test('目录不存在时：父目录由 parentDir 给出（Windows 反斜杠、Unix 斜杠）', () => {
  const win = ideTargets('windows', 'C:\\Users\\hunter').find((ide) => ide.id === 'cursor')!;
  assert.equal(win.paths[0], 'C:\\Users\\hunter\\.cursor\\mcp.json');
  assert.equal(parentDir(win.paths[0]), 'C:\\Users\\hunter\\.cursor');
  const mac = ideTargets('macos', '/Users/hunter/').find((ide) => ide.id === 'codex')!;
  assert.equal(mac.paths[0], '/Users/hunter/.codex/config.toml');
  assert.equal(parentDir(mac.paths[0]), '/Users/hunter/.codex');
});

test('Windows：WSL 用不了时本机成功仍算成功；WSL 可用但写入失败仍记为失败（保持原约定）', () => {
  const native = '已写入 C:\\Users\\hunter\\.cursor\\mcp.json';
  const unavailable = combineNativeAndWsl(native, { error: new Error('列出 WSL 发行版失败') });
  assert.equal(unavailable.success, true);
  assert.ok(unavailable.message.startsWith(native));
  assert.ok(unavailable.message.includes('WSL 未配置'));
  const failed = combineNativeAndWsl(native, { success: false, message: 'WSL 写入失败：Ubuntu: x' });
  assert.equal(failed.success, false);
  assert.ok(failed.message.startsWith(native), '失败提示里仍说明本机已写入');
  const ok = combineNativeAndWsl(native, { success: true, message: '同时已写入 WSL（Ubuntu）的 Cursor mcp.json' });
  assert.equal(ok.success, true);
});
