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
import { fetchDocumentBytes, saveBlob, transferPercent } from '../lib/libraryFiles';
import SimpleMarkdown from './SimpleMarkdown';
import ContextMenu from './ContextMenu';

interface FileItem {
  id: string;
  name: string;
  kind: string;
  modified: string;
  author: string;
  data: VersionedDocument | Issue | AppNotification | any;
  itemType: 'completed' | 'draft' | 'issue' | 'message' | 'folder' | 'library';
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
}

function sourceLabel(todo: StageTodo) {
  const replaced = todo.sourceStatus === 'superseded' ? ' · 已被替换' : '';
  const summary = todo.sourceSummary ? ` · ${todo.sourceSummary}` : '';
  return `《${todo.sourceDocumentTitle}》版本 ${todo.sourceVersion}${replaced}${summary}`;
}

function detectFormat(title: string, content: string): 'markdown' | 'text' | 'image' | 'office' {
  const ext = title.split('.').pop()?.toLowerCase();
  
  if (['jpg', 'jpeg', 'png', 'gif', 'svg', 'webp'].includes(ext || '')) {
    return 'image';
  }
  
  if (['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx'].includes(ext || '')) {
    return 'office';
  }
  
  if (ext === 'md' || content.includes('# ') || content.includes('## ')) {
    return 'markdown';
  }
  
  return 'text';
}

function DocumentPreview({ file, connection, todos, canPublish = false, onCopyAIPrompt, onReload, onLibraryTextSaved, onRename, onDelete, onCopyContent }: DocumentPreviewProps) {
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
          <div className="preview-section">
            <div className="preview-label">
              正文
              {format === 'markdown' && (
                <button
                  type="button"
                  className="btn-link btn-sm"
                  onClick={() => setShowMarkdownSource(!showMarkdownSource)}
                  style={{ marginLeft: 8 }}
                >
                  {showMarkdownSource ? '显示渲染' : '显示源码'}
                </button>
              )}
            </div>
            {format === 'markdown' && !showMarkdownSource ? (
              <div className="preview-markdown">
                <SimpleMarkdown>{content}</SimpleMarkdown>
              </div>
            ) : (
              <div className="preview-body">{content || '（正文为空）'}</div>
            )}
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
          <div className="preview-section">
            <div className="preview-label">
              正文
              <button
                type="button"
                className="btn-link btn-sm"
                onClick={() => setShowMarkdownSource(!showMarkdownSource)}
                style={{ marginLeft: 8 }}
              >
                {showMarkdownSource ? '显示渲染' : '显示源码'}
              </button>
            </div>
            {showMarkdownSource ? (
              <div className="preview-body">{doc.content || '（正文为空）'}</div>
            ) : (
              <div className="preview-markdown">
                <SimpleMarkdown>{doc.content || ''}</SimpleMarkdown>
              </div>
            )}
          </div>
        ) : (
          <StoredFilePreview document={doc} connection={connection} />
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
        
        <div className="preview-section">
          <div className="preview-label">
            正文
            {format === 'markdown' && (
              <button
                type="button"
                className="btn-link btn-sm"
                onClick={() => setShowMarkdownSource(!showMarkdownSource)}
                style={{ marginLeft: 8 }}
              >
                {showMarkdownSource ? '显示渲染' : '显示源码'}
              </button>
            )}
          </div>
          {format === 'markdown' && !showMarkdownSource ? (
            <div className="preview-markdown">
              <SimpleMarkdown>{content}</SimpleMarkdown>
            </div>
          ) : (
            <div className="preview-body">{content || '（正文为空）'}</div>
          )}
        </div>
        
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

type StoredPreviewKind = 'image' | 'video' | 'pdf' | 'text' | 'office' | 'download';

function storedPreviewKind(doc: Document): StoredPreviewKind {
  const name = (doc.fileName || doc.title || '').toLowerCase();
  const ext = name.includes('.') ? (name.split('.').pop() || '') : '';
  const mime = (doc.mimeType || '').toLowerCase();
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
  if (mime.startsWith('text/') || ['txt', 'md', 'csv', 'json', 'log', 'yaml', 'yml', 'xml'].includes(ext)) return 'text';
  return 'download';
}

function StoredFilePreview({ document, connection }: { document: Document; connection: TeamConnection }) {
  const kind = storedPreviewKind(document);
  const needsBytes = kind === 'image' || kind === 'video' || kind === 'pdf' || kind === 'text';
  const [url, setUrl] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(needsBytes);
  const [loadPercent, setLoadPercent] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [savePercent, setSavePercent] = useState<number | null>(null);

  useEffect(() => {
    if (!needsBytes) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    let objectUrl = '';
    setLoading(true);
    setLoadPercent(null);
    setError('');
    setUrl(null);
    setText('');
    (async () => {
      try {
        const blob = await fetchDocumentBytes(connection, document.id, undefined, (progress) => {
          if (!cancelled) setLoadPercent(transferPercent(progress));
        }, { size: typeof document.size === 'number' ? document.size : undefined });
        if (cancelled) return;
        if (kind === 'text') {
          setText(await blob.text());
        } else {
          objectUrl = URL.createObjectURL(blob);
          if (cancelled) {
            URL.revokeObjectURL(objectUrl);
            return;
          }
          setUrl(objectUrl);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : '读取文件失败');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [connection.serverUrl, connection.token, document.id, kind, needsBytes]);

  const save = async () => {
    setSaving(true);
    setSavePercent(null);
    setError('');
    try {
      const blob = await fetchDocumentBytes(connection, document.id, 'attachment', (progress) => {
        setSavePercent(transferPercent(progress));
      }, { size: typeof document.size === 'number' ? document.size : undefined });
      saveBlob(blob, document.fileName || document.title || 'file');
    } catch (err) {
      setError(err instanceof Error ? err.message : '下载失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="preview-section">
      <div className="preview-label">
        {document.fileName || document.title}
        {document.size != null ? ` · ${document.size} 字节` : ''}
      </div>
      {error && <div className="error" role="alert">{error}</div>}
      {loading && <div className="loading">{loadPercent == null ? '下载中...' : `下载 ${loadPercent}%`}</div>}
      {kind === 'image' && url && (
        <div className="preview-image-container">
          <img src={url} alt={document.title} className="preview-image" />
        </div>
      )}
      {kind === 'video' && url && (
        <video src={url} controls className="preview-video" />
      )}
      {kind === 'pdf' && url && (
        <iframe src={url} title={document.title} className="preview-pdf" />
      )}
      {kind === 'text' && !loading && <pre className="preview-body">{text}</pre>}
      {(kind === 'office' || kind === 'download') && (
        <div className="preview-placeholder">
          {kind === 'office'
            ? 'Office 文档暂不支持在应用内预览（需要转码服务），请另存后用本地软件打开。'
            : '此文件请下载后查看。'}
        </div>
      )}
      <div className="detail-actions">
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void save()} disabled={saving}>
          {saving ? (savePercent == null ? '下载中...' : `另存 ${savePercent}%`) : '另存'}
        </button>
      </div>
    </div>
  );
}

export default DocumentPreview;
