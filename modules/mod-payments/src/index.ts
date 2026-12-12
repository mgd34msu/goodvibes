import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import { composedCheckoutVerificationBattery } from './batteries.ts';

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

export function createPaymentsModule(
  db: Database,
  options?: {
    readonly isSessionExposed?: ((sessionId: string) => boolean) | undefined;
    readonly hasAnyExposedSession?: (() => boolean) | undefined;
    readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
  },
): GoodVibesModule {
  let store: PaymentVaultStore | null = null;
  const getStore = (): PaymentVaultStore => {
    if (!store) store = new PaymentVaultStore(db);
    return store;
  };
  return defineModule({
    manifest: {
      id: 'mod-payments',
      name: 'Payment Containment',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Tokenized payment profiles with strict PAN/CVV exclusion and spend cap enforcement',
      capabilities: ['payments.registerProfile', 'payments.listProfiles', 'payments.checkSpendCap', 'payments.deleteProfile'],
    },
    setup(ctx) {
      getStore();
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
        description: 'Delete a tokenized payment profile',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: getStore().deleteProfile(p.id) }),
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
    },
  });
}

export * from './batteries.ts';
