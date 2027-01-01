/** Lists that GitHub, Jira and the like hand out page by page, without saying how many entries there are. */
import { refusalOf, whyNotDone, whyNotLoaded } from '@goodvibes/client-runtime';
import type { RefusalCode } from '@goodvibes/contracts';
import { eachListPage, type ReadListPage } from '@goodvibes/contracts/paged-list';
import { askedNow } from './screen-auto-refresh.ts';
import type { Row, View } from './pages.ts';

export interface Failure {
  readonly problem: string;
  readonly code: RefusalCode | undefined;
}

export const failureOf = (err: unknown): Failure => ({ problem: whyNotLoaded(err), code: refusalOf(err) });
export const warned = (text: string | undefined): View<unknown>['lines'] => (text === undefined ? [] : [{ text, isWarning: true }]);

export class ServiceList<T extends { readonly id: string | number }> {
  items: readonly T[] = [];
  /** What is missing after the last one: a page that is on its way, the next one, one that did not come, or none. */
  rest: 'loading' | 'more' | 'failed' | 'none' = 'loading';
  failure: Failure | undefined;
  private tryAgain: (() => void) | undefined;
  private readonly pages = eachListPage(async (cursor) => {
    for (let run = askedNow();;) {
      try {
        return await run(() => this.readPage(cursor));
      } catch (err) {
        run = await new Promise<typeof run>((resolve) => {
          this.tryAgain = () => resolve(askedNow());
          this.change(() => {
            this.rest = 'failed';
            this.failure = failureOf(err);
          });
        });
      }
    }
  }, ({ id }: T) => id);

  constructor(
    readonly label: string,
    private readonly readPage: ReadListPage<T>,
    /** Changes what is shown and draws it. */
    private readonly change: (change: () => void) => void,
  ) {
    void this.readNext();
  }

  /** Reads the next page, or the one that did not come. */
  goOn(): void {
    if (this.rest !== 'more' && this.rest !== 'failed') return;
    const hasFailed = this.rest === 'failed';
    this.change(() => {
      this.rest = 'loading';
      this.failure = undefined;
    });
    if (hasFailed) this.tryAgain?.();
    else void this.readNext();
  }

  /** Shows an entry as it is now. A search at the service may know of the change only later. */
  replace(item: T): void {
    this.change(() => { this.items = this.items.map((one) => (one.id === item.id ? item : one)); });
  }

  private async readNext(): Promise<void> {
    const page = await this.pages.next();
    this.change(() => {
      if (!page.done) this.items = [...this.items, ...page.value.items];
      this.rest = page.done || page.value.nextCursor === undefined ? 'none' : 'more';
    });
    if (this.items.length === 0) this.goOn();
  }

  /** How many there are, as far as that is known. */
  get count(): string {
    if (this.failure && this.items.length === 0) return 'not loaded';
    if (this.items.length === 0) return this.rest === 'none' ? 'none' : '…';
    return this.rest === 'none' ? String(this.items.length) : `more than ${this.items.length}`;
  }

  /** What stands above the rows: why some are missing, or that there are none. */
  lines(none: string): View<unknown>['lines'] {
    const { items, rest, failure } = this;
    return [
      ...(failure ? warned(whyNotDone(`${items.length > 0 ? 'The rest' : 'This'} could not be loaded`, failure.problem)) : []),
      ...(items.length > 0 || failure ? [] : [{ text: rest === 'none' ? none : 'Loading…' }]),
    ];
  }

  /** A row for each, and one for what is missing after them. */
  rows(rowOf: (item: T) => Row<unknown>): Row<unknown>[] {
    const { items, rest, failure } = this;
    return [
      ...items.map(rowOf),
      ...(failure ? [{ id: 'again', label: 'Try again', run: () => this.goOn() }] : []),
      ...(!failure && items.length > 0 && rest !== 'none' ? [{
        id: 'more', label: rest === 'loading' ? 'More are loading…' : 'Show more', isMuted: rest === 'loading', run: () => this.goOn(),
      }] : []),
    ];
  }
}
