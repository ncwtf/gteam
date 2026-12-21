import { useEffect, useState } from 'react';
import {
  Document,
  Issue,
  StageTodo,
  TeamConnection,
  VersionedDocument,
  AppNotification
} from '@gteam/shared';
import { createApiClient } from '../store';
import { getApiErrorMessage } from '../lib/apiError';
import { messageAuthorLabel } from '../lib/normalize';
import { payloadFromSibling, previewSiblingsFromFolderItems, type PreviewSibling } from '../lib/previewNav';
import { openPreviewWindow } from '../lib/previewWindow';
import { htmlPreviewDocument } from '../lib/sanitizeHtml';
import { canOpenPreviewWindow, storedPreviewKind } from '../lib/storedPreview';
import { sourceLanguage } from '../lib/syntaxHighlight';
import ContextMenu from './ContextMenu';
import {
  linkContextFromDoc,
  linkContextFromLibraryDoc,
  linkContextFromVersionedDoc,
  matchByMarkdownLink,
  shouldResolveOutsideCurrentFolder
} from '../lib/markdownLinkResolve';
import {
  basenamePath,
  resolveMarkdownLinkPath
} from '../lib/simpleMarkdown';
import SimpleMarkdown from './SimpleMarkdown';
import SourceCodeView from './SourceCodeView';
import StoredFilePreview from './StoredFilePreview';

interface FileItem {
  id: string;
  name: string;
  kind: string;
  modified: string;
  author: string;
  data: VersionedDocument | Issue | AppNotification | any;
  itemType: 'completed' | 'draft' | 'issue' | 'message' | 'folder' | 'library';
  /** 相对当前目录的路径；缺省时按 name/fileName 的 basename 视为同目录 */
  relativePath?: string;
}

interface DocumentPreviewProps {
  file: FileItem;
  connection: TeamConnection;
  todos: StageTodo[];
  canPublish?: boolean;
  onCopyAIPrompt: () => void;
  onReload: () => void;
  onLibraryTextSaved?: (saved: unknown) => void;
  onRename?: () => void;
  onDelete?: () => void;
  onCopyContent?: () => void;
  onExtract?: () => void;
  folderFiles?: FileItem[];
  /** 预览内点击其它 .md 链接时，切到同目录文件 */
  onOpenSiblingFile?: (file: FileItem) => void;
  /**
   * 同目录列表匹配不到时调用（含 ../、子目录；多级 ../ 规范化后也可能无斜杠）。
   * 返回 true 表示已处理。
   */
  onResolveMarkdownPath?: (
    resolvedPath: string,
    hash: string | null,
    opts?: { newWindow?: boolean }
  ) => boolean | void | Promise<boolean | void>;
  /** 外部导航后带入的锚点（跨目录打开） */
  externalDocHash?: string | null;
  onExternalDocHashApplied?: () => void;
}

function sourceLabel(todo: StageTodo) {
  const replaced = todo.sourceStatus === 'superseded' ? ' · 已被替换' : '';
  const summary = todo.sourceSummary ? ` · ${todo.sourceSummary}` : '';
  return `《${todo.sourceDocumentTitle}》版本 ${todo.sourceVersion}${replaced}${summary}`;
}

function detectFormat(title: string, content: string): 'markdown' | 'html' | 'text' | 'image' | 'office' {
  const ext = title.split('.').pop()?.toLowerCase();
  
  if (['jpg', 'jpeg', 'png', 'gif', 'svg', 'webp'].includes(ext || '')) {
    return 'image';
  }
  
  if (['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'].includes(ext || '')) {
    return 'office';
  }

  if (['html', 'htm', 'xhtml'].includes(ext || '')) {
    return 'html';
  }
  
  if (ext === 'md' || ext === 'markdown' || content.includes('# ') || content.includes('## ')) {
    return 'markdown';
  }
  
  return 'text';
}



function fileRelativePath(item: FileItem): string {
  if (item.relativePath) return item.relativePath.replace(/\\/g, '/');
  const data: any = item.data || {};
  const raw = item.name || data.fileName || data.title || '';
  return basenamePath(String(raw));
}

function matchFolderMarkdownFile(
  files: FileItem[],
  linkPath: string,
  currentFilePath: string
): FileItem | null {
  const candidates = files
    .filter((item) => item.itemType !== 'folder')
    .map((item) => ({ item, path: fileRelativePath(item) }));
  return matchByMarkdownLink(candidates, currentFilePath, linkPath);
}

async function openTextPreviewWindow(
  id: string,
  title: string,
  kind: string,
  text: string,
  connection: TeamConnection,
  siblings: PreviewSibling[] = [],
  initialHash?: string | null,
  extra?: Pick<PreviewSibling, 'relativePath' | 'linkContext' | 'fileName' | 'itemType'>
) {
  const current: PreviewSibling = {
    id,
    title,
    kind,
    connectionId: connection.id,
    text,
    fileName: extra?.fileName || title,
    itemType: extra?.itemType || 'text',
    relativePath: extra?.relativePath || basenamePath(extra?.fileName || title),
    linkContext: extra?.linkContext
  };
  const list = siblings.some((item) => item.id === id)
    ? siblings
    : [current, ...siblings];
  await openPreviewWindow(id, {
    ...payloadFromSibling(
      list.find((item) => item.id === id) || current,
      list
    ),
    initialHash: initialHash || undefined
  });
}

function fileTextBody(data: any): string {
  if (!data) return '';
  if (typeof data.content === 'string') return data.content;
  if (typeof data.version?.body === 'string') return data.version.body;
  if (typeof data.draft?.body === 'string') return data.draft.body;
  return '';
}

function RenderedOrSource({
  format,
  content,
  title,
  showSource,
  onToggle,
  onDocLink,
  initialHash,
  onInitialHashApplied
}: {
  format: 'markdown' | 'html' | 'text' | 'image' | 'office';
  content: string;
  title: string;
  showSource: boolean;
  onToggle: () => void;
  onDocLink?: (target: { path: string; hash: string | null }, opts?: { newWindow?: boolean }) => void;
  initialHash?: string | null;
  onInitialHashApplied?: () => void;
}) {
  const canToggle = format === 'markdown' || format === 'html';
  return (
    <div className="preview-section">
      <div className="preview-label">
        正文
        {canToggle && (
          <button
            type="button"
            className="btn-link btn-sm"
            onClick={onToggle}
            style={{ marginLeft: 8 }}
          >
            {showSource ? '显示渲染' : '显示源码'}
          </button>
        )}
      </div>
      {format === 'html' && !showSource ? (
        <iframe className="preview-html" title={title} sandbox="" referrerPolicy="no-referrer" srcDoc={htmlPreviewDocument(content)} />
      ) : format === 'markdown' && !showSource ? (
        <div className="preview-markdown">
          <SimpleMarkdown
            onDocLink={onDocLink}
            initialHash={initialHash}
            onInitialHashApplied={onInitialHashApplied}
          >
            {content || ''}
          </SimpleMarkdown>
        </div>
      ) : (
        <SourceCodeView code={content || ''} language={sourceLanguage(title)} />
      )}
    </div>
  );
}

function DocumentPreview({ file, connection, todos, canPublish = false, onCopyAIPrompt, onReload, onLibraryTextSaved, onRename, onDelete, onCopyContent, onExtract, folderFiles = [], onOpenSiblingFile, onResolveMarkdownPath, externalDocHash = null, onExternalDocHashApplied }: DocumentPreviewProps) {
  const previewSiblings = previewSiblingsFromFolderItems(folderFiles, connection.id);
  const [pendingDocHash, setPendingDocHash] = useState<{ fileId: string; hash: string } | null>(null);
  const currentFilePath = fileRelativePath(file);
  const openSiblingInNewWindow = (next: FileItem, hash?: string | null) => {
    const data: any = next.data || {};
    const docId = typeof data.id === 'string' ? data.id : null;
    const body = fileTextBody(data);
    // 已有内联正文（草稿/完成版/图书馆文本）直接开文本窗，并带上锚点
    if (body) {
      const dataParent = next.data || {};
      void openTextPreviewWindow(
        next.id,
        next.name,
        detectFormat(next.name, body),
        body,
        connection,
        previewSiblings,
        hash,
        {
          fileName: data.fileName || next.name,
          itemType: next.itemType,
          relativePath: fileRelativePath(next),
          linkContext: linkContextFromDoc(dataParent)
        }
      );
      return;
    }

    const sibling = previewSiblings.find(
      (item) => item.id === next.id || item.id === docId || item.documentId === docId
    ) || null;

    // 图书馆二进制 MD：列表里通常没有 body，走 documentId 让新窗口拉取 content
    const openByDocumentId = (target: PreviewSibling) => {
      void openPreviewWindow(target.id, {
        ...payloadFromSibling(target, previewSiblings.some((item) => item.id === target.id)
          ? previewSiblings
          : [target, ...previewSiblings]),
        initialHash: hash || undefined
      }).catch(() => {});
    };

    if (sibling?.documentId) {
      openByDocumentId({
        ...sibling,
        relativePath: sibling.relativePath || fileRelativePath(next),
        linkContext: sibling.linkContext || linkContextFromLibraryDoc(data)
      });
      return;
    }

    if (next.itemType === 'library' && docId) {
      const kind = storedPreviewKind({
        fileName: data.fileName,
        title: data.title || next.name,
        mimeType: data.mimeType
      });
      if (!canOpenPreviewWindow(kind)) return;
      openByDocumentId({
        id: docId,
        title: data.fileName || data.title || next.name,
        kind,
        connectionId: connection.id,
        documentId: docId,
        fileName: data.fileName || next.name,
        mimeType: data.mimeType ?? null,
        size: typeof data.size === 'number' ? data.size : null,
        itemType: 'library',
        relativePath: fileRelativePath(next),
        linkContext: linkContextFromLibraryDoc(data)
      });
    }
  };
  const handleDocLink = (target: { path: string; hash: string | null }, opts?: { newWindow?: boolean }) => {
    const next = matchFolderMarkdownFile(folderFiles, target.path, currentFilePath);
    if (!next) {
      // 多级 ../ 规范化后可能不再含 /，仍需交给位置上溯（勿只靠 basename 同目录）
      if (onResolveMarkdownPath && shouldResolveOutsideCurrentFolder(currentFilePath, target.path)) {
        const resolved = resolveMarkdownLinkPath(basenamePath(currentFilePath), target.path);
        void onResolveMarkdownPath(resolved, target.hash, opts);
      }
      return;
    }
    if (opts?.newWindow || !onOpenSiblingFile) {
      // Ctrl/Cmd/中键，或没有同预览切换回调时：新窗口打开
      openSiblingInNewWindow(next, target.hash);
      return;
    }
    if (target.hash) {
      setPendingDocHash({ fileId: next.id, hash: target.hash });
    } else {
      setPendingDocHash(null);
    }
    onOpenSiblingFile(next);
  };
  const initialHash =
    (pendingDocHash?.fileId === file.id ? pendingDocHash.hash : null)
    || (externalDocHash || null);
  const clearPendingHash = () => {
    setPendingDocHash((current) => (current?.fileId === file.id ? null : current));
    if (externalDocHash) onExternalDocHashApplied?.();
  };
  const [editing, setEditing] = useState(false);
  const [editTitle, setEditTitle] = useState('');
  const [editContent, setEditContent] = useState('');
  const [editSummary, setEditSummary] = useState('');
  const [editUnverified, setEditUnverified] = useState('');
  const [editNeedsConfirmation, setEditNeedsConfirmation] = useState('');
  const [saving, setSaving] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [error, setError] = useState('');
  const [showMarkdownSource, setShowMarkdownSource] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    setEditing(false);
    setError('');
    setPendingDocHash((current) => (current && current.fileId !== file.id ? null : current));
  }, [file.id]);
  
  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    setContextMenu({ x: e.clientX, y: e.clientY });
  };
  
  const getContextMenuItems = () => {
    const items = [];
    
    if (onCopyContent) {
      items.push({
        label: '复制内容',
        onClick: () => {
          onCopyContent();
          setContextMenu(null);
        }
      });
    }
    
    items.push({
      label: '复制 AI 提示词',
      onClick: () => {
        onCopyAIPrompt();
        setContextMenu(null);
      }
    });
    
    // Note: Publish action is omitted from context menu since it's already
    // prominently displayed as a button in the preview UI
    
    if ((file.itemType === 'draft' || file.itemType === 'completed' || file.itemType === 'library') && onRename) {
      items.push({
        label: '重命名',
        onClick: () => {
          onRename();
          setContextMenu(null);
        }
      });
    }
    
    if ((file.itemType === 'draft' || file.itemType === 'completed' || file.itemType === 'library') && onDelete) {
      items.push({
        label: '删除',
        onClick: () => {
          onDelete();
          setContextMenu(null);
        }
      });
    }
    
    return items;
  };

  if (file.itemType === 'issue') {
    const issue = file.data as Issue;
    return (
      <div className="document-preview-content" onContextMenu={handleContextMenu}>
        <div className="preview-header">
          <h3 className="preview-title">{issue.title}</h3>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onCopyAIPrompt}>
            复制 AI 提示词
          </button>
        </div>
        <div className="preview-section">
          <div className="preview-label">类型</div>
          <div className="preview-value">问题</div>
        </div>
        <div className="preview-section">
          <div className="preview-label">优先级</div>
          <div className="preview-value">{issue.priority}</div>
        </div>
        <div className="preview-section">
          <div className="preview-label">状态</div>
          <div className="preview-value">{issue.status}</div>
        </div>
        <div className="preview-section">
          <div className="preview-label">描述</div>
          <div className="preview-value preview-body">{issue.description}</div>
        </div>
        {contextMenu && (
          <ContextMenu
            x={contextMenu.x}
            y={contextMenu.y}
            onClose={() => setContextMenu(null)}
            items={getContextMenuItems()}
          />
        )}
      </div>
    );
  }

  if (file.itemType === 'message') {
    const msg = file.data as AppNotification & { payload?: { authorName?: string | null; authorRole?: string | null; summary?: string; kind?: string; requirementTitle?: string | null } };
    const authorName = msg.authorName || msg.payload?.authorName;
    const authorRole = msg.authorRole || msg.payload?.authorRole;
    const summary = msg.summary || msg.payload?.summary || file.name;
    const kind = msg.kind || msg.payload?.kind;
    const requirementTitle = msg.requirementTitle || msg.payload?.requirementTitle;
    return (
      <div className="document-preview-content" onContextMenu={handleContextMenu}>
        <div className="preview-header">
          <h3 className="preview-title">{summary}</h3>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onCopyAIPrompt}>
            复制 AI 提示词
          </button>
        </div>
        <div className="preview-section">
          <div className="preview-label">类型</div>
          <div className="preview-value">{kind === 'publish' ? '发布' : '提醒'}</div>
        </div>
        <div className="preview-section">
          <div className="preview-label">作者</div>
          <div className="preview-value">{messageAuthorLabel(authorName, authorRole)}</div>
        </div>
        {requirementTitle && (
          <div className="preview-section">
            <div className="preview-label">需求</div>
            <div className="preview-value">{requirementTitle}</div>
          </div>
        )}
        {contextMenu && (
          <ContextMenu
            x={contextMenu.x}
            y={contextMenu.y}
            onClose={() => setContextMenu(null)}
            items={getContextMenuItems()}
          />
        )}
      </div>
    );
  }

  if (file.itemType === 'draft') {
    const doc = file.data as VersionedDocument;
    const draft = doc.draft;
    
    if (!draft) return null;
    
    const content = draft.body || '';
    const format = detectFormat(doc.title, content);
    
    const handleSave = async () => {
      setSaving(true);
      setError('');
      try {
        const api = createApiClient(connection);
        const response = await api.patch(`/api/docs/${doc.id}`, {
          title: doc.title,
          summary: editSummary,
          body: editContent,
          unverified: editUnverified,
          needsConfirmation: editNeedsConfirmation
        });
        if (response.data?.success === false) throw new Error(response.data.error || '保存失败');
        setEditing(false);
        onReload();
      } catch (err) {
        setError(getApiErrorMessage(err, '保存失败'));
      } finally {
        setSaving(false);
      }
    };
    
    const handlePublish = async () => {
      setPublishing(true);
      setError('');
      try {
        const api = createApiClient(connection);
        // Save first
        await api.patch(`/api/docs/${doc.id}`, {
          title: doc.title,
          summary: editSummary,
          body: editContent,
          unverified: editUnverified,
          needsConfirmation: editNeedsConfirmation
        });
        // Then publish
        const response = await api.post(`/api/docs/${doc.id}/publish`, {
          summary: editSummary,
          body: editContent,
          unverified: editUnverified,
          needsConfirmation: editNeedsConfirmation
        });
        if (response.data?.success === false) throw new Error(response.data.error || '发布失败');
        setEditing(false);
        onReload();
      } catch (err) {
        setError(getApiErrorMessage(err, '发布失败'));
      } finally {
        setPublishing(false);
      }
    };
    
    return (
      <div className="document-preview-content" onContextMenu={handleContextMenu}>
        <div className="preview-header">
          <h3 className="preview-title">{doc.title}</h3>
          <div className="preview-header-actions">
            <button type="button" className="btn btn-secondary btn-sm" onClick={onCopyAIPrompt}>
              复制 AI 提示词
            </button>
            {!editing && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  void openTextPreviewWindow(doc.id, doc.title, format, content, connection, previewSiblings, null, {
                    fileName: doc.title,
                    itemType: 'draft',
                    relativePath: fileRelativePath(file),
                    linkContext: linkContextFromVersionedDoc(doc)
                  }).catch((err) => {
                    setError(err instanceof Error ? err.message : '无法打开预览窗口');
                  });
                }}
              >
                在新窗口打开
              </button>
            )}
            {!editing && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setEditing(true);
                  setEditContent(content);
                  setEditSummary(draft.summary || '');
                  setEditUnverified(draft.unverified || '');
                  setEditNeedsConfirmation(draft.needsConfirmation || '');
                }}
              >
                编辑
              </button>
            )}
            {editing && (
              <>
                <button type="button" className="btn btn-sm" onClick={() => void handleSave()} disabled={saving || publishing}>
                  {saving ? '保存中...' : '保存草稿'}
                </button>
                {canPublish && (
                  <button type="button" className="btn btn-sm" onClick={() => void handlePublish()} disabled={saving || publishing}>
                    {publishing ? '发布中...' : '发布为已完成'}
                  </button>
                )}
                {!canPublish && editing && (
                  <div style={{ fontSize: '12px', color: 'var(--text-secondary)', padding: '6px 12px' }}>
                    只有作者或项目组管理员可以发布
                  </div>
                )}
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditing(false)} disabled={saving || publishing}>
                  取消
                </button>
              </>
            )}
          </div>
        </div>
        
        {error && <div className="error">{error}</div>}
        
        <div className="preview-section">
          <div className="preview-label">版本</div>
          <div className="preview-value">草稿第 {draft.version} 版 · 未发布</div>
        </div>
        
        {doc.stage && (
          <div className="preview-section">
            <div className="preview-label">阶段</div>
            <div className="preview-value">{doc.stage}</div>
          </div>
        )}
        
        {draft.summary && !editing && (
          <div className="preview-section">
            <div className="preview-label">摘要</div>
            <div className="preview-value">{draft.summary}</div>
          </div>
        )}
        
        {draft.unverified && !editing && (
          <div className="preview-section">
            <div className="preview-label">没验证什么</div>
            <div className="preview-value">{draft.unverified}</div>
          </div>
        )}
        
        {draft.needsConfirmation && !editing && (
          <div className="preview-section">
            <div className="preview-label">需要确认的点</div>
            <div className="preview-value">{draft.needsConfirmation}</div>
          </div>
        )}
        
        {editing && (
          <>
            <div className="preview-section">
              <div className="preview-label">摘要</div>
              <textarea
                className="preview-editor-small"
                value={editSummary}
                onChange={(e) => setEditSummary(e.target.value)}
                rows={2}
                placeholder="这个版本做了什么..."
              />
            </div>
            <div className="preview-section">
              <div className="preview-label">没验证什么</div>
              <textarea
                className="preview-editor-small"
                value={editUnverified}
                onChange={(e) => setEditUnverified(e.target.value)}
                rows={2}
                placeholder="这个版本还没有验证的内容..."
              />
            </div>
            <div className="preview-section">
              <div className="preview-label">需要确认的点</div>
              <textarea
                className="preview-editor-small"
                value={editNeedsConfirmation}
                onChange={(e) => setEditNeedsConfirmation(e.target.value)}
                rows={2}
                placeholder="需要确认的问题或决策..."
              />
            </div>
            <div className="preview-section">
              <div className="preview-label">正文</div>
              <textarea
                className="preview-editor"
                value={editContent}
                onChange={(e) => setEditContent(e.target.value)}
              />
            </div>
          </>
        )}
        
        {!editing && (
          <RenderedOrSource
            format={format}
            content={content}
            title={file.name}
            showSource={showMarkdownSource}
            onToggle={() => setShowMarkdownSource(!showMarkdownSource)}
            onDocLink={handleDocLink}
            initialHash={initialHash}
            onInitialHashApplied={clearPendingHash}
          />
        )}
        {contextMenu && (
          <ContextMenu
            x={contextMenu.x}
            y={contextMenu.y}
            onClose={() => setContextMenu(null)}
            items={getContextMenuItems()}
          />
        )}
      </div>
    );
  }

  if (file.itemType === 'library') {
    const doc = file.data as Document;
    const textDocument = doc.kind !== 'file';
    const handleSave = async () => {
      const title = editTitle.trim();
      const content = editContent;
      if (!title || !content.trim()) {
        setError('标题和正文不能为空');
        return;
      }
      setSaving(true);
      setError('');
      try {
        const api = createApiClient(connection);
        const response = await api.put(`/api/documents/${doc.id}`, { title, content });
        if (response.data?.success === false) throw new Error(response.data.error || '保存失败');
        setEditing(false);
        onLibraryTextSaved?.(response.data?.data ?? { id: doc.id, title, content });
      } catch (err) {
        setError(getApiErrorMessage(err, '保存失败'));
      } finally {
        setSaving(false);
      }
    };
    return (
      <div className="document-preview-content" onContextMenu={handleContextMenu}>
        <div className="preview-header">
          <h3 className="preview-title">{doc.kind === 'file' ? (doc.fileName || doc.title) : (editing ? editTitle : doc.title)}</h3>
          <div className="preview-header-actions">
            <button type="button" className="btn btn-secondary btn-sm" onClick={onCopyAIPrompt}>
              复制 AI 提示词
            </button>
            {textDocument && !editing && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  void openTextPreviewWindow(doc.id, doc.title, detectFormat(doc.title, doc.content || ''), doc.content || '', connection, previewSiblings, null, {
                    fileName: doc.fileName || doc.title,
                    itemType: 'library',
                    relativePath: fileRelativePath(file),
                    linkContext: linkContextFromLibraryDoc(doc)
                  }).catch((err) => {
                    setError(err instanceof Error ? err.message : '无法打开预览窗口');
                  });
                }}
              >
                在新窗口打开
              </button>
            )}
            {textDocument && !editing && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setEditing(true);
                  setEditTitle(doc.title);
                  setEditContent(doc.content || '');
                  setError('');
                }}
              >
                编辑
              </button>
            )}
            {textDocument && editing && (
              <>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void handleSave()}
                  disabled={saving || !editTitle.trim() || !editContent.trim()}
                >
                  {saving ? '保存中...' : '保存'}
                </button>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditing(false)} disabled={saving}>
                  取消
                </button>
              </>
            )}
          </div>
        </div>
        {error && <div className="error">{error}</div>}
        {textDocument && editing ? (
          <>
            <div className="preview-section">
              <div className="preview-label">标题</div>
              <input className="preview-title-input" value={editTitle} onChange={(event) => setEditTitle(event.target.value)} />
            </div>
            <div className="preview-section">
              <div className="preview-label">正文</div>
              <textarea className="preview-editor" value={editContent} onChange={(event) => setEditContent(event.target.value)} />
            </div>
          </>
        ) : textDocument ? (
          <RenderedOrSource
            format={detectFormat(doc.title, doc.content || '')}
            content={doc.content || ''}
            title={doc.title}
            showSource={showMarkdownSource}
            onToggle={() => setShowMarkdownSource(!showMarkdownSource)}
            onDocLink={handleDocLink}
            initialHash={initialHash}
            onInitialHashApplied={clearPendingHash}
          />
        ) : (
          <StoredFilePreview document={doc} connection={connection} onExtract={onExtract} siblings={previewSiblings} onDocLink={handleDocLink} initialHash={initialHash} onInitialHashApplied={clearPendingHash} />
        )}
        {contextMenu && (
          <ContextMenu
            x={contextMenu.x}
            y={contextMenu.y}
            onClose={() => setContextMenu(null)}
            items={getContextMenuItems()}
          />
        )}
      </div>
    );
  }

  if (file.itemType === 'completed') {
    const doc = file.data as VersionedDocument;
    const version = doc.version;
    
    if (!version) return null;
    
    const content = version.body || '';
    const format = detectFormat(doc.title, content);
    const pointedHere = todos.some((todo) => todo.sourceDocumentId === doc.id && todo.sourceVersionId === version.id);
    const relatedTodos = todos.filter((todo) => todo.sourceDocumentId === doc.id && todo.sourceVersionId === version.id);
    
    return (
      <div className="document-preview-content" onContextMenu={handleContextMenu}>
        <div className="preview-header">
          <h3 className="preview-title">{doc.title}</h3>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onCopyAIPrompt}>
            复制 AI 提示词
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              const title = file.name;
              const body = file.itemType === 'draft'
                ? ((file.data as VersionedDocument).draft?.body || '')
                : file.itemType === 'completed'
                  ? ((file.data as VersionedDocument).version?.body || '')
                  : '';
              void openTextPreviewWindow(doc.id || file.id, title, detectFormat(title, body), body, connection, previewSiblings, null, {
                fileName: title,
                itemType: file.itemType,
                relativePath: fileRelativePath(file),
                linkContext: linkContextFromVersionedDoc(doc)
              }).catch((err) => {
                setError(err instanceof Error ? err.message : '无法打开预览窗口');
              });
            }}
          >
            在新窗口打开
          </button>
        </div>
        
        <div className="preview-section">
          <div className="preview-label">版本 · 已完成 · 只读</div>
          <div className="preview-value">版本 {version.version}{doc.role ? ` · ${doc.role}` : ''}</div>
        </div>
        
        {pointedHere && (
          <div className="preview-section">
            <div className="preview-label">阶段待办</div>
            <div className="preview-value">
              {relatedTodos.map((todo) => (
                <div key={todo.id} className="todo-item">
                  {todo.stage}（{todo.role}）· {sourceLabel(todo)}
                </div>
              ))}
            </div>
          </div>
        )}
        
        {version.summary && (
          <div className="preview-section">
            <div className="preview-label">摘要</div>
            <div className="preview-value">{version.summary}</div>
          </div>
        )}
        
        <RenderedOrSource
          format={format}
          content={content}
          title={doc.title}
          showSource={showMarkdownSource}
          onToggle={() => setShowMarkdownSource(!showMarkdownSource)}
          onDocLink={handleDocLink}
          initialHash={initialHash}
          onInitialHashApplied={clearPendingHash}
        />
        
        {version.unverified && (
          <div className="preview-section">
            <div className="preview-label">没验证什么</div>
            <div className="preview-value">{version.unverified}</div>
          </div>
        )}
        
        {version.needsConfirmation && (
          <div className="preview-section">
            <div className="preview-label">需要确认的点</div>
            <div className="preview-value">{version.needsConfirmation}</div>
          </div>
        )}
        {contextMenu && (
          <ContextMenu
            x={contextMenu.x}
            y={contextMenu.y}
            onClose={() => setContextMenu(null)}
            items={getContextMenuItems()}
          />
        )}
      </div>
    );
  }

  return null;
}

export default DocumentPreview;
