/**
 * What the agent buys, as pages of the terminal app: the purchases with what can be done about each, the cards they are paid
 * with, the addresses they are sent to, and the limits for shops.
 */
import {
  ABOUT_CARD_NUMBERS,
  ABOUT_CVV,
  ABOUT_LIMITS,
  addCard,
  ADDRESS_FIELDS,
  addressDraft,
  addressProblem,
  addressText,
  cardName,
  cardNumberProblem,
  cardPurchaseAmount,
  checkCardLimit,
  deleteAddress,
  deleteCard,
  deleteCardNumber,
  deleteLimit,
  DELETING_LIMIT,
  formatExpiry,
  isAmount,
  isCurrentExpiry,
  isCvv,
  limitDraft,
  limitProblem,
  limitText,
  listCards,
  NEW_ADDRESS,
  NEW_CARD,
  NEW_LIMIT,
  newCardProblem,
  NO_EXPIRY,
  PurchaseList,
  purchaseActions,
  purchaseAmount,
  purchaseNote,
  purchaseStateText,
  readCardPurchases,
  saveAddress,
  saveLimit,
  spendingText,
  storeCardNumber,
  storeCvv,
  townText,
  typedExpiry,
  waitsForUser,
  whyNotDone,
  whyNotLoaded,
  type AddressDraft,
  type CardExpiry,
  type CardNumber,
  type CardPurchase,
  type CardSpending,
  type LimitDraft,
  type NewCard,
  type PaymentCard,
  type Purchase,
  type PurchaseAction,
  type ShippingAddress,
  type ShopLimit,
} from '@goodvibes/client-runtime';
import { callAutoEnableRpc, withModule } from './modal-keys/loaders.ts';
import { dayOrTime } from './modals/mail.ts';
import { failedNotice } from './modals/notice.ts';
import { askFirst, headed } from './page-parts.ts';
import { PagedRows } from './paged-rows.ts';
import { PagesScreen, type ChangeKind, type Row as PagesRow, type View as PagesView } from './pages.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Page =
  | { readonly at: 'list' | 'cards' | 'new-card' | 'addresses' | 'limits' | 'card-of-limit' }
  | { readonly at: 'purchase' | 'card' | 'card-number' | 'delete-number' | 'delete-card' | 'address' | 'delete-address' | 'limit' | 'delete-limit'; readonly id: string }
  /** Without an id for a new one. */
  | { readonly at: 'address-form' | 'limit-form'; readonly id?: string | undefined };
type Row = PagesRow<unknown>;
type View = PagesView<unknown>;
type Actions = Pick<TuiSessionActions, 'renderNow' | 'closeModal'>;

const NO_NUMBER: CardNumber = { holder: '', number: '', cvv: '', postalCode: '', ...NO_EXPIRY };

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
  private shops: { readonly addresses: readonly ShippingAddress[]; readonly limits: readonly ShopLimit[]; readonly cards: readonly PaymentCard[] } | undefined;
  private shopsProblem: string | undefined;
  /** Counts the readings; the newest is shown. */
  private turn = 0;
  private address: Form<AddressDraft> = { draft: NEW_ADDRESS };
  private limit: Form<LimitDraft> = { draft: NEW_LIMIT };
  private newCard: NewCard = NEW_CARD;
  /** What is typed to store the number of a card. It is only here, and gone with its page. */
  private number: CardNumber = NO_NUMBER;
  /** What was bought with the card that is open. */
  private bought: PagedRows<CardPurchase, CardSpending> | undefined;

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
    if ((kind === undefined || kind === 'payments' || kind === 'purchases') && this.screen.path.some(({ page }) => page.at === 'card')) void this.bought?.reload();
  }

  protected override selected(page: Page, index: number): void {
    if (page.at === 'card') this.bought?.select(index - this.aboveBought(page.id));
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
      const [{ addresses }, { rules: limits }, cards] = await withModule(this.tui, MODULE, () => Promise.all([
        this.client.call<{ addresses: readonly ShippingAddress[] }>('payments.addresses.list', {}),
        this.client.call<{ rules: readonly ShopLimit[] }>('payments.standing.list', {}),
        listCards(this.client),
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

  /** Saves or deletes a card, an address or a limit and reads them again. `back`: the pages that are over then, when `at` is still shown. */
  private change(doing: string, at: Page['at'], back: number, work: () => Promise<string>): void {
    this.work(doing, async () => {
      const said = await work();
      if (!this.isOver() && this.page.at === at) this.back(back);
      await this.readShops();
      return said;
    });
  }

  protected override isFilledIn(page: Page): boolean {
    if (page.at === 'card-number') return `${this.number.holder}${this.number.number}${this.number.cvv}${this.number.postalCode}` !== '';
    if (page.at === 'address-form') {
      const address = this.shops?.addresses.find(({ id }) => id === page.id);
      return address !== undefined && !Bun.deepEquals(addressDraft(address), this.address.draft);
    }
    if (page.at !== 'limit-form') return false;
    const limit = this.shops?.limits.find(({ id }) => id === page.id);
    return limit !== undefined && !Bun.deepEquals(limitDraft(limit), this.limit.draft);
  }

  protected override drop(page: Page): void {
    if (page.at === 'card-number') this.number = NO_NUMBER;
  }

  protected view(page: Page): View {
    switch (page.at) {
      case 'list': return this.listView();
      case 'purchase': return this.purchaseView(this.shown.purchases?.find(({ id }) => id === page.id));
      case 'cards': return this.cardsView();
      case 'new-card': return this.newCardView();
      case 'card':
      case 'card-number':
      case 'delete-number':
      case 'delete-card': {
        const card = this.shops?.cards.find(({ id }) => id === page.id);
        return card ? this.pageOfCard(page.at, card) : gone('Card', 'card');
      }
      case 'addresses': return this.addressesView();
      case 'address-form': return this.addressFormView(page.id);
      case 'limits': return this.limitsView();
      case 'limit-form': return this.limitFormView(page.id);
      case 'card-of-limit': return this.cardOfLimitView();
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
          { id: 'cards', label: 'Cards', right: shops && String(shops.cards.length), run: () => this.open({ at: 'cards' }) },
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

  /** A page with all cards, all addresses or all limits. `rows` has them, once they were read. */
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

  private cardsView(): View {
    const { shops } = this;
    return this.shopsView('Cards', shops?.cards.length === 0 ? ['The agent pays with one of these. There are none yet.'] : [], 'The cards', shops && [
      { id: 'new', label: 'New card', run: () => this.open({ at: 'new-card' }) },
      ...shops.cards.map((card): Row => ({
        id: card.id,
        label: cardName(card),
        detail: limitText({ maxAmountUsd: card.spendLimitUsd }),
        right: !isCurrentExpiry(card) ? 'expired' : !card.hasStoredCard ? 'number missing' : card.hasSecurityCode ? undefined : 'CVV missing',
        run: () => this.openCard(card.id),
      })),
    ]);
  }

  private expiryRow(value: CardExpiry, save: (expiry: CardExpiry) => void): Row {
    return this.field({
      id: 'expiry',
      label: 'Expiry date',
      value: formatExpiry(value),
      help: 'As it stands on the card, such as 08/29.',
      problemOf: (text) => {
        const typed = typedExpiry(text);
        if (!typed) return 'Not a month and a year';
        return isCurrentExpiry(typed) ? undefined : 'This date has passed';
      },
    }, (text) => save(typedExpiry(text) ?? NO_EXPIRY));
  }

  private newCardView(): View {
    const { newCard } = this;
    const fill = (part: Partial<NewCard>): void => { this.newCard = { ...this.newCard, ...part }; };
    return {
      title: 'New card',
      lines: [{ text: 'The full number and the CVV come after this.' }],
      rows: [
        this.field({ id: 'label', label: 'Name', value: newCard.label, help: 'Such as Household.' }, (label) => fill({ label })),
        this.field({ id: 'brand', label: 'Brand', value: newCard.brand, help: 'Such as Visa.', whenEmpty: 'if you like' }, (brand) => fill({ brand })),
        this.field({
          id: 'last4', label: 'Last 4 digits', value: newCard.last4, problemOf: (text) => (/^\s*\d{4}\s*$/.test(text) ? undefined : 'Not 4 digits'),
        }, (last4) => fill({ last4 })),
        this.expiryRow(newCard, fill),
        this.field({
          id: 'limit',
          label: 'Spending limit in dollars',
          value: newCard.limit,
          help: 'What the agent may spend with it in one day.',
          problemOf: (text) => (isAmount(text) ? undefined : 'Not an amount above 0'),
        }, (limit) => fill({ limit })),
        { id: 'save', label: 'Add it', decides: true, run: () => this.addCard() },
      ],
    };
  }

  private addCard(): void {
    const { newCard, page } = this;
    const problem = newCardProblem(newCard);
    if (problem !== undefined) {
      this.say(failedNotice(problem));
      return;
    }
    this.work('Adding the card', async () => {
      const { id } = await addCard(this.client, newCard);
      if (this.newCard === newCard) this.newCard = NEW_CARD;
      await this.readShops();
      if (!this.isOver() && this.page === page) {
        this.back();
        this.openCard(id);
      }
      return 'Added the card. Now store its number and CVV';
    });
  }

  private openCard(id: string): void {
    const bought: PagedRows<CardPurchase, CardSpending> = new PagedRows(
      ({ limit, offset }) => readCardPurchases(this.call, id, { limit, offset }),
      () => this.bought === bought && this.showBought(id, bought),
    );
    this.bought = bought;
    this.open({ at: 'card', id });
    void bought.reload();
  }

  private aboveBought(id: string): number {
    const card = this.shops?.cards.find((one) => one.id === id);
    return card ? this.rowsOfCard(card).length : 0;
  }

  /** The purchases with the card were read again: the one selected stays selected. */
  private showBought(id: string, { selectedIndex }: PagedRows<CardPurchase, CardSpending>): boolean {
    const { path, selectedIndex: selected } = this.screen;
    const at = this.page.at === 'card' ? selected : path.find(({ page }) => page.at === 'card')?.selectedIndex ?? 0;
    const above = this.aboveBought(id);
    return this.follow((page) => page.at === 'card', at < above ? at : above + selectedIndex);
  }

  private pageOfCard(at: 'card' | 'card-number' | 'delete-number' | 'delete-card', card: PaymentCard): View {
    const back = (): void => this.back();
    switch (at) {
      case 'card': return this.cardView(card);
      case 'card-number': return this.cardNumberView(card);
      case 'delete-number': return askFirst({
        title: `Delete the number and the CVV of ${card.label}?`,
        about: 'The card stays here. The agent can\'t pay with it until you store its number again.',
        label: 'Delete them',
        back,
        act: () => this.change('Deleting', 'delete-number', 1, async () => {
          await deleteCardNumber(this.client, card);
          return 'Deleted the stored number and CVV';
        }),
      });
      case 'delete-card': return askFirst({
        title: `Delete the card ${cardName(card)}?`,
        about: `${card.hasStoredCard ? 'Its stored number and CVV go with it, and so do its limits for shops.' : 'Its limits for shops go with it.'} What the agent is buying with it right now is cancelled.`,
        label: 'Delete it',
        back,
        act: () => this.change('Deleting', 'delete-card', 2, async () => {
          await deleteCard(this.client, card);
          return `Deleted the card ${card.label}`;
        }),
      });
    }
  }

  private rowsOfCard(card: PaymentCard): readonly Row[] {
    const { hasStoredCard, hasSecurityCode, expMonth, expYear } = card;
    const number: Row = {
      id: 'number',
      label: hasStoredCard ? 'Replace the number' : 'Store the number and the CVV',
      run: () => {
        this.number = { ...NO_NUMBER, expMonth, expYear };
        this.open({ at: 'card-number', id: card.id });
      },
    };
    const cvv: Row = {
      id: 'cvv',
      label: hasSecurityCode ? 'Replace the CVV' : 'Store the CVV',
      run: () => this.edit({
        label: `CVV of ${card.label}`,
        help: ABOUT_CARD_NUMBERS,
        isHidden: true,
        before: '',
        problemOf: (text) => (isCvv(text) ? undefined : '3 or 4 digits'),
        save: (_, text) => {
          this.screen.editor = undefined;
          this.work('Storing', async () => {
            await storeCvv(this.client, card, text);
            await this.readShops();
            return `Stored the CVV of ${card.label}`;
          });
        },
      }),
    };
    return [
      // First what is still missing
      ...(hasStoredCard ? hasSecurityCode ? [number, cvv] : [cvv, number] : [number]),
      {
        id: 'check',
        label: 'See whether its limit allows an amount',
        run: () => this.edit({
          label: 'Amount in dollars',
          before: '',
          enter: 'check it',
          problemOf: (text) => (isAmount(text) ? undefined : 'Not an amount above 0'),
          save: (_, text) => {
            this.screen.editor = undefined;
            this.work('Checking', async () => {
              const { isAllowed, said } = await checkCardLimit(this.client, card, Number(text));
              return { said, isPartly: !isAllowed };
            });
          },
        }),
      },
      ...(hasStoredCard ? [{ id: 'delete-number', label: 'Delete the number and the CVV…', isDanger: true, run: () => this.open({ at: 'delete-number', id: card.id }) }] : []),
      { id: 'delete', label: 'Delete the card…', isDanger: true, run: () => this.open({ at: 'delete-card', id: card.id }) },
    ];
  }

  private cardView(card: PaymentCard): View {
    const { brand, spendLimitUsd, hasStoredCard, hasSecurityCode } = card;
    const { rows, total = 0, about, problem } = this.bought ?? {};
    const isCurrent = isCurrentExpiry(card);
    return {
      title: cardName(card),
      lines: [
        { text: `${brand} · ${isCurrent ? 'expires' : 'expired'} ${formatExpiry(card)} · ${limitText({ maxAmountUsd: spendLimitUsd })} a day`, isWarning: !isCurrent },
        hasStoredCard
          ? { text: hasSecurityCode ? 'Its number and its CVV are stored.' : 'Its number is stored. The CVV is missing, and most shops ask for it.', isWarning: !hasSecurityCode }
          : { text: 'Its number is not stored yet. Until then the agent can\'t pay with it.', isWarning: true },
        ...(about ? [{ text: total === 0 ? 'Nothing was bought with it yet.' : `${spendingText(about)}.` }] : []),
        ...(problem === undefined ? [] : [{ text: whyNotDone('The purchases with this card could not be loaded', problem), isWarning: true }]),
      ],
      rowsToCome: total - (rows?.length ?? 0),
      rows: [
        ...this.rowsOfCard(card),
        ...headed(`Bought with it (${total.toLocaleString()})`, (rows ?? []).map((purchase): Row => ({
          id: purchase.id,
          label: `${purchase.merchant}${purchase.unconfirmed ? ' (not confirmed)' : ''}`,
          detail: dayOrTime(purchase.createdAt),
          right: cardPurchaseAmount(purchase),
        }))),
        ...(problem === undefined ? [] : [{ id: 'again', label: 'Try again', run: () => void this.bought?.reload() }]),
      ],
    };
  }

  private cardNumberView(card: PaymentCard): View {
    const { number } = this;
    const fill = (part: Partial<CardNumber>): void => { this.number = { ...this.number, ...part }; };
    return {
      title: `Number of ${card.label}`,
      lines: [{ text: ABOUT_CARD_NUMBERS }, { text: ABOUT_CVV }],
      rows: [
        this.field({ id: 'holder', label: 'Name on the card', value: number.holder }, (holder) => fill({ holder })),
        this.field({ id: 'number', label: 'Card number', value: number.number, help: `It ends in ${card.last4}.`, isSecret: true }, (text) => fill({ number: text.replace(/[^\d\s-]/g, '') })),
        this.expiryRow(number, fill),
        this.field({
          id: 'cvv', label: 'CVV', value: number.cvv, whenEmpty: 'can come later', isSecret: true, problemOf: (text) => (!text.trim() || isCvv(text) ? undefined : '3 or 4 digits'),
        }, (cvv) => fill({ cvv })),
        this.field({ id: 'postal', label: 'Postal code', value: number.postalCode, whenEmpty: 'if you like' }, (postalCode) => fill({ postalCode })),
        {
          id: 'save',
          label: 'Store it',
          decides: true,
          run: () => this.save('card-number', cardNumberProblem(number, card), async () => {
            await storeCardNumber(this.client, card, number);
            if (this.number === number) this.number = NO_NUMBER;
            return `Stored the number of ${card.label}`;
          }),
        },
      ],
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
    const about = shops && !firstCard ? [ABOUT_LIMITS, 'A limit belongs to a card, and there is none yet.'] : [ABOUT_LIMITS];
    return this.shopsView('Limits for shops', about, 'The limits', shops && [
      ...(firstCard ? [{
        id: 'new',
        label: 'New limit',
        run: () => {
          const { draft } = this.limit.id === undefined ? this.limit : { draft: NEW_LIMIT };
          this.limit = { draft: this.cardOf(draft.cardId) === undefined ? { ...draft, cardId: firstCard.id } : draft };
          this.open({ at: 'limit-form' });
        },
      }] : [{ id: 'new-card', label: 'New card', run: () => this.open({ at: 'new-card' }) }]),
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
        this.field({
          id: 'most', label: 'Most in dollars', value: draft.most, problemOf: (text) => (isAmount(text) ? undefined : 'Not an amount above 0'),
        }, (most) => this.fillLimit({ most })),
        {
          id: 'card',
          label: 'Card',
          detail: this.cardOf(draft.cardId) ?? 'missing',
          run: () => this.open({ at: 'card-of-limit' }, Math.max(0, cards.findIndex((card) => card.id === draft.cardId))),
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

  private cardOfLimitView(): View {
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
