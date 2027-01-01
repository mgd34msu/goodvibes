/** What one page asks another one to show when it leads there: a tab, and something on it. `use-navigation-target.ts` takes it. */
import type { Destination } from '../app/routes-and-cluster.ts';

export interface AskedFor {
  readonly page: Destination;
  readonly tab: string;
  /** The row of it, by its id there. */
  readonly id?: string | undefined;
}

/** Until that page is open and has taken it. */
let asked: AskedFor | undefined;
const pages = new Set<() => void>();

/** To be called beside the change to that page. */
export function askFor(next: AskedFor): void {
  asked = next;
  for (const look of pages) look();
}

/** Hands `take` what this page is asked for, now and from now on. Gives the way to stop. */
export function onAskedFor(page: Destination, take: (asked: AskedFor) => void): () => void {
  const look = (): void => {
    if (asked?.page !== page) return;
    const one = asked;
    asked = undefined;
    take(one);
  };
  look();
  pages.add(look);
  return () => { pages.delete(look); };
}
