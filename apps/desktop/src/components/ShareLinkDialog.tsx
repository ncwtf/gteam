import { useState } from 'react';
import type { TeamConnection } from '@gteam/shared';
import { createApiClient } from '../store';
import ShareLinksManager from './ShareLinksManager';
import { getApiErrorMessage } from '../lib/apiError';
import {
  SHARE_API_MISSING_MESSAGE,
  SHARE_TTL_OPTIONS,
  createLibraryShare,
  isShareApiMissing,
  renewLibraryShare,
  type LibraryShare,
  type SharePermission
} from '../lib/libraryShare';

type ShareLinkDialogProps = {
  connection: TeamConnection;
  targetType: 'document' | 'folder';
  targetId: string;
  name: string;
  onClose: () => void;
};

function ShareLinkDialog({ connection, targetType, targetId, name, onClose }: ShareLinkDialogProps) {
  const [permission, setPermission] = useState<SharePermission>('read');
  const [expiresInSeconds, setExpiresInSeconds] = useState(SHARE_TTL_OPTIONS[1].seconds);
  const [share, setShare] = useState<LibraryShare | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [listVersion, setListVersion] = useState(0);

  const handleCreate = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const created = await createLibraryShare(createApiClient(connection), targetType, targetId, permission, expiresInSeconds);
      setShare(created);
      setListVersion((v) => v + 1);
    } catch (error) {
      setShare(null);
      setNotice(isShareApiMissing(error) ? SHARE_API_MISSING_MESSAGE : getApiErrorMessage(error, '生成分享链接失败'));
    } finally {
      setBusy(false);
    }
  };

  const handleRenew = async () => {
    if (!share) return;
    setBusy(true);
    setNotice(null);
    try {
      const renewed = await renewLibraryShare(createApiClient(connection), share.token, expiresInSeconds);
      setShare(renewed);
      setNotice('已延长/修改有效期，链接地址不变。');
    } catch (error) {
      setNotice(getApiErrorMessage(error, '延长分享失败'));
    } finally {
      setBusy(false);
    }
  };

  const copyUrl = async () => {
    if (!share) return;
    try {
      await navigator.clipboard.writeText(share.url);
      setNotice('分享链接已复制。外部不用预先登记就能打开。');
    } catch {
      setNotice('复制失败，请手动复制链接。');
    }
  };

  return (
    <div className="share-link-dialog" role="dialog" aria-label="生成分享链接">
      <div className="share-link-dialog-title">
        <strong>生成分享链接</strong>
        <span>{name}</span>
        <button type="button" className="btn btn-secondary" onClick={onClose}>关闭</button>
      </div>
      <div className="share-link-dialog-row">
        <label>
          权限
          {share ? (
            <span aria-label="分享权限">权限：{share.permission === 'write' ? '读写' : '只读'}</span>
          ) : (
            <select value={permission} onChange={(event) => setPermission(event.target.value as SharePermission)} aria-label="分享权限">
              <option value="read">只读</option>
              <option value="write">读写</option>
            </select>
          )}
        </label>
        <label>
          有效期
          <select value={expiresInSeconds} onChange={(event) => setExpiresInSeconds(Number(event.target.value))} aria-label="链接有效期">
            {SHARE_TTL_OPTIONS.map((option) => (
              <option key={option.seconds} value={option.seconds}>{option.label}</option>
            ))}
          </select>
        </label>
        {!share ? (
          <button type="button" className="btn" onClick={() => void handleCreate()} disabled={busy}>
            {busy ? '正在生成…' : '生成链接'}
          </button>
        ) : (
          <button type="button" className="btn" onClick={() => void handleRenew()} disabled={busy}>
            {busy ? '正在延长…' : '延长有效期'}
          </button>
        )}
        {share && (
          <button type="button" className="btn btn-secondary" onClick={() => void copyUrl()}>复制链接</button>
        )}
      </div>
      {share && (
        <div className="task-list-share-url">
          <code>{share.url}</code>
          <span>{share.permission === 'write' ? '读写' : '只读'}，有效至 {share.expiresAt}</span>
        </div>
      )}
      <p className="share-link-dialog-hint">
        只读：外部只能查看/下载；读写：外部还能改正文、上传文件。生成后也能在下方或顶部「我的分享」里改权限、续期。
      </p>
      {notice && <div className="task-list-notice" role="status">{notice}</div>}
      <ShareLinksManager key={listVersion} connection={connection} targetId={targetId} embedded />
    </div>
  );
}

export default ShareLinkDialog;
