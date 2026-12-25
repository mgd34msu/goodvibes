import { Fragment, useState, type ReactNode } from 'react';
import type { ForgeList } from '../lib/use-forge-list.ts';
import { LIST_PAGE_ROWS } from '../lib/use-paged-list.ts';
import { ListEnd } from './ListEnd.tsx';

/** How many there are, for a heading: `250`, or `250+` as long as some are missing. */
export function forgeListCount(list: Pick<ForgeList<unknown>, 'items' | 'rest'>): string {
  return `${list.items.length}${list.rest === 'none' ? '' : '+'}`;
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
  if (!list.isLoaded) return null;
  return (
    <>
      <div className="gv-long-list">
        {list.items.slice(0, drawn).map((item) => <Fragment key={list.idOf(item)}>{children(item)}</Fragment>)}
        <ListEnd shown={drawn} hasMore={drawn < list.items.length} onMore={() => setDrawn((n) => n + LIST_PAGE_ROWS)} />
      </div>
      {list.items.length === 0 && list.rest === 'none' && <div className="gv-muted">No {noun}.</div>}
      {list.rest === 'loading' && <div className="gv-muted" role="status">Loading more {noun}…</div>}
      {list.rest === 'failed' && <div className="gv-muted" role="status">The rest of the {noun} did not load.</div>}
    </>
  );
}
