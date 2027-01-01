import { describe, expect, test } from 'bun:test';
import { findNextStep, type Press, type StepPage } from './checkout-next-step.ts';

const SHOP = 'https://shop.example.com/checkout';
const page = (url: string, asks: StepPage['asks'], pageId = 'p1'): StepPage => ({ pageId, url, asks, isEmpty: false });
const pressed = (kind: Press['kind'], from: StepPage, isCardIn = false): Press => ({
  from,
  wereOpen: [],
  kind,
  isCardIn,
  isServiceAt: (url) => url.includes('paypal.com'),
});

// Whoever is told that nothing was ordered yet orders again.
describe('a press that may have sent an order is never taken for one that only led on', () => {
  test('once the card is in, an order button leads on to nothing, whatever the page shows then', () => {
    const from = page(SHOP, ['card', 'order']);
    for (const asks of [['card'], ['order'], ['more'], []] as const) {
      expect(findNextStep(pressed('order', from, true), { page: page(`${SHOP}/next`, asks), opened: [], ledBy: [] })).toBeUndefined();
    }
  });

  test('an order with a stored card, after which the shop offers more to buy', () => {
    expect(findNextStep(pressed('order', page(SHOP, ['order'])), { page: page('https://shop.example.com/thanks', ['order', 'more']), opened: [], ledBy: [] })).toBeUndefined();
  });

  test('a window of the service that closed after its order button was pressed', () => {
    const from = page('https://www.paypal.com/checkout', ['order'], 'p2');
    expect(findNextStep(pressed('order', from), { opened: [], ledBy: [page(SHOP, ['order'])] })).toBeUndefined();
  });

  test('but a button that brings up the fields for the card has only led on', () => {
    const next = findNextStep(pressed('order', page(SHOP, ['order'])), { page: page(SHOP, ['order']), opened: [page('https://www.paypal.com/checkout', ['card', 'order'], 'p2')], ledBy: [] });
    expect(next).toEqual({ pageId: 'p2', url: 'https://www.paypal.com/checkout', isSure: true });
  });
});
