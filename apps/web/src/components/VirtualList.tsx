import { Fragment, useEffect, useMemo, useRef, type ReactNode } from 'react';

interface Row {
  readonly id: string;
}

interface ListPart<T> {
  readonly key: number;
  readonly rows: readonly T[];
}

const MOST_ROWS = 50;
/** About how high a row is, for the parts that weren't in view yet. */
const ROW_PX = 80;

/**
 * Cuts the rows into parts. A row stays in the part it was in, or it would be made anew and lose the focus. It is gone
 * through from the end, because what is new or changed comes to the top: that joins the part below it as long as there
 * is room.
 */
function partsOf<T extends Row>(rows: readonly T[], before: readonly ListPart<T>[]): readonly ListPart<T>[] {
  const keyOf = new Map(before.flatMap((part) => part.rows.map(({ id }) => [id, part.key] as const)));
  const parts: { readonly key: number; readonly rows: T[] }[] = [];
  const taken = new Set<number>();
  let newKey = Math.max(0, ...before.map(({ key }) => key)) + 1;
  const begin = (key: number, row: T): void => {
    parts.push({ key, rows: [row] });
    taken.add(key);
  };
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    const key = keyOf.get(row.id);
    const part = parts.at(-1);
    const isInside = part !== undefined && (key === part.key || keyOf.get(rows[i - 1]?.id ?? '') === part.key);
    if (key !== undefined && !taken.has(key)) begin(key, row);
    else if (part && (isInside || part.rows.length < MOST_ROWS)) part.rows.push(row);
    else begin(newKey++, row);
  }
  return parts.map((part) => ({ key: part.key, rows: part.rows.toReversed() })).toReversed();
}

/**
 * The rows of a list of thousands. Only the parts near the view are laid out. When something comes in, the browser goes
 * through these few parts and not through all rows, which a phone would be busy with for a quarter of a second.
 */
export function VirtualList<T extends Row>({ rows, children }: { readonly rows: readonly T[]; readonly children: (row: T) => ReactNode }) {
  const before = useRef<readonly ListPart<T>[]>([]);
  const parts = useMemo(() => partsOf(rows, before.current), [rows]);
  useEffect(() => { before.current = parts; }, [parts]);
  return parts.map((part) => (
    <div key={part.key} className="gv-list-part" style={{ containIntrinsicHeight: `auto ${part.rows.length * ROW_PX}px` }}>
      {part.rows.map((row) => <Fragment key={row.id}>{children(row)}</Fragment>)}
    </div>
  ));
}
