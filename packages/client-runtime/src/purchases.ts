/** What the agent buys, as the apps show it and what a person can do about it there. */

export interface Purchase {
  readonly id: string;
  readonly merchantName: string;
  readonly merchantDomain: string;
  readonly summary: string;
  readonly totalMinor: number;
  readonly currency: string;
  readonly state: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** When the agent buys it by itself if nobody answers. */
  readonly buysAt?: number | undefined;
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

const LISTED = 10;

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

const clockTime = (at: number): string => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

export const waitsForUser = ({ state }: Pick<Purchase, 'state'>): boolean => state === 'pending_approval';

/** The newest ones, and every other one that needs something from the user. */
export const listedPurchases = (all: readonly Purchase[]): Purchase[] =>
  all.filter((purchase, at) => at < LISTED || waitsForUser(purchase) || purchase.unconfirmedPurchaseId !== undefined);

export function purchaseAmount({ totalMinor, currency }: Pick<Purchase, 'totalMinor' | 'currency'>): string {
  const format = new Intl.NumberFormat('en-US', { style: 'currency', currency });
  return format.format(totalMinor / 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2));
}

export function purchaseStateText({ state, unconfirmedPurchaseId }: Purchase): string {
  if (state === 'awaiting_security_code') return unconfirmedPurchaseId ? 'waits for the bank' : 'waits for the CVV';
  return STATES[state] ?? state;
}

export function purchaseNote(purchase: Purchase): string | undefined {
  if (waitsForUser(purchase)) {
    return purchase.buysAt !== undefined
      ? `Without an answer the agent buys it by itself at ${clockTime(purchase.buysAt)}.`
      : `Bought only if you confirm it by ${clockTime(purchase.expiresAt)}.`;
  }
  return purchase.unconfirmedPurchaseId
    ? `${purchase.resolutionNote ?? 'The order was sent.'} It counts toward the limit until it is known whether the shop took it.`
    : purchase.resolutionNote;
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
