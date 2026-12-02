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

function Page({
  body,
  fold,
  edge,
  children
}: {
  body: string;
  fold: string;
  edge?: string;
  children?: React.ReactNode;
}) {
  return (
    <>
      <path
        fill={body}
        stroke={edge}
        strokeWidth={edge ? 0.7 : 0}
        d="M3.1 1.3h5.6L13 5.6v8.6c0 .5-.4.8-.9.8H4c-.5 0-.9-.3-.9-.8V2.1c0-.5.4-.8.9-.8z"
      />
      <path fill={fold} d="M8.7 1.5v4.1H12.8z" />
      {children}
    </>
  );
}

function Band({ color }: { color: string }) {
  return <path fill={color} d="M3.15 9.15h9.7V14c0 .4-.35.7-.8.7H3.95c-.45 0-.8-.3-.8-.7V9.15z" />;
}

function Mark({ children, y = 12.7, size = 5.6 }: { children: string; y?: number; size?: number }) {
  return (
    <text
      x="8.05"
      y={y}
      textAnchor="middle"
      fontSize={size}
      fontWeight="700"
      fontFamily="ui-sans-serif, system-ui, sans-serif"
      fill="#fff"
    >
      {children}
    </text>
  );
}

function FileTypeIcon({ kind }: { kind: FileIconKind }) {
  return (
    <svg className="file-type-svg" viewBox="0 0 16 16" aria-hidden="true">
      {kind === 'folder' && (
        <>
          <path fill="#C88912" d="M1.1 5.6V4.1c0-.7.5-1.2 1.2-1.2h3.1c.3 0 .5.1.7.3l.9 1h6.6c.7 0 1.2.5 1.2 1.2v.2H1.1z" />
          <path fill="#F5C451" d="M1 6h14v7.2c0 .8-.6 1.4-1.3 1.4H2.3C1.6 14.6 1 14 1 13.2V6z" />
          <path fill="#FFE3A3" d="M1.3 6.3h13.4v1.1H1.3z" />
        </>
      )}
      {kind === 'markdown' && (
        <Page body="#EEF2FF" fold="#C7D2FE" edge="#C7D2FE">
          <Band color="#4338CA" />
          <Mark>M</Mark>
        </Page>
      )}
      {kind === 'text' && (
        <Page body="#F8FAFC" fold="#E2E8F0" edge="#CBD5E1">
          <rect x="5" y="6.3" width="6.2" height="1" rx="0.4" fill="#64748B" />
          <rect x="5" y="8.3" width="6.2" height="1" rx="0.4" fill="#64748B" />
          <rect x="5" y="10.3" width="4" height="1" rx="0.4" fill="#94A3B8" />
        </Page>
      )}
      {kind === 'image' && (
        <>
          <rect x="1.3" y="2.2" width="13.4" height="11.6" rx="1.6" fill="#3B82C4" />
          <circle cx="5" cy="5.5" r="1.25" fill="#FDE68A" />
          <path fill="#86EFAC" d="M1.6 10.2c1.5-1.7 2.7-2.4 3.8-2.2 1.3.2 1.9 1.3 3.1 1.3 1.3 0 2.1-1.5 3.5-1.5 1 .1 2 .8 2.7 1.7v2.7c0 .7-.5 1.2-1.2 1.2H2.8c-.7 0-1.2-.5-1.2-1.2v-2z" />
          <path fill="#16A34A" d="M8.2 9.6c1.1 0 2-1.2 3.2-1.2 1 .1 1.9.7 2.6 1.5v2.5c0 .6-.4 1.1-1 1.1H9.2L8.2 9.6z" />
        </>
      )}
      {kind === 'word' && (
        <Page body="#F8FAFC" fold="#DBEAFE" edge="#BFDBFE">
          <Band color="#2B579A" />
          <Mark>W</Mark>
        </Page>
      )}
      {kind === 'excel' && (
        <Page body="#F0FDF4" fold="#BBF7D0" edge="#86EFAC">
          <Band color="#217346" />
          <Mark>X</Mark>
        </Page>
      )}
      {kind === 'ppt' && (
        <Page body="#FFF7ED" fold="#FED7AA" edge="#FDBA74">
          <Band color="#D24726" />
          <Mark>P</Mark>
        </Page>
      )}
      {kind === 'pdf' && (
        <Page body="#E11D2E" fold="#FCA5A5">
          <Mark y={10.6} size={3.7}>PDF</Mark>
        </Page>
      )}
      {kind === 'code' && (
        <>
          <rect x="1.2" y="1.2" width="13.6" height="13.6" rx="2.2" fill="#1F2937" />
          <path fill="#7DD3FC" d="M7.3 4.1 3.5 8l3.8 3.9 1.15-1.15L5.7 8l2.75-2.75z" />
          <path fill="#86EFAC" d="M8.7 4.1 12.5 8 8.7 11.9 7.55 10.75 10.3 8 7.55 5.25z" />
        </>
      )}
      {kind === 'config' && (
        <>
          <rect x="1.4" y="1.4" width="13.2" height="13.2" rx="2.4" fill="#64748B" />
          <g fill="#F8FAFC">
            <rect x="3.2" y="3.9" width="9.6" height="1.5" rx="0.7" />
            <rect x="3.2" y="7.25" width="9.6" height="1.5" rx="0.7" />
            <rect x="3.2" y="10.6" width="9.6" height="1.5" rx="0.7" />
          </g>
          <g fill="#334155">
            <circle cx="10.4" cy="4.65" r="1.05" />
            <circle cx="6.1" cy="8" r="1.05" />
            <circle cx="9.2" cy="11.35" r="1.05" />
          </g>
        </>
      )}
      {kind === 'archive' && (
        <>
          <rect x="2.1" y="2.4" width="11.8" height="11.4" rx="1.1" fill="#C4A574" />
          <rect x="2.1" y="2.4" width="11.8" height="2.5" fill="#A68456" />
          <path fill="#F8E7C4" d="M7.15 2.4h1.7v11.4h-1.7z" />
          <rect x="6.45" y="6.5" width="3.1" height="1.7" rx="0.3" fill="#6B4E2E" />
        </>
      )}
      {kind === 'video' && (
        <>
          <rect x="1.2" y="2.5" width="13.6" height="11" rx="1.5" fill="#111827" />
          <rect x="2.5" y="3.6" width="11" height="8.8" rx="0.6" fill="#1F2937" />
          <path fill="#F8FAFC" d="M6.5 5.6v4.8l4.2-2.4z" />
          <g fill="#9CA3AF">
            <circle cx="2" cy="4.6" r="0.4" />
            <circle cx="2" cy="8" r="0.4" />
            <circle cx="2" cy="11.4" r="0.4" />
            <circle cx="14" cy="4.6" r="0.4" />
            <circle cx="14" cy="8" r="0.4" />
            <circle cx="14" cy="11.4" r="0.4" />
          </g>
        </>
      )}
      {kind === 'unknown' && (
        <Page body="#F3F4F6" fold="#E5E7EB" edge="#D1D5DB">
          <text
            x="8.05"
            y="11.4"
            textAnchor="middle"
            fontSize="8"
            fontWeight="700"
            fontFamily="ui-sans-serif, system-ui, sans-serif"
            fill="#6B7280"
          >
            ?
          </text>
        </Page>
      )}
    </svg>
  );
}

export default FileTypeIcon;
