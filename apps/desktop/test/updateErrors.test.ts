import test from 'node:test';
import assert from 'node:assert/strict';
import { describeUpdateError } from '../src/lib/updateErrors.ts';

const cases: Array<[string, string, RegExp]> = [
  ['manifest-missing', 'Could not fetch a valid release JSON from the remote', /latest\.json/],
  ['network', 'error sending request for url (https://github.com/ncwtf/gteam/releases/latest/download/latest.json)', /网络错误/],
  ['network', 'operation timed out', /网络错误/],
  ['signature', 'Signature verification failed', /签名校验失败/],
  ['signature', 'The signature xx could not be decoded, please check if it is a valid base64 string.', /签名校验失败/],
  ['signature', 'Invalid encoding in minisign data', /签名校验失败/],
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
  assert.equal(describeUpdateError({ message: 'Signature verification failed' }).kind, 'signature');
});

test('更新错误：认不出来的带上原始信息，安装阶段措辞不同', () => {
  const check = describeUpdateError('something odd');
  assert.equal(check.kind, 'unknown');
  assert.ok(check.message.startsWith('检查更新失败：something odd'));
  assert.ok(describeUpdateError('something odd', 'install').message.startsWith('更新安装失败：'));
  assert.equal(describeUpdateError('').message, '检查更新失败');
  assert.ok(describeUpdateError('x'.repeat(500)).message.length < 150);
});
