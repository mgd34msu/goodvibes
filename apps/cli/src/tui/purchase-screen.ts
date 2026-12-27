/** What the agent buys, as pages of the terminal app: the purchases with what can be done about each, the addresses they are sent to, and the limits for shops. */
import {
  ABOUT_LIMITS,
  ADDRESS_FIELDS,
  addressDraft,
  addressProblem,
  addressText,
  cardName,
  deleteAddress,
  deleteLimit,
  DELETING_LIMIT,
  isAmount,
  limitDraft,
  limitProblem,
  limitText,
  NEW_ADDRESS,
  NEW_LIMIT,
  PurchaseList,
  purchaseActions,
  purchaseAmount,
  purchaseNote,
  purchaseStateText,
  saveAddress,
  saveLimit,
  townText,
  waitsForUser,
  whyNotDone,
  whyNotLoaded,
  type AddressDraft,
  type LimitDraft,
  type Purchase,
  type PurchaseAction,
  type ShippingAddress,
  type ShopLimit,
} from '@goodvibes/client-runtime';
import { callAutoEnableRpc, withModule } from './modal-keys/loaders.ts';
import { failedNotice } from './modals/notice.ts';
import { askFirst, headed } from './page-parts.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'list' | 'addresses' | 'limits' | 'card' }
  | { readonly at: 'purchase' | 'address' | 'delete-address' | 'limit' | 'delete-limit'; readonly id: string }
  /** Without an id for a new one. */
  | { readonly at: 'address-form' | 'limit-form'; readonly id?: string | undefined };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

interface Card {
  readonly id: string;
  readonly label: string;
  readonly last4: string;
}

/** What is filled in, and for which one there is; without an id for a new one. */
interface Form<Draft> {
  readonly id?: string | undefined;
  readonly draft: Draft;
}

const MODULE = 'mod-payments';

const gone = (title: string, what: string): View => ({ title, lines: [{ text: `This ${what} was deleted.`, isWarning: true }], rows: [] });

/** Where the first of the older purchases stands that a list has got at its end. */
function firstOlder(before: readonly Purchase[], now: readonly Purchase[]): number {
  const known = new Set(before.map(({ id }) => id));
  return now.findIndex(({ id }, at) => !known.has(id) && known.has(now[at - 1]?.id ?? ''));
}

class PurchaseScreen extends PagesScreen<Page> {
  readonly name = 'Purchases';
  private readonly list: PurchaseList;
  private shown: Pick<PurchaseList, 'purchases' | 'problem' | 'hasOlder'> = { purchases: undefined, problem: undefined, hasOlder: false };
  /** What goes with the purchases, once it was read. */
  private shops: { readonly addresses: readonly ShippingAddress[]; readonly limits: readonly ShopLimit[]; readonly cards: readonly Card[] } | undefined;
  private shopsProblem: string | undefined;
  /** Counts the readings; the newest is shown. */
  private turn = 0;
  private address: Form<AddressDraft> = { draft: NEW_ADDRESS };
  private limit: Form<LimitDraft> = { draft: NEW_LIMIT };

  constructor(tui: TuiSessionState, private readonly actions: Actions) {
    super(tui, actions.renderNow, { at: 'list' });
    this.list = new PurchaseList((params) => callAutoEnableRpc(tui, MODULE, 'payments.windows.list', params), () => this.showPurchases());
  }

  begin(): void {
    this.show();
    // One after the other, since the first one may have to switch the module on
    void this.list.read().then(() => { if (!this.isOver()) void this.readShops(); });
  }

  protected leave(): void {
    this.actions.closeModal(null);
  }

  override onChanges(kind?: ChangeKind): void {
    if (kind === undefined || kind === 'purchases') void this.list.read();
    if (kind === undefined || kind === 'payments') void this.readShops();
  }

  /** The selection stays on its purchase when the list is read again. From below the list it goes to the first of the older ones. */
  private showPurchases(): void {
    if (this.isOver()) return;
    const { path, selectedIndex } = this.screen;
    const { purchases: before = [] } = this.shown;
    const at = path.length > 1 ? path[0]!.selectedIndex : selectedIndex;
    const isBelow = this.listView().rows[at]?.id === 'older';
    const { purchases, problem, hasOlder } = this.list;
    this.keepingRows(() => { this.shown = { purchases, problem, hasOlder }; });
    const older = isBelow ? firstOlder(before, purchases ?? []) : -1;
    if (older >= 0) this.follow((page) => page.at === 'list', older);
  }

  private async readShops(): Promise<void> {
    const turn = ++this.turn;
    const put = (change: () => void): void => { if (turn === this.turn) this.keepingRows(change); };
    try {
      const [{ addresses }, { rules: limits }, { profiles: cards }] = await withModule(this.tui, MODULE, () => Promise.all([
        this.client.call<{ addresses: readonly ShippingAddress[] }>('payments.addresses.list', {}),
        this.client.call<{ rules: readonly ShopLimit[] }>('payments.standing.list', {}),
        this.client.call<{ profiles: readonly Card[] }>('payments.listProfiles', {}),
      ]));
      put(() => {
        this.shops = { addresses, limits, cards };
        this.shopsProblem = undefined;
      });
    } catch (err) {
      put(() => { this.shopsProblem = whyNotLoaded(err); });
    }
  }

  private act({ method, params, said }: PurchaseAction): void {
    this.attempt(async () => {
      await this.call(method, params);
      await this.list.read();
    }, said);
  }

  /** Saves or deletes an address or a limit and reads them again. `back`: the pages that are over then, when `at` is still shown. */
  private change(doing: string, at: Page['at'], back: number, work: () => Promise<string>): void {
    this.work(doing, async () => {
      const said = await work();
      if (!this.isOver() && this.page.at === at) this.back(back);
      await this.readShops();
      return said;
    });
  }

  protected override isFilledIn(page: Page): boolean {
    if (page.at === 'address-form') {
      const address = this.shops?.addresses.find(({ id }) => id === page.id);
      return address !== undefined && !Bun.deepEquals(addressDraft(address), this.address.draft);
    }
    if (page.at !== 'limit-form') return false;
    const limit = this.shops?.limits.find(({ id }) => id === page.id);
    return limit !== undefined && !Bun.deepEquals(limitDraft(limit), this.limit.draft);
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'list': return this.listView();
      case 'purchase': return this.purchaseView(this.shown.purchases?.find(({ id }) => id === page.id));
      case 'addresses': return this.addressesView();
      case 'address-form': return this.addressFormView(page.id);
      case 'limits': return this.limitsView();
      case 'limit-form': return this.limitFormView(page.id);
      case 'card': return this.cardView();
      case 'address':
      case 'delete-address': {
        const address = this.shops?.addresses.find(({ id }) => id === page.id);
        if (!address) return gone('Address', 'address');
        return page.at === 'address' ? this.addressView(address) : askFirst({
          title: `Delete the address ${address.label}?`,
          about: addressText(address),
          label: 'Delete it',
          back: () => this.back(),
          act: () => this.change('Deleting', 'delete-address', 2, async () => {
            await deleteAddress(this.client, address);
            return `Deleted the address ${address.label}`;
          }),
        });
      }
      case 'limit':
      case 'delete-limit': {
        const limit = this.shops?.limits.find(({ id }) => id === page.id);
        if (!limit) return gone('Limit', 'limit');
        return page.at === 'limit' ? this.limitView(limit) : askFirst({
          title: `Delete the limit for ${limit.merchantPattern}?`,
          about: DELETING_LIMIT,
          label: 'Delete it',
          back: () => this.back(),
          act: () => this.change('Deleting', 'delete-limit', 2, async () => {
            await deleteLimit(this.client, limit);
            return `Deleted the limit for ${limit.merchantPattern}`;
          }),
        });
      }
    }
  }

  private listView(): View {
    const { purchases, problem, hasOlder } = this.shown;
    const { shops } = this;
    return {
      title: '',
      lines: problem !== undefined
        ? [{ text: whyNotDone('The purchases could not be loaded', problem), isWarning: true }]
        : !purchases ? [{ text: 'Loading…' }] : purchases.length === 0 ? [{ text: 'The agent has bought nothing yet.' }] : [],
      rows: [
        ...(purchases ?? []).map((purchase): Row => ({
          id: purchase.id,
          label: `${purchase.merchantName} · ${purchaseAmount(purchase)}`,
          detail: purchase.summary,
          right: purchaseStateText(purchase),
          run: () => this.open({ at: 'purchase', id: purchase.id }),
        })),
        ...(problem !== undefined
          ? [{ id: 'again', label: 'Try again', run: () => void this.list.read() }]
          : hasOlder ? [{ id: 'older', label: 'Show older', run: () => void this.list.readOlder() }] : []),
        ...(purchases ? headed('For the purchases', [
          { id: 'addresses', label: 'Shipping addresses', right: shops && String(shops.addresses.length), run: () => this.open({ at: 'addresses' }) },
          { id: 'limits', label: 'Limits for shops', right: shops && String(shops.limits.length), run: () => this.open({ at: 'limits' }) },
        ]) : []),
      ],
    };
  }

  private purchaseView(purchase: Purchase | undefined): View {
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
        run: () => this.act(action),
      })),
    };
  }

  /** A page with all addresses or all limits. `rows` has them, once they were read. */
  private shopsView(title: string, about: readonly string[], what: string, rows: readonly Row[] | undefined): View {
    const { shopsProblem: problem } = this;
    return {
      title,
      lines: [
        ...about.map((text) => ({ text })),
        ...(problem === undefined ? [] : [{ text: whyNotDone(`${what} could not be loaded`, problem), isWarning: true }]),
        ...(rows || problem !== undefined ? [] : [{ text: 'Loading…' }]),
      ],
      rows: [...(rows ?? []), ...(problem === undefined ? [] : [{ id: 'again', label: 'Try again', run: () => void this.readShops() }])],
    };
  }

  private addressesView(): View {
    const { shops } = this;
    return this.shopsView('Shipping addresses', shops?.addresses.length === 0 ? ['What the agent buys is sent to one of these. There are none yet.'] : [], 'The addresses', shops && [
      {
        id: 'new',
        label: 'New address',
        run: () => {
          // What was typed for a new one is kept until it is saved
          if (this.address.id !== undefined) this.address = { draft: NEW_ADDRESS };
          this.open({ at: 'address-form' });
        },
      },
      ...shops.addresses.map((address): Row => ({
        id: address.id, label: address.label, detail: addressText(address), run: () => this.open({ at: 'address', id: address.id }),
      })),
    ]);
  }

  private addressView(address: ShippingAddress): View {
    const { id, label, recipient, street, country } = address;
    return {
      title: label,
      lines: [recipient, street, townText(address), country].map((text) => ({ text })),
      rows: [
        {
          id: 'change',
          label: 'Change it',
          run: () => {
            this.address = { id, draft: addressDraft(address) };
            this.open({ at: 'address-form', id });
          },
        },
        { id: 'delete', label: 'Delete it…', isDanger: true, run: () => this.open({ at: 'delete-address', id }) },
      ],
    };
  }

  private addressFormView(id: string | undefined): View {
    const { draft } = this.address;
    return {
      title: id === undefined ? 'New address' : 'Change the address',
      lines: [],
      rows: [
        ...ADDRESS_FIELDS.map(({ name, label, example, isOptional }) => this.field({
          id: name, label, value: draft[name], help: example && `${example}.`, whenEmpty: isOptional ? 'if there is one' : undefined,
        }, (text) => {
          this.address = { id, draft: { ...this.address.draft, [name]: text } };
        })),
        {
          id: 'save',
          label: id === undefined ? 'Add it' : 'Save',
          decides: true,
          run: () => this.save('address-form', addressProblem(draft), async () => {
            const { label } = await saveAddress(this.client, draft, id);
            if (this.address.draft === draft) this.address = { draft: NEW_ADDRESS };
            return `${id === undefined ? 'Added' : 'Changed'} the address ${label}`;
          }),
        },
      ],
    };
  }

  private save(at: Page['at'], problem: string | undefined, work: () => Promise<string>): void {
    if (problem === undefined) this.change('Saving', at, 1, work);
    else this.say(failedNotice(problem));
  }

  private cardOf(cardId: string): string | undefined {
    const card = this.shops?.cards.find(({ id }) => id === cardId);
    return card && cardName(card);
  }

  private limitsView(): View {
    const { shops } = this;
    const [firstCard] = shops?.cards ?? [];
    const about = shops && !firstCard ? [ABOUT_LIMITS, 'A limit belongs to a card, and there is none yet. You add one in the web app, under Personal, Payments.'] : [ABOUT_LIMITS];
    return this.shopsView('Limits for shops', about, 'The limits', shops && [
      ...(firstCard ? [{
        id: 'new',
        label: 'New limit',
        run: () => {
          const { draft } = this.limit.id === undefined ? this.limit : { draft: NEW_LIMIT };
          this.limit = { draft: this.cardOf(draft.cardId) === undefined ? { ...draft, cardId: firstCard.id } : draft };
          this.open({ at: 'limit-form' });
        },
      }] : []),
      ...shops.limits.map((limit): Row => ({
        id: limit.id, label: limit.merchantPattern, detail: this.cardOf(limit.profileId), right: limitText(limit), run: () => this.open({ at: 'limit', id: limit.id }),
      })),
    ]);
  }

  private limitView(limit: ShopLimit): View {
    const { id, merchantPattern, maxAmountUsd, profileId } = limit;
    const card = this.cardOf(profileId);
    return {
      title: merchantPattern,
      lines: [
        ...(card === undefined ? [] : [{ text: card }]),
        { text: `At Max and YOLO, a purchase above $${maxAmountUsd.toFixed(2)} at this shop is bought only if you confirm it.` },
      ],
      rows: [
        {
          id: 'change',
          label: 'Change it',
          run: () => {
            this.limit = { id, draft: limitDraft(limit) };
            this.open({ at: 'limit-form', id });
          },
        },
        { id: 'delete', label: 'Delete it…', isDanger: true, run: () => this.open({ at: 'delete-limit', id }) },
      ],
    };
  }

  private fillLimit(part: Partial<LimitDraft>): void {
    this.limit = { ...this.limit, draft: { ...this.limit.draft, ...part } };
  }

  private limitFormView(id: string | undefined): View {
    const { draft } = this.limit;
    const cards = this.shops?.cards ?? [];
    return {
      title: id === undefined ? 'New limit' : 'Change the limit',
      lines: [],
      rows: [
        this.field({ id: 'shop', label: 'Address of the shop', value: draft.shop, help: 'Such as shop.example.com.' }, (shop) => this.fillLimit({ shop })),
        {
          id: 'most',
          label: 'Most in dollars',
          detail: draft.most,
          run: () => this.edit({
            label: 'Most in dollars',
            before: draft.most,
            problemOf: (text) => (isAmount(text) ? undefined : 'Not an amount above 0'),
            save: (_, most) => {
              this.fillLimit({ most: most.trim() });
              this.screen.editor = undefined;
              this.renderNow();
            },
          }),
        },
        {
          id: 'card',
          label: 'Card',
          detail: this.cardOf(draft.cardId) ?? 'missing',
          run: () => this.open({ at: 'card' }, Math.max(0, cards.findIndex((card) => card.id === draft.cardId))),
        },
        {
          id: 'save',
          label: id === undefined ? 'Add it' : 'Save',
          decides: true,
          run: () => this.save('limit-form', limitProblem(draft), async () => {
            const { merchantPattern } = await saveLimit(this.client, draft, id);
            if (this.limit.draft === draft) this.limit = { draft: NEW_LIMIT };
            return `${id === undefined ? 'Added' : 'Changed'} the limit for ${merchantPattern}`;
          }),
        },
      ],
    };
  }

  private cardView(): View {
    return {
      title: 'Card',
      lines: [],
      rows: (this.shops?.cards ?? []).map((card) => ({
        id: card.id,
        label: cardName(card),
        ...(card.id === this.limit.draft.cardId ? { right: '✓' } : {}),
        run: () => {
          this.fillLimit({ cardId: card.id });
          this.back();
        },
      })),
    };
  }
}

export function openPurchases(tui: TuiSessionState, actions: Actions): void {
  new PurchaseScreen(tui, actions).begin();
}
