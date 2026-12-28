import { useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

const never = (): (() => void) => () => {};

/**
 * Returns `document.body` so modals escape nested stacking contexts (e.g. mobile `.gv-inspector` at
 * `z-index: 890` or view-local DOM order), and `null` during SSR (`renderToStaticMarkup`) where portals
 * are unsupported. It is there from the first render: a modal that moved there afterwards would be drawn
 * anew, and lose the focus it has just been given.
 */
export const useModalPortalTarget = (): HTMLElement | null => useSyncExternalStore<HTMLElement | null>(never, () => document.body, () => null);

export function renderInModalPortal(node: ReactNode, target: HTMLElement | null): ReactNode {
  return target ? createPortal(node, target) : node;
}
