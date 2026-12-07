import { useEffect, useMemo, useRef, useState } from 'react';
import type { Document, TeamConnection } from '@gteam/shared';
import { createApiClient } from '../store';
import { getApiErrorMessage } from '../lib/apiError';
import {
  createTaskListShare,
  isTaskListApiMissing,
  saveTaskListDocument,
  TASK_LIST_API_MISSING_MESSAGE,
  type TaskListShare
} from '../lib/taskListApi';
import {
  parseTaskList,
  removeTaskListSection,
  sortParsedTaskGroups,
  sortTaskListByHeading,
  toggleTaskAtLine,
  type TaskListSection
} from '../lib/taskListMarkdown';
import { documentContent } from '../lib/taskListDocument';

interface TaskListViewProps {
  connection: TeamConnection;
  document: Document;
  onSaved?: (saved: unknown) => void;
}

const SHARE_TTL_OPTIONS = [
  { label: '1 小时', seconds: 60 * 60 },
  { label: '24 小时', seconds: 60 * 60 * 24 },
  { label: '7 天', seconds: 60 * 60 * 24 * 7 }
];

function openedTaskListMarkdown(doc: Document): { markdown: string; dirty: boolean } {
  const raw = documentContent(doc);
  const markdown = sortTaskListByHeading(raw);
  return { markdown, dirty: markdown !== raw };
}

function TaskListView({ connection, document, onSaved }: TaskListViewProps) {
  const [markdown, setMarkdown] = useState(() => openedTaskListMarkdown(document).markdown);
  const [pendingDelete, setPendingDelete] = useState<TaskListSection | null>(null);
  const [expiresInSeconds, setExpiresInSeconds] = useState(SHARE_TTL_OPTIONS[1].seconds);
  const [share, setShare] = useState<TaskListShare | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const saveTimer = useRef<number | null>(null);
  const markdownRef = useRef(markdown);
  const dirtyRef = useRef(openedTaskListMarkdown(document).dirty);
  const onSavedRef = useRef(onSaved);
  markdownRef.current = markdown;
  onSavedRef.current = onSaved;

  const updateMarkdown = (next: string) => {
    dirtyRef.current = true;
    setPendingDelete(null);
    setMarkdown(next);
  };

  useEffect(() => {
    const opened = openedTaskListMarkdown(document);
    dirtyRef.current = opened.dirty;
    setMarkdown(opened.markdown);
    setPendingDelete(null);
    setShare(null);
    setNotice(null);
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
          setNotice(getApiErrorMessage(error, '保存任务清单失败'));
        });
    }, 400);
    return () => {
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
    };
  }, [markdown, connection.id, connection.token, document.id]);

  const sections = useMemo(() => sortParsedTaskGroups(parseTaskList(markdown)), [markdown]);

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
    } catch (error) {
      setShare(null);
      setNotice(isTaskListApiMissing(error) ? TASK_LIST_API_MISSING_MESSAGE : getApiErrorMessage(error, '生成分享链接失败'));
    } finally {
      setSharing(false);
    }
  };

  const copyShareUrl = async () => {
    if (!share) return;
    try {
      await navigator.clipboard.writeText(share.url);
      setNotice('分享链接已复制。把链接或令牌发给任意 AI 即可，不用预先登记。');
    } catch {
      setNotice('复制失败，请手动复制链接。');
    }
  };

  return (
    <div className="task-list-view">
      <div className="task-list-toolbar">
        <div className="task-list-title">
          <h2>{document.title || '任务清单'}</h2>
          <p>用标题分组，任务写成 <code>* [ ]</code> 或 <code>- [x]</code>。这份清单保存在当前目录。</p>
        </div>
        <div className="task-list-share">
          <select
            value={expiresInSeconds}
            onChange={(event) => setExpiresInSeconds(Number(event.target.value))}
            aria-label="链接有效期"
          >
            {SHARE_TTL_OPTIONS.map((option) => (
              <option key={option.seconds} value={option.seconds}>{option.label}</option>
            ))}
          </select>
          <button type="button" className="btn" onClick={() => void handleShare()} disabled={sharing}>
            {sharing ? '正在生成…' : '生成时效链接'}
          </button>
          {share && (
            <button type="button" className="btn btn-secondary" onClick={() => void copyShareUrl()}>
              复制链接
            </button>
          )}
        </div>
      </div>
      {share && (
        <div className="task-list-share-url">
          <code>{share.url}</code>
          <span>有效至 {share.expiresAt}</span>
        </div>
      )}
      {notice && <div className="task-list-notice" role="status">{notice}</div>}
      {pendingDelete?.heading && (
        <div className="task-list-confirm" role="alertdialog" aria-label="是否删除任务组">
          <span>是否删除任务组「{pendingDelete.heading}」？确认后再删除。</span>
          <button type="button" className="btn btn-danger" onClick={confirmDeleteGroup}>删除</button>
          <button type="button" className="btn btn-secondary" onClick={() => setPendingDelete(null)}>取消</button>
        </div>
      )}
      <div className="task-list-panes">
        <textarea
          className="task-list-source"
          value={markdown}
          onChange={(event) => updateMarkdown(event.target.value)}
          onBlur={sortSource}
          spellCheck={false}
          aria-label="任务清单源码"
        />
        <div className="task-list-preview" aria-label="任务清单预览">
          {sections.map((section, sectionIndex) => (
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
              {section.items.map((item) => (
                <label key={item.line} className={`task-list-item${item.checked ? ' checked' : ''}`}>
                  <input
                    type="checkbox"
                    checked={item.checked}
                    onChange={() => updateMarkdown(toggleTaskAtLine(markdown, item.line))}
                  />
                  <span>{item.text}</span>
                </label>
              ))}
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}

export default TaskListView;
