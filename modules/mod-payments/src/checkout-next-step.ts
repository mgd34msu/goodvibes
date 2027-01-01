/** Tells a press that sent an order from one that only led on: to the card fields, to a payment service, or to its window. */
import type { ButtonKind, CheckoutAsk } from './fill-card.ts';

export interface StepPage {
  readonly pageId: string;
  readonly url: string;
  readonly asks: readonly CheckoutAsk[];
  /** Neither a text nor a control is on it yet. */
  readonly isEmpty: boolean;
}

export interface NextStep {
  readonly pageId: string;
  readonly url: string;
  /** It asks for the card or for the payment, so neither was given yet. Otherwise it counts only once the page stays as it is. */
  readonly isSure: boolean;
}

export interface Press {
  readonly from: StepPage;
  /** The windows that the page had opened before. */
  readonly wereOpen: readonly StepPage[];
  readonly kind: ButtonKind | undefined;
  /** The card is filled in for this purchase, so whatever is pressed can be the order. */
  readonly isCardIn: boolean;
  readonly isServiceAt: (url: string) => boolean;
}

const addressOf = (url: string): string => url.replace(/#.*$/s, '');

/**
 * Where the checkout goes on after a press that sent no order. `page` is the page it was made on, missing when that has
 * closed itself; `opened` are the windows it brought up, and `ledBy` the pages that led to it.
 */
export function findNextStep(
  { from, kind, isCardIn, isServiceAt }: Press,
  { page, opened, ledBy }: { readonly page?: StepPage | undefined; readonly opened: readonly StepPage[]; readonly ledBy: readonly StepPage[] },
): NextStep | undefined {
  const goesOnAt = ({ pageId, url }: StepPage, isSure: boolean): NextStep => ({ pageId, url, isSure });
  if (isCardIn) {
    // "Continue" with the card in, and only now the button that takes the order shows up.
    return page && kind === 'on' && page.asks.includes('order') && !from.asks.includes('order') ? goesOnAt(page, false) : undefined;
  }
  for (const each of [...opened, ...(page ? [page] : [])]) {
    const isElsewhere = each.pageId !== from.pageId || addressOf(each.url) !== addressOf(from.url);
    const isService = isServiceAt(each.url);
    const asksNowFor = (ask: CheckoutAsk): boolean => each.asks.includes(ask) && (isElsewhere || !from.asks.includes(ask));
    if (asksNowFor('card')) return goesOnAt(each, true);
    // After an order a shop can offer more to buy, which a service doesn't.
    if (asksNowFor('order') && (kind !== 'order' || (isService && isElsewhere))) return goesOnAt(each, isService);
    if (isElsewhere && isService && (each.isEmpty || each.asks.includes('more'))) return goesOnAt(each, false);
  }
  // A window of the service in which the user only agreed has closed, and the order is still to be placed in the shop.
  const shop = page || kind === 'order' ? undefined : ledBy.find(({ asks }) => asks.includes('order'));
  return shop && goesOnAt(shop, false);
}
