import { useEffect, useRef } from 'react';
import {
  basenamePath,
  parseMarkdownDocLink,
  renderSimpleMarkdown
} from '../lib/simpleMarkdown';

interface SimpleMarkdownProps {
  children: string;
  /** 点击指向其他 .md 时回调（文件名或相对路径） */
  onDocLink?: (target: { path: string; hash: string | null }) => void;
}

function scrollToHash(root: HTMLElement, hash: string | null | undefined) {
  if (!hash) return;
  const id = hash.replace(/^#/, '');
  if (!id) return;
  const el =
    root.querySelector(`#${CSS.escape(id)}`) ||
    root.querySelector(`[id="${id.replace(/"/g, '')}"]`);
  if (el && 'scrollIntoView' in el) {
    (el as HTMLElement).scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

function SimpleMarkdown({ children, onDocLink }: SimpleMarkdownProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const html = renderSimpleMarkdown(String(children || ''));

  useEffect(() => {
    // 外部若带初始 hash，可在父级处理；这里仅保证渲染后锚点存在
  }, [html]);

  return (
    <div
      ref={rootRef}
      className="simple-markdown"
      dangerouslySetInnerHTML={{ __html: html }}
      onClick={(event) => {
        const target = event.target as HTMLElement | null;
        const anchor = target?.closest?.('a') as HTMLAnchorElement | null;
        if (!anchor || !rootRef.current?.contains(anchor)) return;
        const href = anchor.getAttribute('href') || '';

        if (href.startsWith('#')) {
          event.preventDefault();
          scrollToHash(rootRef.current, href.slice(1));
          return;
        }

        const doc =
          parseMarkdownDocLink(href) ||
          (anchor.dataset.mdDoc
            ? { path: anchor.dataset.mdDoc, hash: anchor.dataset.mdHash || null }
            : null);
        if (doc) {
          event.preventDefault();
          if (onDocLink) {
            onDocLink({ path: doc.path, hash: doc.hash });
          } else if (doc.hash && basenamePath(doc.path)) {
            // 无跨文档回调时，同页仅有 hash 的情况已在上面处理
            scrollToHash(rootRef.current, doc.hash);
          }
        }
      }}
    />
  );
}

export default SimpleMarkdown;
export { scrollToHash };
