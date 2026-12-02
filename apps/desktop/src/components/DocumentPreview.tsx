import { useState } from 'react';
import {
  Issue,
  StageTodo,
  TeamConnection,
  VersionedDocument,
  AppNotification
} from '@gteam/shared';
import { createApiClient } from '../store';
import { getApiErrorMessage } from '../lib/apiError';
import SimpleMarkdown from './SimpleMarkdown';
import ContextMenu from './ContextMenu';

interface FileItem {
  id: string;
  name: string;
  kind: string;
  modified: string;
  author: string;
  data: VersionedDocument | Issue | AppNotification | any;
  itemType: 'completed' | 'draft' | 'issue' | 'message' | 'folder';
}

interface DocumentPreviewProps {
  file: FileItem;
  connection: TeamConnection;
  todos: StageTodo[];
  canPublish?: boolean;
  onCopyAIPrompt: () => void;
  onReload: () => void;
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

function isImageUrl(content: string): boolean {
  if (!content) return false;
  const trimmed = content.trim();
  return (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('data:image/')
  );
}

function isOfficeUrl(content: string): boolean {
  if (!content) return false;
  const trimmed = content.trim();
  return trimmed.startsWith('http://') || trimmed.startsWith('https://');
}

function DocumentPreview({ file, connection, todos, canPublish = false, onCopyAIPrompt, onReload, onRename, onDelete, onCopyContent }: DocumentPreviewProps) {
  const [editing, setEditing] = useState(false);
  const [editContent, setEditContent] = useState('');
  const [editSummary, setEditSummary] = useState('');
  const [editUnverified, setEditUnverified] = useState('');
  const [editNeedsConfirmation, setEditNeedsConfirmation] = useState('');
  const [saving, setSaving] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [error, setError] = useState('');
  const [showMarkdownSource, setShowMarkdownSource] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  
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
    
    if ((file.itemType === 'draft' || file.itemType === 'completed') && onRename) {
      items.push({
        label: '重命名',
        onClick: () => {
          onRename();
          setContextMenu(null);
        }
      });
    }
    
    if ((file.itemType === 'draft' || file.itemType === 'completed') && onDelete) {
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
    const msg = file.data as AppNotification;
    return (
      <div className="document-preview-content" onContextMenu={handleContextMenu}>
        <div className="preview-header">
          <h3 className="preview-title">{msg.summary}</h3>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onCopyAIPrompt}>
            复制 AI 提示词
          </button>
        </div>
        <div className="preview-section">
          <div className="preview-label">类型</div>
          <div className="preview-value">{msg.kind === 'publish' ? '发布' : '提醒'}</div>
        </div>
        <div className="preview-section">
          <div className="preview-label">作者</div>
          <div className="preview-value">{msg.authorName}</div>
        </div>
        {msg.requirementTitle && (
          <div className="preview-section">
            <div className="preview-label">需求</div>
            <div className="preview-value">{msg.requirementTitle}</div>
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
            ) : format === 'image' ? (
              isImageUrl(content) ? (
                <div className="preview-image-container">
                  <img src={content.trim()} alt={doc.title} className="preview-image" />
                </div>
              ) : (
                <div className="preview-placeholder">
                  此文档没有可预览的图片内容。
                  <div style={{ fontSize: '12px', marginTop: 8, color: 'var(--text-secondary)' }}>
                    当前数据模型存储文本内容，未来版本将支持文件上传。
                  </div>
                </div>
              )
            ) : format === 'office' ? (
              isOfficeUrl(content) ? (
                <div className="preview-office-container">
                  <iframe
                    src={`https://view.officeapps.live.com/op/view.aspx?src=${encodeURIComponent(content.trim())}`}
                    className="preview-office-frame"
                    title={doc.title}
                  />
                </div>
              ) : (
                <div className="preview-placeholder">
                  此文档没有可预览的 Office 文件内容。
                  <div style={{ fontSize: '12px', marginTop: 8, color: 'var(--text-secondary)' }}>
                    当前数据模型存储文本内容，未来版本将支持文件上传和预览。
                  </div>
                </div>
              )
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
          ) : format === 'image' ? (
            isImageUrl(content) ? (
              <div className="preview-image-container">
                <img src={content.trim()} alt={doc.title} className="preview-image" />
              </div>
            ) : (
              <div className="preview-placeholder">
                此文档没有可预览的图片内容。
                <div style={{ fontSize: '12px', marginTop: 8, color: 'var(--text-secondary)' }}>
                  当前数据模型存储文本内容，未来版本将支持文件上传。
                </div>
              </div>
            )
          ) : format === 'office' ? (
            isOfficeUrl(content) ? (
              <div className="preview-office-container">
                <iframe
                  src={`https://view.officeapps.live.com/op/view.aspx?src=${encodeURIComponent(content.trim())}`}
                  className="preview-office-frame"
                  title={doc.title}
                />
              </div>
            ) : (
              <div className="preview-placeholder">
                此文档没有可预览的 Office 文件内容。
                <div style={{ fontSize: '12px', marginTop: 8, color: 'var(--text-secondary)' }}>
                  当前数据模型存储文本内容，未来版本将支持文件上传和预览。
                </div>
              </div>
            )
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

export default DocumentPreview;
