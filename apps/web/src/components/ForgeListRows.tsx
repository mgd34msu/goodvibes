import { Fragment, useState, type ReactNode } from 'react';
import type { Reading } from '../lib/readings.ts';
import type { ForgeList } from '../lib/use-forge-list.ts';
import { LIST_PAGE_ROWS } from '../lib/use-paged-list.ts';
import { ListEnd } from './ListEnd.tsx';
import { ReadingLine } from './ReadingLine.tsx';

const MORE: Reading = { isShown: true, waits: 'more' };

/** How many there are, behind a heading: ` (250)`, or ` (250+)` as long as some are missing. Nothing before they came. */
export function forgeListCount({ isLoaded, items, rest }: Pick<ForgeList<unknown>, 'isLoaded' | 'items' | 'rest'>): string {
  return isLoaded ? ` (${items.length}${rest === 'none' ? '' : '+'})` : '';
}

/** The rows of a list of issues or pull requests. The end says whether more are on their way. */
export function ForgeListRows<T>(props: {
  readonly list: ForgeList<T>;
  /** What is listed, in the plural: "issues". */
  readonly noun: string;
  readonly children: (item: T) => ReactNode;
}) {
  const { list, noun, children } = props;
  const [drawn, setDrawn] = useState(LIST_PAGE_ROWS);
  const waiting = list.reading && <ReadingLine reading={list.reading} what={`The ${noun}`} onLoad={list.goOn} />;
  if (!list.isLoaded) return waiting;
  return (
    <>
      {waiting}
      <div className="gv-long-list">
        {list.items.slice(0, drawn).map((item) => <Fragment key={list.idOf(item)}>{children(item)}</Fragment>)}
        <ListEnd shown={drawn} hasMore={drawn < list.items.length} onMore={() => setDrawn((n) => n + LIST_PAGE_ROWS)} />
      </div>
      {list.items.length === 0 && list.rest === 'none' && <div className="gv-muted">No {noun}.</div>}
      {list.rest === 'loading' && <div className="gv-muted" role="status">Loading more {noun}…</div>}
      {list.rest === 'failed' && (
        <div className="gv-row-wrap gv-muted" role="status">
          <span>The rest of the {noun} did not load.</span>
          <button type="button" className="gv-btn" onClick={list.goOn}>Try again</button>
        </div>
      )}
      {list.rest === 'waits' && !waiting && <ReadingLine reading={MORE} what={`The ${noun}`} onLoad={list.goOn} />}
    </>
  );
}
