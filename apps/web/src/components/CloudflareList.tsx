/** A list of what there is at Cloudflare. It loads by itself, can be searched, and says when there is nothing. */
import { useState, type ReactNode } from 'react';
import { foldSearchText, foldedSearchTerms, holdsEveryTerm } from '@goodvibes/contracts/search-text';
import type { CloudflarePart } from '../lib/cloudflare.ts';
import { isUpToDate, useReadingByItself, useReadings, type Reading, type WhyRead } from '../lib/use-readings.ts';
import { LIST_PAGE_ROWS } from '../lib/use-paged-list.ts';
import { LoadMore } from './LoadMore.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

export interface CloudflareRead<T> {
  readonly items: readonly T[];
  readonly reading: Reading | undefined;
  /** After something was changed here, or for a press. */
  readonly load: (why?: WhyRead) => void;
}

/** Everything that `method` lists for `place`, which stays the same as long as the component is shown. */
export function useCloudflareRead<T>(
  { client, changes }: Pick<CloudflarePart, 'client' | 'changes'>, method: string, place: Readonly<Record<string, string>>, itemsOf: (answer: never) => readonly T[],
): CloudflareRead<T> {
  const [items, setItems] = useState<readonly T[]>([]);
  const { readings, read } = useReadings(client);
  const load = (why?: WhyRead): void => void read<never>('list', method, place, (answer) => setItems(itemsOf(answer)), why);
  useReadingByItself(client, client !== null, changes, load);
  return { items, reading: readings['list'], load };
}

export function CloudflareList<T extends { readonly id: string }>({ list, what, none, textOf, children }: {
  readonly list: CloudflareRead<T>;
  /** As a sentence begins with it: "The tunnels". */
  readonly what: string;
  readonly none: string;
  /** What a search looks in. */
  readonly textOf: (item: T) => string;
  readonly children: (item: T) => ReactNode;
}) {
  const [query, setQuery] = useState('');
  const [drawn, setDrawn] = useState(LIST_PAGE_ROWS);
  const { items, reading, load } = list;
  const terms = foldedSearchTerms(query);
  const found = terms.length > 0 ? items.filter((item) => holdsEveryTerm(foldSearchText(textOf(item)), terms)) : items;
  return (
    <>
      <LoadStatusLine reading={reading} what={what} onLoad={() => load({ isByPerson: true })} />
      {items.length > LIST_PAGE_ROWS && (
        <input
          className="gv-input"
          type="search"
          aria-label={`Search ${what.toLowerCase()}`}
          placeholder={`Search ${items.length}`}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setDrawn(LIST_PAGE_ROWS);
          }}
        />
      )}
      {found.length > 0 && (
        <div className="gv-long-list">
          {found.slice(0, drawn).map((item) => <div key={item.id} className="gv-list-part" data-row={item.id}>{children(item)}</div>)}
          <LoadMore shown={drawn} hasMore={drawn < found.length} onMore={() => setDrawn((n) => n + LIST_PAGE_ROWS)} />
        </div>
      )}
      {isUpToDate(reading) && found.length === 0 && <div className="gv-muted">{query.trim() ? 'Nothing found.' : none}</div>}
    </>
  );
}
