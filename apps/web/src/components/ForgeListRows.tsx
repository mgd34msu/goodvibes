import { useState, type ReactNode } from 'react';
import { whyNotDone } from '@goodvibes/client-runtime';
import type { Reading } from '../lib/use-readings.ts';
import type { ForgeList } from '../lib/use-forge-list.ts';
import { LIST_PAGE_ROWS } from '../lib/use-paged-list.ts';
import { LoadMore } from './LoadMore.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

const MORE: Reading = { isShown: true, waits: 'more' };

/** How many there are, behind a heading: ` (250)`, or ` (250+)` as long as some are missing. Nothing before they came. */
export function forgeListCount({ isLoaded, items, rest }: Pick<ForgeList<unknown>, 'isLoaded' | 'items' | 'rest'>): string {
  return isLoaded ? ` (${items.length}${rest === 'none' ? '' : '+'})` : '';
}

/** The rows of a list of issues or pull requests. The next page comes when the end is in view. */
export function ForgeListRows<T>(props: {
  readonly list: ForgeList<T>;
  /** What is listed, in the plural: "issues". */
  readonly noun: string;
  /** What it says when there is none. */
  readonly none?: string | undefined;
  readonly children: (item: T) => ReactNode;
}) {
  const { list, noun, none = `No ${noun}.`, children } = props;
  const [drawn, setDrawn] = useState(LIST_PAGE_ROWS);
  const { items, isLoaded, isLoading, rest, problem, reading } = list;
  const why = (reading || isLoading) && <LoadStatusLine reading={reading} what={`The ${noun}`} onLoad={list.goOn} />;
  if (!isLoaded) return why || null;
  return (
    <>
      {why}
      {(items.length > 0 || rest === 'more') && (
        <div className="gv-long-list">
          {items.slice(0, drawn).map((item) => <div key={list.idOf(item)} className="gv-list-part" data-row={list.idOf(item)}>{children(item)}</div>)}
          <LoadMore
            shown={Math.min(drawn, items.length)}
            hasMore={drawn < items.length || (rest === 'more' && !reading)}
            onMore={() => {
              setDrawn((n) => n + LIST_PAGE_ROWS);
              if (drawn >= items.length) list.goOn();
            }}
          />
        </div>
      )}
      {items.length === 0 && rest === 'none' && <div className="gv-muted">{none}</div>}
      {rest === 'loading' && <div className="gv-muted" role="status">Loading more {noun}…</div>}
      {rest === 'failed' && !reading && (
        <div className="gv-row-wrap gv-muted" role="status">
          <span>{whyNotDone(`The rest of the ${noun} did not load`, problem)}</span>
          <button type="button" className="gv-btn" onClick={list.goOn}>Try again</button>
        </div>
      )}
      {rest === 'waits' && !reading && <LoadStatusLine reading={MORE} what={`The ${noun}`} onLoad={list.goOn} />}
    </>
  );
}
