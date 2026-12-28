import type { AppNotification, Document, Issue, VersionedDocument } from '@gteam/shared';
import { messageAuthorLabel } from '../../lib/normalize';
import type { FileItem, Location } from './types';
import { detectFormat, getDocumentPath } from './utils';

export function buildAIPromptForFile(location: Location, file: FileItem): string {
  const path = getDocumentPath(location, file.name);
  let content = `文档路径: 「${path}」\n\n`;

  if (file.itemType === 'completed') {
    const doc = file.data as VersionedDocument;
    const body = doc.version?.body || '';
    const format = detectFormat(doc.title, body);
    content += `如何阅读本文档: 已完成文档，格式为 ${format === 'markdown' ? 'Markdown' : format === 'text' ? '纯文本' : format}\n`;
    if (doc.role) content += `角色: ${doc.role}\n`;
    if (doc.stage) content += `阶段: ${doc.stage}\n`;
    if (doc.version) {
      content += `版本: ${doc.version.version}\n`;
      if (doc.version.summary) content += `摘要: ${doc.version.summary}\n`;
      content += `\n正文:\n${body}`;
    }
  } else if (file.itemType === 'draft') {
    const doc = file.data as VersionedDocument;
    const body = doc.draft?.body || '';
    const format = detectFormat(doc.title, body);
    content += `如何阅读本文档: 草稿（未发布），格式为 ${format === 'markdown' ? 'Markdown' : format === 'text' ? '纯文本' : format}\n`;
    if (doc.role) content += `角色: ${doc.role}\n`;
    if (doc.stage) content += `阶段: ${doc.stage}\n`;
    if (doc.draft) {
      content += `草稿版本: ${doc.draft.version}\n`;
      if (doc.draft.summary) content += `摘要: ${doc.draft.summary}\n`;
      content += `\n正文:\n${body}`;
    }
  } else if (file.itemType === 'issue') {
    const issue = file.data as Issue;
    content += `如何阅读本文档: 问题，纯文本格式\n`;
    content += `优先级: ${issue.priority}\n`;
    content += `状态: ${issue.status}\n`;
    content += `\n描述:\n${issue.description}`;
  } else if (file.itemType === 'message') {
    const msg = file.data as AppNotification & { payload?: { authorName?: string | null; authorRole?: string | null; kind?: string; summary?: string } };
    const authorName = msg.authorName || msg.payload?.authorName;
    const authorRole = msg.authorRole || msg.payload?.authorRole;
    const kind = msg.kind || msg.payload?.kind;
    const summary = msg.summary || msg.payload?.summary || '';
    content += `如何阅读本文档: ${kind === 'publish' ? '发布' : '提醒'}消息，纯文本格式\n`;
    content += `作者: ${messageAuthorLabel(authorName, authorRole)}\n`;
    content += `\n内容:\n${summary}`;
  } else if (file.itemType === 'library') {
    const doc = file.data as Document;
    if (doc.kind === 'file') {
      content += `如何阅读本文档: 文件 ${doc.fileName || doc.title}，请下载原始内容\n`;
    } else {
      content += `如何阅读本文档: Markdown\n\n正文:\n${doc.content}`;
    }
  }

  return content;
}

export function extractPlainTextForFile(file: FileItem): string {
  if (file.itemType === 'draft') {
    return (file.data as VersionedDocument).draft?.body || '';
  }
  if (file.itemType === 'completed') {
    return (file.data as VersionedDocument).version?.body || '';
  }
  if (file.itemType === 'issue') {
    return (file.data as Issue).description || '';
  }
  if (file.itemType === 'message') {
    return (file.data as AppNotification).summary || '';
  }
  if (file.itemType === 'library') {
    const doc = file.data as Document;
    return doc.kind === 'file' ? '' : (doc.content || '');
  }
  return '';
}
