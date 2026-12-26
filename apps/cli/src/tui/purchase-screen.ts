/** What the agent buys, as pages of the terminal app: the list, and each purchase with what can be done about it. */
import {
  listedPurchases,
  purchaseActions,
  purchaseAmount,
  purchaseNote,
  purchaseStateText,
  waitsForUser,
  type Purchase,
  type PurchaseAction,
} from '@goodvibes/client-runtime';
import { callAutoEnableRpc, type ModalKeyEvent, type ModalNav } from './modal-keys/loaders.ts';
import { failure } from './modals/notice.ts';
import { escapeOnPage, pagesOnScreen, PagesVisit, pressOnPage, rowOfHit, type Pages, type PagesOnScreen, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type PurchasePage = { readonly at: 'list' } | { readonly at: 'purchase'; readonly id: string };

type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

export interface PurchaseScreen extends Pages<PurchasePage, PurchaseVisit> {
  readonly kind: 'purchases';
  /** Missing until they are loaded. */
  purchases?: readonly Purchase[] | undefined;
  /** Counts the readings, so that only the newest one is shown. */
  reading: number;
}

type View = PagesView<PurchaseVisit>;

class PurchaseVisit extends PagesVisit<PurchasePage, PurchaseVisit, PurchaseScreen> {
  constructor(tui: TuiSessionState, private readonly actions: Actions, screen: PurchaseScreen) {
    super(tui, actions.renderNow, screen);
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  async read(): Promise<void> {
    const { screen } = this;
    const reading = ++screen.reading;
    const { windows } = await callAutoEnableRpc<{ windows: Purchase[] }>(this.tui, 'mod-payments', 'payments.windows.list', {});
    if (this.isOver() || reading !== screen.reading) return;
    // The list may have grown above the selected one.
    const isList = screen.path.at(-1)?.page.at === 'list';
    const selected = isList ? listedPurchases(screen.purchases ?? [])[screen.selectedIndex]?.id : undefined;
    screen.purchases = windows;
    if (selected) screen.selectedIndex = Math.max(0, listedPurchases(windows).findIndex(({ id }) => id === selected));
    this.renderNow();
  }

  act({ method, params, said }: PurchaseAction): void {
    this.attempt(async () => {
      await this.call(method, params);
      await this.read();
    }, said);
  }
}

function listView({ purchases }: PurchaseScreen): View {
  if (!purchases) return { title: '', lines: [{ text: 'Loading…' }], rows: [] };
  return {
    title: '',
    lines: purchases.length === 0 ? [{ text: 'The agent has bought nothing yet.' }] : [],
    rows: listedPurchases(purchases).map((purchase) => ({
      id: purchase.id,
      label: `${purchase.merchantName} · ${purchaseAmount(purchase)}`,
      detail: purchase.summary,
      right: purchaseStateText(purchase),
      run: (visit) => visit.open({ at: 'purchase', id: purchase.id }),
    })),
  };
}

function purchaseView(purchase: Purchase | undefined): View {
  if (!purchase) return { title: 'Purchase', lines: [{ text: 'This purchase no longer exists.', isWarning: true }], rows: [] };
  const note = purchaseNote(purchase);
  return {
    title: purchase.merchantName,
    lines: [
      { text: `${purchaseAmount(purchase)} at ${purchase.merchantDomain} · ${purchaseStateText(purchase)}` },
      { text: purchase.summary },
      ...(note ? [{ text: note, isWarning: waitsForUser(purchase) || purchase.unconfirmedPurchaseId !== undefined }] : []),
    ],
    rows: purchaseActions(purchase).map((action) => ({
      id: action.method,
      label: action.label,
      isDanger: action.isDanger,
      run: (visit) => visit.act(action),
    })),
  };
}

function shownView(screen: PurchaseScreen): View {
  const page = screen.path.at(-1)?.page;
  return page?.at === 'purchase' ? purchaseView(screen.purchases?.find(({ id }) => id === page.id)) : listView(screen);
}

/** What is drawn; everything that can change on the screen is in it. */
export const purchasesOnScreen = (screen: PurchaseScreen): PagesOnScreen => pagesOnScreen(screen, shownView(screen));

export function openPurchases(tui: TuiSessionState, actions: Actions): void {
  tui.activeWorkspaceModal = {
    kind: 'purchases',
    path: [{ page: { at: 'list' }, selectedIndex: 0 }],
    selectedIndex: 0,
    search: '',
    reading: 0,
  };
  actions.renderNow();
  refreshPurchases(tui, actions);
}

/** A purchase changed, or may have while there was no connection: the purchases that are shown are read again. */
export function refreshPurchases(tui: TuiSessionState, actions: Actions): void {
  const screen = tui.activeWorkspaceModal;
  if (screen?.kind !== 'purchases') return;
  const visit = new PurchaseVisit(tui, actions, screen);
  void visit.read().catch((err: unknown) => {
    screen.purchases ??= [];
    visit.say(failure(err));
  });
}

/** Esc: a page back. */
export function leavePurchases(tui: TuiSessionState, actions: Actions, screen: PurchaseScreen): void {
  if (escapeOnPage(screen)) actions.renderNow();
  else new PurchaseVisit(tui, actions, screen).back();
}

export function handlePurchaseKey(tui: TuiSessionState, actions: Actions, screen: PurchaseScreen, ev: ModalKeyEvent, nav: ModalNav): void {
  if (pressOnPage(screen, shownView(screen), new PurchaseVisit(tui, actions, screen), ev, nav)) actions.renderNow();
}

export function clickPurchase(tui: TuiSessionState, actions: Actions, screen: PurchaseScreen, hitId: string): void {
  const at = rowOfHit(hitId);
  if (at === undefined) return;
  screen.selectedIndex = at;
  handlePurchaseKey(tui, actions, screen, { kind: 'key', name: 'return' }, 'choose');
}
