import { useEffect, type RefObject } from 'react';
import { rowOf } from './use-list-place.ts';

const ACTS = ['wheel', 'touchmove', 'keydown', 'pointerdown'] as const;

/**
 * For a page that is opened for one of its rows, the one with this id as `data-row`: marks the row, puts the focus on its
 * button and brings it into view as soon as it is there. It stays in view while more comes in above it, until the person
 * does something. A press before it is there can be what the page needs to read its rows.
 */
export function useWantedRow(pageRef: RefObject<HTMLElement | null>, id: string | undefined): void {
  useEffect(() => {
    const page = pageRef.current;
    if (!page || id === undefined) return undefined;
    let shown: HTMLElement | undefined;
    const show = (): void => {
      const row = rowOf(page, id);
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
    return stop;
  }, [pageRef, id]);
}
