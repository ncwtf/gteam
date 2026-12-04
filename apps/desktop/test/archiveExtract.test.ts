import assert from 'node:assert/strict';
import test from 'node:test';
import { zipSync } from 'fflate';
import { canExtractInApp, shouldSkipArchivePath, unzipToPlan } from '../src/lib/archiveExtract.ts';

test('只把 zip 当作可在应用内解压', () => {
  assert.deepEqual(canExtractInApp('资料.zip'), { ok: true });
  assert.equal(canExtractInApp('资料.7z').ok, false);
});

test('解压 zip 并丢掉越权和系统目录', () => {
  const data = zipSync({
    'docs/readme.md': new TextEncoder().encode('# hi'),
    'docs/nested/a.txt': new TextEncoder().encode('a'),
    '__MACOSX/docs/._readme.md': new TextEncoder().encode('meta'),
    '../escape.txt': new TextEncoder().encode('nope')
  });
  const plan = unzipToPlan(data);
  assert.deepEqual(plan.files.map((item) => item.relativePath).sort(), ['docs/nested/a.txt', 'docs/readme.md']);
  assert.deepEqual(plan.folders.map((item) => item.relativePath), ['docs', 'docs/nested']);
  assert.equal(shouldSkipArchivePath('__MACOSX/foo'), true);
});
