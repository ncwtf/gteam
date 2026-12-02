export type FileIconKind =
  | 'folder'
  | 'markdown'
  | 'text'
  | 'image'
  | 'word'
  | 'excel'
  | 'ppt'
  | 'pdf'
  | 'code'
  | 'config'
  | 'archive'
  | 'video'
  | 'unknown';

function FileTypeIcon({ kind }: { kind: FileIconKind }) {
  return (
    <svg className="file-type-svg" viewBox="0 0 16 16" aria-hidden="true">
      {kind === 'folder' && (
        <path d="M1.8 4.4h4.1L7.1 6h7.1v7.2H1.8z" />
      )}
      {kind === 'markdown' && (
        <>
          <path d="M3.5 1.8h5.4L12.5 5.4V14.2h-9z" />
          <path d="M8.9 1.8v3.6h3.6" />
          <path d="M5.4 9.2h5.2M5.4 11.3h3.4" />
        </>
      )}
      {kind === 'text' && (
        <>
          <path d="M3.5 1.8h5.4L12.5 5.4V14.2h-9z" />
          <path d="M8.9 1.8v3.6h3.6" />
          <path d="M5.4 8.2h5.2M5.4 10.3h5.2M5.4 12.2h3.2" />
        </>
      )}
      {kind === 'image' && (
        <>
          <rect x="2" y="2.4" width="12" height="11.2" rx="1.2" />
          <circle cx="5.6" cy="6" r="1" />
          <path d="M3.2 11.6 6.2 8.8l2 1.8 2.2-2.1 2.4 3.1" />
        </>
      )}
      {kind === 'word' && (
        <>
          <path d="M3.5 1.8h5.4L12.5 5.4V14.2h-9z" />
          <path d="M8.9 1.8v3.6h3.6" />
          <path d="M5.6 8.4 6.6 12h.1l1.3-3.2 1.3 3.2h.1l1-3.6" />
        </>
      )}
      {kind === 'excel' && (
        <>
          <rect x="2" y="2" width="12" height="12" rx="1.2" />
          <path d="M2 6h12M2 10h12M6.2 2v12M10 2v12" />
        </>
      )}
      {kind === 'ppt' && (
        <>
          <rect x="2" y="2.2" width="12" height="9" rx="1.2" />
          <path d="M6 14.2h4M8 11.2v3" />
        </>
      )}
      {kind === 'pdf' && (
        <>
          <path d="M3.5 1.8h5.4L12.5 5.4V14.2h-9z" />
          <path d="M8.9 1.8v3.6h3.6" />
          <path d="M5.3 9.1h2.2a1.2 1.2 0 0 1 0 2.4H5.3zM5.3 11.5V13" />
        </>
      )}
      {kind === 'code' && (
        <path d="M6 4.2 2.6 8 6 11.8M10 4.2 13.4 8 10 11.8" />
      )}
      {kind === 'config' && (
        <>
          <circle cx="8" cy="8" r="1.7" />
          <path d="M8 2.2v2.1M8 11.7v2.1M2.2 8h2.1M11.7 8h2.1M4.1 4.1l1.5 1.5M10.4 10.4l1.5 1.5M11.9 4.1 10.4 5.6M5.6 10.4 4.1 11.9" />
        </>
      )}
      {kind === 'archive' && (
        <>
          <rect x="3" y="1.8" width="10" height="12.4" rx="1.2" />
          <path d="M8 1.8v12.4M6.4 5.2h3.2M6.4 7.6h3.2" />
        </>
      )}
      {kind === 'video' && (
        <>
          <rect x="1.8" y="3" width="12.4" height="10" rx="1.2" />
          <path d="M6.6 5.8v4.4l3.8-2.2z" fill="currentColor" stroke="none" />
        </>
      )}
      {kind === 'unknown' && (
        <>
          <path d="M3.5 1.8h5.4L12.5 5.4V14.2h-9z" />
          <path d="M8.9 1.8v3.6h3.6" />
          <path d="M6.6 7.2a1.4 1.4 0 1 1 2.1 1.2c-.4.3-.6.6-.6 1.1" />
          <path d="M8 11.6v.4" />
        </>
      )}
    </svg>
  );
}

export default FileTypeIcon;
