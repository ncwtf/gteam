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
  libraryParentFromLocation,
  linkContextFromLibraryDoc,
  matchByMarkdownLink,
  resolveLinkLocation,
  type PreviewLinkContext
} from '../lib/markdownLinkResolve';
import { libraryListPath } from '../lib/libraryFiles';
import { listProjectFolders } from '../lib/libraryFolders';
import { normalizeDocument } from '../lib/normalize';
import { basenamePath, resolveMarkdownLinkPath } from '../lib/simpleMarkdown';
import { htmlPreviewDocument } from '../lib/sanitizeHtml';
import { restoreConnection } from '../lib/session';
import { canOpenPreviewWindow, storedPreviewKind } from '../lib/storedPreview';
import { canToggleRenderedPreview, sourceLanguage } from '../lib/syntaxHighlight';
import { createApiClient, legacyTokenSnapshot, useStore } from '../store';
import type { Document, TeamConnection } from '@gteam/shared';
import { resolvePreviewWindowIssue } from '../lib/previewWindowState';
import ErrorBoundary from './ErrorBoundary';
import SimpleMarkdown from './SimpleMarkdown';
import SourceCodeView from './SourceCodeView';
import StoredFilePreview from './StoredFilePreview';

function siblingRelativePath(item: PreviewSibling): string {
  if (item.relativePath) return String(item.relativePath).replace(/\\/g, '/');
  return basenamePath(String(item.fileName || item.title || ''));
}

function matchSiblingMarkdown(
  siblings: PreviewSibling[],
  linkPath: string,
  currentFilePath: string
): PreviewSibling | null {
  const candidates = siblings.map((item) => ({ item, path: siblingRelativePath(item) }));
  return matchByMarkdownLink(candidates, currentFilePath, linkPath);
}

function markdownFileNameOf(doc: Document): string {
  return basenamePath(String(doc.kind === 'file' ? (doc.fileName || doc.title || '') : (doc.title || doc.fileName || '')));
}

async function fetchMarkdownSiblingByLink(input: {
  connection: TeamConnection;
  linkContext: PreviewLinkContext;
  currentFilePath: string;
  linkPath: string;
}): Promise<PreviewSibling | null> {
  // 位置上溯按「当前文件夹」计，不能把 relativePath 里的目录前缀再叠一层
  const resolved = resolveMarkdownLinkPath(basenamePath(input.currentFilePath), input.linkPath);
  const folders = await listProjectFolders(input.connection, input.linkContext.projectId);
  const target = resolveLinkLocation(input.linkContext.location, resolved, folders);
  if (!target) return null;
  const parent = libraryParentFromLocation(target.location);
  if (!parent) return null;
  const api = createApiClient(input.connection);
  const res = await api.get(libraryListPath(input.linkContext.projectId, parent));
  if (res.data?.success === false) throw new Error(res.data.error || '读取文档失败');
  const docs = (Array.isArray(res.data?.data) ? res.data.data : []).map(normalizeDocument) as Document[];
  const want = target.fileName.toLowerCase();
  const doc = docs.find((item) => markdownFileNameOf(item).toLowerCase() === want);
  if (!doc) return null;
  const kind = storedPreviewKind({
    fileName: doc.fileName,
    title: doc.title,
    mimeType: doc.mimeType
  });
  if (!canOpenPreviewWindow(kind)) return null;
  const title = doc.kind === 'file' ? (doc.fileName || doc.title) : doc.title;
  const body = typeof doc.content === 'string' ? doc.content : '';
  const linkContext = linkContextFromLibraryDoc(doc);
  const relativePath = siblingRelativePath({
    id: doc.id,
    title,
    kind,
    fileName: doc.fileName || title,
    relativePath: target.fileName
  } as PreviewSibling);
  if (doc.kind !== 'file' && body) {
    return {
      id: `library-${doc.id}`,
      title,
      kind: kind === 'markdown' || kind === 'html' || kind === 'text' ? kind : 'markdown',
      connectionId: input.connection.id,
      text: body,
      fileName: title,
      itemType: 'library',
      relativePath,
      linkContext
    };
  }
  return {
    id: doc.id,
    title: doc.fileName || doc.title || '预览',
    kind,
    connectionId: input.connection.id,
    documentId: doc.id,
    fileName: doc.fileName,
    mimeType: doc.mimeType,
    size: typeof doc.size === 'number' ? doc.size : null,
    itemType: 'library',
    relativePath,
    linkContext
  };
}

function TextPreview({
  payload,
  siblings,
  initialHash,
  onInitialHashApplied,
  onOpenSibling,
  onResolveDocLink
}: {
  payload: PreviewPayload;
  siblings: PreviewSibling[];
  initialHash?: string | null;
  onInitialHashApplied?: () => void;
  onOpenSibling: (sibling: PreviewSibling, hash?: string | null) => void;
  onResolveDocLink?: (target: { path: string; hash: string | null }) => void;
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
        <iframe className="preview-html" title={title} sandbox="" referrerPolicy="no-referrer" srcDoc={htmlPreviewDocument(text)} />
      )}
      {kind === 'markdown' && showRendered && (
        <div className="preview-markdown">
          <SimpleMarkdown
            initialHash={initialHash}
            onInitialHashApplied={onInitialHashApplied}
            onDocLink={(target) => {
              const currentPath = payload.relativePath || payload.fileName || payload.title || '';
              const next = matchSiblingMarkdown(siblings, target.path, currentPath);
              if (next) {
                onOpenSibling(next, target.hash);
                return;
              }
              onResolveDocLink?.(target);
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
  const [tokenRetrySeq, setTokenRetrySeq] = useState(0);

  const closePreviewWindow = () => {
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      void import('@tauri-apps/api/window')
        .then(({ getCurrentWindow }) => getCurrentWindow().close())
        .catch(() => window.close());
      return;
    }
    window.close();
  };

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
  }, [hydrated, payload?.connectionId, payload?.documentId, connections, tokenRetrySeq]);

  const siblings = (payload?.siblings || []) as PreviewSibling[];
  const currentId = previewId || '';
  const previous = currentId ? neighborSibling(siblings, currentId, -1) : null;
  const next = currentId ? neighborSibling(siblings, currentId, 1) : null;

  const goTo = (sibling: PreviewSibling | null, hash?: string | null, list?: PreviewSibling[]) => {
    if (!sibling || !payload) return;
    const nextList = list || siblings;
    const merged = nextList.some((item) => item.id === sibling.id)
      ? nextList
      : [...nextList, sibling];
    if (hash) setPendingDocHash({ id: sibling.id, hash });
    else setPendingDocHash((current) => (current?.id === sibling.id ? current : null));
    applyPreview(sibling.id, payloadFromSibling(sibling, merged));
  };

  const resolveDocLink = (target: { path: string; hash: string | null }) => {
    if (!payload) return;
    const currentPath = payload.relativePath || payload.fileName || payload.title || '';
    const local = matchSiblingMarkdown(siblings, target.path, currentPath);
    if (local) {
      goTo(local, target.hash);
      return;
    }
    const linkContext = payload.linkContext;
    const connection = payload.connectionId
      ? useStore.getState().connections.find((item) => item.id === payload.connectionId)
      : undefined;
    if (!linkContext || !connection?.token) return;
    void fetchMarkdownSiblingByLink({
      connection,
      linkContext,
      currentFilePath: currentPath,
      linkPath: target.path
    }).then((found) => {
      if (!found) return;
      goTo(found, target.hash, siblings);
    }).catch(() => {});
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

  const connection = payload?.connectionId
    ? connections.find((item) => item.id === payload.connectionId)
    : undefined;

  const issue = resolvePreviewWindowIssue({
    payload,
    hydrated,
    hasConnection: Boolean(connection),
    hasToken: Boolean(connection?.token),
    tokenMissing
  });

  if (issue) {
    return (
      <div className="preview-window-page">
        <div className="preview-error-panel" role="alert">
          <h3 className="preview-error-title">{issue.title}</h3>
          <p className="preview-error-message">{issue.message}</p>
          <div className="preview-error-actions">
            {issue.canRetry && (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setTokenMissing(false);
                  setTokenRetrySeq((n) => n + 1);
                }}
              >
                重试读取令牌
              </button>
            )}
            <button type="button" className="btn btn-secondary" onClick={closePreviewWindow}>
              关闭窗口
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!payload) return null;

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
    if (!connection || !connection.token || !tokenReady) {
      return <div className="preview-window-page"><div className="loading">正在读取登录令牌...</div></div>;
    }
    const storedHash = pendingDocHash?.id === currentId ? pendingDocHash.hash : null;
    return (
      <div className="preview-window-page">
        <div className="preview-header">
          <h3 className="preview-title">{payload.title}</h3>
          {nav}
        </div>
        <ErrorBoundary title="文档预览渲染异常" resetKey={payload.documentId} compact>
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
            resolveDocLink(target);
          }}
        />
        </ErrorBoundary>
      </div>
    );
  }

  return (
    <div className="preview-window-page">
      <div className="preview-header">
        <h3 className="preview-title">{payload.title}</h3>
        {nav}
      </div>
      <ErrorBoundary title="文档预览渲染异常" resetKey={currentId} compact>
        <TextPreview
          key={currentId}
        payload={payload}
        siblings={siblings}
        initialHash={pendingDocHash?.id === currentId ? pendingDocHash.hash : null}
        onInitialHashApplied={() => setPendingDocHash((current) => (current?.id === currentId ? null : current))}
        onOpenSibling={goTo}
        onResolveDocLink={resolveDocLink}
        />
      </ErrorBoundary>
    </div>
  );
}

export default PreviewWindowApp;
