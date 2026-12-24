import { useEffect, useRef } from 'react';
import { useStableCallback } from '../lib/use-paged-list.ts';

/** The end of a list that is drawn in parts: the next part comes when it is scrolled into view, or with the button. */
export function ListEnd(props: { readonly shown: number; readonly hasMore: boolean; readonly onMore: () => void }) {
  const { shown, hasMore } = props;
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const onMore = useStableCallback(props.onMore);

  // Watched anew after every part: when the end is still in view then, the next part follows
  useEffect(() => {
    const button = buttonRef.current;
    if (!button || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) onMore();
    });
    observer.observe(button);
    return () => observer.disconnect();
  }, [shown, hasMore, onMore]);

  if (!hasMore) return null;
  return <button ref={buttonRef} type="button" className="gv-btn" onClick={onMore}>Show more</button>;
}
