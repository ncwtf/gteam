import { useEffect, useState } from 'react';
import { MIN_ZOOM, MAX_ZOOM, stepZoom, payloadFromSibling, type PreviewSibling } from '../lib/previewNav';
import { Document, TeamConnection } from '@gteam/shared';
import { fetchDocumentBytes, saveBlob, transferPercent } from '../lib/libraryFiles';
import { openPreviewWindow } from '../lib/previewWindow';
import { htmlPreviewDocument } from '../lib/sanitizeHtml';
import { canExtractInApp } from '../lib/archiveExtract';
import { linkContextFromLibraryDoc } from '../lib/markdownLinkResolve';
import { basenamePath } from '../lib/simpleMarkdown';
import { canOpenPreviewWindow, isZipArchiveName, storedPreviewKind } from '../lib/storedPreview';
import { canToggleRenderedPreview, sourceLanguage } from '../lib/syntaxHighlight';
import SimpleMarkdown from './SimpleMarkdown';
import SourceCodeView from './SourceCodeView';

function ImageZoomPreview({ url, title }: { url: string; title: string }) {
  const [zoom, setZoom] = useState(1);
  useEffect(() => {
    setZoom(1);
  }, [url]);
  return (
    <div className="preview-image-container preview-image-zoom">
      <div className="preview-image-toolbar">
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setZoom((value) => stepZoom(value, -1))} disabled={zoom <= MIN_ZOOM}>
          缩小
        </button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setZoom(1)}>
          适应窗口
        </button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setZoom((value) => stepZoom(value, 1))} disabled={zoom >= MAX_ZOOM}>
          放大
        </button>
        <span className="preview-zoom-label">{Math.round(zoom * 100)}%</span>
      </div>
      <div
        className="preview-image-stage"
        onWheel={(event) => {
          event.preventDefault();
          setZoom((value) => stepZoom(value, event.deltaY < 0 ? 1 : -1));
        }}
      >
        <img
          src={url}
          alt={title}
          className={zoom === 1 ? 'preview-image' : 'preview-image is-zoomed'}
          style={zoom === 1 ? undefined : { width: `${zoom * 100}%`, maxWidth: 'none', height: 'auto' }}
        />
      </div>
    </div>
  );
}

export function StoredFilePreview({
  document,
  connection,
  showOpenWindow = true,
  enableImageZoom = false,
  siblings,
  onExtract,
  onDocLink,
  initialHash,
  onInitialHashApplied
}: {
  document: Document;
  connection: TeamConnection;
  showOpenWindow?: boolean;
  enableImageZoom?: boolean;
  siblings?: PreviewSibling[];
  onExtract?: () => void;
  onDocLink?: (target: { path: string; hash: string | null }, opts?: { newWindow?: boolean }) => void;
  initialHash?: string | null;
  onInitialHashApplied?: () => void;
}) {
  const kind = storedPreviewKind(document);
  const needsBytes = kind === 'image' || kind === 'video' || kind === 'pdf' || kind === 'text' || kind === 'markdown' || kind === 'html';
  const [url, setUrl] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(needsBytes);
  const [loadPercent, setLoadPercent] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [savePercent, setSavePercent] = useState<number | null>(null);
  const [showSource, setShowSource] = useState(false);
  const language = sourceLanguage(document.fileName || document.title, document.mimeType);
  const extractable = canExtractInApp(document.fileName || document.title || '');

  useEffect(() => {
    if (!needsBytes) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    let objectUrl = '';
    setLoading(true);
    setLoadPercent(null);
    setError('');
    setUrl(null);
    setText('');
    setShowSource(false);
    (async () => {
      try {
        const blob = await fetchDocumentBytes(connection, document.id, undefined, (progress) => {
          if (!cancelled) setLoadPercent(transferPercent(progress));
        }, { size: typeof document.size === 'number' ? document.size : undefined });
        if (cancelled) return;
        if (kind === 'text' || kind === 'markdown' || kind === 'html') {
          setText(await blob.text());
        } else {
          objectUrl = URL.createObjectURL(blob);
          if (cancelled) {
            URL.revokeObjectURL(objectUrl);
            return;
          }
          setUrl(objectUrl);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : '读取文件失败');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [connection.serverUrl, connection.token, document.id, kind, needsBytes]);

  const save = async () => {
    setSaving(true);
    setSavePercent(null);
    setError('');
    try {
      const blob = await fetchDocumentBytes(connection, document.id, 'attachment', (progress) => {
        setSavePercent(transferPercent(progress));
      }, { size: typeof document.size === 'number' ? document.size : undefined });
      await saveBlob(blob, document.fileName || document.title || 'file');
    } catch (err) {
      setError(err instanceof Error ? err.message : '下载失败');
    } finally {
      setSaving(false);
    }
  };

  const openWindow = async () => {
    try {
      const current: PreviewSibling = {
        id: document.id,
        title: document.fileName || document.title || '预览',
        kind,
        connectionId: connection.id,
        documentId: document.id,
        fileName: document.fileName,
        mimeType: document.mimeType,
        size: typeof document.size === 'number' ? document.size : null,
        itemType: 'library',
        text: kind === 'text' || kind === 'markdown' || kind === 'html' ? text : undefined,
        relativePath: basenamePath(document.fileName || document.title || '预览'),
        linkContext: linkContextFromLibraryDoc(document)
      };
      const list = siblings && siblings.some((item) => item.id === document.id)
        ? siblings
        : [current, ...(siblings || [])];
      await openPreviewWindow(document.id, payloadFromSibling(
        list.find((item) => item.id === document.id) || current,
        list
      ));
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法打开预览窗口');
    }
  };

  const showRendered = canToggleRenderedPreview(kind) && !showSource;
  const zipName = document.fileName || document.title || '';

  return (
    <div className="preview-section">
      <div className="preview-label">
        {document.fileName || document.title}
        {document.size != null ? ` · ${document.size} 字节` : ''}
        {canToggleRenderedPreview(kind) && !loading && (
          <button
            type="button"
            className="btn-link btn-sm"
            onClick={() => setShowSource(!showSource)}
            style={{ marginLeft: 8 }}
          >
            {showSource ? '显示渲染' : '显示源码'}
          </button>
        )}
      </div>
      {error && <div className="error" role="alert">{error}</div>}
      {loading && <div className="loading">{loadPercent == null ? '下载中...' : `下载 ${loadPercent}%`}</div>}
      {kind === 'image' && url && (
        enableImageZoom
          ? <ImageZoomPreview url={url} title={document.title} />
          : (
            <div className="preview-image-container">
              <img src={url} alt={document.title} className="preview-image" />
            </div>
          )
      )}
      {kind === 'video' && url && (
        <video src={url} controls className="preview-video" />
      )}
      {kind === 'pdf' && url && (
        <iframe src={url} title={document.title} className="preview-pdf" />
      )}
      {kind === 'html' && !loading && showRendered && (
        <iframe
          className="preview-html"
          title={document.title}
          sandbox=""
          referrerPolicy="no-referrer"
          srcDoc={htmlPreviewDocument(text)}
        />
      )}
      {kind === 'markdown' && !loading && showRendered && (
        <div className="preview-markdown">
          <SimpleMarkdown
            onDocLink={onDocLink}
            initialHash={initialHash}
            onInitialHashApplied={onInitialHashApplied}
          >
            {text}
          </SimpleMarkdown>
        </div>
      )}
      {(kind === 'text' || ((kind === 'html' || kind === 'markdown') && showSource)) && !loading && (
        <SourceCodeView code={text} language={language} />
      )}
      {kind === 'archive' && (
        <div className="preview-placeholder">
          {extractable.ok
            ? '这是 zip 压缩包，可以解压到当前项目中你指定的文件夹。'
            : extractable.reason}
        </div>
      )}
      {(kind === 'office' || kind === 'download') && (
        <div className="preview-placeholder">
          {kind === 'office'
            ? 'Office 文档暂不支持在应用内预览（需要转码服务），请另存后用本地软件打开。'
            : '此文件请下载后查看。'}
        </div>
      )}
      <div className="detail-actions">
        {showOpenWindow && canOpenPreviewWindow(kind) && (
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void openWindow()} disabled={loading}>
            在新窗口打开
          </button>
        )}
        {onExtract && kind === 'archive' && (
          <button type="button" className="btn btn-secondary btn-sm" onClick={onExtract}>
            {isZipArchiveName(zipName) ? '解压到…' : '无法在应用内解压'}
          </button>
        )}
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void save()} disabled={saving}>
          {saving ? (savePercent == null ? '下载中...' : `另存 ${savePercent}%`) : '另存'}
        </button>
      </div>
    </div>
  );
}

export default StoredFilePreview;
