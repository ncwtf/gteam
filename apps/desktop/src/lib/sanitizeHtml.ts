const ALLOWED_TAGS = new Set([
  'a', 'abbr', 'article', 'aside', 'b', 'blockquote', 'br', 'caption', 'code',
  'col', 'colgroup', 'div', 'em', 'figcaption', 'figure', 'h1', 'h2', 'h3', 'h4',
  'h5', 'h6', 'hr', 'i', 'img', 'li', 'mark', 'ol', 'p', 'pre', 'q', 's',
  'section', 'small', 'span', 'strong', 'sub', 'sup', 'table', 'tbody', 'td',
  'tfoot', 'th', 'thead', 'tr', 'u', 'ul'
]);

const GLOBAL_ATTRS = new Set(['title', 'class', 'id']);
const TAG_ATTRS: Record<string, Set<string>> = {
  a: new Set(['href', 'target', 'rel']),
  img: new Set(['src', 'alt', 'width', 'height']),
  td: new Set(['colspan', 'rowspan']),
  th: new Set(['colspan', 'rowspan']),
  col: new Set(['span']),
  colgroup: new Set(['span']),
  ol: new Set(['start', 'type']),
  li: new Set(['value'])
};

const VOID_TAGS = new Set(['br', 'hr', 'img', 'col']);
const DROP_WITH_CONTENT = new Set(['script', 'style', 'iframe', 'object', 'embed', 'link', 'meta', 'base', 'form', 'input', 'button', 'textarea', 'select', 'svg', 'math', 'link']);

function isSafeHref(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('#')) return true;
  if (/^(https?:|mailto:)/i.test(trimmed)) return true;
  // 允许同目录 Markdown 相对链接（不含 ..）
  if (!trimmed.includes('://') && !trimmed.startsWith('/') && !trimmed.includes('..')) {
    const path = trimmed.split('#')[0];
    if (/\.md$/i.test(path) || /\.markdown$/i.test(path)) return true;
  }
  return false;
}

function isSafeSrc(value: string): boolean {
  const trimmed = value.trim();
  if (/^https?:/i.test(trimmed)) return true;
  return /^data:image\/(png|jpe?g|gif|webp|svg\+xml);/i.test(trimmed);
}

function decodeAttr(value: string): string {
  return value
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

function encodeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function parseAttrs(raw: string): Array<[string, string]> {
  const attrs: Array<[string, string]> = [];
  const re = /([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw))) {
    attrs.push([match[1], match[2] ?? match[3] ?? match[4] ?? '']);
  }
  return attrs;
}

function sanitizeAttributes(tag: string, raw: string): string {
  const allowed = new Set([...(TAG_ATTRS[tag] ?? []), ...GLOBAL_ATTRS]);
  const kept: string[] = [];
  for (const [name, value] of parseAttrs(raw)) {
    const attr = name.toLowerCase();
    if (attr.startsWith('on') || attr === 'style' || attr === 'srcset') continue;
    if (!allowed.has(attr)) continue;
    const decoded = decodeAttr(value);
    if (attr === 'href' && !isSafeHref(decoded)) continue;
    if (attr === 'src' && !isSafeSrc(decoded)) continue;
    if (attr === 'target') {
      kept.push('target="_blank"');
      kept.push('rel="noopener noreferrer"');
      continue;
    }
    if (attr === 'rel' && tag === 'a') continue;
    kept.push(`${attr}="${encodeAttr(decoded)}"`);
  }
  if (tag === 'a' && kept.some((item) => item.startsWith('href=')) && !kept.some((item) => item.startsWith('rel='))) {
    kept.push('rel="noopener noreferrer"');
  }
  return kept.length ? ` ${kept.join(' ')}` : '';
}

/**
 * 允许常见排版标签，去掉脚本、事件和危险地址。
 * 预览时仍应放进 sandbox 的 iframe，这是额外一层过滤。
 */
export function sanitizeHtml(input: string): string {
  if (!input) return '';
  const source = input.replace(/\0/g, '');
  let out = '';
  let i = 0;
  const skipUntil = (closeTag: string) => {
    const lower = source.slice(i).toLowerCase();
    const idx = lower.indexOf(closeTag);
    i = idx === -1 ? source.length : i + idx + closeTag.length;
  };

  while (i < source.length) {
    const lt = source.indexOf('<', i);
    if (lt === -1) {
      out += source.slice(i);
      break;
    }
    out += source.slice(i, lt);
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      i = end === -1 ? source.length : end + 3;
      continue;
    }
    const gt = source.indexOf('>', lt + 1);
    if (gt === -1) break;
    const inner = source.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!inner) continue;
    if (inner.startsWith('!')) continue;
    const isClose = inner.startsWith('/');
    const body = isClose ? inner.slice(1).trim() : inner;
    const space = body.search(/\s/);
    const rawName = (space === -1 ? body : body.slice(0, space)).replace(/\/$/, '');
    const tag = rawName.toLowerCase();
    if (!/^[a-z][a-z0-9-]*$/.test(tag)) continue;
    if (DROP_WITH_CONTENT.has(tag)) {
      if (!isClose && !VOID_TAGS.has(tag) && !inner.endsWith('/')) skipUntil(`</${tag}>`);
      continue;
    }
    if (!ALLOWED_TAGS.has(tag)) {
      if (!isClose && !VOID_TAGS.has(tag) && !inner.endsWith('/')) {
        // 非允许标签丢掉标签本身，保留内部文本。
      }
      continue;
    }
    if (isClose) {
      if (!VOID_TAGS.has(tag)) out += `</${tag}>`;
      continue;
    }
    const attrSource = space === -1 ? '' : body.slice(space);
    const attrs = sanitizeAttributes(tag, attrSource);
    if (tag === 'img' && !/\ssrc=/.test(attrs)) continue;
    if (VOID_TAGS.has(tag) || inner.endsWith('/')) {
      out += `<${tag}${attrs}>`;
    } else {
      out += `<${tag}${attrs}>`;
    }
  }
  return out;
}

const PREVIEW_CSP =
  "default-src 'none'; style-src 'unsafe-inline' https: data:; img-src https: data:; font-src https: data:; media-src https: data:; base-uri 'none'; form-action 'none'";

const PREVIEW_DROP_TAGS = new Set(['script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'noscript', 'template', 'base', 'portal']);
const PREVIEW_URL_ATTRS = new Set(['href', 'src', 'xlink:href', 'action', 'formaction', 'poster', 'background', 'data', 'srcset', 'ping', 'cite', 'longdesc', 'usemap', 'manifest']);

/** 浏览器解析 URL 时会忽略开头和中间的空白/控制字符，所以先去掉再判断协议。 */
function previewUrlScheme(value: string): string {
  const compact = value.replace(/[\u0000-\u0020\u007f-\u009f\u00a0]+/g, '').toLowerCase();
  const match = /^([a-z][a-z0-9+.-]*):/.exec(compact);
  return match ? match[1] : '';
}

function isDangerousPreviewUrl(value: string): boolean {
  const scheme = previewUrlScheme(value);
  if (scheme === 'javascript' || scheme === 'vbscript') return true;
  if (scheme === 'data') {
    const compact = value.replace(/[\u0000-\u0020\u007f-\u009f\u00a0]+/g, '').toLowerCase();
    return !/^data:image\/(png|jpe?g|gif|webp|svg\+xml)[;,]/.test(compact);
  }
  return false;
}

function walkPreviewElements(root: Element, visit: (el: Element) => void) {
  const children = Array.from(root.children);
  for (const child of children) {
    walkPreviewElements(child, visit);
    visit(child);
  }
}

/**
 * 整页 HTML 预览（AI 生成的页面、原型、报告）：用浏览器的 DOMParser 解析成 DOM 再清理、再序列化，
 * 不再用正则拼字符串，所以注释里的 <head>、`<svg/onload=…>`、`java\nscript:` 这类写法绕不过去。
 * 保留 <style>、style 属性、SVG、布局标签；去掉脚本、事件属性、危险协议地址、嵌套框架、base、meta 跳转/CSP；
 * 最后把我们的 CSP <meta> 插到 <head> 的第一个子节点（禁脚本、禁连接，图片只放行 https 和 data:image）。
 * 必须配合 sandbox="" 的 iframe 使用：脚本、表单、弹窗、顶层跳转仍由 sandbox 再拦一层。
 */
export function htmlPreviewDocument(input: string): string {
  if (!input) return '';
  const source = input.replace(/\0/g, '');
  const doc = new DOMParser().parseFromString(source, 'text/html');

  const elements: Element[] = [];
  walkPreviewElements(doc.documentElement, (el) => elements.push(el));
  for (const el of elements) {
    const tag = el.tagName.toLowerCase();
    if (PREVIEW_DROP_TAGS.has(tag)) {
      el.remove();
      continue;
    }
    if (tag === 'meta') {
      const equiv = (el.getAttribute('http-equiv') || '').trim().toLowerCase();
      if (equiv === 'refresh' || equiv === 'content-security-policy' || equiv === 'set-cookie') el.remove();
      continue;
    }
    if (tag === 'link') {
      const rel = (el.getAttribute('rel') || '').toLowerCase().split(/\s+/);
      if (!rel.includes('stylesheet')) el.remove();
      continue;
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on')) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === 'srcdoc') {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === 'action' || name === 'formaction') {
        // 表单提交地址一律去掉（CSP form-action 'none' 再拦一层）
        el.removeAttribute(attr.name);
        continue;
      }
      if (PREVIEW_URL_ATTRS.has(name)) {
        if (name === 'srcset') {
          const kept = attr.value
            .split(',')
            .map((part) => part.trim())
            .filter((part) => part && !isDangerousPreviewUrl(part.split(/\s+/)[0]));
          if (kept.length) el.setAttribute(attr.name, kept.join(', '));
          else el.removeAttribute(attr.name);
        } else if (isDangerousPreviewUrl(attr.value)) {
          el.removeAttribute(attr.name);
        }
      }
    }
  }

  // SVG 动画可以在运行时改写属性（<set attributeName="href" to="javascript:…">、<animate values="…">），
  // 目标是 href/src/事件属性的动画整个删掉；其余动画里 values/to/from/by 出现危险地址的也删掉该属性。
  for (const anim of Array.from(doc.querySelectorAll('animate, set, animateMotion, animatemotion, animateTransform, animatetransform, animateColor, animatecolor, discard'))) {
    const target = (anim.getAttribute('attributeName') || anim.getAttribute('attributename') || '').trim().toLowerCase();
    const motion = anim.tagName.toLowerCase() === 'animatemotion';
    if ((!target && !motion) || PREVIEW_URL_ATTRS.has(target) || target === 'href' || target.endsWith(':href') || target.startsWith('on') || target === 'style') {
      anim.remove();
      continue;
    }
    for (const name of ['values', 'to', 'from', 'by']) {
      const value = anim.getAttribute(name);
      if (value != null && value.split(';').some((part) => isDangerousPreviewUrl(part) || previewUrlScheme(part) !== '')) {
        anim.removeAttribute(name);
      }
    }
  }

  // 预览里点链接不应把预览框跳到外部页面：只保留页内锚点（#…），其余链接的地址挪到 title 里给人看，不可点击跳转。
  for (const link of Array.from(doc.querySelectorAll('a, area'))) {
    for (const attrName of ['href', 'xlink:href']) {
      const value = link.getAttribute(attrName);
      if (value == null) continue;
      if (value.trim().startsWith('#')) continue;
      link.removeAttribute(attrName);
      if (value.trim() && !link.getAttribute('title')) link.setAttribute('title', `链接（预览中不跳转）：${value.trim()}`);
      link.setAttribute('data-gteam-link-disabled', '');
    }
    link.removeAttribute('target');
    link.removeAttribute('ping');
  }

  // <foreignObject> 里可以塞 HTML，直接删掉
  for (const fo of Array.from(doc.querySelectorAll('foreignObject, foreignobject'))) fo.remove();

  const head = doc.head ?? doc.documentElement;
  const csp = doc.createElement('meta');
  csp.setAttribute('http-equiv', 'Content-Security-Policy');
  csp.setAttribute('content', PREVIEW_CSP);
  head.insertBefore(csp, head.firstChild);
  if (!head.querySelector('meta[charset]')) {
    const charset = doc.createElement('meta');
    charset.setAttribute('charset', 'utf-8');
    head.insertBefore(charset, csp.nextSibling);
  }
  return `<!DOCTYPE html>${doc.documentElement.outerHTML}`;
}
