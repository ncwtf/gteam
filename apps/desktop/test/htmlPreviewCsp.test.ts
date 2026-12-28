import assert from 'node:assert/strict';
import test from 'node:test';
import { Window } from 'happy-dom';

// node 里没有 DOMParser：用 happy-dom 的（已和本机 Chrome 的 DOMParser 对比过，结构一致）
if (typeof (globalThis as any).DOMParser === 'undefined') {
  (globalThis as any).DOMParser = new Window().DOMParser;
}
const { htmlPreviewDocument } = await import('../src/lib/sanitizeHtml.ts');

const cspOf = (doc: string) => /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(doc)?.[1] ?? '';

test('CSP meta 是 <head> 的第一个子节点', () => {
  const doc = htmlPreviewDocument('<!doctype html><html><head><title>t</title><style>p{}</style></head><body>b</body></html>');
  assert.match(doc, /^<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy"/);
});

test('注释里的 <head> 不会被当成 head，CSP 仍在真正的 head 里', () => {
  const doc = htmlPreviewDocument('<!-- <head><script>x()</script> --><html><body><p>正文</p></body></html>');
  const headStart = doc.indexOf('<head>');
  const csp = doc.indexOf('Content-Security-Policy');
  assert.ok(headStart >= 0 && csp > headStart, doc);
  assert.ok(csp < doc.indexOf('<body'), doc);
  assert.doesNotMatch(doc, /<!--[^>]*Content-Security-Policy/);
});

test('片段也会补出 html/head 并放 CSP', () => {
  const doc = htmlPreviewDocument('<p>片段</p>');
  assert.match(doc, /<head><meta http-equiv="Content-Security-Policy"[^>]*><meta charset="utf-8"><\/head><body><p>片段<\/p>/);
});

test('绕过写法：<svg/onload>、换行/空格/实体的 javascript:、onerror', () => {
  const doc = htmlPreviewDocument(
    '<svg/onload=alert(1)><a href="java\nscript:alert(1)">a</a><a href=" javascript:alert(2)">b</a>' +
    '<a href="java&#9;script:alert(3)">c</a><a href="JaVaScRiPt:alert(4)">d</a><img src=x onerror=alert(5)>' +
    '<a href="vbscript:msgbox(1)">e</a><a href="data:text/html,<script>alert(6)</script>">f</a><iframe srcdoc="<script>1</script>"></iframe>'
  );
  assert.doesNotMatch(doc, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(doc, /javascript:/i);
  assert.doesNotMatch(doc, /vbscript:/i);
  assert.doesNotMatch(doc, /data:text\/html/i);
  assert.doesNotMatch(doc, /<iframe|srcdoc/i);
  assert.match(doc, /Content-Security-Policy/);
});

test('页面自带的 CSP / refresh meta、base 被去掉，只剩我们的 CSP', () => {
  const doc = htmlPreviewDocument('<html><head><meta http-equiv="Content-Security-Policy" content="script-src *"><meta http-equiv="refresh" content="0;url=https://x"><base href="https://evil/"></head><body></body></html>');
  assert.equal((doc.match(/Content-Security-Policy/g) || []).length, 1);
  assert.doesNotMatch(doc, /script-src \*/);
  assert.doesNotMatch(doc, /refresh/i);
  assert.doesNotMatch(doc, /<base/i);
});

test('img-src 只放行 https 和 data:（data: 保留：Markdown/HTML 内嵌图片用 data:image）', () => {
  const csp = cspOf(htmlPreviewDocument('<p>x</p>'));
  assert.match(csp, /img-src https: data:;/);
  assert.doesNotMatch(csp, /img-src[^;]*http:/);
  assert.doesNotMatch(csp, /blob:/);
  assert.match(csp, /default-src 'none'/);
});

test('保留样式、SVG 图形和 https 图片', () => {
  const doc = htmlPreviewDocument('<html><head><style>.a{color:red}</style></head><body><div class="a" style="display:flex">x</div><svg width="10"><rect width="10" height="10"/></svg><img src="https://cdn/x.png"><img src="data:image/png;base64,AAAA"></body></html>');
  assert.match(doc, /<style>\.a\{color:red\}<\/style>/);
  assert.match(doc, /style="display:flex"/);
  assert.match(doc, /<rect/);
  assert.match(doc, /src="https:\/\/cdn\/x.png"/);
  assert.match(doc, /src="data:image\/png;base64,AAAA"/);
});

test('SVG 动画：改写 href / 事件属性的 <set>/<animate> 被删掉，values/to/from 里的危险地址被去掉', () => {
  const doc = htmlPreviewDocument(
    '<svg><a><set attributeName="href" to="javascript:alert(1)"/><text>x</text></a>' +
    '<a xlink:href="#"><animate attributeName="xlink:href" values="javascript:alert(2);#" dur="1s"/></a>' +
    '<rect><set attributeName="onclick" to="alert(3)"/></rect>' +
    '<rect><animate attributeName="x" from="javascript:alert(4)" to="10" dur="1s"/></rect>' +
    '<circle><animate attributeName="r" values="1;5;1" dur="2s" repeatCount="indefinite"/></circle></svg>'
  );
  assert.doesNotMatch(doc, /javascript:/i);
  assert.doesNotMatch(doc, /attributeName="(href|xlink:href|onclick)"/i);
  assert.doesNotMatch(doc, /alert\(3\)/);
  // 普通动画保留
  assert.match(doc, /<animate attributeName="r" values="1;5;1"/i);
  assert.match(doc, /<animate attributeName="x"[^>]*to="10"/i);
});

test('链接：外部 / 相对链接在预览里不可点击跳转，地址挪到 title；页内锚点保留', () => {
  const doc = htmlPreviewDocument('<p><a href="http://example.com/x" target="_top">外</a><a href="https://e.com">s</a><a href="other.html">相对</a><a href="#sec">锚点</a><map><area href="http://e.com/a"></map><svg><a xlink:href="http://e.com/svg"><text>t</text></a></svg></p>');
  assert.doesNotMatch(doc, /href="(http|https|other)/i);
  assert.doesNotMatch(doc, /target=/i);
  assert.match(doc, /href="#sec"/);
  assert.match(doc, /title="链接（预览中不跳转）：http:\/\/example.com\/x"/);
  assert.equal((doc.match(/data-gteam-link-disabled/g) || []).length, 5);
});
