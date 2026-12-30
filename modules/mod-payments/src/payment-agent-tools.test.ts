import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { AutonomyLevel, EventEnvelope, ModuleContext, ModuleToolRegistration, SharedList } from '@goodvibes/contracts';
import {
  CardMaterialRedactor,
  createPaymentsModule,
  type CardSecretPort,
  type CheckoutBrowserEngine,
  type PaymentsRuntimeHandle,
  type PurchaseHost,
  type PurchaseQuestion,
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

function makeHarness() {
  const rpcs = new Map<string, (raw: unknown) => Promise<unknown>>();
  const tools = new Map<string, ModuleToolRegistration>();
  const ctx: ModuleContext = {
    registerRpc(reg) {
      rpcs.set(reg.method, async (raw: unknown) => {
        const parsed = reg.inputSchema.parse(raw);
        return reg.handler(parsed);
      });
    },
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    publishEvent(event, sessionId): EventEnvelope {
      return {
        seq: 1,
        eventId: 'ev_pay_tools',
        ts: Date.now(),
        ...(sessionId !== undefined ? { sessionId } : {}),
        event,
      };
    },
  };
  return {
    ctx,
    tools,
    async callRpc(method: string, raw?: unknown): Promise<unknown> {
      const fn = rpcs.get(method);
      if (!fn) throw new Error(`RPC not registered: ${method}`);
      return fn(raw);
    },
    async callTool(name: string, input: unknown, sessionId: string) {
      const tool = tools.get(name);
      if (!tool) throw new Error(`Tool not registered: ${name}`);
      return tool.execute(input, {
        cwd: '/tmp',
        workspaceRoot: '/tmp',
        sessionId,
      });
    },
  };
}

function createFakeCheckoutBrowser(redactor: CardMaterialRedactor): {
  readonly engine: CheckoutBrowserEngine;
  readonly typedFields: Array<{ selector: string; value: string }>;
  submittedRef: string | null;
  pageText: string;
} {
  const typedFields: Array<{ selector: string; value: string }> = [];
  const state = {
    submittedRef: null as string | null,
    pageText: 'Acme Hardware Checkout — Item: USB-C Cable — Total $25.00 — Place Order',
  };
  const makeSnap = () => ({
    title: 'Acme Checkout',
    textExcerpt: state.pageText,
    url: 'https://checkout.acme.test/pay',
    controls: [
      { ref: 'e1', tag: 'input', selector: '#card-number', submits: false, name: 'Card number', role: 'textbox', inputType: 'text', cardField: true },
      { ref: 'e2', tag: 'input', selector: '#card-name', submits: false, name: 'Name on card', role: 'textbox', inputType: 'text', cardField: true },
      { ref: 'e3', tag: 'input', selector: '#card-exp', submits: false, name: 'Expiration date', role: 'textbox', inputType: 'text', cardField: true },
      { ref: 'e9', tag: 'button', selector: '#place-order', submits: true, name: 'Place Order', role: 'button' },
    ],
  });
  const engine: CheckoutBrowserEngine = {
    getPageUrl: (pageId) => (pageId === 'page_checkout_1' ? 'https://checkout.acme.test/pay' : undefined),
    getLivePageUrl: async (pageId) => (pageId === 'page_checkout_1' ? 'https://checkout.acme.test/pay' : undefined),
    snapshotControls: async () => makeSnap(),
    observeCheckoutSnapshot: async () => makeSnap(),
    cardFieldGuard: () => redactor,
    assertPageOwnedBySession: (pageId, sessionId) => {
      if (pageId !== 'page_checkout_1' || sessionId !== 'sess_owner') {
        throw new Error(`Page ${pageId} is not owned by session ${sessionId}`);
      }
    },
    fillSecretBatch: async (_pageId, entries) => {
      const filled: string[] = [];
      for (const entry of entries) {
        typedFields.push({ selector: entry.selector, value: entry.value });
        filled.push(entry.fieldName);
      }
      return { ok: true, filled, typedAny: filled.length > 0 };
    },
    submitApprovedCheckoutRef: async (_pageId, ref) => {
      state.submittedRef = ref;
      state.pageText = 'Thank you! Order #ACME-9941 confirmed. Receipt sent.';
      return { ok: true, detail: 'Order #ACME-9941 confirmed' };
    },
  };
  return {
    engine,
    typedFields,
    get submittedRef() { return state.submittedRef; },
    set submittedRef(v: string | null) { state.submittedRef = v; },
    get pageText() { return state.pageText; },
    set pageText(v: string) { state.pageText = v; },
  };
}

function makeQueue<T>() {
  const items: T[] = [];
  const readers: Array<(item: T) => void> = [];
  return {
    put(item: T): void {
      const reader = readers.shift();
      if (reader) reader(item);
      else items.push(item);
    },
    next: async (): Promise<T> => items.shift() ?? new Promise((resolve) => readers.push(resolve)),
  };
}

/** Stands in for the service: keeps the questions, and the user answers them with `answer`. */
function makeHost(levels: Record<string, AutonomyLevel>, waitMs: number) {
  const open = new Map<string, (answer: 'confirmed' | 'declined' | undefined) => void>();
  const questions = makeQueue<PurchaseQuestion>();
  const goneOn = makeQueue<{ readonly sessionId: string; readonly text: string }>();
  const listeners = new Set<(sessionId?: string) => void>();
  const answer = (windowId: string, value: 'confirmed' | 'declined' | undefined): void => {
    const settle = open.get(windowId);
    open.delete(windowId);
    settle?.(value);
  };
  const host: PurchaseHost = {
    levelOf: (sessionId) => levels[sessionId] ?? 'low',
    waitMs: () => waitMs,
    timeOf: () => '10:10',
    ask: (question) => new Promise((resolve) => {
      open.set(question.windowId, resolve);
      questions.put(question);
    }),
    closeQuestion: (windowId) => answer(windowId, undefined),
    onLevelChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    goOn: (sessionId, text) => goneOn.put({ sessionId, text }),
    chatOf: (sessionId) => sessionId,
    tellOfBank: () => {},
    tellByChannel: () => {},
    tellCutOffOrders: () => {},
    changed: () => {},
    started: async () => {},
    goesOnHere: async () => true,
    mayBeOrderedOn: () => undefined,
    isEnding: () => false,
  };
  return {
    host,
    answer,
    nextQuestion: questions.next,
    nextGoingOn: goneOn.next,
    setLevel(sessionId: string, level: AutonomyLevel): void {
      levels[sessionId] = level;
      for (const listener of listeners) listener(sessionId);
    },
  };
}

// Non-Luhn fixture digits (avoids credential-literals scanner)
const TEST_PAN = '0000111122223333';

describe('mod-payments governed agent tools', () => {
  test('owner session can invoke all 8 payment tools end-to-end with the user\'s confirmation and without card leakage, while non-owner and spoofed sessions are refused', async () => {
    const db = new Database(':memory:');
    const cardSecrets = memorySecrets();
    const redactor = new CardMaterialRedactor();
    const browser = createFakeCheckoutBrowser(redactor);
    const knownSessions = new Set(['sess_owner', 'sess_other', 'sess_peer']);
    const nonOwnerSessions = new Set(['sess_peer']);
    const user = makeHost({ sess_owner: 'high' }, 1);

    const mod = createPaymentsModule(db, {
      purchaseHost: user.host,
      cardSecrets,
      redactor,
      browserEngine: () => browser.engine,
      resolveEntryTransport: () => 'local-webui',
      isKnownSession: (sid) => knownSessions.has(sid),
      isNonOwnerSession: (sid) => nonOwnerSessions.has(sid),
    });
    const harness = makeHarness();

    try {
      await mod.setup(harness.ctx);

      const expectedToolNames = [
        'payments_profiles_list',
        'payments_addresses_list',
        'payments_checkout_verify',
        'payments_checkout_reprice',
        'payments_window_open',
        'payments_window_status',
        'payments_window_fill_card',
        'payments_window_submit_order',
      ];
      for (const name of expectedToolNames) {
        expect(harness.tools.has(name)).toBe(true);
      }

      // Seed a card with its number, a shipping address, and a standing rule
      const profile = (await harness.callRpc('payments.registerProfile', {
        label: 'Primary Card',
        brand: 'Visa',
        last4: '3333',
        expMonth: 11,
        expYear: 2029,
        spendLimitUsd: 200,
      })) as { id: string };
      await harness.callRpc('payments.card.set', {
        profileId: profile.id,
        number: TEST_PAN,
        cardholderName: 'Ada Lovelace',
        expMonth: 11,
        expYear: 2029,
      });
      const address = (await harness.callRpc('payments.addresses.add', {
        label: 'Home',
        recipient: 'Ada Lovelace',
        street: '10 Downing Way',
        city: 'Austin',
        region: 'TX',
        postalCode: '78701',
        country: 'US',
      })) as { id: string };
      await harness.callRpc('payments.standing.add', {
        merchantPattern: 'checkout.acme.test',
        maxAmountUsd: 100,
        profileId: profile.id,
      });

      // 1. payments_profiles_list (metadata only, zero PAN/CVV)
      const profRes = await harness.callTool('payments_profiles_list', {}, 'sess_owner');
      expect(profRes.isError).toBeUndefined();
      expect(profRes.output).not.toContain(TEST_PAN);
      const profParsed = JSON.parse(profRes.output) as { profiles: Array<{ id: string; last4: string }> };
      expect(profParsed.profiles).toHaveLength(1);
      expect(profParsed.profiles[0]?.last4).toBe('3333');

      // 2. payments_addresses_list
      const addrRes = await harness.callTool('payments_addresses_list', {}, 'sess_owner');
      expect(addrRes.isError).toBeUndefined();
      const addrParsed = JSON.parse(addrRes.output) as { addresses: Array<{ id: string; label: string }> };
      expect(addrParsed.addresses[0]?.id).toBe(address.id);

      // 3. payments_checkout_verify
      const verifyRes = await harness.callTool('payments_checkout_verify', {
        merchantName: 'Acme Hardware',
        merchantDomain: 'checkout.acme.test',
        currency: 'USD',
        items: [{ name: 'USB-C Cable', quantity: 2, unitPrice: '$12.50', lineTotal: '$25.00' }],
        statedTotal: '$25.00',
      }, 'sess_owner');
      expect(verifyRes.isError).toBeUndefined();
      const verifyParsed = JSON.parse(verifyRes.output) as { ok: boolean; computedTotalMinor: number };
      expect(verifyParsed.ok).toBe(true);
      expect(verifyParsed.computedTotalMinor).toBe(2500);

      // 4. payments_checkout_reprice
      const repriceRes = await harness.callTool('payments_checkout_reprice', {
        approvedTotal: '$25.00',
        newTotal: '$26.00',
        currency: 'USD',
      }, 'sess_owner');
      expect(repriceRes.isError).toBeUndefined();
      expect(JSON.parse(repriceRes.output)).toMatchObject({ deltaMinor: 100, action: 'decide_again' });

      // 5. payments_window_open — binds toolCtx.sessionId (ignores spoofed sessionId) and waits for the user, whatever the shop rule says
      const opening = harness.callTool('payments_window_open', {
        sessionId: 'sess_other',
        profileId: profile.id,
        merchantName: 'Acme Hardware',
        merchantDomain: 'checkout.acme.test',
        summary: '2x USB-C Cable',
        totalMinor: 2500,
        currency: 'USD',
        shippingAddressId: address.id,
      }, 'sess_owner');
      const question = await user.nextQuestion();
      expect(question.sessionId).toBe('sess_owner');
      expect(question.text).toBe('Buy at Acme Hardware (checkout.acme.test): 2x USB-C Cable. Total $25.00, card •••• 3333. It is only bought if you confirm it by 10:10.');
      const openedWin = { id: question.windowId };

      // 6. payments_window_status (owner sees it; another session CANNOT peek at it)
      const statusOne = await harness.callTool('payments_window_status', { windowId: openedWin.id }, 'sess_owner');
      expect(statusOne.isError).toBeUndefined();
      expect((JSON.parse(statusOne.output) as { window: { state: string } }).window.state).toBe('pending_approval');

      const statusList = await harness.callTool('payments_window_status', {}, 'sess_owner');
      expect(statusList.isError).toBeUndefined();
      expect((JSON.parse(statusList.output) as { windows: Array<{ id: string }> }).windows[0]?.id).toBe(openedWin.id);

      const crossSessionPeek = await harness.callTool('payments_window_status', { windowId: openedWin.id }, 'sess_other');
      expect(crossSessionPeek.isError).toBe(true);

      // 7. payments_window_fill_card is strictly refused BEFORE owner approval
      const fillBeforeApprove = await harness.callTool('payments_window_fill_card', {
        windowId: openedWin.id,
        pageId: 'page_checkout_1',
        selectors: { number: '#card-number', cardholderName: '#card-name', expiry: '#card-exp' },
      }, 'sess_owner');
      expect(fillBeforeApprove.isError).toBe(true);
      expect(fillBeforeApprove.output).toMatch(/not actively approved/i);

      // The user confirms it on the Payments page, and the call that waits goes on
      await harness.callRpc('payments.windows.approve', { windowId: openedWin.id });
      const openRes = await opening;
      expect(openRes.isError).toBeUndefined();
      expect(JSON.parse(openRes.output)).toMatchObject({ id: openedWin.id, state: 'approved' });

      // Now payments_window_fill_card succeeds cleanly without echoing PAN
      const fillAfterApprove = await harness.callTool('payments_window_fill_card', {
        windowId: openedWin.id,
        pageId: 'page_checkout_1',
        selectors: { number: '#card-number', cardholderName: '#card-name', expiry: '#card-exp' },
      }, 'sess_owner');
      expect(fillAfterApprove.isError).toBeUndefined();
      expect(fillAfterApprove.output).not.toContain(TEST_PAN);
      const fillParsed = JSON.parse(fillAfterApprove.output) as { ok: boolean; filled: string[] };
      expect(fillParsed.ok).toBe(true);
      expect(fillParsed.filled).toContain('number');

      // 8. payments_window_submit_order submits once, confirms, and records ledger purchase
      const submitRes = await harness.callTool('payments_window_submit_order', {
        windowId: openedWin.id,
        pageId: 'page_checkout_1',
        submitRef: 'e9',
      }, 'sess_owner');
      expect(submitRes.isError).toBeUndefined();
      const submitParsed = JSON.parse(submitRes.output) as { status: string };
      expect(submitParsed.status).toBe('confirmed');
      expect(browser.submittedRef).toBe('e9');

      const finalStatus = await harness.callTool('payments_window_status', { windowId: openedWin.id }, 'sess_owner');
      expect((JSON.parse(finalStatus.output) as { window: { state: string } }).window.state).toBe('confirmed');

      // Security: non-owner / peer session is strictly refused on EVERY ONE of the 8 payment tools
      const peerCalls: Array<[string, Record<string, unknown>]> = [
        ['payments_profiles_list', {}],
        ['payments_addresses_list', {}],
        ['payments_checkout_verify', {
          merchantName: 'Acme Hardware',
          merchantDomain: 'checkout.acme.test',
          items: [{ name: 'Cable', quantity: 1, unitPrice: '$5.00' }],
          statedTotal: '$5.00',
        }],
        ['payments_checkout_reprice', {
          approvedTotal: '$5.00',
          newTotal: '$6.00',
        }],
        ['payments_window_open', {
          profileId: profile.id,
          merchantName: 'Acme Hardware',
          merchantDomain: 'checkout.acme.test',
          summary: 'Cable',
          totalMinor: 500,
        }],
        ['payments_window_status', {}],
        ['payments_window_fill_card', {
          windowId: openedWin.id,
          pageId: 'page_checkout_1',
          selectors: { number: '#card-number' },
        }],
        ['payments_window_submit_order', {
          windowId: openedWin.id,
          pageId: 'page_checkout_1',
          submitRef: 'e9',
        }],
      ];
      for (const [toolName, payload] of peerCalls) {
        const res = await harness.callTool(toolName, payload, 'sess_peer');
        expect(res.isError).toBe(true);
        expect(res.output).toMatch(/led by messages from a channel/);
      }
    } finally {
      await mod.dispose?.();
      db.close();
    }
  });

  test('Max and YOLO buy without an answer once the time is up and within the shop rule, the other levels only what the user confirms, and a wait outlives a restart', async () => {
    const db = new Database(':memory:');
    const user = makeHost({ low: 'low', max: 'max', yolo: 'yolo' }, 1);
    const sessions = ['low', 'max', 'yolo'];
    const start = async () => {
      let handle: PaymentsRuntimeHandle | null = null;
      const mod = createPaymentsModule(db, {
        purchaseHost: user.host,
        cardSecrets: memorySecrets(),
        resolveEntryTransport: () => 'local-webui',
        isKnownSession: (sid) => sessions.includes(sid),
        onReady: (h) => { handle = h; },
      });
      const harness = makeHarness();
      await mod.setup(harness.ctx);
      return { mod, harness, handle: handle! as PaymentsRuntimeHandle };
    };
    let service = await start();
    const { store } = service.handle;
    const card = store.registerProfile({ label: 'Card', brand: 'Visa', last4: '3333', expMonth: 11, expYear: 2099, spendLimitUsd: 500 });
    store.addStandingRule({ merchantPattern: '*.acme.test', maxAmountUsd: 50, profileId: card.id });
    const buy = (sessionId: string, summary: string, totalMinor: number) => service.harness.callTool('payments_window_open', {
      profileId: card.id,
      merchantName: 'Acme',
      merchantDomain: 'shop.acme.test',
      summary,
      totalMinor,
    }, sessionId);
    const stateOf = (windowId: string) => service.handle.windows.getWindow(windowId)?.state;

    try {
      // Asked first at Low, so its time is up before the ones at Max and YOLO
      const atLow = buy('low', 'Lamp', 2000);
      const low = await user.nextQuestion();
      for (const sessionId of ['max', 'yolo']) {
        const bought = buy(sessionId, 'Lamp', 2000);
        expect((await user.nextQuestion()).text).toContain('If you don\'t answer by 10:10, the agent buys it by itself.');
        expect(JSON.parse((await bought).output)).toMatchObject({ state: 'approved', resolutionNote: 'No answer came in time, so the agent buys it by itself.' });
      }
      // Going up to Max afterwards doesn't take the confirmation away
      expect(stateOf(low.windowId)).toBe('pending_approval');
      user.setLevel('low', 'max');
      expect(service.handle.windows.getWindow(low.windowId)?.buysAt).toBeUndefined();
      user.answer(low.windowId, 'confirmed');
      expect(JSON.parse((await atLow).output)).toMatchObject({ state: 'approved' });

      // Above the user's rule for the shop only the confirmation counts, also at YOLO
      const above = buy('yolo', 'Desk', 9000);
      const aboveRule = await user.nextQuestion();
      expect(aboveRule.text).toContain('Your rule for *.acme.test goes up to $50.00. It is only bought if you confirm it by 10:10.');
      user.answer(aboveRule.windowId, 'declined');
      expect(await above).toEqual({ output: 'Not bought. The user declined it.', isError: true });

      // The service ends while a purchase waits: it is asked again, and the agent goes on by itself
      const cutOff = buy('yolo', 'Chair', 9000);
      const before = await user.nextQuestion();
      await service.mod.dispose?.();
      expect((await cutOff).isError).toBe(true);
      service = await start();
      const again = await user.nextQuestion();
      expect(again).toMatchObject({ windowId: before.windowId, inReply: false });
      // An answer that is neither one leaves it waiting, and the clear one counts
      service.handle.userWrote('yolo', 'which colour is it?');
      expect(stateOf(again.windowId)).toBe('pending_approval');
      service.handle.userWrote('yolo', 'yes');
      const goingOn = await user.nextGoingOn();
      expect(goingOn.sessionId).toBe('yolo');
      expect(goingOn.text).toStartWith(`Go on with the purchase at Acme for $90.00 (Chair; windowId ${again.windowId}). The user confirmed it.`);
      expect(stateOf(again.windowId)).toBe('approved');
    } finally {
      await service.mod.dispose?.();
      db.close();
    }
  });

  test('the limits count another currency at the rate of the day, and without a rate only what the user confirms is bought, also at YOLO', async () => {
    const db = new Database(':memory:');
    const user = makeHost({ yolo: 'yolo' }, 1);
    const day = (daysAgo: number): string => new Date(Date.now() - daysAgo * 24 * 60 * 60_000).toISOString().slice(0, 10);
    let from = day(1);
    let asked = 0;
    let handle: PaymentsRuntimeHandle | null = null;
    const mod = createPaymentsModule(db, {
      purchaseHost: user.host,
      cardSecrets: memorySecrets(),
      resolveEntryTransport: () => 'local-webui',
      isKnownSession: (sid) => sid === 'yolo',
      onReady: (h) => { handle = h; },
      readExchangeRates: async () => {
        asked += 1;
        return `<Cube><Cube time='${from}'><Cube currency='USD' rate='1.25'/><Cube currency='GBP' rate='0.8'/></Cube></Cube>`;
      },
    });
    const harness = makeHarness();

    try {
      await mod.setup(harness.ctx);
      const { store } = handle! as PaymentsRuntimeHandle;
      const card = store.registerProfile({ label: 'Card', brand: 'Visa', last4: '3333', expMonth: 11, expYear: 2099, spendLimitUsd: 100 });
      const buy = (summary: string, totalMinor: number, currency: string) => harness.callTool('payments_window_open', {
        profileId: card.id, merchantName: 'Acme', merchantDomain: 'shop.acme.test', summary, totalMinor, currency,
      }, 'yolo');

      // One pound is 1.5625 dollars
      const lamp = buy('Lamp', 4_000, 'GBP');
      expect((await user.nextQuestion()).text).toContain('Total £40.00 (about $62.50), card •••• 3333. If you don\'t answer by 10:10, the agent buys it by itself.');
      expect(JSON.parse((await lamp).output)).toMatchObject({ state: 'approved', amountUsd: 62.5 });
      expect(await buy('Desk', 4_000, 'EUR')).toEqual({ output: expect.stringContaining('With $62.50 for open purchases, another $50.00 would go over the limit'), isError: true });

      const vase = buy('Vase', 900_000, 'TWD');
      const withoutRate = await user.nextQuestion();
      expect(withoutRate.text).toContain('Total TWD 9000.00, card •••• 3333. There is no exchange rate for TWD, so your limits don\'t count this purchase. It is only bought if you confirm it by 10:10.');
      user.answer(withoutRate.windowId, 'confirmed');
      expect(JSON.parse((await vase).output)).toMatchObject({ state: 'approved', amountUsd: 0 });
      expect(asked).toBe(1);

      // Those of a week ago no longer count
      from = day(8);
      db.query('UPDATE mod_payment_exchange_rates SET read_at = 0, rate_day = ?').run(from);
      const cup = buy('Cup', 500, 'EUR');
      const outdated = await user.nextQuestion();
      expect(outdated.text).toContain('There is no exchange rate for EUR');
      user.answer(outdated.windowId, 'declined');
      expect((await cup).isError).toBe(true);
    } finally {
      await mod.dispose?.();
      db.close();
    }
  });

  test('what waits here is over once another machine that was at the same has sent its order, and nothing else is', async () => {
    const db = new Database(':memory:');
    const user = makeHost({ assistant: 'yolo' }, 600_000);
    let handle: PaymentsRuntimeHandle | null = null;
    const lists = new Map<string, SharedList>();
    const mod = createPaymentsModule(db, {
      purchaseHost: user.host,
      cardSecrets: memorySecrets(),
      resolveEntryTransport: () => 'local-webui',
      isKnownSession: (sid) => sid === 'assistant',
      onReady: (h) => { handle = h; },
      shareList: (list) => {
        lists.set(list.name, list);
        return { changed: () => {}, stop: () => {} };
      },
    });
    const harness = makeHarness();

    try {
      await mod.setup(harness.ctx);
      const card = (handle! as PaymentsRuntimeHandle).store.registerProfile({ label: 'Card', brand: 'Visa', last4: '3333', expMonth: 11, expYear: 2099, spendLimitUsd: 500 });
      const buy = (totalMinor: number) => harness.callTool('payments_window_open', {
        profileId: card.id, merchantName: 'Acme', merchantDomain: 'shop.acme.test', summary: 'Lamp', totalMinor,
      }, 'assistant');
      const [lamp, other] = [buy(4000), buy(2500)];
      await user.nextQuestion();
      const { windowId } = await user.nextQuestion();

      const at = Date.now() + 1;
      lists.get('orders')!.put('pur_there', {
        profileId: card.id, merchant: 'Acme', amountUsd: 40, currency: 'USD', amountMinor: 4000, fxRateToUsd: null, note: 'Lamp', createdAt: at, unconfirmed: true,
        purchase: {
          id: 'pwin_there', sessionId: 'assistant', profileId: card.id, merchantName: 'Acme', merchantDomain: 'shop.acme.test', summary: 'The lamp',
          totalMinor: 4000, currency: 'USD', amountUsd: 40, isBought: false, createdAt: at, expiresAt: at + 600_000,
        },
      });
      expect(await lamp).toMatchObject({ isError: true, output: expect.stringContaining('It was ordered on another computer meanwhile.') });
      user.answer(windowId, 'confirmed');
      expect(JSON.parse((await other).output)).toMatchObject({ state: 'approved', totalMinor: 2500 });
    } finally {
      await mod.dispose?.();
      db.close();
    }
  });

  test('a limit for a shop that is changed or deleted counts for a purchase that waits already', async () => {
    const db = new Database(':memory:');
    const user = makeHost({ yolo: 'yolo' }, 600_000);
    let handle: PaymentsRuntimeHandle | null = null;
    const mod = createPaymentsModule(db, {
      purchaseHost: user.host,
      cardSecrets: memorySecrets(),
      resolveEntryTransport: () => 'local-webui',
      isKnownSession: (sid) => sid === 'yolo',
      onReady: (h) => { handle = h; },
    });
    const harness = makeHarness();

    try {
      await mod.setup(harness.ctx);
      const { store } = handle! as PaymentsRuntimeHandle;
      const card = store.registerProfile({ label: 'Card', brand: 'Visa', last4: '3333', expMonth: 11, expYear: 2099, spendLimitUsd: 500 });
      const limit = { merchantPattern: 'shop.acme.test', maxAmountUsd: 50, profileId: card.id };
      const { id } = store.addStandingRule(limit);
      const bought = harness.callTool('payments_window_open', {
        profileId: card.id, merchantName: 'Acme', merchantDomain: 'shop.acme.test', summary: 'Lamp', totalMinor: 4000,
      }, 'yolo');
      const byItself = 'the agent buys it by itself';
      const { text, windowId } = await user.nextQuestion();
      expect(text).toContain(byItself);

      await harness.callRpc('payments.standing.update', { ...limit, id, maxAmountUsd: 30 });
      expect((await user.nextQuestion()).text).toContain('Your rule for shop.acme.test goes up to $30.00. It is only bought if you confirm it');
      await harness.callRpc('payments.standing.delete', { id });
      expect((await user.nextQuestion()).text).toContain(byItself);

      user.answer(windowId, 'declined');
      expect((await bought).isError).toBe(true);
    } finally {
      await mod.dispose?.();
      db.close();
    }
  });
});
