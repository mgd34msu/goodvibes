import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

/** The row of a list that carries this id as `data-row`. */
export const rowOf = (list: HTMLElement | null, id: string): HTMLElement | undefined =>
  [...list?.querySelectorAll<HTMLElement>('[data-row]') ?? []].find((row) => row.dataset['row'] === id);

/** The first of these that ends below this height on the screen. They stand below each other, so not each one is looked at. */
function firstBelow(these: NodeListOf<HTMLElement>, edge: number): HTMLElement | undefined {
  let from = 0;
  let to = these.length;
  while (from < to) {
    const middle = Math.floor((from + to) / 2);
    if (these[middle]!.getBoundingClientRect().bottom > edge) to = middle;
    else from = middle + 1;
  }
  return these[from];
}

/**
 * Keeps the place of a list that scrolls by itself: what stands in view stays there while rows come and go above it, or
 * get another height. A list that shows its beginning goes on showing its beginning, and another list begins there.
 * Each row carries its id as `data-row`, and stands in one of the `VirtualList`s.
 * @param listed which list this is, such as the name of a folder with what is searched in it
 */
export function useListPlace(listed: string, rows: readonly unknown[] | undefined): RefObject<HTMLDivElement | null> {
  const listRef = useRef<HTMLDivElement | null>(null);
  /** The first row in view, and how far below the top edge it begins. */
  const place = useRef<{ readonly id: string; readonly top: number }>(undefined);
  const placeIn = useRef(listed);

  const putBack = (): void => {
    const list = listRef.current;
    const kept = place.current;
    const row = kept && rowOf(list, kept.id);
    if (list && row) list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - kept.top;
  };

  useEffect(() => {
    const list = listRef.current;
    if (!list) return undefined;
    // Not every browser keeps the place, so this does it for all of them
    list.style.overflowAnchor = 'none';
    const remember = (): void => {
      const edge = list.getBoundingClientRect().top;
      const part = list.scrollTop === 0 ? undefined : firstBelow(list.querySelectorAll('.gv-list-part'), edge);
      const row = part && firstBelow(part.querySelectorAll('[data-row]'), edge);
      place.current = row && { id: row.dataset['row'] ?? '', top: row.getBoundingClientRect().top - edge };
    };
    list.addEventListener('scroll', remember, { passive: true });
    return () => list.removeEventListener('scroll', remember);
  }, []);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return undefined;
    if (placeIn.current !== listed) {
      placeIn.current = listed;
      place.current = undefined;
      list.scrollTop = 0;
    }
    putBack();
    if (typeof ResizeObserver === 'undefined') return undefined;
    // A part gets its real height only once it comes near the view
    const heights = new ResizeObserver(putBack);
    for (const part of list.children) heights.observe(part);
    return () => heights.disconnect();
  }, [listed, rows]);

  return listRef;
}
