/** What was cut off by a restart and what was not delivered, as pages of the terminal app: read it, have it done again or leave it. */
import { whyNotDone } from '@goodvibes/client-runtime';
import {
  OUTBOX_ACTIONS,
  OUTBOX_LISTS,
  OUTBOX_NOT_AGAIN,
  OUTBOX_ROWS_AT_ONCE,
  outboxRowAbout,
  outboxRowName,
  outboxRowText,
  settleOutboxRow,
  type OutboxAction,
  type OutboxListName,
  type OutboxPage,
  type OutboxRow,
} from '@goodvibes/client-runtime/outbox';
import { oneLine } from './modals/mail.ts';
import { doneNotice } from './modals/notice.ts';
import { PagedRows } from './paged-rows.ts';
import { PagesScreen, type ChangeKind, type View as PagesView } from './pages.ts';
import { clipText } from './surface-kit.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'start' }
  | { readonly at: 'list'; readonly list: OutboxListName }
  | { readonly at: 'row'; readonly list: OutboxListName; readonly row: OutboxRow };
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;
type Rows = PagedRows<{ readonly id: string; readonly row: OutboxRow }>;

const LISTS = ['cut-off', 'failed'] as const satisfies readonly OutboxListName[];
const TEXT_CHARS = 200;

class OutboxScreen extends PagesScreen<Page> {
  readonly name = 'Cut Off or Not Delivered';
  private readonly rowsOf: Readonly<Record<OutboxListName, Rows>> = { 'cut-off': this.rowsFrom('cut-off'), failed: this.rowsFrom('failed') };

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'start' });
  }

  begin(): void {
    this.show();
    this.reload();
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined || kind === 'undelivered') this.reload();
  }

  private reload(): void {
    for (const list of LISTS) void this.rowsOf[list].reload();
  }

  private rowsFrom(list: OutboxListName): Rows {
    /** The service goes on from the last row it gave, not from a number of them. */
    const cursors = new Map<number, string>();
    const rows: Rows = new PagedRows(async ({ limit, offset }) => {
      const page = await this.call(OUTBOX_LISTS[list].method, { limit: Math.min(OUTBOX_ROWS_AT_ONCE, limit), cursor: cursors.get(offset) ?? '' }) as OutboxPage;
      const read = offset + page.rows.length;
      if (page.nextCursor !== undefined) cursors.set(read, page.nextCursor);
      return { items: page.rows.map((row) => ({ id: String(row.id), row })), total: page.nextCursor === undefined ? read : Math.max(page.total, read + 1) };
    }, () => this.follow((page) => page.at === 'list' && page.list === list, rows.selectedIndex));
    return rows;
  }

  protected override selected(page: Page, index: number): void {
    if (page.at === 'list') this.rowsOf[page.list].select(index);
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'start': return this.startView();
      case 'list': return this.listView(page.list);
      case 'row': return this.rowView(page.list, page.row);
    }
  }

  private startView(): View {
    return {
      title: '',
      lines: LISTS.flatMap((list) => {
        const { problem } = this.rowsOf[list];
        return problem === undefined ? [] : [{ text: whyNotDone(`${OUTBOX_LISTS[list].what} could not be loaded`, problem), isWarning: true }];
      }),
      rows: LISTS.map((list) => {
        const { rows, total, problem } = this.rowsOf[list];
        return {
          id: list,
          label: OUTBOX_LISTS[list].title,
          right: rows ? (total === 0 ? 'none' : String(total)) : problem === undefined ? '…' : 'could not be loaded',
          run: () => this.open({ at: 'list', list }, this.rowsOf[list].selectedIndex),
        };
      }),
    };
  }

  private chatOf({ sessionId }: OutboxRow): string | undefined {
    return sessionId === undefined ? undefined : this.client.getState().sessions.find(({ id }) => id === sessionId)?.title;
  }

  private listView(list: OutboxListName): View {
    const { title, what, none } = OUTBOX_LISTS[list];
    const { rows, total, problem } = this.rowsOf[list];
    return {
      title,
      lines: [
        ...(problem === undefined ? [] : [{ text: whyNotDone(`${what} could not be loaded`, problem), isWarning: true }]),
        ...(rows ? (total === 0 ? [{ text: none }] : []) : problem === undefined ? [{ text: 'Loading…' }] : []),
      ],
      rowsToCome: total - (rows?.length ?? 0),
      rows: [
        ...(rows ?? []).map(({ id, row }) => ({
          id,
          label: outboxRowName(row),
          detail: clipText(oneLine(outboxRowText(row) ?? row.lastError ?? outboxRowAbout(row, this.chatOf(row))), TEXT_CHARS),
          run: () => this.open({ at: 'row', list, row }),
        })),
        ...(problem === undefined ? [] : [{ id: 'again', label: 'Try again', run: () => void this.rowsOf[list].reload() }]),
      ],
    };
  }

  private rowView(list: OutboxListName, row: OutboxRow): View {
    const text = outboxRowText(row);
    return {
      title: outboxRowName(row),
      lines: [
        ...(row.lastError ? [{ text: row.lastError, isWarning: true }] : []),
        { text: outboxRowAbout(row, this.chatOf(row)) },
      ],
      rows: OUTBOX_ACTIONS[list].map((action) => ({ id: action.label, label: action.label, decides: true, run: () => this.settle(list, row, action) })),
      ...(text === undefined ? {} : { written: { text } }),
    };
  }

  private settle(list: OutboxListName, row: OutboxRow, action: OutboxAction): void {
    const { page } = this;
    this.attempt(async () => {
      const isDone = await settleOutboxRow(this.call, row, action);
      void this.rowsOf[list].reload();
      if (!isDone) throw new Error(OUTBOX_NOT_AGAIN);
      if (this.page === page) this.back();
      this.say(doneNotice(action.said));
    });
  }
}

export function openOutboxScreen(tui: TuiSessionState, actions: Actions): void {
  new OutboxScreen(tui, actions).begin();
}
