import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import csharp from 'highlight.js/lib/languages/csharp';
import css from 'highlight.js/lib/languages/css';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import go from 'highlight.js/lib/languages/go';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import kotlin from 'highlight.js/lib/languages/kotlin';
import less from 'highlight.js/lib/languages/less';
import lua from 'highlight.js/lib/languages/lua';
import markdown from 'highlight.js/lib/languages/markdown';
import php from 'highlight.js/lib/languages/php';
import plaintext from 'highlight.js/lib/languages/plaintext';
import python from 'highlight.js/lib/languages/python';
import ruby from 'highlight.js/lib/languages/ruby';
import rust from 'highlight.js/lib/languages/rust';
import scss from 'highlight.js/lib/languages/scss';
import sql from 'highlight.js/lib/languages/sql';
import swift from 'highlight.js/lib/languages/swift';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import { fileExtension } from './storedPreview';

let registered = false;

function ensureRegistered() {
  if (registered) return;
  hljs.registerLanguage('bash', bash);
  hljs.registerLanguage('c', c);
  hljs.registerLanguage('cpp', cpp);
  hljs.registerLanguage('csharp', csharp);
  hljs.registerLanguage('css', css);
  hljs.registerLanguage('dockerfile', dockerfile);
  hljs.registerLanguage('go', go);
  hljs.registerLanguage('ini', ini);
  hljs.registerLanguage('java', java);
  hljs.registerLanguage('javascript', javascript);
  hljs.registerLanguage('json', json);
  hljs.registerLanguage('kotlin', kotlin);
  hljs.registerLanguage('less', less);
  hljs.registerLanguage('lua', lua);
  hljs.registerLanguage('markdown', markdown);
  hljs.registerLanguage('php', php);
  hljs.registerLanguage('plaintext', plaintext);
  hljs.registerLanguage('python', python);
  hljs.registerLanguage('ruby', ruby);
  hljs.registerLanguage('rust', rust);
  hljs.registerLanguage('scss', scss);
  hljs.registerLanguage('sql', sql);
  hljs.registerLanguage('swift', swift);
  hljs.registerLanguage('typescript', typescript);
  hljs.registerLanguage('xml', xml);
  hljs.registerLanguage('yaml', yaml);
  registered = true;
}

const EXT_LANG: Record<string, string> = {
  html: 'xml',
  htm: 'xml',
  xhtml: 'xml',
  xml: 'xml',
  svg: 'xml',
  md: 'markdown',
  markdown: 'markdown',
  mdown: 'markdown',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  json: 'json',
  css: 'css',
  scss: 'scss',
  less: 'less',
  py: 'python',
  rs: 'rust',
  go: 'go',
  java: 'java',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  hpp: 'cpp',
  cc: 'cpp',
  cs: 'csharp',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  sql: 'sql',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  vue: 'xml',
  svelte: 'xml',
  kt: 'kotlin',
  kts: 'kotlin',
  swift: 'swift',
  rb: 'ruby',
  php: 'php',
  lua: 'lua',
  ps1: 'bash',
  dockerfile: 'dockerfile'
};

export function sourceLanguage(name?: string | null, mimeType?: string | null): string {
  const lower = (name || '').replace(/\\/g, '/').split('/').pop()?.toLowerCase() || '';
  if (lower === 'makefile' || lower === 'dockerfile') return lower === 'makefile' ? 'bash' : 'dockerfile';
  const ext = fileExtension(lower);
  if (ext && EXT_LANG[ext]) return EXT_LANG[ext];
  const mime = (mimeType || '').toLowerCase();
  if (mime === 'text/html' || mime === 'application/xml' || mime === 'text/xml') return 'xml';
  if (mime === 'text/markdown' || mime === 'text/x-markdown') return 'markdown';
  if (mime === 'application/json' || mime === 'text/json') return 'json';
  if (mime === 'text/css') return 'css';
  if (mime === 'text/javascript' || mime === 'application/javascript') return 'javascript';
  if (mime === 'text/x-python') return 'python';
  if (mime === 'text/yaml' || mime === 'application/x-yaml') return 'yaml';
  return 'plaintext';
}

export function canToggleRenderedPreview(kind: string): boolean {
  return kind === 'html' || kind === 'markdown';
}

/** 返回已转义并带高亮标记的 HTML，可安全放进 pre/code。 */
export function highlightSource(code: string, language?: string | null): { html: string; language: string } {
  ensureRegistered();
  const lang = language && hljs.getLanguage(language) ? language : 'plaintext';
  try {
    return { html: hljs.highlight(code, { language: lang, ignoreIllegals: true }).value, language: lang };
  } catch {
    return { html: hljs.highlight(code, { language: 'plaintext', ignoreIllegals: true }).value, language: 'plaintext' };
  }
}
