import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { firstChars } from '@goodvibes/contracts';

/** Of more rows than this only those near the view are drawn: the page would stand still for thousands of them. */
const MOST_ROWS_DRAWN = 300;
const ROWS_NEAR_VIEW = 160;
const ROWS_ABOVE_VIEW = 40;
/** So many rows are scrolled past before others are drawn. */
const ROWS_PER_STEP = 20;
/** The height of `.gv-diff-line`. */
const ROW_PX = 24;
/** Of a longer line, as in a minified file, only the beginning is drawn: with millions of characters the page stands still. */
const MAX_LINE_CHARS = 10_000;

export function DiffLine({ kind, text, sign = '' }: { readonly kind: string; readonly text: string; readonly sign?: string | undefined }) {
  return (
    <div className={`gv-diff-line ${kind}`}>
      {sign}
      {text.length > MAX_LINE_CHARS
        ? `${firstChars(text, MAX_LINE_CHARS)}… ${(text.length - MAX_LINE_CHARS).toLocaleString('en-US')} more characters`
        : text || ' '}
    </div>
  );
}

/** So many rows stand above the one that is shown first. */
const ROWS_BEFORE_START = 3;

/** The rows of a change in a box that scrolls. `row` draws one of them, and `children` stand below them. */
export function DiffRows({ count, maxHeight, startAt = 0, row, children }: {
  readonly count: number;
  readonly maxHeight?: number | 'none' | undefined;
  /** The row that is in view at first. */
  readonly startAt?: number | undefined;
  readonly row: (at: number) => ReactNode;
  readonly children?: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (box.current && startAt > ROWS_BEFORE_START) box.current.scrollTop = (startAt - ROWS_BEFORE_START) * ROW_PX;
  }, []);
  const [firstNearView, setFirstNearView] = useState(0);
  const [isAllDrawn, setIsAllDrawn] = useState(false);
  const isInParts = !isAllDrawn && count > MOST_ROWS_DRAWN;
  const from = isInParts ? Math.min(firstNearView, count - ROWS_NEAR_VIEW) : 0;
  const to = isInParts ? from + ROWS_NEAR_VIEW : count;

  return (
    <div
      ref={box}
      className="gv-diff-body"
      style={maxHeight === undefined ? undefined : { maxHeight }}
      onScroll={isInParts ? (e) => {
        const above = Math.floor(e.currentTarget.scrollTop / ROW_PX / ROWS_PER_STEP) * ROWS_PER_STEP;
        setFirstNearView(Math.max(0, above - ROWS_ABOVE_VIEW));
      } : undefined}
    >
      {isInParts && (
        <div className="gv-row-between gv-muted" style={{ padding: '4px 8px', fontSize: 11, borderBottom: '1px solid var(--line)' }}>
          <span>{count.toLocaleString()} lines, drawn as you scroll</span>
          <button type="button" className="gv-btn" style={{ fontSize: 10, padding: '1px 6px' }} onClick={() => setIsAllDrawn(true)}>
            Show all
          </button>
        </div>
      )}
      {from > 0 && <div style={{ height: from * ROW_PX }} aria-hidden="true" />}
      {Array.from({ length: to - from }, (_, i) => row(from + i))}
      {to < count && <div style={{ height: (count - to) * ROW_PX }} aria-hidden="true" />}
      {children}
    </div>
  );
}
