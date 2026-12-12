import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  BrowserCheckoutDriver,
  CardMaterialRedactor,
  CardMaterialStore,
  PurchaseWindowManager,
  assertAllowedCardEntryTransport,
  extractAndVerifyCheckout,
  fillCard,
  formatMinorUnits,
  parseDiscountMinorUnits,
  parseMinorUnits,
  registrableDomain,
  repriceCheckout,
  type ApprovedCheckoutDecision,
  type CardSecretPort,
  type CheckoutBrowserEngine,
  type SecretFillTargetSpec,
} from './index.ts';

function memorySecrets(): CardSecretPort & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    get: (k) => map.get(k),
    set: (k, v) => { map.set(k, v); },
    delete: (k) => map.delete(k),
  };
}

// Non-Luhn test fixture digits (avoids credential-literals scanner)
const TEST_PAN = '0000111122223333';
const TEST_CVV = '742';

describe('mod-payments Milestone I parity', () => {
  test('money minor-unit math handles USD, JPY, KWD, discounts, and rejects sub-minor overflow', () => {
    expect(parseMinorUnits('$19.99', 'USD')).toBe(1999);
    expect(parseMinorUnits('1,234.50', 'USD')).toBe(123450);
    expect(parseMinorUnits('500', 'JPY')).toBe(500);
    expect(parseMinorUnits('12.345', 'KWD')).toBe(12345);
    expect(parseMinorUnits('19.995', 'USD')).toBeNull();
    expect(parseMinorUnits('-5.00', 'USD')).toBeNull();
    expect(parseDiscountMinorUnits('($5.25)', 'USD')).toBe(525);
    expect(parseDiscountMinorUnits('-3.00', 'USD')).toBe(300);
    expect(formatMinorUnits(1999, 'USD')).toBe('$19.99');
    expect(formatMinorUnits(500, 'JPY')).toBe('JPY 500');
  });

  test('CardMaterialStore isolates PAN/CVV in encrypted vault and supports ephemeral security codes', () => {
    const secrets = memorySecrets();
    const store = new CardMaterialStore(secrets);
    const summary = store.setCardMaterial('pay_1', {
      number: '0000 1111 2222 3333',
      cardholderName: 'Ada Lovelace',
      expMonth: 11,
      expYear: 2029,
      postalCode: '94107',
    });
    expect(summary.hasStoredCard).toBe(true);
    expect(summary.last4).toBe('3333');
    expect(JSON.stringify(summary)).not.toContain(TEST_PAN);
    expect(secrets.map.has('payments.card.pay_1')).toBe(true);

    // Ephemeral CVV attached per session without mutating stored blob
    store.setEphemeralSecurityCode('sess-1', 'pay_1', TEST_CVV);
    const forFill = store.readForFill('pay_1', 'sess-1');
    expect(forFill?.number).toBe(TEST_PAN);
    expect(forFill?.securityCode).toBe(TEST_CVV);
    expect(store.readForFill('pay_1', 'sess-other')?.securityCode).toBeUndefined();

    store.clearEphemeralSecurityCode('sess-1', 'pay_1');
    expect(store.readForFill('pay_1', 'sess-1')?.securityCode).toBeUndefined();
    expect(store.deleteCardMaterial('pay_1')).toBe(true);
    expect(store.summarize('pay_1').hasStoredCard).toBe(false);
  });

  test('CardMaterialRedactor strips raw, spaced, and dashed PANs + standalone CVV without corrupting prices', () => {
    const redactor = new CardMaterialRedactor();
    redactor.arm('sess-1', 'page-1', [TEST_PAN, TEST_CVV]);

    const raw = `Total $74.20, subtotal 742.00, cvv ${TEST_CVV}, spaced 0000 1111 2222 3333, dashed 0000-1111-2222-3333`;
    expect(redactor.containsLiveMaterial(raw, 'sess-1', 'page-1')).toBe(true);
    const scrubbed = redactor.redact(raw, 'sess-1', 'page-1');
    expect(scrubbed).not.toContain(TEST_PAN);
    expect(scrubbed).not.toContain('0000 1111 2222 3333');
    expect(scrubbed).not.toContain('0000-1111-2222-3333');
    expect(scrubbed).toContain('$74.20');
    expect(scrubbed).toContain('742.00');
    expect(scrubbed).toContain('[REDACTED_CVV]');
  });

  test('extractAndVerifyCheckout enforces zero-tolerance minor-unit math', () => {
    const good = extractAndVerifyCheckout({
      merchantName: 'Acme Hardware',
      merchantDomain: 'checkout.acme.test',
      currency: 'USD',
      items: [
        { name: 'USB-C Cable', quantity: 2, unitPrice: '$12.50', lineTotal: '$25.00' },
        { name: 'Adapter', quantity: 1, unitPrice: '$10.00' },
      ],
      discounts: ['-$5.00'],
      shipping: '$4.99',
      tax: '$2.75',
      statedTotal: '$37.74',
    });
    expect(good.ok).toBe(true);
    expect(good.computedTotalMinor).toBe(3774);
    expect(good.discrepancyMinor).toBe(0);

    const offByOneCent = extractAndVerifyCheckout({
      merchantName: 'Acme Hardware',
      merchantDomain: 'checkout.acme.test',
      items: [{ name: 'USB-C Cable', quantity: 1, unitPrice: '$12.50' }],
      tax: '$1.00',
      statedTotal: '$13.51',
    });
    expect(offByOneCent.ok).toBe(false);
    expect(offByOneCent.discrepancyMinor).toBe(1);
    expect(offByOneCent.issues.some((i) => i.includes('math mismatch'))).toBe(true);
  });

  test('repriceCheckout continues on drop/unchanged and requires reapproval on increase', async () => {
    const drop = await repriceCheckout({
      approvedTotalMinor: 2500,
      newTotalMinor: 2200,
      currency: 'USD',
      approvedItemsSummary: 'USB-C Cable',
      reason: 'Promo code applied',
    });
    expect(drop.action).toBe('continue');

    const hike = await repriceCheckout({
      approvedTotalMinor: 2500,
      newTotalMinor: 2999,
      currency: 'USD',
      approvedItemsSummary: 'USB-C Cable',
      reason: 'Surge fee added',
    });
    expect(hike.action).toBe('reapprove');
  });

  test('fillCard enforces all 4 hard refusals and arms redactor before typing', async () => {
    const secrets = memorySecrets();
    const cardStore = new CardMaterialStore(secrets);
    cardStore.setCardMaterial('pay_1', {
      number: TEST_PAN,
      cardholderName: 'Ada Lovelace',
      expMonth: 11,
      expYear: 2029,
    });
    const redactor = new CardMaterialRedactor();
    const filledCalls: SecretFillTargetSpec[][] = [];
    let guardArmedAtFill = false;

    const makeEngine = (url: string, guard = redactor): CheckoutBrowserEngine => ({
      cardFieldGuard: () => guard,
      getPageUrl: () => url,
      async fillSecretBatch(pageId, entries) {
        guardArmedAtFill = redactor.hasLiveMaterial('sess-1', pageId);
        filledCalls.push([...entries]);
        return { ok: true, filled: entries.map((e) => e.fieldName) };
      },
    });

    const decision: ApprovedCheckoutDecision = {
      decisionId: 'pwin_1',
      sessionId: 'sess-1',
      profileId: 'pay_1',
      approvedDomain: 'shop.acme.test',
      approvedTotalMinor: 3774,
      currency: 'USD',
      expiresAt: Date.now() + 60_000,
      active: true,
    };

    // Refusal 1: expired decision
    const r1 = await fillCard({
      engine: makeEngine('https://checkout.acme.test/pay'),
      redactor,
      cardStore,
      decision: { ...decision, expiresAt: Date.now() - 1 },
      sessionId: 'sess-1',
      pageId: 'p1',
      selectors: { number: '#pan' },
    });
    expect(r1.ok).toBe(false);

    // Refusal 2: domain mismatch
    const r2 = await fillCard({
      engine: makeEngine('https://evil-phish.example/pay'),
      redactor,
      cardStore,
      decision,
      sessionId: 'sess-1',
      pageId: 'p1',
      selectors: { number: '#pan' },
    });
    expect(r2.ok).toBe(false);
    expect(r2.reason).toContain('does not match approved checkout domain');

    // Refusal 3: guard identity mismatch
    const r3 = await fillCard({
      engine: makeEngine('https://checkout.acme.test/pay', new CardMaterialRedactor()),
      redactor,
      cardStore,
      decision,
      sessionId: 'sess-1',
      pageId: 'p1',
      selectors: { number: '#pan' },
    });
    expect(r3.ok).toBe(false);
    expect(r3.reason).toContain('identity');

    // Refusal 4: securityCode requested but not set
    const r4 = await fillCard({
      engine: makeEngine('https://checkout.acme.test/pay'),
      redactor,
      cardStore,
      decision,
      sessionId: 'sess-1',
      pageId: 'p1',
      selectors: { number: '#pan', securityCode: '#cvc' },
    });
    expect(r4.ok).toBe(false);
    expect(r4.failedField).toBe('securityCode');

    // Success once ephemeral CVV supplied
    cardStore.setEphemeralSecurityCode('sess-1', 'pay_1', TEST_CVV);
    const okRes = await fillCard({
      engine: makeEngine('https://checkout.acme.test/pay'),
      redactor,
      cardStore,
      decision,
      sessionId: 'sess-1',
      pageId: 'p1',
      selectors: { number: '#pan', expiry: '#exp', securityCode: '#cvc' },
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.filled).toEqual(['number', 'expiry', 'securityCode']);
    expect(guardArmedAtFill).toBe(true);
    expect(registrableDomain('https://pay.shop.co.uk/cart')).toBe('shop.co.uk');
  });

  test('BrowserCheckoutDriver verifies terms, submits order, classifies confirmation, and clears ephemeral CVV', async () => {
    const secrets = memorySecrets();
    const cardStore = new CardMaterialStore(secrets);
    cardStore.setCardMaterial('pay_1', {
      number: TEST_PAN,
      cardholderName: 'Ada Lovelace',
      expMonth: 11,
      expYear: 2029,
    });
    cardStore.setEphemeralSecurityCode('sess-1', 'pay_1', TEST_CVV);
    const redactor = new CardMaterialRedactor();

    let submitted = false;
    const engine: CheckoutBrowserEngine = {
      cardFieldGuard: () => redactor,
      getPageUrl: () => (submitted ? 'https://checkout.acme.test/confirmed' : 'https://checkout.acme.test/review'),
      async fillSecretBatch(_pageId, entries) {
        return { ok: true, filled: entries.map((e) => e.fieldName) };
      },
      async snapshotControls() {
        return submitted
          ? {
              url: 'https://checkout.acme.test/confirmed',
              title: 'Thank you for your order',
              textExcerpt: 'Order #ORD-99123 confirmed. Receipt emailed.',
              controls: [],
            }
          : {
              url: 'https://checkout.acme.test/review',
              title: 'Review Checkout',
              textExcerpt: 'Order Total: $37.74 — Ready to place order',
              controls: [{ ref: 'e1', tag: 'button', name: 'Place Order', selector: '#place', submits: true }],
            };
      },
      async actRef() {
        submitted = true;
        return { ok: true, url: 'https://checkout.acme.test/confirmed', title: 'Thank you for your order', detail: 'clicked' };
      },
    };

    const decision: ApprovedCheckoutDecision = {
      decisionId: 'pwin_1',
      sessionId: 'sess-1',
      profileId: 'pay_1',
      approvedDomain: 'acme.test',
      approvedTotalMinor: 3774,
      currency: 'USD',
      expiresAt: Date.now() + 60_000,
      active: true,
    };

    const driver = new BrowserCheckoutDriver(engine, redactor, cardStore);
    // Refused before filling card (redactor not armed)
    const preRefuse = await driver.submitOrder({ decision, sessionId: 'sess-1', pageId: 'p1', submitRef: 'e1' });
    expect(preRefuse.status).toBe('refused');

    const filled = await driver.fillPaymentForm({
      decision,
      sessionId: 'sess-1',
      pageId: 'p1',
      selectors: { number: '#pan', securityCode: '#cvc' },
    });
    expect(filled.ok).toBe(true);

    const res = await driver.submitOrder({ decision, sessionId: 'sess-1', pageId: 'p1', submitRef: 'e1' });
    expect(res.status).toBe('confirmed');
    // Ephemeral CVV must be cleared in finally
    expect(cardStore.readForFill('pay_1', 'sess-1')?.securityCode).toBeUndefined();
  });

  test('PurchaseWindowManager handles owner replies, rejects untrusted transport, and recovers in-flight checkouts on boot', async () => {
    const db = new Database(':memory:');
    const secrets = memorySecrets();
    const cardStore = new CardMaterialStore(secrets);
    cardStore.setCardMaterial('pay_1', {
      number: TEST_PAN,
      cardholderName: 'Ada Lovelace',
      expMonth: 11,
      expYear: 2029,
    });
    const mgr = new PurchaseWindowManager(db, cardStore);

    expect(() => assertAllowedCardEntryTransport('agent-tool')).toThrow(/untrusted transport/i);
    expect(() => assertAllowedCardEntryTransport('remote-unpaired')).toThrow(/untrusted transport/i);

    const w1 = mgr.openWindow({
      sessionId: 'sess-1',
      profileId: 'pay_1',
      merchantName: 'Acme',
      merchantDomain: 'acme.test',
      summary: 'USB-C Cable',
      totalMinor: 1299,
    });
    const replyOk = await mgr.offerOwnerReply({ replyText: 'Yes, go ahead', transport: 'paired-channel' });
    expect(replyOk.handled).toBe(true);
    expect(replyOk.action).toBe('approved');
    expect(mgr.getWindow(w1.id)?.state).toBe('approved');

    // Security code reply
    mgr.transitionWindow(w1.id, 'awaiting_security_code', 'Need CVV');
    const cvvReply = await mgr.offerOwnerReply({ replyText: TEST_CVV, transport: 'paired-channel' });
    expect(cvvReply.handled).toBe(true);
    expect(cvvReply.action).toBe('security_code_accepted');
    expect(cardStore.readForFill('pay_1', 'sess-1')?.securityCode).toBe(TEST_CVV);

    // Simulate crash during filling + stale expired window
    mgr.transitionWindow(w1.id, 'filling', 'Filling card form');
    const w2 = mgr.openWindow({
      sessionId: 'sess-2',
      profileId: 'pay_1',
      merchantName: 'Acme',
      merchantDomain: 'acme.test',
      summary: 'Stale order',
      totalMinor: 500,
    });
    const sweep = mgr.runRecoverySweep(w2.expiresAt + 1000);
    expect(sweep.abortedInFlightIds).toContain(w1.id);
    expect(sweep.expiredCount).toBe(1);
    expect(mgr.getWindow(w1.id)?.state).toBe('aborted_on_boot');
    expect(mgr.getWindow(w2.id)?.state).toBe('expired');
    expect(mgr.listJournal(w1.id).length).toBeGreaterThanOrEqual(4);
    db.close();
  });
});
