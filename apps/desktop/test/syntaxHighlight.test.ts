import assert from 'node:assert/strict';
import test from 'node:test';
import { canToggleRenderedPreview, highlightSource, sourceLanguage } from '../src/lib/syntaxHighlight.ts';

test('按扩展名识别常见语言', () => {
  assert.equal(sourceLanguage('index.html'), 'xml');
  assert.equal(sourceLanguage('README.md'), 'markdown');
  assert.equal(sourceLanguage('app.ts'), 'typescript');
  assert.equal(sourceLanguage('main.py'), 'python');
  assert.equal(sourceLanguage('notes.txt'), 'plaintext');
});

test('高亮会转义 HTML 并给关键字加标记', () => {
  const html = highlightSource('<script>alert(1)</script>', 'xml');
  assert.equal(html.html.includes('<script>'), false);
  assert.match(html.html, /&lt;/);
  assert.match(html.html, /script/);
  const js = highlightSource('const n = 1;', 'javascript');
  assert.match(js.html, /<span/);
  assert.match(js.html, /const/);
});

test('html 和 markdown 可以在渲染和源码之间切换', () => {
  assert.equal(canToggleRenderedPreview('html'), true);
  assert.equal(canToggleRenderedPreview('markdown'), true);
  assert.equal(canToggleRenderedPreview('text'), false);
});
