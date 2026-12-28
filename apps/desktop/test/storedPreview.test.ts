import assert from 'node:assert/strict';
import test from 'node:test';
import { canOpenPreviewWindow, isZipArchiveName, storedPreviewKind, unsupportedArchiveLabel } from '../src/lib/storedPreview.ts';

test('html 和 markdown 走应用内预览', () => {
  assert.equal(storedPreviewKind({ fileName: '说明.md' }), 'markdown');
  assert.equal(storedPreviewKind({ title: 'page.HTML' }), 'html');
  assert.equal(storedPreviewKind({ fileName: 'a.txt' }), 'text');
  assert.equal(canOpenPreviewWindow('html'), true);
  assert.equal(canOpenPreviewWindow('markdown'), true);
  assert.equal(canOpenPreviewWindow('office'), false);
});

test('zip 可解压，其他压缩包给出说明', () => {
  assert.equal(storedPreviewKind({ fileName: '资料.zip' }), 'archive');
  assert.equal(isZipArchiveName('资料.ZIP'), true);
  assert.equal(unsupportedArchiveLabel('资料.zip'), null);
  assert.match(unsupportedArchiveLabel('资料.7z') || '', /只支持在应用内解压 zip/);
});

test('office 和图片类型保持原判断', () => {
  assert.equal(storedPreviewKind({ fileName: 'a.docx' }), 'office');
  assert.equal(storedPreviewKind({ fileName: 'a.png' }), 'image');
  assert.equal(storedPreviewKind({ fileName: 'a.pdf' }), 'pdf');
});
