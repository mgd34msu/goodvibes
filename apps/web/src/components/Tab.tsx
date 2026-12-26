import { Activity, useRef, type ReactNode } from 'react';

/**
 * What stands on one tab of a page. It is drawn once the tab is opened, and stays while another one is shown, with what is
 * typed and open there. Until it is opened again nothing on it runs: React ends its effects and starts them anew then, so
 * it asks the service nothing meanwhile and is read again when it comes back. `useOnChange` is for what must not happen
 * just because the tab is opened again.
 */
export function Tab({ id, shown, children }: {
  readonly id: string;
  /** The tab that is open now. */
  readonly shown: string | undefined;
  /** Only looked at while it is open. */
  readonly children: ReactNode;
}) {
  const isShown = shown === id;
  const content = useRef<ReactNode>(undefined);
  if (isShown) content.current = children;
  if (content.current === undefined) return null;
  return (
    <Activity mode={isShown ? 'visible' : 'hidden'}>
      <div className="gv-tab-content" data-tab={id}>{content.current}</div>
    </Activity>
  );
}
