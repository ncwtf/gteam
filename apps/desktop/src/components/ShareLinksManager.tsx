import { confirmAction } from '../lib/confirmDialog';
import { useEffect, useState } from 'react';
import type { TeamConnection } from '@gteam/shared';
import { createApiClient } from '../store';
import { getApiErrorMessage } from '../lib/apiError';
import { formatDate } from '../lib/normalize';
import {
  SHARE_TTL_OPTIONS,
  listLibraryShares,
  renewLibraryShareById,
  rotateLibraryShareById,
  updateLibraryShareById,
  type LibraryShare,
  type LibraryShareListItem,
  type SharePermission
} from '../lib/libraryShare';
import {
  listTaskListShares,
  renewTaskListShareById,
  type TaskListShareListItem
} from '../lib/taskListApi';

type ShareLinksManagerProps = {
  connection: TeamConnection;
  onClose?: () => void;
  /** 只看某个文件/文件夹的分享（嵌在分享弹框、测试反馈里时用） */
  targetId?: string;
  /** 嵌入模式：不显示页面标题栏的「返回」 */
  embedded?: boolean;
};

function expiryText(expiresAt: string, expired?: boolean): string {
  const when = expiresAt ? formatDate(expiresAt) : '—';
  return expired ? `已过期（${when}）` : `有效至 ${when}`;
}

function ShareLinksManager({ connection, onClose, targetId, embedded }: ShareLinksManagerProps) {
  const [library, setLibrary] = useState<LibraryShareListItem[]>([]);
  const [taskLists, setTaskLists] = useState<TaskListShareListItem[]>([]);
  const [expiresInSeconds, setExpiresInSeconds] = useState(SHARE_TTL_OPTIONS[1].seconds);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [rotated, setRotated] = useState<LibraryShare | null>(null);
  const [filter, setFilter] = useState('');

  const reload = async () => {
    const api = createApiClient(connection);
    try {
      const [a, b] = await Promise.all([
        listLibraryShares(api).catch(() => []),
        listTaskListShares(api).catch(() => [])
      ]);
      setLibrary(targetId ? a.filter((item) => item.targetId === targetId) : a);
      setTaskLists(targetId ? b.filter((item) => item.targetId === targetId) : b);
    } catch (error) {
      setNotice(getApiErrorMessage(error, '读取分享列表失败'));
    }
  };

  useEffect(() => {
    void reload();
  }, [connection.id, connection.token, targetId]);

  const renew = async (kind: 'library' | 'taskList', id: string) => {
    setBusy(true);
    try {
      const api = createApiClient(connection);
      if (kind === 'library') {
        await renewLibraryShareById(api, id, expiresInSeconds);
      } else {
        await renewTaskListShareById(api, id, expiresInSeconds);
      }
      setNotice('已续期，链接地址不变。');
      await reload();
    } catch (error) {
      setNotice(getApiErrorMessage(error, '续期失败'));
    } finally {
      setBusy(false);
    }
  };

  const changePermission = async (id: string, permission: SharePermission) => {
    setBusy(true);
    try {
      await updateLibraryShareById(createApiClient(connection), id, { permission });
      setNotice(`已改为${permission === 'write' ? '读写' : '只读'}，链接地址不变。`);
      await reload();
    } catch (error) {
      setNotice(getApiErrorMessage(error, '修改权限失败'));
    } finally {
      setBusy(false);
    }
  };

  const rotate = async (id: string, name: string) => {
    const confirmed = await confirmAction({
      title: '重新生成分享链接',
      message: `为「${name}」重新生成链接？\n新链接权限不变；旧链接会立即失效，需要把新链接重新发给对方。`,
      confirmText: '重新生成',
      danger: true
    });
    if (!confirmed) return;
    setBusy(true);
    try {
      const created = await rotateLibraryShareById(createApiClient(connection), id, expiresInSeconds);
      setRotated(created);
      setNotice('已生成新链接（旧链接已失效）。完整链接只显示这一次，请现在复制。');
      await reload();
    } catch (error) {
      setNotice(getApiErrorMessage(error, '重新生成链接失败'));
    } finally {
      setBusy(false);
    }
  };

  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setNotice('链接已复制。');
    } catch {
      setNotice('复制失败，请手动复制链接。');
    }
  };

  const matches = (name: string) => !filter.trim() || name.toLowerCase().includes(filter.trim().toLowerCase());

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
      tokenHint?: string | null;
    }
  ) => (
    <li key={item.id}>
      <div className="share-links-page-item-main">
        <span className="share-links-page-item-name">{item.name}</span>
        {item.tokenHint && (
          <span className="share-links-page-item-meta" title="链接里 /api/shares/ 后面的前几位">· 链接 {item.tokenHint}</span>
        )}
        <span className={`share-links-page-item-meta${item.expired ? ' expired' : ''}`}>
          · {expiryText(item.expiresAt, item.expired)}
        </span>
        <span className="share-links-page-item-meta">· 查看 {item.viewCount ?? 0} 次</span>
        <span className="share-links-page-item-meta">
          · 最后查看 {item.lastViewedAt ? formatDate(item.lastViewedAt) : '—'}
        </span>
      </div>
      <div className="share-links-page-item-actions">
        {kind === 'library' ? (
          <label className="share-links-page-permission">
            权限
            <select
              value={item.permission === 'write' ? 'write' : 'read'}
              disabled={busy}
              aria-label={`权限 ${item.name}`}
              onChange={(event) => void changePermission(item.id, event.target.value as SharePermission)}
            >
              <option value="read">只读</option>
              <option value="write">读写</option>
            </select>
          </label>
        ) : (
          <span className="share-links-page-item-meta" title="测试反馈分享固定为读写，可勾选和改状态">权限 读写</span>
        )}
        <button
          type="button"
          className="btn btn-secondary"
          disabled={busy}
          aria-label={`续期 ${item.name}`}
          onClick={() => void renew(kind, item.id)}
        >续期</button>
        {kind === 'library' && (
          <button
            type="button"
            className="btn btn-secondary"
            disabled={busy}
            aria-label={`重新生成链接 ${item.name}`}
            title="旧链接找不到时用：生成新链接，旧链接失效"
            onClick={() => void rotate(item.id, item.name)}
          >重新生成链接</button>
        )}
      </div>
    </li>
  );

  const shownLibrary = library.filter((item) => matches(item.name));
  const shownTaskLists = taskLists.filter((item) => matches(item.name));

  return (
    <div className={`share-links-page${embedded ? ' embedded' : ''}`} role="region" aria-label="我的分享链接">
      <div className="share-links-page-header">
        <strong>{targetId ? '这份内容的分享链接' : '我的分享链接'}</strong>
        {!targetId && (
          <input
            className="share-links-page-filter"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="按名称筛选"
            aria-label="按名称筛选分享"
          />
        )}
        <label className="share-links-page-ttl">
          续期时长
          <select value={expiresInSeconds} onChange={(e) => setExpiresInSeconds(Number(e.target.value))}>
            {SHARE_TTL_OPTIONS.map((option) => (
              <option key={option.seconds} value={option.seconds}>{option.label}</option>
            ))}
          </select>
        </label>
        <button type="button" className="btn btn-secondary" onClick={() => void reload()}>刷新</button>
        {onClose && !embedded && <button type="button" className="btn btn-secondary" onClick={onClose}>返回</button>}
      </div>
      <div className="share-links-page-body">
        <p className="share-links-page-tip">
          这里列出你生成过的全部分享（含已过期）。可以续期（链接不变）、改只读/读写（链接不变）；
          服务端只存令牌指纹，完整链接只在生成时显示一次——找不到旧链接时点「重新生成链接」拿新链接（旧的失效）。
        </p>
        {notice && <div className="task-list-notice" role="status">{notice}</div>}
        {rotated && (
          <div className="task-list-share-url">
            <code>{rotated.url}</code>
            <span>{rotated.permission === 'write' ? '读写' : '只读'}，有效至 {formatDate(rotated.expiresAt)}</span>
            <button type="button" className="btn btn-secondary" onClick={() => void copy(rotated.url)}>复制链接</button>
          </div>
        )}
        <section className="share-links-page-section" aria-labelledby="share-links-library-title">
          <h3 id="share-links-library-title">文件/文件夹</h3>
          {shownLibrary.length === 0 ? (
            <p className="share-links-page-empty">暂无</p>
          ) : (
            <ul className="share-links-page-list">
              {shownLibrary.map((item) => renderRow('library', item))}
            </ul>
          )}
        </section>
        {(!targetId || shownTaskLists.length > 0) && (
          <section className="share-links-page-section" aria-labelledby="share-links-tasklist-title">
            <h3 id="share-links-tasklist-title">测试反馈/任务清单</h3>
            {shownTaskLists.length === 0 ? (
              <p className="share-links-page-empty">暂无</p>
            ) : (
              <ul className="share-links-page-list">
                {shownTaskLists.map((item) => renderRow('taskList', item))}
              </ul>
            )}
          </section>
        )}
      </div>
    </div>
  );
}

export default ShareLinksManager;
