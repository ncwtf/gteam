import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { isAuthRejection } from '../src/store.ts';

test('只有令牌类 401 才判定为需要重新登录', () => {
  assert.equal(isAuthRejection(401, '令牌无效'), true);
  assert.equal(isAuthRejection(401, '令牌已作废'), true);
  assert.equal(isAuthRejection(401, undefined), true);
  assert.equal(isAuthRejection(403, '令牌无效'), false);
  assert.equal(isAuthRejection(401, '邮箱或密码错误'), false);
  assert.equal(isAuthRejection(500, '认证失败'), false);
});

test('认证失败时给出重新登录入口；改服务器地址后实际检查连接', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /authFailed\[activeConnection\.id\]/);
  assert.match(app, /retryLabel="重新登录"/);
  const settings = readFileSync(new URL('../src/components/settings/SettingsTeamTab.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(settings, /服务器地址已更新，重新连接中/);
  assert.match(settings, /checkServerConnection/);
  assert.match(settings, />\s*重新登录\s*</);
});

test('改服务器地址时不在服务端作废令牌（同一台服务器换地址会把自己踢下线）', () => {
  const settings = readFileSync(new URL('../src/components/settings/SettingsTeamTab.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(settings, /forgetToken\(oldUrl\)/);
  assert.match(settings, /forgetLocalToken\(oldUrl\)/);
  const session = readFileSync(new URL('../src/lib/session.ts', import.meta.url), 'utf8');
  const local = session.slice(session.indexOf('export async function forgetLocalToken'), session.indexOf('export async function forgetToken'));
  assert.doesNotMatch(local, /revokeServerToken/);
});

test('macOS Info.plist 只开 NSAllowsLocalNetworking；不能同时写 NSAllowsArbitraryLoads（10.12+ 会被忽略）', () => {
  const plist = readFileSync(new URL('../src-tauri/Info.plist', import.meta.url), 'utf8');
  const keys = plist.replace(/<!--[\s\S]*?-->/g, '');
  assert.match(keys, /<key>NSAppTransportSecurity<\/key>/);
  assert.match(keys, /<key>NSAllowsLocalNetworking<\/key>\s*<true\/>/);
  // 两个键同时存在时 ArbitraryLoads 不生效：只要有 LocalNetworking 就不允许出现 ArbitraryLoads 系列键
  if (/NSAllowsLocalNetworking/.test(keys)) {
    assert.doesNotMatch(keys, /<key>NSAllowsArbitraryLoads/);
  }
});

test('重新登录/添加团队连接失败时，http 地址给出改用 https 的提示', () => {
  for (const file of ['../src/components/ReconnectPrompt.tsx', '../src/components/AddTeamModal.tsx']) {
    const text = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.match(text, /appendHttpHint\(getConnectionError\(err/, file);
  }
});

