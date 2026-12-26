/** What the agent buys, as pages of the terminal app: the list, and each purchase with what can be done about it. */
import {
  PurchaseList,
  purchaseActions,
  purchaseAmount,
  purchaseNote,
  purchaseStateText,
  waitsForUser,
  whyNotDone,
  type Purchase,
  type PurchaseAction,
} from '@goodvibes/client-runtime';
import { callAutoEnableRpc, type ModalKeyEvent, type ModalNav } from './modal-keys/loaders.ts';
import { escapeOnPage, pagesOnScreen, PagesVisit, pressOnPage, rowOfHit, type Pages, type PagesOnScreen, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type PurchasePage = { readonly at: 'list' } | { readonly at: 'purchase'; readonly id: string };

type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

export interface PurchaseScreen extends Pages<PurchasePage, PurchaseVisit> {
  readonly kind: 'purchases';
  readonly list: PurchaseList;
}

type View = PagesView<PurchaseVisit>;

class PurchaseVisit extends PagesVisit<PurchasePage, PurchaseVisit, PurchaseScreen> {
  readonly name = 'Purchases';

  constructor(tui: TuiSessionState, private readonly actions: Actions, screen: PurchaseScreen) {
    super(tui, actions.renderNow, screen);
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  act({ method, params, said }: PurchaseAction): void {
    this.attempt(async () => {
      await this.call(method, params);
      await this.screen.list.read();
    }, said);
  }
}

/** The selection stays on its purchase when the list is read again. From below the list it goes to the first of the older ones. */
function selectionAfter(before: readonly Purchase[], now: readonly Purchase[], selectedIndex: number): number {
  const selected = before[selectedIndex];
  if (selected) return Math.max(0, now.findIndex(({ id }) => id === selected.id));
  if (before.length === 0) return 0;
  const known = new Set(before.map(({ id }) => id));
  const firstOlder = now.findIndex(({ id }, at) => !known.has(id) && known.has(now[at - 1]?.id ?? ''));
  return firstOlder < 0 ? now.length : firstOlder;
}

function listView({ list }: PurchaseScreen): View {
  const { purchases, problem, hasOlder } = list;
  const lines = problem !== undefined
    ? [{ text: whyNotDone('The purchases could not be loaded', problem), isWarning: true }]
    : !purchases ? [{ text: 'Loading…' }] : purchases.length === 0 ? [{ text: 'The agent has bought nothing yet.' }] : [];
  return {
    title: '',
    lines,
    rows: [
      ...(purchases ?? []).map((purchase) => ({
        id: purchase.id,
        label: `${purchase.merchantName} · ${purchaseAmount(purchase)}`,
        detail: purchase.summary,
        right: purchaseStateText(purchase),
        run: (visit: PurchaseVisit) => visit.open({ at: 'purchase', id: purchase.id }),
      })),
      ...(problem !== undefined
        ? [{ id: 'again', label: 'Try again', run: () => void list.read() }]
        : hasOlder ? [{ id: 'older', label: 'Show older', run: () => void list.readOlder() }] : []),
    ],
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
      decides: true,
      run: (visit) => visit.act(action),
    })),
  };
}

function shownView(screen: PurchaseScreen): View {
  const page = screen.path.at(-1)?.page;
  return page?.at === 'purchase' ? purchaseView(screen.list.purchases?.find(({ id }) => id === page.id)) : listView(screen);
}

/** What is drawn; everything that can change on the screen is in it. */
export const purchasesOnScreen = (screen: PurchaseScreen): PagesOnScreen => pagesOnScreen(screen, shownView(screen));

export function openPurchases(tui: TuiSessionState, actions: Actions): void {
  let shown: readonly Purchase[] = [];
  const list = new PurchaseList((params) => callAutoEnableRpc(tui, 'mod-payments', 'payments.windows.list', params), () => {
    if (visit.isOver()) return;
    const at = screen.path.length > 1 ? screen.path[0]! : screen;
    const now = list.purchases ?? [];
    at.selectedIndex = selectionAfter(shown, now, at.selectedIndex);
    shown = now;
    actions.renderNow();
  });
  const screen: PurchaseScreen = { kind: 'purchases', list, path: [{ page: { at: 'list' }, selectedIndex: 0 }], selectedIndex: 0, search: '' };
  const visit = new PurchaseVisit(tui, actions, screen);
  tui.activeWorkspaceModal = screen;
  actions.renderNow();
  void list.read();
}

/** A purchase changed, or may have while there was no connection: the purchases that are shown are read again. */
export function refreshPurchases(tui: TuiSessionState): void {
  const screen = tui.activeWorkspaceModal;
  if (screen?.kind === 'purchases') void screen.list.read();
}

/** Esc: a page back. */
export function leavePurchases(tui: TuiSessionState, actions: Actions, screen: PurchaseScreen): void {
  if (escapeOnPage(screen)) actions.renderNow();
  else new PurchaseVisit(tui, actions, screen).back();
}

export function handlePurchaseKey(tui: TuiSessionState, actions: Actions, screen: PurchaseScreen, ev: ModalKeyEvent, nav: ModalNav): void {
  if (pressOnPage(screen, () => shownView(screen), new PurchaseVisit(tui, actions, screen), ev, nav)) actions.renderNow();
}

export function clickPurchase(tui: TuiSessionState, actions: Actions, screen: PurchaseScreen, hitId: string): void {
  const at = rowOfHit(hitId);
  if (at === undefined) return;
  screen.selectedIndex = at;
  handlePurchaseKey(tui, actions, screen, { kind: 'key', name: 'return' }, 'choose');
}
