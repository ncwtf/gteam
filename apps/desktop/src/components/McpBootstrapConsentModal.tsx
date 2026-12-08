/** 已废弃：见 mcpBootstrapConsent.ts。App 已不再挂载本弹窗。
 */
import Modal from './Modal';
import type { PendingBootstrap } from '../lib/mcpBootstrapConsent';

function McpBootstrapConsentModal({
  request,
  onAgree,
  onDecline,
  onDismiss
}: {
  request: PendingBootstrap;
  onAgree: () => void;
  onDecline: () => void;
  onDismiss: () => void;
}) {
  return (
    <Modal title="首次连接：是否允许修改这个仓库？" onClose={onDismiss}>
      <div className="card-content" style={{ lineHeight: 1.6, marginBottom: 16 }}>
        MCP 第一次连到这个项目时，需要在仓库里写入规则文件。只有你点「同意写入」之后才会改文件。
        点「不同意」或先关掉窗口，仓库会保持原样。
      </div>
      <div className="card-content" style={{ marginBottom: 12, wordBreak: 'break-all' }}>
        仓库：{request.root}
      </div>
      <ul style={{ margin: '0 0 16px', paddingLeft: 20, lineHeight: 1.6 }}>
        {request.changes.map((change) => (
          <li key={`${change.path}:${change.action}`}>
            <code>{change.path}</code>：{change.detail}
          </li>
        ))}
      </ul>
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
        <button type="button" className="btn btn-secondary" onClick={onDecline}>不同意</button>
        <button type="button" className="btn btn-primary" onClick={onAgree}>同意写入</button>
      </div>
    </Modal>
  );
}

export default McpBootstrapConsentModal;
