import { useEffect, type RefObject } from 'react';

const ACTS = ['wheel', 'touchmove', 'keydown', 'pointerdown'] as const;

/**
 * For a page that is opened for one of its rows, the one with this id as `data-row`: marks the row, puts the focus on its
 * button and brings it into view as soon as it is there. It stays in view while more comes in above it, until the person
 * does something. A press before it is there can be what the page needs to read its rows. Another `again` does it anew for the same row.
 */
export function useWantedRow(pageRef: RefObject<HTMLElement | null>, id: string | undefined, again?: unknown): void {
  useEffect(() => {
    const page = pageRef.current;
    if (!page || id === undefined) return undefined;
    let shown: HTMLElement | undefined;
    const show = (): void => {
      // A tab that isn't shown can have one with the same id
      const row = [...page.querySelectorAll<HTMLElement>('[data-row]')].find((one) => one.dataset['row'] === id && one.getClientRects().length > 0);
      if (!row) return;
      if (row !== shown) {
        shown = row;
        row.dataset['wanted'] = '';
        (row.querySelector<HTMLElement>('.gv-btn-accent') ?? row.querySelector('button') ?? row).focus({ preventScroll: true });
      }
      row.scrollIntoView({ block: 'center' });
    };
    const changes = new MutationObserver(show);
    const act = ({ type }: Event): void => { if (shown || type !== 'pointerdown') stop(); };
    const stop = (): void => {
      changes.disconnect();
      for (const type of ACTS) page.removeEventListener(type, act);
    };
    for (const type of ACTS) page.addEventListener(type, act, { passive: true });
    changes.observe(page, { childList: true, subtree: true });
    show();
    return () => {
      stop();
      delete shown?.dataset['wanted'];
    };
  }, [pageRef, id, again]);
}
