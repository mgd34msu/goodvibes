import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  calendarDayIn, chatsOf, defineModule, startOfDayIn, unrefTimer, userTimeZone, type GoodVibesModule, type SharedListHandle, type ShareList,
} from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { runSchemaMigrations } from '@goodvibes/kernel';
import { MOD_PAYMENTS_VAULT_MIGRATIONS } from './migrations.ts';
import { redactPaymentCards } from '@goodvibes/redaction';
import { NEXT_TRY_MS, regularJob } from '@goodvibes/sandbox';
import { MOD_PAYMENTS_OWNED_TABLES } from './batteries.ts';
import { BankChecks, joinCode, type BankCheck } from './bank-checks.ts';
import { BrowserCheckoutDriver, type SubmitOrderResult } from './browser-checkout-driver.ts';
import { hasCardData } from './card-data.ts';
import { CardMaterialStore, type CardSecretPort } from './card-material.ts';
import { CardMaterialRedactor, type CardFieldGuard } from './card-redaction.ts';
import { extractAndVerifyCheckout } from './checkout-extraction.ts';
import {
  assertAllowedApprovalTransport,
  assertAllowedCardEntryTransport,
  assertNoRawCardOrCvv,
  BANK_CUT_OFF,
  FILLING_IN,
  forTheUser,
  isWithoutRate,
  NOT_FILLED_IN,
  ORDER_CUT_OFF,
  ORDER_SENT,
  PurchaseWindowManager,
  sanitizePaymentLedgerText,
  type PaymentEntryTransport,
  type PurchaseWindowRecord,
} from './checkout-flow.ts';
import type { OrderAnswerTiming } from './order-result.ts';
import { repriceCheckout } from './checkout-repricing.ts';
import { ExchangeRates } from './exchange-rates.ts';
import { extractCanonicalHostname, receiverAt, registrableDomain, type CheckoutBrowserEngine, type ShopStep } from './fill-card.ts';
import {
  convertMinorUnitsToUsd,
  formatMinorUnits,
  ISO_4217_CURRENCY_RE,
  normalizeCurrencyCode,
  parseMinorUnits,
  stripInvisibleFormatChars,
} from './money.ts';
import { isOtherService, receiverOf, sayPageRefused, sayWhoGetsCard, type CardReceiver } from './payment-services.ts';
import { buysWithoutAnswer, PurchaseWaits, type PurchaseHost } from './purchase-approval.ts';
import { sharedPayments } from './shared-payments.ts';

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

/** A shop is the same one with and without it. */
const withoutWww = (host: string): string => (host.startsWith('www.') && registrableDomain(host.slice(4)) ? host.slice(4) : host);

/**
 * Payment containment store:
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
  /** Called when a card, an address, a limit for a shop or an entered purchase comes, changes or goes. */
  onListChanged: (() => void) | undefined;

  constructor(
    private readonly db: Database,
    private readonly redactor?: CardFieldGuard,
    /** The user's time zone, by which their days and months begin. */
    private readonly timeZone: () => string = () => userTimeZone(undefined),
  ) {
    runSchemaMigrations(this.db, 'mod-payments-vault', MOD_PAYMENTS_VAULT_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });
  }

  /** Text to keep, without the numbers of the cards that are stored here. */
  private withoutStoredCards(raw: string): string {
    const text = raw.trim();
    return this.redactor ? this.redactor.redact(text) : text;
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
    const label = this.withoutStoredCards(input.label);
    const brand = this.withoutStoredCards(input.brand);
    if (!label || !brand) throw new Error('Payment profile label and brand cannot be empty');

    const id = `pay_${randomUUID().slice(0, 10)}`;
    const createdAt = Date.now();
    this.db.query(
      'INSERT INTO mod_payment_profiles (id, label, brand, last4, exp_month, exp_year, spend_limit_usd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, label, brand, input.last4, input.expMonth, input.expYear, input.spendLimitUsd, createdAt);
    this.onListChanged?.();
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
    this.onListChanged?.();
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

  /** When the user's day or month began. */
  private startOf(start: 'day' | 'month', now: Date): number {
    const zone = this.timeZone();
    const today = calendarDayIn(zone, now);
    return startOfDayIn(zone, start === 'day' ? today : { ...today, day: 1 });
  }

  startOfToday(): number {
    return this.startOf('day', new Date());
  }

  /** What was spent with a card since the user's day or month began. */
  private spentUsdSince(profileId: string, start: 'day' | 'month', now: Date): number {
    const from = this.startOf(start, now);
    return this.db.query<{ total: number | null }, [string, number]>(
      'SELECT SUM(amount_usd) AS total FROM mod_payment_ledger WHERE profile_id = ? AND created_at >= ?',
    ).get(profileId, from)?.total ?? 0;
  }

  private static ceilUsdCents(amount: number): number {
    if (!Number.isFinite(amount) || amount <= 0) return 0;
    return Math.ceil(amount * 100 - 1e-9) / 100;
  }

  checkSpendCap(
    profileId: string,
    /** Missing for an amount in a currency without an exchange rate: the limits don't count it. */
    amountUsd: number | undefined,
    now = new Date(),
    options?: { readonly reservedUsd?: number | undefined; readonly couldRatesNotBeRead?: boolean | undefined },
  ): { readonly allowed: boolean; readonly reason: string; readonly resolvedAmountUsd?: number | undefined } {
    const profile = this.listProfiles().find((p) => p.id === profileId);
    if (!profile) return { allowed: false, reason: `Unknown payment profile: ${redactPaymentCards(profileId)}` };
    const today = calendarDayIn(this.timeZone(), now);
    if (profile.expYear < today.year || (profile.expYear === today.year && profile.expMonth < today.month)) {
      return { allowed: false, reason: `The card ending in ${profile.last4} has expired (${profile.expMonth}/${profile.expYear})` };
    }
    if (amountUsd === undefined) {
      const why = options?.couldRatesNotBeRead ? 'The exchange rates could not be read just now' : 'There is no exchange rate for this currency';
      return { allowed: true, reason: `${why}, so the amount doesn't count toward the limit of the card` };
    }
    if (amountUsd <= 0 || !Number.isFinite(amountUsd)) {
      return { allowed: false, reason: 'Invalid transaction amount' };
    }
    const dollars = (amount: number): string => `$${PaymentVaultStore.ceilUsdCents(amount).toFixed(2)}`;
    const limit = `the limit of $${profile.spendLimitUsd.toFixed(2)} a day for the card ending in ${profile.last4}`;
    if (amountUsd > profile.spendLimitUsd + 1e-9) {
      return { allowed: false, reason: `${dollars(amountUsd)} is more than ${limit}`, resolvedAmountUsd: amountUsd };
    }
    const rawDaily = this.spentUsdSince(profileId, 'day', now);
    const reserved = Math.max(0, options?.reservedUsd ?? 0);
    if (rawDaily + reserved + amountUsd > profile.spendLimitUsd + 1e-9) {
      const already = [
        ...(rawDaily > 0 ? [`${dollars(rawDaily)} bought today`] : []),
        ...(reserved > 0 ? [`${dollars(reserved)} for open purchases`] : []),
      ];
      return {
        allowed: false,
        reason: `With ${already.join(' and ')}, another ${dollars(amountUsd)} would go over ${limit}`,
        resolvedAmountUsd: amountUsd,
      };
    }
    return { allowed: true, reason: `Within ${limit}`, resolvedAmountUsd: amountUsd };
  }

  recordPurchase(input: {
    readonly profileId: string;
    readonly merchant: string;
    /** What counts toward the limits. An order in a currency without an exchange rate counts nothing. */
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
    const merchant = this.withoutStoredCards(input.merchant);
    const note = input.note ? this.withoutStoredCards(input.note) : undefined;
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
    this.onListChanged?.();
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
    this.recordPurchase({
      profileId: win.profileId,
      merchant: sanitizePaymentLedgerText(win.merchantName) || sanitizePaymentLedgerText(win.merchantDomain) || 'merchant',
      amountUsd: win.amountUsd,
      currency: win.currency,
      amountMinor: win.totalMinor,
      ...(win.fxRateToUsd !== undefined ? { fxRateToUsd: win.fxRateToUsd } : {}),
      note: sanitizePaymentLedgerText(`Window ${win.id}: ${win.summary}`),
      preReserved: true,
      windowId: win.id,
      unconfirmed,
    });
  }

  countsWindowOrder(windowId: string): boolean {
    return this.db.query('SELECT 1 FROM mod_payment_ledger WHERE window_id = ?').get(windowId) !== null;
  }

  isUnconfirmedOrder(windowId: string): boolean {
    return this.db.query('SELECT 1 FROM mod_payment_ledger WHERE window_id = ? AND unconfirmed = 1').get(windowId) !== null;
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

  budgetStatus(profileId: string, now = new Date(), limit = 25, offset = 0): {
    readonly dailySpentUsd: number;
    readonly monthlySpentUsd: number;
    readonly recent: PurchaseLedgerEntry[];
    /** How many purchases there are, of which `recent` may be only some. */
    readonly total: number;
  } {
    const recent = this.db.query<
      { id: string; profile_id: string; merchant: string; amount_usd: number; currency: string | null; amount_minor: number | null; fx_rate_to_usd: number | null; note: string | null; created_at: number; window_id: string | null; unconfirmed: number },
      [string, number, number]
    >('SELECT * FROM mod_payment_ledger WHERE profile_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?').all(profileId, limit, offset).map((r) => ({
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
      dailySpentUsd: PaymentVaultStore.ceilUsdCents(this.spentUsdSince(profileId, 'day', now)),
      monthlySpentUsd: PaymentVaultStore.ceilUsdCents(this.spentUsdSince(profileId, 'month', now)),
      recent,
      total: this.db.query<{ count: number }, [string]>('SELECT COUNT(*) AS count FROM mod_payment_ledger WHERE profile_id = ?').get(profileId)?.count ?? 0,
    };
  }

  /** An address as it is kept. Refused when it holds a card number. */
  private checkedAddress(addr: Omit<ShippingAddressRecord, 'id'>): Omit<ShippingAddressRecord, 'id'> {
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
      throw new Error('This address was not saved, because it has a card number in it. Take that out.');
    }
    const cleanField = (val: string, fieldName: string): string => {
      assertNoRawCardOrCvv(val, `shipping address ${fieldName}`);
      return this.withoutStoredCards(val);
    };
    return {
      label: cleanField(addr.label, 'label'),
      recipient: cleanField(addr.recipient, 'recipient'),
      street: cleanField(addr.street, 'street'),
      city: cleanField(addr.city, 'city'),
      region: cleanField(addr.region, 'region'),
      postalCode: cleanField(addr.postalCode, 'postalCode'),
      country: cleanField(addr.country, 'country'),
    };
  }

  addAddress(addr: Omit<ShippingAddressRecord, 'id'>): ShippingAddressRecord {
    const record = { id: `addr_${randomUUID().slice(0, 10)}`, ...this.checkedAddress(addr) };
    this.db.query(
      'INSERT INTO mod_shipping_addresses (id, label, recipient, street, city, region, postal_code, country) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(record.id, record.label, record.recipient, record.street, record.city, record.region, record.postalCode, record.country);
    this.onListChanged?.();
    return record;
  }

  updateAddress({ id, ...addr }: ShippingAddressRecord): ShippingAddressRecord {
    const record = { id, ...this.checkedAddress(addr) };
    const isThere = this.db.query(
      'UPDATE mod_shipping_addresses SET label = ?, recipient = ?, street = ?, city = ?, region = ?, postal_code = ?, country = ? WHERE id = ?',
    ).run(record.label, record.recipient, record.street, record.city, record.region, record.postalCode, record.country, id).changes > 0;
    if (!isThere) throw new Error('This address was deleted in the meantime. Add it as a new one if you still need it.');
    this.onListChanged?.();
    return record;
  }

  deleteAddress(id: string): boolean {
    const isDeleted = this.db.query('DELETE FROM mod_shipping_addresses WHERE id = ?').run(id).changes > 0;
    if (isDeleted) this.onListChanged?.();
    return isDeleted;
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

  /** A limit for a shop as it is kept. Refused when it is for no shop, or for a card that isn't there. */
  private checkedStandingRule(rule: Omit<StandingMerchantRule, 'id'>): Omit<StandingMerchantRule, 'id'> {
    if (!Number.isFinite(rule.maxAmountUsd) || rule.maxAmountUsd <= 0) {
      throw new Error('Standing rule maxAmountUsd must be a positive finite number');
    }
    const exists = this.db.query<{ id: string }, [string]>('SELECT id FROM mod_payment_profiles WHERE id = ?').get(rule.profileId);
    if (!exists) throw new Error('The card of this limit was deleted. Choose another one.');
    assertNoRawCardOrCvv(rule.merchantPattern, 'standing rule merchantPattern');
    if (this.redactor?.containsLiveMaterial(rule.merchantPattern)) {
      throw new Error('This limit was not saved, because the address of the shop has a card number in it. Take that out.');
    }
    const typed = this.withoutStoredCards(rule.merchantPattern).trim();
    const all = typed.startsWith('*.') ? '*.' : '';
    const address = typed.slice(all.length);
    // As it is copied from the browser, or only the name
    const domain = extractCanonicalHostname(address.includes('://') ? address : `https://${address}`);
    if (!registrableDomain(domain)) {
      throw new Error(`"${typed}" is not the address of one shop. Enter it such as shop.example.com, or *.example.com for all its addresses.`);
    }
    return { merchantPattern: `${all}${domain}`, maxAmountUsd: rule.maxAmountUsd, profileId: rule.profileId };
  }

  addStandingRule(rule: Omit<StandingMerchantRule, 'id'>): StandingMerchantRule {
    const record = { id: `mrule_${randomUUID().slice(0, 10)}`, ...this.checkedStandingRule(rule) };
    this.db.query('INSERT INTO mod_standing_merchants (id, merchant_pattern, max_amount_usd, profile_id) VALUES (?, ?, ?, ?)')
      .run(record.id, record.merchantPattern, record.maxAmountUsd, record.profileId);
    this.onListChanged?.();
    return record;
  }

  updateStandingRule({ id, ...rule }: StandingMerchantRule): StandingMerchantRule {
    const record = { id, ...this.checkedStandingRule(rule) };
    const isThere = this.db.query('UPDATE mod_standing_merchants SET merchant_pattern = ?, max_amount_usd = ?, profile_id = ? WHERE id = ?')
      .run(record.merchantPattern, record.maxAmountUsd, record.profileId, id).changes > 0;
    if (!isThere) throw new Error('This limit was deleted in the meantime. Add it as a new one if you still need it.');
    this.onListChanged?.();
    return record;
  }

  deleteStandingRule(id: string): boolean {
    const isDeleted = this.db.query('DELETE FROM mod_standing_merchants WHERE id = ?').run(id).changes > 0;
    if (isDeleted) this.onListChanged?.();
    return isDeleted;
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
   * The user's rule for a shop with this card. The rule for its own address counts, with or without `www.`, then that of
   * the nearest `*.` around it, and the highest amount of several for the same address. A rule for an address above it
   * counts when it is lower. Goes by the shop's domain only, never by the name it gives itself.
   */
  shopRule(merchantDomain: string, profileId: string): StandingMerchantRule | null {
    const canonical = extractCanonicalHostname(merchantDomain);
    if (!canonical || !registrableDomain(canonical)) return null;
    const host = withoutWww(canonical);
    let own: { readonly rule: StandingMerchantRule; readonly nearness: number } | undefined;
    let above: StandingMerchantRule | undefined;
    for (const rule of this.listStandingRules()) {
      if (rule.profileId !== profileId) continue;
      if (!Number.isFinite(rule.maxAmountUsd) || rule.maxAmountUsd <= 0) continue;
      const pattern = rule.merchantPattern.trim().toLowerCase().replace(/\.$/, '');
      const isForAll = pattern.startsWith('*.');
      const domain = isForAll ? pattern.slice(2) : withoutWww(pattern);
      if (!domain || !registrableDomain(domain)) continue;
      const isBelow = canonical.endsWith(`.${domain}`);
      if (isForAll ? isBelow || canonical === domain : host === domain) {
        const nearness = isForAll ? domain.length : Number.POSITIVE_INFINITY;
        const isNearer = !own || nearness > own.nearness || (nearness === own.nearness && rule.maxAmountUsd > own.rule.maxAmountUsd);
        if (isNearer) own = { rule, nearness };
      } else if (isBelow && (!above || rule.maxAmountUsd < above.maxAmountUsd)) {
        above = rule;
      }
    }
    if (own && (!above || own.rule.maxAmountUsd <= above.maxAmountUsd)) return own.rule;
    return above ?? null;
  }

  deleteProfile(id: string): boolean {
    this.db.query('DELETE FROM mod_standing_merchants WHERE profile_id = ?').run(id);
    const isDeleted = this.db.query('DELETE FROM mod_payment_profiles WHERE id = ?').run(id).changes > 0;
    if (isDeleted) this.onListChanged?.();
    return isDeleted;
  }
}

const ANSWER_NOT_READ = 'The order was sent, but the shop\'s answer could not be read.';

const WINDOWS_PER_PAGE = 50;

const nameOrder = (win: PurchaseWindowRecord): string => `${formatMinorUnits(win.totalMinor, win.currency)} at ${win.merchantName}`;

/** What the agent does about an order that was sent, as long as it is not known whether the shop took it. */
const openOrderSteps = (win: PurchaseWindowRecord): string =>
  `Don't buy this again before you know whether the shop took the order. Until then it counts toward the card's limit. Look in the shop first: in its list of orders, on the page the order was sent from, or in its mail. If the shop has the order, call payments_window_status with windowId "${win.id}" and orderPlaced true. If it does not, call it with orderPlaced false and the pageId of the shop's list of orders. If you can't find out, tell the user, who can settle it in the web app under Personal, Payments or in the terminal app under Purchases in the menu.`;

const sayOpenOrder = (win: PurchaseWindowRecord): string =>
  `The order for ${nameOrder(win)} (${win.summary}) was sent already. ${win.state === 'awaiting_security_code' ? BANK_CHECK_STEPS.replace('this windowId', `windowId "${win.id}"`) : openOrderSteps(win)}`;

const CHANGED_TOTAL_STEPS =
  'If the shop\'s total is another one now, run payments_checkout_verify with it, open the purchase again with payments_window_open and this window in replacesWindowId, then fill in the card and send the order.';

const nextPageSteps = (pageId: string | undefined): string =>
  `The purchase stays approved. Look at ${pageId === undefined ? 'the page' : `page "${pageId}"`} with browser_snapshot and go on there: fill in the card with payments_window_fill_card if it asks for one, and send the order with payments_window_submit_order.`;

const BANK_CHECK_STEPS =
  'Tell the user what the bank asks for; bankShows has what its page shows. In their banking app they confirm it there. A code, a password or a date they write in the chat is typed with payments_window_bank_check, with refs from browser_snapshot of the page in pageId. That also presses the bank\'s buttons and picks how to confirm, such as a code by SMS, which needs no word of the user. What only the user can do on the page itself, they can: ask them with browser_ask_user. Don\'t send the order again. When they say that they have confirmed it, call payments_window_status with this windowId to see whether the order went through.';

/** A result without what only the purchase needs of it. */
const forAgent = (res: SubmitOrderResult): SubmitOrderResult => ({ ...res, bank: undefined, sent: undefined });

export interface PaymentsRuntimeHandle {
  readonly store: PaymentVaultStore;
  readonly cardStore: CardMaterialStore;
  readonly redactor: CardMaterialRedactor;
  readonly windows: PurchaseWindowManager;
  /** This purchase of the assistant is asked about and made on another computer now, so it is over here. */
  readonly goesOnElsewhere: (windowId: string) => void;
  /** The user wrote in the chat of a session, which may answer a purchase that waits there, or the bank. */
  readonly userWrote: (sessionId: string, text: string) => void;
  /** The user wrote this some other way than as a message in the app, so it can be for the bank only. */
  readonly wroteForBank: (sessionId: string, text: string) => void;
  /** Where a code for a bank belongs that the user wrote somewhere else. */
  readonly chatForCode: (text: string, writtenIn: string | undefined) => { readonly chat: string } | 'several' | undefined;
  /** What was typed at a bank, for the logs to hide it. */
  readonly typedAtBank: () => readonly string[];
  /** Settles when what waited before a restart waits again. An answer before that decides a purchase the agent does not go on with. */
  readonly askedAgain: Promise<void>;
}

export function createPaymentsModule(
  db: Database,
  options?: {
    /** Asks the user about each purchase; without it a purchase only waits on the Payments page. */
    readonly purchaseHost?: PurchaseHost | undefined;
    /** The time zone in the user's profile, if there is one. */
    readonly getTimeZone?: (() => string | undefined) | undefined;
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
    readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
    readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
    readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
    readonly cardSecrets?: CardSecretPort | undefined;
    readonly redactor?: CardMaterialRedactor | undefined;
    readonly browserEngine?: (() => CheckoutBrowserEngine | undefined) | undefined;
    readonly resolveEntryTransport?: ((method: string) => PaymentEntryTransport) | undefined;
    /** Reads the file with the exchange rates. Without it, it is the one of the European Central Bank. */
    readonly readExchangeRates?: ((stop: AbortSignal) => Promise<string>) | undefined;
    readonly onReady?: ((handle: PaymentsRuntimeHandle | null) => void) | undefined;
    readonly orderAnswerTiming?: OrderAnswerTiming | undefined;
    /** For what the other machines of the group are to have too. */
    readonly shareList?: ShareList | undefined;
  },
): GoodVibesModule {
  let shared: readonly SharedListHandle[] = [];
  const tellOthers = (): void => { for (const list of shared) list.changed(); };
  let store: PaymentVaultStore | null = null;
  let windows: PurchaseWindowManager | null = null;
  let waits: PurchaseWaits | null = null;
  let unregisterStoredSecrets: (() => void) | null = null;
  const redactor = options?.redactor ?? new CardMaterialRedactor();
  const cardStore = new CardMaterialStore(options?.cardSecrets);
  const withoutCards = (text: string, sessionId?: string, pageId?: string): string => redactor.redact(redactPaymentCards(text), sessionId, pageId);

  const getStore = (): PaymentVaultStore => {
    if (!store) store = new PaymentVaultStore(db, redactor, () => userTimeZone(options?.getTimeZone?.()));
    return store;
  };
  const getWindows = (): PurchaseWindowManager => {
    if (!windows) {
      windows = new PurchaseWindowManager(db, cardStore, options?.judgmentPort, redactor, {
        onTransition: (win) => {
          waits?.settle(win);
          if (win.state === 'approved' || win.state === 'filling') readMissingRate(win);
          if (win.state === 'awaiting_security_code') return;
          const wasAtBank = bankChecks.get(win.id) !== undefined;
          endBankCheck(win.id);
          // Not within the change that stopped it, which may still be writing.
          if (wasAtBank && (win.state === 'denied' || win.state === 'cancelled')) queueMicrotask(() => { tellStoppedAtBank(win); });
        },
        onChanged: () => {
          options?.purchaseHost?.changed();
          tellOthers();
          watchTime();
        },
        onUnclearAnswer: (windowId) => waits?.leaveUnclear(windowId),
        onAnsweredByChannel: (win, text) => options?.purchaseHost?.tellByChannel(win, text, true),
      });
    }
    return windows;
  };
  const userWrote = (sessionId: string, text: string): void => {
    bankChecks.wrote(sessionId, text);
    waits?.userWrote(sessionId, text, options?.resolveEntryTransport?.('payments.windows.reply') ?? 'remote-unpaired');
  };
  const chatOf = (sessionId: string): string => options?.purchaseHost?.chatOf(sessionId) ?? sessionId;
  const bankChecks = new BankChecks(chatOf);
  /** The bank tool or the status looks at a bank's page for these right now. */
  const busyAtBank = new Set<string>();
  const endBankCheck = (windowId: string): void => {
    if (bankChecks.end(windowId)) options?.browserEngine?.()?.noteBankCheck?.(windowId);
  };
  /** The user stopped the order while the bank checked it: the agent mustn't go on with it, and they are told what that means. */
  const tellStoppedAtBank = (win: PurchaseWindowRecord): void => {
    const host = options?.purchaseHost;
    if (!host || host.isEnding()) return;
    host.goOn(
      win.sessionId,
      `The user stopped the payment for ${nameOrder(win)} (${win.summary}) while the bank was checking it. Type and press nothing more on the bank's page, and don't send the order again. Tell the user that it is stopped, and that they must not confirm it with the bank any more.`,
      `You stopped the payment of ${nameOrder(win)}`,
    );
    host.tellByChannel(win, `Stopped: the payment of ${nameOrder(win)}. Don't confirm it with your bank any more. Without that, the shop doesn't get the money.`, false);
  };
  const checkCard = (win: PurchaseWindowRecord): { readonly allowed: boolean; readonly reason: string } =>
    getStore().checkSpendCap(win.profileId, isWithoutRate(win) ? undefined : win.amountUsd, new Date(), {
      reservedUsd: getWindows().reservedUsdForProfile(win.profileId, win.id),
    });

  let exchangeRates: ExchangeRates | null = null;
  /** The rates never come from the agent, which could put an amount below the limits with them. */
  const getExchangeRates = (): ExchangeRates => {
    const s = getStore();
    exchangeRates ??= new ExchangeRates(db, () => s.startOfToday(), () => {
      getWindows().addMissingRates((currency) => exchangeRates?.keptToUsd(currency));
      waits?.limitsCame();
    }, options?.readExchangeRates);
    return exchangeRates;
  };
  /** Once more before it is ordered, without keeping the order waiting: with a rate the limits count it after all. */
  const readMissingRate = (win: PurchaseWindowRecord): void => {
    if (isWithoutRate(win)) void getExchangeRates().toUsd(win.currency).catch(() => { /* It is ordered without one. */ });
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
  /** For each open order the pages it can be answered on, each with its address when what it showed left the outcome open. */
  const answerPages = new Map<string, ReadonlyMap<string, string | undefined>>();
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
    answerPages.delete(windowId);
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

  const purchasesInHand = (): ReadonlySet<string> => new Set([...inFlightFillWindows, ...inFlightSubmitWindows, ...bankChecks.openIds()]);
  let isRunning = false;
  let nextEnd: ReturnType<typeof setTimeout> | undefined;
  const setNextEnd = regularJob('Looking when the time of a purchase is up', (waitWhenOver: number) => {
    clearTimeout(nextEnd);
    const at = isRunning ? getWindows().nextEnd(purchasesInHand()) : undefined;
    if (at === undefined) return;
    const left = at - Date.now();
    nextEnd = setTimeout(endOverdue, left > 0 ? left : waitWhenOver);
    unrefTimer(nextEnd);
  });
  const watchTime = (): void => { setNextEnd(0); };
  const endThem = regularJob('Ending the purchases whose time is up', () => {
    if (getWindows().endOverdue(purchasesInHand()) > 0) pruneStalePartialFillLocks();
  });
  /** A purchase that wasn't made in its time is over, and the lists say so at once. */
  const endOverdue = (): void => {
    endThem();
    setNextEnd(NEXT_TRY_MS);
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
      version: '4.7.1',
      kind: 'tool-pack',
      description: 'Payment cards with their CVV, stored encrypted, and purchases by the agent in the browser within the limit set per card',
      capabilities: [
        'payments.registerProfile',
        'payments.listProfiles',
        'payments.checkSpendCap',
        'payments.recordPurchase',
        'payments.budgetStatus',
        'payments.removePurchase',
        'payments.confirmPurchase',
        'payments.addresses.add',
        'payments.addresses.list',
        'payments.addresses.update',
        'payments.addresses.delete',
        'payments.standing.add',
        'payments.standing.list',
        'payments.standing.update',
        'payments.standing.delete',
        'payments.deleteProfile',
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
      const isKnownInDb = (sessionId: string): boolean => {
        if (!hasSessionsTable()) return true;
        try {
          const row = db.query<{ status: string }, [string]>(
            'SELECT status FROM sessions WHERE id = ?',
          ).get(sessionId);
          return row !== null && row.status !== 'closed';
        } catch {
          return false;
        }
      };
      const YOUR_PAYMENTS = 'your payments';
      /** Which chats may use the payments. Closed ones still see their purchases. */
      const chats = chatsOf({ ...options, isKnownSession: undefined }, YOUR_PAYMENTS);
      const openChats = chatsOf({ ...options, isKnownSession: options?.isKnownSession ?? isKnownInDb }, YOUR_PAYMENTS);
      const asCard = (profile: TokenizedPaymentProfile) => {
        const { hasStoredCard, hasSecurityCode } = cardStore.summarize(profile.id);
        return { ...profile, hasStoredCard, hasSecurityCode };
      };
      const listCards = () => getStore().listProfiles().map(asCard);
      const s = getStore();
      s.onListChanged = () => {
        ctx.listChanged?.('payments');
        tellOthers();
      };
      cardStore.onListChanged = s.onListChanged;
      const w = getWindows();
      /** Records what became of an order that was sent. One the shop does not have no longer counts. */
      const settleOrder = (windowId: string, state: 'confirmed' | 'cancelled' | 'approved', note: string): void => {
        db.transaction(() => {
          const win = w.getWindow(windowId);
          if (state !== 'confirmed') w.dropUnconfirmedOrder(windowId);
          else if (win) s.countWindowOrder(win, false);
          if (win?.state === 'submitted' || win?.state === 'awaiting_security_code') w.claimTransition(windowId, [win.state], state, note);
        })();
        if (state !== 'approved') clearPartialFillLocksForWindow(windowId);
      };
      /** Deletes a card with its stored number and CVV. Gives its open purchases, which are cancelled. */
      const deleteCard = (profileId: string): { readonly isDeleted: boolean; readonly cancelled: readonly PurchaseWindowRecord[] } => {
        const cancelled = w.cancelProfileWindows(profileId);
        pruneStalePartialFillLocks();
        cardStore.deleteCardMaterial(profileId);
        return { isDeleted: s.deleteProfile(profileId), cancelled };
      };
      const { shareList } = options ?? {};
      shared = shareList ? sharedPayments(db, {
        store: () => s,
        cards: cardStore,
        windows: () => w,
        deleteCard: (profileId) => { deleteCard(profileId); },
        dropOrder: (windowId) => settleOrder(windowId, 'cancelled', 'The order was not placed.'),
        onPut: () => {
          waits?.limitsCame();
          ctx.listChanged?.('payments');
          options?.purchaseHost?.changed();
        },
      }).map((list) => shareList(list)) : [];
      /** The window of an order the user settles, since nobody knows yet whether the shop took it. */
      const windowOfOpenOrder = (method: string, purchaseId: string): string => {
        assertAllowedApprovalTransport(options?.resolveEntryTransport?.(method) ?? 'remote-unpaired');
        const purchase = s.getPurchase(purchaseId);
        if (!purchase) throw new Error('This purchase no longer exists.');
        if (!purchase.unconfirmed || !purchase.windowId) throw new Error('This purchase is confirmed, so it stays in the count.');
        if (inFlightSubmitWindows.has(purchase.windowId)) throw new Error('The order is being sent right now. Try again in a moment.');
        return purchase.windowId;
      };
      const { cutOffOrders } = w.runRecoverySweep();
      isRunning = true;
      watchTime();
      if (cutOffOrders.length > 0) options?.purchaseHost?.tellCutOffOrders(cutOffOrders.map((win) => {
        const wasAtBank = win.resolutionNote === BANK_CUT_OFF;
        return {
          sessionId: win.sessionId,
          windowId: win.id,
          forAgent: wasAtBank
            ? `The bank was still checking the payment for ${nameOrder(win)} (${win.summary}) when GoodVibes ended. The bank's page is gone, so nothing can be typed there any more. ${openOrderSteps(win)}`
            : `The order for ${nameOrder(win)} (${win.summary}) was sent, but GoodVibes ended before the shop answered. ${openOrderSteps(win)}`,
          forUser: wasAtBank
            ? `GoodVibes ended while your bank was still checking the payment of ${nameOrder(win)}. The bank's page went with it, so it isn't known yet whether the order went through.`
            : `GoodVibes ended after the order for ${nameOrder(win)} was sent and before the shop answered, so it isn't known yet whether the shop took it.`,
          noteTold: () => w.noteCutOffTold(win),
        };
      }));
      unregisterStoredSecrets = redactor.registerStoredSecretProvider(() =>
        cardStore.collectRedactionValues(s.listProfiles().map((p) => p.id)),
      );
      if (options?.purchaseHost) {
        waits = new PurchaseWaits(w, {
          shopRule: (merchantDomain, profileId) => s.shopRule(merchantDomain, profileId),
          checkCard,
          cardOf: (profileId) => s.getProfile(profileId),
          whyNoRate: (currency) => getExchangeRates().couldNotBeRead()
            ? 'The exchange rates could not be read just now'
            : `There is no exchange rate for ${currency}`,
        }, options.purchaseHost);
      }
      for (const win of w.listAgentWaits()) readMissingRate(win);
      const askedAgain = waits?.resume() ?? Promise.resolve();
      options?.onReady?.({
        store: s,
        cardStore,
        redactor,
        windows: w,
        goesOnElsewhere: (windowId) => waits?.goesOnElsewhere(windowId),
        userWrote,
        wroteForBank: (sessionId, text) => bankChecks.wrote(sessionId, text),
        chatForCode: (text, writtenIn) => bankChecks.chatForCode(text, writtenIn),
        typedAtBank: () => bankChecks.typedTexts(),
        askedAgain,
      });
      ctx.registerRpc({
        method: 'payments.registerProfile',
        riskClass: 'admin',
        description: 'Register a card by its last four digits; its number and CVV are stored with payments.card.set',
        inputSchema: z.object({
          label: z.string().trim().min(1),
          brand: z.string().trim().min(1),
          last4: z.string().regex(/^\d{4}$/, 'last4 must be exactly 4 digits'),
          expMonth: z.number().int().min(1).max(12),
          expYear: z.number().int().min(2024).max(2099),
          spendLimitUsd: z.number().positive(),
        }).strict(),
        handler: async (p) => asCard(getStore().registerProfile(p)),
      });
      ctx.registerRpc({
        method: 'payments.listProfiles',
        riskClass: 'admin',
        description: 'List the cards, each with whether its number and its CVV are stored',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ profiles: listCards() }),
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
          let amountUsd: number | undefined = p.amountUsd;
          if (currency !== 'USD') {
            const minor = parseMinorUnits(p.amountUsd, currency);
            if (minor === null) return { allowed: false, reason: `${p.amountUsd} is no amount in ${currency}` };
            amountUsd = convertMinorUnitsToUsd(minor, currency, await getExchangeRates().toUsd(currency)) ?? undefined;
          }
          return getStore().checkSpendCap(p.profileId, amountUsd, new Date(), {
            reservedUsd: getWindows().reservedUsdForProfile(p.profileId),
            couldRatesNotBeRead: amountUsd === undefined && getExchangeRates().couldNotBeRead(),
          });
        },
      });
      ctx.registerRpc({
        method: 'payments.recordPurchase',
        riskClass: 'admin',
        description: 'Record a purchase of the user, so it counts toward the card\'s daily and monthly limit',
        inputSchema: z.object({
          profileId: z.string().min(1),
          merchant: z.string().trim().min(1),
          amountUsd: z.number().positive(),
          note: z.string().optional(),
          sessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => {
          const sessionId = openChats.ofCall(p.sessionId);
          if (redactor.containsLiveMaterial(JSON.stringify({ merchant: p.merchant, note: p.note }), sessionId)) {
            throw new Error('Refused payments.recordPurchase: live card material detected in purchase payload.');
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
        description: 'What was spent with a card today and this month, with its purchases page by page, the newest first',
        inputSchema: z.object({
          profileId: z.string().min(1),
          limit: z.number().int().min(1).max(1_000).optional(),
          offset: z.number().int().min(0).optional(),
        }),
        handler: async (p) => getStore().budgetStatus(p.profileId, undefined, p.limit, p.offset),
      });
      ctx.registerRpc({
        method: 'payments.removePurchase',
        riskClass: 'admin',
        description: 'Remove a purchase that was not confirmed and turned out not to have been placed, so it no longer counts toward the limit',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          const windowId = windowOfOpenOrder('payments.removePurchase', p.id);
          settleOrder(windowId, 'cancelled', 'The order was not placed.');
          return { removed: true, purchases: listed([w.getWindow(windowId)!]) };
        },
      });
      ctx.registerRpc({
        method: 'payments.confirmPurchase',
        riskClass: 'admin',
        description: 'Say that a purchase that was not confirmed was placed after all, so it is recorded as bought',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          const windowId = windowOfOpenOrder('payments.confirmPurchase', p.id);
          settleOrder(windowId, 'confirmed', 'The user recorded it as placed.');
          return { confirmed: true, purchases: listed([w.getWindow(windowId)!]) };
        },
      });
      const addressSchema = z.object({
        label: z.string().min(1), recipient: z.string().min(1), street: z.string().min(1),
        // Many countries have none
        city: z.string().min(1), region: z.string(), postalCode: z.string().min(1), country: z.string().min(1),
      });
      ctx.registerRpc({
        method: 'payments.addresses.add',
        riskClass: 'admin',
        description: 'Add a shipping address',
        inputSchema: addressSchema,
        handler: async (p) => getStore().addAddress(p),
      });
      ctx.registerRpc({
        method: 'payments.addresses.update',
        riskClass: 'admin',
        description: 'Change a shipping address. All of it is given again',
        inputSchema: addressSchema.extend({ id: z.string().min(1) }),
        handler: async (p) => getStore().updateAddress(p),
      });
      ctx.registerRpc({
        method: 'payments.addresses.delete',
        riskClass: 'admin',
        description: 'Delete a shipping address',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: getStore().deleteAddress(p.id) }),
      });
      ctx.registerRpc({
        method: 'payments.addresses.list',
        riskClass: 'admin',
        description: 'List saved shipping addresses',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ addresses: getStore().listAddresses() }),
      });
      const shopLimitSchema = z.object({ merchantPattern: z.string().min(1), maxAmountUsd: z.number().positive(), profileId: z.string().min(1) });
      /** With another limit, a purchase that waits may be bought without an answer now, or not any more. */
      const askedAnew = () => ({ purchases: listed(waits?.limitsChanged() ?? []) });
      ctx.registerRpc({
        method: 'payments.standing.add',
        riskClass: 'admin',
        description: 'Add a limit for a shop: at Max and YOLO, what costs more there is bought only when the user confirms it. The waiting purchases this changes stand in `purchases`',
        inputSchema: shopLimitSchema,
        handler: async (p) => ({ ...getStore().addStandingRule(p), ...askedAnew() }),
      });
      ctx.registerRpc({
        method: 'payments.standing.update',
        riskClass: 'admin',
        description: 'Change a limit for a shop. All of it is given again. The waiting purchases this changes stand in `purchases`',
        inputSchema: shopLimitSchema.extend({ id: z.string().min(1) }),
        handler: async (p) => ({ ...getStore().updateStandingRule(p), ...askedAnew() }),
      });
      ctx.registerRpc({
        method: 'payments.standing.delete',
        riskClass: 'admin',
        description: 'Delete a limit for a shop, so only the limit of the card counts there. The waiting purchases this changes stand in `purchases`',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: getStore().deleteStandingRule(p.id), ...askedAnew() }),
      });
      ctx.registerRpc({
        method: 'payments.standing.list',
        riskClass: 'admin',
        description: 'List the limits for shops',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ rules: getStore().listStandingRules() }),
      });
      ctx.registerRpc({
        method: 'payments.deleteProfile',
        riskClass: 'admin',
        description: 'Delete a card with its stored number and CVV. Its open purchases are cancelled, and stand in `purchases`',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          const { isDeleted, cancelled } = deleteCard(p.id);
          return { deleted: isDeleted, purchases: listed(cancelled) };
        },
      });

      // Isolated encrypted card material RPCs (never stored in SQLite, never echoed; transport derived server-side)
      ctx.registerRpc({
        method: 'payments.card.set',
        riskClass: 'admin',
        description: 'Store the number, name, expiry and CVV of a registered card encrypted in the vault (server-verified local transport only; returns the last four digits and whether a CVV is stored)',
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
        description: 'Whether a card and its CVV are stored, with the last four digits and the expiry date',
        inputSchema: z.object({ profileId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          chats.ofCall(p.sessionId);
          return cardStore.summarize(p.profileId);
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
        description: 'Store the CVV of a stored card, encrypted in the vault with the card (server-verified local transport only)',
        inputSchema: z.object({
          profileId: z.string().min(1),
          securityCode: z.string().regex(/^\d{3,4}$/),
          sessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => {
          const transport = options?.resolveEntryTransport?.('payments.card.setSecurityCode') ?? 'remote-unpaired';
          assertAllowedCardEntryTransport(transport);
          chats.ofCall(p.sessionId);
          if (!getStore().getProfile(p.profileId)) throw new Error(`Unknown payment profile: ${p.profileId}`);
          return cardStore.setSecurityCode(p.profileId, p.securityCode);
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
      });

      const handleCheckoutReprice = (
        p: Omit<z.infer<typeof checkoutRepriceSchema>, 'currency'> & { readonly currency?: string | undefined },
      ) => {
        openChats.ofCall(p.sessionId);
        const currency = normalizeCurrencyCode(p.currency);
        const approvedTotalMinor = parseMinorUnits(p.approvedTotal, currency);
        const newTotalMinor = parseMinorUnits(p.newTotal, currency);
        if (approvedTotalMinor === null || newTotalMinor === null) {
          throw new Error('Invalid approvedTotal or newTotal amount');
        }
        return repriceCheckout({ approvedTotalMinor, newTotalMinor, currency });
      };

      const windowOpenSchema = z.object({
        sessionId: z.string().trim().min(1),
        profileId: z.string().trim().min(1),
        merchantName: z.string().trim().min(1).refine((s) => stripInvisibleFormatChars(s).trim().length > 0, 'Must contain visible characters'),
        merchantDomain: z.string().trim().min(1).refine((s) => stripInvisibleFormatChars(s).trim().length > 0, 'Must contain visible characters'),
        checkoutUrl: z.string().trim().min(1).optional(),
        summary: z.string().trim().min(1).refine((s) => stripInvisibleFormatChars(s).trim().length > 0, 'Must contain visible characters'),
        totalMinor: z.number().int().positive().safe(),
        currency: currencyCodeSchema.default('USD'),
        shippingAddressId: z.string().trim().min(1).optional(),
        /** An open purchase of the same session that this one takes the place of, for example with the shop's new total. */
        replacesWindowId: z.string().trim().min(1).optional(),
        ttlMs: z.number().int().positive().optional(),
      });

      /** An open purchase whose order was not sent yet, so a new one can take its place. */
      const replaceableWindow = (windowId: string, sessionId: string): PurchaseWindowRecord => {
        const win = getWindows().getWindow(windowId);
        if (!win || win.sessionId !== sessionId) throw new Error(`Purchase window "${windowId}" not found for this session.`);
        if (inFlightFillWindows.has(windowId) || inFlightSubmitWindows.has(windowId)) {
          throw new Error(`Purchase window "${windowId}" is being filled in or sent right now, so it can't be replaced.`);
        }
        if (getStore().countsWindowOrder(windowId)) {
          throw new Error(`The order of purchase window "${windowId}" was sent already, so it can't be replaced.`);
        }
        return win;
      };

      /** The time counts only at a level that buys without an answer. */
      const asShown = (win: PurchaseWindowRecord): PurchaseWindowRecord => ({ ...win, buysAt: waits?.buysAt(win) });

      /** Purchases as the list of them shows them. */
      const listed = (wins: readonly PurchaseWindowRecord[]) => {
        const unconfirmed = getStore().unconfirmedOrders();
        return wins.map((win) => {
          const purchaseId = inFlightSubmitWindows.has(win.id) ? undefined : unconfirmed.get(win.id);
          const whoGetsCard = win.cardWentTo
            ? `The card went to ${win.cardWentTo}.`
            : win.cardGoesTo && win.state === 'pending_approval' ? sayWhoGetsCard(win.cardGoesTo, win.merchantDomain) : undefined;
          return {
            ...asShown(win),
            ...(whoGetsCard ? { whoGetsCard } : {}),
            ...(win.resolutionNote ? { resolutionNote: forTheUser(win.resolutionNote) } : {}),
            ...(purchaseId ? { unconfirmedPurchaseId: purchaseId } : {}),
          };
        });
      };
      /** After the user decided about a purchase: a page puts what stands in `purchases` into its list, and reads nothing again. */
      const withListed = (win: PurchaseWindowRecord) => ({ ...win, purchases: listed([win]) });

      /**
       * One that Max or YOLO bought without an answer needs the user's confirmation after all once the level has gone
       * down, as long as the order was not sent.
       */
      const assertLevelStillBuys = (win: PurchaseWindowRecord): void => {
        const host = options?.purchaseHost;
        if (win.buysAt === undefined || !host || buysWithoutAnswer(host.levelOf(win.sessionId))) return;
        throw new Error(`Nobody confirmed this purchase, and the autonomy level is lower now. Open it again with payments_window_open and replacesWindowId "${win.id}", so the user is asked.`);
      };

      /**
       * Who may get the card, by the page of the purchase that was looked at last of those that show it: a page of the shop
       * with frames that take a card, or a page of a payment service that the shop led to.
       */
      const receiversOnPages = async (sessionId: string, shopDomain: string): Promise<readonly CardReceiver[]> => {
        const engine = options?.browserEngine?.();
        if (!engine?.list || !engine.framesWithCardFields) return [];
        for (const { pageId, url } of [...engine.list(sessionId)].sort((a, b) => b.updatedAt - a.updatedAt)) {
          const page = receiverAt(engine, pageId, sessionId, url, shopDomain);
          if ('refused' in page) continue;
          const receivers = new Map<string, CardReceiver>(page.isShop ? [] : [[page.to, page]]);
          for (const frame of await engine.framesWithCardFields(pageId, sessionId).catch(() => [])) {
            const receiver = receiverOf(frame, shopDomain);
            if ('to' in receiver && receiver.to !== shopDomain) receivers.set(receiver.to, receiver);
          }
          if (receivers.size > 0) return [...receivers.values()];
        }
        return [];
      };
      /**
       * Why the purchase can't be made where the shop has led to: a page with fields for the card that may not get it. The
       * user isn't asked about it then.
       */
      const whyNotThere = async (sessionId: string, shopDomain: string): Promise<string | undefined> => {
        const engine = options?.browserEngine?.();
        const [last] = [...engine?.list?.(sessionId) ?? []].sort((a, b) => b.updatedAt - a.updatedAt);
        if (!engine?.originOfPage || !engine.observeCheckoutSnapshot || !last) return undefined;
        const { pageId, url } = last;
        const page = receiverAt(engine, pageId, sessionId, url, shopDomain);
        if (!('refused' in page) || page.refused !== 'unknown') return undefined;
        const isFromShop = engine.originOfPage(pageId, sessionId).sites.some((site) => registrableDomain(site) === registrableDomain(shopDomain));
        if (!isFromShop) return undefined;
        const takesCard = await engine.observeCheckoutSnapshot(pageId, sessionId).then(({ asks }) => asks?.includes('card'), () => false)
          || await engine.framesWithCardFields?.(pageId, sessionId).then((frames) => frames.length > 0, () => false);
        return takesCard ? sayPageRefused(page, shopDomain) : undefined;
      };
      /** By purchase, the service that would have got the card when it was not the one the user was asked with. */
      const otherServices = new Map<string, string>();

      const handleWindowOpen = async (
        p: Omit<z.infer<typeof windowOpenSchema>, 'currency'> & { readonly currency?: string | undefined },
        methodName = 'payments.windows.open',
        /** Given when the agent buys: the user is asked, and the call waits until it is decided. */
        agent?: { readonly signal?: AbortSignal | undefined },
      ): Promise<PurchaseWindowRecord> => {
        // Refuse raw PAN / CVV markers and live card material upfront, before anything is decided or stored
        assertNoRawCardOrCvv(p.merchantName, 'merchantName');
        assertNoRawCardOrCvv(p.merchantDomain, 'merchantDomain');
        assertNoRawCardOrCvv(p.summary, 'summary');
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

        const sessionId = openChats.ofCall(p.sessionId)!;
        const currency = normalizeCurrencyCode(p.currency);
        const fxRate = currency === 'USD' ? undefined : await getExchangeRates().toUsd(currency);
        // Without a rate the limits can't be compared, so it needs the user's confirmation at every level.
        const amountUsd = convertMinorUnitsToUsd(p.totalMinor, currency, fxRate) ?? undefined;

        const shippingAddr = p.shippingAddressId ? getStore().getAddress(p.shippingAddressId) : null;
        if (p.shippingAddressId && !shippingAddr) {
          throw new Error(`Unknown shipping address: ${p.shippingAddressId}`);
        }
        const otherService = p.replacesWindowId ? otherServices.get(p.replacesWindowId) : undefined;
        const receivers = otherService !== undefined
          ? [{ to: otherService, isShop: false }]
          : await receiversOnPages(sessionId, normalizedMerchantDomain);

        const open = agent && getWindows().findOpenOrder({ merchantDomain: normalizedMerchantDomain, totalMinor: p.totalMinor, currency, summary: p.summary });
        if (open) throw new Error(`Not bought. ${sayOpenOrder(open)}`);
        const problem = agent && await whyNotThere(sessionId, normalizedMerchantDomain);
        if (problem) throw new Error(`Not bought. ${problem}`);
        // The user stopped the reply meanwhile, so they aren't asked any more.
        agent?.signal?.throwIfAborted();
        const replaced = p.replacesWindowId ? replaceableWindow(p.replacesWindowId, sessionId) : undefined;
        const host = agent ? options?.purchaseHost : undefined;
        const level = host?.levelOf(sessionId);
        if (level === 'off') throw new Error('Not bought. Autonomy is Off, so the agent buys nothing.');
        const goesElsewhere = receivers.some((receiver) => isOtherService(replaced?.cardGoesTo, receiver));
        // The same purchase for the same or a lower total was decided on already.
        const decided = agent
          && replaced
          && !goesElsewhere
          && (replaced.state === 'approved' || replaced.state === 'filled')
          && (replaced.buysAt === undefined || (amountUsd !== undefined && (level === undefined || buysWithoutAnswer(level))))
          && replaced.expiresAt > Date.now()
          && replaced.profileId === p.profileId
          && replaced.currency === currency
          && replaced.totalMinor >= p.totalMinor
          && replaced.summary === p.summary.trim()
          && registrableDomain(replaced.merchantDomain) === registrableDomain(normalizedMerchantDomain)
          ? replaced
          : undefined;
        // Those the user was asked with count for as long as nobody is asked again.
        const cardGoesTo = decided?.cardGoesTo ?? (receivers.length > 0 ? receivers.map(({ to }) => to) : replaced?.cardGoesTo);

        if (agent && waits && !replaced) {
          const same = waits.findSame({
            sessionId,
            merchantDomain: normalizedMerchantDomain,
            profileId: p.profileId,
            totalMinor: p.totalMinor,
            currency,
            summary: p.summary,
          });
          if (same) return waits.decide(same, agent.signal);
        }

        // Reserve budget against daily spent + already-open windows
        const reservedUsd = getWindows().reservedUsdForProfile(p.profileId, replaced?.id);
        const cap = getStore().checkSpendCap(p.profileId, amountUsd, new Date(), { reservedUsd });
        if (!cap.allowed) throw new Error(cap.reason);

        if (replaced) waits?.forget(replaced.id);
        const buysAt = decided ? decided.buysAt : host && amountUsd !== undefined ? Date.now() + host.waitMs() : undefined;
        const win = db.transaction(() => {
          if (replaced && !isTerminalWindowState(replaced.state)) {
            getWindows().cancelWindow(replaced.id, goesElsewhere ? `Opened again, because the card goes to ${cardGoesTo?.join(' or ')}.` : 'Opened again with the shop\'s new total.');
          }
          const opened = getWindows().openWindow({
            sessionId,
            profileId: p.profileId,
            merchantName: p.merchantName,
            merchantDomain: normalizedMerchantDomain,
            summary: p.summary,
            totalMinor: p.totalMinor,
            currency,
            ...(amountUsd !== undefined ? { amountUsd } : {}),
            ...(fxRate !== undefined ? { fxRateToUsd: fxRate } : {}),
            ...(shippingAddr ? { shippingAddressId: shippingAddr.id } : {}),
            agentWaits: host !== undefined && !decided,
            ...(buysAt !== undefined ? { buysAt } : {}),
            ...(cardGoesTo !== undefined ? { cardGoesTo } : {}),
            ...(p.ttlMs !== undefined ? { ttlMs: p.ttlMs } : {}),
          });
          if (shippingAddr) {
            getWindows().recordJournal(opened.id, sessionId, 'shipping', `Shipping address: ${shippingAddr.label} (${shippingAddr.city}, ${shippingAddr.postalCode})`);
          }
          return decided
            ? getWindows().claimTransition(opened.id, ['pending_approval'], 'approved', `It was approved for ${formatMinorUnits(decided.totalMinor, currency)}, and the total did not go up.`)
            : opened;
        })();
        if (replaced) {
          clearPartialFillLocksForWindow(replaced.id);
          otherServices.delete(replaced.id);
        }
        return host && waits && !decided ? waits.decide(win, agent?.signal) : win;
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
        description: 'Whether a purchase can go on with the total the shop shows now, or has to be opened again with it',
        inputSchema: checkoutRepriceSchema,
        handler: async (p) => handleCheckoutReprice(p),
      });

      // Purchase window lifecycle, owner replies & boot recovery
      ctx.registerRpc({
        method: 'payments.windows.open',
        riskClass: 'admin',
        description: 'Open a purchase within the card\'s limit; it waits for the user\'s confirmation on the Payments page',
        inputSchema: windowOpenSchema,
        handler: async (p) => handleWindowOpen(p, 'payments.windows.open'),
      });
      ctx.registerRpc({
        method: 'payments.windows.list',
        riskClass: 'admin',
        description: 'List the purchases, the newest first, and with them every older one that needs something from the user. For older ones, give the nextCursor of the last answer in "through": everything down to that one comes again, and "limit" more',
        inputSchema: z.object({
          sessionId: z.string().trim().min(1).optional(),
          limit: z.number().int().nonnegative().optional(),
          through: z.string().trim().min(1).optional(),
        }).optional(),
        handler: async (p) => {
          const sessionId = chats.ofCall(p?.sessionId);
          // While the computer slept, the time went on and no timer ran.
          endOverdue();
          const manager = getWindows();
          const known = p?.through ? manager.countDownTo(p.through, sessionId) : 0;
          const more = known > 0 ? (p?.limit ?? WINDOWS_PER_PAGE) : (p?.limit || WINDOWS_PER_PAGE);
          const { items, nextCursor } = manager.pageOfWindows({ sessionId, limit: known + more });
          const onPage = new Set(items.map(({ id }) => id));
          return { windows: listed([...items, ...manager.windowsForTheUser(sessionId).filter(({ id }) => !onPage.has(id))]), nextCursor };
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
          return withListed(getWindows().approveWindow(p.windowId, p.note));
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
          return withListed(denied);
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
          const cancelled = getWindows().cancelWindow(p.windowId, p.note ?? 'The user cancelled it.');
          clearPartialFillLocksForWindow(p.windowId);
          return withListed(cancelled);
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
          const res = getWindows().runRecoverySweep(Date.now(), { excludeWindowIds: purchasesInHand() });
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

      const notApproved = (win: PurchaseWindowRecord | null, p: { readonly windowId: string; readonly sessionId: string }): Error =>
        new Error(win?.sessionId === p.sessionId && getStore().isUnconfirmedOrder(win.id)
          ? sayOpenOrder(win)
          : `Purchase window "${p.windowId}" is not actively approved for session "${p.sessionId}".`);

      const handleCheckoutFillCard = async (
        p: z.infer<typeof checkoutFillCardSchema>,
        methodName = 'payments.checkout.fillCard',
      ) => {
        openChats.ofCall(p.sessionId);
        const engine = options?.browserEngine?.();
        if (!engine) throw new Error('Browser module is not enabled; enable mod-browser to run browser checkout autofill.');
        const win = getWindows().getWindow(p.windowId);
        const decision = getWindows().toApprovedDecision(p.windowId);
        if (!win || !decision || !decision.active || decision.sessionId !== p.sessionId) throw notApproved(win, p);
        assertLevelStillBuys(win);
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
        getWindows().claimTransition(p.windowId, ['approved', 'filled'], 'filling', FILLING_IN);
        getWindows().recordJournal(p.windowId, p.sessionId, 'fill', `Filling payment fields on page ${p.pageId}`);
        inFlightFillWindows.add(p.windowId);
        inFlightFillPages.add(pageKey);
        const driver = new BrowserCheckoutDriver(engine, redactor, cardStore, options?.judgmentPort);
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
            getWindows().recordJournal(p.windowId, p.sessionId, 'fill:error', withoutCards(msg, p.sessionId, p.pageId));
            try {
              getWindows().claimTransition(p.windowId, ['filling'], 'approved', NOT_FILLED_IN);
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
            if (res.wouldGoTo !== undefined) otherServices.set(p.windowId, res.wouldGoTo);
            // Revert window back to approved so operator/retry isn't stuck in `filling`
            getWindows().recordJournal(p.windowId, p.sessionId, 'fill:refused', withoutCards(res.reason ?? NOT_FILLED_IN, p.sessionId, p.pageId));
            try {
              getWindows().claimTransition(p.windowId, ['filling'], 'approved', NOT_FILLED_IN);
            } catch {
              // Window was concurrently transitioned (e.g. cancelled/denied) while fillCard was in flight
            }
          } else {
            clearPartialFillLocksOnCleanFill(p.windowId, pageKey);
            getWindows().noteCardWentTo(p.windowId, res.wentTo);
            getWindows().recordJournal(p.windowId, p.sessionId, 'filled', `Filled: ${res.filled.join(', ')}${res.wentTo === undefined ? '' : `, at ${res.wentTo}`}`);
            try {
              getWindows().claimTransition(p.windowId, ['filling'], 'filled', 'The card is filled in. The order was not sent yet.');
            } catch {
              // Window was concurrently transitioned out of filling
            }
          }
          return res;
        } finally {
          inFlightFillWindows.delete(p.windowId);
          inFlightFillPages.delete(pageKey);
          watchTime();
        }
      };

      const checkoutSubmitSchema = z.object({
        windowId: z.string().min(1),
        sessionId: z.string().trim().min(1),
        pageId: z.string().min(1),
        submitRef: z.string().min(1),
        requireLiveCardFilled: z.boolean().optional().describe('false for a button that needs no card filled in, such as "Pay with PayPal" or one that leads on to the card fields'),
      });

      /** Remembers where an open order can be answered and what stands at these addresses now. */
      const noteAnswerPages = (win: PurchaseWindowRecord, canAnswer: readonly string[], engine: CheckoutBrowserEngine, driver: BrowserCheckoutDriver): void => {
        const pages = [...canAnswer, ...driver.windowsOpenedBy(canAnswer, win.sessionId, win.merchantDomain)];
        answerPages.set(win.id, new Map(pages.map((id) => [checkoutPageKey(win.sessionId, id), engine.getPageUrl(id)])));
      };

      /** The pages of a purchase that the bank checks stay open, and only the tool for it types and presses on the bank's. */
      const holdBankPages = (win: PurchaseWindowRecord): void => {
        const check = bankChecks.get(win.id);
        if (!check) return;
        const { order, place } = check;
        options?.browserEngine?.()?.noteBankCheck?.(win.id, {
          pages: [order.pageId, ...order.ledBy, ...(place ? [place.pageId] : [])],
          askedOn: place?.pageId,
          chat: chatOf(win.sessionId),
        });
      };

      /** The bank asks, and the purchase waits for that. The user is told once. */
      const openBankCheck = (win: PurchaseWindowRecord, { since, ...check }: NonNullable<SubmitOrderResult['bank']>): void => {
        bankChecks.open(win.id, check, since);
        holdBankPages(win);
        options?.purchaseHost?.tellOfBank({
          sessionId: win.sessionId,
          windowId: win.id,
          payment: nameOrder(win),
          bank: check.place && new URL(check.place.url).hostname,
          isOnlyOne: bankChecks.openIds().length === 1,
        });
      };

      const handleCheckoutSubmit = async (
        p: z.infer<typeof checkoutSubmitSchema>,
        methodName = 'payments.checkout.submit',
      ) => {
        openChats.ofCall(p.sessionId);
        const fillWith = methodName === 'payments_window_submit_order' ? 'payments_window_fill_card' : 'payments.checkout.fillCard';
        const engine = options?.browserEngine?.();
        if (!engine) throw new Error('Browser module is not enabled; enable mod-browser to submit browser checkouts.');
        const win = getWindows().getWindow(p.windowId);
        const decision = getWindows().toApprovedDecision(p.windowId);
        if (!win || !decision || !decision.active || decision.sessionId !== p.sessionId) throw notApproved(win, p);
        assertLevelStillBuys(win);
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
          const reason = `Refused ${methodName}: a prior card autofill on this checkout failed partway through; re-run ${fillWith} cleanly before submitting.`;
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
          const driver = new BrowserCheckoutDriver(engine, redactor, cardStore, options?.judgmentPort, options?.orderAnswerTiming);
          const preTerms = await driver.pageShowsApprovedTerms({ pageId: p.pageId, decision, submitRef: p.submitRef });
          if (!preTerms.ok) {
            getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', preTerms.reason);
            if (preTerms.isCardGone) redactor.clearFilledCardBinding(p.sessionId, p.pageId);
            const isAboutTotal = methodName === 'payments_window_submit_order' && preTerms.isAboutTotal;
            const reason = isAboutTotal ? `${preTerms.reason} ${CHANGED_TOTAL_STEPS}` : preTerms.reason;
            return { status: 'refused' as const, evaluatedBy: 'deterministic' as const, reason };
          }
          if (inFlightFillWindows.has(p.windowId) || inFlightFillPages.has(pageKey)) {
            const reason = `Refused ${methodName}: card autofill is still in progress for window "${p.windowId}" / page "${p.pageId}".`;
            getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', reason);
            throw new Error(reason);
          }
          // H-5: Re-check partial-fill lockout UNCONDITIONALLY after awaiting terms check.
          if (partialFillFailedWindows.has(p.windowId) || partialFillFailedPages.has(pageKey)) {
            const reason = `Refused ${methodName}: a prior card autofill on this checkout failed partway through; re-run ${fillWith} cleanly before submitting.`;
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
              const reason = `Card material armed on this checkout page was not filled for this purchase window and payment profile; run ${fillWith} for this window first.`;
              getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', reason);
              return { status: 'refused' as const, evaluatedBy: 'deterministic' as const, reason };
            }
            if (liveBinding.windowId !== p.windowId || liveBinding.profileId !== win.profileId) {
              const reason = `Card material armed on this checkout page belongs to a different purchase window or payment profile; run ${fillWith} for this window first.`;
              getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', reason);
              return { status: 'refused' as const, evaluatedBy: 'deterministic' as const, reason };
            }
          }
          if ((p.requireLiveCardFilled ?? true)) {
            if (!redactor.hasLiveMaterial(p.sessionId, p.pageId)) {
              const reason = `Card material was not armed on this checkout page prior to submission; run ${fillWith} for this window first. If the button needs no card, such as "Pay with PayPal" or one that leads on to the card fields, press it with requireLiveCardFilled false.`;
              getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', reason);
              return { status: 'refused' as const, evaluatedBy: 'deterministic' as const, reason };
            }
            if (!redactor.hasLiveCardForDecision(p.sessionId, p.pageId, p.windowId, win.profileId)) {
              const reason = `Card material was not filled for this purchase window and payment profile on this checkout page; run ${fillWith} for this window first.`;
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
            getWindows().recordJournal(p.windowId, p.sessionId, 'submit', `Submitting order via ref ${p.submitRef}`);
            getWindows().claimTransition(p.windowId, ['approved', 'filling', 'filled'], 'submitted', ORDER_SENT);
            getStore().countWindowOrder(liveWin, true);
          })();
          bankChecks.watch(p.windowId, p.sessionId);
          const canAnswer = [p.pageId, ...driver.pagesLeadingTo(p.pageId, p.sessionId, decision.approvedDomain)];
          answerPages.set(p.windowId, new Map(canAnswer.map((id) => [checkoutPageKey(p.sessionId, id), undefined])));
          // An answer that comes while GoodVibes ends is no answer: the page goes with it.
          const assertNotEnding = (): void => {
            if (options?.purchaseHost?.isEnding()) throw new Error(ORDER_CUT_OFF);
          };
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
            assertNotEnding();
            const safeErr = withoutCards(err instanceof Error ? err.message : 'Unexpected submit error', p.sessionId, p.pageId);
            getWindows().recordJournal(p.windowId, p.sessionId, 'submit:error', safeErr);
            getWindows().noteOutcome(p.windowId, ANSWER_NOT_READ);
            return {
              status: 'unclear' as const,
              evaluatedBy: 'deterministic' as const,
              reason: `${ANSWER_NOT_READ} (${safeErr}) ${openOrderSteps(win)}`,
            };
          }
          if (res.status === 'refused') {
            // This time the order was not sent. One that was sent before, up to a check by the bank, still counts.
            if (!sentBefore) getWindows().dropUnconfirmedOrder(p.windowId);
            getWindows().recordJournal(p.windowId, p.sessionId, 'submit:refused', res.reason);
            try {
              getWindows().claimTransition(p.windowId, ['submitted'], 'approved', 'The order was not sent. The agent can try again.');
            } catch {
              // Window was concurrently transitioned out of submitted
            }
          } else if (res.status === 'next_page') {
            db.transaction(() => {
              getWindows().claimTransition(p.windowId, ['submitted'], 'approved', res.reason);
              if (!sentBefore) getWindows().dropUnconfirmedOrder(p.windowId);
            })();
            return { ...forAgent(res), reason: `${res.reason} ${nextPageSteps(res.pageId === p.pageId ? undefined : res.pageId)}` };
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
              // Card/CVV redaction stays armed on the still-open checkout tab until
              // browser.close(pageId) or session end disarms it; only clear the window binding.
              redactor.clearFilledCardBinding(p.sessionId, p.pageId);
            }
          } else if (res.status === 'verification_required') {
            getWindows().claimTransition(p.windowId, ['submitted'], 'awaiting_security_code', res.reason);
            if (res.bank) openBankCheck(win, res.bank);
            return { ...forAgent(res), reason: `${res.reason} ${BANK_CHECK_STEPS}` };
          } else if (res.status === 'failed') {
            // Card/CVV redaction stays armed on the still-open checkout page until browser.close(pageId) disarms it.
            db.transaction(() => {
              getWindows().claimTransition(p.windowId, ['submitted'], 'cancelled', res.reason);
              getWindows().dropUnconfirmedOrder(p.windowId);
            })();
            clearPartialFillLocksForWindow(p.windowId);
          } else {
            assertNotEnding();
            getWindows().recordJournal(p.windowId, p.sessionId, `submit:${res.status}`, res.reason);
            getWindows().noteOutcome(p.windowId, res.reason);
            if (res.sent) bankChecks.lookLater(p.windowId, res.sent);
            noteAnswerPages(win, canAnswer, engine, driver);
            return { ...forAgent(res), reason: `${res.reason} ${openOrderSteps(win)}` };
          }
          return forAgent(res);
        } finally {
          inFlightSubmitWindows.delete(p.windowId);
          inFlightSubmitPages.delete(pageKey);
          watchTime();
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
      const chatOfTool = (toolCtx?: { readonly sessionId?: string | undefined }): string | undefined =>
        openChats.ofCall(toolCtx?.sessionId?.trim() || undefined);

      const buyingChat = (toolCtx?: { readonly sessionId?: string | undefined }): string => {
        const sid = chatOfTool(toolCtx);
        if (!sid) throw new Error('Something can only be bought from a chat.');
        return sid;
      };

      /** While the user has the browser, a step on the shop's page waits. What they did there may be what the step was meant for. */
      type StepCalls = Parameters<NonNullable<CheckoutBrowserEngine['views']>['beforeStep']>[1];
      const untilUserIsDone = async (sid: string, toolCtx: StepCalls): Promise<void> => {
        const was = await options?.browserEngine?.()?.views?.beforeStep(sid, toolCtx);
        if (!was?.wasBusy) return;
        throw new Error('The user did something in the browser since your last step, so this step was not done: they may have done themselves what it is for. Look at the page with browser_snapshot first, and at the purchase with payments_window_status. Then do only what is still to be done.');
      };
      /** Such a step. When the user takes over in its middle, nothing more of it is done, and it answers once they are done. */
      const onShopPage = async <T>(sid: string, { signal, onProgress }: StepCalls, act: () => Promise<T>): Promise<T> => {
        const views = options?.browserEngine?.()?.views;
        if (!views) return act();
        const step: ShopStep = { chat: sid, signal, onProgress, isOnlyForNow: true };
        try {
          return await views.inStep(step, act);
        } finally {
          if (step.isCutShort) {
            await untilUserIsDone(sid, { signal, onProgress });
            throw new Error('The user has taken the browser over in the middle of this step, and has handed it back without doing anything there. The rest of the step was not done. Look at the page with browser_snapshot, and at the purchase with payments_window_status. Then do what is still to be done.');
          }
        }
      };

      const scrubToolOutputValue = (value: unknown, sidHint: string | undefined): unknown => {
        if (typeof value === 'string') return withoutCards(value, sidHint);
        if (Array.isArray(value)) {
          return value.map((item) => scrubToolOutputValue(item, sidHint));
        }
        if (value && typeof value === 'object') {
          const out: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(value)) {
            out[k] = scrubToolOutputValue(v, sidHint);
          }
          return out;
        }
        return value;
      };

      const runPaymentTool = async (
        toolCtx: { readonly sessionId?: string | undefined } | undefined,
        fn: () => Promise<{ readonly data: unknown; readonly isError?: boolean | undefined }>,
      ): Promise<{ readonly output: string; readonly isError?: boolean }> => {
        const sidHint = toolCtx?.sessionId?.trim() || options?.resolveCallerSessionId?.()?.trim() || undefined;
        try {
          const { data, isError } = await fn();
          const scrubbed = scrubToolOutputValue(data, sidHint);
          const serialized = JSON.stringify(scrubbed);
          return isError ? { output: serialized, isError: true } : { output: serialized };
        } catch (err) {
          const rawMsg = err instanceof Error ? err.message : String(err);
          return { output: withoutCards(rawMsg, sidHint), isError: true };
        }
      };

      ctx.registerTool?.({
        name: 'payments_profiles_list',
        description: 'List the user\'s cards: label, brand, last four digits, expiry date, spending limit, and whether the number (hasStoredCard) and the CVV (hasSecurityCode) are stored. Without the number nothing can be bought with a card; without the CVV only in shops that don\'t ask for one. The user enters both in the web app under Personal, Payments or in the terminal app under Purchases in the menu, Cards.',
        riskClass: 'read',
        inputSchema: z.object({}),
        activityLabel: () => 'Listing the cards',
        execute: async (_input, toolCtx) =>
          runPaymentTool(toolCtx, async () => {
            chatOfTool(toolCtx);
            return { data: { profiles: listCards() } };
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
            chatOfTool(toolCtx);
            return { data: { addresses: getStore().listAddresses() } };
          }),
      });

      const toolVerifySchema = checkoutExtractSchema.extend({
        shippingAddressId: z.string().trim().min(1).optional(),
        profileId: z.string().trim().min(1).optional(),
      });
      ctx.registerTool?.({
        name: 'payments_checkout_verify',
        description: 'Check a checkout before opening the purchase: adds up the items, discounts, shipping, tax and fees and compares them with the stated total. Leave out a tax that the prices already include, and give the currency of the shop as its three letters, such as EUR. Give the card in profileId, and the shippingAddressId if you will open the purchase with one. The answer has in openWith the values for payments_window_open.',
        riskClass: 'read',
        inputSchema: toolVerifySchema,
        activityLabel: (input) => `Verifying checkout at ${String((input as { merchantName?: unknown })?.merchantName ?? 'merchant')}`,
        execute: async (input, toolCtx) =>
          runPaymentTool(toolCtx, async () => {
            const sid = chatOfTool(toolCtx);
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
            if (!receipt.ok || !sid) return { data: receipt };
            // So that opening the purchase doesn't have to wait for the rate.
            void getExchangeRates().toUsd(receipt.currency).catch(() => { /* asked again when it is opened */ });
            const merchantDomain = extractCanonicalHostname(parsed.merchantDomain) ?? parsed.merchantDomain;
            const [open] = getWindows().openOrdersAt(merchantDomain);

            const cards = getStore().listProfiles();
            const profileId = parsed.profileId ?? (cards.length === 1 ? cards[0]!.id : undefined);
            return {
              data: {
                ...receipt,
                openWith: {
                  ...(profileId ? { profileId } : {}),
                  merchantName: parsed.merchantName,
                  merchantDomain,
                  summary: receipt.items.map((i) => `${i.quantity} x ${i.name}`).join(', '),
                  totalMinor: receipt.statedTotalMinor,
                  currency: receipt.currency,
                  ...(parsed.shippingAddressId ? { shippingAddressId: parsed.shippingAddressId } : {}),
                },
                next: open
                  ? `${sayOpenOrder(open)} If this is another purchase, go on with payments_window_open and these values.`
                  : 'Go on with payments_window_open and these values.',
              },
            };
          }),
      });

      const toolRepriceSchema = checkoutRepriceSchema.omit({ sessionId: true });
      ctx.registerTool?.({
        name: 'payments_checkout_reprice',
        description: 'Compare the total a purchase was opened with (approvedTotal) to the one the shop shows now (newTotal). An order is sent only for the total the purchase was opened with. If it changed, open the purchase again with the new total and replacesWindowId.',
        riskClass: 'read',
        inputSchema: toolRepriceSchema,
        activityLabel: () => 'Comparing the total',
        execute: async (input, toolCtx) =>
          runPaymentTool(toolCtx, async () => {
            const sessionId = chatOfTool(toolCtx);
            return { data: handleCheckoutReprice({ ...toolRepriceSchema.parse(input), sessionId }) };
          }),
      });

      const toolWindowOpenSchema = windowOpenSchema.omit({ sessionId: true, ttlMs: true });
      ctx.registerTool?.({
        name: 'payments_window_open',
        description: 'Open a purchase once the shop shows the final total with shipping and tax: the card (profileId), the shop, what is bought and the total. Keep the shop\'s page open, on the step with the card fields if it shows the total there: the user is told who gets the card. Take the values from openWith of payments_checkout_verify. This call asks the user and waits for the answer, which can take minutes. At Max and YOLO the purchase is approved without an answer once the time is up, within the user\'s limits. So don\'t ask the user yourself, neither before it nor after. When it is approved, go on to the end: payments_window_fill_card, then payments_window_submit_order. When it isn\'t, you get the reason. If the shop shows another total later, open it again with that total, the same summary and this window in replacesWindowId.',
        riskClass: 'admin',
        inputSchema: toolWindowOpenSchema,
        activityLabel: (input) => `Opening the purchase at ${String((input as { merchantName?: unknown })?.merchantName ?? 'the shop')}`,
        execute: async (input, toolCtx) =>
          runPaymentTool(toolCtx, async () => {
            const sid = buyingChat(toolCtx);
            const parsed = toolWindowOpenSchema.parse(input);
            const win = await handleWindowOpen({ ...parsed, sessionId: sid }, 'payments_window_open', { signal: toolCtx.signal });
            return {
              data: {
                ...win,
                next: win.state === 'approved'
                  ? 'Approved. Fill the card in with payments_window_fill_card, then send the order with payments_window_submit_order. Nothing more is asked.'
                  : 'It waits for the user\'s confirmation, in the web app under Personal, Payments or in the terminal app under Purchases in the menu.',
              },
            };
          }),
      });

      const isOpenOrder = (windowId: string): boolean => !inFlightSubmitWindows.has(windowId) && getStore().isUnconfirmedOrder(windowId);

      /** What a page of the shop shows about an order that was sent. Gives the reason when it leaves that open. */
      const readSentOrder = async (win: PurchaseWindowRecord, sessionId: string, pageId: string): Promise<string | undefined> => {
        const { engine, driver } = shopReader();
        const pages = answerPages.get(win.id);
        const key = checkoutPageKey(sessionId, pageId);
        const url = pages?.get(key);
        // An answer without a clear outcome stands at its address. After the bank's check the shop goes on to another one.
        const isAnswer = pages?.has(key) === true
          && (win.state === 'awaiting_security_code' || (url !== undefined && url === engine.getPageUrl(pageId)));
        const res = await driver.readOrderPage(pageId, sessionId, win, isAnswer);
        if (!isOpenOrder(win.id)) return undefined;
        if (res.status !== 'confirmed' && res.status !== 'failed') {
          getWindows().recordJournal(win.id, win.sessionId, 'order:read', res.reason);
          return res.reason;
        }
        settleOrder(win.id, res.status === 'confirmed' ? 'confirmed' : 'cancelled', res.reason);
        redactor.clearFilledCardBinding(sessionId, pageId);
        return undefined;
      };

      /** The agent has looked in the shop whether it has an order that was sent. Gives how the agent goes on. */
      const settleByAgent = async (win: PurchaseWindowRecord, sessionId: string, isPlaced: boolean, pageId: string | undefined): Promise<string> => {
        if (!isOpenOrder(win.id)) throw new Error('This order is settled already, or it is being sent right now.');
        if (isPlaced) {
          settleOrder(win.id, 'confirmed', 'The agent found the order in the shop.');
          return 'It is recorded as bought. Don\'t order it again.';
        }
        if (!pageId) throw new Error('Give the pageId of the shop\'s list of orders as well. The list is read before the order stops counting.');
        const list = await shopReader().driver.readOrderList(pageId, sessionId, win);
        if (!isOpenOrder(win.id)) throw new Error('This order was settled in the meantime.');
        if (!list.isMissing) {
          getWindows().recordJournal(win.id, win.sessionId, 'order:list', list.reason);
          return `The order still counts. ${list.reason} ${openOrderSteps(win)}`;
        }
        const isStillApproved = win.sessionId === sessionId && win.expiresAt > Date.now();
        settleOrder(win.id, isStillApproved ? 'approved' : 'cancelled', 'The shop did not have the order, so it was not placed.');
        return isStillApproved
          ? 'The shop does not have the order, so it no longer counts. The purchase is still approved: open the shop\'s checkout again, fill in the card with payments_window_fill_card and send the order with payments_window_submit_order, both with this windowId.'
          : 'The shop does not have the order, so it no longer counts. If it is still to be bought, open the purchase again with payments_window_open.';
      };

      const shopReader = (): { readonly engine: CheckoutBrowserEngine; readonly driver: BrowserCheckoutDriver } => {
        const engine = options?.browserEngine?.();
        if (!engine) throw new Error('Browser module is not enabled; enable mod-browser to read the shop\'s page.');
        return { engine, driver: new BrowserCheckoutDriver(engine, redactor, cardStore, options?.judgmentPort, options?.orderAnswerTiming) };
      };

      /** Records what came of the bank's check, and gives how the agent goes on. */
      const keepBankAnswer = (win: PurchaseWindowRecord, { order }: BankCheck, res: SubmitOrderResult): SubmitOrderResult => {
        // What is unclear only because GoodVibes ends is told after the next start.
        if (res.status === 'unclear' && options?.purchaseHost?.isEnding()) throw new Error(BANK_CUT_OFF);
        if (!isOpenOrder(win.id) || w.getWindow(win.id)?.state !== 'awaiting_security_code') return forAgent(res);
        if (res.status === 'confirmed' || res.status === 'failed') {
          settleOrder(win.id, res.status === 'confirmed' ? 'confirmed' : 'cancelled', res.reason);
          redactor.clearFilledCardBinding(win.sessionId, order.pageId);
          return forAgent(res);
        }
        if (res.status === 'verification_required') {
          bankChecks.goOn(win.id, res.bank?.place);
          holdBankPages(win);
          return { ...forAgent(res), reason: `${res.reason} ${BANK_CHECK_STEPS}` };
        }
        if (res.status !== 'unclear') return forAgent(res);
        w.leaveBank(win.id, res.reason);
        bankChecks.watch(win.id, win.sessionId);
        bankChecks.lookLater(win.id, order);
        const { engine, driver } = shopReader();
        noteAnswerPages(win, [order.pageId, ...order.ledBy], engine, driver);
        return { ...forAgent(res), reason: `${res.reason} ${openOrderSteps(win)}` };
      };

      /** What the bank shows for a purchase by now, or nothing when it isn't asking. Its pages belong to the chat that bought. */
      const lookAtBank = async (win: PurchaseWindowRecord, sessionId: string): Promise<SubmitOrderResult | undefined> => {
        if (chatOf(sessionId) !== chatOf(win.sessionId) || busyAtBank.has(win.id)) return undefined;
        const check = bankChecks.get(win.id);
        const open = bankChecks.openOrder(win.id);
        if (!check && !open) return undefined;
        busyAtBank.add(win.id);
        try {
          const { driver } = shopReader();
          if (check) return keepBankAnswer(win, check, await driver.readBankCheck(check, win.sessionId, win));
          const found = open && await driver.findBankCheck(open.sent, win.sessionId, win);
          if (!open || !isOpenOrder(win.id) || w.getWindow(win.id)?.state !== 'submitted') return undefined;
          if (!found?.bank) {
            bankChecks.lookLater(win.id, open.sent);
            return undefined;
          }
          w.claimTransition(win.id, ['submitted'], 'awaiting_security_code', found.reason);
          openBankCheck(win, { ...found.bank, since: open.at });
          return { ...forAgent(found), reason: `${found.reason} ${BANK_CHECK_STEPS}` };
        } finally {
          busyAtBank.delete(win.id);
        }
      };

      const noSuchPurchase = (windowId: string): Error => new Error(`Purchase window "${windowId}" not found for this session.`);

      const toolWindowStatusSchema = z.object({
        windowId: z.string().trim().min(1).optional(),
        pageId: z.string().trim().min(1).optional(),
        orderPlaced: z.boolean().optional(),
        cursor: z.string().trim().min(1).optional().describe('For the older purchases of the list: the nextCursor of the last answer'),
      });
      ctx.registerTool?.({
        name: 'payments_window_status',
        description: 'See where a purchase stands, by its windowId, or list the purchases of this session, the newest first. For an order the bank checks, for example after the user confirmed the payment in their banking app, it reads what the bank and the shop show by now. When an order was sent and its outcome is still open otherwise, give the pageId of the shop\'s page as well: the page is read, and the purchase is recorded if the order went through. When you have looked in the shop whether it has the order, say so with orderPlaced: true records it as bought, and false needs the pageId of the shop\'s list of orders.',
        riskClass: 'read',
        inputSchema: toolWindowStatusSchema,
        activityLabel: (input) => {
          const wid = (input as { windowId?: unknown })?.windowId;
          return typeof wid === 'string' && wid.trim() ? `Checking purchase window ${wid.trim()}` : 'Listing purchase windows';
        },
        execute: async (input, toolCtx) =>
          runPaymentTool(toolCtx, async () => {
            const sid = chatOfTool(toolCtx);
            const parsed = toolWindowStatusSchema.parse(input ?? {});
            endOverdue();
            if (parsed.windowId) {
              const win = getWindows().getWindow(parsed.windowId);
              // Any session can look for an open order, since none buys the same again before it is settled.
              if (!win || (sid && win.sessionId !== sid && !isOpenOrder(win.id))) throw noSuchPurchase(parsed.windowId);
              let next: string | undefined;
              let atBank: SubmitOrderResult | undefined;
              if (sid && parsed.orderPlaced !== undefined) {
                next = await settleByAgent(win, sid, parsed.orderPlaced, parsed.pageId);
              } else if (sid && isOpenOrder(win.id)) {
                atBank = await lookAtBank(win, sid);
                // The pages the order can be answered on were read with that.
                const isRead = atBank !== undefined && parsed.pageId !== undefined
                  && (parsed.pageId === atBank.pageId || answerPages.get(win.id)?.has(checkoutPageKey(sid, parsed.pageId)) === true);
                const onPage = parsed.pageId && !isRead && isOpenOrder(win.id) ? await readSentOrder(win, sid, parsed.pageId) : undefined;
                if (isOpenOrder(win.id)) next = atBank?.reason ?? onPage;
              }
              return {
                data: {
                  window: asShown(getWindows().getWindow(win.id) ?? win),
                  next,
                  pageId: atBank?.pageId,
                  bankShows: atBank?.bankShows,
                  journal: getWindows().listJournal(win.id),
                },
              };
            }
            const { items, nextCursor } = getWindows().pageOfWindows({ sessionId: sid, cursor: parsed.cursor, limit: WINDOWS_PER_PAGE });
            // The user answers the bank in the chat, also when an agent of it buys.
            const ofAgents = parsed.cursor || !sid ? [] : bankChecks.openIds().flatMap((id) => {
              const win = getWindows().getWindow(id);
              return win && win.sessionId !== sid && chatOf(win.sessionId) === sid ? [win] : [];
            });
            return {
              data: {
                windows: [...ofAgents, ...items].map(asShown),
                ...(nextCursor ? { nextCursor, next: 'There are older ones. For them, call this again with that cursor.' } : {}),
              },
            };
          }),
      });

      const toolFillCardSchema = checkoutFillCardSchema.omit({ sessionId: true });
      ctx.registerTool?.({
        name: 'payments_window_fill_card',
        description: 'Fill the card of an approved purchase into the shop\'s payment page. In selectors, name each field by its ref from browser_snapshot, also the one for the CVV if the page has it. Fields of a known payment service such as Stripe are filled in as well, in its frame on the shop\'s page or on a page or in a window of it that the shop led to. The card goes nowhere else, and you never see the number or the CVV. Then send the order with payments_window_submit_order.',
        riskClass: 'admin',
        inputSchema: toolFillCardSchema,
        activityLabel: () => 'Filling in the card',
        execute: async (input, toolCtx) =>
          runPaymentTool(toolCtx, async () => {
            const sid = buyingChat(toolCtx);
            const parsed = toolFillCardSchema.parse(input);
            await untilUserIsDone(sid, toolCtx);
            const data = await onShopPage(sid, toolCtx, () => handleCheckoutFillCard(
              { ...parsed, sessionId: sid },
              'payments_window_fill_card',
            ));
            return { data, isError: !data.ok };
          }),
      });

      const toolSubmitOrderSchema = checkoutSubmitSchema.omit({ sessionId: true });
      ctx.registerTool?.({
        name: 'payments_window_submit_order',
        description: 'Send the order of an approved purchase, once, after the card is filled in; submitRef is the shop\'s order button, or the one in the frame that the card was filled into. Before the card is filled in it is for a button that pays without one or leads on to the card fields, such as "Pay with PayPal", with requireLiveCardFilled false; that one can also be in a frame of a known payment service. The page or that frame has to show the total the purchase was opened with. Waits for the shop\'s answer and records the purchase. With the status next_page nothing was ordered yet, and the payment goes on on the page in pageId. Nothing has to be asked before it.',
        riskClass: 'admin',
        inputSchema: toolSubmitOrderSchema,
        activityLabel: () => 'Sending the order',
        execute: async (input, toolCtx) =>
          runPaymentTool(toolCtx, async () => {
            const sid = buyingChat(toolCtx);
            const parsed = toolSubmitOrderSchema.parse(input);
            await untilUserIsDone(sid, toolCtx);
            const data = await onShopPage(sid, toolCtx, () => handleCheckoutSubmit(
              { ...parsed, sessionId: sid },
              'payments_window_submit_order',
            ));
            return { data, isError: data.status === 'refused' || data.status === 'failed' };
          }),
      });

      const toolBankCheckSchema = z.object({
        windowId: z.string().trim().min(1),
        pageId: z.string().trim().min(1).describe('The page the bank asks on'),
        code: z.string().trim().min(1).max(200).optional().describe('The code, password or date for the bank, as the user wrote it'),
        codeRef: z.string().trim().min(1).optional().describe('The field it goes into'),
        choiceRef: z.string().trim().min(1).optional().describe('A choice to be marked, or a list'),
        choice: z.string().trim().min(1).max(200).optional().describe('What to choose in a list'),
        buttonRef: z.string().trim().min(1).optional().describe('The button to press'),
      });
      ctx.registerTool?.({
        name: 'payments_window_bank_check',
        description: 'Do what the user\'s bank asks for when it checks the payment of an order that was sent. In this order, each only if given: types a code, a password or a date (code into codeRef), makes a choice (choiceRef), presses a button (buttonRef). Take the refs from browser_snapshot of the page the bank asks on. Typed is only what the user wrote in the chat since the bank asked, and never the card\'s number, expiry date or CVV; if they haven\'t written it, tell them what the bank asks for. "Continue" or how to confirm, such as a code by SMS, you can pick yourself. Waits for what comes of it and records the purchase. When the bank doesn\'t take a code, tell the user what it says and wait for another one.',
        riskClass: 'admin',
        inputSchema: toolBankCheckSchema,
        activityLabel: () => 'Answering the bank',
        execute: async (input, toolCtx) =>
          runPaymentTool(toolCtx, async () => {
            const sid = buyingChat(toolCtx);
            const { windowId, pageId, code: given, codeRef, choiceRef, choice, buttonRef } = toolBankCheckSchema.parse(input);
            await untilUserIsDone(sid, toolCtx);
            const code = given && joinCode(given);
            const win = getWindows().getWindow(windowId);
            if (!win || chatOf(win.sessionId) !== chatOf(sid)) throw noSuchPurchase(windowId);
            const check = win.state === 'awaiting_security_code' ? bankChecks.get(windowId) : undefined;
            if (!check) {
              throw new Error(`The bank isn't checking this purchase now, so nothing was typed or pressed.${isOpenOrder(windowId) ? ' Call payments_window_status with this windowId to see whether it asks by now.' : ''}`);
            }
            if ((code === undefined) !== (codeRef === undefined)) throw new Error('Give code and codeRef together.');
            if (choice !== undefined && choiceRef === undefined) throw new Error('Give choiceRef with choice.');
            if (!codeRef && !choiceRef && !buttonRef) throw new Error('Give codeRef with code, choiceRef or buttonRef.');
            if (code !== undefined) {
              if (hasCardData(code) || redactor.containsLiveMaterial(code, win.sessionId) || cardStore.isOfCard(win.profileId, code)) {
                throw new Error('This is the card\'s number, expiry date or CVV. A bank doesn\'t ask for that in its check, so it was not typed. Tell the user what the page asks for.');
              }
              const written = bankChecks.isWritten(windowId, code);
              if (!written) throw new Error('The user has not written this in the chat since the bank asked, so nothing was typed. Tell them what the bank asks for, and type only what they write.');
              if (written === 'typed') throw new Error('This was typed at the bank already. Tell the user what the bank\'s page says. If it wants another code, wait until they write one.');
            }
            if (busyAtBank.has(windowId)) throw new Error('The bank\'s page is being read by another call right now, so nothing was typed or pressed. Try again in a moment.');
            busyAtBank.add(windowId);
            try {
              const did = [code !== undefined ? 'type what the user wrote' : '', choiceRef ? 'make a choice' : '', buttonRef ? 'press a button' : ''].filter(Boolean).join(', ');
              getWindows().recordJournal(windowId, win.sessionId, 'bank:step', `At the bank: ${did}.`);
              const data = await onShopPage(sid, toolCtx, async () => keepBankAnswer(win, check, await shopReader().driver.answerBank(check, win.sessionId, win, {
                pageId,
                field: code !== undefined && codeRef ? { ref: codeRef, text: code } : undefined,
                choice: choiceRef ? { ref: choiceRef, option: choice } : undefined,
                button: buttonRef ? { ref: buttonRef } : undefined,
              }, () => { if (code !== undefined) bankChecks.noteTyped(windowId, code, given); })));
              return { data, isError: data.status === 'refused' || data.status === 'failed' };
            } finally {
              busyAtBank.delete(windowId);
            }
          }),
      });
    },
    dispose() {
      isRunning = false;
      clearTimeout(nextEnd);
      for (const list of shared) list.stop();
      shared = [];
      for (const windowId of bankChecks.openIds()) endBankCheck(windowId);
      bankChecks.clear();
      busyAtBank.clear();
      inFlightFillWindows.clear();
      inFlightFillPages.clear();
      inFlightSubmitWindows.clear();
      inFlightSubmitPages.clear();
      partialFillFailedWindows.clear();
      partialFillFailedPages.clear();
      partialFillPagesByWindow.clear();
      answerPages.clear();
      waits?.dispose();
      waits = null;
      unregisterStoredSecrets?.();
      unregisterStoredSecrets = null;
      options?.onReady?.(null);
      exchangeRates?.dispose();
      exchangeRates = null;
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
export * from './payment-services.ts';
export * from './purchase-approval.ts';
