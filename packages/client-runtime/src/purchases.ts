/** What the agent buys, as the apps show it and what a person can do about it there. */
import { DATE_LANGUAGE } from '@goodvibes/contracts/date-language';
import { whyNotLoaded } from './connection-errors.ts';

export interface Purchase {
  readonly id: string;
  readonly merchantName: string;
  readonly merchantDomain: string;
  readonly summary: string;
  readonly totalMinor: number;
  readonly currency: string;
  /** What it counts toward the limits, in dollars. */
  readonly amountUsd?: number | undefined;
  /** Missing for dollars, and when there was no exchange rate. */
  readonly fxRateToUsd?: number | undefined;
  readonly state: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** When the agent buys it by itself if nobody answers. */
  readonly buysAt?: number | undefined;
  /** Who gets the card, or got it, when that is not the shop's page itself. */
  readonly whoGetsCard?: string | undefined;
  /** What became of it. */
  readonly resolutionNote?: string | undefined;
  /** The order was sent, and nobody knows yet whether the shop took it. */
  readonly unconfirmedPurchaseId?: string | undefined;
}

export interface PurchaseAction {
  readonly label: string;
  readonly method: string;
  readonly params: Readonly<Record<string, string>>;
  /** What is said once it is done. */
  readonly said: string;
  readonly isMain?: boolean | undefined;
  readonly isDanger?: boolean | undefined;
}

/** The answer to an action, with the purchases it changed. */
export interface PurchaseAnswer {
  readonly purchases?: readonly Purchase[] | undefined;
}

/** So many are read at first, and with every "Show older". */
const FIRST = 10;
const OLDER = 50;

export interface PurchasePage {
  /** The newest first; the ones that need something from the user are in it however old they are. */
  readonly windows: readonly Purchase[];
  /** The purchase the older ones come after. */
  readonly nextCursor?: string | undefined;
}

/** The purchases as far back as the user has looked. What was shown stays when they can't be read. */
export class PurchaseList {
  /** Missing until they were read once. */
  purchases: readonly Purchase[] | undefined;
  hasOlder = false;
  /** Why they could not be read the last time. */
  problem: string | undefined;
  private through: string | undefined;
  private missing = FIRST;
  private reading = 0;

  constructor(
    private readonly ask: (params: Record<string, unknown>) => Promise<PurchasePage>,
    private readonly onChange: () => void,
  ) {}

  /** Reads again what is shown, and what has come since. */
  async read(): Promise<void> {
    const reading = ++this.reading;
    let page: PurchasePage;
    try {
      page = await this.ask({ limit: this.missing, ...(this.through ? { through: this.through } : {}) });
    } catch (err) {
      if (reading !== this.reading) return;
      this.problem = whyNotLoaded(err);
      this.onChange();
      return;
    }
    if (reading !== this.reading) return;
    this.purchases = page.windows;
    this.hasOlder = page.nextCursor !== undefined;
    this.through = page.nextCursor ?? page.windows.at(-1)?.id;
    this.missing = this.through ? 0 : FIRST;
    this.problem = undefined;
    this.onChange();
  }

  readOlder(): Promise<void> {
    this.missing += OLDER;
    return this.read();
  }

  /** What an action has made of a purchase stands in its answer, and takes the place of what was shown of it. */
  put({ purchases: changed = [] }: PurchaseAnswer): void {
    const now = new Map(changed.map((purchase) => [purchase.id, purchase]));
    this.purchases = this.purchases?.map((purchase) => now.get(purchase.id) ?? purchase);
    this.onChange();
  }
}

const STATES: Readonly<Record<string, string>> = {
  pending_approval: 'waits for you',
  approved: 'approved',
  filling: 'filling in the card',
  filled: 'card filled in',
  submitted: 'order sent',
  confirmed: 'bought',
  denied: 'declined',
  cancelled: 'cancelled',
  expired: 'not bought',
  aborted_on_boot: 'order sent',
};

const CAN_BE_CANCELLED: ReadonlySet<string> = new Set(['pending_approval', 'awaiting_security_code', 'approved', 'filling', 'filled']);

const clockTime = (at: number): string => new Date(at).toLocaleTimeString(DATE_LANGUAGE, { hour: 'numeric', minute: '2-digit' });

export const waitsForUser = ({ state }: Pick<Purchase, 'state'>): boolean => state === 'pending_approval';

const DOLLARS = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

/** The total, and in dollars as well when the shop takes another currency. */
export function purchaseAmount({ totalMinor, currency, amountUsd, fxRateToUsd }: Pick<Purchase, 'totalMinor' | 'currency' | 'amountUsd' | 'fxRateToUsd'>): string {
  const format = new Intl.NumberFormat('en-US', { style: 'currency', currency });
  const total = format.format(totalMinor / 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2));
  return currency !== 'USD' && fxRateToUsd !== undefined && amountUsd !== undefined ? `${total} (about ${DOLLARS.format(amountUsd)})` : total;
}

export function purchaseStateText({ state, unconfirmedPurchaseId }: Purchase): string {
  if (state === 'awaiting_security_code') return unconfirmedPurchaseId ? 'waits for the bank' : 'waits for the CVV';
  return STATES[state] ?? state;
}

export function purchaseNote(purchase: Purchase): string | undefined {
  if (waitsForUser(purchase)) {
    const until = purchase.buysAt !== undefined
      ? `Without an answer the agent buys it by itself at ${clockTime(purchase.buysAt)}.`
      : `Bought only if you confirm it by ${clockTime(purchase.expiresAt)}.`;
    return purchase.whoGetsCard ? `${purchase.whoGetsCard} ${until}` : until;
  }
  const outcome = purchase.unconfirmedPurchaseId
    ? `${purchase.resolutionNote ?? 'The order was sent.'} It counts toward the limit until it is known whether the shop took it.`
    : purchase.resolutionNote;
  return [outcome, purchase.whoGetsCard].filter(Boolean).join(' ') || undefined;
}

export function purchaseActions(purchase: Purchase): PurchaseAction[] {
  const { id, merchantName, state, unconfirmedPurchaseId } = purchase;
  if (unconfirmedPurchaseId) {
    const params = { id: unconfirmedPurchaseId };
    return [
      { label: 'It was placed', method: 'payments.confirmPurchase', params, said: `The purchase at ${merchantName} is recorded as bought` },
      { label: 'It wasn\'t placed', method: 'payments.removePurchase', params, said: `The purchase at ${merchantName} no longer counts` },
    ];
  }
  const params = { windowId: id };
  return [
    ...(waitsForUser(purchase)
      ? [
          { label: 'Confirm', method: 'payments.windows.approve', params, said: `Confirmed the purchase at ${merchantName}`, isMain: true },
          { label: 'Decline', method: 'payments.windows.deny', params, said: `Declined the purchase at ${merchantName}`, isDanger: true },
        ]
      : []),
    ...(CAN_BE_CANCELLED.has(state)
      ? [{ label: 'Cancel', method: 'payments.windows.cancel', params, said: `Cancelled the purchase at ${merchantName}` }]
      : []),
  ];
}
