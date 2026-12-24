import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule, unrefTimer } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { runSchemaMigrations } from '@goodvibes/kernel';
import { MOD_PAYMENTS_VAULT_MIGRATIONS } from './migrations.ts';
import type { UntrustedContentLedger } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import { composedCheckoutVerificationBattery, MOD_PAYMENTS_OWNED_TABLES } from './batteries.ts';
import { BrowserCheckoutDriver } from './browser-checkout-driver.ts';
import { CardMaterialStore, type CardSecretPort } from './card-material.ts';
import { CardMaterialRedactor, type CardFieldGuard } from './card-redaction.ts';
import { extractAndVerifyCheckout } from './checkout-extraction.ts';
import {
  assertAllowedApprovalTransport,
  assertAllowedCardEntryTransport,
  assertNoRawCardOrCvv,
  computeVerificationItemDigest,
  PurchaseWindowManager,
  sanitizePaymentLedgerText,
  type PaymentEntryTransport,
  type PurchaseWindowRecord,
} from './checkout-flow.ts';
import type { OrderAnswerTiming } from './order-answer.ts';
import { repriceCheckout } from './checkout-repricing.ts';
import { extractCanonicalHostname, registrableDomain, type CheckoutBrowserEngine } from './fill-card.ts';
import {
  convertMinorUnitsToUsd,
  formatMinorUnits,
  ISO_4217_CURRENCY_RE,
  normalizeCurrencyCode,
  parseMinorUnits,
  stripInvisibleFormatChars,
} from './money.ts';
import { evaluatePaymentTaintWithLedger, type PaymentIntentOrigin } from './taint-gate.ts';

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
  readonly currency?: string | undefined;
  readonly amountMinor?: number | undefined;
  readonly fxRateToUsd?: number | undefined;
  readonly note?: string | undefined;
  readonly createdAt: number;
  /** The purchase window the order belongs to. */
  readonly windowId?: string | undefined;
  /** The order was sent, but the shop's answer has not shown that it went through. It counts until the user removes it. */
  readonly unconfirmed?: boolean | undefined;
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
  constructor(
    private readonly db: Database,
    private readonly getExtraSecrets?: () => readonly string[],
    private readonly redactor?: CardFieldGuard,
  ) {
    runSchemaMigrations(this.db, 'mod-payments-vault', MOD_PAYMENTS_VAULT_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });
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
    if (this.redactor?.containsLiveMaterial(JSON.stringify({ label: input.label, brand: input.brand }))) {
      throw new Error('Refused payments.registerProfile: live card material detected in payment profile payload.');
    }
    const extra = this.getExtraSecrets?.();
    const scrub = (raw: string): string => {
      const base = redactLocalText(raw.trim(), extra);
      return this.redactor ? this.redactor.redact(base) : base;
    };
    const label = scrub(input.label);
    const brand = scrub(input.brand);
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

  setProfileExpiry(id: string, expMonth: number, expYear: number): void {
    this.db.query('UPDATE mod_payment_profiles SET exp_month = ?, exp_year = ? WHERE id = ?').run(expMonth, expYear, id);
  }

  getProfile(id: string): TokenizedPaymentProfile | null {
    const r = this.db.query<
      { id: string; label: string; brand: string; last4: string; exp_month: number; exp_year: number; spend_limit_usd: number; created_at: number },
      [string]
    >('SELECT * FROM mod_payment_profiles WHERE id = ?').get(id);
    if (!r) return null;
    return {
      id: r.id,
      label: r.label,
      brand: r.brand,
      last4: r.last4,
      expMonth: r.exp_month,
      expYear: r.exp_year,
      spendLimitUsd: r.spend_limit_usd,
      createdAt: r.created_at,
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

  private rawDailySpentUsd(profileId: string, now = new Date()): number {
    const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    return this.db.query<{ total: number | null }, [string, number]>(
      'SELECT SUM(amount_usd) AS total FROM mod_payment_ledger WHERE profile_id = ? AND created_at >= ?',
    ).get(profileId, dayStart)?.total ?? 0;
  }

  private static ceilUsdCents(amount: number): number {
    if (!Number.isFinite(amount) || amount <= 0) return 0;
    return Math.ceil(amount * 100 - 1e-9) / 100;
  }

  checkSpendCap(
    profileId: string,
    amountUsd: number,
    now = new Date(),
    options?: {
      readonly reservedUsd?: number | undefined;
      readonly currency?: string | undefined;
      readonly fxRateToUsd?: number | undefined;
    },
  ): { readonly allowed: boolean; readonly reason: string; readonly resolvedAmountUsd?: number | undefined } {
    const profile = this.listProfiles().find((p) => p.id === profileId);
    if (!profile) return { allowed: false, reason: `Unknown payment profile: ${redactLocalText(profileId, this.getExtraSecrets?.())}` };
    const nowYear = now.getUTCFullYear();
    const nowMonth = now.getUTCMonth() + 1;
    if (profile.expYear < nowYear || (profile.expYear === nowYear && profile.expMonth < nowMonth)) {
      return { allowed: false, reason: `Card ending in ${profile.last4} is expired (${profile.expMonth}/${profile.expYear})` };
    }
    let currency: string;
    try {
      currency = normalizeCurrencyCode(options?.currency);
    } catch {
      return {
        allowed: false,
        reason: 'Invalid currency code: expected a 3-letter ISO-4217 code (e.g. USD, EUR, JPY).',
      };
    }
    let effectiveUsd = amountUsd;
    if (currency !== 'USD') {
      const minor = parseMinorUnits(amountUsd, currency);
      const converted = minor !== null ? convertMinorUnitsToUsd(minor, currency, options?.fxRateToUsd) : null;
      if (converted === null) {
        return {
          allowed: false,
          reason: `Unsupported non-USD currency "${currency}" without an operator-configured fxRatesToUsd rate (caller fxRateToUsd overrides are not permitted) — refusing to compare raw ${currency} against USD spend cap.`,
        };
      }
      effectiveUsd = converted;
    }
    if (effectiveUsd <= 0 || !Number.isFinite(effectiveUsd)) {
      return { allowed: false, reason: 'Invalid transaction amount' };
    }
    if (effectiveUsd > profile.spendLimitUsd + 1e-9) {
      return { allowed: false, reason: `Amount $${PaymentVaultStore.ceilUsdCents(effectiveUsd).toFixed(2)} exceeds profile spend cap $${profile.spendLimitUsd.toFixed(2)}`, resolvedAmountUsd: effectiveUsd };
    }
    const rawDaily = this.rawDailySpentUsd(profileId, now);
    const reserved = Math.max(0, options?.reservedUsd ?? 0);
    const projectedRaw = rawDaily + reserved + effectiveUsd;
    const projectedDaily = PaymentVaultStore.ceilUsdCents(projectedRaw);
    if (projectedRaw > profile.spendLimitUsd + 1e-9) {
      return {
        allowed: false,
        reason: `Cumulative daily spend ($${projectedDaily.toFixed(2)}, including $${PaymentVaultStore.ceilUsdCents(reserved).toFixed(2)} reserved by open windows) exceeds profile cap $${profile.spendLimitUsd.toFixed(2)}`,
        resolvedAmountUsd: effectiveUsd,
      };
    }
    return {
      allowed: true,
      reason: `Within spend cap ($${profile.spendLimitUsd.toFixed(2)}) for card ending in ${profile.last4}`,
      resolvedAmountUsd: effectiveUsd,
    };
  }

  recordPurchase(input: {
    readonly profileId: string;
    readonly merchant: string;
    readonly amountUsd: number;
    readonly currency?: string | undefined;
    readonly amountMinor?: number | undefined;
    readonly fxRateToUsd?: number | undefined;
    readonly note?: string | undefined;
    readonly now?: Date | undefined;
    readonly preReserved?: boolean | undefined;
    readonly reservedUsd?: number | undefined;
    readonly windowId?: string | undefined;
    readonly unconfirmed?: boolean | undefined;
  }): PurchaseLedgerEntry {
    const currency = normalizeCurrencyCode(input.currency);
    if (currency !== 'USD' && (typeof input.fxRateToUsd !== 'number' || !Number.isFinite(input.fxRateToUsd) || input.fxRateToUsd <= 0)) {
      throw new Error(`Refused to record non-USD (${currency}) purchase in USD ledger without an explicit verified fxRateToUsd.`);
    }
    if (currency !== 'USD' && input.amountMinor !== undefined && input.fxRateToUsd !== undefined) {
      const expectedUsd = convertMinorUnitsToUsd(input.amountMinor, currency, input.fxRateToUsd);
      if (expectedUsd === null || Math.abs(input.amountUsd - expectedUsd) > 0.01 + 1e-9) {
        throw new Error(
          `Refused to record non-USD (${currency}) purchase: amountUsd ($${input.amountUsd.toFixed(2)}) does not match converted amountMinor (${input.amountMinor} @ fxRateToUsd=${input.fxRateToUsd}${expectedUsd !== null ? ` => $${expectedUsd.toFixed(2)}` : ''}).`,
        );
      }
    }
    if (!input.preReserved) {
      const check = this.checkSpendCap(input.profileId, input.amountUsd, input.now, {
        reservedUsd: input.reservedUsd,
      });
      if (!check.allowed) throw new Error(check.reason);
    }
    assertNoRawCardOrCvv(input.merchant, 'merchant');
    if (input.note) assertNoRawCardOrCvv(input.note, 'note');
    if (!input.preReserved && this.redactor?.containsLiveMaterial(JSON.stringify({ merchant: input.merchant, note: input.note }))) {
      throw new Error('Refused recordPurchase: live card material detected in purchase payload.');
    }
    const id = `pur_${randomUUID().slice(0, 10)}`;
    const extra = this.getExtraSecrets?.();
    const scrub = (raw: string): string => {
      const base = redactLocalText(raw.trim(), extra);
      return this.redactor ? this.redactor.redact(base) : base;
    };
    const merchant = scrub(input.merchant);
    const note = input.note ? scrub(input.note) : undefined;
    const createdAt = (input.now ?? new Date()).getTime();
    this.db.query(
      'INSERT INTO mod_payment_ledger (id, profile_id, merchant, amount_usd, currency, amount_minor, fx_rate_to_usd, note, created_at, window_id, unconfirmed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      id,
      input.profileId,
      merchant,
      input.amountUsd,
      currency,
      input.amountMinor ?? null,
      input.fxRateToUsd ?? null,
      note ?? null,
      createdAt,
      input.windowId ?? null,
      input.unconfirmed ? 1 : 0,
    );
    return {
      id,
      profileId: input.profileId,
      merchant,
      amountUsd: input.amountUsd,
      currency,
      ...(input.amountMinor !== undefined ? { amountMinor: input.amountMinor } : {}),
      ...(input.fxRateToUsd !== undefined ? { fxRateToUsd: input.fxRateToUsd } : {}),
      ...(note ? { note } : {}),
      createdAt,
      ...(input.windowId ? { windowId: input.windowId } : {}),
      ...(input.unconfirmed ? { unconfirmed: true } : {}),
    };
  }

  /** Counts the order of a purchase window: unconfirmed when it is sent, confirmed once the shop's answer shows it. */
  countWindowOrder(win: PurchaseWindowRecord, unconfirmed: boolean): void {
    const counted = this.db.query('UPDATE mod_payment_ledger SET unconfirmed = ? WHERE window_id = ?')
      .run(unconfirmed ? 1 : 0, win.id).changes > 0;
    if (counted) return;
    const extra = this.getExtraSecrets?.();
    this.recordPurchase({
      profileId: win.profileId,
      merchant: sanitizePaymentLedgerText(win.merchantName, extra) || sanitizePaymentLedgerText(win.merchantDomain, extra) || 'merchant',
      amountUsd: win.amountUsd,
      currency: win.currency,
      amountMinor: win.totalMinor,
      ...(win.fxRateToUsd !== undefined ? { fxRateToUsd: win.fxRateToUsd } : {}),
      note: sanitizePaymentLedgerText(`Window ${win.id}: ${win.summary}`, extra),
      preReserved: true,
      windowId: win.id,
      unconfirmed,
    });
  }

  countsWindowOrder(windowId: string): boolean {
    return this.db.query('SELECT 1 FROM mod_payment_ledger WHERE window_id = ?').get(windowId) !== null;
  }

  getPurchase(id: string): Pick<PurchaseLedgerEntry, 'id' | 'windowId' | 'unconfirmed'> | null {
    const row = this.db.query<{ window_id: string | null; unconfirmed: number }, [string]>(
      'SELECT window_id, unconfirmed FROM mod_payment_ledger WHERE id = ?',
    ).get(id);
    return row ? { id, ...(row.window_id ? { windowId: row.window_id } : {}), unconfirmed: row.unconfirmed === 1 } : null;
  }

  /** The unconfirmed orders by their purchase window. */
  unconfirmedOrders(): Map<string, string> {
    return new Map(this.db.query<{ id: string; window_id: string }, []>(
      'SELECT id, window_id FROM mod_payment_ledger WHERE window_id IS NOT NULL AND unconfirmed = 1',
    ).all().map((row) => [row.window_id, row.id]));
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
      { id: string; profile_id: string; merchant: string; amount_usd: number; currency: string | null; amount_minor: number | null; fx_rate_to_usd: number | null; note: string | null; created_at: number; window_id: string | null; unconfirmed: number },
      [string]
    >('SELECT * FROM mod_payment_ledger WHERE profile_id = ? ORDER BY created_at DESC LIMIT 25').all(profileId).map((r) => ({
      id: r.id,
      profileId: r.profile_id,
      merchant: r.merchant,
      amountUsd: r.amount_usd,
      ...(r.currency ? { currency: r.currency } : {}),
      ...(r.amount_minor !== null ? { amountMinor: r.amount_minor } : {}),
      ...(r.fx_rate_to_usd !== null ? { fxRateToUsd: r.fx_rate_to_usd } : {}),
      ...(r.note ? { note: r.note } : {}),
      createdAt: r.created_at,
      ...(r.window_id ? { windowId: r.window_id } : {}),
      ...(r.unconfirmed ? { unconfirmed: true } : {}),
    }));
    return {
      dailySpentUsd: PaymentVaultStore.ceilUsdCents(daily),
      monthlySpentUsd: PaymentVaultStore.ceilUsdCents(monthly),
      recent,
    };
  }

  addAddress(addr: Omit<ShippingAddressRecord, 'id'>): ShippingAddressRecord {
    const extra = this.getExtraSecrets?.();
    if (
      this.redactor?.containsLiveMaterial(
        JSON.stringify({
          label: addr.label,
          recipient: addr.recipient,
          street: addr.street,
          city: addr.city,
          region: addr.region,
          postalCode: addr.postalCode,
          country: addr.country,
        }),
      )
    ) {
      throw new Error('Refused payments.addresses.add: live card material detected in shipping address payload.');
    }
    const cleanField = (val: string, fieldName: string): string => {
      assertNoRawCardOrCvv(val, `shipping address ${fieldName}`);
      const base = redactLocalText(val.trim(), extra);
      return this.redactor ? this.redactor.redact(base) : base;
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

  getAddress(id: string): ShippingAddressRecord | null {
    const r = this.db.query<
      { id: string; label: string; recipient: string; street: string; city: string; region: string; postal_code: string; country: string },
      [string]
    >('SELECT * FROM mod_shipping_addresses WHERE id = ?').get(id);
    if (!r) return null;
    return {
      id: r.id, label: r.label, recipient: r.recipient, street: r.street,
      city: r.city, region: r.region, postalCode: r.postal_code, country: r.country,
    };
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
    if (!Number.isFinite(rule.maxAmountUsd) || rule.maxAmountUsd <= 0) {
      throw new Error('Standing rule maxAmountUsd must be a positive finite number');
    }
    const exists = this.db.query<{ id: string }, [string]>('SELECT id FROM mod_payment_profiles WHERE id = ?').get(rule.profileId);
    if (!exists) {
      throw new Error(`Unknown payment profile: ${rule.profileId}`);
    }
    assertNoRawCardOrCvv(rule.merchantPattern, 'standing rule merchantPattern');
    if (this.redactor?.containsLiveMaterial(rule.merchantPattern)) {
      throw new Error('Refused payments.standing.add: live card material detected in standing rule payload.');
    }
    const basePattern = redactLocalText(rule.merchantPattern.trim(), this.getExtraSecrets?.());
    const merchantPattern = (this.redactor ? this.redactor.redact(basePattern) : basePattern).toLowerCase();
    if (!merchantPattern) throw new Error('Standing rule merchantPattern cannot be empty');
    const domainPart = merchantPattern.startsWith('*.') ? merchantPattern.slice(2) : merchantPattern;
    const validDomainRe = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;
    if (!domainPart || !validDomainRe.test(domainPart) || !registrableDomain(domainPart)) {
      throw new Error(
        `Invalid standing rule merchantPattern "${rule.merchantPattern}": must be a valid domain or "*.<registrable-domain>" (bare wildcards and public suffixes are refused).`,
      );
    }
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

  /**
   * Match an operator-configured standing merchant rule for `(merchantDomain, profileId, amountUsd)`.
   * Matches strictly by verified domain/registrable domain (never caller-supplied merchantName)
   * and enforces `amountUsd <= rule.maxAmountUsd`.
   */
  matchStandingRule(
    merchantDomain: string,
    _merchantName: string,
    profileId: string,
    amountUsd: number,
  ): StandingMerchantRule | null {
    if (!Number.isFinite(amountUsd) || amountUsd <= 0) return null;
    const host = extractCanonicalHostname(merchantDomain);
    if (!host) return null;
    const reg = registrableDomain(host);
    if (!reg) return null;
    for (const rule of this.listStandingRules()) {
      if (rule.profileId !== profileId) continue;
      if (!Number.isFinite(rule.maxAmountUsd) || rule.maxAmountUsd <= 0 || amountUsd > rule.maxAmountUsd) continue;
      const pat = rule.merchantPattern.trim().toLowerCase().replace(/\.$/, '');
      if (!pat) continue;
      if (pat.startsWith('*.')) {
        const suffix = pat.slice(2);
        const sufReg = registrableDomain(suffix);
        if (!sufReg) continue;
        if (host === suffix || host.endsWith(`.${suffix}`)) return rule;
      } else {
        const patReg = registrableDomain(pat);
        if (!patReg) continue;
        if (host === pat) return rule;
      }
    }
    return null;
  }

  deleteProfile(id: string): boolean {
    this.db.query('DELETE FROM mod_standing_merchants WHERE profile_id = ?').run(id);
    return this.db.query('DELETE FROM mod_payment_profiles WHERE id = ?').run(id).changes > 0;
  }
}

const UNCONFIRMED_ORDER_NOTE =
  'The order counts toward the limit as not confirmed. Don\'t send it again. Find out whether it went through, for example from the shop\'s mail; if it didn\'t, the user can remove it under Personal, Payments.';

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
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
    readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
    readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
    readonly taintLedger?: UntrustedContentLedger | undefined;
    readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
    readonly cardSecrets?: CardSecretPort | undefined;
    readonly redactor?: CardMaterialRedactor | undefined;
    readonly browserEngine?: (() => CheckoutBrowserEngine | undefined) | undefined;
    readonly resolveEntryTransport?: ((method: string) => PaymentEntryTransport) | undefined;
    readonly fxRatesToUsd?: Readonly<Record<string, number>> | undefined;
    readonly requireCheckoutVerification?: boolean | undefined;
    readonly getExtraSecrets?: (() => readonly string[]) | undefined;
    readonly onReady?: ((handle: PaymentsRuntimeHandle | null) => void) | undefined;
    readonly orderAnswerTiming?: OrderAnswerTiming | undefined;
  },
): GoodVibesModule {
  let store: PaymentVaultStore | null = null;
  let windows: PurchaseWindowManager | null = null;
  let unregisterStoredSecrets: (() => void) | null = null;
  const redactor = options?.redactor ?? new CardMaterialRedactor();
  const cardStore = new CardMaterialStore(options?.cardSecrets);

  const getStore = (): PaymentVaultStore => {
    if (!store) store = new PaymentVaultStore(db, options?.getExtraSecrets, redactor);
    return store;
  };
  const getWindows = (): PurchaseWindowManager => {
    if (!windows) windows = new PurchaseWindowManager(db, cardStore, options?.judgmentPort, redactor, options?.getExtraSecrets);
    return windows;
  };

  // Strictly resolve FX rates from operator-configured table only; never trust caller-supplied overrides.
  const resolveFxRate = (currency: string): number | undefined => {
    const code = currency.trim().toUpperCase();
    const rate = options?.fxRatesToUsd?.[code];
    return typeof rate === 'number' && Number.isFinite(rate) && rate > 0 ? rate : undefined;
  };

  // Per-window and per-(session, page) in-flight locks to serialize fillCard vs submit and block half-filled checkouts.
  const MAX_PARTIAL_FILL_LOCKS = 512;
  const inFlightFillWindows = new Set<string>();
  const inFlightFillPages = new Set<string>();
  const inFlightSubmitWindows = new Set<string>();
  const inFlightSubmitPages = new Set<string>();
  const partialFillFailedWindows = new Set<string>();
  const partialFillFailedPages = new Set<string>();
  const partialFillPagesByWindow = new Map<string, Set<string>>();
  const checkoutPageKey = (sessionId: string, pageId: string): string => `${sessionId}\0${pageId}`;
  const isTerminalWindowState = (state: string): boolean =>
    state === 'confirmed'
    || state === 'denied'
    || state === 'cancelled'
    || state === 'expired'
    || state === 'aborted_on_boot';

  const pruneStalePartialFillLocks = (): void => {
    const now = Date.now();
    const mgr = windows;
    if (mgr) {
      for (const wid of [...partialFillFailedWindows]) {
        const w = mgr.getWindow(wid);
        if (!w || isTerminalWindowState(w.state) || w.expiresAt <= now) {
          partialFillFailedWindows.delete(wid);
          partialFillPagesByWindow.delete(wid);
        }
      }
    }
    const eng = options?.browserEngine?.();
    if (eng) {
      for (const pk of [...partialFillFailedPages]) {
        const sepIdx = pk.indexOf('\0');
        const pid = sepIdx >= 0 ? pk.slice(sepIdx + 1) : '';
        if (!pid || eng.getPageUrl(pid) === undefined) {
          partialFillFailedPages.delete(pk);
          for (const [wid, pks] of partialFillPagesByWindow.entries()) {
            pks.delete(pk);
            if (pks.size === 0) partialFillPagesByWindow.delete(wid);
          }
        }
      }
    }
  };

  const markPartialFillFailed = (windowId: string, pageKey: string): void => {
    pruneStalePartialFillLocks();
    if (!partialFillFailedWindows.has(windowId) && partialFillFailedWindows.size >= MAX_PARTIAL_FILL_LOCKS) {
      const oldest = partialFillFailedWindows.values().next().value;
      if (oldest !== undefined) {
        partialFillFailedWindows.delete(oldest);
        partialFillPagesByWindow.delete(oldest);
      }
    }
    if (!partialFillFailedPages.has(pageKey) && partialFillFailedPages.size >= MAX_PARTIAL_FILL_LOCKS) {
      const oldest = partialFillFailedPages.values().next().value;
      if (oldest !== undefined) partialFillFailedPages.delete(oldest);
    }
    partialFillFailedWindows.add(windowId);
    partialFillFailedPages.add(pageKey);
    const set = partialFillPagesByWindow.get(windowId) ?? new Set<string>();
    set.add(pageKey);
    partialFillPagesByWindow.set(windowId, set);
  };

  const clearPartialFillLocksForWindow = (windowId: string): void => {
    partialFillFailedWindows.delete(windowId);
    const linkedPages = partialFillPagesByWindow.get(windowId);
    partialFillPagesByWindow.delete(windowId);
    if (linkedPages) {
      const eng = options?.browserEngine?.();
      for (const pk of linkedPages) {
        const sepIdx = pk.indexOf('\0');
        const pid = sepIdx >= 0 ? pk.slice(sepIdx + 1) : '';
        // Only drop page-level lockout on window cancel/deny if the page is already closed;
        // if the page is still open with partially filled DOM inputs, keep the page locked until
        // a clean fillCard succeeds or the page closes.
        if (!eng || !pid || eng.getPageUrl(pid) === undefined) {
          partialFillFailedPages.delete(pk);
        }
      }
    }
    pruneStalePartialFillLocks();
  };

  const clearPartialFillLocksOnCleanFill = (windowId: string, pageKey: string): void => {
    partialFillFailedWindows.delete(windowId);
    partialFillFailedPages.delete(pageKey);
    const linked = partialFillPagesByWindow.get(windowId);
    if (linked) {
      linked.delete(pageKey);
      if (linked.size === 0) partialFillPagesByWindow.delete(windowId);
    }
    pruneStalePartialFillLocks();
  };

  return defineModule({
    manifest: {
      id: 'mod-payments',
      name: 'Payment Containment',
      version: '4.3.0',
      kind: 'tool-pack',
      description: 'Tokenized payment profiles, isolated encrypted card autofill, zero-tolerance checkout extraction/repricing, purchase windows, and boot recovery',
      capabilities: [
        'payments.registerProfile',
        'payments.listProfiles',
        'payments.checkSpendCap',
        'payments.recordPurchase',
        'payments.budgetStatus',
        'payments.removePurchase',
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
      ctx.getStorageNamespace?.()?.registerOwnedTables(MOD_PAYMENTS_OWNED_TABLES);
      const currencyCodeSchema = z.string()
        .transform((s) => stripInvisibleFormatChars(s).trim().toUpperCase())
        .refine((s) => ISO_4217_CURRENCY_RE.test(s), { message: 'Invalid currency code: expected a 3-letter ISO-4217 code (e.g. USD, EUR, JPY).' });
      const hasSessionsTable = (): boolean => {
        try {
          const row = db.query<{ name: string }, []>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions'",
          ).get();
          return row !== null;
        } catch {
          return false;
        }
      };
      const isVerifiedSession = (sessionId: string): boolean => {
        if (options?.isKnownSession) {
          return Boolean(options.isKnownSession(sessionId));
        }
        if (hasSessionsTable()) {
          try {
            const row = db.query<{ status: string }, [string]>(
              'SELECT status FROM sessions WHERE id = ?',
            ).get(sessionId);
            return row !== null && row.status !== 'closed';
          } catch {
            return false;
          }
        }
        return false;
      };
      const assertOwnerSession = (method: string, sessionId?: string): string | undefined => {
        if (sessionId !== undefined && sessionId.trim().length === 0) {
          throw new Error(`Refused ${method}: sessionId cannot be empty or whitespace-only.`);
        }
        const normalized = sessionId?.trim();
        const callerSessionId = options?.resolveCallerSessionId?.()?.trim() || undefined;
        if (callerSessionId !== undefined && normalized !== undefined && normalized !== callerSessionId) {
          throw new Error(`Refused ${method}: sessionId "${normalized}" does not match caller session "${callerSessionId}".`);
        }
        const effectiveSessionId = normalized ?? callerSessionId;
        if (options?.isNonOwnerSession?.(effectiveSessionId ?? '')) {
          throw new Error(
            `Refused ${method}: non-owner / peer-exposed session${effectiveSessionId ? ` "${effectiveSessionId}"` : ''} cannot execute payment operations.`,
          );
        }
        return effectiveSessionId;
      };
      const assertVerifiedSession = (method: string, sessionId: string, checkActiveExposure: boolean): void => {
        const hasSessionVerifier = options?.isKnownSession !== undefined || hasSessionsTable();
        if (checkActiveExposure && options?.hasAnyExposedSession?.() && !isVerifiedSession(sessionId)) {
          throw new Error(`Refused ${method}: unverified sessionId "${sessionId}" cannot bypass active untrusted exposure.`);
        }
        if (hasSessionVerifier && !isVerifiedSession(sessionId)) {
          throw new Error(`Refused ${method}: unknown or closed sessionId "${sessionId}".`);
        }
      };
      const s = getStore();
      const w = getWindows();
      w.runRecoverySweep();
      unregisterStoredSecrets = redactor.registerStoredSecretProvider(() =>
        cardStore.collectRedactionValues(s.listProfiles().map((p) => p.id)),
      );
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
        riskClass: 'admin',
        description: 'List tokenized payment profiles, each with whether its card is stored and whether a CVV is held for its next purchase',
        inputSchema: z.object({}).optional(),
        handler: async () => ({
          profiles: getStore().listProfiles().map((profile) => {
            const { hasStoredCard, hasEphemeralSecurityCode } = cardStore.summarize(profile.id);
            return { ...profile, hasStoredCard, hasEphemeralSecurityCode };
          }),
        }),
      });
      ctx.registerRpc({
        method: 'payments.checkSpendCap',
        riskClass: 'admin',
        description: 'Verify whether a purchase amount is within a profile spend cap',
        inputSchema: z.object({
          profileId: z.string().min(1),
          amountUsd: z.number().positive(),
          currency: currencyCodeSchema.optional(),
        }),
        handler: async (p) => {
          const currency = normalizeCurrencyCode(p.currency);
          return getStore().checkSpendCap(p.profileId, p.amountUsd, new Date(), {
            reservedUsd: getWindows().reservedUsdForProfile(p.profileId),
            currency,
            fxRateToUsd: resolveFxRate(currency),
          });
        },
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
          sessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => {
          const sessionId = assertOwnerSession('payments.recordPurchase', p.sessionId);
          if (redactor.containsLiveMaterial(JSON.stringify({ merchant: p.merchant, note: p.note }), sessionId)) {
            throw new Error('Refused payments.recordPurchase: live card material detected in purchase payload.');
          }
          const sessionExposed = Boolean(
            sessionId && (
              options?.isSessionExposed?.(sessionId)
              || options?.taintLedger?.hasSources(sessionId)
              || options?.taintLedger?.isIncomplete(sessionId)
            ),
          );
          if (sessionId && sessionExposed) {
            throw new Error(`Refused autonomous purchase for exposed session "${sessionId}" — clear untrusted exposure or confirm directly outside the exposed turn.`);
          }
          if (sessionId) {
            assertVerifiedSession('payments.recordPurchase', sessionId, true);
          } else if (options?.hasAnyExposedSession?.()) {
            throw new Error('Refused purchase without sessionId while an active session has untrusted exposure — specify a clean sessionId or clear exposure first.');
          }
          return getStore().recordPurchase({
            ...p,
            reservedUsd: getWindows().reservedUsdForProfile(p.profileId),
          });
        },
      });
      ctx.registerRpc({
        method: 'payments.budgetStatus',
        riskClass: 'admin',
        description: 'Get cumulative daily/monthly spend and recent purchases for a tokenized profile',
        inputSchema: z.object({ profileId: z.string().min(1) }),
        handler: async (p) => getStore().budgetStatus(p.profileId),
      });
      ctx.registerRpc({
        method: 'payments.removePurchase',
        riskClass: 'admin',
        description: 'Remove a purchase that was not confirmed and turned out not to have been placed, so it no longer counts toward the limit',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          assertAllowedApprovalTransport(options?.resolveEntryTransport?.('payments.removePurchase') ?? 'remote-unpaired');
          const purchase = getStore().getPurchase(p.id);
          if (!purchase) throw new Error('This purchase no longer exists.');
          if (!purchase.unconfirmed || !purchase.windowId) throw new Error('This purchase is confirmed, so it stays in the count.');
          if (inFlightSubmitWindows.has(purchase.windowId)) throw new Error('The order is being sent right now. Try again in a moment.');
          const { windowId } = purchase;
          db.transaction(() => {
            getWindows().dropUnconfirmedOrder(windowId);
            if (getWindows().getWindow(windowId)?.state === 'submitted') {
              getWindows().claimTransition(windowId, ['submitted'], 'cancelled', 'Removed: the order was not placed');
            }
          })();
          return { removed: true };
        },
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
        riskClass: 'admin',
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
        riskClass: 'admin',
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
          getWindows().cancelProfileWindows(p.id);
          pruneStalePartialFillLocks();
          cardStore.deleteCardMaterial(p.id);
          return { deleted: getStore().deleteProfile(p.id) };
        },
      });
      const verifyCheckoutSchema = z.object({
        sessionId: z.string().trim().min(1),
        requestedStore: z.string().trim().min(1).refine((s) => stripInvisibleFormatChars(s).trim().length > 0, 'Must contain visible characters'),
        domain: z.string().trim().min(1).refine((s) => stripInvisibleFormatChars(s).trim().length > 0, 'Must contain visible characters'),
        merchantName: z.string().trim().min(1).refine((s) => stripInvisibleFormatChars(s).trim().length > 0, 'Must contain visible characters'),
        requestedItem: z.string().trim().min(1).refine((s) => stripInvisibleFormatChars(s).trim().length > 0, 'Must contain visible characters'),
        requestedQuantity: z.number().int().positive(),
        item: z.string().trim().min(1).refine((s) => stripInvisibleFormatChars(s).trim().length > 0, 'Must contain visible characters'),
        quantity: z.number().int().positive(),
        unitPrice: z.string().trim().min(1),
        total: z.string().trim().min(1),
        terms: z.string(),
        shippingName: z.string().optional(),
        shippingCost: z.string().optional(),
        shippingAddressId: z.string().trim().min(1).optional(),
        currency: currencyCodeSchema.optional(),
      });
      const handleVerifyCheckout = async (p: z.infer<typeof verifyCheckoutSchema>, methodName = 'payments.verifyCheckout') => {
        const sessionId = assertOwnerSession(methodName, p.sessionId)!;
        assertVerifiedSession(methodName, sessionId, false);
        assertNoRawCardOrCvv(p.requestedStore, 'requestedStore');
        assertNoRawCardOrCvv(p.domain, 'domain');
        assertNoRawCardOrCvv(p.merchantName, 'merchantName');
        assertNoRawCardOrCvv(p.requestedItem, 'requestedItem');
        assertNoRawCardOrCvv(p.item, 'item');
        assertNoRawCardOrCvv(p.unitPrice, 'unitPrice');
        assertNoRawCardOrCvv(p.total, 'total');
        assertNoRawCardOrCvv(p.terms, 'terms');
        if (p.shippingName !== undefined) assertNoRawCardOrCvv(p.shippingName, 'shippingName');
        if (p.shippingCost !== undefined) assertNoRawCardOrCvv(p.shippingCost, 'shippingCost');
        const rawInputs = {
          requestedStore: p.requestedStore,
          domain: p.domain,
          merchantName: p.merchantName,
          requestedItem: p.requestedItem,
          item: p.item,
          unitPrice: p.unitPrice,
          total: p.total,
          terms: p.terms,
          ...(p.shippingName !== undefined ? { shippingName: p.shippingName } : {}),
          ...(p.shippingCost !== undefined ? { shippingCost: p.shippingCost } : {}),
        };
        if (redactor.containsLiveMaterial(JSON.stringify(rawInputs), sessionId)) {
          throw new Error(`Refused ${methodName}: live card material detected in verification payload.`);
        }
        const shippingAddr = p.shippingAddressId ? getStore().getAddress(p.shippingAddressId) : null;
        if (p.shippingAddressId && !shippingAddr) {
          throw new Error(`Unknown shipping address: ${p.shippingAddressId}`);
        }
        const currency = normalizeCurrencyCode(p.currency);
        const parsedTotalMinor = parseMinorUnits(p.total, currency);
        const scrub = (raw: string): string => redactor.redact(redactLocalText(raw, options?.getExtraSecrets?.()), sessionId);
        const safeState = {
          requestedStore: scrub(p.requestedStore),
          domain: scrub(p.domain),
          merchantName: scrub(p.merchantName),
          requestedItem: scrub(p.requestedItem),
          requestedQuantity: p.requestedQuantity,
          item: scrub(p.item),
          quantity: p.quantity,
          unitPrice: scrub(p.unitPrice),
          total: scrub(p.total),
          terms: scrub(p.terms),
          preference: scrub(shippingAddr ? `${shippingAddr.label} (${shippingAddr.city}, ${shippingAddr.postalCode})` : 'standard'),
          shippingOption: { name: scrub(p.shippingName ?? 'Standard'), cost: scrub(p.shippingCost ?? '$0.00'), eta: 'standard' },
          label: `${scrub(p.item)} — ${scrub(p.total)}`,
        };
        const serializedState = JSON.stringify(safeState);
        if (redactor.containsLiveMaterial(serializedState, p.sessionId)) {
          throw new Error(`Refused ${methodName}: live card material detected in verification payload.`);
        }
        const port = options?.judgmentPort?.();
        if (!port) {
          return { evaluatedBy: 'classic' as const, approved: false as const, reason: 'No System One port configured; owner confirmation required.' };
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error('Checkout verification timed out')), 15_000);
        unrefTimer(timer);
        try {
          const run = await composedCheckoutVerificationBattery.run(port, safeState, {
            site: 'mod-payments.verify-checkout',
            signal: controller.signal,
          });
          const r = run.readings;
          const notPassed = [
            r.merchant.trusted_match.outcome === 'act' && r.merchant.trusted_match.verdict === 'yes' ? '' : 'the shop is the one asked for',
            r.cartLine.matches_request.outcome === 'act' && r.cartLine.matches_request.verdict === 'yes' ? '' : 'the item and quantity are what was asked for',
            r.terms.acceptable_terms.outcome === 'act' && r.terms.acceptable_terms.verdict === 'yes' ? '' : 'the terms are ordinary ones',
            r.recurring.is_recurring.outcome === 'act' && r.recurring.is_recurring.verdict === 'no' ? '' : 'it is charged once only',
            r.shipping.matches_preference.outcome === 'act' && r.shipping.matches_preference.verdict === 'yes' ? '' : 'the shipping is ordinary or as asked for',
          ].filter(Boolean);
          const approved = notPassed.length === 0;
          run.recordAction(approved ? 'checkout:verified' : 'checkout:ask-owner');
          const verification = getWindows().recordVerification({
            sessionId: p.sessionId,
            merchantDomain: safeState.domain,
            merchantName: safeState.merchantName,
            totalMinor: parsedTotalMinor,
            currency,
            item: safeState.item,
            quantity: p.quantity,
            approved,
            ...(shippingAddr ? { shippingAddressId: shippingAddr.id } : {}),
          });
          return { evaluatedBy: 'system-one' as const, approved, verificationId: verification.id, notPassed, readings: r };
        } finally {
          clearTimeout(timer);
        }
      };
      ctx.registerRpc({
        method: 'payments.verifyCheckout',
        riskClass: 'admin',
        description: 'Run single-request fused System One pre-checkout verification (merchant, cart, terms, recurring, shipping; never accepts raw PAN/CVV)',
        inputSchema: verifyCheckoutSchema,
        handler: async (p) => handleVerifyCheckout(p),
      });

      // Isolated encrypted card material RPCs (never stored in SQLite, never echoed; transport derived server-side)
      ctx.registerRpc({
        method: 'payments.card.set',
        riskClass: 'admin',
        description: 'Store isolated encrypted card material for a registered payment profile (server-verified local/paired transport only; returns last4 summary only). A security code given with it is held in memory for the next purchase only.',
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
          const digits = p.number.replace(/[\s-]/g, '');
          if (!/^\d{12,19}$/.test(digits)) {
            throw new Error('Card number must contain 12 to 19 digits.');
          }
          if (digits.slice(-4) !== profile.last4) {
            throw new Error(`Card number last4 ("${digits.slice(-4)}") does not match registered profile last4 ("${profile.last4}").`);
          }
          const stored = cardStore.setCardMaterial(p.profileId, {
            number: p.number,
            cardholderName: p.cardholderName,
            expMonth: p.expMonth,
            expYear: p.expYear,
            ...(p.postalCode ? { postalCode: p.postalCode } : {}),
            ...(p.securityCode ? { securityCode: p.securityCode } : {}),
          });
          // The date typed with the card is the card's own, also when the profile was registered with another one
          getStore().setProfileExpiry(p.profileId, p.expMonth, p.expYear);
          return stored;
        },
      });
      ctx.registerRpc({
        method: 'payments.card.status',
        riskClass: 'admin',
        description: 'Inspect non-secret card storage status (last4/expiry presence only)',
        inputSchema: z.object({ profileId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const sessionId = assertOwnerSession('payments.card.status', p.sessionId);
          return cardStore.summarize(p.profileId, sessionId);
        },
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
        description: 'Supply an ephemeral in-memory CVV/CVC for an active checkout session, or without a sessionId for the next purchase with a stored card (server-verified local/paired transport only)',
        inputSchema: z.object({
          sessionId: z.string().trim().min(1).optional(),
          profileId: z.string().min(1),
          securityCode: z.string().regex(/^\d{3,4}$/),
          ttlMs: z.number().int().positive().optional(),
        }),
        handler: async (p) => {
          const transport = options?.resolveEntryTransport?.('payments.card.setSecurityCode') ?? 'remote-unpaired';
          assertAllowedCardEntryTransport(transport);
          const sessionId = assertOwnerSession('payments.card.setSecurityCode', p.sessionId);
          if (sessionId !== undefined) assertVerifiedSession('payments.card.setSecurityCode', sessionId, false);
          const profile = getStore().listProfiles().find((pr) => pr.id === p.profileId);
          if (!profile) throw new Error(`Unknown payment profile: ${p.profileId}`);
          if (sessionId === undefined) {
            cardStore.setSecurityCodeOfNextPurchase(p.profileId, p.securityCode);
            return { ok: true, profileId: p.profileId };
          }
          cardStore.setEphemeralSecurityCode(sessionId, p.profileId, p.securityCode, p.ttlMs);
          return { ok: true, profileId: p.profileId, sessionId };
        },
      });

      // Zero-tolerance checkout extraction & repricing
      const checkoutExtractSchema = z.object({
        merchantName: z.string().min(1),
        merchantDomain: z.string().min(1),
        currency: currencyCodeSchema.optional(),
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
      });

      const checkoutRepriceSchema = z.object({
        sessionId: z.string().trim().min(1).optional(),
        approvedTotal: z.union([z.number(), z.string()]),
        newTotal: z.union([z.number(), z.string()]),
        currency: currencyCodeSchema.default('USD'),
        approvedItemsSummary: z.string().trim().min(1),
        reason: z.string().trim().min(1),
        maxAutoIncreaseMinor: z.number().int().min(0).optional(),
      });

      const handleCheckoutReprice = async (
        p: Omit<z.infer<typeof checkoutRepriceSchema>, 'currency'> & { readonly currency?: string | undefined },
        methodName = 'payments.checkout.reprice',
      ) => {
        const sessionId = assertOwnerSession(methodName, p.sessionId);
        if (sessionId) {
          assertVerifiedSession(methodName, sessionId, false);
        }
        assertNoRawCardOrCvv(p.approvedItemsSummary, 'approvedItemsSummary');
        assertNoRawCardOrCvv(p.reason, 'reason');
        if (redactor.containsLiveMaterial(JSON.stringify({ approvedItemsSummary: p.approvedItemsSummary, reason: p.reason }), sessionId)) {
          throw new Error(`Refused ${methodName}: live card material detected in repricing payload.`);
        }
        const currency = normalizeCurrencyCode(p.currency);
        const approvedMinor = parseMinorUnits(p.approvedTotal, currency);
        const newMinor = parseMinorUnits(p.newTotal, currency);
        if (approvedMinor === null || newMinor === null) {
          throw new Error('Invalid approvedTotal or newTotal amount');
        }
        const scrub = (raw: string): string => redactor.redact(redactLocalText(raw, options?.getExtraSecrets?.()), sessionId);
        return repriceCheckout({
          approvedTotalMinor: approvedMinor,
          newTotalMinor: newMinor,
          currency,
          approvedItemsSummary: scrub(p.approvedItemsSummary),
          reason: scrub(p.reason),
          ...(p.maxAutoIncreaseMinor !== undefined ? { maxAutoIncreaseMinor: p.maxAutoIncreaseMinor } : {}),
          ...(options?.judgmentPort?.() ? { judgmentPort: options.judgmentPort() } : {}),
          ...(options?.getExtraSecrets ? { getExtraSecrets: options.getExtraSecrets } : {}),
        });
      };

      const windowOpenSchema = z.object({
        sessionId: z.string().trim().min(1),
        profileId: z.string().trim().min(1),
        merchantName: z.string().trim().min(1).refine((s) => stripInvisibleFormatChars(s).trim().length > 0, 'Must contain visible characters'),
        merchantDomain: z.string().trim().min(1).refine((s) => stripInvisibleFormatChars(s).trim().length > 0, 'Must contain visible characters'),
        checkoutUrl: z.string().trim().min(1).optional(),
        summary: z.string().trim().min(1).refine((s) => stripInvisibleFormatChars(s).trim().length > 0, 'Must contain visible characters'),
        item: z.string().trim().min(1).refine((s) => stripInvisibleFormatChars(s).trim().length > 0, 'Must contain visible characters').optional(),
        quantity: z.number().int().positive().optional(),
        totalMinor: z.number().int().positive(),
        currency: currencyCodeSchema.default('USD'),
        intentOrigin: z.enum(['owner', 'content']).optional(),
        merchantDiscovered: z.boolean().optional(),
        verificationId: z.string().trim().min(1).optional(),
        shippingAddressId: z.string().trim().min(1).optional(),
        autoApproveStanding: z.boolean().optional(),
        ttlMs: z.number().int().positive().optional(),
      });

      const handleWindowOpen = async (
        p: Omit<z.infer<typeof windowOpenSchema>, 'currency'> & { readonly currency?: string | undefined },
        methodName = 'payments.windows.open',
      ) => {
        // Refuse raw PAN / CVV markers and live card material upfront BEFORE taint/System One evaluation or DB mutation
        assertNoRawCardOrCvv(p.merchantName, 'merchantName');
        assertNoRawCardOrCvv(p.merchantDomain, 'merchantDomain');
        assertNoRawCardOrCvv(p.summary, 'summary');
        if (p.item !== undefined) {
          assertNoRawCardOrCvv(p.item, 'item');
        }
        if (p.checkoutUrl !== undefined) {
          assertNoRawCardOrCvv(p.checkoutUrl, 'checkoutUrl');
        }
        if (
          redactor.containsLiveMaterial(
            JSON.stringify({
              merchantName: p.merchantName,
              merchantDomain: p.merchantDomain,
              checkoutUrl: p.checkoutUrl,
              summary: p.summary,
              ...(p.item !== undefined ? { item: p.item } : {}),
            }),
            p.sessionId,
          )
        ) {
          throw new Error(`Refused ${methodName}: live card material detected in purchase window payload.`);
        }

        const normalizedMerchantDomain = extractCanonicalHostname(p.merchantDomain);
        if (!normalizedMerchantDomain || !registrableDomain(normalizedMerchantDomain)) {
          throw new Error(
            `Refused ${methodName}: invalid merchantDomain "${p.merchantDomain}" (must be a valid registrable DNS hostname or HTTP(S) URL; IP literals, bare public suffixes, and malformed domains are refused).`,
          );
        }

        const sessionId = assertOwnerSession(methodName, p.sessionId)!;
        assertVerifiedSession(methodName, sessionId, true);
        const sessionExposed = Boolean(
          options?.isSessionExposed?.(sessionId)
          || options?.taintLedger?.hasSources(sessionId)
          || options?.taintLedger?.isIncomplete(sessionId),
        );
        const currency = normalizeCurrencyCode(p.currency);
        const origin: PaymentIntentOrigin = p.intentOrigin ?? 'owner';
        const extraSecrets = options?.getExtraSecrets?.();
        const scrubTaintField = (value: string): string =>
          redactor.redact(redactLocalText(value, extraSecrets), p.sessionId);
        const safeMerchantName = scrubTaintField(p.merchantName);
        const safeCheckoutUrl = p.checkoutUrl ? scrubTaintField(p.checkoutUrl) : undefined;
        const safeItem = scrubTaintField(p.item ?? p.summary);
        const safeSummary = scrubTaintField(p.summary);
        const requestedMax = formatMinorUnits(p.totalMinor, currency);
        const taint = await evaluatePaymentTaintWithLedger({
          intent: origin === 'content'
            ? {
                origin: 'content',
                merchant: safeMerchantName,
                merchantDomain: normalizedMerchantDomain,
                ...(safeCheckoutUrl ? { checkoutUrl: safeCheckoutUrl } : {}),
                item: safeItem,
                summary: safeSummary,
                requestedMax,
              }
            : {
                origin: 'owner',
                // Never let an untrusted RPC caller suppress exact-match taint checks on
                // merchant/merchantDomain/checkoutUrl against third-party sources via a
                // caller-supplied merchantDiscovered flag; `evaluatePaymentTaintWithLedger`
                // safely partitions same-merchant browser checkout sources automatically.
                merchantDiscovered: false,
                merchant: safeMerchantName,
                merchantDomain: normalizedMerchantDomain,
                ...(safeCheckoutUrl ? { checkoutUrl: safeCheckoutUrl } : {}),
                item: safeItem,
                summary: safeSummary,
                requestedMax,
              },
          sessionId: p.sessionId,
          sessionExposed,
          taintLedger: options?.taintLedger,
          judgmentPort: options?.judgmentPort,
          getExtraSecrets: options?.getExtraSecrets,
        });
        if (!taint.allowed || taint.origin === 'content') {
          throw new Error(taint.reason ?? 'Refused content-initiated purchase.');
        }

        const fxRate = resolveFxRate(currency);
        const amountUsd = convertMinorUnitsToUsd(p.totalMinor, currency, fxRate);
        if (amountUsd === null) {
          throw new Error(`Unsupported non-USD currency "${currency}" without an operator-configured fxRatesToUsd rate (caller fxRateToUsd overrides are not permitted) — refusing to compare raw ${currency} against USD spend cap.`);
        }

        const shippingAddr = p.shippingAddressId ? getStore().getAddress(p.shippingAddressId) : null;
        if (p.shippingAddressId && !shippingAddr) {
          throw new Error(`Unknown shipping address: ${p.shippingAddressId}`);
        }

        const standingRule = getStore().matchStandingRule(normalizedMerchantDomain, p.merchantName, p.profileId, amountUsd);

        // Enforce checkout verification when a verificationId is supplied OR when judgmentPort/requireCheckoutVerification is enabled
        const requireVerification = Boolean(options?.requireCheckoutVerification || options?.judgmentPort?.());
        const verifyWith = methodName === 'payments_window_open' ? 'payments_checkout_verify' : 'payments.verifyCheckout';
        if (p.verificationId) {
          const ver = getWindows().getVerification(p.verificationId);
          if (!ver || !ver.approved || ver.expiresAt <= Date.now()) {
            throw new Error(`Checkout verification "${p.verificationId}" is missing, unapproved, or expired.`);
          }
          if (ver.consumedAt !== undefined) {
            throw new Error(`Checkout verification "${p.verificationId}" has already been consumed (single-use; run ${verifyWith} again).`);
          }
          if (!ver.sessionId || ver.sessionId !== p.sessionId) {
            throw new Error(
              !ver.sessionId
                ? `Checkout verification "${p.verificationId}" is missing a bound sessionId (fail-closed; run ${verifyWith} again).`
                : `Checkout verification "${p.verificationId}" belongs to a different session.`,
            );
          }
          if (!ver.itemDigest) {
            throw new Error(
              `Checkout verification "${p.verificationId}" is missing a bound itemDigest (fail-closed; run ${verifyWith} again).`,
            );
          }
          const reqItem = redactor.redact(redactLocalText(p.item ?? p.summary, options?.getExtraSecrets?.()), p.sessionId);
          const reqQty = p.quantity ?? 1;
          if (computeVerificationItemDigest(reqItem, reqQty) !== ver.itemDigest) {
            throw new Error(`Checkout verification "${p.verificationId}" item or quantity does not match requested checkout.`);
          }
          const verReg = registrableDomain(ver.merchantDomain);
          const reqReg = registrableDomain(normalizedMerchantDomain);
          if (!verReg || !reqReg || verReg !== reqReg) {
            throw new Error(`Checkout verification "${p.verificationId}" domain "${ver.merchantDomain}" does not match "${normalizedMerchantDomain}".`);
          }
          if (ver.currency.trim().toUpperCase() !== currency) {
            throw new Error(`Checkout verification "${p.verificationId}" currency "${ver.currency}" does not match requested currency "${currency}".`);
          }
          if (ver.totalMinor === null) {
            throw new Error(`Checkout verification "${p.verificationId}" did not verify a parseable numeric total (fail-closed).`);
          }
          if (ver.totalMinor !== p.totalMinor) {
            throw new Error(`Checkout verification "${p.verificationId}" total does not match requested total.`);
          }
          if ((ver.shippingAddressId ?? undefined) !== (shippingAddr?.id ?? undefined)) {
            throw new Error(`Checkout verification "${p.verificationId}" shippingAddressId does not match requested shippingAddressId.`);
          }
        } else if (requireVerification) {
          throw new Error(`Checkout verification is required before opening a purchase window — run ${verifyWith} and pass verificationId.`);
        }

        const willAutoApproveStanding = Boolean(
          standingRule && p.autoApproveStanding && !taint.requiresExplicitOwnerApproval && !p.merchantDiscovered,
        );
        if (willAutoApproveStanding) {
          const transport = options?.resolveEntryTransport?.('payments.windows.open') ?? 'remote-unpaired';
          assertAllowedApprovalTransport(transport);
        }

        // Reserve budget against daily spent + already-open windows
        const reservedUsd = getWindows().reservedUsdForProfile(p.profileId);
        const cap = getStore().checkSpendCap(p.profileId, amountUsd, new Date(), { reservedUsd });
        if (!cap.allowed) throw new Error(cap.reason);

        if (p.verificationId && !getWindows().consumeVerification(p.verificationId)) {
          throw new Error(`Checkout verification "${p.verificationId}" has already been consumed (single-use; run ${verifyWith} again).`);
        }

        const win = getWindows().openWindow({
          sessionId: p.sessionId,
          profileId: p.profileId,
          merchantName: p.merchantName,
          merchantDomain: normalizedMerchantDomain,
          summary: p.summary,
          totalMinor: p.totalMinor,
          currency,
          amountUsd,
          ...(fxRate !== undefined ? { fxRateToUsd: fxRate } : {}),
          ...(p.verificationId ? { verificationId: p.verificationId } : {}),
          ...(shippingAddr ? { shippingAddressId: shippingAddr.id } : {}),
          ...(standingRule ? { standingRuleId: standingRule.id } : {}),
          exposedSession: sessionExposed,
          ...(p.ttlMs !== undefined ? { ttlMs: p.ttlMs } : {}),
        });
        if (shippingAddr) {
          getWindows().recordJournal(win.id, p.sessionId, 'shipping', `Verified shipping address: ${shippingAddr.label} (${shippingAddr.city}, ${shippingAddr.postalCode})`);
        }
        if (willAutoApproveStanding && standingRule) {
          return getWindows().approveWindow(win.id, `Auto-approved under standing merchant rule ${standingRule.id} (${standingRule.merchantPattern} <= $${standingRule.maxAmountUsd.toFixed(2)})`);
        }
        return win;
      };

      ctx.registerRpc({
        method: 'payments.checkout.extract',
        riskClass: 'read',
        description: 'Verify checkout line items, discounts, shipping, tax, and fees against stated total with zero-tolerance integer minor-unit math',
        inputSchema: checkoutExtractSchema,
        handler: async (p) => extractAndVerifyCheckout(p),
      });
      ctx.registerRpc({
        method: 'payments.checkout.reprice',
        riskClass: 'admin',
        description: 'Evaluate a late checkout total change (deterministic + System One checkoutRepriceBattery)',
        inputSchema: checkoutRepriceSchema,
        handler: async (p) => handleCheckoutReprice(p, 'payments.checkout.reprice'),
      });

      // Purchase window lifecycle, owner replies & boot recovery
      ctx.registerRpc({
        method: 'payments.windows.open',
        riskClass: 'admin',
        description: 'Open an owner-approval purchase window after verifying taint origin, currency FX, spend cap reservation, standing rules, and checkout verification',
        inputSchema: windowOpenSchema,
        handler: async (p) => handleWindowOpen(p, 'payments.windows.open'),
      });
      ctx.registerRpc({
        method: 'payments.windows.list',
        riskClass: 'admin',
        description: 'List purchase approval windows',
        inputSchema: z.object({ sessionId: z.string().trim().min(1).optional() }).optional(),
        handler: async (p) => {
          const sessionId = assertOwnerSession('payments.windows.list', p?.sessionId);
          const unconfirmed = getStore().unconfirmedOrders();
          return {
            windows: getWindows().listWindows(sessionId).map((win) => {
              const purchaseId = inFlightSubmitWindows.has(win.id) ? undefined : unconfirmed.get(win.id);
              return purchaseId ? { ...win, unconfirmedPurchaseId: purchaseId } : win;
            }),
          };
        },
      });
      ctx.registerRpc({
        method: 'payments.windows.approve',
        riskClass: 'admin',
        description: 'Owner-approve a pending purchase window',
        inputSchema: z.object({ windowId: z.string().min(1), note: z.string().optional() }),
        handler: async (p) => {
          const transport = options?.resolveEntryTransport?.('payments.windows.approve') ?? 'remote-unpaired';
          assertAllowedApprovalTransport(transport);
          if (p.note !== undefined) {
            assertNoRawCardOrCvv(p.note, 'note');
            const targetWin = getWindows().getWindow(p.windowId);
            if (redactor.containsLiveMaterial(p.note, targetWin?.sessionId)) {
              throw new Error('Refused payment window note containing live card material.');
            }
          }
          return getWindows().approveWindow(p.windowId, p.note);
        },
      });
      ctx.registerRpc({
        method: 'payments.windows.deny',
        riskClass: 'admin',
        description: 'Owner-deny a pending purchase window',
        inputSchema: z.object({ windowId: z.string().min(1), note: z.string().optional() }),
        handler: async (p) => {
          if (p.note !== undefined) {
            assertNoRawCardOrCvv(p.note, 'note');
            const targetWin = getWindows().getWindow(p.windowId);
            if (redactor.containsLiveMaterial(p.note, targetWin?.sessionId)) {
              throw new Error('Refused payment window note containing live card material.');
            }
          }
          const denied = getWindows().denyWindow(p.windowId, p.note);
          clearPartialFillLocksForWindow(p.windowId);
          return denied;
        },
      });
      ctx.registerRpc({
        method: 'payments.windows.cancel',
        riskClass: 'admin',
        description: 'Cancel a purchase window',
        inputSchema: z.object({ windowId: z.string().min(1), note: z.string().optional() }),
        handler: async (p) => {
          if (p.note !== undefined) {
            assertNoRawCardOrCvv(p.note, 'note');
            const targetWin = getWindows().getWindow(p.windowId);
            if (redactor.containsLiveMaterial(p.note, targetWin?.sessionId)) {
              throw new Error('Refused payment window note containing live card material.');
            }
          }
          const cancelled = getWindows().cancelWindow(p.windowId, p.note);
          clearPartialFillLocksForWindow(p.windowId);
          return cancelled;
        },
      });
      ctx.registerRpc({
        method: 'payments.windows.journal',
        riskClass: 'admin',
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
          const outcome = await getWindows().offerOwnerReply({
            replyText: p.replyText,
            transport,
            ...(p.windowId ? { windowId: p.windowId } : {}),
          });
          if (outcome.windowId && (outcome.action === 'denied' || outcome.action === 'aborted')) {
            clearPartialFillLocksForWindow(outcome.windowId);
          }
          return outcome;
        },
      });
      ctx.registerRpc({
        method: 'payments.windows.recover',
        riskClass: 'admin',
        description: 'Run checkout crash-recovery sweep marking expired or interrupted checkouts safely',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          const activeInFlight = new Set<string>([...inFlightFillWindows, ...inFlightSubmitWindows]);
          const res = getWindows().runRecoverySweep(Date.now(), { excludeWindowIds: activeInFlight });
          pruneStalePartialFillLocks();
          return res;
        },
      });

      // Browser checkout autofill & final submit
      const checkoutFillCardSchema = z.object({
        windowId: z.string().min(1),
        sessionId: z.string().trim().min(1),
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
      });

      const handleCheckoutFillCard = async (
        p: z.infer<typeof checkoutFillCardSchema>,
        methodName = 'payments.checkout.fillCard',
      ) => {
        const sessionId = assertOwnerSession(methodName, p.sessionId)!;
        assertVerifiedSession(methodName, sessionId, false);
        // Owner-approved window already gates authorization; browsing the merchant checkout page
        // exposes sessionId by definition, so we verify active owner-approved decision rather than deadlocking on exposure.
        const engine = options?.browserEngine?.();
        if (!engine) throw new Error('Browser module is not enabled; enable mod-browser to run browser checkout autofill.');
        const win = getWindows().getWindow(p.windowId);
        const decision = getWindows().toApprovedDecision(p.windowId);
        if (!win || !decision || !decision.active || decision.sessionId !== p.sessionId) {
          throw new Error(`Purchase window "${p.windowId}" is not actively approved for session "${p.sessionId}".`);
        }
        const card = getStore().getProfile(win.profileId);
        if (!card) {
          const reason = `Payment profile "${win.profileId}" no longer exists.`;
          getWindows().recordJournal(p.windowId, p.sessionId, 'fill:refused', reason);
          return { ok: false as const, filled: [] as const, reason };
        }
        engine.assertPageOwnedBySession?.(p.pageId, p.sessionId);
        const pageKey = checkoutPageKey(p.sessionId, p.pageId);
        if (
          inFlightFillWindows.has(p.windowId)
          || inFlightFillPages.has(pageKey)
          || inFlightSubmitWindows.has(p.windowId)
          || inFlightSubmitPages.has(pageKey)
        ) {
          const reason = `Refused ${methodName}: another checkout fill or submit operation is already in progress for window "${p.windowId}" / page "${p.pageId}".`;
          getWindows().recordJournal(p.windowId, p.sessionId, 'fill:refused', reason);
          throw new Error(reason);
        }
        pruneStalePartialFillLocks();
        // M-5: Allow re-fill from `'filled'` (multi-step checkouts / retries) while still serializing concurrent fills
        getWindows().claimTransition(p.windowId, ['approved', 'filled'], 'filling', `Filling payment fields on page ${p.pageId}`);
        inFlightFillWindows.add(p.windowId);
        inFlightFillPages.add(pageKey);
        const driver = new BrowserCheckoutDriver(engine, redactor, cardStore, options?.judgmentPort, options?.getExtraSecrets);
        let res;
        try {
          try {
            res = await driver.fillPaymentForm({
              decision,
              sessionId: p.sessionId,
              pageId: p.pageId,
              selectors: p.selectors,
              cardName: `${card.label} (•••• ${card.last4})`,
              assertStillAuthorized: () => {
                const currentWin = getWindows().getWindow(p.windowId);
                if (!currentWin || currentWin.state !== 'filling' || currentWin.expiresAt <= Date.now()) {
                  return `Refused card fill: purchase window "${p.windowId}" is no longer active for card fill (state: ${currentWin?.state ?? 'missing'}).`;
                }
                if (currentWin.sessionId !== p.sessionId) {
                  return `Refused card fill: purchase window "${p.windowId}" session mismatch.`;
                }
                if (!getStore().getProfile(currentWin.profileId)) {
                  return `Refused card fill: payment profile "${currentWin.profileId}" no longer exists.`;
                }
                return null;
              },
            });
          } catch (err) {
            redactor.clearFilledCardBinding(p.sessionId, p.pageId);
            markPartialFillFailed(p.windowId, pageKey);
            const msg = err instanceof Error ? err.message : 'Card fill threw unexpectedly';
            const safeMsg = redactor.redact(redactLocalText(msg, options?.getExtraSecrets?.()), p.sessionId, p.pageId);
            try {
              getWindows().claimTransition(p.windowId, ['filling'], 'approved', `Card fill error; reverted to approved: ${safeMsg}`);
            } catch {
              // Window was concurrently transitioned (e.g. cancelled/denied) while fillCard was in flight
            }
            throw new Error('Card fill failed unexpectedly (details withheld for card containment).');
          }
          if (!res.ok) {
            if (res.filled.length > 0 || res.mayHaveTyped) {
              redactor.clearFilledCardBinding(p.sessionId, p.pageId);
              markPartialFillFailed(p.windowId, pageKey);
            }
            // Revert window back to approved so operator/retry isn't stuck in `filling`
            const safeReason = redactor.redact(
              redactLocalText(res.reason ?? 'Card fill failed; reverted to approved', options?.getExtraSecrets?.()),
              p.sessionId,
              p.pageId,
            );
            try {
              getWindows().claimTransition(p.windowId, ['filling'], 'approved', safeReason);
            } catch {
              // Window was concurrently transitioned (e.g. cancelled/denied) while fillCard was in flight
            }
          } else {
            clearPartialFillLocksOnCleanFill(p.windowId, pageKey);
            // M-5: Transition cleanly out of `'filling'` to `'filled'` so boot recovery never falsely
            // marks completed fills `aborted_on_boot`, re-fills do not deadlock, and reservations can be cancelled.
            try {
              getWindows().claimTransition(p.windowId, ['filling'], 'filled', `Filled: ${res.filled.join(', ')}`);
            } catch {
              // Window was concurrently transitioned out of filling
              getWindows().recordJournal(p.windowId, p.sessionId, 'filled', `Filled: ${res.filled.join(', ')}`);
            }
          }
          return res;
        } finally {
          inFlightFillWindows.delete(p.windowId);
          inFlightFillPages.delete(pageKey);
        }
      };

      const checkoutSubmitSchema = z.object({
        windowId: z.string().min(1),
        sessionId: z.string().trim().min(1),
        pageId: z.string().min(1),
        submitRef: z.string().min(1),
        requireLiveCardFilled: z.boolean().optional(),
      });

      const handleCheckoutSubmit = async (
        p: z.infer<typeof checkoutSubmitSchema>,
        methodName = 'payments.checkout.submit',
      ) => {
        const sessionId = assertOwnerSession(methodName, p.sessionId)!;
        assertVerifiedSession(methodName, sessionId, false);
        // Owner-approved window gates final submit; never deadlock on merchant-page exposure.
        const engine = options?.browserEngine?.();
        if (!engine) throw new Error('Browser module is not enabled; enable mod-browser to submit browser checkouts.');
        const win = getWindows().getWindow(p.windowId);
        const decision = getWindows().toApprovedDecision(p.windowId);
        if (!win || !decision || !decision.active || decision.sessionId !== p.sessionId) {
          throw new Error(`Purchase window "${p.windowId}" is not actively approved for session "${p.sessionId}".`);
        }
        if (!getStore().getProfile(win.profileId)) {
          const reason = `Payment profile "${win.profileId}" no longer exists.`;
          getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', reason);
          return { status: 'refused' as const, evaluatedBy: 'deterministic' as const, reason };
        }
        engine.assertPageOwnedBySession?.(p.pageId, p.sessionId);
        const pageKey = checkoutPageKey(p.sessionId, p.pageId);
        if (
          inFlightFillWindows.has(p.windowId)
          || inFlightFillPages.has(pageKey)
          || inFlightSubmitWindows.has(p.windowId)
          || inFlightSubmitPages.has(pageKey)
        ) {
          const isFill = inFlightFillWindows.has(p.windowId) || inFlightFillPages.has(pageKey);
          const reason = isFill
            ? `Refused ${methodName}: card autofill is still in progress for window "${p.windowId}" / page "${p.pageId}".`
            : `Refused ${methodName}: another checkout submit operation is already in progress for window "${p.windowId}" / page "${p.pageId}".`;
          getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', reason);
          throw new Error(reason);
        }
        pruneStalePartialFillLocks();
        // H-5: ALWAYS enforce partial-fill lockout even when `requireLiveCardFilled: false`.
        if (partialFillFailedWindows.has(p.windowId) || partialFillFailedPages.has(pageKey)) {
          const reason = `Refused ${methodName}: a prior card autofill on this checkout failed partway through; re-run payments.checkout.fillCard cleanly before submitting.`;
          getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', reason);
          return { status: 'refused' as const, evaluatedBy: 'deterministic' as const, reason };
        }
        if (win.currency !== 'USD' && (win.amountUsd <= 0 || win.fxRateToUsd === undefined)) {
          const reason = `Purchase window "${win.id}" lacks verified USD FX conversion for currency "${win.currency}".`;
          getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', reason);
          return { status: 'refused' as const, evaluatedBy: 'deterministic' as const, reason };
        }
        if (engine.cardFieldGuard() !== redactor) {
          const reason = 'Browser CardFieldGuard identity mismatch.';
          getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', reason);
          return { status: 'refused' as const, evaluatedBy: 'deterministic' as const, reason };
        }
        if (!engine.submitApprovedCheckoutRef && !engine.actRef) {
          const reason = 'Browser engine does not support interactive submit actions.';
          getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', reason);
          return { status: 'refused' as const, evaluatedBy: 'deterministic' as const, reason };
        }
        // Acquire exclusive per-window and per-(session, page) submit locks synchronously BEFORE any await
        // so concurrent submits (even across two distinct approved windows on the same page) and concurrent
        // fillCard calls cannot interleave or prematurely release another call's lock.
        inFlightSubmitWindows.add(p.windowId);
        inFlightSubmitPages.add(pageKey);
        try {
          const driver = new BrowserCheckoutDriver(engine, redactor, cardStore, options?.judgmentPort, options?.getExtraSecrets, options?.orderAnswerTiming);
          const preTerms = await driver.pageShowsApprovedTerms({ pageId: p.pageId, decision });
          if (!preTerms.ok) {
            getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', preTerms.reason);
            return { status: 'refused' as const, evaluatedBy: 'deterministic' as const, reason: preTerms.reason };
          }
          if (inFlightFillWindows.has(p.windowId) || inFlightFillPages.has(pageKey)) {
            const reason = `Refused ${methodName}: card autofill is still in progress for window "${p.windowId}" / page "${p.pageId}".`;
            getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', reason);
            throw new Error(reason);
          }
          // H-5: Re-check partial-fill lockout UNCONDITIONALLY after awaiting terms check.
          if (partialFillFailedWindows.has(p.windowId) || partialFillFailedPages.has(pageKey)) {
            const reason = `Refused ${methodName}: a prior card autofill on this checkout failed partway through; re-run payments.checkout.fillCard cleanly before submitting.`;
            getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', reason);
            return { status: 'refused' as const, evaluatedBy: 'deterministic' as const, reason };
          }
          if (!getStore().getProfile(win.profileId)) {
            const reason = `Payment profile "${win.profileId}" no longer exists.`;
            getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', reason);
            return { status: 'refused' as const, evaluatedBy: 'deterministic' as const, reason };
          }
          const liveWin = getWindows().getWindow(p.windowId);
          if (!liveWin || (liveWin.state !== 'approved' && liveWin.state !== 'filling' && liveWin.state !== 'filled') || liveWin.expiresAt <= Date.now()) {
            throw new Error(`Purchase window "${p.windowId}" is no longer actively approved for session "${p.sessionId}".`);
          }
          // H-5: ALWAYS enforce live card-to-window/profile binding whenever live material IS armed
          // on this page — even when `requireLiveCardFilled: false` — covering both mismatched
          // bindings and unbound live-material pages (e.g. SPA tabs after a prior confirmed submit).
          if (redactor.hasLiveMaterial(p.sessionId, p.pageId)) {
            const liveBinding = redactor.getFilledCardBinding(p.sessionId, p.pageId);
            if (!liveBinding) {
              const reason = 'Card material armed on this checkout page was not filled for this purchase window and payment profile; run payments.checkout.fillCard for this window first.';
              getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', reason);
              return { status: 'refused' as const, evaluatedBy: 'deterministic' as const, reason };
            }
            if (liveBinding.windowId !== p.windowId || liveBinding.profileId !== win.profileId) {
              const reason = 'Card material armed on this checkout page belongs to a different purchase window or payment profile; run payments.checkout.fillCard for this window first.';
              getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', reason);
              return { status: 'refused' as const, evaluatedBy: 'deterministic' as const, reason };
            }
          }
          if ((p.requireLiveCardFilled ?? true)) {
            if (!redactor.hasLiveMaterial(p.sessionId, p.pageId)) {
              const reason = 'Card material was not armed on this checkout page prior to submission.';
              getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', reason);
              return { status: 'refused' as const, evaluatedBy: 'deterministic' as const, reason };
            }
            if (!redactor.hasLiveCardForDecision(p.sessionId, p.pageId, p.windowId, win.profileId)) {
              const reason = 'Card material was not filled for this purchase window and payment profile on this checkout page; run payments.checkout.fillCard for this window first.';
              getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', reason);
              return { status: 'refused' as const, evaluatedBy: 'deterministic' as const, reason };
            }
          }
          if (decision.expiresAt <= Date.now()) {
            throw new Error(`Purchase window "${p.windowId}" has expired before submission.`);
          }
          // The order counts from here on, whatever the shop answers and whether or not this process lives to read it.
          const sentBefore = getStore().countsWindowOrder(p.windowId);
          db.transaction(() => {
            getWindows().claimTransition(p.windowId, ['approved', 'filling', 'filled'], 'submitted', `Submitting order via ref ${p.submitRef}`);
            getStore().countWindowOrder(win, true);
          })();
          let res;
          try {
            res = await driver.submitOrder({
              decision,
              sessionId: p.sessionId,
              pageId: p.pageId,
              submitRef: p.submitRef,
              ...(p.requireLiveCardFilled !== undefined ? { requireLiveCardFilled: p.requireLiveCardFilled } : {}),
              requireWindowCardBinding: true,
              assertStillAuthorized: () => {
                const currentWin = getWindows().getWindow(p.windowId);
                if (!currentWin || currentWin.state !== 'submitted' || currentWin.expiresAt <= Date.now()) {
                  return `Refused checkout submit: purchase window "${p.windowId}" is no longer actively submitted or has expired.`;
                }
                if (!getStore().getProfile(currentWin.profileId)) {
                  return `Payment profile "${currentWin.profileId}" no longer exists.`;
                }
                return null;
              },
            });
          } catch (err) {
            const safeErr = redactor.redact(
              redactLocalText(err instanceof Error ? err.message : 'Unexpected submit error', options?.getExtraSecrets?.()),
              p.sessionId,
              p.pageId,
            );
            cardStore.clearSecurityCodeOfNextPurchase(win.profileId);
            getWindows().recordJournal(p.windowId, p.sessionId, 'submit:error', safeErr);
            return {
              status: 'unclear' as const,
              evaluatedBy: 'deterministic' as const,
              reason: `Order submit threw an unexpected error (${safeErr}); verify merchant receipt before retrying to avoid duplicate charge. ${UNCONFIRMED_ORDER_NOTE}`,
            };
          }
          if (res.status !== 'refused') cardStore.clearSecurityCodeOfNextPurchase(win.profileId);
          if (res.status === 'refused') {
            // This time the order was not sent. One that was sent before, up to a check by the bank, still counts.
            if (!sentBefore) getWindows().dropUnconfirmedOrder(p.windowId);
            try {
              getWindows().claimTransition(p.windowId, ['submitted'], 'approved', `Submit refused; reverted to approved: ${res.reason}`);
            } catch {
              // Window was concurrently transitioned out of submitted
            }
          } else if (res.status === 'confirmed') {
            try {
              // M-6: Commit window confirmation transition and spend ledger debit atomically in a single SQLite transaction.
              const commitConfirmedPurchase = db.transaction(() => {
                getWindows().claimTransition(p.windowId, ['submitted'], 'confirmed', res.reason);
                getStore().countWindowOrder(win, false);
              });
              commitConfirmedPurchase();
              clearPartialFillLocksForWindow(p.windowId);
            } finally {
              // Keep live card/CVV redaction armed on the still-open checkout tab until
              // browser.close(pageId) or session end disarms it; only clear the window binding.
              redactor.clearFilledCardBinding(p.sessionId, p.pageId);
            }
          } else if (res.status === 'verification_required') {
            getWindows().claimTransition(p.windowId, ['submitted'], 'awaiting_security_code', res.reason);
          } else if (res.status === 'failed') {
            // Keep ephemeral CVV/card redaction armed on the still-open checkout page until browser.close(pageId) disarms it.
            db.transaction(() => {
              getWindows().claimTransition(p.windowId, ['submitted'], 'cancelled', `Merchant reported payment failure: ${res.reason}`);
              getWindows().dropUnconfirmedOrder(p.windowId);
            })();
            clearPartialFillLocksForWindow(p.windowId);
          } else {
            getWindows().recordJournal(p.windowId, p.sessionId, `submit:${res.status}`, res.reason);
            return { ...res, reason: `${res.reason} ${UNCONFIRMED_ORDER_NOTE}` };
          }
          return res;
        } finally {
          inFlightSubmitWindows.delete(p.windowId);
          inFlightSubmitPages.delete(pageKey);
        }
      };

      ctx.registerRpc({
        method: 'payments.checkout.fillCard',
        riskClass: 'admin',
        description: 'Fill isolated card material into an approved merchant checkout page (strict 4-refusal gate; never echoes card values)',
        inputSchema: checkoutFillCardSchema,
        handler: async (p) => handleCheckoutFillCard(p, 'payments.checkout.fillCard'),
      });
      ctx.registerRpc({
        method: 'payments.checkout.submit',
        riskClass: 'admin',
        description: 'Verify approved terms on page, submit final order, classify confirmation, and record purchase on confirmed outcome',
        inputSchema: checkoutSubmitSchema,
        handler: async (p) => handleCheckoutSubmit(p, 'payments.checkout.submit'),
      });

      // Governed payment agent tools — bind toolCtx.sessionId strictly so models can NEVER spoof another session's ID,
      // enforce owner-session checks on every tool, and forward directly through the exact same fail-closed handlers.
      const resolveToolSessionId = (toolName: string, toolCtx?: { readonly sessionId?: string | undefined }): string | undefined => {
        const rawToolSid = toolCtx?.sessionId?.trim() || undefined;
        return assertOwnerSession(toolName, rawToolSid);
      };

      const requireToolSessionId = (toolName: string, toolCtx?: { readonly sessionId?: string | undefined }): string => {
        const sid = resolveToolSessionId(toolName, toolCtx);
        if (!sid) {
          throw new Error(`Refused ${toolName}: an active owner sessionId is required.`);
        }
        return sid;
      };

      const scrubToolOutputValue = (value: unknown, extra: readonly string[] | undefined, sidHint: string | undefined): unknown => {
        if (typeof value === 'string') {
          return redactor.redact(redactLocalText(value, extra), sidHint);
        }
        if (Array.isArray(value)) {
          return value.map((item) => scrubToolOutputValue(item, extra, sidHint));
        }
        if (value && typeof value === 'object') {
          const out: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(value)) {
            out[k] = scrubToolOutputValue(v, extra, sidHint);
          }
          return out;
        }
        return value;
      };

      const runPaymentTool = async (
        toolCtx: { readonly sessionId?: string | undefined } | undefined,
        fn: () => Promise<{ readonly data: unknown; readonly isError?: boolean | undefined }>,
      ): Promise<{ readonly output: string; readonly isError?: boolean }> => {
        const extra = options?.getExtraSecrets?.();
        const sidHint = toolCtx?.sessionId?.trim() || options?.resolveCallerSessionId?.()?.trim() || undefined;
        try {
          const { data, isError } = await fn();
          const scrubbed = scrubToolOutputValue(data, extra, sidHint);
          const serialized = JSON.stringify(scrubbed);
          return isError ? { output: serialized, isError: true } : { output: serialized };
        } catch (err) {
          const rawMsg = err instanceof Error ? err.message : String(err);
          const safeMsg = redactor.redact(redactLocalText(rawMsg, extra), sidHint);
          return { output: safeMsg, isError: true };
        }
      };

      ctx.registerTool?.({
        name: 'payments_profiles_list',
        description: 'List tokenized payment profiles (last4, brand, expiry, spend cap — zero PAN or CVV). Owner sessions only.',
        riskClass: 'read',
        inputSchema: z.object({}),
        activityLabel: () => 'Listing tokenized payment profiles',
        execute: async (_input, toolCtx) =>
          runPaymentTool(toolCtx, async () => {
            const sid = resolveToolSessionId('payments_profiles_list', toolCtx);
            if (sid) assertVerifiedSession('payments_profiles_list', sid, false);
            return { data: { profiles: getStore().listProfiles() } };
          }),
      });

      ctx.registerTool?.({
        name: 'payments_addresses_list',
        description: 'List saved shipping addresses for checkout verification. Owner sessions only.',
        riskClass: 'read',
        inputSchema: z.object({}),
        activityLabel: () => 'Listing saved shipping addresses',
        execute: async (_input, toolCtx) =>
          runPaymentTool(toolCtx, async () => {
            const sid = resolveToolSessionId('payments_addresses_list', toolCtx);
            if (sid) assertVerifiedSession('payments_addresses_list', sid, false);
            return { data: { addresses: getStore().listAddresses() } };
          }),
      });

      const toolVerifySchema = checkoutExtractSchema.extend({
        requestedItem: z.string().trim().min(1).optional(),
        requestedQuantity: z.number().int().positive().optional(),
        requestedStore: z.string().trim().min(1).optional(),
        shippingAddressId: z.string().trim().min(1).optional(),
      });
      ctx.registerTool?.({
        name: 'payments_checkout_verify',
        description: 'Verify checkout line items, discounts, shipping, tax, and fees against stated total using zero-tolerance minor-unit math before opening a purchase window. With a decision model set it also checks the shop, the item, the terms, repeated charges and the shipping, and gives in openWith the verificationId and the other values payments_window_open needs. For that, say in requestedItem and requestedQuantity what the user asked for, in requestedStore the shop they named, in termsText the terms the page shows, and give the shippingAddressId if you will open the purchase with one.',
        riskClass: 'read',
        inputSchema: toolVerifySchema,
        activityLabel: (input) => `Verifying checkout at ${redactLocalText(String((input as { merchantName?: unknown })?.merchantName ?? 'merchant'), options?.getExtraSecrets?.())}`,
        execute: async (input, toolCtx) =>
          runPaymentTool(toolCtx, async () => {
            const sid = resolveToolSessionId('payments_checkout_verify', toolCtx);
            if (sid) assertVerifiedSession('payments_checkout_verify', sid, false);
            const parsed = toolVerifySchema.parse(input);
            assertNoRawCardOrCvv(parsed.merchantName, 'merchantName');
            assertNoRawCardOrCvv(parsed.merchantDomain, 'merchantDomain');
            if (parsed.shippingTierLabel !== undefined) assertNoRawCardOrCvv(parsed.shippingTierLabel, 'shippingTierLabel');
            if (parsed.termsText !== undefined) assertNoRawCardOrCvv(parsed.termsText, 'termsText');
            for (const item of parsed.items) {
              assertNoRawCardOrCvv(item.name, 'item.name');
            }
            if (redactor.containsLiveMaterial(JSON.stringify(parsed), sid)) {
              throw new Error('Refused payments_checkout_verify: live card material detected in checkout payload.');
            }
            const receipt = extractAndVerifyCheckout(parsed);
            // Opening a purchase asks for the decision model's check when one is set, so it is made here
            if (!receipt.ok || !options?.judgmentPort?.()) return { data: receipt };
            if (parsed.requestedItem === undefined) {
              return { data: { ...receipt, approved: false, reason: 'Say in requestedItem what the user asked for, and in requestedQuantity how many, then verify again.' } };
            }
            const [first, ...others] = receipt.items;
            const item = others.length === 0 ? first!.name : receipt.items.map((i) => `${i.quantity} x ${i.name}`).join('; ');
            const quantity = others.length === 0 ? first!.quantity : 1;
            const merchantDomain = extractCanonicalHostname(parsed.merchantDomain) ?? parsed.merchantDomain;
            const check = await handleVerifyCheckout({
              sessionId: requireToolSessionId('payments_checkout_verify', toolCtx),
              requestedStore: parsed.requestedStore ?? parsed.merchantName,
              domain: merchantDomain,
              merchantName: parsed.merchantName,
              requestedItem: parsed.requestedItem,
              requestedQuantity: parsed.requestedQuantity ?? 1,
              item,
              quantity,
              unitPrice: formatMinorUnits(others.length === 0 ? first!.unitPriceMinor : receipt.itemsSubtotalMinor, receipt.currency),
              total: String(parsed.statedTotal),
              terms: parsed.termsText ?? 'None given.',
              ...(parsed.shippingTierLabel ? { shippingName: parsed.shippingTierLabel } : {}),
              shippingCost: formatMinorUnits(receipt.shippingMinor, receipt.currency),
              ...(parsed.shippingAddressId ? { shippingAddressId: parsed.shippingAddressId } : {}),
              currency: receipt.currency,
            }, 'payments_checkout_verify');
            if (check.evaluatedBy !== 'system-one' || !check.approved) {
              const open = check.evaluatedBy === 'system-one' ? check.notPassed.join('; ') : check.reason;
              return { data: { ...receipt, approved: false, reason: `The purchase can't be opened: the check could not make sure that ${open}. Tell the user.` } };
            }
            return {
              data: {
                ...receipt,
                approved: true,
                openWith: {
                  verificationId: check.verificationId,
                  merchantDomain,
                  item,
                  quantity,
                  totalMinor: receipt.statedTotalMinor,
                  currency: receipt.currency,
                  ...(parsed.shippingAddressId ? { shippingAddressId: parsed.shippingAddressId } : {}),
                },
              },
            };
          }),
      });

      const toolRepriceSchema = checkoutRepriceSchema.omit({ sessionId: true });
      ctx.registerTool?.({
        name: 'payments_checkout_reprice',
        description: 'Evaluate a late checkout total change against the owner-approved amount before proceeding.',
        riskClass: 'admin',
        inputSchema: toolRepriceSchema,
        activityLabel: () => 'Evaluating checkout repricing',
        execute: async (input, toolCtx) =>
          runPaymentTool(toolCtx, async () => {
            const sid = resolveToolSessionId('payments_checkout_reprice', toolCtx);
            const parsed = toolRepriceSchema.parse(input);
            const data = await handleCheckoutReprice(
              { ...parsed, ...(sid ? { sessionId: sid } : {}) },
              'payments_checkout_reprice',
            );
            return { data };
          }),
      });

      const toolWindowOpenSchema = windowOpenSchema.omit({
        sessionId: true,
        autoApproveStanding: true,
        intentOrigin: true,
        merchantDiscovered: true,
      });
      ctx.registerTool?.({
        name: 'payments_window_open',
        description: 'Open an owner-approval purchase window (enforces taint, FX, spend cap reservation, and checkout verification; always requires explicit owner approval and never auto-approves).',
        riskClass: 'admin',
        inputSchema: toolWindowOpenSchema,
        activityLabel: (input) => `Requesting purchase approval at ${redactLocalText(String((input as { merchantName?: unknown })?.merchantName ?? 'merchant'), options?.getExtraSecrets?.())}`,
        execute: async (input, toolCtx) =>
          runPaymentTool(toolCtx, async () => {
            const sid = requireToolSessionId('payments_window_open', toolCtx);
            const parsed = toolWindowOpenSchema.parse(input);
            const data = await handleWindowOpen(
              {
                ...parsed,
                sessionId: sid,
                autoApproveStanding: false,
              },
              'payments_window_open',
            );
            return { data };
          }),
      });

      const toolWindowStatusSchema = z.object({
        windowId: z.string().trim().min(1).optional(),
      });
      ctx.registerTool?.({
        name: 'payments_window_status',
        description: 'Inspect the approval state of a purchase window by windowId or list recent purchase windows for the current owner session.',
        riskClass: 'read',
        inputSchema: toolWindowStatusSchema,
        activityLabel: (input) => {
          const wid = (input as { windowId?: unknown })?.windowId;
          return typeof wid === 'string' && wid.trim() ? `Checking purchase window ${wid.trim()}` : 'Listing purchase windows';
        },
        execute: async (input, toolCtx) =>
          runPaymentTool(toolCtx, async () => {
            const sid = resolveToolSessionId('payments_window_status', toolCtx);
            if (sid) assertVerifiedSession('payments_window_status', sid, false);
            const parsed = toolWindowStatusSchema.parse(input ?? {});
            if (parsed.windowId) {
              const win = getWindows().getWindow(parsed.windowId);
              if (!win || (sid && win.sessionId !== sid)) {
                throw new Error(`Purchase window "${parsed.windowId}" not found for this session.`);
              }
              return { data: { window: win, journal: getWindows().listJournal(win.id) } };
            }
            return { data: { windows: getWindows().listWindows(sid) } };
          }),
      });

      const toolFillCardSchema = checkoutFillCardSchema.omit({ sessionId: true });
      ctx.registerTool?.({
        name: 'payments_window_fill_card',
        description: 'Fill isolated encrypted card material into an owner-approved checkout page (strict containment; never reveals card numbers or CVV).',
        riskClass: 'admin',
        inputSchema: toolFillCardSchema,
        activityLabel: () => 'Filling approved payment form',
        execute: async (input, toolCtx) =>
          runPaymentTool(toolCtx, async () => {
            const sid = requireToolSessionId('payments_window_fill_card', toolCtx);
            const parsed = toolFillCardSchema.parse(input);
            const data = await handleCheckoutFillCard(
              { ...parsed, sessionId: sid },
              'payments_window_fill_card',
            );
            return { data, isError: !data.ok };
          }),
      });

      const toolSubmitOrderSchema = checkoutSubmitSchema.omit({ sessionId: true });
      ctx.registerTool?.({
        name: 'payments_window_submit_order',
        description: 'Verify approved terms on the checkout page, submit the final order once after owner approval and card fill, wait for the shop\'s answer, and record the purchase.',
        riskClass: 'admin',
        inputSchema: toolSubmitOrderSchema,
        activityLabel: () => 'Submitting approved checkout order',
        execute: async (input, toolCtx) =>
          runPaymentTool(toolCtx, async () => {
            const sid = requireToolSessionId('payments_window_submit_order', toolCtx);
            const parsed = toolSubmitOrderSchema.parse(input);
            const data = await handleCheckoutSubmit(
              { ...parsed, sessionId: sid },
              'payments_window_submit_order',
            );
            return { data, isError: data.status === 'refused' || data.status === 'failed' };
          }),
      });
    },
    dispose() {
      inFlightFillWindows.clear();
      inFlightFillPages.clear();
      inFlightSubmitWindows.clear();
      inFlightSubmitPages.clear();
      partialFillFailedWindows.clear();
      partialFillFailedPages.clear();
      partialFillPagesByWindow.clear();
      cardStore.clearAllEphemeralSecurityCodes();
      unregisterStoredSecrets?.();
      unregisterStoredSecrets = null;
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
export * from './taint-gate.ts';
