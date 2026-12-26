import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

const rowsOf = (list: HTMLElement): HTMLElement[] => [...list.querySelectorAll<HTMLElement>(':scope > [data-row]')];

/**
 * Keeps the place of a list that scrolls by itself: what stands in view stays there while rows come and go above it, or
 * get another height. A list that shows its beginning goes on showing its beginning, and another list begins there.
 * Each row carries its id as `data-row`.
 * @param listed which list this is, such as the name of a folder with what is searched in it
 */
export function useListPlace(listed: string, rows: readonly unknown[] | undefined): RefObject<HTMLDivElement | null> {
  const listRef = useRef<HTMLDivElement | null>(null);
  /** The first row in view, and how far below the top edge it begins. */
  const place = useRef<{ readonly id: string; readonly top: number }>(undefined);
  const placeIn = useRef(listed);

  useEffect(() => {
    const list = listRef.current;
    if (!list) return undefined;
    // Not every browser keeps the place, so this does it for all of them
    list.style.overflowAnchor = 'none';
    const remember = (): void => {
      const edge = list.getBoundingClientRect().top;
      const row = list.scrollTop === 0 ? undefined : rowsOf(list).find((one) => one.getBoundingClientRect().bottom > edge);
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
    const putBack = (): void => {
      const kept = place.current;
      const row = kept && rowsOf(list).find((one) => one.dataset['row'] === kept.id);
      if (row) list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - kept.top;
    };
    putBack();
    if (typeof ResizeObserver === 'undefined') return undefined;
    // A row gets its real height only once it comes near the part in view
    const heights = new ResizeObserver(putBack);
    for (const row of rowsOf(list)) heights.observe(row);
    return () => heights.disconnect();
  }, [listed, rows]);

  return listRef;
}
