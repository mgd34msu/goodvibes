/**
 * On a narrow page the notices lie over nothing: what would be under them makes room. From here the style sheet knows how
 * high they are, and whether they stand over the message box or at the lower edge.
 */
import { useEffect, useRef } from 'react';
import { messageField, useNoticePlace } from '../lib/notice-place.ts';
import '../styles/notice-room.css';

/** Stands among the notices. */
export function NoticeRoom() {
  const box = useNoticePlace();
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const stack = ref.current?.parentElement;
    if (!stack || typeof ResizeObserver === 'undefined') return undefined;
    const { dataset, style } = document.documentElement;
    const observer = new ResizeObserver(() => {
      if (!stack.querySelector('.gv-toast')) {
        delete dataset['notices'];
        return;
      }
      dataset['notices'] = box > 0 ? 'box' : 'edge';
      style.setProperty('--gv-notices', `${stack.offsetHeight}px`);
      // The list of commands opens from the box itself. A line can stand between that and the notices.
      const field = messageField()?.closest('.gv-composer')?.getBoundingClientRect();
      style.setProperty('--gv-box', `${field ? window.innerHeight - field.top : 0}px`);
      style.setProperty('--gv-notices-from', `${box}px`);
    });
    observer.observe(stack);
    // When there are more than fit, the newest one is in view, from its first line
    const follow = new MutationObserver((changes) => {
      const newest = changes.flatMap((change) => [...change.addedNodes]).findLast((node) => node instanceof HTMLElement);
      const notice = newest instanceof HTMLElement ? newest.closest<HTMLElement>('.gv-toast') : null;
      if (notice) stack.scrollTop = notice.offsetTop - 8;
    });
    follow.observe(stack, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      follow.disconnect();
    };
  }, [box]);
  useEffect(() => () => { delete document.documentElement.dataset['notices']; }, []);
  return <span ref={ref} hidden />;
}
