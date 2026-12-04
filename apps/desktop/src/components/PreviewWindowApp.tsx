import { useEffect, useState } from 'react';
import { parsePreviewHash, readPreviewPayload, type PreviewPayload } from '../lib/previewWindow';
import { sanitizeHtml } from '../lib/sanitizeHtml';
import { canToggleRenderedPreview, sourceLanguage } from '../lib/syntaxHighlight';
import { useStore } from '../store';
import SimpleMarkdown from './SimpleMarkdown';
import SourceCodeView from './SourceCodeView';
import StoredFilePreview from './StoredFilePreview';

function TextPreview({ payload }: { payload: PreviewPayload }) {
  const [showSource, setShowSource] = useState(false);
  const kind = payload.kind || 'text';
  const text = payload.text || '';
  const title = payload.title || payload.fileName || '预览';
  const language = sourceLanguage(payload.fileName || payload.title, payload.mimeType);
  const canToggle = canToggleRenderedPreview(kind);
  const showRendered = canToggle && !showSource;
  return (
    <div className="preview-section">
      <div className="preview-label">
        {title}
        {canToggle && (
          <button type="button" className="btn-link btn-sm" onClick={() => setShowSource(!showSource)} style={{ marginLeft: 8 }}>
            {showSource ? '显示渲染' : '显示源码'}
          </button>
        )}
      </div>
      {kind === 'html' && showRendered && (
        <iframe className="preview-html" title={title} sandbox="" referrerPolicy="no-referrer" srcDoc={sanitizeHtml(text)} />
      )}
      {kind === 'markdown' && showRendered && (
        <div className="preview-markdown">
          <SimpleMarkdown>{text}</SimpleMarkdown>
        </div>
      )}
      {(!canToggle || showSource || (kind !== 'html' && kind !== 'markdown')) && (
        <SourceCodeView code={text} language={language} />
      )}
    </div>
  );
}

function PreviewWindowApp() {
  const previewId = parsePreviewHash(window.location.hash);
  const payload = previewId ? readPreviewPayload(previewId) : null;
  const connections = useStore((state) => state.connections);
  const [hydrated, setHydrated] = useState(() => useStore.persist.hasHydrated());

  useEffect(() => {
    if (useStore.persist.hasHydrated()) setHydrated(true);
    return useStore.persist.onFinishHydration(() => setHydrated(true));
  }, []);

  const title = payload?.title || '预览';
  useEffect(() => {
    document.title = title;
  }, [title]);

  if (!payload) {
    return <div className="preview-window-page"><div className="preview-placeholder">预览已失效，请在主窗口重新打开。</div></div>;
  }

  const connection = payload.connectionId
    ? connections.find((item) => item.id === payload.connectionId)
    : undefined;

  if (payload.documentId) {
    if (!hydrated) return <div className="preview-window-page"><div className="loading">正在恢复登录状态...</div></div>;
    if (!connection) {
      return <div className="preview-window-page"><div className="preview-placeholder">找不到对应的团队连接，请重新登录后再打开预览。</div></div>;
    }
    return (
      <div className="preview-window-page">
        <div className="preview-header">
          <h3 className="preview-title">{payload.title}</h3>
        </div>
        <StoredFilePreview document={{
          id: payload.documentId,
          title: payload.title,
          fileName: payload.fileName,
          mimeType: payload.mimeType || undefined,
          size: payload.size ?? undefined,
          kind: 'file'
        } as any} connection={connection} showOpenWindow={false} />
      </div>
    );
  }

  return (
    <div className="preview-window-page">
      <div className="preview-header">
        <h3 className="preview-title">{payload.title}</h3>
      </div>
      <TextPreview payload={payload} />
    </div>
  );
}

export default PreviewWindowApp;
