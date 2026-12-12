import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import { composedCheckoutVerificationBattery } from './batteries.ts';
import { BrowserCheckoutDriver } from './browser-checkout-driver.ts';
import { CardMaterialStore, type CardSecretPort } from './card-material.ts';
import { CardMaterialRedactor } from './card-redaction.ts';
import { extractAndVerifyCheckout } from './checkout-extraction.ts';
import { assertAllowedCardEntryTransport, PurchaseWindowManager, type PaymentEntryTransport } from './checkout-flow.ts';
import { repriceCheckout } from './checkout-repricing.ts';
import type { CheckoutBrowserEngine } from './fill-card.ts';
import { minorUnitsToMajor, parseMinorUnits } from './money.ts';

export interface TokenizedPaymentProfile {
  readonly id: string;
  readonly label: string;
  readonly brand: string;
  readonly last4: string;
  readonly expMonth: number;
  readonly expYear: number;
  readonly spendLimitUsd: number;
  readonly createdAt: number;
}

const RAW_PAN_SEQ_RE = /(?:\d[ -]?){13,19}/;
const CVV_MARKER_RE = /\b(?:cvv2?|cvc2?|csc|cid|security\s*code)\b/i;

function assertNoRawCardOrCvv(value: string, field: string): void {
  if (RAW_PAN_SEQ_RE.test(value) || CVV_MARKER_RE.test(value)) {
    throw new Error(`Refused sensitive payment card PAN or CVV data in "${field}"`);
  }
}

/**
 * Payment containment store lifted from v3:
 * - Strictly refuses to store raw PANs (13-19 digit card numbers) or CVV/CVC codes in SQLite.
 * - Stores ONLY tokenized last4, brand, expiry, and operator spend cap.
 */
export interface PurchaseLedgerEntry {
  readonly id: string;
  readonly profileId: string;
  readonly merchant: string;
  readonly amountUsd: number;
  readonly note?: string | undefined;
  readonly createdAt: number;
}

export interface ShippingAddressRecord {
  readonly id: string;
  readonly label: string;
  readonly recipient: string;
  readonly street: string;
  readonly city: string;
  readonly region: string;
  readonly postalCode: string;
  readonly country: string;
}

export interface StandingMerchantRule {
  readonly id: string;
  readonly merchantPattern: string;
  readonly maxAmountUsd: number;
  readonly profileId: string;
}

export class PaymentVaultStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_payment_profiles (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        brand TEXT NOT NULL,
        last4 TEXT NOT NULL,
        exp_month INTEGER NOT NULL,
        exp_year INTEGER NOT NULL,
        spend_limit_usd REAL NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_payment_ledger (
        id TEXT PRIMARY KEY,
        profile_id TEXT NOT NULL,
        merchant TEXT NOT NULL,
        amount_usd REAL NOT NULL,
        note TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_payment_ledger_profile ON mod_payment_ledger(profile_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS mod_shipping_addresses (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        recipient TEXT NOT NULL,
        street TEXT NOT NULL,
        city TEXT NOT NULL,
        region TEXT NOT NULL,
        postal_code TEXT NOT NULL,
        country TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_standing_merchants (
        id TEXT PRIMARY KEY,
        merchant_pattern TEXT NOT NULL,
        max_amount_usd REAL NOT NULL,
        profile_id TEXT NOT NULL
      );
    `);
  }

  registerProfile(input: {
    readonly label: string;
    readonly brand: string;
    readonly last4: string;
    readonly expMonth: number;
    readonly expYear: number;
    readonly spendLimitUsd: number;
  }): TokenizedPaymentProfile {
    if (!/^\d{4}$/.test(input.last4)) {
      throw new Error('last4 must be exactly 4 digits (never pass full PAN or CVV)');
    }
    if (!Number.isInteger(input.expMonth) || input.expMonth < 1 || input.expMonth > 12) {
      throw new Error('expMonth must be an integer between 1 and 12');
    }
    if (!Number.isInteger(input.expYear) || input.expYear < 2024 || input.expYear > 2099) {
      throw new Error('expYear must be an integer between 2024 and 2099');
    }
    if (!Number.isFinite(input.spendLimitUsd) || input.spendLimitUsd <= 0) {
      throw new Error('spendLimitUsd must be a positive finite number');
    }
    assertNoRawCardOrCvv(input.label, 'label');
    assertNoRawCardOrCvv(input.brand, 'brand');
    const label = redactLocalText(input.label.trim());
    const brand = redactLocalText(input.brand.trim());
    if (!label || !brand) throw new Error('Payment profile label and brand cannot be empty');

    const id = `pay_${randomUUID().slice(0, 10)}`;
    const createdAt = Date.now();
    this.db.query(
      'INSERT INTO mod_payment_profiles (id, label, brand, last4, exp_month, exp_year, spend_limit_usd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, label, brand, input.last4, input.expMonth, input.expYear, input.spendLimitUsd, createdAt);
    return {
      id,
      label,
      brand,
      last4: input.last4,
      expMonth: input.expMonth,
      expYear: input.expYear,
      spendLimitUsd: input.spendLimitUsd,
      createdAt,
    };
  }

  listProfiles(): TokenizedPaymentProfile[] {
    return this.db.query<
      { id: string; label: string; brand: string; last4: string; exp_month: number; exp_year: number; spend_limit_usd: number; created_at: number },
      []
    >('SELECT * FROM mod_payment_profiles ORDER BY created_at DESC').all().map((r) => ({
      id: r.id,
      label: r.label,
      brand: r.brand,
      last4: r.last4,
      expMonth: r.exp_month,
      expYear: r.exp_year,
      spendLimitUsd: r.spend_limit_usd,
      createdAt: r.created_at,
    }));
  }

  checkSpendCap(
    profileId: string,
    amountUsd: number,
    now = new Date(),
  ): { readonly allowed: boolean; readonly reason: string } {
    const profile = this.listProfiles().find((p) => p.id === profileId);
    if (!profile) return { allowed: false, reason: `Unknown payment profile: ${redactLocalText(profileId)}` };
    const nowYear = now.getUTCFullYear();
    const nowMonth = now.getUTCMonth() + 1;
    if (profile.expYear < nowYear || (profile.expYear === nowYear && profile.expMonth < nowMonth)) {
      return { allowed: false, reason: `Card ending in ${profile.last4} is expired (${profile.expMonth}/${profile.expYear})` };
    }
    if (amountUsd <= 0 || !Number.isFinite(amountUsd)) {
      return { allowed: false, reason: 'Invalid transaction amount' };
    }
    if (amountUsd > profile.spendLimitUsd) {
      return { allowed: false, reason: `Amount $${amountUsd.toFixed(2)} exceeds profile spend cap $${profile.spendLimitUsd.toFixed(2)}` };
    }
    const budget = this.budgetStatus(profileId, now);
    if (budget.dailySpentUsd + amountUsd > profile.spendLimitUsd) {
      return {
        allowed: false,
        reason: `Cumulative daily spend ($${(budget.dailySpentUsd + amountUsd).toFixed(2)}) exceeds profile cap $${profile.spendLimitUsd.toFixed(2)}`,
      };
    }
    return { allowed: true, reason: `Within spend cap ($${profile.spendLimitUsd.toFixed(2)}) for card ending in ${profile.last4}` };
  }

  recordPurchase(input: { readonly profileId: string; readonly merchant: string; readonly amountUsd: number; readonly note?: string | undefined; readonly now?: Date | undefined }): PurchaseLedgerEntry {
    const check = this.checkSpendCap(input.profileId, input.amountUsd, input.now);
    if (!check.allowed) throw new Error(check.reason);
    assertNoRawCardOrCvv(input.merchant, 'merchant');
    if (input.note) assertNoRawCardOrCvv(input.note, 'note');
    const id = `pur_${randomUUID().slice(0, 10)}`;
    const merchant = redactLocalText(input.merchant.trim());
    const note = input.note ? redactLocalText(input.note.trim()) : undefined;
    const createdAt = (input.now ?? new Date()).getTime();
    this.db.query('INSERT INTO mod_payment_ledger (id, profile_id, merchant, amount_usd, note, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, input.profileId, merchant, input.amountUsd, note ?? null, createdAt);
    return { id, profileId: input.profileId, merchant, amountUsd: input.amountUsd, ...(note ? { note } : {}), createdAt };
  }

  budgetStatus(profileId: string, now = new Date()): { readonly dailySpentUsd: number; readonly monthlySpentUsd: number; readonly recent: PurchaseLedgerEntry[] } {
    const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
    const daily = this.db.query<{ total: number | null }, [string, number]>(
      'SELECT SUM(amount_usd) AS total FROM mod_payment_ledger WHERE profile_id = ? AND created_at >= ?',
    ).get(profileId, dayStart)?.total ?? 0;
    const monthly = this.db.query<{ total: number | null }, [string, number]>(
      'SELECT SUM(amount_usd) AS total FROM mod_payment_ledger WHERE profile_id = ? AND created_at >= ?',
    ).get(profileId, monthStart)?.total ?? 0;
    const recent = this.db.query<
      { id: string; profile_id: string; merchant: string; amount_usd: number; note: string | null; created_at: number },
      [string]
    >('SELECT * FROM mod_payment_ledger WHERE profile_id = ? ORDER BY created_at DESC LIMIT 25').all(profileId).map((r) => ({
      id: r.id,
      profileId: r.profile_id,
      merchant: r.merchant,
      amountUsd: r.amount_usd,
      ...(r.note ? { note: r.note } : {}),
      createdAt: r.created_at,
    }));
    return {
      dailySpentUsd: Math.round(daily * 100) / 100,
      monthlySpentUsd: Math.round(monthly * 100) / 100,
      recent,
    };
  }

  addAddress(addr: Omit<ShippingAddressRecord, 'id'>): ShippingAddressRecord {
    const cleanField = (val: string, fieldName: string): string => {
      assertNoRawCardOrCvv(val, `shipping address ${fieldName}`);
      return redactLocalText(val.trim());
    };
    const record: ShippingAddressRecord = {
      id: `addr_${randomUUID().slice(0, 10)}`,
      label: cleanField(addr.label, 'label'),
      recipient: cleanField(addr.recipient, 'recipient'),
      street: cleanField(addr.street, 'street'),
      city: cleanField(addr.city, 'city'),
      region: cleanField(addr.region, 'region'),
      postalCode: cleanField(addr.postalCode, 'postalCode'),
      country: cleanField(addr.country, 'country'),
    };
    this.db.query(
      'INSERT INTO mod_shipping_addresses (id, label, recipient, street, city, region, postal_code, country) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(record.id, record.label, record.recipient, record.street, record.city, record.region, record.postalCode, record.country);
    return record;
  }

  listAddresses(): ShippingAddressRecord[] {
    return this.db.query<
      { id: string; label: string; recipient: string; street: string; city: string; region: string; postal_code: string; country: string },
      []
    >('SELECT * FROM mod_shipping_addresses').all().map((r) => ({
      id: r.id, label: r.label, recipient: r.recipient, street: r.street,
      city: r.city, region: r.region, postalCode: r.postal_code, country: r.country,
    }));
  }

  addStandingRule(rule: Omit<StandingMerchantRule, 'id'>): StandingMerchantRule {
    const exists = this.db.query<{ id: string }, [string]>('SELECT id FROM mod_payment_profiles WHERE id = ?').get(rule.profileId);
    if (!exists) {
      throw new Error(`Unknown payment profile: ${rule.profileId}`);
    }
    assertNoRawCardOrCvv(rule.merchantPattern, 'standing rule merchantPattern');
    const merchantPattern = redactLocalText(rule.merchantPattern.trim());
    if (!merchantPattern) throw new Error('Standing rule merchantPattern cannot be empty');
    const id = `mrule_${randomUUID().slice(0, 10)}`;
    this.db.query('INSERT INTO mod_standing_merchants (id, merchant_pattern, max_amount_usd, profile_id) VALUES (?, ?, ?, ?)')
      .run(id, merchantPattern, rule.maxAmountUsd, rule.profileId);
    return { id, merchantPattern, maxAmountUsd: rule.maxAmountUsd, profileId: rule.profileId };
  }

  listStandingRules(): StandingMerchantRule[] {
    return this.db.query<
      { id: string; merchant_pattern: string; max_amount_usd: number; profile_id: string },
      []
    >('SELECT * FROM mod_standing_merchants').all().map((r) => ({
      id: r.id, merchantPattern: r.merchant_pattern, maxAmountUsd: r.max_amount_usd, profileId: r.profile_id,
    }));
  }

  deleteProfile(id: string): boolean {
    return this.db.query('DELETE FROM mod_payment_profiles WHERE id = ?').run(id).changes > 0;
  }
}

export interface PaymentsRuntimeHandle {
  readonly store: PaymentVaultStore;
  readonly cardStore: CardMaterialStore;
  readonly redactor: CardMaterialRedactor;
  readonly windows: PurchaseWindowManager;
}

export function createPaymentsModule(
  db: Database,
  options?: {
    readonly isSessionExposed?: ((sessionId: string) => boolean) | undefined;
    readonly hasAnyExposedSession?: (() => boolean) | undefined;
    readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
    readonly cardSecrets?: CardSecretPort | undefined;
    readonly redactor?: CardMaterialRedactor | undefined;
    readonly browserEngine?: (() => CheckoutBrowserEngine | undefined) | undefined;
    readonly resolveEntryTransport?: ((method: string) => PaymentEntryTransport) | undefined;
    readonly onReady?: ((handle: PaymentsRuntimeHandle | null) => void) | undefined;
  },
): GoodVibesModule {
  let store: PaymentVaultStore | null = null;
  let windows: PurchaseWindowManager | null = null;
  const redactor = options?.redactor ?? new CardMaterialRedactor();
  const cardStore = new CardMaterialStore(options?.cardSecrets);

  const getStore = (): PaymentVaultStore => {
    if (!store) store = new PaymentVaultStore(db);
    return store;
  };
  const getWindows = (): PurchaseWindowManager => {
    if (!windows) windows = new PurchaseWindowManager(db, cardStore, options?.judgmentPort);
    return windows;
  };

  const assertCleanSession = (sessionId?: string): void => {
    if (sessionId && options?.isSessionExposed?.(sessionId)) {
      throw new Error(`Refused autonomous payment action for exposed session "${sessionId}" — clear untrusted exposure or confirm directly outside the exposed turn.`);
    }
    if (!sessionId && options?.hasAnyExposedSession?.()) {
      throw new Error('Refused payment action without sessionId while an active session has untrusted exposure — specify a clean sessionId or clear exposure first.');
    }
  };

  return defineModule({
    manifest: {
      id: 'mod-payments',
      name: 'Payment Containment',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Tokenized payment profiles, isolated encrypted card autofill, zero-tolerance checkout extraction/repricing, purchase windows, and boot recovery',
      capabilities: [
        'payments.registerProfile',
        'payments.listProfiles',
        'payments.checkSpendCap',
        'payments.recordPurchase',
        'payments.budgetStatus',
        'payments.addresses.add',
        'payments.addresses.list',
        'payments.standing.add',
        'payments.standing.list',
        'payments.deleteProfile',
        'payments.verifyCheckout',
        'payments.card.set',
        'payments.card.status',
        'payments.card.delete',
        'payments.card.setSecurityCode',
        'payments.checkout.extract',
        'payments.checkout.reprice',
        'payments.checkout.fillCard',
        'payments.checkout.submit',
        'payments.windows.open',
        'payments.windows.list',
        'payments.windows.approve',
        'payments.windows.deny',
        'payments.windows.cancel',
        'payments.windows.journal',
        'payments.windows.reply',
        'payments.windows.recover',
      ],
    },
    setup(ctx) {
      const s = getStore();
      const w = getWindows();
      w.runRecoverySweep();
      options?.onReady?.({ store: s, cardStore, redactor, windows: w });
      ctx.registerRpc({
        method: 'payments.registerProfile',
        riskClass: 'admin',
        description: 'Register a tokenized payment profile (last4 only — never full PAN or CVV)',
        inputSchema: z.object({
          label: z.string().trim().min(1),
          brand: z.string().trim().min(1),
          last4: z.string().regex(/^\d{4}$/, 'last4 must be exactly 4 digits'),
          expMonth: z.number().int().min(1).max(12),
          expYear: z.number().int().min(2024).max(2099),
          spendLimitUsd: z.number().positive(),
        }).strict(),
        handler: async (p) => getStore().registerProfile(p),
      });
      ctx.registerRpc({
        method: 'payments.listProfiles',
        riskClass: 'read',
        description: 'List tokenized payment profiles',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ profiles: getStore().listProfiles() }),
      });
      ctx.registerRpc({
        method: 'payments.checkSpendCap',
        riskClass: 'read',
        description: 'Verify whether a purchase amount is within a profile spend cap',
        inputSchema: z.object({ profileId: z.string().min(1), amountUsd: z.number().positive() }),
        handler: async (p) => getStore().checkSpendCap(p.profileId, p.amountUsd),
      });
      ctx.registerRpc({
        method: 'payments.recordPurchase',
        riskClass: 'admin',
        description: 'Record a verified owner-authorized purchase against the cumulative daily/monthly budget ledger',
        inputSchema: z.object({
          profileId: z.string().min(1),
          merchant: z.string().trim().min(1),
          amountUsd: z.number().positive(),
          note: z.string().optional(),
          sessionId: z.string().min(1).optional(),
        }),
        handler: async (p) => {
          if (p.sessionId && options?.isSessionExposed?.(p.sessionId)) {
            throw new Error(`Refused autonomous purchase for exposed session "${p.sessionId}" — clear untrusted exposure or confirm directly outside the exposed turn.`);
          }
          if (!p.sessionId && options?.hasAnyExposedSession?.()) {
            throw new Error('Refused purchase without sessionId while an active session has untrusted exposure — specify a clean sessionId or clear exposure first.');
          }
          return getStore().recordPurchase(p);
        },
      });
      ctx.registerRpc({
        method: 'payments.budgetStatus',
        riskClass: 'read',
        description: 'Get cumulative daily/monthly spend and recent purchases for a tokenized profile',
        inputSchema: z.object({ profileId: z.string().min(1) }),
        handler: async (p) => getStore().budgetStatus(p.profileId),
      });
      ctx.registerRpc({
        method: 'payments.addresses.add',
        riskClass: 'admin',
        description: 'Add a shipping address',
        inputSchema: z.object({
          label: z.string().min(1), recipient: z.string().min(1), street: z.string().min(1),
          city: z.string().min(1), region: z.string().min(1), postalCode: z.string().min(1), country: z.string().min(1),
        }),
        handler: async (p) => getStore().addAddress(p),
      });
      ctx.registerRpc({
        method: 'payments.addresses.list',
        riskClass: 'read',
        description: 'List saved shipping addresses',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ addresses: getStore().listAddresses() }),
      });
      ctx.registerRpc({
        method: 'payments.standing.add',
        riskClass: 'admin',
        description: 'Add a standing merchant spend rule',
        inputSchema: z.object({ merchantPattern: z.string().min(1), maxAmountUsd: z.number().positive(), profileId: z.string().min(1) }),
        handler: async (p) => getStore().addStandingRule(p),
      });
      ctx.registerRpc({
        method: 'payments.standing.list',
        riskClass: 'read',
        description: 'List standing merchant spend rules',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ rules: getStore().listStandingRules() }),
      });
      ctx.registerRpc({
        method: 'payments.deleteProfile',
        riskClass: 'admin',
        description: 'Delete a tokenized payment profile and any associated encrypted card material',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          cardStore.deleteCardMaterial(p.id);
          return { deleted: getStore().deleteProfile(p.id) };
        },
      });
      ctx.registerRpc({
        method: 'payments.verifyCheckout',
        riskClass: 'read',
        description: 'Run single-request fused System One pre-checkout verification (merchant, cart, terms, recurring, shipping; never accepts raw PAN/CVV)',
        inputSchema: z.object({
          requestedStore: z.string().min(1),
          domain: z.string().min(1),
          merchantName: z.string().min(1),
          requestedItem: z.string().min(1),
          requestedQuantity: z.number().int().positive(),
          item: z.string().min(1),
          quantity: z.number().int().positive(),
          unitPrice: z.string().min(1),
          total: z.string().min(1),
          terms: z.string(),
          shippingName: z.string().optional(),
          shippingCost: z.string().optional(),
        }),
        handler: async (p) => {
          const safeState = {
            requestedStore: redactLocalText(p.requestedStore),
            domain: redactLocalText(p.domain),
            merchantName: redactLocalText(p.merchantName),
            requestedItem: redactLocalText(p.requestedItem),
            requestedQuantity: p.requestedQuantity,
            item: redactLocalText(p.item),
            quantity: p.quantity,
            unitPrice: redactLocalText(p.unitPrice),
            total: redactLocalText(p.total),
            terms: redactLocalText(p.terms),
            preference: 'standard',
            shippingOption: { name: redactLocalText(p.shippingName ?? 'Standard'), cost: redactLocalText(p.shippingCost ?? '$0.00'), eta: 'standard' },
            label: `${redactLocalText(p.item)} — ${redactLocalText(p.total)}`,
          };
          const port = options?.judgmentPort?.();
          if (!port) {
            return { evaluatedBy: 'classic', approved: false, reason: 'No System One port configured; owner confirmation required.' };
          }
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(new Error('Checkout verification timed out')), 15_000);
          (timer as unknown as { unref?: () => void }).unref?.();
          try {
            const run = await composedCheckoutVerificationBattery.run(port, safeState, {
              site: 'mod-payments.verify-checkout',
              signal: controller.signal,
            });
            const r = run.readings;
            const approved =
              r.merchant.trusted_match.outcome === 'act' && r.merchant.trusted_match.verdict === 'yes'
              && r.cartLine.matches_request.outcome === 'act' && r.cartLine.matches_request.verdict === 'yes'
              && r.terms.acceptable_terms.outcome === 'act' && r.terms.acceptable_terms.verdict === 'yes'
              && r.recurring.is_recurring.outcome === 'act' && r.recurring.is_recurring.verdict === 'no'
              && r.shipping.matches_preference.outcome === 'act' && r.shipping.matches_preference.verdict === 'yes';
            run.recordAction(approved ? 'checkout:verified' : 'checkout:ask-owner');
            return { evaluatedBy: 'system-one', approved, readings: r };
          } finally {
            clearTimeout(timer);
          }
        },
      });

      // Isolated encrypted card material RPCs (never stored in SQLite, never echoed; transport derived server-side)
      ctx.registerRpc({
        method: 'payments.card.set',
        riskClass: 'admin',
        description: 'Store isolated encrypted card material for a registered payment profile (server-verified local/paired transport only; returns last4 summary only)',
        inputSchema: z.object({
          profileId: z.string().min(1),
          number: z.string().min(12),
          cardholderName: z.string().min(1),
          expMonth: z.number().int().min(1).max(12),
          expYear: z.number().int().min(2024).max(2099),
          postalCode: z.string().optional(),
          securityCode: z.string().optional(),
        }),
        handler: async (p) => {
          const transport = options?.resolveEntryTransport?.('payments.card.set') ?? 'remote-unpaired';
          assertAllowedCardEntryTransport(transport);
          const profile = getStore().listProfiles().find((pr) => pr.id === p.profileId);
          if (!profile) throw new Error(`Unknown payment profile: ${p.profileId}`);
          return cardStore.setCardMaterial(p.profileId, {
            number: p.number,
            cardholderName: p.cardholderName,
            expMonth: p.expMonth,
            expYear: p.expYear,
            ...(p.postalCode ? { postalCode: p.postalCode } : {}),
            ...(p.securityCode ? { securityCode: p.securityCode } : {}),
          });
        },
      });
      ctx.registerRpc({
        method: 'payments.card.status',
        riskClass: 'read',
        description: 'Inspect non-secret card storage status (last4/expiry presence only)',
        inputSchema: z.object({ profileId: z.string().min(1), sessionId: z.string().optional() }),
        handler: async (p) => cardStore.summarize(p.profileId, p.sessionId),
      });
      ctx.registerRpc({
        method: 'payments.card.delete',
        riskClass: 'admin',
        description: 'Delete isolated encrypted card material for a payment profile',
        inputSchema: z.object({ profileId: z.string().min(1) }),
        handler: async (p) => ({ deleted: cardStore.deleteCardMaterial(p.profileId) }),
      });
      ctx.registerRpc({
        method: 'payments.card.setSecurityCode',
        riskClass: 'admin',
        description: 'Supply an ephemeral in-memory CVV/CVC for an active checkout session (server-verified local/paired transport only)',
        inputSchema: z.object({
          sessionId: z.string().min(1),
          profileId: z.string().min(1),
          securityCode: z.string().regex(/^\d{3,4}$/),
          ttlMs: z.number().int().positive().optional(),
        }),
        handler: async (p) => {
          const transport = options?.resolveEntryTransport?.('payments.card.setSecurityCode') ?? 'remote-unpaired';
          assertAllowedCardEntryTransport(transport);
          cardStore.setEphemeralSecurityCode(p.sessionId, p.profileId, p.securityCode, p.ttlMs);
          return { ok: true, profileId: p.profileId, sessionId: p.sessionId };
        },
      });

      // Zero-tolerance checkout extraction & repricing
      ctx.registerRpc({
        method: 'payments.checkout.extract',
        riskClass: 'read',
        description: 'Verify checkout line items, discounts, shipping, tax, and fees against stated total with zero-tolerance integer minor-unit math',
        inputSchema: z.object({
          merchantName: z.string().min(1),
          merchantDomain: z.string().min(1),
          currency: z.string().optional(),
          items: z.array(z.object({
            name: z.string().min(1),
            quantity: z.union([z.number(), z.string()]),
            unitPrice: z.union([z.number(), z.string()]).optional(),
            lineTotal: z.union([z.number(), z.string()]).optional(),
          })),
          discounts: z.array(z.union([z.number(), z.string()])).optional(),
          shipping: z.union([z.number(), z.string()]).optional(),
          tax: z.union([z.number(), z.string()]).optional(),
          fees: z.union([z.number(), z.string()]).optional(),
          statedTotal: z.union([z.number(), z.string()]),
          shippingTierLabel: z.string().optional(),
          termsText: z.string().optional(),
        }),
        handler: async (p) => extractAndVerifyCheckout(p),
      });
      ctx.registerRpc({
        method: 'payments.checkout.reprice',
        riskClass: 'read',
        description: 'Evaluate a late checkout total change (deterministic + System One checkoutRepriceBattery)',
        inputSchema: z.object({
          approvedTotal: z.union([z.number(), z.string()]),
          newTotal: z.union([z.number(), z.string()]),
          currency: z.string().default('USD'),
          approvedItemsSummary: z.string().min(1),
          reason: z.string().min(1),
          maxAutoIncreaseMinor: z.number().int().min(0).optional(),
        }),
        handler: async (p) => {
          const currency = p.currency ?? 'USD';
          const approvedMinor = parseMinorUnits(p.approvedTotal, currency);
          const newMinor = parseMinorUnits(p.newTotal, currency);
          if (approvedMinor === null || newMinor === null) {
            throw new Error('Invalid approvedTotal or newTotal amount');
          }
          return repriceCheckout({
            approvedTotalMinor: approvedMinor,
            newTotalMinor: newMinor,
            currency,
            approvedItemsSummary: p.approvedItemsSummary,
            reason: p.reason,
            ...(p.maxAutoIncreaseMinor !== undefined ? { maxAutoIncreaseMinor: p.maxAutoIncreaseMinor } : {}),
            ...(options?.judgmentPort?.() ? { judgmentPort: options.judgmentPort() } : {}),
          });
        },
      });

      // Purchase window lifecycle, owner replies & boot recovery
      ctx.registerRpc({
        method: 'payments.windows.open',
        riskClass: 'admin',
        description: 'Open an owner-approval purchase window after verifying spend cap',
        inputSchema: z.object({
          sessionId: z.string().min(1),
          profileId: z.string().min(1),
          merchantName: z.string().min(1),
          merchantDomain: z.string().min(1),
          summary: z.string().min(1),
          totalMinor: z.number().int().positive(),
          currency: z.string().default('USD'),
          ttlMs: z.number().int().positive().optional(),
        }),
        handler: async (p) => {
          assertCleanSession(p.sessionId);
          const currency = p.currency ?? 'USD';
          const cap = getStore().checkSpendCap(p.profileId, minorUnitsToMajor(p.totalMinor, currency));
          if (!cap.allowed) throw new Error(cap.reason);
          return getWindows().openWindow({ ...p, currency });
        },
      });
      ctx.registerRpc({
        method: 'payments.windows.list',
        riskClass: 'read',
        description: 'List purchase approval windows',
        inputSchema: z.object({ sessionId: z.string().optional() }).optional(),
        handler: async (p) => ({ windows: getWindows().listWindows(p?.sessionId) }),
      });
      ctx.registerRpc({
        method: 'payments.windows.approve',
        riskClass: 'admin',
        description: 'Owner-approve a pending purchase window',
        inputSchema: z.object({ windowId: z.string().min(1), note: z.string().optional() }),
        handler: async (p) => getWindows().approveWindow(p.windowId, p.note),
      });
      ctx.registerRpc({
        method: 'payments.windows.deny',
        riskClass: 'admin',
        description: 'Owner-deny a pending purchase window',
        inputSchema: z.object({ windowId: z.string().min(1), note: z.string().optional() }),
        handler: async (p) => getWindows().denyWindow(p.windowId, p.note),
      });
      ctx.registerRpc({
        method: 'payments.windows.cancel',
        riskClass: 'admin',
        description: 'Cancel a purchase window',
        inputSchema: z.object({ windowId: z.string().min(1), note: z.string().optional() }),
        handler: async (p) => getWindows().cancelWindow(p.windowId, p.note),
      });
      ctx.registerRpc({
        method: 'payments.windows.journal',
        riskClass: 'read',
        description: 'Inspect the append-only checkout phase journal for a purchase window',
        inputSchema: z.object({ windowId: z.string().min(1) }),
        handler: async (p) => ({ entries: getWindows().listJournal(p.windowId) }),
      });
      ctx.registerRpc({
        method: 'payments.windows.reply',
        riskClass: 'admin',
        description: 'Route an owner reply from a server-verified trusted transport into active purchase approval or security-code verification',
        inputSchema: z.object({
          replyText: z.string().min(1),
          windowId: z.string().optional(),
        }),
        handler: async (p) => {
          const transport = options?.resolveEntryTransport?.('payments.windows.reply') ?? 'remote-unpaired';
          return getWindows().offerOwnerReply({
            replyText: p.replyText,
            transport,
            ...(p.windowId ? { windowId: p.windowId } : {}),
          });
        },
      });
      ctx.registerRpc({
        method: 'payments.windows.recover',
        riskClass: 'admin',
        description: 'Run checkout crash-recovery sweep marking expired or interrupted checkouts safely',
        inputSchema: z.object({}).optional(),
        handler: async () => getWindows().runRecoverySweep(),
      });

      // Browser checkout autofill & final submit
      ctx.registerRpc({
        method: 'payments.checkout.fillCard',
        riskClass: 'admin',
        description: 'Fill isolated card material into an approved merchant checkout page (strict 4-refusal gate; never echoes card values)',
        inputSchema: z.object({
          windowId: z.string().min(1),
          sessionId: z.string().min(1),
          pageId: z.string().min(1),
          selectors: z.object({
            number: z.string().min(1),
            cardholderName: z.string().optional(),
            expMonth: z.string().optional(),
            expYear: z.string().optional(),
            expiry: z.string().optional(),
            securityCode: z.string().optional(),
            postalCode: z.string().optional(),
          }),
        }),
        handler: async (p) => {
          assertCleanSession(p.sessionId);
          const engine = options?.browserEngine?.();
          if (!engine) throw new Error('Browser module is not enabled; enable mod-browser to run browser checkout autofill.');
          const decision = getWindows().toApprovedDecision(p.windowId);
          if (!decision || !decision.active || decision.sessionId !== p.sessionId) {
            throw new Error(`Purchase window "${p.windowId}" is not actively approved for session "${p.sessionId}".`);
          }
          getWindows().transitionWindow(p.windowId, 'filling', `Filling payment fields on page ${p.pageId}`);
          const driver = new BrowserCheckoutDriver(engine, redactor, cardStore, options?.judgmentPort);
          let res;
          try {
            res = await driver.fillPaymentForm({
              decision,
              sessionId: p.sessionId,
              pageId: p.pageId,
              selectors: p.selectors,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'Card fill threw unexpectedly';
            getWindows().transitionWindow(p.windowId, 'approved', `Card fill error; reverted to approved: ${msg}`);
            throw err;
          }
          if (!res.ok) {
            // Revert window back to approved so operator/retry isn't stuck in `filling`
            getWindows().transitionWindow(p.windowId, 'approved', res.reason ?? 'Card fill failed; reverted to approved');
          } else {
            getWindows().recordJournal(p.windowId, p.sessionId, 'filled', `Filled: ${res.filled.join(', ')}`);
          }
          return res;
        },
      });
      ctx.registerRpc({
        method: 'payments.checkout.submit',
        riskClass: 'admin',
        description: 'Verify approved terms on page, submit final order, classify confirmation, and record purchase on confirmed outcome',
        inputSchema: z.object({
          windowId: z.string().min(1),
          sessionId: z.string().min(1),
          pageId: z.string().min(1),
          submitRef: z.string().min(1),
          requireLiveCardFilled: z.boolean().optional(),
        }),
        handler: async (p) => {
          assertCleanSession(p.sessionId);
          const engine = options?.browserEngine?.();
          if (!engine) throw new Error('Browser module is not enabled; enable mod-browser to submit browser checkouts.');
          const win = getWindows().getWindow(p.windowId);
          const decision = getWindows().toApprovedDecision(p.windowId);
          if (!win || !decision || !decision.active || decision.sessionId !== p.sessionId) {
            throw new Error(`Purchase window "${p.windowId}" is not actively approved for session "${p.sessionId}".`);
          }
          if (engine.cardFieldGuard() !== redactor) {
            const reason = 'Browser CardFieldGuard identity mismatch.';
            getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', reason);
            return { status: 'refused' as const, evaluatedBy: 'deterministic' as const, reason };
          }
          if (!engine.actRef) {
            const reason = 'Browser engine does not support interactive submit actions.';
            getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', reason);
            return { status: 'refused' as const, evaluatedBy: 'deterministic' as const, reason };
          }
          const driver = new BrowserCheckoutDriver(engine, redactor, cardStore, options?.judgmentPort);
          const preTerms = await driver.pageShowsApprovedTerms({ pageId: p.pageId, decision });
          if (!preTerms.ok) {
            getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', preTerms.reason);
            return { status: 'refused' as const, evaluatedBy: 'deterministic' as const, reason: preTerms.reason };
          }
          if ((p.requireLiveCardFilled ?? true) && !redactor.hasLiveMaterial(p.sessionId, p.pageId)) {
            const reason = 'Card material was not armed on this checkout page prior to submission.';
            getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', reason);
            return { status: 'refused' as const, evaluatedBy: 'deterministic' as const, reason };
          }
          getWindows().transitionWindow(p.windowId, 'submitted', `Submitting order via ref ${p.submitRef}`);
          const res = await driver.submitOrder({
            decision,
            sessionId: p.sessionId,
            pageId: p.pageId,
            submitRef: p.submitRef,
            ...(p.requireLiveCardFilled !== undefined ? { requireLiveCardFilled: p.requireLiveCardFilled } : {}),
          });
          if (res.status === 'refused') {
            getWindows().transitionWindow(p.windowId, 'approved', `Submit refused; reverted to approved: ${res.reason}`);
          } else if (res.status === 'confirmed') {
            redactor.disarm(p.sessionId, p.pageId);
            getWindows().transitionWindow(p.windowId, 'confirmed', res.reason);
            getStore().recordPurchase({
              profileId: win.profileId,
              merchant: win.merchantName,
              amountUsd: minorUnitsToMajor(win.totalMinor, win.currency),
              note: `Window ${win.id}: ${win.summary}`,
            });
          } else {
            getWindows().recordJournal(p.windowId, p.sessionId, `submit:${res.status}`, res.reason);
          }
          return res;
        },
      });
    },
    dispose() {
      options?.onReady?.(null);
      store = null;
      windows = null;
    },
  });
}

export * from './batteries.ts';
export * from './browser-checkout-driver.ts';
export * from './card-material.ts';
export * from './card-redaction.ts';
export * from './checkout-extraction.ts';
export * from './checkout-flow.ts';
export * from './checkout-repricing.ts';
export * from './fill-card.ts';
export * from './money.ts';
