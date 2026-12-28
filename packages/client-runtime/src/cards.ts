/** The cards the agent pays with: how the apps show, add and delete them, and store the number and the CVV of one. */
import type { GoodVibesClient } from './client.ts';
import { purchaseAmount, type PurchaseAnswer } from './purchases.ts';
import { isAmount } from './shops.ts';

type Caller = Pick<GoodVibesClient, 'call'>;

export interface CardExpiry {
  readonly expMonth: number;
  readonly expYear: number;
}

export interface PaymentCard extends CardExpiry {
  readonly id: string;
  readonly label: string;
  readonly brand: string;
  readonly last4: string;
  /** For a day. */
  readonly spendLimitUsd: number;
  readonly hasStoredCard: boolean;
  readonly hasSecurityCode: boolean;
}

/** What is typed for a new card. */
export interface NewCard extends CardExpiry {
  readonly label: string;
  readonly brand: string;
  readonly last4: string;
  /** In dollars. */
  readonly limit: string;
}

/** What is typed to store the number of a card. */
export interface CardNumber extends CardExpiry {
  readonly holder: string;
  readonly number: string;
  readonly cvv: string;
  readonly postalCode: string;
}

export const NO_EXPIRY: CardExpiry = { expMonth: 0, expYear: 0 };
export const NEW_CARD: NewCard = { label: '', brand: '', last4: '', limit: '250', ...NO_EXPIRY };

export const ABOUT_CARD_NUMBERS = 'Both are stored encrypted and go only into the payment page of a shop the agent buys from. The agent never sees them. Enter them on this machine: a paired phone or the relay isn\'t accepted.';
export const ABOUT_CVV = 'Most shops ask for the CVV. A card can be stored without it, and it can be added later.';

/** True once there is a month and a year that haven't passed. */
export function isCurrentExpiry({ expMonth, expYear }: CardExpiry): boolean {
  const now = new Date();
  return expMonth > 0 && (expYear > now.getFullYear() || (expYear === now.getFullYear() && expMonth > now.getMonth()));
}

/** As it stands on the card. Empty while nothing is typed. */
export const formatExpiry = ({ expMonth, expYear }: CardExpiry): string =>
  (expMonth > 0 ? `${String(expMonth).padStart(2, '0')}/${String(expYear).slice(-2)}` : '');

/** The date somebody typed as it stands on the card, such as 08/29. */
export function typedExpiry(text: string): CardExpiry | undefined {
  const [, month, year] = /^\s*(0?[1-9]|1[0-2])\s*[/.-]?\s*(?:20)?(\d\d)\s*$/.exec(text) ?? [];
  return month && year ? { expMonth: Number(month), expYear: 2000 + Number(year) } : undefined;
}

function expiryProblem(expiry: CardExpiry): string | undefined {
  if (expiry.expMonth === 0) return 'Enter the expiry date of the card';
  return isCurrentExpiry(expiry) ? undefined : 'This expiry date has passed';
}

export function newCardProblem(typed: NewCard): string | undefined {
  if (!typed.label.trim()) return 'Enter a name for the card, such as Household';
  if (!/^\d{4}$/.test(typed.last4)) return 'Enter the last 4 digits of the card';
  return expiryProblem(typed) ?? (isAmount(typed.limit) ? undefined : 'The spending limit has to be more than 0');
}

const digitsOf = (typed: string): string => typed.replace(/\D/g, '');
export const isCvv = (typed: string): boolean => /^\d{3,4}$/.test(typed.trim());

/** @param last4 What the number of this card ends in. */
export function cardNumberProblem(typed: CardNumber, { last4 }: Pick<PaymentCard, 'last4'>): string | undefined {
  const digits = digitsOf(typed.number);
  if (!typed.holder.trim()) return 'Enter the name on the card';
  if (digits.length < 12 || digits.length > 19) return 'Enter the whole number of the card';
  if (!digits.endsWith(last4)) return `This number doesn't end in ${last4}, as it does on this card`;
  return expiryProblem(typed) ?? (!typed.cvv.trim() || isCvv(typed.cvv) ? undefined : 'The CVV has 3 or 4 digits');
}

export async function listCards(from: Caller): Promise<readonly PaymentCard[]> {
  return (await from.call<{ readonly profiles?: readonly PaymentCard[] | undefined }>('payments.listProfiles', {})).profiles ?? [];
}

export const addCard = (from: Caller, { label, brand, last4, limit, expMonth, expYear }: NewCard): Promise<PaymentCard> =>
  from.call<PaymentCard>('payments.registerProfile', {
    label: label.trim(), brand: brand.trim() || 'Card', last4, expMonth, expYear, spendLimitUsd: Number(limit),
  });

/** Its open purchases are cancelled with it, and are in the answer. `deleted` is false when it was gone already. */
export const deleteCard = (from: Caller, { id }: Pick<PaymentCard, 'id'>): Promise<{ readonly deleted?: boolean | undefined } & PurchaseAnswer> =>
  from.call<{ readonly deleted?: boolean | undefined } & PurchaseAnswer>('payments.deleteProfile', { id });

type Stored = Pick<PaymentCard, 'hasStoredCard' | 'hasSecurityCode'>;

/** Stores the number, and the CVV if there is one. The expiry date that was typed is the card's from then on. */
export const storeCardNumber = (from: Caller, { id }: Pick<PaymentCard, 'id'>, { holder, number, cvv, postalCode, expMonth, expYear }: CardNumber): Promise<Stored> =>
  from.call<Stored>('payments.card.set', {
    profileId: id,
    number,
    cardholderName: holder.trim(),
    expMonth,
    expYear,
    ...(postalCode.trim() ? { postalCode: postalCode.trim() } : {}),
    ...(cvv.trim() ? { securityCode: cvv.trim() } : {}),
  });

export const storeCvv = (from: Caller, { id }: Pick<PaymentCard, 'id'>, cvv: string): Promise<Pick<Stored, 'hasSecurityCode'>> =>
  from.call<Pick<Stored, 'hasSecurityCode'>>('payments.card.setSecurityCode', { profileId: id, securityCode: cvv.trim() });

/** The card itself stays. `deleted` is false when nothing was stored any more. */
export const deleteCardNumber = (from: Caller, { id }: Pick<PaymentCard, 'id'>): Promise<{ readonly deleted?: boolean | undefined }> =>
  from.call<{ readonly deleted?: boolean | undefined }>('payments.card.delete', { profileId: id });

/** Whether the limit of the card allows a purchase of so many dollars now. */
export async function checkCardLimit(from: Caller, { id, label }: Pick<PaymentCard, 'id' | 'label'>, dollars: number): Promise<{ readonly isAllowed: boolean; readonly said: string }> {
  const { allowed: isAllowed, reason } = await from.call<{ readonly allowed: boolean; readonly reason: string }>('payments.checkSpendCap', { profileId: id, amountUsd: dollars });
  return { isAllowed, said: `${label}: ${isAllowed ? 'allowed' : 'not allowed'}. ${reason}` };
}

export interface CardPurchase {
  readonly id: string;
  readonly merchant: string;
  readonly amountUsd: number;
  readonly currency?: string | undefined;
  /** The total in that currency. Missing for one that was entered in dollars. */
  readonly amountMinor?: number | undefined;
  readonly fxRateToUsd?: number | undefined;
  readonly createdAt: number;
  readonly unconfirmed?: boolean | undefined;
}

export interface CardSpending {
  readonly dailySpentUsd: number;
  readonly monthlySpentUsd: number;
}

/** What was spent with a card, and some of what was bought with it, the newest first. */
export async function readCardPurchases(
  call: (method: string, params: Record<string, unknown>) => Promise<unknown>,
  profileId: string,
  { limit, offset }: { readonly limit: number; readonly offset: number },
): Promise<{ readonly items: readonly CardPurchase[]; readonly total: number; readonly about: CardSpending }> {
  const page = await call('payments.budgetStatus', { profileId, limit, offset }) as CardSpending & {
    readonly recent: readonly CardPurchase[];
    /** Missing from a service up to 4.4.0, which gives the newest 25. */
    readonly total?: number | undefined;
  };
  return { items: page.recent, total: page.total ?? page.recent.length, about: page };
}

export function cardPurchaseAmount({ amountUsd, currency = 'USD', amountMinor, fxRateToUsd }: CardPurchase): string {
  if (currency === 'USD' || amountMinor === undefined) return `$${amountUsd.toFixed(2)}`;
  const amount = purchaseAmount({ totalMinor: amountMinor, currency, amountUsd, fxRateToUsd });
  return fxRateToUsd === undefined ? `${amount} (not counted, no exchange rate)` : amount;
}

export const spendingText = ({ dailySpentUsd, monthlySpentUsd }: CardSpending): string =>
  `Spent today: $${dailySpentUsd.toFixed(2)} · this month: $${monthlySpentUsd.toFixed(2)}`;
