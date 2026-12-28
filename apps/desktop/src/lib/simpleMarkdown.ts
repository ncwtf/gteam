/** 轻量 GFM 子集渲染：表格、列表、代码块、锚点、文档间 .md 链接。 */

const TASK_LINE = /^(\s*)([-*])\s+\[([ xX])\]\s+(.*)$/;
const STATUS_ANNOTATION = /\s*<!--gteam-status:(pending|fixed|retest_passed|retest_failed)-->\s*$/;
const FENCE = /^```([\w-]*)\s*$/;
const TABLE_SEP = /^\s*\|?[\s:|-]+\|\s*$/;
const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const OL_LINE = /^(\s*)(\d+)\.\s+(.*)$/;
const UL_LINE = /^(\s*)([-*+])\s+(.*)$/;
const BQ_LINE = /^>\s?(.*)$/;
const HR_LINE = /^(?:-{3,}|\*{3,}|_{3,})\s*$/;

export function escapeHtml(text: string): string {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function slugifyHeading(text: string): string {
  const cleaned = String(text)
    .trim()
    .toLowerCase()
    .replace(/[^\w一-鿿\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return cleaned || 'section';
}

export type MarkdownDocTarget = {
  path: string;
  hash: string | null;
};

/** 识别同目录/相对路径的 .md 链接（可带 #锚点）。 */
export function parseMarkdownDocLink(href: string): MarkdownDocTarget | null {
  const raw = String(href || '').trim();
  if (!raw || /^(https?:|mailto:|data:|javascript:)/i.test(raw)) return null;
  if (raw.startsWith('#')) return null;
  const hashIndex = raw.indexOf('#');
  const pathPart = hashIndex === -1 ? raw : raw.slice(0, hashIndex);
  const hash = hashIndex === -1 ? null : raw.slice(hashIndex + 1) || null;
  let path = pathPart.replace(/^\.\//, '');
  try {
    path = decodeURIComponent(path);
  } catch {
    /* keep raw */
  }
  if (!path || path.includes('://') || path.startsWith('/')) return null;
  if (!/\.md$/i.test(path) && !/\.markdown$/i.test(path)) return null;
  return { path, hash };
}

export function basenamePath(path: string): string {
  const cleaned = path.replace(/\\/g, '/');
  const parts = cleaned.split('/');
  return parts[parts.length - 1] || cleaned;
}

/** 当前文件所在目录（posix）；根目录文件返回空串。 */
export function dirnamePath(path: string): string {
  const cleaned = String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf('/');
  if (idx < 0) return '';
  return cleaned.slice(0, idx);
}

/** 折叠 . / ..，保留无法再上溯的前导 ..。 */
export function normalizePosixPath(path: string): string {
  const parts = String(path || '').replace(/\\/g, '/').split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
      else out.push('..');
      continue;
    }
    out.push(part);
  }
  return out.join('/');
}

/**
 * 相对当前 Markdown 文件解析链接路径。
 * 例：当前 `交互说明.md` + `../角色/安装.md` → `../角色/安装.md`；
 * 当前 `docs/a.md` + `../b.md` → `b.md`。
 */
export function resolveMarkdownLinkPath(currentFilePath: string, linkPath: string): string {
  const link = String(linkPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const baseDir = dirnamePath(currentFilePath);
  const joined = baseDir ? `${baseDir}/${link}` : link;
  return normalizePosixPath(joined);
}

/** 按解析后的相对路径精确匹配（大小写不敏感）；不再用 basename 兜底。 */
export function findByResolvedPath<T extends { path: string }>(
  candidates: T[],
  resolvedPath: string
): T | null {
  const target = normalizePosixPath(resolvedPath).toLowerCase();
  if (!target) return null;
  for (const item of candidates) {
    if (normalizePosixPath(item.path).toLowerCase() === target) return item;
  }
  return null;
}

function inlineFormat(text: string): string {
  let html = escapeHtml(text);
  html = html.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, (_m, alt, src, title) => {
    const safeSrc = String(src).replace(/"/g, '');
    if (!/^(https?:|data:image\/)/i.test(safeSrc)) return escapeHtml(`![${alt}](${src})`);
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
    return `<img src="${escapeHtml(safeSrc)}" alt="${escapeHtml(alt)}"${titleAttr}>`;
  });
  html = html.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, (_m, label, url, title) => {
    const href = String(url).trim();
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
    if (href.startsWith('#')) {
      return `<a href="${escapeHtml(href)}"${titleAttr}>${label}</a>`;
    }
    const doc = parseMarkdownDocLink(href);
    if (doc) {
      const data = ` data-md-doc="${escapeHtml(doc.path)}"${doc.hash ? ` data-md-hash="${escapeHtml(doc.hash)}"` : ''}`;
      return `<a href="${escapeHtml(href)}" class="md-doc-link"${data}${titleAttr}>${label}</a>`;
    }
    if (/^(https?:|mailto:)/i.test(href)) {
      return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"${titleAttr}>${label}</a>`;
    }
    return `<a href="${escapeHtml(href)}"${titleAttr}>${label}</a>`;
  });
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/__(.+?)__/g, '<strong>$1</strong>');
  html = html.replace(/~~(.+?)~~/g, '<s>$1</s>');
  // 先占位粗体，再处理单星/单下划线斜体，避免误伤 **
  html = html.replace(/(^|[^*])\*(?!\*)([^*\n]+?)\*(?!\*)([^*]|$)/g, '$1<em>$2</em>$3');
  // 单下划线斜体只认词边界（CommonMark）：report_progress、01_app 这类标识符里的下划线不当斜体
  html = html.replace(/(^|[^\w_])_(?!_)([^_\n]+?)_(?![\w_])/g, '$1<em>$2</em>');
  return html;
}

function splitTableRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|')) row = row.slice(0, -1);
  return row.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  if (!TABLE_SEP.test(line) && !/^\s*\|?(\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/.test(line)) {
    return false;
  }
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell.replace(/\s/g, '')));
}

function renderTable(block: string[]): string {
  if (block.length < 2) return block.map((line) => `<p>${inlineFormat(line)}</p>`).join('');
  const header = splitTableRow(block[0]);
  const body = block.slice(2).map(splitTableRow);
  const thead = `<thead><tr>${header.map((cell) => `<th>${inlineFormat(cell)}</th>`).join('')}</tr></thead>`;
  const tbody = `<tbody>${body
    .map((row) => `<tr>${header.map((_, i) => `<td>${inlineFormat(row[i] ?? '')}</td>`).join('')}</tr>`)
    .join('')}</tbody>`;
  return `<table class="md-table">${thead}${tbody}</table>`;
}

type ListKind = 'ul' | 'ol' | 'task';

function listItemHtml(kind: ListKind, line: string): string | null {
  if (kind === 'task') {
    const task = line.match(TASK_LINE);
    if (!task) return null;
    const checked = task[3].toLowerCase() === 'x';
    const text = inlineFormat(task[4].replace(STATUS_ANNOTATION, '').trimEnd());
    return `<li class="md-task${checked ? ' checked' : ''}"><span class="md-task-box">${checked ? '☑' : '☐'}</span> <span class="md-task-text">${text}</span></li>`;
  }
  if (kind === 'ol') {
    const m = line.match(OL_LINE);
    if (!m) return null;
    return `<li>${inlineFormat(m[3])}</li>`;
  }
  const m = line.match(UL_LINE);
  if (!m) return null;
  // 任务行已被 task 分支处理；这里跳过 checkbox 语法
  if (TASK_LINE.test(line)) return null;
  return `<li>${inlineFormat(m[3])}</li>`;
}

function detectListKind(line: string): ListKind | null {
  if (TASK_LINE.test(line)) return 'task';
  if (OL_LINE.test(line)) return 'ol';
  if (UL_LINE.test(line) && !TASK_LINE.test(line)) return 'ul';
  return null;
}

type ListEntry = { indent: number; kind: ListKind; line: string };

function listIndentWidth(line: string): number {
  const lead = line.match(/^\s*/)?.[0] || '';
  return lead.replace(/\t/g, '    ').length;
}

/**
 * 按缩进把连续的列表行渲染成嵌套列表：缩进更深的行挂到上一条 <li> 下面，
 * 所以 `  * [ ] 子任务` 会显示成父任务下面的子任务。
 */
function renderListLevel(entries: ListEntry[], index: number): { html: string; next: number } {
  const base = entries[index].indent;
  const out: string[] = [];
  let currentKind: ListKind | null = null;
  let items: string[] = [];
  const flush = () => {
    if (currentKind && items.length > 0) {
      const tag = currentKind === 'ol' ? 'ol' : 'ul';
      const cls = currentKind === 'task' ? ' class="md-task-list"' : '';
      out.push(`<${tag}${cls}>${items.join('')}</${tag}>`);
    }
    items = [];
  };
  let i = index;
  while (i < entries.length && entries[i].indent >= base) {
    const entry = entries[i];
    if (entry.indent > base) {
      const child = renderListLevel(entries, i);
      if (items.length > 0) {
        items[items.length - 1] = items[items.length - 1].replace(/<\/li>$/, `${child.html}</li>`);
      } else {
        flush();
        out.push(child.html);
      }
      i = child.next;
      continue;
    }
    if (entry.kind !== currentKind) {
      flush();
      currentKind = entry.kind;
    }
    const html = listItemHtml(entry.kind, entry.line);
    if (html) items.push(html);
    i += 1;
  }
  flush();
  return { html: out.join(''), next: i };
}

function renderList(lines: string[]): string {
  const entries: ListEntry[] = [];
  for (const line of lines) {
    const kind = detectListKind(line);
    if (kind) entries.push({ indent: listIndentWidth(line), kind, line });
  }
  if (entries.length === 0) return '';
  let html = '';
  let i = 0;
  while (i < entries.length) {
    const level = renderListLevel(entries, i);
    html += level.html;
    i = level.next > i ? level.next : i + 1;
  }
  return html;
}

/**
 * 把 Markdown 渲染成可放入 preview 的 HTML（文本已转义）。
 */
export function renderSimpleMarkdown(source: string): string {
  const lines = String(source || '').replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let i = 0;
  const usedIds = new Map<string, number>();

  const uniqueId = (base: string) => {
    const count = usedIds.get(base) || 0;
    usedIds.set(base, count + 1);
    return count === 0 ? base : `${base}-${count}`;
  };

  while (i < lines.length) {
    const line = lines[i];

    const fence = line.match(FENCE);
    if (fence) {
      const lang = fence[1] || '';
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !FENCE.test(lines[i])) {
        body.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const cls = lang ? ` class="language-${escapeHtml(lang)}"` : '';
      out.push(`<pre><code${cls}>${escapeHtml(body.join('\n'))}</code></pre>`);
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const block = [line, lines[i + 1]];
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        block.push(lines[i]);
        i += 1;
      }
      out.push(renderTable(block));
      continue;
    }

    const heading = line.match(HEADING);
    if (heading) {
      const level = heading[1].length;
      const text = heading[2].trim();
      const id = uniqueId(slugifyHeading(text));
      out.push(`<h${level} id="${escapeHtml(id)}">${inlineFormat(text)}</h${level}>`);
      i += 1;
      continue;
    }

    if (HR_LINE.test(line)) {
      out.push('<hr/>');
      i += 1;
      continue;
    }

    if (BQ_LINE.test(line)) {
      const block: string[] = [];
      while (i < lines.length && BQ_LINE.test(lines[i])) {
        block.push(lines[i].replace(BQ_LINE, '$1'));
        i += 1;
      }
      out.push(`<blockquote>${block.map((row) => `<p>${inlineFormat(row)}</p>`).join('')}</blockquote>`);
      continue;
    }

    const listKind = detectListKind(line);
    if (listKind) {
      const block: string[] = [];
      while (i < lines.length && detectListKind(lines[i])) {
        block.push(lines[i]);
        i += 1;
      }
      out.push(renderList(block));
      continue;
    }

    if (!line.trim()) {
      out.push('');
      i += 1;
      continue;
    }

    const para: string[] = [line];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !HEADING.test(lines[i]) &&
      !FENCE.test(lines[i]) &&
      !detectListKind(lines[i]) &&
      !BQ_LINE.test(lines[i]) &&
      !HR_LINE.test(lines[i]) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      para.push(lines[i]);
      i += 1;
    }
    out.push(`<p>${para.map((row) => inlineFormat(row)).join('<br/>')}</p>`);
  }

  return out.filter((chunk, index, arr) => chunk !== '' || (index > 0 && arr[index - 1] !== '')).join('\n');
}
