import { useEffect, useState } from 'react';
import {
  parsePreviewHash,
  previewHash,
  readPreviewPayload,
  savePreviewPayload,
  PREVIEW_OPEN_EVENT,
  type PreviewOpenEvent,
  type PreviewPayload
} from '../lib/previewWindow';
import { neighborSibling, payloadFromSibling, type PreviewSibling } from '../lib/previewNav';
import {
  basenamePath,
  findByResolvedPath,
  resolveMarkdownLinkPath
} from '../lib/simpleMarkdown';
import { sanitizeHtml } from '../lib/sanitizeHtml';
import { restoreConnection } from '../lib/session';
import { canToggleRenderedPreview, sourceLanguage } from '../lib/syntaxHighlight';
import { legacyTokenSnapshot, useStore } from '../store';
import SimpleMarkdown from './SimpleMarkdown';
import SourceCodeView from './SourceCodeView';
import StoredFilePreview from './StoredFilePreview';

function siblingRelativePath(item: PreviewSibling): string {
  const raw = item.fileName || item.title || '';
  return basenamePath(String(raw));
}

function matchSiblingMarkdown(
  siblings: PreviewSibling[],
  linkPath: string,
  currentFilePath: string
): PreviewSibling | null {
  const resolved = resolveMarkdownLinkPath(currentFilePath, linkPath);
  const candidates = siblings.map((item) => ({ item, path: siblingRelativePath(item) }));
  return findByResolvedPath(candidates, resolved)?.item || null;
}

function TextPreview({
  payload,
  siblings,
  initialHash,
  onInitialHashApplied,
  onOpenSibling
}: {
  payload: PreviewPayload;
  siblings: PreviewSibling[];
  initialHash?: string | null;
  onInitialHashApplied?: () => void;
  onOpenSibling: (sibling: PreviewSibling, hash?: string | null) => void;
}) {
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
          <SimpleMarkdown
            initialHash={initialHash}
            onInitialHashApplied={onInitialHashApplied}
            onDocLink={(target) => {
              const currentPath = payload.fileName || payload.title || '';
              const next = matchSiblingMarkdown(siblings, target.path, currentPath);
              if (!next) return;
              onOpenSibling(next, target.hash);
            }}
          >
            {text}
          </SimpleMarkdown>
        </div>
      )}
      {(!canToggle || showSource || (kind !== 'html' && kind !== 'markdown')) && (
        <SourceCodeView code={text} language={language} />
      )}
    </div>
  );
}

function PreviewWindowApp() {
  const initialId = parsePreviewHash(window.location.hash);
  const [previewId, setPreviewId] = useState(initialId);
  const [payload, setPayload] = useState<PreviewPayload | null>(() => (
    initialId ? readPreviewPayload(initialId) : null
  ));
  const [pendingDocHash, setPendingDocHash] = useState<{ id: string; hash: string } | null>(() => {
    const initial = initialId ? readPreviewPayload(initialId) : null;
    if (initialId && initial?.initialHash) return { id: initialId, hash: initial.initialHash };
    return null;
  });
  const connections = useStore((state) => state.connections);
  const [hydrated, setHydrated] = useState(() => useStore.persist.hasHydrated());
  const [tokenReady, setTokenReady] = useState(false);
  const [tokenMissing, setTokenMissing] = useState(false);

  const applyPreview = (id: string, next: PreviewPayload) => {
    savePreviewPayload(id, next);
    setPreviewId(id);
    setPayload(next);
    if (next.initialHash) {
      setPendingDocHash({ id, hash: next.initialHash });
    }
    const hash = previewHash(id);
    if (window.location.hash !== hash) {
      window.history.replaceState(null, '', hash);
    }
  };

  useEffect(() => {
    if (useStore.persist.hasHydrated()) setHydrated(true);
    return useStore.persist.onFinishHydration(() => setHydrated(true));
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    import('@tauri-apps/api/event').then(({ listen }) => {
      if (cancelled) return;
      return listen<PreviewOpenEvent>(PREVIEW_OPEN_EVENT, (event) => {
        applyPreview(event.payload.id, event.payload.payload);
      });
    }).then((fn) => {
      if (!fn) return;
      if (cancelled) fn();
      else unlisten = fn;
    }).catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  // 主窗口把 token 放在系统密钥链里，persist 里是空的。新窗口必须自己恢复令牌，
  // 否则 StoredFilePreview 请求会变成「未提供认证令牌」。
  useEffect(() => {
    if (!hydrated || !payload?.connectionId || !payload.documentId) {
      setTokenReady(false);
      setTokenMissing(false);
      return;
    }
    let cancelled = false;
    const connection = useStore.getState().connections.find((item) => item.id === payload.connectionId);
    if (!connection) {
      setTokenReady(false);
      setTokenMissing(true);
      return;
    }
    if (connection.token) {
      setTokenReady(true);
      setTokenMissing(false);
      return;
    }
    setTokenReady(false);
    setTokenMissing(false);
    restoreConnection(connection, legacyTokenSnapshot)
      .then((restored) => {
        if (cancelled) return;
        if (restored.status === 'ready' && restored.token) {
          useStore.getState().updateConnection(connection.id, {
            token: restored.token,
            ...(restored.email ? { email: restored.email } : {})
          });
          useStore.getState().setTokenRestore(connection.id, 'ready');
          setTokenReady(true);
          setTokenMissing(false);
          return;
        }
        setTokenMissing(true);
        setTokenReady(false);
      })
      .catch(() => {
        if (cancelled) return;
        setTokenMissing(true);
        setTokenReady(false);
      });
    return () => {
      cancelled = true;
    };
  }, [hydrated, payload?.connectionId, payload?.documentId, connections]);

  const siblings = (payload?.siblings || []) as PreviewSibling[];
  const currentId = previewId || '';
  const previous = currentId ? neighborSibling(siblings, currentId, -1) : null;
  const next = currentId ? neighborSibling(siblings, currentId, 1) : null;

  const goTo = (sibling: PreviewSibling | null, hash?: string | null) => {
    if (!sibling || !payload) return;
    if (hash) setPendingDocHash({ id: sibling.id, hash });
    else setPendingDocHash((current) => (current?.id === sibling.id ? current : null));
    applyPreview(sibling.id, payloadFromSibling(sibling, siblings));
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        goTo(previous);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        goTo(next);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [previous, next, payload, currentId]);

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

  const nav = siblings.length > 1 ? (
    <div className="preview-nav">
      <button type="button" className="btn btn-secondary btn-sm" disabled={!previous} onClick={() => goTo(previous)}>
        上一个
      </button>
      <span className="preview-nav-index">
        {siblings.findIndex((item) => item.id === currentId) + 1}/{siblings.length}
      </span>
      <button type="button" className="btn btn-secondary btn-sm" disabled={!next} onClick={() => goTo(next)}>
        下一个
      </button>
    </div>
  ) : null;

  if (payload.documentId) {
    if (!hydrated) {
      return <div className="preview-window-page"><div className="loading">正在恢复登录状态...</div></div>;
    }
    if (!connection) {
      return <div className="preview-window-page"><div className="preview-placeholder">找不到对应的团队连接，请重新登录后再打开预览。</div></div>;
    }
    if (tokenMissing && !connection.token) {
      return <div className="preview-window-page"><div className="preview-placeholder">新窗口未能读取登录令牌，请在主窗口确认已登录后重试。</div></div>;
    }
    if (!connection.token || !tokenReady) {
      return <div className="preview-window-page"><div className="loading">正在读取登录令牌...</div></div>;
    }
    const storedHash = pendingDocHash?.id === currentId ? pendingDocHash.hash : null;
    return (
      <div className="preview-window-page">
        <div className="preview-header">
          <h3 className="preview-title">{payload.title}</h3>
          {nav}
        </div>
        <StoredFilePreview
          document={{
            id: payload.documentId,
            title: payload.title,
            fileName: payload.fileName,
            mimeType: payload.mimeType || undefined,
            size: payload.size ?? undefined,
            kind: 'file'
          } as any}
          connection={connection}
          showOpenWindow={false}
          enableImageZoom
          key={payload.documentId}
          siblings={siblings}
          initialHash={storedHash}
          onInitialHashApplied={() => setPendingDocHash((current) => (current?.id === currentId ? null : current))}
          onDocLink={(target) => {
            const currentPath = payload.fileName || payload.title || '';
            const next = matchSiblingMarkdown(siblings, target.path, currentPath);
            if (!next) return;
            goTo(next, target.hash);
          }}
        />
      </div>
    );
  }

  return (
    <div className="preview-window-page">
      <div className="preview-header">
        <h3 className="preview-title">{payload.title}</h3>
        {nav}
      </div>
      <TextPreview
        key={currentId}
        payload={payload}
        siblings={siblings}
        initialHash={pendingDocHash?.id === currentId ? pendingDocHash.hash : null}
        onInitialHashApplied={() => setPendingDocHash((current) => (current?.id === currentId ? null : current))}
        onOpenSibling={goTo}
      />
    </div>
  );
}

export default PreviewWindowApp;
