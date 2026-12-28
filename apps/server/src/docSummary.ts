/**
 * 文档摘要、HTML 纯文本提取与搜索命中片段工具。
 * 用于列表/搜索接口在 includeContent=false 时返回轻量化元数据和命中上下文，
 * 避免一次返回数十万字符塞爆 AI 上下文。
 */

export function looksLikeHtml(input: {
  mimeType?: string | null;
  fileName?: string | null;
  title?: string | null;
  content?: string | null;
}): boolean {
  const mime = String(input.mimeType ?? '').toLowerCase();
  if (mime.includes('text/html') || mime.includes('application/xhtml')) return true;
  const name = String(input.fileName ?? input.title ?? '').toLowerCase().trim();
  if (name.endsWith('.html') || name.endsWith('.htm')) return true;
  const head = String(input.content ?? '').slice(0, 512).trimStart().toLowerCase();
  return head.startsWith('<!doctype html') || head.startsWith('<html');
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(d+);/g, (_m, code) => {
      const n = Number(code);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    });
}

/** 去掉 <script>/<style>/<svg>/注释 和 HTML 标签，保留可读纯文本。 */
export function stripHtmlToText(html: string): string {
  if (!html) return '';
  let out = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(?:br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|section|article|header|footer|aside|blockquote|pre)>/gi, '\n')
    .replace(/<\/(?:td|th)>/gi, ' | ')
    .replace(/<[^>]+>/g, ' ');
  out = decodeHtmlEntities(out);
  return out
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function compactWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** 生成短摘要（最多 maxLen 字符）。 */
export function buildContentSummary(
  raw: string | null | undefined,
  options: { isHtml?: boolean; maxLen?: number } = {}
): string {
  const text = raw ? (options.isHtml ? stripHtmlToText(raw) : raw) : '';
  const cleaned = compactWhitespace(text);
  const maxLen = options.maxLen ?? 180;
  if (!cleaned) return '';
  return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 1)}…`;
}

/** 提取包含搜索词的上下文片段；若正文未命中则返回开头摘要。 */
export function buildSearchSnippet(
  raw: string | null | undefined,
  query: string,
  options: { isHtml?: boolean; maxLen?: number } = {}
): string {
  const maxLen = options.maxLen ?? 200;
  if (!raw) return '';
  const text = options.isHtml ? stripHtmlToText(raw) : raw;
  const cleaned = compactWhitespace(text);
  if (!cleaned) return '';
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 1)}…`;
  }
  const idx = cleaned.toLowerCase().indexOf(needle);
  if (idx < 0) {
    return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 1)}…`;
  }
  const half = Math.max(20, Math.floor((maxLen - needle.length) / 2));
  const start = Math.max(0, idx - half);
  const end = Math.min(cleaned.length, idx + needle.length + half);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < cleaned.length ? '…' : '';
  return `${prefix}${cleaned.slice(start, end)}${suffix}`;
}
