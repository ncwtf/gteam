import test from 'node:test';
import assert from 'node:assert/strict';
import { describeUpdateError, UpdateTimeoutError } from '../src/lib/updateErrors.ts';

const cases: Array<[string, string, RegExp]> = [
  ['manifest-missing', 'Could not fetch a valid release JSON from the remote', /latest\.json/],
  ['network', 'error sending request for url (https://github.com/ncwtf/gteam/releases/latest/download/latest.json)', /网络错误/],
  ['network', 'operation timed out', /网络错误/],
  ['signature-mismatch', 'The signature verification failed', /内容与签名对不上/],
  ['signature-key', 'The signature was created with a different key than the one provided', /另一把密钥/],
  ['signature-format', 'The signature xx could not be decoded, please check if it is a valid base64 string.', /格式不对/],
  ['signature-format', 'Invalid encoding in minisign data', /格式不对/],
  ['release-incomplete', 'missing field `signature` at line 1 column 120', /发布不完整.*缺少签名/],
  ['manifest-invalid', 'error decoding response body', /格式不正确/],
  ['manifest-invalid', 'expected value at line 1 column 1', /格式不正确/],
  ['download-failed', 'Download request failed with status: 404 Not Found', /找不到更新包（404）/],
  ['download-failed', 'Download request failed with status: 503 Service Unavailable', /服务器返回 503/],
  ['version-mismatch', 'The update was signed for version 0.3.1 but the update endpoint announced version 9.9.9.', /版本对不上/],
  ['platform-missing', 'the platform `windows-x86_64` was not found in the response `platforms` object', /没有适用于本机/],
  ['manifest-invalid', 'missing field `version` at line 1 column 2', /格式不正确/],
  ['bad-package', 'invalid updater binary format', /格式不对/],
  ['cancelled', 'Authentication failed or was cancelled', /已取消/],
  ['permission', 'Permission denied (os error 13)', /没有权限/],
  ['not-configured', 'Updater does not have any endpoints set.', /没有配置/],
];

for (const [kind, raw, pattern] of cases) {
  test(`更新错误归类：${kind} ← ${raw.slice(0, 40)}`, () => {
    const info = describeUpdateError(raw);
    assert.equal(info.kind, kind);
    assert.match(info.message, pattern);
    assert.equal(info.detail, raw);
  });
}

test('更新错误：Error 对象和对象形式也能识别', () => {
  assert.equal(describeUpdateError(new Error('Could not fetch a valid release JSON from the remote')).kind, 'manifest-missing');
  assert.equal(describeUpdateError({ message: 'The signature verification failed' }).kind, 'signature-mismatch');
});

test('更新错误：认不出来的带上原始信息，安装阶段措辞不同', () => {
  const check = describeUpdateError('something odd');
  assert.equal(check.kind, 'unknown');
  assert.ok(check.message.startsWith('检查更新失败：something odd'));
  assert.ok(describeUpdateError('something odd', 'install').message.startsWith('更新安装失败：'));
  assert.equal(describeUpdateError('').message, '检查更新失败');
  assert.ok(describeUpdateError('x'.repeat(500)).message.length < 150);
});

test('更新错误：篡改的包不会说「公钥对不上」，缺 signature 字段不会说「签名校验失败」', () => {
  const tampered = describeUpdateError('The signature verification failed', 'install');
  assert.doesNotMatch(tampered.message, /公钥/);
  assert.match(tampered.message, /被改动或下载损坏/);
  const nosig = describeUpdateError('missing field `signature` at line 1 column 80');
  assert.doesNotMatch(nosig.message, /签名校验失败/);
  assert.equal(nosig.kind, 'release-incomplete');
  const wrongKey = describeUpdateError('The signature was created with a different key than the one provided', 'install');
  assert.match(wrongKey.message, /公钥/);
});

test('更新错误：坏 JSON 不再被当成网络错误，真正的网络错误仍然是网络错误', () => {
  assert.equal(describeUpdateError('error decoding response body').kind, 'manifest-invalid');
  assert.equal(describeUpdateError('error sending request for url (https://x)').kind, 'network');
  assert.equal(describeUpdateError('error trying to connect: dns error').kind, 'network');
});

test('更新错误：下载 404 不显示插件原文，但原文保留在 detail 里供排查', () => {
  const raw = 'Download request failed with status: 404 Not Found';
  const info = describeUpdateError(raw, 'install');
  assert.doesNotMatch(info.message, /Download request failed|Not Found/);
  assert.equal(info.detail, raw);
  assert.match(info.message, /404/);
});

test('更新错误：自己加的超时有单独的分类和文案', () => {
  const check = describeUpdateError(new UpdateTimeoutError('check', 40));
  assert.equal(check.kind, 'timeout');
  assert.match(check.message, /检查更新超时.*40 秒/);
  const download = describeUpdateError(new UpdateTimeoutError('install', 60), 'install');
  assert.equal(download.kind, 'timeout');
  assert.match(download.message, /下载更新超时.*60 秒/);
});
