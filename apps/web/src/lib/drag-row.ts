/**
 * Carries a row of a list to another place with the mouse or a pen. The page follows the pointer itself, since a browser may
 * not drag what is a button (Firefox does so by its text only). A finger scrolls the list, so it needs a button for this.
 */
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { useStableCallback } from './use-paged-list.ts';

/** A press that moves by less than this is a click. */
const CARRIES_FROM_PX = 6;
/** So near to the edge of the list it scrolls, by up to so much with each picture. */
const EDGE_PX = 36;
const EDGE_STEP_PX = 14;
/** The attribute of the places a row can be put down at, with the id of the place. */
export const PLACE_ATTRIBUTE = 'data-carry-to';

export interface Carried<Row> {
  readonly row: Row;
  /** The place the pointer is at. */
  readonly over: string | undefined;
}

export interface Carrying<Row> {
  readonly carried: Carried<Row> | undefined;
  /** Of the element that shows what is carried, and goes with the pointer. */
  readonly shownBy: RefObject<HTMLDivElement | null>;
  readonly onPress: (e: ReactPointerEvent<HTMLElement>, row: Row) => void;
}

const placeAt = (x: number, y: number): string | undefined =>
  document.elementFromPoint(x, y)?.closest(`[${PLACE_ATTRIBUTE}]`)?.getAttribute(PLACE_ATTRIBUTE) ?? undefined;

/** @param list the one that scrolls */
export function useCarrying<Row>(list: RefObject<HTMLElement | null>, onPutDown: (row: Row, place: string) => void): Carrying<Row> {
  const [carried, setCarried] = useState<Carried<Row>>();
  const shownBy = useRef<HTMLDivElement>(null);
  const stop = useRef<(() => void) | undefined>(undefined);
  const putDown = useStableCallback(onPutDown);
  useEffect(() => () => stop.current?.(), []);

  const onPress = useStableCallback((pressed: ReactPointerEvent<HTMLElement>, row: Row): void => {
    if (pressed.button !== 0 || pressed.pointerType === 'touch') return;
    stop.current?.();
    const { clientX: startX, clientY: startY, pointerId } = pressed;
    let at = { x: startX, y: startY };
    let over: string | undefined;
    let isCarrying = false;
    let picture = 0;
    const end = new AbortController();
    const { signal } = end;

    const look = (): void => {
      const now = placeAt(at.x, at.y);
      if (now === over) return;
      over = now;
      setCarried({ row, over });
    };
    /** Goes on as long as the row is carried, so that the list also scrolls while the pointer rests at its edge. */
    const follow = (): void => {
      const { current: shown } = shownBy;
      if (shown) shown.style.transform = `translate(${at.x + 12}px, ${at.y + 10}px)`;
      const box = list.current?.getBoundingClientRect();
      if (box && at.x >= box.left && at.x <= box.right) {
        const above = box.top + EDGE_PX - at.y;
        const below = at.y - (box.bottom - EDGE_PX);
        const near = Math.min(1, Math.max(above, below) / EDGE_PX);
        if (near > 0) list.current?.scrollBy(0, (above > below ? -1 : 1) * Math.ceil(near * EDGE_STEP_PX));
      }
      look();
      picture = requestAnimationFrame(follow);
    };
    const finish = (): void => {
      end.abort();
      cancelAnimationFrame(picture);
      stop.current = undefined;
      delete document.documentElement.dataset['carrying'];
      if (isCarrying) setCarried(undefined);
    };
    stop.current = finish;

    window.addEventListener('pointermove', (e) => {
      if (e.pointerId !== pointerId) return;
      // The button went up where the page did not hear of it.
      if (e.buttons === 0) { finish(); return; }
      at = { x: e.clientX, y: e.clientY };
      if (isCarrying || Math.hypot(at.x - startX, at.y - startY) < CARRIES_FROM_PX) return;
      isCarrying = true;
      document.documentElement.dataset['carrying'] = '';
      getSelection()?.removeAllRanges();
      setCarried({ row, over });
      follow();
    }, { signal });
    window.addEventListener('pointerup', (e) => {
      if (e.pointerId !== pointerId) return;
      const wasCarrying = isCarrying;
      at = { x: e.clientX, y: e.clientY };
      if (wasCarrying) look();
      finish();
      if (!wasCarrying) return;
      // The click that follows was not meant for what it was put down on.
      const noClick = new AbortController();
      window.addEventListener('click', (click) => { click.stopPropagation(); click.preventDefault(); }, { capture: true, signal: noClick.signal });
      setTimeout(() => noClick.abort(), 0);
      if (over !== undefined) putDown(row, over);
    }, { signal });
    window.addEventListener('pointercancel', finish, { signal });
    window.addEventListener('blur', finish, { signal });
    window.addEventListener('keydown', (e) => {
      if (!isCarrying || e.key !== 'Escape') return;
      e.stopPropagation();
      e.preventDefault();
      finish();
    }, { capture: true, signal });
  });

  return { carried, shownBy, onPress };
}
