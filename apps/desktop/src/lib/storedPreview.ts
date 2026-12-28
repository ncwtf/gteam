export type StoredPreviewKind =
  | 'image'
  | 'video'
  | 'pdf'
  | 'text'
  | 'markdown'
  | 'html'
  | 'office'
  | 'archive'
  | 'download';

export function fileExtension(name: string): string {
  const base = name.replace(/\\/g, '/').split('/').pop() || '';
  const idx = base.lastIndexOf('.');
  if (idx <= 0) return '';
  return base.slice(idx + 1).toLowerCase();
}

export function storedPreviewKind(input: { fileName?: string | null; title?: string | null; mimeType?: string | null }): StoredPreviewKind {
  const name = (input.fileName || input.title || '').toLowerCase();
  const ext = fileExtension(name);
  const mime = (input.mimeType || '').toLowerCase();
  if (mime.startsWith('image/') || ['jpg', 'jpeg', 'png', 'gif', 'svg', 'webp', 'bmp', 'ico'].includes(ext)) return 'image';
  if (mime.startsWith('video/') || ['mp4', 'mov', 'webm', 'm4v', 'avi', 'mkv'].includes(ext)) return 'video';
  if (mime === 'application/pdf' || ext === 'pdf') return 'pdf';
  if (
    ['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'].includes(ext) ||
    mime.includes('officedocument') ||
    mime === 'application/msword' ||
    mime === 'application/vnd.ms-excel' ||
    mime === 'application/vnd.ms-powerpoint'
  ) return 'office';
  if (mime === 'text/html' || ['html', 'htm', 'xhtml'].includes(ext)) return 'html';
  if (mime === 'text/markdown' || mime === 'text/x-markdown' || ['md', 'markdown', 'mdown'].includes(ext)) return 'markdown';
  if (
    mime === 'application/zip' ||
    mime === 'application/x-zip-compressed' ||
    ['zip', '7z', 'rar', 'tar', 'tgz', 'gz', 'bz2', 'xz'].includes(ext)
  ) return 'archive';
  if (mime.startsWith('text/') || ['txt', 'csv', 'json', 'log', 'yaml', 'yml', 'xml', 'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'css', 'scss', 'less', 'py', 'rs', 'go', 'java', 'c', 'h', 'cpp', 'hpp', 'cc', 'cs', 'sh', 'bash', 'zsh', 'sql', 'toml', 'ini', 'vue', 'svelte', 'kt', 'kts', 'swift', 'rb', 'php', 'lua', 'r', 'ps1', 'dockerfile'].includes(ext) || name === 'makefile' || name === 'dockerfile') return 'text';
  return 'download';
}

export function canOpenPreviewWindow(kind: StoredPreviewKind): boolean {
  return kind === 'image' || kind === 'video' || kind === 'pdf' || kind === 'text' || kind === 'markdown' || kind === 'html';
}

export function isZipArchiveName(name: string): boolean {
  return fileExtension(name) === 'zip';
}

export function unsupportedArchiveLabel(name: string): string | null {
  const ext = fileExtension(name);
  if (!ext || ext === 'zip') return null;
  if (['7z', 'rar', 'tar', 'tgz', 'gz', 'bz2', 'xz'].includes(ext)) {
    return '这包只支持在应用内解压 zip。7z / rar 等格式请先在本地解压后再上传。';
  }
  return null;
}
