import { useState } from 'react';
import type { TeamConnection } from '@gteam/shared';
import { submitFeedback } from '../lib/feedback';
import ErrorBanner from './ErrorBanner';
import Modal from './Modal';

function FeedbackModal({
  connection,
  onClose
}: {
  connection: TeamConnection;
  onClose: () => void;
}) {
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [issueUrl, setIssueUrl] = useState('');

  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      const result = await submitFeedback(connection, { title, body });
      setIssueUrl(result.issueUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : '提交反馈失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="意见反馈" onClose={onClose}>
      <ErrorBanner message={error} />
      {issueUrl ? (
        <div style={{ lineHeight: 1.6 }}>
          <p>已提交，感谢反馈。</p>
          <p style={{ wordBreak: 'break-all' }}>
            Issue：{' '}
            <a href={issueUrl} target="_blank" rel="noreferrer" onClick={(event) => {
              event.preventDefault();
              void import('@tauri-apps/plugin-shell').then(({ open }) => open(issueUrl)).catch(() => {
                window.open(issueUrl, '_blank');
              });
            }}>
              {issueUrl}
            </a>
          </p>
          <p style={{ color: 'var(--text-secondary)', fontSize: 13 }}>
            反馈落在私有仓库，软件里不做列表。可打开上面的链接查看。
          </p>
          <div className="detail-actions" style={{ marginTop: 16 }}>
            <button type="button" className="btn" onClick={onClose}>完成</button>
          </div>
        </div>
      ) : (
        <>
          <div className="form-group">
            <label>标题</label>
            <input
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              maxLength={120}
              disabled={busy}
              placeholder="一句话概括"
            />
          </div>
          <div className="form-group">
            <label>内容</label>
            <textarea
              value={body}
              onChange={(event) => setBody(event.target.value)}
              rows={8}
              maxLength={8000}
              disabled={busy}
              placeholder="描述问题或建议"
            />
          </div>
          <div className="detail-actions" style={{ marginTop: 16 }}>
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>取消</button>
            <button type="button" className="btn" onClick={() => void submit()} disabled={busy || !title.trim() || !body.trim()}>
              {busy ? '提交中...' : '提交'}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}

export default FeedbackModal;
