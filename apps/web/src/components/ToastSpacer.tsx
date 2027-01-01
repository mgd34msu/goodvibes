/**
 * The notices cover nothing that can be pressed: on a narrow page what would be under them makes room, on a wide one it can be
 * scrolled clear of them. From here the style sheet knows how high they are, and whether they stand over the message box or
 * at the lower edge.
 */
import { useEffect, useRef } from 'react';
import { messageField, useNoticePlace } from '../lib/toast-placement.ts';
import '../styles/toast-spacer.css';

/** Stands among the notices. */
export function ToastSpacer() {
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
      // Known before the style sheet takes it from the height of a phone's page, which would lose its height and go to its top
      style.setProperty('--gv-notices', `${stack.offsetHeight}px`);
      dataset['notices'] = box > 0 ? 'box' : 'edge';
      // The list of commands opens from the box itself. A line can stand between that and the notices.
      const field = messageField()?.closest('.gv-composer');
      style.setProperty('--gv-box', `${field ? window.innerHeight - field.getBoundingClientRect().top : 0}px`);
      // They have the room of the messages, or in a new chat the room below its box
      const lower = field?.parentElement;
      const messages = lower?.parentElement?.querySelector('.gv-chat-scroll');
      const taken = box === 0 ? lower?.getBoundingClientRect().bottom : messages && box + messages.getBoundingClientRect().top;
      style.setProperty('--gv-notices-room', taken ? `${window.innerHeight - taken}px` : '100dvh');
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
