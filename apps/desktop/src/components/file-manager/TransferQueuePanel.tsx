import { transferPercent } from '../../lib/libraryFiles';
import type { TransferItem } from './types';

interface TransferQueuePanelProps {
  transfers: TransferItem[];
  collapsed: boolean;
  onToggleCollapsed: (collapsed: boolean) => void;
  onClearCompleted: () => void;
  onCancel: (id: string) => void;
  onRetry: (id: string) => void;
}

export default function TransferQueuePanel({
  transfers,
  collapsed,
  onToggleCollapsed,
  onClearCompleted,
  onCancel,
  onRetry
}: TransferQueuePanelProps) {
  if (transfers.length === 0) return null;

  return (
    <div className={`transfer-panel${collapsed ? ' collapsed' : ''}`} aria-live="polite">
      <div className="transfer-panel-head">
        <span>传输（{transfers.length}）</span>
        <div className="transfer-panel-head-actions">
          <button
            type="button"
            onClick={() => onToggleCollapsed(!collapsed)}
          >
            {collapsed ? '展开' : '折叠'}
          </button>
          <button
            type="button"
            onClick={onClearCompleted}
          >
            清除已完成
          </button>
        </div>
      </div>
      {transfers.map((item) => {
        const percent = transferPercent(item);
        const statusText = item.status === 'queued'
          ? '等待'
          : item.status === 'done'
            ? '完成'
            : item.status === 'cancelled'
              ? '已取消'
              : item.status === 'error'
                ? (item.error || '失败')
                : percent == null
                  ? '上传中'
                  : `${percent}%`;
        return (
          <div key={item.id} className={`transfer-row ${item.status}`}>
            <span className="transfer-name">{item.name}</span>
            <span className="transfer-status">{statusText}</span>
            <span className="transfer-actions">
              {(item.status === 'active' || item.status === 'queued') && (
                <button type="button" onClick={() => onCancel(item.id)}>取消</button>
              )}
              {item.status === 'error' && item.resumable && (
                <button type="button" onClick={() => onRetry(item.id)}>重试</button>
              )}
              {item.status === 'error' && item.sessionId && (
                <button type="button" onClick={() => onCancel(item.id)}>取消</button>
              )}
            </span>
            {item.status === 'active' && percent != null && (
              <span className="transfer-bar" aria-hidden="true">
                <span style={{ width: `${percent}%` }} />
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}
