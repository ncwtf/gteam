import { useEffect, useState } from 'react';
import type { TeamConnection } from '@gteam/shared';
import { createApiClient } from '../store';
import { getApiErrorMessage } from '../lib/apiError';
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

  return (
    <div className="share-links-manager" role="dialog" aria-label="我的分享链接">
      <div className="share-link-dialog-title">
        <strong>我的分享链接</strong>
        <label>
          续期时长
          <select value={expiresInSeconds} onChange={(e) => setExpiresInSeconds(Number(e.target.value))}>
            {SHARE_TTL_OPTIONS.map((option) => (
              <option key={option.seconds} value={option.seconds}>{option.label}</option>
            ))}
          </select>
        </label>
        <button type="button" className="btn btn-secondary" onClick={() => void reload()}>刷新</button>
        <button type="button" className="btn btn-secondary" onClick={onClose}>关闭</button>
      </div>
      <p className="share-links-manager-hint">
        完整链接仅在创建时返回一次；此处按记录管理目标、权限与过期，可续期，不回显令牌。
      </p>
      {notice && <div className="task-list-notice" role="status">{notice}</div>}
      <div className="share-links-manager-body">
        <section>
          <h3>文件 / 文件夹分享</h3>
          {library.length === 0 ? <p>暂无</p> : (
            <ul>
              {library.map((item) => (
                <li key={item.id}>
                  <div>
                    <strong>{item.name}</strong>
                    {' · '}
                    {item.permission === 'write' ? '读写' : '只读'}
                    {' · '}
                    {item.expired ? '已过期' : `有效至 ${item.expiresAt}`}
                  </div>
                  <div>
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={() => {
                        setBusy(true);
                        void renewLibraryShareById(createApiClient(connection), item.id, expiresInSeconds)
                          .then(() => {
                            setNotice('已续期（链接地址不变；完整 URL 请用创建时保存的那份）。');
                            return reload();
                          })
                          .catch((error) => setNotice(getApiErrorMessage(error, '续期失败')))
                          .finally(() => setBusy(false));
                      }}
                    >续期</button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section>
          <h3>测试反馈 / 任务清单分享</h3>
          {taskLists.length === 0 ? <p>暂无</p> : (
            <ul>
              {taskLists.map((item) => (
                <li key={item.id}>
                  <div>
                    <strong>{item.name}</strong>
                    {' · '}
                    {item.permission === 'write' ? '读写' : '只读'}
                    {' · '}
                    {item.expired ? '已过期' : `有效至 ${item.expiresAt}`}
                  </div>
                  <div>
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={() => {
                        setBusy(true);
                        void renewTaskListShareById(createApiClient(connection), item.id, expiresInSeconds)
                          .then(() => {
                            setNotice('已续期（链接地址不变；完整 URL 请用创建时保存的那份）。');
                            return reload();
                          })
                          .catch((error) => setNotice(getApiErrorMessage(error, '续期失败')))
                          .finally(() => setBusy(false));
                      }}
                    >续期</button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

export default ShareLinksManager;
