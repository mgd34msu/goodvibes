import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, ModuleContext, ModuleToolRegistration } from '@goodvibes/contracts';
import {
  CardMaterialRedactor,
  createPaymentsModule,
  type CardSecretPort,
  type CheckoutBrowserEngine,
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

// Non-Luhn fixture digits (avoids credential-literals scanner)
const TEST_PAN = '0000111122223333';

describe('mod-payments governed agent tools', () => {
  test('owner session can invoke all 8 payment tools end-to-end without auto-approval or card leakage, while non-owner and spoofed sessions are refused', async () => {
    const db = new Database(':memory:');
    const cardSecrets = memorySecrets();
    const redactor = new CardMaterialRedactor();
    const browser = createFakeCheckoutBrowser(redactor);
    const knownSessions = new Set(['sess_owner', 'sess_other', 'sess_peer']);
    const nonOwnerSessions = new Set(['sess_peer']);

    const mod = createPaymentsModule(db, {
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

      // Seed a tokenized profile, encrypted card material, shipping address, and a standing rule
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
        approvedItemsSummary: '2x USB-C Cable',
        reason: 'Updated local sales tax',
      }, 'sess_owner');
      expect(repriceRes.isError).toBeUndefined();
      const repriceParsed = JSON.parse(repriceRes.output) as { action: string; deltaMinor: number };
      expect(repriceParsed.deltaMinor).toBe(100);
      expect(typeof repriceParsed.action).toBe('string');

      // 5. payments_window_open — binds toolCtx.sessionId (ignores spoofed sessionId & autoApproveStanding!)
      const openRes = await harness.callTool('payments_window_open', {
        sessionId: 'sess_other',
        autoApproveStanding: true,
        profileId: profile.id,
        merchantName: 'Acme Hardware',
        merchantDomain: 'checkout.acme.test',
        summary: '2x USB-C Cable',
        item: 'USB-C Cable',
        quantity: 2,
        totalMinor: 2500,
        currency: 'USD',
        shippingAddressId: address.id,
      }, 'sess_owner');
      expect(openRes.isError).toBeUndefined();
      const openedWin = JSON.parse(openRes.output) as { id: string; sessionId: string; state: string };
      expect(openedWin.sessionId).toBe('sess_owner');
      expect(openedWin.state).toBe('pending_approval'); // NEVER auto-approves from agent tool!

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

      // Owner approves the purchase window via governed approval RPC
      await harness.callRpc('payments.windows.approve', { windowId: openedWin.id, note: 'Approved by owner' });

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
          approvedItemsSummary: 'Cable',
          reason: 'Tax',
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
        expect(res.output).toMatch(/non-owner|peer-exposed/i);
      }
    } finally {
      await mod.dispose?.();
      db.close();
    }
  });
});
