import { useEffect, useRef } from 'react';
import type { OlderMailLine } from '@goodvibes/client-runtime';
import { useStableCallback } from '../lib/use-paged-list.ts';

/**
 * The place in a list of mails from which on some are still on the mail server. They are asked for by themselves when
 * somebody scrolls there or beyond, after `pauseMs`, or with the button when that failed before.
 */
export function ServerMailLoader({ line, pauseMs, isAsking, shown, onAsk }: {
  readonly line: OlderMailLine;
  readonly pauseMs: number;
  /** The next mails are on their way. */
  readonly isAsking: boolean;
  /** What the list shows. After that changed, the place can be in view still. */
  readonly shown: unknown;
  readonly onAsk: () => void;
}) {
  const { text, isProblem } = line;
  const ref = useRef<HTMLDivElement | null>(null);
  const ask = useStableCallback(onAsk);

  useEffect(() => {
    const place = ref.current;
    if (!place || isProblem || isAsking || typeof IntersectionObserver === 'undefined') return undefined;
    let pause: ReturnType<typeof setTimeout> | undefined;
    // A page ahead, so that whoever scrolls on finds them there, and however far above, so that nothing is missing there
    const observer = new IntersectionObserver((entries) => {
      clearTimeout(pause);
      if (entries.at(-1)?.isIntersecting) pause = setTimeout(ask, pauseMs);
    }, { root: place.parentElement, rootMargin: '10000000px 0px 100%' });
    observer.observe(place);
    return () => {
      clearTimeout(pause);
      observer.disconnect();
    };
  }, [isProblem, isAsking, pauseMs, shown, ask]);

  return (
    <div ref={ref} className="gv-row-between gv-muted" role="status">
      <span style={{ minWidth: 0 }}>{text}</span>
      {isProblem && <button type="button" className="gv-btn" style={{ flex: 'none' }} disabled={isAsking} onClick={onAsk}>Try again</button>}
    </div>
  );
}
