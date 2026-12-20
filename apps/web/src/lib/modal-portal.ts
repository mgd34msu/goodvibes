import { useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/**
 * Returns `document.body` after client mount so modals escape nested stacking contexts
 * (e.g. mobile `.gv-inspector` at `z-index: 890` or view-local DOM order), while remaining
 * `null` during SSR (`renderToStaticMarkup`) where portals are unsupported.
 */
export function useModalPortalTarget(): HTMLElement | null {
  const [target, setTarget] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (typeof document !== 'undefined' && document.body) {
      setTarget(document.body);
    }
  }, []);
  return target;
}

export function renderInModalPortal(node: ReactNode, target: HTMLElement | null): ReactNode {
  return target ? createPortal(node, target) : node;
}
