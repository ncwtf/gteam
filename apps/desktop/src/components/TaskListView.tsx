import { useEffect, useMemo, useRef, useState, type ClipboardEvent } from 'react';
import type { Document, TeamConnection } from '@gteam/shared';
import { createApiClient } from '../store';
import { getApiErrorMessage } from '../lib/apiError';
import { formatDate } from '../lib/normalize';
import { fetchDocumentBytes, type LibraryParent, uploadLibraryFile } from '../lib/libraryFiles';
import {
  createTaskListShare,
  isTaskListApiMissing,
  listTaskListShares,
  renewTaskListShare,
  renewTaskListShareById,
  saveTaskListDocument,
  saveTaskListMetadata,
  TASK_LIST_API_MISSING_MESSAGE,
  type TaskListShare,
  type TaskListShareListItem
} from '../lib/taskListApi';
import {
  parseTaskList,
  removeTaskListSection,
  setTaskStatusAtLine,
  sortParsedTaskGroups,
  sortTaskListByHeading,
  toggleTaskAtLine,
  TEST_FEEDBACK_ITEM_STATUSES,
  type TaskListSection,
  type TestFeedbackItemStatus
} from '../lib/taskListMarkdown';
import { documentContent } from '../lib/taskListDocument';
import {
  DEFAULT_TEST_FEEDBACK_MARKDOWN,
  documentIdFromImageSrc,
  documentImageMarkdown,
  parseMarkdownImageLine,
  TEST_FEEDBACK_LABEL,
  TEST_FEEDBACK_URGENCIES,
  testFeedbackMetadataPatch,
  testFeedbackTags,
  testFeedbackUrgency,
  type TestFeedbackUrgency
} from '../lib/testFeedback';

interface TaskListViewProps {
  connection: TeamConnection;
  document: Document;
  projectId?: string;
  parent?: LibraryParent | null;
  onSaved?: (saved: unknown) => void;
}

const SHARE_TTL_OPTIONS = [
  { label: '1 小时', seconds: 60 * 60 },
  { label: '24 小时', seconds: 60 * 60 * 24 },
  { label: '7 天', seconds: 60 * 60 * 24 * 7 }
];

function openedTaskListMarkdown(doc: Document): { markdown: string; dirty: boolean } {
  const raw = documentContent(doc) || DEFAULT_TEST_FEEDBACK_MARKDOWN;
  const markdown = sortTaskListByHeading(raw);
  return { markdown, dirty: markdown !== raw };
}

function sectionRange(section: TaskListSection, sections: TaskListSection[], lineCount: number): { from: number; to: number } {
  const starts = sections
    .filter((item) => item.heading != null)
    .map((item) => item.startLine)
    .sort((a, b) => a - b);
  const next = starts.find((start) => start > section.startLine);
  return { from: section.startLine, to: next ?? lineCount };
}

function insertAtCursor(textarea: HTMLTextAreaElement, current: string, insert: string): string {
  const start = textarea.selectionStart ?? current.length;
  const end = textarea.selectionEnd ?? current.length;
  const before = current.slice(0, start);
  const after = current.slice(end);
  const prefix = before.length > 0 && !before.endsWith('\n') ? '\n' : '';
  const suffix = after.startsWith('\n') ? '' : '\n';
  const next = `${before}${prefix}${insert}${suffix}${after}`;
  const cursor = (before + prefix + insert + suffix).length;
  requestAnimationFrame(() => {
    textarea.focus();
    textarea.setSelectionRange(cursor, cursor);
  });
  return next;
}

function FeedbackImage({ connection, alt, src }: { connection: TeamConnection; alt: string; src: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let revoked: string | null = null;
    const documentId = documentIdFromImageSrc(src);
    if (!documentId) {
      setUrl(src);
      return;
    }
    let cancelled = false;
    void fetchDocumentBytes(connection, documentId)
      .then((blob) => {
        if (cancelled) return;
        revoked = URL.createObjectURL(blob);
        setUrl(revoked);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      if (revoked) URL.revokeObjectURL(revoked);
    };
  }, [connection, src]);

  if (failed) return <p className="task-list-text">{alt || '图片加载失败'}</p>;
  if (!url) return <p className="task-list-text">图片加载中…</p>;
  return <img className="task-list-image" src={url} alt={alt || '反馈图片'} />;
}

function TaskListView({ connection, document, projectId, parent, onSaved }: TaskListViewProps) {
  const [markdown, setMarkdown] = useState(() => openedTaskListMarkdown(document).markdown);
  const [pendingDelete, setPendingDelete] = useState<TaskListSection | null>(null);
  const [expiresInSeconds, setExpiresInSeconds] = useState(SHARE_TTL_OPTIONS[1].seconds);
  const [share, setShare] = useState<TaskListShare | null>(null);
  const [shareList, setShareList] = useState<TaskListShareListItem[]>([]);
  const [showShareManager, setShowShareManager] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [urgency, setUrgency] = useState<TestFeedbackUrgency | ''>(() => testFeedbackUrgency(document.metadata));
  const [tags, setTags] = useState<string[]>(() => testFeedbackTags(document.metadata));
  const [tagDraft, setTagDraft] = useState('');
  const saveTimer = useRef<number | null>(null);
  const markdownRef = useRef(markdown);
  const dirtyRef = useRef(openedTaskListMarkdown(document).dirty);
  const onSavedRef = useRef(onSaved);
  const sourceRef = useRef<HTMLTextAreaElement | null>(null);
  const metadataRef = useRef(document.metadata);
  markdownRef.current = markdown;
  onSavedRef.current = onSaved;
  metadataRef.current = document.metadata;

  const updateMarkdown = (next: string) => {
    dirtyRef.current = true;
    setPendingDelete(null);
    setMarkdown(next);
  };

  const refreshShareList = async () => {
    try {
      const list = await listTaskListShares(createApiClient(connection));
      setShareList(list.filter((item) => item.targetId === document.id || item.kind === 'document'));
    } catch {
      // 列表接口未就绪时静默
    }
  };

  useEffect(() => {
    const opened = openedTaskListMarkdown(document);
    dirtyRef.current = opened.dirty;
    setMarkdown(opened.markdown);
    setPendingDelete(null);
    setShare(null);
    setNotice(null);
    setUrgency(testFeedbackUrgency(document.metadata));
    setTags(testFeedbackTags(document.metadata));
    setTagDraft('');
    void refreshShareList();
  }, [document.id]);

  useEffect(() => {
    if (!dirtyRef.current) return;
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      const api = createApiClient(connection);
      void saveTaskListDocument(api, document.id, markdownRef.current || '\n')
        .then((saved) => {
          dirtyRef.current = false;
          onSavedRef.current?.(saved);
        })
        .catch((error) => {
          setNotice(getApiErrorMessage(error, '保存测试反馈失败'));
        });
    }, 400);
    return () => {
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
    };
  }, [markdown, connection.id, connection.token, document.id]);

  const persistMetadata = async (nextUrgency: TestFeedbackUrgency | '', nextTags: string[]) => {
    const api = createApiClient(connection);
    try {
      const saved = await saveTaskListMetadata(
        api,
        document.id,
        testFeedbackMetadataPatch(metadataRef.current, { urgency: nextUrgency, tags: nextTags })
      );
      onSavedRef.current?.(saved);
    } catch (error) {
      setNotice(getApiErrorMessage(error, '保存测试反馈失败'));
    }
  };

  const parsed = useMemo(() => parseTaskList(markdown), [markdown]);
  const sections = useMemo(() => sortParsedTaskGroups(parsed), [parsed]);
  const lineCount = useMemo(() => markdown.split(/\r?\n/).length, [markdown]);

  const askDeleteGroup = (section: TaskListSection) => {
    if (!section.heading) return;
    setNotice(null);
    setPendingDelete(section);
  };

  const confirmDeleteGroup = () => {
    if (!pendingDelete?.heading) return;
    const next = sortTaskListByHeading(removeTaskListSection(markdown, pendingDelete.startLine));
    setPendingDelete(null);
    updateMarkdown(next);
  };

  const sortSource = () => {
    const sorted = sortTaskListByHeading(markdown);
    if (sorted !== markdown) updateMarkdown(sorted);
  };

  const handleShare = async () => {
    setSharing(true);
    setNotice(null);
    try {
      const api = createApiClient(connection);
      if (dirtyRef.current) {
        const saved = await saveTaskListDocument(api, document.id, markdown || '\n');
        dirtyRef.current = false;
        onSavedRef.current?.(saved);
      }
      const created = await createTaskListShare(api, document.id, expiresInSeconds);
      setShare(created);
      await refreshShareList();
    } catch (error) {
      setShare(null);
      setNotice(isTaskListApiMissing(error) ? TASK_LIST_API_MISSING_MESSAGE : getApiErrorMessage(error, '生成分享链接失败'));
    } finally {
      setSharing(false);
    }
  };

  const handleRenewShare = async (shareId?: string) => {
    setSharing(true);
    setNotice(null);
    try {
      if (shareId) {
        const renewedMeta = await renewTaskListShareById(createApiClient(connection), shareId, expiresInSeconds);
        if (share?.id === shareId) {
          setShare((prev) => (prev ? { ...prev, expiresAt: renewedMeta.expiresAt } : prev));
        }
      } else if (share?.token) {
        const renewed = await renewTaskListShare(createApiClient(connection), share.token, expiresInSeconds);
        setShare(renewed);
      } else {
        return;
      }
      setNotice('已延长/修改有效期，链接地址不变。');
      await refreshShareList();
    } catch (error) {
      setNotice(getApiErrorMessage(error, '延长分享失败'));
    } finally {
      setSharing(false);
    }
  };

  const copyShareUrl = async (url?: string) => {
    const value = url || share?.url;
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setNotice('分享链接已复制。把链接或令牌发给任意 AI 即可，不用预先登记。');
    } catch {
      setNotice('复制失败，请手动复制链接。');
    }
  };

  const handlePaste = async (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!projectId || !parent) return;
    const files = Array.from(event.clipboardData?.files || []).filter((file) => file.type.startsWith('image/'));
    if (files.length === 0) return;
    event.preventDefault();
    setUploading(true);
    setNotice(null);
    const textarea = event.currentTarget;
    try {
      const inserted: string[] = [];
      for (const file of files) {
        const uploaded = await uploadLibraryFile(connection, file, projectId, parent);
        inserted.push(documentImageMarkdown(file.name || uploaded.fileName || uploaded.title || '图片', uploaded.id));
      }
      updateMarkdown(insertAtCursor(textarea, markdownRef.current, inserted.join('\n')));
    } catch (error) {
      setNotice(getApiErrorMessage(error, '粘贴图片失败'));
    } finally {
      setUploading(false);
    }
  };

  const addTag = () => {
    const next = tagDraft.trim();
    if (!next || tags.includes(next)) {
      setTagDraft('');
      return;
    }
    const nextTags = [...tags, next];
    setTags(nextTags);
    setTagDraft('');
    void persistMetadata(urgency, nextTags);
  };

  const removeTag = (tag: string) => {
    const nextTags = tags.filter((item) => item !== tag);
    setTags(nextTags);
    void persistMetadata(urgency, nextTags);
  };

  const docShares = shareList.filter((item) => item.targetId === document.id);

  return (
    <div className="task-list-view">
      <div className="task-list-toolbar">
        <div className="task-list-title">
          <h2>{document.title || TEST_FEEDBACK_LABEL}</h2>
          <p>默认看渲染列表；需要时再点「编辑源码」。可用标题分组，状态在每条待办上。</p>
        </div>
        <div className="task-list-actions">
          <button type="button" className="btn btn-secondary" onClick={() => setShowSource((v) => !v)}>
            {showSource ? '隐藏源码' : '编辑源码'}
          </button>
          <label className="task-list-ttl">
            时效
            <select
              value={expiresInSeconds}
              onChange={(event) => setExpiresInSeconds(Number(event.target.value))}
              aria-label="链接有效期"
            >
              {SHARE_TTL_OPTIONS.map((option) => (
                <option key={option.seconds} value={option.seconds}>{option.label}</option>
              ))}
            </select>
          </label>
          {!share ? (
            <button type="button" className="btn" onClick={() => void handleShare()} disabled={sharing}>
              {sharing ? '正在生成…' : '生成链接'}
            </button>
          ) : (
            <button type="button" className="btn" onClick={() => void handleRenewShare()} disabled={sharing}>
              {sharing ? '正在延长…' : '延长有效期'}
            </button>
          )}
          {share && (
            <button type="button" className="btn btn-secondary" onClick={() => void copyShareUrl()}>
              复制链接
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => {
              setShowShareManager((v) => !v);
              void refreshShareList();
            }}
          >
            已分享
          </button>
        </div>
      </div>
      <div className="task-list-fields">
        <label>
          紧急程度
          <select
            value={urgency}
            onChange={(event) => {
              const next = event.target.value as TestFeedbackUrgency | '';
              setUrgency(next);
              void persistMetadata(next, tags);
            }}
            aria-label="紧急程度"
          >
            {TEST_FEEDBACK_URGENCIES.map((option) => (
              <option key={option.value || 'none'} value={option.value}>{option.label}</option>
            ))}
          </select>
        </label>
        <div className="task-list-tags">
          {tags.map((tag) => (
            <button key={tag} type="button" className="task-list-tag" onClick={() => removeTag(tag)} title="移除标签">
              {tag} ×
            </button>
          ))}
          <input
            value={tagDraft}
            onChange={(event) => setTagDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                addTag();
              }
            }}
            onBlur={addTag}
            placeholder="添加标签"
            aria-label="自定义标签"
          />
        </div>
      </div>
      {share && (
        <div className="task-list-share-url">
          <code>{share.url}</code>
          <span>读写，有效至 {formatDate(share.expiresAt)}</span>
        </div>
      )}
      {showShareManager && (
        <div className="task-list-share-manager" aria-label="已分享">
          <strong>本份反馈的分享记录</strong>
          <p>完整链接仅创建时可见；此处可按记录续期，不回显令牌。</p>
          {docShares.length === 0 ? (
            <p>暂无</p>
          ) : (
            <ul>
              {docShares.map((item) => (
                <li key={item.id}>
                  <span>
                    id {item.id}
                    {' · '}{item.permission === 'write' ? '读写' : '只读'}
                    {' · '}有效至 {formatDate(item.expiresAt)}{item.expired ? '（已过期）' : ''}
                    {' · '}查看 {item.viewCount ?? 0} 次
                    {' · '}最后查看 {item.lastViewedAt ? formatDate(item.lastViewedAt) : '—'}
                  </span>
                  <button type="button" className="btn btn-secondary" onClick={() => void handleRenewShare(item.id)} disabled={sharing}>续期</button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {notice && <div className="task-list-notice" role="status">{notice}</div>}
      {uploading && <div className="task-list-notice" role="status">正在上传图片…</div>}
      {pendingDelete?.heading && (
        <div className="task-list-confirm" role="alertdialog" aria-label="是否删除任务组">
          <span>是否删除任务组「{pendingDelete.heading}」？确认后再删除。</span>
          <button type="button" className="btn btn-danger" onClick={confirmDeleteGroup}>删除</button>
          <button type="button" className="btn btn-secondary" onClick={() => setPendingDelete(null)}>取消</button>
        </div>
      )}
      <div className={`task-list-panes${showSource ? ' with-source' : ' preview-only'}`}>
        {showSource && (
          <textarea
            ref={sourceRef}
            className="task-list-source"
            value={markdown}
            onChange={(event) => updateMarkdown(event.target.value)}
            onPaste={(event) => void handlePaste(event)}
            onBlur={sortSource}
            spellCheck={false}
            aria-label="测试反馈源码"
          />
        )}
        <div className="task-list-preview" aria-label="测试反馈预览">
          {sections.map((section, sectionIndex) => {
            const range = sectionRange(section, parsed, lineCount);
            const lines = markdown.split(/\r?\n/);
            const bodyStart = section.heading ? range.from + 1 : range.from;
            return (
              <section key={`${section.heading ?? 'intro'}-${sectionIndex}`}>
                {section.heading && (
                  <div className={`task-list-heading level-${section.headingLevel}`}>
                    <span>{section.heading}</span>
                    <button
                      type="button"
                      className="task-list-delete-group"
                      onClick={() => askDeleteGroup(section)}
                    >
                      删除
                    </button>
                  </div>
                )}
                {lines.slice(bodyStart, range.to).map((line, offset) => {
                  const lineNumber = bodyStart + offset;
                  const task = section.items.find((item) => item.line === lineNumber);
                  if (task) {
                    return (
                      <label
                        key={lineNumber}
                        className={`task-list-item${task.checked ? ' checked' : ''}`}
                        style={{ paddingLeft: `${task.indentLevel * 16}px` }}
                      >
                        <input
                          type="checkbox"
                          checked={task.checked}
                          onChange={() => updateMarkdown(toggleTaskAtLine(markdown, task.line))}
                        />
                        <span>{task.displayText}</span>
                        <select
                          className="task-list-item-status"
                          value={task.status}
                          aria-label={`待办状态：${task.displayText}`}
                          onClick={(event) => event.preventDefault()}
                          onChange={(event) => {
                            event.preventDefault();
                            updateMarkdown(setTaskStatusAtLine(markdown, task.line, event.target.value as TestFeedbackItemStatus));
                          }}
                        >
                          {TEST_FEEDBACK_ITEM_STATUSES.map((option) => (
                            <option key={option.value} value={option.value}>{option.label}</option>
                          ))}
                        </select>
                      </label>
                    );
                  }
                  const image = parseMarkdownImageLine(line);
                  if (image) {
                    return (
                      <FeedbackImage
                        key={lineNumber}
                        connection={connection}
                        alt={image.alt}
                        src={image.src}
                      />
                    );
                  }
                  if (!line.trim()) return null;
                  return <p key={lineNumber} className="task-list-text">{line}</p>;
                })}
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export default TaskListView;
