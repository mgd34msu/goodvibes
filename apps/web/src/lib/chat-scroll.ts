import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { MessageRecord } from '@goodvibes/contracts';
import { drawPart, HELD, partsIn, undrawnAround } from './virtualized-content.tsx';

/** A chat with more messages than this draws only the rows around the ones in sight. */
const DRAW_ALL_UP_TO = 40;
const DRAWN_ROWS = 44;
const ROWS_AHEAD = 10;
const GUESSED_ROW_PX = 112;
/** This close to the end a person counts as being there when the next message comes. */
const NEAR_END_PX = 80;
/** What a click opens is there this soon. */
const CLICK_OPENS_MS = 500;

/** `isHeld` while a part is being drawn: what that moves is in `top` already, or still to come. */
const seenNow = (box: HTMLElement) => ({
  top: box.scrollTop, height: box.scrollHeight, view: box.clientHeight, isHeld: box.hasAttribute('data-holding'),
});

type Rows = Readonly<Record<string, HTMLElement | null>>;

interface MessageWindow {
  readonly start: number;
  readonly end: number;
}

export interface ChatScroll {
  /** The scrolling box, and the one element in it that holds everything it shows. */
  readonly boxRef: RefObject<HTMLElement | null>;
  readonly contentRef: RefObject<HTMLDivElement | null>;
  /** The places in `messages` of the rows to draw. */
  readonly drawn: MessageWindow;
  /** The room that rows take which are not drawn. */
  readonly heightOf: (from: number, to: number) => number;
  readonly isAtEnd: () => boolean;
  readonly onScroll: () => void;
  readonly onClick: () => void;
  /** Goes to a message, and in it to the place where `text` stands. With `top` it, or its part `nth`, stands that far below the upper edge. */
  readonly goTo: (id: string, text: string, top?: number, nth?: number) => void;
  /** Goes to the end, and stays there. */
  readonly toEnd: () => void;
  /** The topmost message in sight, for `goTo`, and which of its parts that is when it is very long. None at the end of the chat. */
  readonly place: () => { readonly id: string; readonly top: number; readonly nth?: number } | undefined;
}

function isInSight(row: HTMLElement | null | undefined, box: DOMRect): boolean {
  const place = row?.getBoundingClientRect();
  return place !== undefined && place.bottom > box.top && place.top < box.bottom;
}

/** The place in `messages` of the topmost row in sight, or -1 when none is drawn there. */
function firstInSight(messages: readonly MessageRecord[], box: HTMLElement, rows: Rows): number {
  const place = box.getBoundingClientRect();
  return messages.findIndex(({ id }) => isInSight(rows[id], place));
}

/** The browser keeps the row in sight in place when something above it changes. At the end its moves would look like a person's. */
function leaveToBrowser(box: HTMLElement, isLeft: boolean): void {
  box.style.overflowAnchor = isLeft ? '' : 'none';
}

/** Where `text` stands in a row, also when it goes over several elements, as in code. In a part that isn't drawn yet it will stand elsewhere. */
function placeOfText(row: HTMLElement, text: string): { readonly place: DOMRect | undefined; readonly undrawn: HTMLElement | undefined } | undefined {
  const nodes: { readonly node: Text; readonly at: number }[] = [];
  let all = '';
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    nodes.push({ node, at: all.length });
    all += node.data;
  }
  const from = all.toLowerCase().indexOf(text.toLowerCase());
  const to = from + text.length;
  const first = from < 0 ? undefined : nodes.findLast(({ at }) => at <= from);
  const last = nodes.findLast(({ at }) => at < to);
  if (!first || !last) return undefined;
  const undrawn = undrawnAround(first.node) ?? undrawnAround(last.node);
  if (undrawn) return { place: undefined, undrawn };
  const range = document.createRange();
  range.setStart(first.node, Math.min(from - first.at, first.node.length));
  range.setEnd(last.node, Math.min(to - last.at, last.node.length));
  const place = range.getBoundingClientRect();
  return { place: place.height > 0 ? place : undefined, undrawn: undefined };
}

/** Older messages put before the first one move the places along. */
function useMessageWindow(messages: readonly MessageRecord[], isAtEnd: boolean): readonly [MessageWindow, (next: MessageWindow) => void] {
  const firstId = messages[0]?.id;
  const firstIdRef = useRef(firstId);
  firstIdRef.current = firstId;
  const [kept, setKept] = useState<MessageWindow & { readonly firstId: string | undefined }>({ start: 0, end: DRAWN_ROWS, firstId });
  const isWhole = messages.length <= DRAW_ALL_UP_TO;
  const moved = isWhole || kept.firstId === firstId ? 0 : Math.max(0, messages.findIndex((m) => m.id === kept.firstId));
  const lastStart = messages.length - DRAWN_ROWS;
  const start = isWhole ? 0 : Math.max(0, isAtEnd ? lastStart : Math.min(kept.start + moved, lastStart));
  const end = isWhole || isAtEnd ? messages.length : Math.min(messages.length, Math.max(kept.end + moved, start + DRAWN_ROWS));
  const drawn = useMemo(() => ({ start, end }), [start, end]);
  /** What the page shows. At the end of the chat these are not the kept places, and going to those is a change too. */
  const shownRef = useRef(drawn);
  useLayoutEffect(() => { shownRef.current = drawn; }, [drawn]);
  const draw = useCallback((next: MessageWindow): void => {
    const firstId = firstIdRef.current;
    const isShown = shownRef.current.start === next.start && shownRef.current.end === next.end;
    setKept((now) => (isShown && now.start === next.start && now.end === next.end && now.firstId === firstId ? now : { ...next, firstId }));
  }, []);
  return [drawn, draw];
}

/**
 * Where the chat stands. It opens at its end and stays there while messages come in or grow, until a person scrolls up
 * or a search leads elsewhere. Then the row in sight keeps its place, whatever comes before or after it.
 */
export function useChatScroll(params: {
  readonly sessionId: string | undefined;
  readonly messages: readonly MessageRecord[];
  /** The reasoning shown with the messages: it grows like they do. */
  readonly thinking: unknown;
  /** The drawn rows by message id. */
  readonly rowsRef: RefObject<Rows>;
}): ChatScroll {
  const { sessionId, messages, thinking, rowsRef } = params;
  const boxRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  /** `near` is a little above the end: the next message leads back to it. */
  const standsRef = useRef<'end' | 'near' | 'away'>('end');
  /** The last click in the content, and how high the content was then. What the click opens is not scrolled away. */
  const clickedRef = useRef<{ readonly height: number; readonly at: number; readonly hasOpened: boolean } | null>(null);
  /** Where the chat has last seen or put the box. */
  const seenRef = useRef({ top: 0, height: 0, view: 0, isHeld: false });
  const seenWidthRef = useRef(0);
  const heightsRef = useRef<Map<string, number>>(new Map());
  const gapRef = useRef(0);
  const wantedRef = useRef<{
    readonly id: string;
    readonly text?: string;
    readonly top?: number | undefined;
    readonly nth?: number | undefined;
    /** The part of the message it leads to, which had to be drawn first. */
    readonly part?: HTMLElement;
  } | null>(null);
  const drawnFrameRef = useRef<number | null>(null);
  const placeRef = useRef<{ readonly id: string; readonly top: number } | null>(null);
  const frameRef = useRef<number | null>(null);
  const shownRef = useRef<{ readonly sessionId: string | undefined; readonly messages: readonly MessageRecord[]; readonly thinking: unknown; readonly drawn: MessageWindow }>(
    { sessionId, messages: [], thinking, drawn: { start: 0, end: 0 } },
  );
  const shown = shownRef.current;
  const isAtEnd = standsRef.current === 'end' || shown.sessionId !== sessionId;
  const [drawn, draw] = useMessageWindow(messages, isAtEnd);

  const measure = useCallback((): void => {
    const { messages, drawn } = shownRef.current;
    if (messages.length <= DRAW_ALL_UP_TO || !contentRef.current) return;
    gapRef.current = Number.parseFloat(getComputedStyle(contentRef.current).rowGap) || 0;
    for (const { id } of messages.slice(drawn.start, drawn.end)) {
      const row = rowsRef.current[id]?.parentElement;
      heightsRef.current.set(id, row ? row.getBoundingClientRect().height + gapRef.current : 0);
    }
  }, [rowsRef]);

  // The page still shows the rows as they were, so this is the last moment to see how high they are and where.
  if (shown.drawn.start !== drawn.start || shown.drawn.end !== drawn.end) measure();
  if (!isAtEnd && boxRef.current && !placeRef.current && (shown.messages[0]?.id !== messages[0]?.id || shown.drawn.start !== drawn.start)) {
    const id = messages[firstInSight(messages, boxRef.current, rowsRef.current)]?.id;
    const row = id === undefined ? undefined : rowsRef.current[id];
    if (id !== undefined && row) placeRef.current = { id, top: row.getBoundingClientRect().top };
  }

  /** Notes where the box is. If the chat did not put it there, a person did. */
  const look = useCallback((): void => {
    const box = boxRef.current;
    if (!box) return;
    const moved = box.scrollTop - seenRef.current.top;
    const below = box.scrollHeight - box.scrollTop - box.clientHeight;
    seenRef.current = seenNow(box);
    if (Math.abs(moved) < 1) return;
    const { messages, drawn } = shownRef.current;
    const wasAtEnd = standsRef.current === 'end';
    wantedRef.current = null;
    clickedRef.current = null;
    standsRef.current = below <= 1 || (moved > 0 && below < NEAR_END_PX) ? 'end' : below < NEAR_END_PX ? 'near' : 'away';
    if (standsRef.current === 'end') draw({ start: Math.max(0, messages.length - DRAWN_ROWS), end: messages.length });
    else if (wasAtEnd) draw(drawn);
    leaveToBrowser(box, standsRef.current !== 'end');
  }, [draw]);

  /** Puts the box where the chat stands. */
  const settle = useCallback((): void => {
    const box = boxRef.current;
    const content = contentRef.current;
    if (!box || !content) return;
    // A person's move whose event is still to come. When the content changed too, the browser may have moved the box.
    if (seenRef.current.height === box.scrollHeight && seenRef.current.view === box.clientHeight) look();
    const wanted = wantedRef.current;
    const row = wanted ? rowsRef.current[wanted.id] : undefined;
    const clicked = clickedRef.current;
    if (clicked && clicked.height !== content.offsetHeight) {
      clickedRef.current = clicked.hasOpened || performance.now() - clicked.at < CLICK_OPENS_MS ? { ...clicked, hasOpened: true } : null;
    }
    if (box.scrollHeight <= box.clientHeight) standsRef.current = 'end';
    if (standsRef.current === 'end') {
      if (!clickedRef.current?.hasOpened) box.scrollTop = box.scrollHeight;
    } else if (wanted && row) {
      const part = wanted.part?.isConnected ? wanted.part : wanted.nth === undefined ? undefined : partsIn(row)[wanted.nth];
      const found = wanted.text ? placeOfText(part ?? row, wanted.text) : undefined;
      const undrawn = found?.undrawn ?? undrawnAround(part);
      if (undrawn) {
        wantedRef.current = { ...wanted, part: undrawn };
        // Not here, where React may be drawing already
        drawnFrameRef.current ??= requestAnimationFrame(() => {
          drawnFrameRef.current = null;
          if (wantedRef.current?.part) drawPart(wantedRef.current.part);
          settleRef.current();
        });
      } else {
        wantedRef.current = null;
        const view = box.getBoundingClientRect();
        const place = found?.place ?? (part ?? row).getBoundingClientRect();
        const above = wanted.top ?? (wanted.text && place.height < view.height ? (view.height - place.height) / 2 : 0);
        box.scrollTop += place.top - view.top - above;
      }
    }
    // On the way to a row that is not drawn yet the box still stands where it was.
    if (standsRef.current === 'away' && !wantedRef.current && box.scrollHeight - box.scrollTop - box.clientHeight < NEAR_END_PX) standsRef.current = 'near';
    leaveToBrowser(box, standsRef.current !== 'end');
    seenRef.current = seenNow(box);
  }, [look, rowsRef]);
  const settleRef = useRef(settle);
  settleRef.current = settle;

  // Not every browser puts the box back when the chat is shown again after another page
  useLayoutEffect(() => {
    if (boxRef.current && seenRef.current.top > 0) boxRef.current.scrollTop = seenRef.current.top;
  }, []);

  useLayoutEffect(() => {
    const before = shownRef.current;
    const place = placeRef.current;
    shownRef.current = { sessionId, messages, thinking, drawn };
    placeRef.current = null;
    if (before.messages !== messages || before.thinking !== thinking) clickedRef.current = null;
    if (before.sessionId !== sessionId) {
      standsRef.current = 'end';
      wantedRef.current = null;
      // Where the box is now has nothing to do with this session.
      if (boxRef.current) seenRef.current = { ...seenRef.current, top: boxRef.current.scrollTop };
    } else if (standsRef.current === 'near' && before.messages.at(-1)?.id !== messages.at(-1)?.id) {
      standsRef.current = 'end';
    }
    if (standsRef.current === 'end' && drawn.end < messages.length) {
      draw({ start: messages.length - DRAWN_ROWS, end: messages.length });
      return;
    }
    const row = place && rowsRef.current[place.id];
    const moved = row ? row.getBoundingClientRect().top - place.top : 0;
    if (boxRef.current && Math.abs(moved) >= 1) {
      boxRef.current.scrollTop += moved;
      seenRef.current = { ...seenRef.current, top: seenRef.current.top + moved };
    }
    settle();
  });

  useEffect(() => {
    const box = boxRef.current;
    const content = contentRef.current;
    if (!box || !content || typeof ResizeObserver === 'undefined') return undefined;
    // Pictures that load late, a message box that grows, a window that changes its size: seen before the page is painted.
    const watch = new ResizeObserver(() => {
      if (seenWidthRef.current !== content.offsetWidth) heightsRef.current.clear();
      seenWidthRef.current = content.offsetWidth;
      settle();
    });
    watch.observe(box);
    watch.observe(content);
    // A part above was drawn: nobody has scrolled.
    const onHeld = (event: Event): void => {
      const { top, isHeld } = seenRef.current;
      if (event instanceof CustomEvent) seenRef.current = { ...seenRef.current, top: isHeld ? box.scrollTop : top + Number(event.detail), isHeld: false };
    };
    box.addEventListener(HELD, onHeld);
    return () => {
      watch.disconnect();
      box.removeEventListener(HELD, onHeld);
    };
  }, [settle]);

  useEffect(() => () => {
    for (const ref of [frameRef, drawnFrameRef]) {
      if (ref.current !== null) cancelAnimationFrame(ref.current);
      ref.current = null;
    }
  }, []);

  /** Draws the rows around the ones a person scrolled to. */
  const drawAround = (): void => {
    frameRef.current = null;
    const box = boxRef.current;
    // Messages may have come in since the person scrolled.
    const { messages } = shownRef.current;
    // The rows of a message it was told to go to are about to be drawn. A person who scrolls ends that.
    if (!box || messages.length <= DRAW_ALL_UP_TO || standsRef.current === 'end' || wantedRef.current) return;
    measure();
    const heightAt = (at: number): number => heightsRef.current.get(messages[at]!.id) ?? GUESSED_ROW_PX;
    const inSight = firstInSight(messages, box, rowsRef.current);
    let first = Math.max(0, inSight);
    if (inSight === -1) {
      for (let above = heightAt(0); above < box.scrollTop && first < messages.length - 1; above += heightAt(first)) first += 1;
      wantedRef.current = { id: messages[first]!.id };
    }
    let last = first;
    for (let room = heightAt(first); room < box.clientHeight && last < messages.length - 1; room += heightAt(last)) last += 1;
    const start = Math.max(0, first - ROWS_AHEAD);
    draw({ start, end: Math.min(messages.length, Math.max(last + ROWS_AHEAD + 1, start + DRAWN_ROWS)) });
    settle();
  };

  return {
    boxRef,
    contentRef,
    drawn,
    heightOf: (from, to) => {
      let room = 0;
      for (let i = from; i < to; i += 1) room += heightsRef.current.get(messages[i]!.id) ?? GUESSED_ROW_PX;
      return Math.max(0, room - gapRef.current);
    },
    isAtEnd: () => standsRef.current === 'end',
    onScroll: () => {
      look();
      if (messages.length > DRAW_ALL_UP_TO && frameRef.current === null) frameRef.current = requestAnimationFrame(drawAround);
    },
    onClick: () => {
      if (contentRef.current) clickedRef.current = { height: contentRef.current.offsetHeight, at: performance.now(), hasOpened: false };
    },
    place: () => {
      const box = boxRef.current;
      if (!box || standsRef.current === 'end') return undefined;
      const id = messages[firstInSight(messages, box, rowsRef.current)]?.id;
      const row = id === undefined ? undefined : rowsRef.current[id];
      if (id === undefined || !row) return undefined;
      const view = box.getBoundingClientRect();
      const parts = partsIn(row);
      const nth = parts.findIndex((part) => isInSight(part, view));
      return { id, top: (parts[nth] ?? row).getBoundingClientRect().top - view.top, ...(nth < 0 ? {} : { nth }) };
    },
    goTo: (id, text, top, nth) => {
      const at = messages.findIndex((m) => m.id === id);
      if (at < 0) return;
      const start = Math.max(0, at - ROWS_AHEAD);
      draw(at >= drawn.start && at < drawn.end ? drawn : { start, end: Math.min(messages.length, start + DRAWN_ROWS) });
      standsRef.current = 'away';
      wantedRef.current = { id, text, top, nth };
      settle();
    },
    toEnd: () => {
      if (standsRef.current === 'end') return;
      const { messages } = shownRef.current;
      draw({ start: Math.max(0, messages.length - DRAWN_ROWS), end: messages.length });
      standsRef.current = 'end';
      wantedRef.current = null;
      clickedRef.current = null;
      settle();
    },
  };
}
