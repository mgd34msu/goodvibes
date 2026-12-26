import { memo, useLayoutEffect, useRef, useState } from 'react';
import type { SheetRows as Rows } from '@goodvibes/documents';

/** A sheet of up to this size is drawn in one go. */
const PLAIN_ROWS = 500;
const PLAIN_CELLS = 32_000;
/** All columns of a sheet are drawn as long as it doesn't have more of them. */
const PLAIN_COLUMNS = 1_024;
/** So many columns of a wider sheet are drawn together. */
const COLUMNS_TOGETHER = 128;
/** Higher pages go beyond what browsers can scroll. Of a longer sheet, the rows that aren't in the page take less room. */
const HIGHEST = 8_000_000;
const MAX_CHARS_WIDE = 48;

const BOX = { maxHeight: '52vh', overflow: 'auto' } as const;
const TABLE = { borderCollapse: 'collapse', fontSize: 12 } as const;
const CELL = { border: '1px solid var(--line, rgba(255,255,255,0.14))', padding: '4px 8px' };
const FIRST_ROW_CELL = { ...CELL, fontWeight: 600 };
/** An empty row is as high as one with a line of text. */
const ROW = { height: 'calc(1lh + 9px)' };

/** All rows of a sheet, which can still be coming. Of a large one, only what is near the visible part is in the page. */
export function SheetTable({ rows }: { readonly rows: Rows }) {
  const { longest } = rows;
  if (rows.length > PLAIN_ROWS || longest.length > PLAIN_COLUMNS || rows.length * longest.length > PLAIN_CELLS) {
    const partRows = Math.min(50, Math.max(5, Math.floor(2000 / longest.length)));
    return <LongSheet key={partRows} rows={rows} longest={longest} partRows={partRows} />;
  }
  return (
    <div style={BOX}>
      <table style={{ ...TABLE, width: '100%' }}>
        <SheetRows rows={rows} from={0} to={rows.length} left={0} right={longest.length} />
      </table>
    </div>
  );
}

const sumOf = (numbers: readonly number[]): number => numbers.reduce((sum, one) => sum + one, 0);

/** `longest`: for each column, how long its longest text is. `partRows`: so many rows are drawn together. */
function LongSheet({ rows, longest, partRows }: { readonly rows: Rows; readonly longest: readonly number[]; readonly partRows: number }) {
  const scroller = useRef<HTMLDivElement>(null);
  const table = useRef<HTMLTableElement>(null);
  const partCount = Math.ceil(rows.length / partRows);
  const isWide = longest.length > PLAIN_COLUMNS;
  // The same for every row, whichever of them are in the page.
  const widths = longest.map((length) => Math.min(length, MAX_CHARS_WIDE) + 3);
  const width = sumOf(widths);
  // Rows with much text are higher than others, which shows once they are drawn.
  const heights = useRef(new Map<number, number>());
  const [rowHeight, setRowHeight] = useState<number>();
  /** The parts of the rows, and the columns from `left` up to `right`. */
  const [shown, setShown] = useState({ first: 0, last: 1, left: 0, right: COLUMNS_TOGETHER });

  const lastShown = Math.min(shown.last, partCount - 1);
  const isDrawn = (part: number): boolean => part >= shown.first && part <= lastShown;
  const rowHeightNow = rowHeight ?? 27;
  /** How much of its height a part takes as long as it isn't in the page. */
  const scale = Math.min(1, HIGHEST / (rows.length * rowHeightNow));
  const roomOf = (part: number): number =>
    (heights.current.get(part) ?? Math.min(partRows, rows.length - part * partRows) * rowHeightNow) * (isDrawn(part) ? 1 : scale);
  const roomOfAll = (from: number, to: number): number => {
    let sum = 0;
    for (let part = from; part < to; part += 1) sum += roomOf(part);
    return sum;
  };
  const measure = (part: number, body: HTMLTableSectionElement): void => {
    heights.current.set(part, body.offsetHeight);
    if (rowHeight === undefined) setRowHeight(Math.min(...Array.from(body.rows, (row) => row.offsetHeight)));
  };
  /** The part at the upper edge of the box, and how far above the edge it begins. */
  const atEdge = useRef({ part: 0, above: 0, scrollTop: 0, wasDrawn: true, isEnd: false, rowCount: 0 });
  const showWhatIsNear = (): void => {
    const box = scroller.current;
    if (!box) return;
    const { scrollTop, clientHeight, scrollHeight } = box;
    const margin = partRows * 16;
    let top = 0;
    let part = 0;
    const goTo = (edge: number): number => {
      for (let room = roomOf(part); part < partCount - 1 && top + room < edge; room = roomOf(part)) {
        top += room;
        part += 1;
      }
      return part;
    };
    const first = goTo(scrollTop - margin);
    goTo(scrollTop);
    const isEnd = scrollTop > 0 && scrollTop + clientHeight >= scrollHeight - 1;
    atEdge.current = { part, above: scrollTop - top, scrollTop, wasDrawn: isDrawn(part), isEnd, rowCount: rows.length };
    const last = goTo(scrollTop + clientHeight + margin);
    let [left, right] = [0, COLUMNS_TOGETHER];
    if (isWide) {
      const pixels = (table.current?.offsetWidth ?? 0) / width;
      const widthOfNext = (from: number): number => sumOf(widths.slice(from, from + COLUMNS_TOGETHER)) * pixels;
      let edge = widthOfNext(0);
      while (right < widths.length && edge < box.scrollLeft) {
        left = right;
        right += COLUMNS_TOGETHER;
        edge += widthOfNext(left);
      }
      while (right < widths.length && edge < box.scrollLeft + 2 * box.clientWidth) {
        edge += widthOfNext(right);
        right += COLUMNS_TOGETHER;
      }
    }
    setShown((now) => (now.first === first && now.last === last && now.left === left && now.right === right ? now : { first, last, left, right }));
  };
  useLayoutEffect(() => {
    const box = scroller.current;
    const { part, above, scrollTop, wasDrawn, isEnd, rowCount } = atEdge.current;
    // What is being read stays where it is when parts above it come into the page, leave it or are higher than thought.
    const aboveNow = wasDrawn === isDrawn(part) ? above : wasDrawn ? above * scale : above / scale;
    const change = roomOfAll(0, part) + aboveNow - scrollTop;
    if (box && scale < 1 && isEnd && rowCount === rows.length) box.scrollTop = box.scrollHeight;
    else if (box && Math.abs(change) >= 1) box.scrollTop += change;
    showWhatIsNear();
  });

  const left = isWide ? shown.left : 0;
  const right = isWide ? Math.min(shown.right, widths.length) : widths.length;
  // The columns on both sides that are not in the page have one in their place.
  const columns = [...(left > 0 ? [sumOf(widths.slice(0, left))] : []), ...widths.slice(left, right), ...(right < widths.length ? [sumOf(widths.slice(right))] : [])];
  return (
    <div ref={scroller} style={{ ...BOX, overflowAnchor: 'none' }} onScroll={showWhatIsNear}>
      <table ref={table} style={{ ...TABLE, lineHeight: 1.5, tableLayout: 'fixed', width: `${width}ch`, minWidth: '100%' }}>
        <colgroup>{columns.map((each, i) => <col key={i} style={{ width: `${each}ch` }} />)}</colgroup>
        <Gap height={roomOfAll(0, shown.first)} />
        {Array.from({ length: lastShown - shown.first + 1 }, (_, i) => shown.first + i).map((part) => (
          <SheetRows
            key={part}
            rows={rows}
            from={part * partRows}
            to={Math.min(rows.length, (part + 1) * partRows)}
            left={left}
            right={right}
            onDrawn={(body) => measure(part, body)}
          />
        ))}
        <Gap height={roomOfAll(lastShown + 1, partCount)} />
      </table>
    </div>
  );
}

/** Holds the place of rows that are not in the page. */
function Gap({ height }: { readonly height: number }) {
  return <tbody aria-hidden="true"><tr style={{ height }} /></tbody>;
}

const SheetRows = memo(function SheetRows({ rows, from, to, left, right, onDrawn }: {
  readonly rows: Rows;
  readonly from: number;
  readonly to: number;
  /** The columns from this one up to `right`. */
  readonly left: number;
  readonly right: number;
  readonly onDrawn?: ((body: HTMLTableSectionElement) => void) | undefined;
}) {
  const body = useRef<HTMLTableSectionElement>(null);
  useLayoutEffect(() => {
    if (body.current) onDrawn?.(body.current);
  });
  return (
    <tbody ref={body}>
      {rows.slice(from, to).map((row, i) => (
        <tr key={from + i} style={ROW}>
          {left > 0 && <td aria-hidden="true" />}
          {Array.from({ length: right - left }, (_, column) => left + column).map((column) => (
            <td key={column} style={from + i === 0 ? FIRST_ROW_CELL : CELL}>{row[column] ?? ''}</td>
          ))}
        </tr>
      ))}
    </tbody>
  );
}, (before, now) => before.rows === now.rows && before.from === now.from && before.to === now.to && before.left === now.left && before.right === now.right);
