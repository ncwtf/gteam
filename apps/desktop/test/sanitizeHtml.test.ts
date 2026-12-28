import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitizeHtml } from '../src/lib/sanitizeHtml.ts';

test('去掉脚本和事件处理，保留常见排版', () => {
  const html = sanitizeHtml('<p>你好<script>alert(1)</script></p><img src="javascript:alert(1)" alt="x"><a href="https://example.com" onclick="alert(1)">链接</a>');
  assert.equal(html.includes('<script'), false);
  assert.equal(html.includes('alert'), false);
  assert.equal(html.includes('onclick'), false);
  assert.equal(html.includes('javascript:'), false);
  assert.match(html, /<p>你好<\/p>/);
  assert.match(html, /<a href="https:\/\/example.com"/);
  assert.match(html, /rel="noopener noreferrer"/);
  assert.equal(html.includes('<img'), false);
});

test('允许 http 图片，丢掉危险标签但保留内部文本', () => {
  const html = sanitizeHtml('<div><img src="https://img.example/a.png" alt="图"><iframe src="https://evil">内文</iframe></div>');
  assert.match(html, /<img src="https:\/\/img.example\/a.png" alt="图">/);
  assert.equal(html.includes('iframe'), false);
});

test('style 和 meta、form 不会留下', () => {
  const html = sanitizeHtml('<style>body{}</style><p style="color:red" class="ok">字</p><meta http-equiv="refresh" content="0">');
  assert.equal(html.includes('<style'), false);
  assert.equal(html.includes('style='), false);
  assert.match(html, /<p class="ok">字<\/p>/);
  assert.equal(html.includes('meta'), false);
});

test('允许标题 id 与相对 md 链接', () => {
  const html = sanitizeHtml('<h2 id="目录">目录</h2><a href="./角色说明.md#安装">角色</a><a href="../evil.md">坏</a>');
  assert.match(html, /id="目录"/);
  assert.match(html, /href="\.\/角色说明\.md#安装"/);
  assert.equal(html.includes('../evil.md'), false);
});
