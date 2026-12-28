import { useEffect, useState } from 'react';
import type { TeamConnection } from '@gteam/shared';
import { formatBeijingClock } from '../lib/beijingTime';
import {
  activityStatusLabel,
  fetchAgentActivity,
  type AgentActivityItem
} from '../lib/agentActivity';
import { getApiErrorMessage } from '../lib/apiError';
import ErrorBanner from './ErrorBanner';

function AgentActivityPanel({ connection }: { connection: TeamConnection }) {
  const [items, setItems] = useState<AgentActivityItem[]>([]);
  const [gap, setGap] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [source, setSource] = useState('');

  const load = async () => {
    if (!connection.token) {
      setItems([]);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const result = await fetchAgentActivity(connection);
      setItems(result.items);
      setGap(result.unavailableReason || '');
      setSource(result.source || '');
      setUpdatedAt(Date.now());
    } catch (err) {
      setError(getApiErrorMessage(err, '加载代理动态失败'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => { void load(); }, 15000);
    return () => window.clearInterval(timer);
  }, [connection.id, connection.token, connection.teamId]);

  return (
    <div>
      <div className="card" style={{ marginBottom: 16 }}>
        <div className="card-title">代理动态</div>
        <div className="card-content" style={{ color: 'var(--text-secondary)', lineHeight: 1.6, marginBottom: 12 }}>
          读取 GET /api/agents/activity（或同等的 GET /api/mcp/sessions），查看已连接 AI 当前在做什么。
        </div>
        <div className="detail-actions">
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()} disabled={loading || !connection.token}>
            {loading ? '刷新中...' : '刷新'}
          </button>
          {updatedAt && (
            <span style={{ color: 'var(--text-secondary)', fontSize: 12 }}>
              更新于 {formatBeijingClock(updatedAt)}
              {source ? ` · ${source}` : ''}
            </span>
          )}
        </div>
      </div>

      <ErrorBanner message={error} />
      {gap && (
        <div className="card" style={{ marginBottom: 16, background: 'var(--bg-secondary)', color: 'var(--text-secondary)', lineHeight: 1.6 }}>
          {gap}
        </div>
      )}

      {loading && items.length === 0 && <div className="loading">加载代理动态...</div>}
      {!loading && !gap && items.length === 0 && (
        <div className="card-content">当前没有进行中的代理活动。</div>
      )}

      {items.map((item) => (
        <article key={item.id} className="card" style={{ marginBottom: 12 }}>
          <div className="card-title">{item.agentName} · {activityStatusLabel(item.status)}</div>
          <p className="card-content">{item.summary}</p>
          {item.detail && <p className="card-content" style={{ color: 'var(--text-secondary)' }}>{item.detail}</p>}
          <p className="card-content" style={{ color: 'var(--text-secondary)', fontSize: 12 }}>
            {item.projectName ? `项目组：${item.projectName}` : item.projectId ? `项目组 ID：${item.projectId}` : '未绑定项目组'}
            {item.updatedAt ? ` · ${item.updatedAt}` : ''}
          </p>
        </article>
      ))}
    </div>
  );
}

export default AgentActivityPanel;
