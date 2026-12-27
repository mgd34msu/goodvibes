import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { BankChecks, joinCode } from './bank-checks.ts';
import { readBankPage } from './bank-page.ts';
import { CardMaterialStore } from './card-material.ts';
import { PurchaseWindowManager } from './checkout-flow.ts';
import { PaymentVaultStore } from './index.ts';
import type { SentOrder } from './order-answer.ts';

const ORDER: SentOrder = { pageId: 'page_1', ledBy: [], known: [], before: { url: 'https://shop.example.com/', title: '', text: '', elsewhere: [], strangers: [] } };

// What is typed at the bank confirms a payment, so it has to come from the user, and for this one.
describe('what is typed at the bank', () => {
  test('is only what the user wrote in that chat since the bank asked, whole, and once', () => {
    const checks = new BankChecks((sessionId) => sessionId);
    checks.watch('order', 'chat');
    checks.wrote('chat', 'The order number of last week was 482913.');
    checks.open('order', { order: ORDER }, Date.now() + 1);
    expect(checks.isWritten('order', '482913')).toBe(false);
    checks.wrote('another chat', '482913');
    expect(checks.isWritten('order', '482913')).toBe(false);

    checks.wrote('chat', 'It is 482 913');
    for (const other of ['4829', '82913', '482914']) expect(checks.isWritten('order', other)).toBe(false);
    expect(checks.isWritten('order', '482913')).toBe(true);
    checks.noteTyped('order', '482913');
    // Banks lock a card after a few wrong codes.
    expect(checks.isWritten('order', joinCode('482-913'))).toBe('typed');

    checks.wrote('chat', 'I was born on 4 March 1990.');
    expect(checks.isWritten('order', '1990-03-04')).toBe(true);
    expect(checks.isWritten('order', '1990-03-05')).toBe(false);
  });

  test('is never the number, the expiry date or the CVV of the card', () => {
    const secrets = new Map<string, string>();
    const cards = new CardMaterialStore({ get: (key) => secrets.get(key), set: (key, value) => { secrets.set(key, value); }, delete: (key) => secrets.delete(key) });
    cards.setCardMaterial('card', { number: '0000111122223333', cardholderName: 'Ada Lovelace', expMonth: 3, expYear: 2029, securityCode: '737' });
    for (const each of ['0000 1111 2222 3333', '737', '03/29', '3/2029', '0329', '2029-03']) expect(cards.isOfCard('card', each)).toBe(true);
    for (const each of ['482913', '737421', '1990-03-04']) expect(cards.isOfCard('card', each)).toBe(false);
  });
});

// What asks beside an order and isn't the bank would get the code the user writes.
test('an offer or a chat beside the order is not taken for the bank', () => {
  const order = { totalMinor: 3020, currency: 'USD' };
  expect(readBankPage('', 'Enter the code we sent you to confirm the payment of $30.20.', true, order)).toBe('asks');
  expect(readBankPage('', 'Enter your email to get a code for 10% off your next purchase.', true, order)).toBeNull();
  expect(readBankPage('', 'Chat with us. How can we help?', true, order)).toBeNull();
});

// Whoever is told that nothing came of an order orders again.
test('an order the bank was checking when GoodVibes ended stays open, also after the time a purchase has', () => {
  const db = new Database(':memory:');
  try {
    const store = new PaymentVaultStore(db);
    const windows = new PurchaseWindowManager(db);
    const card = store.registerProfile({ label: 'Card', brand: 'Visa', last4: '3333', expMonth: 3, expYear: 2029, spendLimitUsd: 100 });
    const sent = windows.openWindow({ sessionId: 'chat', profileId: card.id, merchantName: 'Lamp shop', merchantDomain: 'shop.example.com', summary: 'Lamp', totalMinor: 3020 });
    windows.confirmWindow(sent.id);
    windows.claimTransition(sent.id, ['approved'], 'submitted', 'Sent.');
    store.countWindowOrder(sent, true);
    windows.claimTransition(sent.id, ['submitted'], 'awaiting_security_code', 'The bank asks.');

    const later = sent.expiresAt + 1;
    expect(windows.runRecoverySweep(later, { excludeWindowIds: new Set([sent.id]) }).cutOffOrders).toEqual([]);
    expect(windows.getWindow(sent.id)?.state).toBe('awaiting_security_code');
    expect(windows.runRecoverySweep(later).cutOffOrders.map(({ id, state }) => [id, state])).toEqual([[sent.id, 'submitted']]);
    expect(windows.findOpenOrder(sent)?.id).toBe(sent.id);
  } finally {
    db.close();
  }
});
