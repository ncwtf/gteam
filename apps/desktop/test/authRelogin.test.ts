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
  const settings = readFileSync(new URL('../src/components/SettingsView.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(settings, /服务器地址已更新，重新连接中/);
  assert.match(settings, /checkServerConnection/);
  assert.match(settings, />\s*重新登录\s*</);
});

test('改服务器地址时不在服务端作废令牌（同一台服务器换地址会把自己踢下线）', () => {
  const settings = readFileSync(new URL('../src/components/SettingsView.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(settings, /forgetToken\(oldUrl\)/);
  assert.match(settings, /forgetLocalToken\(oldUrl\)/);
  const session = readFileSync(new URL('../src/lib/session.ts', import.meta.url), 'utf8');
  const local = session.slice(session.indexOf('export async function forgetLocalToken'), session.indexOf('export async function forgetToken'));
  assert.doesNotMatch(local, /revokeServerToken/);
});

test('macOS Info.plist 放开 ATS，允许自托管 http 服务端', () => {
  const plist = readFileSync(new URL('../src-tauri/Info.plist', import.meta.url), 'utf8');
  assert.match(plist, /NSAppTransportSecurity/);
  assert.match(plist, /NSAllowsArbitraryLoads<\/key>\s*<true\/>/);
});
