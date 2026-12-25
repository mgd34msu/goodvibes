import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';

type Rows = readonly (readonly string[])[];

/** A sheet of up to this size is drawn in one go. */
const PLAIN_ROWS = 500;
const PLAIN_CELLS = 32_000;
const MAX_CHARS_WIDE = 48;

const BOX = { maxHeight: '52vh', overflow: 'auto' } as const;
const TABLE = { borderCollapse: 'collapse', fontSize: 12 } as const;
const CELL = { border: '1px solid var(--line, rgba(255,255,255,0.14))', padding: '4px 8px' };
const FIRST_ROW_CELL = { ...CELL, fontWeight: 600 };
/** An empty row is as high as one with a line of text. */
const ROW = { height: 'calc(1lh + 9px)' };

/** All rows of a sheet. Of a long one, only those near the visible part are in the page. */
export function SheetTable({ rows }: { readonly rows: Rows }) {
  const longest = useMemo(() => longestTexts(rows), [rows]);
  if (rows.length > PLAIN_ROWS || rows.length * longest.length > PLAIN_CELLS) return <LongSheet rows={rows} longest={longest} />;
  return (
    <div style={BOX}>
      <table style={{ ...TABLE, width: '100%' }}>
        <SheetRows rows={rows} from={0} to={rows.length} columnCount={longest.length} />
      </table>
    </div>
  );
}

function LongSheet({ rows, longest }: { readonly rows: Rows; readonly longest: readonly number[] }) {
  const scroller = useRef<HTMLDivElement>(null);
  const partRows = Math.min(50, Math.max(5, Math.floor(2000 / longest.length)));
  const partCount = Math.ceil(rows.length / partRows);
  // The same for every row, whichever of them are in the page.
  const widths = longest.map((length) => Math.min(length, MAX_CHARS_WIDE) + 3);
  // Rows with much text are higher than others, which shows once they are drawn.
  const heights = useRef(new Map<number, number>());
  const [rowHeight, setRowHeight] = useState<number>();
  const [shown, setShown] = useState({ first: 0, last: 1 });

  const heightOf = (part: number): number => heights.current.get(part) ?? Math.min(partRows, rows.length - part * partRows) * (rowHeight ?? 27);
  const measure = (part: number, body: HTMLTableSectionElement): void => {
    const change = body.offsetHeight - heightOf(part);
    const box = scroller.current;
    // What is being read stays where it is when a part above it comes out higher than thought.
    if (box && change !== 0 && body.offsetTop < box.scrollTop) box.scrollTop += change;
    heights.current.set(part, body.offsetHeight);
    if (rowHeight === undefined) setRowHeight(Math.min(...Array.from(body.rows, (row) => row.offsetHeight)));
  };
  const heightOfAll = (from: number, to: number): number => {
    let sum = 0;
    for (let part = from; part < to; part += 1) sum += heightOf(part);
    return sum;
  };
  const showWhatIsNear = (): void => {
    const box = scroller.current;
    if (!box) return;
    const margin = partRows * 16;
    let top = 0;
    let first = 0;
    while (first < partCount - 1 && top + heightOf(first) < box.scrollTop - margin) {
      top += heightOf(first);
      first += 1;
    }
    let last = first;
    while (last < partCount - 1 && top + heightOf(last) < box.scrollTop + box.clientHeight + margin) {
      top += heightOf(last);
      last += 1;
    }
    setShown((now) => (now.first === first && now.last === last ? now : { first, last }));
  };
  useLayoutEffect(showWhatIsNear);

  const last = Math.min(shown.last, partCount - 1);
  return (
    <div ref={scroller} style={{ ...BOX, overflowAnchor: 'none' }} onScroll={showWhatIsNear}>
      {/* A million rows have to stay below the height a browser can handle. */}
      <table style={{ ...TABLE, lineHeight: 1.5, tableLayout: 'fixed', width: `${widths.reduce((sum, width) => sum + width, 0)}ch`, minWidth: '100%' }}>
        <colgroup>{widths.map((width, i) => <col key={i} style={{ width: `${width}ch` }} />)}</colgroup>
        <Gap height={heightOfAll(0, shown.first)} />
        {Array.from({ length: last - shown.first + 1 }, (_, i) => shown.first + i).map((part) => (
          <SheetRows
            key={part}
            rows={rows}
            from={part * partRows}
            to={Math.min(rows.length, (part + 1) * partRows)}
            columnCount={widths.length}
            onDrawn={(body) => measure(part, body)}
          />
        ))}
        <Gap height={heightOfAll(last + 1, partCount)} />
      </table>
    </div>
  );
}

/** Holds the place of rows that are not in the page. */
function Gap({ height }: { readonly height: number }) {
  return <tbody aria-hidden="true"><tr style={{ height }} /></tbody>;
}

/** For each column, how long its longest text is. */
function longestTexts(rows: Rows): readonly number[] {
  const longest: number[] = [];
  for (const row of rows) {
    for (let i = 0; i < row.length; i += 1) longest[i] = Math.max(longest[i] ?? 4, row[i]?.length ?? 0);
  }
  return longest;
}

const SheetRows = memo(function SheetRows({ rows, from, to, columnCount, onDrawn }: {
  readonly rows: Rows;
  readonly from: number;
  readonly to: number;
  readonly columnCount: number;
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
          {Array.from({ length: columnCount }, (_, column) => (
            <td key={column} style={from + i === 0 ? FIRST_ROW_CELL : CELL}>{row[column] ?? ''}</td>
          ))}
        </tr>
      ))}
    </tbody>
  );
}, (before, now) => before.rows === now.rows && before.from === now.from && before.to === now.to);
