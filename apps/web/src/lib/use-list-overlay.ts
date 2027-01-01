import { useLayoutEffect, useRef } from 'react';
import { rowOf } from './use-list-place.ts';

/** For the list while something is open in its place: out of sight without losing its place, and out of reach of the keyboard. */
export const HIDDEN = { visibility: 'hidden', height: 0, overflow: 'hidden' } as const;

/**
 * For what opens in the place of a list. It begins at the top of its column with the focus on "Back". Going back finds
 * the page scrolled as it was, and the focus on the button that opened it.
 * @param opened the id of what is open
 * @param openerOf the button that opens what has this id
 */
export function useInPlaceOfList(opened: string | undefined, openerOf: (id: string) => HTMLElement | null | undefined) {
  const columnRef = useRef<HTMLDivElement | null>(null);
  const backRef = useRef<HTMLButtonElement | null>(null);
  /** What was opened from the list, and how far the page was scrolled then. */
  const cameFrom = useRef<{ readonly id: string; readonly pageTop: number }>(undefined);
  const page = (): Element | null | undefined => columnRef.current?.closest('.gv-dest-root');

  const lastOpened = useRef<string>(undefined);
  useLayoutEffect(() => {
    // Only its tab was opened again
    if (lastOpened.current === opened) return;
    lastOpened.current = opened;
    if (opened !== undefined) {
      // The top of the column may be scrolled away
      const column = columnRef.current;
      if (column && column.getBoundingClientRect().top < 0) column.scrollIntoView({ block: 'start' });
      backRef.current?.focus({ preventScroll: true });
    } else if (cameFrom.current) {
      const { id, pageTop } = cameFrom.current;
      cameFrom.current = undefined;
      const whole = page();
      if (whole) whole.scrollTop = pageTop;
      openerOf(id)?.focus({ preventScroll: true });
    }
  }, [opened]);

  return {
    columnRef,
    backRef,
    /** To be called before something is opened from the list. */
    comeFrom: (id: string): void => { cameFrom.current = { id, pageTop: page()?.scrollTop ?? 0 }; },
  };
}

/** The first button in the row that carries this id as `data-row`. */
export const buttonOfRow = (list: HTMLElement | null, id: string): HTMLElement | null | undefined =>
  rowOf(list, id)?.querySelector('button');
