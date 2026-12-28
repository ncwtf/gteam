import assert from 'node:assert/strict';
import test from 'node:test';
import { checkServerConnection, insecureHttpHint } from '../src/lib/connectionCheck.ts';

function fakeGet(map: Record<string, number | 'network'>) {
  return async (url: string) => {
    const key = Object.keys(map).find((k) => url.endsWith(k));
    const value = key ? map[key] : 'network';
    if (value === 'network') throw Object.assign(new Error('Network Error'), { response: undefined });
    if (value >= 400) throw Object.assign(new Error(`HTTP ${value}`), { response: { status: value } });
    return { status: value, data: {} };
  };
}

test('改地址后：可达且令牌有效 → 已连接', async () => {
  const result = await checkServerConnection(fakeGet({ '/health': 200, '/api/auth/me': 200 }), 'https://s5.example.com:18443/', 'tok');
  assert.deepEqual(result, { ok: true, message: '已连接 https://s5.example.com:18443' });
});

test('改地址后：网络错误给出明确失败，mac + http 提示 ATS/https', async () => {
  const result = await checkServerConnection(fakeGet({}), 'http://s5.example.com:18000', 'tok', 'macos');
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.kind, 'network');
  assert.match(result.message, /App Transport Security/);
  assert.equal(insecureHttpHint('https://a', 'macos'), '');
});

test('改地址后：令牌被拒 → auth（触发重新登录）', async () => {
  const result = await checkServerConnection(fakeGet({ '/health': 200, '/api/auth/me': 401 }), 'http://a:3000', 'tok');
  assert.equal(result.ok === false && result.kind, 'auth');
});
