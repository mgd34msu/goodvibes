import { Activity, useLayoutEffect, useRef, type ReactNode } from 'react';
import { goOnIn } from '../lib/focus-restore.ts';

/**
 * What stands on one tab of a page, or on one of the pages. It is drawn once the tab is opened, and stays while another one
 * is shown, with what is typed and open there. Until it is opened again nothing on it runs: React ends its effects and
 * starts them anew then, so it asks the service nothing meanwhile and is read again when it comes back. `useOnChange` is for
 * what must not happen just because the tab is opened again.
 */
export function Tab({ id, title, shown, children }: {
  readonly id: string;
  /** Of a page that others lie behind, for the notice that names those. */
  readonly title?: string | undefined;
  /** The tab that is open now. */
  readonly shown: string | undefined;
  /** Only looked at while it is open. */
  readonly children: ReactNode;
}) {
  const isShown = shown === id;
  const box = useRef<HTMLDivElement>(null);
  const content = useRef<ReactNode>(undefined);
  if (isShown) content.current = children;
  useLayoutEffect(() => {
    if (isShown) goOnIn(box.current);
  }, [isShown]);
  if (content.current === undefined) return null;
  return (
    <Activity mode={isShown ? 'visible' : 'hidden'}>
      <div ref={box} className="gv-tab-content" data-tab={id} data-title={title}>{content.current}</div>
    </Activity>
  );
}
