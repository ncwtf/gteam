import { contentDisposition, normalizeMime, readStoredFile } from './files';

export async function sendDocumentContent(res: any, row: any) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private');
  if ((row.kind ?? 'text') === 'file') {
    const bytes = row.storage_path ? await readStoredFile(row.storage_path) : null;
    if (!bytes) return res.status(404).json({ success: false, error: '文件内容不存在' });
    res.setHeader('Content-Type', normalizeMime(row.mime_type));
    res.setHeader('Content-Disposition', contentDisposition(row.file_name || 'file', 'inline'));
    res.setHeader('Content-Length', String(bytes.length));
    return res.end(bytes);
  }
  const body = Buffer.from(String(row.content ?? ''), 'utf8');
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', contentDisposition(`${row.title || 'document'}.txt`, 'inline'));
  res.setHeader('Content-Length', String(body.length));
  return res.end(body);
}
