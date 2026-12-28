import { useEffect, useRef } from 'react';
import {
  basenamePath,
  parseMarkdownDocLink,
  renderSimpleMarkdown
} from '../lib/simpleMarkdown';

export type MarkdownDocLinkTarget = { path: string; hash: string | null };

interface SimpleMarkdownProps {
  children: string;
  /** 点击指向其他 .md 时回调（文件名或相对路径） */
  onDocLink?: (target: MarkdownDocLinkTarget, opts?: { newWindow?: boolean }) => void;
  /** 切到本文档后滚动到的锚点（不含 #） */
  initialHash?: string | null;
  /** 锚点滚动完成后回调，便于父级清掉 pending hash */
  onInitialHashApplied?: () => void;
}

function scrollToHash(root: HTMLElement, hash: string | null | undefined) {
  if (!hash) return false;
  const id = hash.replace(/^#/, '');
  if (!id) return false;
  const el =
    root.querySelector(`#${CSS.escape(id)}`) ||
    root.querySelector(`[id="${id.replace(/"/g, '')}"]`);
  if (el && 'scrollIntoView' in el) {
    (el as HTMLElement).scrollIntoView({ behavior: 'smooth', block: 'start' });
    return true;
  }
  return false;
}

function SimpleMarkdown({ children, onDocLink, initialHash, onInitialHashApplied }: SimpleMarkdownProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const html = renderSimpleMarkdown(String(children || ''));

  useEffect(() => {
    if (!initialHash || !rootRef.current) return;
    let cancelled = false;
    const apply = () => {
      if (cancelled || !rootRef.current) return;
      if (scrollToHash(rootRef.current, initialHash)) {
        onInitialHashApplied?.();
      }
    };
    // 等 DOM 挂上标题 id 后再滚
    const frame = requestAnimationFrame(apply);
    const timer = window.setTimeout(apply, 50);
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [html, initialHash, onInitialHashApplied]);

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
          const newWindow = event.metaKey || event.ctrlKey || event.button === 1;
          if (onDocLink) {
            onDocLink({ path: doc.path, hash: doc.hash }, { newWindow });
          } else if (doc.hash && basenamePath(doc.path)) {
            // 无跨文档回调时，同页仅有 hash 的情况已在上面处理
            scrollToHash(rootRef.current, doc.hash);
          }
        }
      }}
      onAuxClick={(event) => {
        // 中键：尽量新窗口打开文档链接
        if (event.button !== 1) return;
        const target = event.target as HTMLElement | null;
        const anchor = target?.closest?.('a') as HTMLAnchorElement | null;
        if (!anchor || !rootRef.current?.contains(anchor)) return;
        const href = anchor.getAttribute('href') || '';
        const doc =
          parseMarkdownDocLink(href) ||
          (anchor.dataset.mdDoc
            ? { path: anchor.dataset.mdDoc, hash: anchor.dataset.mdHash || null }
            : null);
        if (!doc || !onDocLink) return;
        event.preventDefault();
        onDocLink({ path: doc.path, hash: doc.hash }, { newWindow: true });
      }}
    />
  );
}

export default SimpleMarkdown;
export { scrollToHash };
