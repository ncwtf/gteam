import assert from 'node:assert/strict';
import test from 'node:test';
import { appendHttpHint, checkServerConnection, insecureHttpHint, isLocalNetworkHost } from '../src/lib/connectionCheck.ts';

const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15';
const networkError = Object.assign(new Error('Network Error'), { isAxiosError: true, code: 'ERR_NETWORK' });

test('ATS 本地网络例外判断', () => {
  assert.equal(isLocalNetworkHost('http://192.168.1.10:3000'), true);
  assert.equal(isLocalNetworkHost('http://localhost:3000'), true);
  assert.equal(isLocalNetworkHost('http://nas.local:3000'), true);
  assert.equal(isLocalNetworkHost('http://s5.qikangkang.com:18000'), false);
});

test('macOS + http 域名 + 网络错误：提示改用 https（失败路径）', () => {
  const msg = appendHttpHint('无法连接服务器，请检查地址和端口：Network Error', 'http://s5.qikangkang.com:18000', networkError, MAC);
  assert.match(msg, /Network Error。macOS 不允许用 http 明文连接域名/);
  assert.match(msg, /https:\/\/s5\.qikangkang\.com:18443/);
  // 没写协议也按 http 处理
  assert.match(appendHttpHint('x', 's5.qikangkang.com:18000', networkError, MAC), /改用 https/);
});

test('有响应（服务器返回了错误）或已是 https 时不追加提示', () => {
  assert.equal(appendHttpHint('密码错误', 'http://s5.qikangkang.com:18000', { response: { status: 401 } }, MAC), '密码错误');
  assert.equal(appendHttpHint('x', 'https://s5.qikangkang.com:18443', networkError, MAC), 'x');
});

test('macOS 上 http 局域网 IP 不强制 https（NSAllowsLocalNetworking 放行）', () => {
  assert.doesNotMatch(insecureHttpHint('http://192.168.1.10:3000', MAC), /不允许/);
});

test('改服务器地址后检查连接：http 域名网络错误给出 https 提示', async () => {
  const get = async () => { throw networkError; };
  const r = await checkServerConnection(get, 'http://s5.qikangkang.com:18000', 'tok', MAC);
  assert.equal(r.ok, false);
  assert.match(r.message, /改用 https 地址/);
});
