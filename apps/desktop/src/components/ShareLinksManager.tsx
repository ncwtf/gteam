import { useEffect, useState } from 'react';
import type { TeamConnection } from '@gteam/shared';
import { createApiClient } from '../store';
import { getApiErrorMessage } from '../lib/apiError';
import { formatDate } from '../lib/normalize';
import {
  SHARE_TTL_OPTIONS,
  listLibraryShares,
  renewLibraryShareById,
  type LibraryShareListItem
} from '../lib/libraryShare';
import {
  listTaskListShares,
  renewTaskListShareById,
  type TaskListShareListItem
} from '../lib/taskListApi';

type ShareLinksManagerProps = {
  connection: TeamConnection;
  onClose: () => void;
};

function expiryText(expiresAt: string, expired?: boolean): string {
  const when = expiresAt ? formatDate(expiresAt) : '—';
  return expired ? `已过期（${when}）` : `有效至 ${when}`;
}

function ShareLinksManager({ connection, onClose }: ShareLinksManagerProps) {
  const [library, setLibrary] = useState<LibraryShareListItem[]>([]);
  const [taskLists, setTaskLists] = useState<TaskListShareListItem[]>([]);
  const [expiresInSeconds, setExpiresInSeconds] = useState(SHARE_TTL_OPTIONS[1].seconds);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = async () => {
    const api = createApiClient(connection);
    try {
      const [a, b] = await Promise.all([
        listLibraryShares(api).catch(() => []),
        listTaskListShares(api).catch(() => [])
      ]);
      setLibrary(a);
      setTaskLists(b);
    } catch (error) {
      setNotice(getApiErrorMessage(error, '读取分享列表失败'));
    }
  };

  useEffect(() => {
    void reload();
  }, [connection.id, connection.token]);

  const renew = async (kind: 'library' | 'taskList', id: string) => {
    setBusy(true);
    try {
      const api = createApiClient(connection);
      if (kind === 'library') {
        await renewLibraryShareById(api, id, expiresInSeconds);
      } else {
        await renewTaskListShareById(api, id, expiresInSeconds);
      }
      setNotice('已续期（链接地址不变；完整 URL 请用创建时保存的那份）。');
      await reload();
    } catch (error) {
      setNotice(getApiErrorMessage(error, '续期失败'));
    } finally {
      setBusy(false);
    }
  };

  const renderRow = (
    kind: 'library' | 'taskList',
    item: {
      id: string;
      name: string;
      permission: string;
      expiresAt: string;
      expired?: boolean;
      viewCount?: number;
      lastViewedAt?: string | null;
    }
  ) => (
    <li key={item.id}>
      <div className="share-links-page-item-main">
        <span className="share-links-page-item-name">{item.name}</span>
        <span className="share-links-page-item-meta">· {item.permission === 'write' ? '读写' : '只读'}</span>
        <span className={`share-links-page-item-meta${item.expired ? ' expired' : ''}`}>
          · {expiryText(item.expiresAt, item.expired)}
        </span>
        <span className="share-links-page-item-meta">· id {item.id}</span>
        <span className="share-links-page-item-meta">· 查看 {item.viewCount ?? 0} 次</span>
        <span className="share-links-page-item-meta">
          · 最后查看 {item.lastViewedAt ? formatDate(item.lastViewedAt) : '—'}
        </span>
      </div>
      <button
        type="button"
        className="btn btn-secondary"
        disabled={busy}
        aria-label={`续期 ${item.name}`}
        onClick={() => void renew(kind, item.id)}
      >续期</button>
    </li>
  );

  return (
    <div className="share-links-page" role="region" aria-label="我的分享链接">
      <div className="share-links-page-header">
        <strong>我的分享链接</strong>
        <label className="share-links-page-ttl">
          续期时长
          <select value={expiresInSeconds} onChange={(e) => setExpiresInSeconds(Number(e.target.value))}>
            {SHARE_TTL_OPTIONS.map((option) => (
              <option key={option.seconds} value={option.seconds}>{option.label}</option>
            ))}
          </select>
        </label>
        <button type="button" className="btn btn-secondary" onClick={() => void reload()}>刷新</button>
        <button type="button" className="btn btn-secondary" onClick={onClose}>返回</button>
      </div>
      <div className="share-links-page-body">
        <p className="share-links-page-tip">
          提示：完整链接仅在创建时返回一次；此处按记录管理目标、权限与过期，可续期，不回显令牌。
        </p>
        {notice && <div className="task-list-notice" role="status">{notice}</div>}
        <section className="share-links-page-section" aria-labelledby="share-links-library-title">
          <h3 id="share-links-library-title">文件/文件夹</h3>
          {library.length === 0 ? (
            <p className="share-links-page-empty">暂无</p>
          ) : (
            <ul className="share-links-page-list">
              {library.map((item) => renderRow('library', item))}
            </ul>
          )}
        </section>
        <section className="share-links-page-section" aria-labelledby="share-links-tasklist-title">
          <h3 id="share-links-tasklist-title">测试反馈/任务清单</h3>
          {taskLists.length === 0 ? (
            <p className="share-links-page-empty">暂无</p>
          ) : (
            <ul className="share-links-page-list">
              {taskLists.map((item) => renderRow('taskList', item))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

export default ShareLinksManager;
