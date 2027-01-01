import { useEffect, useRef, useState, type RefObject } from 'react';
import type { Destination } from '../app/routes-and-cluster.ts';
import { onAskedFor, type AskedFor } from './navigation-target.ts';
import { useStableCallback } from './use-paged-list.ts';
import { useWantedRow } from './use-row-highlight.ts';

/** Hands `take` what the page was opened for, once, as soon as it is shown. */
export function useAskedFor(page: Destination, take: (asked: AskedFor) => void): void {
  const takeNow = useStableCallback(take);
  useEffect(() => onAskedFor(page, takeNow), [page, takeNow]);
}

/**
 * For a page with tabs: opens the one that was asked for, and brings the row into view that it is about. Gives that back until
 * another page is shown, for a tab that has more to do for it.
 */
export function useAskedTab(page: Destination, openTab: (tab: string) => void): {
  readonly pageRef: RefObject<HTMLDivElement | null>;
  readonly wanted: AskedFor | undefined;
} {
  const pageRef = useRef<HTMLDivElement>(null);
  const [wanted, setWanted] = useState<AskedFor>();
  useAskedFor(page, (next) => {
    openTab(next.tab);
    setWanted(next);
  });
  useEffect(() => () => setWanted(undefined), []);
  useWantedRow(pageRef, wanted?.id, wanted);
  return { pageRef, wanted };
}
