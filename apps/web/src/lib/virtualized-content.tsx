/** Something very long on a page, of which only what is in sight or nearly so is drawn. The rest stands there as plain text. */
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';

export interface LatePart {
  /** No other part of the same thing has it. */
  readonly key: number;
  /** What stands there until it is drawn, so that it can be searched for, selected and read aloud. */
  readonly text: string;
  /** How high it probably is, in pixels. */
  readonly height: number;
  /** No gap comes behind it. */
  readonly goesOn: boolean;
  readonly content: ReactNode;
}

const DRAW = 'gv-draw';
/** Sent to the box a person scrolls when it was moved so that what is read stays in its place. `detail` is by how much. */
export const HELD = 'gv-held';
const canWait = typeof IntersectionObserver !== 'undefined';

const looks = new Set<() => void>();
/** Calls `look` when React is done, and when the page stands as it will be shown, just before it is. */
function beforeShown(look: () => void): () => void {
  looks.add(look);
  // React may have drawn just before the page is shown.
  queueMicrotask(() => { if (looks.has(look)) look(); });
  // What is drawn by one can have parts of its own.
  requestAnimationFrame(() => {
    for (const next of looks) {
      looks.delete(next);
      next();
    }
  });
  return () => { looks.delete(look); };
}

/** The element a person scrolls to see the parts. The code in a block only goes to the side. */
function frameOf(element: HTMLElement): HTMLElement {
  for (let at = element.parentElement; at && at !== document.body; at = at.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(at).overflowY) && !at.classList.contains('gv-codeblock-pre')) return at;
  }
  return document.documentElement;
}

/**
 * Changes something in `frame` so that `placeOf` says the same before and after it. The browser does that by itself for what changes
 * while nobody scrolls, and some never do it.
 */
function holding(frame: HTMLElement, placeOf: () => number, change: () => void): void {
  frame.dataset['holding'] = '';
  const before = placeOf();
  const top = frame.scrollTop;
  change();
  const moved = placeOf() - before;
  // The end can be higher up now. If the box stands elsewhere, the change led somebody there.
  const isLed = Math.abs(frame.scrollTop - Math.min(top, frame.scrollHeight - frame.clientHeight)) >= 1;
  if (!isLed) {
    if (Math.abs(moved) >= 1) frame.scrollTop += moved;
    if (frame.scrollTop !== top) frame.dispatchEvent(new CustomEvent(HELD, { detail: frame.scrollTop - top }));
  }
  delete frame.dataset['holding'];
}

/** The outermost parts in an element, in their order. */
export const partsIn = (element: HTMLElement): readonly HTMLElement[] =>
  [...element.querySelectorAll<HTMLElement>('[data-part]')].filter((part) => !part.parentElement?.closest('[data-part]'));

/** The part around a place on the page that is not drawn yet. */
export const undrawnAround = (node: Node | undefined): HTMLElement | undefined =>
  (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>('[data-undrawn]') ?? undefined;

/** Draws a part that somebody is led to. Not while React draws something else. */
export function drawPart(part: HTMLElement): void {
  part.dispatchEvent(new CustomEvent(DRAW, { bubbles: true }));
}

export function LateParts({ parts, isGrowing = false }: {
  readonly parts: readonly LatePart[];
  /** The last part is still being written. */
  readonly isGrowing?: boolean | undefined;
}): ReactNode {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [drawn, setDrawn] = useState<ReadonlySet<number>>(new Set());
  const writtenRef = useRef(new Set<number>());
  const last = parts.at(-1);
  if (isGrowing && last) writtenRef.current.add(last.key);

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box || !canWait) return undefined;
    const frame = frameOf(box);
    const isPage = frame === document.documentElement;
    const inSight = (): { readonly top: number; readonly bottom: number } =>
      (isPage ? { top: 0, bottom: window.innerHeight } : frame.getBoundingClientRect());
    const isLate = (part: Element): part is HTMLElement => part instanceof HTMLElement && part.parentElement === box && part.dataset['undrawn'] !== undefined;
    const withThem = (late: readonly HTMLElement[]) => (now: ReadonlySet<number>): ReadonlySet<number> =>
      new Set([...now, ...late.map((part) => Number(part.dataset['part']))]);
    const draw = (found: readonly Element[]): boolean => {
      const late = found.filter(isLate);
      if (late.length === 0) return false;
      const view = inSight();
      const first = [...box.children].find((part) => part.getBoundingClientRect().bottom > view.top);
      // Of a part that gets another height itself, what comes behind it is read.
      const isBehind = !first || (late.some((part) => part === first) && first.getBoundingClientRect().bottom < view.bottom);
      const held = first ?? box;
      holding(frame, () => held.getBoundingClientRect()[isBehind ? 'bottom' : 'top'], () => {
        flushSync(() => setDrawn(withThem(late)));
      });
      return late.every((part) => !isLate(part));
    };
    /** Nobody sees the plain text, also when what was drawn is lower than it was thought to be. */
    const drawInSight = (): void => {
      const view = inSight();
      const isSeen = (element: Element): boolean => {
        const { top, bottom } = element.getBoundingClientRect();
        return bottom > view.top && top < view.bottom;
      };
      while (isSeen(box) && draw([...box.children].filter((part) => isLate(part) && isSeen(part))));
    };
    const callOff = beforeShown(drawInSight);
    const scrolled: EventTarget = isPage ? window : frame;
    scrolled.addEventListener('scroll', drawInSight, { passive: true });
    const watch = new IntersectionObserver(
      (seen) => { draw(seen.filter(({ isIntersecting }) => isIntersecting).map(({ target }) => target)); },
      { root: isPage ? null : frame, rootMargin: '100% 0px' },
    );
    for (const part of box.children) watch.observe(part);
    const onDraw = ({ target }: Event): void => {
      if (target instanceof Element) draw([target]);
    };
    box.addEventListener(DRAW, onDraw);
    return () => {
      callOff();
      scrolled.removeEventListener('scroll', drawInSight);
      watch.disconnect();
      box.removeEventListener(DRAW, onDraw);
    };
  }, [parts.length, last?.key]);

  return (
    <div ref={boxRef}>
      {parts.map(({ key, text, height, goesOn, content }) => (!canWait || drawn.has(key) || writtenRef.current.has(key) ? (
        <div key={key} data-part={key} className={goesOn ? 'gv-part goes-on' : 'gv-part'}>{content}</div>
      ) : (
        <div key={key} data-part={key} data-undrawn="" className={goesOn ? 'gv-part goes-on' : 'gv-part'} style={{ height }}>{text}</div>
      )))}
    </div>
  );
}
