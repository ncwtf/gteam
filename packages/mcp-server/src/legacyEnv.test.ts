import test from 'node:test';
import assert from 'node:assert/strict';
import { CredentialLoader } from './credentialLoader.js';
import { hasTeamsEnv, isPlaceholderToken, legacyTeamsFromEnv } from './legacyEnv.js';

const URL = 'https://s5.qikangkang.com:18443';

function loader(env: NodeJS.ProcessEnv, keyring: Record<string, string>) {
  const calls: string[] = [];
  const instance = new CredentialLoader({
    env,
    configFiles: [],
    readKeyring: (serverUrl) => {
      calls.push(serverUrl);
      return keyring[serverUrl] ?? '';
    },
  });
  return { instance, calls };
}

test('GTEAM_SERVER_URL 且没有 GTEAM_TEAMS、没有令牌：回退到凭据库', () => {
  const { instance, calls } = loader({ GTEAM_SERVER_URL: `${URL}/` }, { [URL]: 'keyring-token' });
  const loaded = instance.loadInitial();
  assert.equal(loaded.teams.length, 1);
  assert.equal(loaded.teams[0].serverUrl, URL);
  assert.equal(loaded.teams[0].token, 'keyring-token');
  assert.deepEqual(loaded.inlineTokens, [false]);
  assert.deepEqual(calls, [URL]);
});

test('GTEAM_SERVER_URL + 占位符 GTEAM_TOKEN：占位符被忽略，回退到凭据库', () => {
  for (const placeholder of ['${GTEAM_TOKEN}', '$GTEAM_TOKEN', '"${GTEAM_TOKEN}"']) {
    const { instance } = loader(
      { GTEAM_SERVER_URL: URL, GTEAM_TOKEN: placeholder },
      { [URL]: 'keyring-token' },
    );
    const loaded = instance.loadInitial();
    assert.equal(loaded.teams[0].token, 'keyring-token', placeholder);
    assert.deepEqual(loaded.inlineTokens, [false]);
  }
  assert.equal(isPlaceholderToken('${GTEAM_TOKEN}'), true);
  assert.equal(isPlaceholderToken('real-token'), false);
});

test('GTEAM_SERVER_URL + 真实 GTEAM_TOKEN：使用内联令牌', () => {
  const { instance, calls } = loader(
    { GTEAM_SERVER_URL: URL, GTEAM_TOKEN: 'real-inline-token', GTEAM_TEAM_NAME: '企康团队' },
    { [URL]: 'keyring-token' },
  );
  const loaded = instance.loadInitial();
  assert.equal(loaded.teams[0].token, 'real-inline-token');
  assert.equal(loaded.teams[0].teamName, '企康团队');
  assert.deepEqual(loaded.inlineTokens, [true]);
  assert.deepEqual(calls, []);
});

test('既没有 GTEAM_TEAMS 也没有 GTEAM_SERVER_URL：不合成团队', () => {
  assert.equal(legacyTeamsFromEnv({}), null);
  assert.equal(legacyTeamsFromEnv({ GTEAM_TEAMS: '   ', GTEAM_SERVER_URL: '  ' }), null);
  assert.equal(hasTeamsEnv({ GTEAM_TEAMS: '  ' }), false);
});

test('GTEAM_TEAMS 已设置时行为不变，忽略 GTEAM_SERVER_URL', () => {
  const teams = JSON.stringify([{ serverUrl: 'https://a.example.com', teamName: 'A' }]);
  const env = { GTEAM_TEAMS: teams, GTEAM_SERVER_URL: URL, GTEAM_TOKEN: 'inline' };
  assert.equal(legacyTeamsFromEnv(env), null);
  const { instance } = loader(env, { 'https://a.example.com': 'a-token' });
  const loaded = instance.loadInitial();
  assert.equal(loaded.teams.length, 1);
  assert.equal(loaded.teams[0].serverUrl, 'https://a.example.com');
  assert.equal(loaded.teams[0].token, 'a-token');
});
