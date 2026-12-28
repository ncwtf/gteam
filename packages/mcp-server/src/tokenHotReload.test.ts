import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import { GteamMCPServer } from './index.ts';
import { CredentialLoader, parseCodexGteamEnv, discoverConfigFiles } from './credentialLoader.ts';
import { restErrorMessage, TOKEN_EXPIRED } from './specTools.ts';

type Seen = { url: string; token: string };

async function startServer(validTokens: () => string[]) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const auth = String(req.headers.authorization || '');
    const token = auth.replace(/^Bearer\s+/i, '');
    seen.push({ url: req.url || '', token });
    if (!validTokens().includes(token)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'p1', name: 'demo' }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    seen,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}

function makeServer(serverUrl: string, keyring: { token: string; reads: number }, configFiles?: string[]) {
  const teams = JSON.stringify([{ serverUrl, teamName: '苏商E家' }]);
  const loader = new CredentialLoader({
    env: { GTEAM_TEAMS: teams },
    configFiles: configFiles ?? [],
    readKeyring: () => {
      keyring.reads += 1;
      return keyring.token;
    }
  });
  const initial = loader.loadInitial();
  return { server: new GteamMCPServer({ teams: initial.teams, defaultTeam: initial.defaultTeam }, loader), loader };
}

async function getProjects(server: GteamMCPServer) {
  const api = server.apiClientForTest();
  try {
    const response = await api.get('/api/projects');
    return { ok: true as const, data: response.data };
  } catch (error) {
    return { ok: false as const, message: restErrorMessage(error), status: (error as any)?.response?.status };
  }
}

test('启动后令牌被换新：旧令牌 401 时自动重读凭据库并用新令牌重试，首次调用即成功', async () => {
  let valid = ['old-token'];
  const mock = await startServer(() => valid);
  try {
    const keyring = { token: 'old-token', reads: 0 };
    const { server } = makeServer(mock.url, keyring);
    keyring.token = 'new-token';
    valid = ['new-token'];
    const result = await getProjects(server);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(mock.seen.map((s) => s.token), ['old-token', 'new-token']);
  } finally {
    await mock.close();
  }
});

test('重试成功后，后续请求直接使用新令牌，不再先撞 401', async () => {
  let valid = ['old-token'];
  const mock = await startServer(() => valid);
  try {
    const keyring = { token: 'old-token', reads: 0 };
    const { server } = makeServer(mock.url, keyring);
    keyring.token = 'new-token';
    valid = ['new-token'];
    assert.equal((await getProjects(server)).ok, true);
    mock.seen.length = 0;
    assert.equal((await getProjects(server)).ok, true);
    assert.equal((await getProjects(server)).ok, true);
    assert.deepEqual(mock.seen.map((s) => s.token), ['new-token', 'new-token']);
  } finally {
    await mock.close();
  }
});

test('重读后仍是同一个旧令牌：不重试，返回 401 / 令牌已失效', async () => {
  const mock = await startServer(() => ['something-else']);
  try {
    const keyring = { token: 'old-token', reads: 0 };
    const { server } = makeServer(mock.url, keyring);
    const result = await getProjects(server);
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.status, 401);
    assert.equal(result.ok === false && result.message, TOKEN_EXPIRED);
    assert.equal(mock.seen.length, 1);
  } finally {
    await mock.close();
  }
});

test('重读到的新令牌也 401：最多只重试一次，返回 令牌已失效', async () => {
  const mock = await startServer(() => ['never']);
  try {
    const keyring = { token: 'old-token', reads: 0 };
    const { server, loader } = makeServer(mock.url, keyring);
    keyring.token = 'another-bad-token';
    const result = await getProjects(server);
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.message, TOKEN_EXPIRED);
    assert.deepEqual(mock.seen.map((s) => s.token), ['old-token', 'another-bad-token']);
    assert.equal(loader.reloadCount, 1);
  } finally {
    await mock.close();
  }
});

test('并发请求同时 401：只重载一次凭据，全部用新令牌重试成功', async () => {
  let valid = ['old-token'];
  const mock = await startServer(() => valid);
  try {
    const keyring = { token: 'old-token', reads: 0 };
    const { server, loader } = makeServer(mock.url, keyring);
    keyring.token = 'new-token';
    valid = ['new-token'];
    const readsBefore = keyring.reads;
    const results = await Promise.all([getProjects(server), getProjects(server), getProjects(server)]);
    assert.deepEqual(results.map((r) => r.ok), [true, true, true]);
    assert.equal(loader.reloadCount, 1);
    assert.equal(keyring.reads - readsBefore, 1);
    assert.equal(mock.seen.filter((s) => s.token === 'new-token').length, 3);
  } finally {
    await mock.close();
  }
});

test('配置文件 mtime 变化：调用前刷新团队列表与令牌；写了一半的 JSON 不会崩溃', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-hot-'));
  let valid = ['token-a'];
  const mock = await startServer(() => valid);
  try {
    const file = path.join(dir, 'mcp.json');
    const write = (teams: unknown) =>
      fs.writeFileSync(file, JSON.stringify({ mcpServers: { gteam: { command: 'gteam-mcp', env: { GTEAM_TEAMS: JSON.stringify(teams) } } } }));
    write([{ serverUrl: mock.url, teamName: 'A', token: 'token-a' }]);
    const keyring = { token: '', reads: 0 };
    const { server } = makeServer(mock.url, keyring, [file]);
    assert.equal((await getProjects(server)).ok, true);

    await new Promise((r) => setTimeout(r, 20));
    write([{ serverUrl: mock.url, teamName: 'A-renamed', token: 'token-b' }]);
    valid = ['token-b'];
    mock.seen.length = 0;
    await server.refreshIfConfigChanged();
    assert.equal((await getProjects(server)).ok, true);
    assert.deepEqual(mock.seen.map((s) => s.token), ['token-b']);

    await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(file, '{"mcpServers": {"gteam": {"env"');
    await server.refreshIfConfigChanged();
    mock.seen.length = 0;
    assert.equal((await getProjects(server)).ok, true);
    assert.deepEqual(mock.seen.map((s) => s.token), ['token-b']);

    fs.rmSync(file);
    await server.refreshIfConfigChanged();
    assert.equal((await getProjects(server)).ok, true);
  } finally {
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('发现 IDE 配置文件：匹配写出当前 GTEAM_TEAMS 的文件，支持 Codex TOML', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-home-'));
  try {
    const teams = JSON.stringify([{ serverUrl: 'https://s5.example.com', teamName: '苏商E家' }]);
    fs.mkdirSync(path.join(home, '.cursor'));
    fs.writeFileSync(path.join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { gteam: { env: { GTEAM_TEAMS: teams } } } }));
    fs.mkdirSync(path.join(home, '.codex'));
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), `[mcp_servers.gteam]\ncommand = "gteam-mcp"\n\n[mcp_servers.gteam.env]\nGTEAM_TEAMS = ${JSON.stringify(teams)}\nGTEAM_DEFAULT_TEAM = "x"\n`);
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { gteam: { env: { GTEAM_TEAMS: '[{"serverUrl":"https://other"}]' } } } }));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gteam-cwd-'));
    const found = discoverConfigFiles(teams, {}, home, cwd);
    assert.deepEqual(found.sort(), [path.join(home, '.codex', 'config.toml'), path.join(home, '.cursor', 'mcp.json')].sort());
    const parsed = parseCodexGteamEnv(`[mcp_servers.gteam.env]\nGTEAM_TEAMS = ${JSON.stringify(teams)}\n`);
    assert.equal(parsed?.GTEAM_TEAMS, teams);
    fs.rmSync(cwd, { recursive: true, force: true });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
