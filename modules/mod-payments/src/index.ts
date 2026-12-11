import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';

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
    return { allowed: true, reason: `Within spend cap ($${profile.spendLimitUsd.toFixed(2)}) for card ending in ${profile.last4}` };
  }

  deleteProfile(id: string): boolean {
    return this.db.query('DELETE FROM mod_payment_profiles WHERE id = ?').run(id).changes > 0;
  }
}

export function createPaymentsModule(db: Database): GoodVibesModule {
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
        method: 'payments.deleteProfile',
        riskClass: 'admin',
        description: 'Delete a tokenized payment profile',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: getStore().deleteProfile(p.id) }),
      });
    },
  });
}
