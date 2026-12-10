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
  "default-src 'none'; style-src 'unsafe-inline' https: data:; img-src https: http: data: blob:; font-src https: data:; media-src https: data:";

/**
 * 整页 HTML 预览（AI 生成的页面、原型、报告）：保留 <style>、style 属性、SVG、布局标签，
 * 只去掉会执行或跳走的东西（脚本、事件、javascript: 地址、嵌套框架、表单、base、meta 跳转），
 * 再在最前面加一条 CSP（禁脚本、禁连接，只放行样式/图片/字体）。
 * 必须配合 sandbox="" 的 iframe 使用：脚本、表单、弹窗、顶层跳转仍由 sandbox 再拦一层。
 */
export function htmlPreviewDocument(input: string): string {
  if (!input) return '';
  let html = input.replace(/\0/g, '');
  const dropBlock = (tag: string) => {
    html = html.replace(new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}\\s*>`, 'gi'), '');
    html = html.replace(new RegExp(`<${tag}\\b[^>]*\\/?>`, 'gi'), '');
  };
  for (const tag of ['script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'noscript', 'template']) dropBlock(tag);
  // 单标签：base、meta 跳转/CSP、表单控件外壳保留但去掉 action
  html = html.replace(/<base\b[^>]*>/gi, '');
  html = html.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?\s*(refresh|content-security-policy|set-cookie)[^>]*>/gi, '');
  html = html.replace(/<link\b(?![^>]*rel\s*=\s*["']?stylesheet)[^>]*>/gi, '');
  // 事件属性、javascript:/vbscript: 地址、formaction
  html = html.replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  html = html.replace(/\s+(formaction|action)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  html = html.replace(/(href|src|xlink:href)\s*=\s*(["']?)\s*(javascript|vbscript|data:text\/html)[^"'\s>]*\2/gi, '$1="#"');
  const meta = `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}"><meta charset="utf-8">`;
  if (/<head\b[^>]*>/i.test(html)) return html.replace(/<head\b[^>]*>/i, (head) => `${head}${meta}`);
  if (/<html\b[^>]*>/i.test(html)) return html.replace(/<html\b[^>]*>/i, (tag) => `${tag}<head>${meta}</head>`);
  return `<!doctype html><html><head>${meta}</head><body>${html}</body></html>`;
}
