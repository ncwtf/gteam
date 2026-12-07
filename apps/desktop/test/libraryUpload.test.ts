import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_UPLOAD_BYTES } from '@gteam/shared';
import {
  MAX_UPLOAD_SESSION_BYTES,
  rejectUploadLocally,
  usesUploadSession
} from '../src/lib/libraryFiles.ts';

function named(size: number, name = '资料.bin'): File {
  return { name, size } as File;
}

test('空文件可以走整包上传，超过 1GiB 的文件直接失败，不开上传会话', () => {
  assert.equal(rejectUploadLocally(named(0)), null);
  assert.equal(usesUploadSession(named(0)), false);
  assert.match(rejectUploadLocally(named(MAX_UPLOAD_SESSION_BYTES + 1)) || '', /最大 1024MB/);
  assert.equal(usesUploadSession(named(MAX_UPLOAD_SESSION_BYTES + 1)), false);
});

test('不超过 100MB 仍走整包上传', () => {
  assert.equal(rejectUploadLocally(named(0)), null);
  assert.equal(rejectUploadLocally(named(1)), null);
  assert.equal(rejectUploadLocally(named(MAX_UPLOAD_BYTES)), null);
  assert.equal(usesUploadSession(named(MAX_UPLOAD_BYTES)), false);
});

test('大于 100MB 且不超过 1GiB 走上传会话', () => {
  assert.equal(rejectUploadLocally(named(MAX_UPLOAD_BYTES + 1)), null);
  assert.equal(usesUploadSession(named(MAX_UPLOAD_BYTES + 1)), true);
  assert.equal(rejectUploadLocally(named(MAX_UPLOAD_SESSION_BYTES)), null);
  assert.equal(usesUploadSession(named(MAX_UPLOAD_SESSION_BYTES)), true);
});
