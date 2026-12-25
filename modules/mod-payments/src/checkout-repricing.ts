import { formatMinorUnits, normalizeCurrencyCode, type MinorUnits } from './money.ts';

export interface RepriceCheckoutDecision {
  /** `decide_again`: the total is another one, so the purchase is decided like a new one. */
  readonly action: 'continue' | 'decide_again' | 'abort';
  readonly deltaMinor: MinorUnits;
  readonly formattedApproved: string;
  readonly formattedNew: string;
  readonly reason: string;
}

/** Whether a purchase can go on with the total the shop shows now. An order is sent only for the total that was decided on. */
export function repriceCheckout(input: {
  readonly approvedTotalMinor: MinorUnits;
  readonly newTotalMinor: MinorUnits;
  readonly currency: string;
}): RepriceCheckoutDecision {
  const currency = normalizeCurrencyCode(input.currency);
  const valid = (minor: number): boolean => Number.isSafeInteger(minor) && minor >= 0;
  const format = (minor: number): string => valid(minor) ? formatMinorUnits(minor, currency) : 'invalid';
  const formattedApproved = format(input.approvedTotalMinor);
  const formattedNew = format(input.newTotalMinor);
  const deltaMinor = input.newTotalMinor - input.approvedTotalMinor;
  if (!valid(input.approvedTotalMinor) || !valid(input.newTotalMinor)) {
    return { action: 'abort', deltaMinor: 0, formattedApproved, formattedNew, reason: 'Both totals must be amounts of zero or more.' };
  }
  if (deltaMinor === 0) {
    return { action: 'continue', deltaMinor, formattedApproved, formattedNew, reason: `The total is still ${formattedNew}.` };
  }
  return {
    action: 'decide_again',
    deltaMinor,
    formattedApproved,
    formattedNew,
    reason: `The total changed from ${formattedApproved} to ${formattedNew}, so the purchase has to be opened again with the new total.`,
  };
}
