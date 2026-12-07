import { useEffect, useMemo, useRef, useState } from 'react';
import type { TeamConnection } from '@gteam/shared';
import { createApiClient } from '../store';
import { getApiErrorMessage } from '../lib/apiError';
import {
  createTaskListShare,
  isTaskListApiMissing,
  loadRemoteTaskList,
  saveRemoteTaskList,
  TASK_LIST_API_MISSING_MESSAGE,
  type TaskListShare
} from '../lib/taskListApi';
import {
  DEFAULT_TASK_LIST_MARKDOWN,
  parseTaskList,
  toggleTaskAtLine
} from '../lib/taskListMarkdown';
import { loadLocalTaskList, pickOpenedTaskList, saveLocalTaskList } from '../lib/taskListStore';

interface TaskListViewProps {
  connection: TeamConnection;
}

const SHARE_TTL_OPTIONS = [
  { label: '1 小时', seconds: 60 * 60 },
  { label: '24 小时', seconds: 60 * 60 * 24 },
  { label: '7 天', seconds: 60 * 60 * 24 * 7 }
];

function TaskListView({ connection }: TaskListViewProps) {
  const [markdown, setMarkdown] = useState(() => (
    loadLocalTaskList(connection.serverUrl, connection.userId) || DEFAULT_TASK_LIST_MARKDOWN
  ));
  const [expiresInSeconds, setExpiresInSeconds] = useState(SHARE_TTL_OPTIONS[1].seconds);
  const [share, setShare] = useState<TaskListShare | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const [remoteResolved, setRemoteResolved] = useState(false);
  const saveTimer = useRef<number | null>(null);
  const markdownRef = useRef(markdown);
  const dirtyRef = useRef(false);
  markdownRef.current = markdown;

  const updateMarkdown = (next: string) => {
    dirtyRef.current = true;
    setMarkdown(next);
  };

  useEffect(() => {
    const local = loadLocalTaskList(connection.serverUrl, connection.userId);
    dirtyRef.current = false;
    setRemoteResolved(false);
    setMarkdown(local || DEFAULT_TASK_LIST_MARKDOWN);
    setShare(null);
    setNotice(null);
    let cancelled = false;
    const applyOpened = (remote: string | null) => {
      if (cancelled) return;
      const dirty = dirtyRef.current ? markdownRef.current : null;
      setMarkdown(pickOpenedTaskList(local, remote, dirty));
      setRemoteResolved(true);
    };
    const api = createApiClient(connection);
    loadRemoteTaskList(api)
      .then((remote) => applyOpened(remote))
      .catch((error) => {
        if (cancelled) return;
        if (isTaskListApiMissing(error)) {
          applyOpened(null);
          return;
        }
        setNotice(getApiErrorMessage(error, '加载任务清单失败'));
      });
    return () => {
      cancelled = true;
    };
  }, [connection.id, connection.serverUrl, connection.userId, connection.token]);

  useEffect(() => {
    if (!remoteResolved) return;
    saveLocalTaskList(connection.serverUrl, connection.userId, markdown);
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      const api = createApiClient(connection);
      void saveRemoteTaskList(api, markdownRef.current).catch((error) => {
        if (!isTaskListApiMissing(error)) setNotice(getApiErrorMessage(error, '保存任务清单失败'));
      });
    }, 400);
    return () => {
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
    };
  }, [markdown, remoteResolved, connection.id, connection.serverUrl, connection.userId, connection.token]);

  const sections = useMemo(() => parseTaskList(markdown), [markdown]);

  const handleShare = async () => {
    setSharing(true);
    setNotice(null);
    try {
      const api = createApiClient(connection);
      await saveRemoteTaskList(api, markdown);
      const created = await createTaskListShare(api, expiresInSeconds);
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
          <h2>任务清单</h2>
          <p>不绑定项目组。用标题分组，任务写成 <code>* [ ]</code> 或 <code>- [x]</code>。</p>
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
      <div className="task-list-panes">
        <textarea
          className="task-list-source"
          value={markdown}
          onChange={(event) => updateMarkdown(event.target.value)}
          spellCheck={false}
          aria-label="任务清单源码"
        />
        <div className="task-list-preview" aria-label="任务清单预览">
          {sections.map((section, sectionIndex) => (
            <section key={`${section.heading ?? 'intro'}-${sectionIndex}`}>
              {section.heading && (
                <div className={`task-list-heading level-${section.headingLevel}`}>
                  {section.heading}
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
