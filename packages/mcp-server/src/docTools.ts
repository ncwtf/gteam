import type { AxiosInstance } from 'axios';
import {
  buildFolderPathMap,
  computeDocPath,
  enrichFoldersWithPath,
  fetchProjectFoldersWithPaths,
  normalizePathString,
  resolveDocumentByPath,
  resolveFolderByPath,
  type FolderLike
} from './folderPath.js';

export const DEFAULT_READ_MAX_CHARS = 20_000;
export const MAX_READ_MAX_CHARS = 100_000;
export const MAX_INLINE_CONTENT_CAP = 12_000;

export type SearchDocsArgs = {
  projectId: string;
  query?: string;
  partition?: string;
  folderPath?: string;
  includeContent?: boolean;
  limit?: number;
  offset?: number;
};

export type ReadDocArgs = {
  documentId?: string;
  path?: string;
  version?: number;
  projectId?: string;
  offset?: number;
  limit?: number;
  maxChars?: number;
  startLine?: number;
  endLine?: number;
  section?: string;
  mode?: 'auto' | 'text' | 'raw';
  raw?: boolean;
};

export type WriteDocArgs = {
  projectId: string;
  title: string;
  content?: string;
  body?: string;
  partition?: string;
  metadata?: unknown;
  summary?: string;
  requirementId?: string;
  stage?: string;
  documentId?: string;
  parentType?: string;
  parentId?: string;
  folderPath?: string;
};

export type ListGlobalDocsArgs = {
  projectId: string;
  includeContent?: boolean;
};

export type ListProjectLibraryDocsArgs = {
  projectId: string;
  parentType?: string;
  parentId?: string;
  stage?: string;
  folderPath?: string;
  includeContent?: boolean;
};

function isAxiosNotFound(error: unknown): boolean {
  const status = (error as { response?: { status?: number } } | undefined)?.response?.status;
  return status === 404;
}

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function axiosErrorMessage(error: unknown, fallback: string): string {
  const data = (error as { response?: { data?: { error?: unknown } } } | undefined)?.response?.data;
  if (data && typeof data.error === 'string' && data.error.trim()) return data.error;
  if (error instanceof Error && error.message.trim()) return error.message;
  return fallback;
}

function looksTextualDocument(doc: Record<string, unknown>): boolean {
  const kind = doc.kind == null ? 'text' : String(doc.kind);
  if (kind === 'text') return true;
  const mime = String(doc.mimeType ?? doc.mime_type ?? '').toLowerCase();
  if (mime.startsWith('text/')) return true;
  if (mime === 'application/json' || mime === 'application/xml' || mime === 'application/javascript') return true;
  const name = String(doc.fileName ?? doc.file_name ?? doc.title ?? '').toLowerCase();
  return /\.(md|markdown|txt|json|csv|xml|yml|yaml|ts|tsx|js|jsx|py|go|rs|java|c|h|cpp|cs|html|htm|css|scss|sql|sh|toml|ini|log)$/.test(name);
}

export function looksHtmlDocument(doc: Record<string, unknown>, content?: string): boolean {
  const mime = String(doc.mimeType ?? doc.mime_type ?? '').toLowerCase();
  if (mime.includes('text/html') || mime.includes('application/xhtml')) return true;
  const name = String(doc.fileName ?? doc.file_name ?? doc.title ?? '').toLowerCase().trim();
  if (name.endsWith('.html') || name.endsWith('.htm')) return true;
  const head = String(content ?? doc.content ?? '').slice(0, 512).trimStart().toLowerCase();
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
    .replace(/&#(\d+);/g, (_m, code) => {
      const n = Number(code);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    });
}

/** 去除 <script>/<style>/<svg>/注释 和 HTML 标签，保留可读纯文本。 */
export function stripHtmlToPlainText(html: string): string {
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

function extractSnippet(text: string, query?: string, maxLen = 180): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const needle = String(query ?? '').trim().toLowerCase();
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
  return `${start > 0 ? '…' : ''}${cleaned.slice(start, end)}${end < cleaned.length ? '…' : ''}`;
}

function extractMarkdownSection(text: string, sectionQuery: string): { content: string; matchedHeading: string | null } {
  const needle = sectionQuery.trim().toLowerCase();
  if (!needle) return { content: text, matchedHeading: null };
  const lines = text.split(/\r?\n/);
  let startIdx = -1;
  let headingLevel = 0;
  let matchedHeading: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(#{1,6})\s+(.+)$/.exec(lines[i]);
    if (!m) continue;
    const headingText = m[2].trim();
    if (headingText.toLowerCase().includes(needle)) {
      startIdx = i;
      headingLevel = m[1].length;
      matchedHeading = headingText;
      break;
    }
  }
  if (startIdx < 0) {
    return { content: text, matchedHeading: null };
  }
  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const m = /^(#{1,6})\s+/.exec(lines[i]);
    if (m && m[1].length <= headingLevel) {
      endIdx = i;
      break;
    }
  }
  return { content: lines.slice(startIdx, endIdx).join('\n'), matchedHeading };
}

export interface SlicedContentResult {
  content: string;
  pagination: {
    totalChars: number;
    totalLines: number;
    returnedChars: number;
    offset: number;
    truncated: boolean;
    nextOffset: number | null;
    startLine?: number;
    endLine?: number;
    matchedSection?: string | null;
  };
}

/** 按 section / startLine..endLine / offset..maxChars 对正文做安全切片并附带分页信息。 */
export function sliceDocumentContent(
  fullText: string,
  options: {
    offset?: number;
    limit?: number;
    maxChars?: number;
    startLine?: number;
    endLine?: number;
    section?: string;
  } = {}
): SlicedContentResult {
  let working = fullText;
  let matchedSection: string | null | undefined;
  if (hasText(options.section)) {
    const sec = extractMarkdownSection(working, options.section);
    matchedSection = sec.matchedHeading;
    if (sec.matchedHeading !== null) {
      working = sec.content;
    }
  }

  const allLines = working.split(/\r?\n/);
  const totalLines = allLines.length;
  let appliedStartLine: number | undefined;
  let appliedEndLine: number | undefined;

  if (options.startLine != null || options.endLine != null) {
    const start = Math.max(1, Math.floor(Number(options.startLine ?? 1)));
    const end = Math.min(totalLines, Math.floor(Number(options.endLine ?? totalLines)));
    appliedStartLine = start;
    appliedEndLine = Math.max(start, end);
    working = allLines.slice(start - 1, appliedEndLine).join('\n');
  }

  const totalChars = working.length;
  const offset = Math.max(0, Math.floor(Number(options.offset ?? 0)));
  const requestedCap = options.limit ?? options.maxChars ?? DEFAULT_READ_MAX_CHARS;
  const cap = Math.max(1, Math.min(MAX_READ_MAX_CHARS, Math.floor(Number(requestedCap) || DEFAULT_READ_MAX_CHARS)));

  const sliced = working.slice(offset, offset + cap);
  const nextPos = offset + sliced.length;
  const truncated = nextPos < totalChars;

  return {
    content: sliced,
    pagination: {
      totalChars,
      totalLines,
      returnedChars: sliced.length,
      offset,
      truncated,
      nextOffset: truncated ? nextPos : null,
      ...(appliedStartLine != null ? { startLine: appliedStartLine, endLine: appliedEndLine } : {}),
      ...(matchedSection !== undefined ? { matchedSection } : {})
    }
  };
}

/** 将文档条目精简为轻量化元数据 + 摘要/命中片段（默认不含全文，避免塞爆上下文）。 */
export function summarizeDocumentItem(
  doc: Record<string, unknown>,
  folderPaths: Map<string, string>,
  options: { query?: string; includeContent?: boolean; source?: 'library' | 'versioned' } = {}
): Record<string, unknown> {
  const { path: docPath, folderPath } = computeDocPath(doc, folderPaths);
  const versionObj = (doc.version && typeof doc.version === 'object' ? doc.version : null) as Record<string, unknown> | null;
  const rawBody =
    typeof doc.content === 'string' && doc.content.length > 0
      ? doc.content
      : typeof versionObj?.body === 'string' && versionObj.body.length > 0
        ? versionObj.body
        : '';
  const isHtml = looksHtmlDocument(doc, rawBody);
  const plain = rawBody ? (isHtml ? stripHtmlToPlainText(rawBody) : rawBody) : '';
  const existingSummary =
    typeof doc.snippet === 'string' && doc.snippet.trim()
      ? doc.snippet.trim()
      : typeof doc.summary === 'string' && doc.summary.trim()
        ? doc.summary.trim()
        : typeof versionObj?.summary === 'string' && versionObj.summary.trim()
          ? versionObj.summary.trim()
          : '';
  const snippetOrSummary = options.query
    ? (plain ? extractSnippet(plain, options.query) : existingSummary)
    : (existingSummary || (plain ? extractSnippet(plain) : ''));

  const charCount =
    typeof doc.charCount === 'number'
      ? doc.charCount
      : rawBody.length > 0
        ? rawBody.length
        : typeof doc.size === 'number'
          ? doc.size
          : 0;

  const out: Record<string, unknown> = {
    id: doc.id,
    ...(doc.revision != null ? { revision: doc.revision } : {}),
    title: doc.title ?? doc.fileName ?? null,
    path: docPath,
    folderPath,
    folderId: doc.folderId ?? (doc.parentType === 'folder' ? (doc.parentId ?? null) : null),
    parentType: doc.parentType ?? doc.parent_type ?? null,
    kind: doc.kind ?? (options.source === 'versioned' ? 'versioned' : 'text'),
    mimeType: doc.mimeType ?? doc.mime_type ?? null,
    size: doc.size ?? null,
    charCount,
    updatedAt: doc.updatedAt ?? doc.updated_at ?? null
  };
  if (doc.partition != null) out.partition = doc.partition;
  if (doc.requirementId != null) out.requirementId = doc.requirementId;
  if (doc.stage != null) out.stage = doc.stage;
  if (versionObj?.version != null) out.latestVersion = versionObj.version;
  if (snippetOrSummary) {
    if (options.query) out.snippet = snippetOrSummary;
    else out.summary = snippetOrSummary;
  }

  if (options.includeContent && rawBody) {
    if (rawBody.length > MAX_INLINE_CONTENT_CAP) {
      out.content = rawBody.slice(0, MAX_INLINE_CONTENT_CAP);
      out.contentTruncated = true;
    } else {
      out.content = rawBody;
      out.contentTruncated = false;
    }
  }
  return out;
}

function hasNonEmptyContent(doc: Record<string, unknown>): boolean {
  return typeof doc.content === 'string' && doc.content.length > 0;
}

function documentContentUrl(doc: Record<string, unknown>): string {
  const contentUrl = doc.contentUrl ?? doc.content_url;
  return typeof contentUrl === 'string' ? contentUrl : '';
}

/** 拉取图书馆文档正文（文本类）。二进制仍保留 contentUrl，不硬解码。 */
export async function fetchLibraryDocumentContent(api: AxiosInstance, documentId: string): Promise<string> {
  const response = await api.get(`/api/documents/${documentId}/content`, {
    responseType: 'arraybuffer',
    transformResponse: [(data) => data]
  });
  const raw = response.data;
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (raw instanceof ArrayBuffer) return Buffer.from(new Uint8Array(raw)).toString('utf8');
  if (ArrayBuffer.isView(raw)) return Buffer.from(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)).toString('utf8');
  return String(raw ?? '');
}

async function findFolderById(api: AxiosInstance, projectId: string, folderId: string) {
  const folders = await fetchProjectFoldersWithPaths(api, projectId);
  return folders.find((item) => item?.id === folderId) ?? null;
}

function filterByFolderPath<T extends Record<string, unknown>>(items: T[], folderPath?: string): T[] {
  const wanted = normalizePathString(folderPath ?? '').toLowerCase();
  if (!wanted) return items;
  return items.filter((item) => {
    const fp = String(item.folderPath ?? '').toLowerCase();
    const p = String(item.path ?? '').toLowerCase();
    return fp === wanted || fp.startsWith(`${wanted}/`) || p === wanted || p.startsWith(`${wanted}/`);
  });
}

function paginateItems<T>(items: T[], offset = 0, limit = 50): { items: T[]; total: number; hasMore: boolean; nextOffset: number | null } {
  const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
  const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
  const sliced = items.slice(safeOffset, safeOffset + safeLimit);
  const next = safeOffset + sliced.length;
  return {
    items: sliced,
    total: items.length,
    hasMore: next < items.length,
    nextOffset: next < items.length ? next : null
  };
}

/**
 * 按调用方 JWT 搜索：默认轻量化返回元数据、完整 path 与命中片段，不返回全文（除非显式传 includeContent=true）。
 * 支持 folderPath 过滤与分页。
 */
export async function searchDocs(api: AxiosInstance, args: SearchDocsArgs) {
  if (!args.projectId) throw new Error('缺少项目组 ID');

  const query = String(args.query ?? '').trim();
  const partition = args.partition == null || String(args.partition).trim() === ''
    ? ''
    : String(args.partition).trim();
  const includeContent = args.includeContent === true;
  const folderPathFilter = hasText(args.folderPath) ? normalizePathString(args.folderPath) : '';

  const libraryParams = new URLSearchParams({
    projectId: args.projectId,
    includeContent: includeContent ? 'true' : 'false'
  });
  if (query) libraryParams.set('q', query);
  if (partition) libraryParams.set('partition', partition);
  if (folderPathFilter) libraryParams.set('folderPath', folderPathFilter);

  const loadFolders = async () => {
    const res = await api.get(`/api/projects/${args.projectId}/folders`);
    const raw = Array.isArray(res.data?.data) ? (res.data.data as FolderLike[]) : [];
    return enrichFoldersWithPath(raw);
  };

  if (partition) {
    const [library, allFolders] = await Promise.all([
      api.get(`/api/documents?${libraryParams}`),
      loadFolders()
    ]);
    const folderPaths = buildFolderPathMap(allFolders);
    const matchingFolders = allFolders.filter((f) => {
      const okQuery = !query || f.name.toLowerCase().includes(query.toLowerCase()) || f.path.toLowerCase().includes(query.toLowerCase());
      const okFolder = !folderPathFilter || f.path.toLowerCase() === folderPathFilter.toLowerCase() || f.path.toLowerCase().startsWith(`${folderPathFilter.toLowerCase()}/`);
      return okQuery && okFolder;
    });
    const rawDocs = Array.isArray(library.data?.data) ? (library.data.data as Record<string, unknown>[]) : [];
    let summarized = rawDocs.map((doc) => summarizeDocumentItem(doc, folderPaths, { query, includeContent, source: 'library' }));
    if (folderPathFilter) summarized = filterByFolderPath(summarized, folderPathFilter);
    const page = paginateItems(summarized, args.offset, args.limit ?? 50);
    return {
      source: 'library' as const,
      query: query || null,
      folderPath: folderPathFilter || null,
      total: page.total,
      hasMore: page.hasMore,
      nextOffset: page.nextOffset,
      documents: page.items,
      folders: matchingFolders
    };
  }

  const versionedParams = new URLSearchParams({
    scope: 'all',
    includeContent: includeContent ? 'true' : 'false'
  });
  if (query) versionedParams.set('q', query);
  const versionedUrl = `/api/projects/${args.projectId}/docs?${versionedParams}`;

  const [versioned, library, allFolders] = await Promise.all([
    api.get(versionedUrl),
    api.get(`/api/documents?${libraryParams}`),
    loadFolders()
  ]);
  const folderPaths = buildFolderPathMap(allFolders);
  const matchingFolders = allFolders.filter((f) => {
    const okQuery = !query || f.name.toLowerCase().includes(query.toLowerCase()) || f.path.toLowerCase().includes(query.toLowerCase());
    const okFolder = !folderPathFilter || f.path.toLowerCase() === folderPathFilter.toLowerCase() || f.path.toLowerCase().startsWith(`${folderPathFilter.toLowerCase()}/`);
    return okQuery && okFolder;
  });

  const rawVersioned = Array.isArray(versioned.data?.data) ? (versioned.data.data as Record<string, unknown>[]) : [];
  const rawLibrary = Array.isArray(library.data?.data) ? (library.data.data as Record<string, unknown>[]) : [];

  let versionedItems = rawVersioned.map((doc) => summarizeDocumentItem(doc, folderPaths, { query, includeContent, source: 'versioned' }));
  let libraryItems = rawLibrary.map((doc) => summarizeDocumentItem(doc, folderPaths, { query, includeContent, source: 'library' }));
  if (folderPathFilter) {
    versionedItems = filterByFolderPath(versionedItems, folderPathFilter);
    libraryItems = filterByFolderPath(libraryItems, folderPathFilter);
  }

  const vPage = paginateItems(versionedItems, args.offset, args.limit ?? 50);
  const lPage = paginateItems(libraryItems, args.offset, args.limit ?? 50);

  return {
    source: 'all' as const,
    query: query || null,
    folderPath: folderPathFilter || null,
    versionedTotal: vPage.total,
    libraryTotal: lPage.total,
    hasMore: vPage.hasMore || lPage.hasMore,
    nextOffset: lPage.nextOffset ?? vPage.nextOffset,
    versioned: vPage.items,
    library: lPage.items,
    folders: matchingFolders
  };
}

function applyReadTransformations(
  doc: Record<string, unknown>,
  rawContent: string,
  args: ReadDocArgs
): {
  content: string;
  pagination: SlicedContentResult['pagination'];
  htmlMode?: 'text' | 'raw';
  rawChars?: number;
  note?: string;
} {
  const isHtml = looksHtmlDocument(doc, rawContent);
  const wantRaw = args.raw === true || args.mode === 'raw';
  let text = rawContent;
  let htmlMode: 'text' | 'raw' | undefined;
  let rawChars: number | undefined;
  let note: string | undefined;

  if (isHtml) {
    rawChars = rawContent.length;
    if (wantRaw) {
      htmlMode = 'raw';
    } else {
      htmlMode = 'text';
      text = stripHtmlToPlainText(rawContent);
      note = '已默认按纯文本模式提取 HTML（已去除 script/style 与标签）；如需原始 HTML 源码请传 raw=true 或 mode="raw"。';
    }
  }

  const sliced = sliceDocumentContent(text, {
    offset: args.offset,
    limit: args.limit,
    maxChars: args.maxChars,
    startLine: args.startLine,
    endLine: args.endLine,
    section: args.section
  });

  return {
    content: sliced.content,
    pagination: sliced.pagination,
    ...(htmlMode ? { htmlMode, rawChars } : {}),
    ...(note ? { note } : {})
  };
}

/**
 * 先读版本文档；404 再读图书馆文档。
 * 支持按 path + projectId 定位、按 offset/limit/startLine/endLine/section 按需分段读取，
 * 以及 HTML 文档默认纯文本提取（raw=true 可取原始源码）。
 */
export async function readDoc(api: AxiosInstance, args: ReadDocArgs) {
  let documentId = hasText(args.documentId) ? args.documentId.trim() : '';
  if (!documentId) {
    if (hasText(args.path) && hasText(args.projectId)) {
      const resolved = await resolveDocumentByPath(api, args.projectId.trim(), args.path.trim());
      documentId = resolved.documentId;
    } else {
      throw new Error('缺少文档 ID（也可同时传入 projectId 与 path 按路径读取）');
    }
  }

  const version = args.version == null ? '' : `?version=${encodeURIComponent(String(args.version))}`;
  try {
    const versioned = await api.get(`/api/docs/${documentId}${version}`);
    const doc = (versioned.data?.data ?? {}) as Record<string, unknown>;
    const versionObj = (doc.version && typeof doc.version === 'object' ? doc.version : null) as Record<string, unknown> | null;
    const rawBody =
      typeof versionObj?.body === 'string'
        ? versionObj.body
        : typeof doc.body === 'string'
          ? doc.body
          : '';
    if (rawBody) {
      const transformed = applyReadTransformations(doc, rawBody, args);
      const nextDoc = versionObj
        ? { ...doc, version: { ...versionObj, body: transformed.content } }
        : { ...doc, body: transformed.content };
      return {
        source: 'versioned' as const,
        document: nextDoc,
        pagination: transformed.pagination,
        ...(transformed.htmlMode ? { htmlMode: transformed.htmlMode, rawChars: transformed.rawChars } : {}),
        ...(transformed.note ? { note: transformed.note } : {})
      };
    }
    return { source: 'versioned' as const, document: doc };
  } catch (error) {
    if (args.version != null || !isAxiosNotFound(error)) throw error;
    try {
      const library = await api.get(`/api/documents/${documentId}`);
      const document = (library.data?.data ?? {}) as Record<string, unknown>;
      let rawContent = hasNonEmptyContent(document) ? String(document.content) : '';

      if (!rawContent) {
        const contentUrl = documentContentUrl(document);
        const textual = looksTextualDocument(document);

        if (!textual && contentUrl) {
          return {
            source: 'library' as const,
            document,
            note: '该图书馆文件不是纯文本；请用 contentUrl 下载原始字节'
          };
        }

        if (!textual && !contentUrl) {
          return {
            source: 'library' as const,
            document,
            warning:
              '该文档没有 content 也没有 contentUrl，无法读取正文。若是二进制文件请确认上传是否成功；文本文档可改试 read_doc 带 projectId，或在桌面端打开。'
          };
        }

        try {
          const fetched = await fetchLibraryDocumentContent(api, documentId);
          if (typeof fetched === 'string' && fetched.length > 0) {
            rawContent = fetched;
          } else {
            return {
              source: 'library' as const,
              document,
              warning: contentUrl
                ? '已请求 contentUrl，但正文为空。请确认文档是否确有内容，或改用桌面端打开。'
                : '文档正文为空且没有附件字节。'
            };
          }
        } catch (contentErr) {
          const detail = axiosErrorMessage(contentErr, '下载正文失败');
          const msg = `已读取文档元数据，但拉取正文失败（${detail}）。请确认文档权限或稍后重试。`;
          return {
            source: 'library' as const,
            document,
            contentError: msg,
            warning: msg
          };
        }
      }

      const transformed = applyReadTransformations(document, rawContent, args);
      return {
        source: 'library' as const,
        document: { ...document, content: transformed.content },
        pagination: transformed.pagination,
        ...(transformed.htmlMode ? { htmlMode: transformed.htmlMode, rawChars: transformed.rawChars } : {}),
        ...(transformed.note ? { note: transformed.note } : {})
      };
    } catch (libraryError) {
      if (!isAxiosNotFound(libraryError)) throw libraryError;
      if (args.projectId) {
        const folder = await findFolderById(api, args.projectId, documentId).catch(() => null);
        if (folder) {
          throw new Error(
            `传入的 ID 是文件夹「${folder.path || folder.name}」，不是文档；请改用 list_folders 或 search_docs(folderPath="${folder.path || folder.name}") 查看目录内文档。`
          );
        }
      }
      throw new Error('文档不存在（版本文档和图书馆文档均未找到该 ID；请确认未误传文件夹 ID）');
    }
  }
}

/** 列出项目组的全局文档：版本化全局文档 + 图书馆 parentType=global 材料（默认轻量化不含全文）。 */
export async function listGlobalDocs(api: AxiosInstance, args: ListGlobalDocsArgs) {
  if (!args.projectId) throw new Error('缺少项目组 ID');
  const includeContent = args.includeContent === true;
  const [versioned, library] = await Promise.all([
    api.get(`/api/projects/${args.projectId}/docs?scope=global&includeContent=${includeContent ? 'true' : 'false'}`),
    api.get(`/api/documents?${new URLSearchParams({ projectId: args.projectId, parentType: 'global', includeContent: includeContent ? 'true' : 'false' })}`)
  ]);
  const emptyFolders = new Map<string, string>();
  const rawVersioned = Array.isArray(versioned.data?.data) ? (versioned.data.data as Record<string, unknown>[]) : [];
  const rawLibrary = Array.isArray(library.data?.data) ? (library.data.data as Record<string, unknown>[]) : [];
  return {
    versioned: rawVersioned.map((doc) => summarizeDocumentItem(doc, emptyFolders, { includeContent, source: 'versioned' })),
    library: rawLibrary.map((doc) => summarizeDocumentItem(doc, emptyFolders, { includeContent, source: 'library' }))
  };
}

/** 列出项目组可见的图书馆文档，默认 includeContent=false 只返轻量化摘要与完整路径。 */
export async function listProjectLibraryDocs(api: AxiosInstance, args: ListProjectLibraryDocsArgs) {
  if (!args.projectId) throw new Error('缺少项目组 ID');
  const includeContent = args.includeContent === true;
  const params = new URLSearchParams({
    projectId: args.projectId,
    includeContent: includeContent ? 'true' : 'false'
  });
  if (hasText(args.parentType)) params.set('parentType', args.parentType);
  if (hasText(args.parentId)) params.set('parentId', args.parentId);
  if (hasText(args.stage)) params.set('stage', args.stage);
  if (hasText(args.folderPath)) params.set('folderPath', normalizePathString(args.folderPath));
  const [response, folders] = await Promise.all([
    api.get(`/api/documents?${params}`),
    fetchProjectFoldersWithPaths(api, args.projectId).catch(() => [] as Array<FolderLike & { path: string }>)
  ]);
  const folderPaths = buildFolderPathMap(folders);
  const raw = Array.isArray(response.data?.data) ? (response.data.data as Record<string, unknown>[]) : [];
  let items = raw.map((doc) => summarizeDocumentItem(doc, folderPaths, { includeContent, source: 'library' }));
  if (hasText(args.folderPath)) {
    items = filterByFolderPath(items, args.folderPath);
  }
  return items;
}

/**
 * 带 partition 时写入图书馆文档（创建或更新，服务端 PermissionChecker 校验）。
 * 支持 folderPath 自动解析目标文件夹；不带 partition 时走版本草稿接口。
 */
export async function writeDoc(api: AxiosInstance, args: WriteDocArgs) {
  if (!args.projectId) throw new Error('缺少项目组 ID');
  if (!args.title || !String(args.title).trim()) throw new Error('缺少标题');
  const content = args.content ?? args.body;
  const partition = args.partition == null || String(args.partition).trim() === ''
    ? ''
    : String(args.partition).trim();

  const parent: Record<string, string> = {};
  if (hasText(args.folderPath) && !hasText(args.parentId)) {
    const normalizedPath = normalizePathString(args.folderPath);
    if (normalizedPath === '全局') {
      parent.parentType = 'global';
    } else {
      const folder = await resolveFolderByPath(api, args.projectId, normalizedPath);
      parent.parentType = 'folder';
      parent.parentId = folder.id;
    }
  } else {
    if (hasText(args.parentType)) parent.parentType = String(args.parentType);
    if (hasText(args.parentId)) parent.parentId = String(args.parentId);
  }
  if (hasText(args.stage) && partition) parent.stage = String(args.stage);

  if (partition) {
    if (content == null || content === '') throw new Error('缺少文档内容');
    if (args.documentId) {
      const updated = await api.put(`/api/documents/${args.documentId}`, {
        title: args.title,
        content,
        partition,
        metadata: args.metadata,
        ...parent
      });
      return { source: 'library' as const, document: updated.data?.data };
    }
    const created = await api.post('/api/documents', {
      projectId: args.projectId,
      title: args.title,
      content,
      partition,
      metadata: args.metadata,
      ...parent
    });
    return { source: 'library' as const, document: created.data?.data };
  }

  const response = await api.post('/api/docs', {
    projectId: args.projectId,
    title: args.title,
    body: content,
    summary: args.summary,
    requirementId: args.requirementId,
    stage: args.stage,
    documentId: args.documentId
  });
  return { source: 'versioned' as const, document: response.data?.data };
}

export const searchDocsTool = {
  name: 'search_docs',
  description:
    '按当前账号权限搜索或列出项目文档（默认轻量化只返回 id、title、path、folderId、charCount、updatedAt 与命中片段，不返回全文；正文请用 read_doc 按需读取）。支持 folderPath 过滤与分页。',
  inputProperties: {
    projectId: { type: 'string', description: '项目组 ID' },
    query: { type: 'string', description: '搜索关键词；省略或为空则列出可见材料与文件夹' },
    partition: {
      type: 'string',
      enum: ['personal', 'shared', 'collaborative'],
      description: '仅搜索图书馆的指定分区；省略则同时覆盖版本文档与图书馆文档'
    },
    folderPath: { type: 'string', description: '可选：按完整目录路径过滤（如 前端/2026-12-28）' },
    includeContent: { type: 'boolean', description: '是否附带截断正文（默认 false，推荐保持 false 并用 read_doc 按需读取）' },
    limit: { type: 'number', description: '每类结果返回上限（默认 50，最大 200）' },
    offset: { type: 'number', description: '分页偏移量（默认 0）' }
  },
  required: ['projectId'] as string[]
};

export const readDocTool = {
  name: 'read_doc',
  description:
    '按需读取单篇文档内容（支持 documentId 或 projectId + path）。支持 offset/limit、startLine/endLine、section 标题定位与分页；HTML 文档默认提取纯文本（去除 script/style/标签），传 raw=true 可读原始源码；无法读取正文时会返回明确 warning 提示，不静默只回元数据。只读操作，不会标记任务领取。',
  inputProperties: {
    documentId: { type: 'string', description: '文档 ID（与 projectId+path 二选一）' },
    path: { type: 'string', description: '文档完整路径（如 前端/2026-12-28/说明.md），需配合 projectId 使用' },
    version: { type: 'number', description: '可选版本号，仅版本文档有效' },
    projectId: { type: 'string', description: '项目组 ID（按 path 读取或区分文件夹 ID 时传入）' },
    offset: { type: 'number', description: '字符偏移量（默认 0），用于翻页续读' },
    limit: { type: 'number', description: '本次最多返回的字符数（默认 20000，最大 100000）' },
    maxChars: { type: 'number', description: 'limit 的别名' },
    startLine: { type: 'number', description: '起始行号（从 1 开始）' },
    endLine: { type: 'number', description: '结束行号（含）' },
    section: { type: 'string', description: '按 Markdown 标题关键词定位读取对应章节' },
    mode: { type: 'string', enum: ['auto', 'text', 'raw'], description: 'HTML 读取模式：auto/text=去标签纯文本（默认），raw=原始源码' },
    raw: { type: 'boolean', description: 'true 时返回 HTML 原始源码（等同 mode="raw"）' }
  },
  required: [] as string[]
};

export const writeDocTool = {
  name: 'write_doc',
  description:
    '写入 Markdown 文本类文档（上传本地文件与设置 MIME 请用 upload_file）。带 partition 时写图书馆文档（支持 folderPath 按路径定位目录，或 parentType/parentId）；不带 partition 时写版本化草稿。',
  inputProperties: {
    useRoleFolder: { type: 'boolean', description: '默认 true：未指定位置时放进与自己工作角色同名的目录；false 则放项目组根目录' },
    projectId: { type: 'string', description: '项目组 ID' },
    title: { type: 'string', description: '文档标题' },
    content: { type: 'string', description: 'Markdown 正文（写入 kind=text；不是 upload_file 的 mimeType）' },
    partition: {
      type: 'string',
      enum: ['personal', 'shared', 'collaborative'],
      description: '图书馆分区；省略则写版本草稿'
    },
    documentId: { type: 'string', description: '更新已有文档时传入' },
    metadata: { type: 'object', description: '图书馆文档元数据' },
    summary: { type: 'string', description: '版本草稿摘要' },
    requirementId: { type: 'string', description: '版本草稿所属需求' },
    stage: { type: 'string', description: '版本草稿所属阶段；图书馆文档在 parentType=stage 时也表示阶段名' },
    parentType: {
      type: 'string',
      enum: ['project', 'global', 'requirement', 'stage', 'folder'],
      description: '图书馆文档父级类型。global=全局文档，project=与项目组并列的根，folder=指定文件夹'
    },
    parentId: { type: 'string', description: '父级 ID。父级为文件夹、需求或阶段时需要' },
    folderPath: { type: 'string', description: '可选：按完整目录路径定位目标文件夹（如 前端/2026-12-28），替代手查 parentId' }
  },
  required: ['projectId', 'title'] as string[]
};

export const listGlobalDocsTool = {
  name: 'list_global_docs',
  description:
    '列出项目组的全局文档（默认轻量化只返回元数据与摘要）：包含版本文档（scope=global）以及图书馆 parentType=global 的材料。',
  inputProperties: {
    projectId: { type: 'string', description: '项目组 ID' },
    includeContent: { type: 'boolean', description: '是否附带截断正文（默认 false）' }
  },
  required: ['projectId'] as string[]
};
