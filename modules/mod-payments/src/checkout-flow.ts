import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import type { JudgmentPort } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import { paymentReplyBattery, securityCodeReplyBattery } from './batteries.ts';
import type { CardMaterialStore } from './card-material.ts';
import { safeDecodePercent, type CardFieldGuard } from './card-redaction.ts';
import { extractCanonicalHostname, registrableDomain, type ApprovedCheckoutDecision } from './fill-card.ts';
import { formatMinorUnits, minorUnitsToUsd, normalizeCurrencyCode, stripInvisibleFormatChars, type MinorUnits } from './money.ts';

export type PaymentEntryTransport = 'local-cli' | 'local-webui' | 'paired-channel' | 'remote-unpaired' | 'agent-tool';

export type PurchaseWindowState =
  | 'pending_approval'
  | 'approved'
  | 'awaiting_security_code'
  | 'filling'
  | 'filled'
  | 'submitted'
  | 'confirmed'
  | 'denied'
  | 'cancelled'
  | 'expired'
  | 'aborted_on_boot';

export interface PurchaseWindowRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly profileId: string;
  readonly merchantName: string;
  readonly merchantDomain: string;
  readonly summary: string;
  readonly totalMinor: MinorUnits;
  readonly currency: string;
  readonly amountUsd: number;
  readonly fxRateToUsd?: number | undefined;
  readonly verificationId?: string | undefined;
  readonly shippingAddressId?: string | undefined;
  readonly standingRuleId?: string | undefined;
  readonly exposedSession?: boolean | undefined;
  readonly state: PurchaseWindowState;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly resolvedAt?: number | undefined;
  readonly resolutionNote?: string | undefined;
}

export interface CheckoutVerificationRecord {
  readonly id: string;
  readonly sessionId?: string | undefined;
  readonly merchantDomain: string;
  readonly merchantName: string;
  readonly totalMinor: MinorUnits | null;
  readonly currency: string;
  readonly itemDigest?: string | undefined;
  readonly approved: boolean;
  readonly shippingAddressId?: string | undefined;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly consumedAt?: number | undefined;
}

export function computeVerificationItemDigest(item: string, quantity: number): string {
  const normalizedItem = item.trim().toLowerCase().replace(/\s+/g, ' ');
  const normalizedQty = Number.isFinite(quantity) ? Math.trunc(quantity) : 0;
  return createHash('sha256').update(`${normalizedItem}::${normalizedQty}`).digest('hex');
}

export interface CheckoutJournalEntry {
  readonly id: string;
  readonly windowId: string;
  readonly sessionId: string;
  readonly phase: string;
  readonly detail: string;
  readonly createdAt: number;
}

export interface OwnerReplyOutcome {
  readonly handled: boolean;
  readonly windowId?: string | undefined;
  readonly action: 'approved' | 'denied' | 'security_code_accepted' | 'aborted' | 'ignored';
  readonly evaluatedBy: 'deterministic' | 'system-one';
  readonly reason: string;
}

const TRUSTED_CARD_ENTRY_TRANSPORTS = new Set<PaymentEntryTransport>(['local-cli', 'local-webui']);
const TRUSTED_APPROVAL_TRANSPORTS = new Set<PaymentEntryTransport>(['local-cli', 'local-webui', 'paired-channel']);
const RAW_PAN_SEP = '(?:%(?:25)?(?:20|2[dDbBfFcCeE]|5[fF]|7[cC])|[\\s\\u00A0.\\-\\u2010-\\u2015\\u2212_+/|,\\u00AD\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u206F\\uFEFF\\p{Cf}])';
const RAW_PAN_GLOBAL_RE = new RegExp(`\\d(?:${RAW_PAN_SEP}{0,3}\\d){11,18}`, 'giu');
const IPV4_QUAD_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const CVV_MARKER_REPLY_RE = /(?:^|[^a-z0-9])(?:cvv2?|cvc2?|csc|cid|security[\s_-]*code)(?:$|[^a-z0-9]|(?=\d{3,4}(?:$|[^0-9])))/i;
const STANDALONE_CODE_PUNCT_RE = /^\d{3,4}[.!?]*$/;
const OTP_OR_CVV_DIGITS_RE = /(?<![\d$€£¥₹₩]|\d[.,])\d{3,8}(?!\d|[.,]\d)/g;
const OTP_GROUPED_DIGITS_RE = /(?<![\d$€£¥₹₩]|\d[.,])(?:\d{3,4}[\s-]\d{3,4}|\d(?:[\s-]\d){2,7})(?!\d|[.,]\d)/g;

function safeDecodePercentForPan(value: string): string {
  return safeDecodePercent(value, 3);
}

function hasRawPan(value: string): boolean {
  const candidates = [value];
  const cleaned = stripInvisibleFormatChars(value);
  if (cleaned !== value) candidates.push(cleaned);
  const decodedRaw = safeDecodePercentForPan(cleaned);
  if (decodedRaw !== cleaned && decodedRaw !== value) candidates.push(decodedRaw);
  const decodedClean = stripInvisibleFormatChars(decodedRaw);
  if (decodedClean !== decodedRaw && decodedClean !== cleaned && decodedClean !== value) candidates.push(decodedClean);
  for (const candidate of candidates) {
    for (const m of candidate.matchAll(RAW_PAN_GLOBAL_RE)) {
      if (!IPV4_QUAD_RE.test(m[0])) return true;
    }
  }
  return false;
}

const TERMINAL_WINDOW_STATES: ReadonlySet<PurchaseWindowState> = new Set<PurchaseWindowState>([
  'confirmed',
  'denied',
  'cancelled',
  'expired',
  'aborted_on_boot',
]);

const ALLOWED_WINDOW_TRANSITIONS: Readonly<Record<PurchaseWindowState, ReadonlySet<PurchaseWindowState>>> = {
  pending_approval: new Set<PurchaseWindowState>(['approved', 'awaiting_security_code', 'denied', 'cancelled', 'expired']),
  awaiting_security_code: new Set<PurchaseWindowState>(['approved', 'denied', 'cancelled', 'expired']),
  approved: new Set<PurchaseWindowState>(['filling', 'submitted', 'awaiting_security_code', 'denied', 'cancelled', 'expired']),
  filling: new Set<PurchaseWindowState>(['approved', 'filled', 'submitted', 'awaiting_security_code', 'denied', 'cancelled', 'aborted_on_boot']),
  filled: new Set<PurchaseWindowState>(['filling', 'submitted', 'awaiting_security_code', 'denied', 'cancelled', 'expired']),
  submitted: new Set<PurchaseWindowState>(['confirmed', 'approved', 'awaiting_security_code', 'cancelled', 'aborted_on_boot']),
  confirmed: new Set<PurchaseWindowState>(),
  denied: new Set<PurchaseWindowState>(),
  cancelled: new Set<PurchaseWindowState>(),
  expired: new Set<PurchaseWindowState>(),
  aborted_on_boot: new Set<PurchaseWindowState>(),
};

const CANCELLABLE_WINDOW_STATES: readonly PurchaseWindowState[] = [
  'pending_approval',
  'awaiting_security_code',
  'approved',
  'filling',
  'filled',
];

export function assertNoRawCardOrCvv(value: string, field: string): void {
  const cleaned = stripInvisibleFormatChars(value);
  const decoded = stripInvisibleFormatChars(safeDecodePercentForPan(cleaned));
  if (
    hasRawPan(value)
    || CVV_MARKER_REPLY_RE.test(value)
    || CVV_MARKER_REPLY_RE.test(cleaned)
    || CVV_MARKER_REPLY_RE.test(decoded)
  ) {
    throw new Error(`Refused sensitive payment card PAN or CVV data in "${field}"`);
  }
}

const CVV_MARKER_SANITIZE_RE =
  /(?<![a-z0-9])(?:cvv2?|cvc2?|csc|cid|security[\s_-]*code)(?:(?:[\s:=_-]*\d{3,4}(?![0-9]))|(?![a-z0-9]))/gi;

/**
 * Defense-in-depth sanitizer for confirmed real-money ledger entries so a completed charge
 * can never fail to persist into `mod_payment_ledger` due to PAN/CVV-like patterns.
 */
export function sanitizePaymentLedgerText(value: string, extraSecrets?: readonly string[]): string {
  const cleaned = stripInvisibleFormatChars(redactLocalText(value, extraSecrets));
  let out = cleaned.replace(RAW_PAN_GLOBAL_RE, (m) => (IPV4_QUAD_RE.test(m) ? m : '[REDACTED_CARD]'));
  if (/%[0-9a-fA-F]{2}/.test(out)) {
    const decoded = stripInvisibleFormatChars(safeDecodePercentForPan(out));
    if (decoded !== out && (hasRawPan(decoded) || CVV_MARKER_REPLY_RE.test(decoded))) {
      out = decoded.replace(RAW_PAN_GLOBAL_RE, (m) => (IPV4_QUAD_RE.test(m) ? m : '[REDACTED_CARD]'));
    }
  }
  // Normalize existing [REDACTED_CVV] placeholders before CVV marker stripping so they are
  // never corrupted into [REDACTED_[REDACTED_CODE]] and always pass assertNoRawCardOrCvv.
  out = out.replace(/\[REDACTED_CVV\]/gi, '[REDACTED_CODE]');
  return out.replace(CVV_MARKER_SANITIZE_RE, '[REDACTED_CODE]').trim();
}

export function isAllowedCardEntryTransport(transport: PaymentEntryTransport): boolean {
  return TRUSTED_CARD_ENTRY_TRANSPORTS.has(transport);
}

export function isAllowedApprovalTransport(transport: PaymentEntryTransport): boolean {
  return TRUSTED_APPROVAL_TRANSPORTS.has(transport);
}

/**
 * Entry-policy guard lifted from v3 `platform/payments/entry-policy.ts`:
 * Two strictly separate axes that MUST NEVER be merged:
 * - ENTERING card details / CVV: ONLY `local-cli` or `local-webui` — NEVER remote messaging channels
 *   (`paired-channel` like Telegram/Slack/Discord), unpaired remotes, or agent tool arguments.
 * - ANSWERING (approving/declining a purchase): `local-cli`, `local-webui`, OR `paired-channel`.
 */
export function assertAllowedCardEntryTransport(transport: PaymentEntryTransport): void {
  if (!TRUSTED_CARD_ENTRY_TRANSPORTS.has(transport)) {
    throw new Error(`Refused sensitive payment card/CVV entry over untrusted transport "${transport}" (must be local-cli or local-webui; remote messaging channels are never permitted for card material).`);
  }
}

export function assertAllowedApprovalTransport(transport: PaymentEntryTransport): void {
  if (!TRUSTED_APPROVAL_TRANSPORTS.has(transport)) {
    throw new Error(`Refused payment approval reply over untrusted transport "${transport}" (must be local-cli, local-webui, or paired-channel).`);
  }
}

/**
 * Persisted checkout window, owner-reply inbox, and crash-recovery journal lifted from v3:
 * - `mod_payment_windows`: tracks every owner approval window & expiration.
 * - `mod_payment_checkout_journal`: append-only phase audit log (NEVER stores PAN/CVV).
 * - `runRecoverySweep()`: marks interrupted `filling` / expired `pending_approval` windows cleanly on boot.
 */
export class PurchaseWindowManager {
  constructor(
    private readonly db: Database,
    private readonly cardStore?: CardMaterialStore,
    private readonly judgmentPort?: () => JudgmentPort | undefined,
    private readonly redactor?: CardFieldGuard,
    private readonly getExtraSecrets?: () => readonly string[],
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_payment_windows (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        merchant_name TEXT NOT NULL,
        merchant_domain TEXT NOT NULL,
        summary TEXT NOT NULL,
        total_minor INTEGER NOT NULL,
        currency TEXT NOT NULL,
        amount_usd REAL NOT NULL DEFAULT 0,
        fx_rate_to_usd REAL,
        verification_id TEXT,
        shipping_address_id TEXT,
        standing_rule_id TEXT,
        exposed_session INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        resolved_at INTEGER,
        resolution_note TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_payment_windows_session ON mod_payment_windows(session_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS mod_payment_checkout_journal (
        id TEXT PRIMARY KEY,
        window_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        phase TEXT NOT NULL,
        detail TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_payment_journal_window ON mod_payment_checkout_journal(window_id, created_at ASC);
      CREATE TABLE IF NOT EXISTS mod_payment_verifications (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        merchant_domain TEXT NOT NULL,
        merchant_name TEXT NOT NULL,
        total_minor INTEGER,
        currency TEXT NOT NULL,
        item_digest TEXT,
        approved INTEGER NOT NULL,
        shipping_address_id TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER
      );
    `);
    this.ensureWindowColumns();
  }

  private ensureWindowColumns(): void {
    const cols = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(mod_payment_windows)').all().map((c) => c.name),
    );
    const addIfMissing = (name: string, ddl: string): void => {
      if (!cols.has(name)) {
        this.db.exec(`ALTER TABLE mod_payment_windows ADD COLUMN ${ddl}`);
      }
    };
    addIfMissing('amount_usd', 'amount_usd REAL NOT NULL DEFAULT 0');
    addIfMissing('fx_rate_to_usd', 'fx_rate_to_usd REAL');
    addIfMissing('verification_id', 'verification_id TEXT');
    addIfMissing('shipping_address_id', 'shipping_address_id TEXT');
    addIfMissing('standing_rule_id', 'standing_rule_id TEXT');
    addIfMissing('exposed_session', 'exposed_session INTEGER NOT NULL DEFAULT 0');
    const verCols = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(mod_payment_verifications)').all().map((c) => c.name),
    );
    if (!verCols.has('consumed_at')) {
      this.db.exec('ALTER TABLE mod_payment_verifications ADD COLUMN consumed_at INTEGER');
    }
    if (!verCols.has('session_id')) {
      this.db.exec('ALTER TABLE mod_payment_verifications ADD COLUMN session_id TEXT');
    }
    if (!verCols.has('item_digest')) {
      this.db.exec('ALTER TABLE mod_payment_verifications ADD COLUMN item_digest TEXT');
    }
  }

  private mapWindow(row: {
    id: string;
    session_id: string;
    profile_id: string;
    merchant_name: string;
    merchant_domain: string;
    summary: string;
    total_minor: number;
    currency: string;
    amount_usd?: number | null;
    fx_rate_to_usd?: number | null;
    verification_id?: string | null;
    shipping_address_id?: string | null;
    standing_rule_id?: string | null;
    exposed_session?: number | null;
    state: string;
    created_at: number;
    expires_at: number;
    resolved_at: number | null;
    resolution_note: string | null;
  }): PurchaseWindowRecord {
    const amountUsd = typeof row.amount_usd === 'number' && row.amount_usd > 0
      ? row.amount_usd
      : (row.currency === 'USD' ? minorUnitsToUsd(row.total_minor) : 0);
    return {
      id: row.id,
      sessionId: row.session_id,
      profileId: row.profile_id,
      merchantName: row.merchant_name,
      merchantDomain: row.merchant_domain,
      summary: row.summary,
      totalMinor: row.total_minor,
      currency: row.currency,
      amountUsd,
      ...(row.fx_rate_to_usd !== null && row.fx_rate_to_usd !== undefined ? { fxRateToUsd: row.fx_rate_to_usd } : {}),
      ...(row.verification_id ? { verificationId: row.verification_id } : {}),
      ...(row.shipping_address_id ? { shippingAddressId: row.shipping_address_id } : {}),
      ...(row.standing_rule_id ? { standingRuleId: row.standing_rule_id } : {}),
      ...(row.exposed_session ? { exposedSession: true } : {}),
      state: row.state as PurchaseWindowState,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      ...(row.resolved_at !== null ? { resolvedAt: row.resolved_at } : {}),
      ...(row.resolution_note !== null ? { resolutionNote: row.resolution_note } : {}),
    };
  }

  recordVerification(input: {
    readonly sessionId?: string | undefined;
    readonly merchantDomain: string;
    readonly merchantName: string;
    readonly totalMinor: MinorUnits | null;
    readonly currency?: string | undefined;
    readonly item?: string | undefined;
    readonly quantity?: number | undefined;
    readonly itemDigest?: string | undefined;
    readonly approved: boolean;
    readonly shippingAddressId?: string | undefined;
    readonly ttlMs?: number | undefined;
  }): CheckoutVerificationRecord {
    const id = `pver_${randomUUID().slice(0, 10)}`;
    const now = Date.now();
    // Prune expired verification rows on write so the table stays bounded
    this.db.query('DELETE FROM mod_payment_verifications WHERE expires_at <= ?').run(now);
    const expiresAt = now + Math.max(60_000, Math.min(input.ttlMs ?? 15 * 60_000, 60 * 60_000));
    const currency = normalizeCurrencyCode(input.currency);
    const merchantDomain = input.merchantDomain.trim().toLowerCase();
    const rawMerchantName = redactLocalText(input.merchantName.trim(), this.getExtraSecrets?.());
    const merchantName = this.redactor ? this.redactor.redact(rawMerchantName) : rawMerchantName;
    const sessionId = input.sessionId?.trim() || undefined;
    const itemDigest = input.itemDigest
      ?? (input.item !== undefined ? computeVerificationItemDigest(input.item, input.quantity ?? 1) : undefined);
    this.db.query(
      `INSERT INTO mod_payment_verifications
       (id, session_id, merchant_domain, merchant_name, total_minor, currency, item_digest, approved, shipping_address_id, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      sessionId ?? null,
      merchantDomain,
      merchantName,
      input.totalMinor,
      currency,
      itemDigest ?? null,
      input.approved ? 1 : 0,
      input.shippingAddressId ?? null,
      now,
      expiresAt,
    );
    return {
      id,
      ...(sessionId ? { sessionId } : {}),
      merchantDomain,
      merchantName,
      totalMinor: input.totalMinor,
      currency,
      ...(itemDigest ? { itemDigest } : {}),
      approved: input.approved,
      ...(input.shippingAddressId ? { shippingAddressId: input.shippingAddressId } : {}),
      createdAt: now,
      expiresAt,
    };
  }

  getVerification(verificationId: string): CheckoutVerificationRecord | null {
    const row = this.db.query<
      {
        id: string; session_id: string | null; merchant_domain: string; merchant_name: string; total_minor: number | null;
        currency: string; item_digest: string | null; approved: number; shipping_address_id: string | null; created_at: number; expires_at: number;
        consumed_at: number | null;
      },
      [string]
    >('SELECT * FROM mod_payment_verifications WHERE id = ?').get(verificationId);
    if (!row) return null;
    return {
      id: row.id,
      ...(row.session_id ? { sessionId: row.session_id } : {}),
      merchantDomain: row.merchant_domain,
      merchantName: row.merchant_name,
      totalMinor: row.total_minor,
      currency: row.currency,
      ...(row.item_digest ? { itemDigest: row.item_digest } : {}),
      approved: row.approved === 1,
      ...(row.shipping_address_id ? { shippingAddressId: row.shipping_address_id } : {}),
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      ...(row.consumed_at !== null && row.consumed_at !== undefined ? { consumedAt: row.consumed_at } : {}),
    };
  }

  /** Atomically mark a checkout verification single-use consumed; returns false if missing or already consumed. */
  consumeVerification(verificationId: string, nowMs = Date.now()): boolean {
    const res = this.db.query(
      'UPDATE mod_payment_verifications SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL',
    ).run(nowMs, verificationId);
    return res.changes > 0;
  }

  /** Sum of USD budget currently reserved by open/in-flight purchase windows for a profile. */
  reservedUsdForProfile(profileId: string, excludeWindowId?: string, nowMs = Date.now()): number {
    const row = excludeWindowId
      ? this.db.query<{ total: number | null }, [string, string, number]>(
          `SELECT SUM(amount_usd) AS total FROM mod_payment_windows
           WHERE profile_id = ? AND id != ?
             AND (
               state IN ('filling', 'submitted')
               OR (state IN ('pending_approval', 'approved', 'awaiting_security_code', 'filled') AND expires_at > ?)
             )`,
        ).get(profileId, excludeWindowId, nowMs)
      : this.db.query<{ total: number | null }, [string, number]>(
          `SELECT SUM(amount_usd) AS total FROM mod_payment_windows
           WHERE profile_id = ?
             AND (
               state IN ('filling', 'submitted')
               OR (state IN ('pending_approval', 'approved', 'awaiting_security_code', 'filled') AND expires_at > ?)
             )`,
        ).get(profileId, nowMs);
    const rawTotal = row?.total ?? 0;
    return rawTotal <= 0 ? 0 : Math.ceil(rawTotal * 100 - 1e-9) / 100;
  }

  recordJournal(windowId: string, sessionId: string, phase: string, detail: string): CheckoutJournalEntry {
    const id = `pjn_${randomUUID().slice(0, 10)}`;
    const extra = this.getExtraSecrets?.();
    const scrubbed = this.redactor
      ? this.redactor.redact(redactLocalText(detail, extra), sessionId)
      : redactLocalText(detail, extra);
    const safeDetail = scrubbed.slice(0, 500);
    const createdAt = Date.now();
    this.db.query(
      'INSERT INTO mod_payment_checkout_journal (id, window_id, session_id, phase, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, windowId, sessionId, phase, safeDetail, createdAt);
    return { id, windowId, sessionId, phase, detail: safeDetail, createdAt };
  }

  listJournal(windowId: string): CheckoutJournalEntry[] {
    return this.db.query<
      { id: string; window_id: string; session_id: string; phase: string; detail: string; created_at: number },
      [string]
    >('SELECT * FROM mod_payment_checkout_journal WHERE window_id = ? ORDER BY created_at ASC').all(windowId).map((r) => ({
      id: r.id,
      windowId: r.window_id,
      sessionId: r.session_id,
      phase: r.phase,
      detail: r.detail,
      createdAt: r.created_at,
    }));
  }

  openWindow(input: {
    readonly sessionId: string;
    readonly profileId: string;
    readonly merchantName: string;
    readonly merchantDomain: string;
    readonly summary: string;
    readonly totalMinor: MinorUnits;
    readonly currency?: string | undefined;
    readonly amountUsd?: number | undefined;
    readonly fxRateToUsd?: number | undefined;
    readonly verificationId?: string | undefined;
    readonly shippingAddressId?: string | undefined;
    readonly standingRuleId?: string | undefined;
    readonly exposedSession?: boolean | undefined;
    readonly ttlMs?: number | undefined;
  }): PurchaseWindowRecord {
    const id = `pwin_${randomUUID().slice(0, 10)}`;
    const now = Date.now();
    const ttlMs = Math.max(30_000, Math.min(input.ttlMs ?? 15 * 60_000, 60 * 60_000));
    const expiresAt = now + ttlMs;
    const currency = normalizeCurrencyCode(input.currency);
    const amountUsd = input.amountUsd ?? (currency === 'USD' ? minorUnitsToUsd(input.totalMinor) : 0);
    assertNoRawCardOrCvv(input.merchantName, 'merchantName');
    assertNoRawCardOrCvv(input.merchantDomain, 'merchantDomain');
    assertNoRawCardOrCvv(input.summary, 'summary');
    if (
      this.redactor?.containsLiveMaterial(
        JSON.stringify({
          merchantName: input.merchantName,
          merchantDomain: input.merchantDomain,
          summary: input.summary,
        }),
        input.sessionId,
      )
    ) {
      throw new Error('Refused opening payment window containing live card material.');
    }
    const extra = this.getExtraSecrets?.();
    const merchantName = redactLocalText(input.merchantName.trim(), extra);
    const merchantDomain = extractCanonicalHostname(input.merchantDomain);
    if (!merchantDomain || !registrableDomain(merchantDomain)) {
      throw new Error(
        `Refused opening payment window: invalid merchantDomain "${input.merchantDomain}" (must be a valid registrable DNS hostname or HTTP(S) URL; IP literals, bare public suffixes, and malformed domains are refused).`,
      );
    }
    const summary = redactLocalText(input.summary.trim(), extra);

    this.db.query(
      `INSERT INTO mod_payment_windows
       (id, session_id, profile_id, merchant_name, merchant_domain, summary, total_minor, currency, amount_usd, fx_rate_to_usd, verification_id, shipping_address_id, standing_rule_id, exposed_session, state, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_approval', ?, ?)`,
    ).run(
      id,
      input.sessionId,
      input.profileId,
      merchantName,
      merchantDomain,
      summary,
      input.totalMinor,
      currency,
      amountUsd,
      input.fxRateToUsd ?? null,
      input.verificationId ?? null,
      input.shippingAddressId ?? null,
      input.standingRuleId ?? null,
      input.exposedSession ? 1 : 0,
      now,
      expiresAt,
    );

    this.recordJournal(id, input.sessionId, 'opened', `Awaiting owner approval for ${merchantName} (${formatMinorUnits(input.totalMinor, currency)})`);
    return this.getWindow(id)!;
  }

  getWindow(windowId: string): PurchaseWindowRecord | null {
    const row = this.db.query<
      {
        id: string; session_id: string; profile_id: string; merchant_name: string; merchant_domain: string;
        summary: string; total_minor: number; currency: string; amount_usd: number | null; fx_rate_to_usd: number | null;
        verification_id: string | null; shipping_address_id: string | null; standing_rule_id: string | null;
        exposed_session: number | null; state: string; created_at: number;
        expires_at: number; resolved_at: number | null; resolution_note: string | null;
      },
      [string]
    >('SELECT * FROM mod_payment_windows WHERE id = ?').get(windowId);
    return row ? this.mapWindow(row) : null;
  }

  listWindows(sessionId?: string): PurchaseWindowRecord[] {
    const rows = sessionId
      ? this.db.query<
          {
            id: string; session_id: string; profile_id: string; merchant_name: string; merchant_domain: string;
            summary: string; total_minor: number; currency: string; amount_usd: number | null; fx_rate_to_usd: number | null;
            verification_id: string | null; shipping_address_id: string | null; standing_rule_id: string | null;
            exposed_session: number | null; state: string; created_at: number;
            expires_at: number; resolved_at: number | null; resolution_note: string | null;
          },
          [string]
        >('SELECT * FROM mod_payment_windows WHERE session_id = ? ORDER BY created_at DESC LIMIT 50').all(sessionId)
      : this.db.query<
          {
            id: string; session_id: string; profile_id: string; merchant_name: string; merchant_domain: string;
            summary: string; total_minor: number; currency: string; amount_usd: number | null; fx_rate_to_usd: number | null;
            verification_id: string | null; shipping_address_id: string | null; standing_rule_id: string | null;
            exposed_session: number | null; state: string; created_at: number;
            expires_at: number; resolved_at: number | null; resolution_note: string | null;
          },
          []
        >('SELECT * FROM mod_payment_windows ORDER BY created_at DESC LIMIT 50').all();
    return rows.map((r) => this.mapWindow(r));
  }

  /**
   * Atomically transition a purchase window only when its current SQLite state is in `fromStates`
   * AND every allowed source state permits transitioning to `toState`.
   * Throws on unknown window, disallowed transition, or concurrent state mismatch (CAS failure).
   */
  claimTransition(
    windowId: string,
    fromStates: readonly PurchaseWindowState[],
    toState: PurchaseWindowState,
    note?: string,
  ): PurchaseWindowRecord {
    const allowedFrom = fromStates.filter((s) => ALLOWED_WINDOW_TRANSITIONS[s].has(toState));
    if (allowedFrom.length === 0) {
      throw new Error(`Disallowed purchase window transition to "${toState}" from [${fromStates.join(', ')}]`);
    }
    const existingWin = note ? this.getWindow(windowId) : null;
    const now = Date.now();
    const terminal = TERMINAL_WINDOW_STATES.has(toState);
    const extra = this.getExtraSecrets?.();
    const safeNote = note
      ? (this.redactor ? this.redactor.redact(redactLocalText(note, extra), existingWin?.sessionId) : redactLocalText(note, extra))
      : null;
    const placeholders = allowedFrom.map(() => '?').join(', ');
    const res = this.db.query(
      `UPDATE mod_payment_windows
       SET state = ?, resolved_at = COALESCE(?, resolved_at), resolution_note = COALESCE(?, resolution_note)
       WHERE id = ? AND state IN (${placeholders})`,
    ).run(toState, terminal ? now : null, safeNote, windowId, ...allowedFrom);
    if (res.changes === 0) {
      const current = this.getWindow(windowId);
      if (!current) throw new Error(`Unknown purchase window: ${windowId}`);
      throw new Error(
        `Purchase window "${windowId}" cannot transition from state "${current.state}" to "${toState}"`,
      );
    }
    const updated = this.getWindow(windowId)!;
    if (terminal) {
      this.cardStore?.clearEphemeralSecurityCode(updated.sessionId, updated.profileId);
    }
    this.recordJournal(windowId, updated.sessionId, `state:${toState}`, safeNote ?? `Transitioned to ${toState}`);
    return updated;
  }

  transitionWindow(windowId: string, state: PurchaseWindowState, note?: string): PurchaseWindowRecord {
    const existing = this.getWindow(windowId);
    if (!existing) throw new Error(`Unknown purchase window: ${windowId}`);
    if (!ALLOWED_WINDOW_TRANSITIONS[existing.state].has(state)) {
      throw new Error(
        `Purchase window "${windowId}" cannot transition from state "${existing.state}" to "${state}"`,
      );
    }
    return this.claimTransition(windowId, [existing.state], state, note);
  }

  private assertSafeWindowNote(windowId: string, note?: string, existing?: PurchaseWindowRecord | null): void {
    if (note === undefined) return;
    assertNoRawCardOrCvv(note, 'note');
    if (this.redactor) {
      const targetWin = existing !== undefined ? existing : this.getWindow(windowId);
      if (this.redactor.containsLiveMaterial(note, targetWin?.sessionId)) {
        throw new Error('Refused payment window note containing live card material.');
      }
    }
  }

  private approvePendingWindow(windowId: string, note: string): PurchaseWindowRecord {
    const fresh = this.getWindow(windowId);
    if (!fresh || fresh.state !== 'pending_approval') {
      throw new Error(
        `Purchase window "${windowId}" cannot be approved from state "${fresh?.state ?? 'missing'}"`,
      );
    }
    if (fresh.expiresAt <= Date.now()) {
      this.claimTransition(windowId, ['pending_approval'], 'expired', 'Window expired before approval');
      throw new Error(`Purchase window "${windowId}" has expired`);
    }
    return this.claimTransition(windowId, ['pending_approval'], 'approved', note);
  }

  approveWindow(windowId: string, note = 'Approved by owner'): PurchaseWindowRecord {
    const existing = this.getWindow(windowId);
    this.assertSafeWindowNote(windowId, note, existing);
    if (!existing) throw new Error(`Unknown purchase window: ${windowId}`);
    if (existing.expiresAt <= Date.now()) {
      if (existing.state === 'pending_approval' || existing.state === 'awaiting_security_code') {
        this.claimTransition(windowId, ['pending_approval', 'awaiting_security_code'], 'expired', 'Window expired before approval');
      }
      throw new Error(`Purchase window "${windowId}" has expired`);
    }
    if (existing.state !== 'pending_approval' && existing.state !== 'awaiting_security_code') {
      throw new Error(`Purchase window "${windowId}" cannot be approved from state "${existing.state}"`);
    }
    return this.claimTransition(windowId, ['pending_approval', 'awaiting_security_code'], 'approved', note);
  }

  denyWindow(windowId: string, note = 'Denied by owner'): PurchaseWindowRecord {
    this.assertSafeWindowNote(windowId, note);
    const updated = this.claimTransition(windowId, CANCELLABLE_WINDOW_STATES, 'denied', note);
    this.cardStore?.clearEphemeralSecurityCode(updated.sessionId, updated.profileId);
    return updated;
  }

  cancelWindow(windowId: string, note = 'Cancelled'): PurchaseWindowRecord {
    this.assertSafeWindowNote(windowId, note);
    const updated = this.claimTransition(windowId, CANCELLABLE_WINDOW_STATES, 'cancelled', note);
    this.cardStore?.clearEphemeralSecurityCode(updated.sessionId, updated.profileId);
    return updated;
  }

  /**
   * Cancel all pre-fill open purchase windows (`pending_approval`, `awaiting_security_code`, `approved`)
   * owned by `sessionId` and delete any unconsumed checkout verifications for that session.
   * Leaves in-flight `filling`/`submitted` windows untouched so active charges are never silently masked.
   */
  cancelSessionWindows(sessionId: string): {
    readonly cancelledWindows: number;
    readonly purgedVerifications: number;
  } {
    const cleanSessionId = sessionId.trim();
    if (!cleanSessionId) {
      return { cancelledWindows: 0, purgedVerifications: 0 };
    }
    const openRows = this.db.query<{ id: string; profile_id: string }, [string]>(
      `SELECT id, profile_id FROM mod_payment_windows
       WHERE session_id = ? AND state IN ('pending_approval', 'awaiting_security_code', 'approved', 'filled')`,
    ).all(cleanSessionId);
    let cancelledWindows = 0;
    for (const row of openRows) {
      try {
        this.claimTransition(
          row.id,
          ['pending_approval', 'awaiting_security_code', 'approved', 'filled'],
          'cancelled',
          'Session deleted',
        );
        cancelledWindows += 1;
      } catch {
        // Window transitioned concurrently out of cancellable pre-fill state
      }
      this.cardStore?.clearEphemeralSecurityCode(cleanSessionId, row.profile_id);
    }
    const purgedVerifications = this.db.query(
      'DELETE FROM mod_payment_verifications WHERE session_id = ? AND consumed_at IS NULL',
    ).run(cleanSessionId).changes;
    return { cancelledWindows, purgedVerifications };
  }

  /**
   * Cancel all pre-fill open purchase windows (`pending_approval`, `awaiting_security_code`, `approved`)
   * associated with `profileId` and clear any ephemeral security codes for that profile.
   * Leaves in-flight `filling`/`submitted` windows untouched so active charges are never silently masked.
   */
  cancelProfileWindows(profileId: string): {
    readonly cancelledWindows: number;
  } {
    const cleanProfileId = profileId.trim();
    if (!cleanProfileId) {
      return { cancelledWindows: 0 };
    }
    const openRows = this.db.query<{ id: string; session_id: string }, [string]>(
      `SELECT id, session_id FROM mod_payment_windows
       WHERE profile_id = ? AND state IN ('pending_approval', 'awaiting_security_code', 'approved', 'filled')`,
    ).all(cleanProfileId);
    let cancelledWindows = 0;
    for (const row of openRows) {
      try {
        this.claimTransition(
          row.id,
          ['pending_approval', 'awaiting_security_code', 'approved', 'filled'],
          'cancelled',
          'Payment profile deleted',
        );
        cancelledWindows += 1;
      } catch {
        // Window transitioned concurrently out of cancellable pre-fill state
      }
      this.cardStore?.clearEphemeralSecurityCode(row.session_id, cleanProfileId);
    }
    const fillingSessionRows = this.db.query<{ session_id: string }, [string]>(
      `SELECT DISTINCT session_id FROM mod_payment_windows WHERE profile_id = ? AND state = 'filling'`,
    ).all(cleanProfileId);
    for (const row of fillingSessionRows) {
      this.cardStore?.clearEphemeralSecurityCode(row.session_id, cleanProfileId);
    }
    return { cancelledWindows };
  }

  toApprovedDecision(windowId: string): ApprovedCheckoutDecision | null {
    const win = this.getWindow(windowId);
    if (!win) return null;
    const active = (win.state === 'approved' || win.state === 'filling' || win.state === 'filled') && win.expiresAt > Date.now();
    return {
      decisionId: win.id,
      sessionId: win.sessionId,
      profileId: win.profileId,
      approvedDomain: win.merchantDomain,
      approvedTotalMinor: win.totalMinor,
      currency: win.currency,
      expiresAt: win.expiresAt,
      active,
    };
  }

  /**
   * Process an owner reply arriving from a trusted channel (e.g. Telegram/CLI/WebUI)
   * against the most recent active pending/security-code purchase window.
   */
  async offerOwnerReply(params: {
    readonly replyText: string;
    readonly transport: PaymentEntryTransport;
    readonly windowId?: string | undefined;
  }): Promise<OwnerReplyOutcome> {
    // Approval/denial/abort replies may arrive over local-cli, local-webui, or paired-channel.
    // Sensitive card/CVV entry is gated separately by assertAllowedCardEntryTransport (local-cli/local-webui ONLY).
    assertAllowedApprovalTransport(params.transport);
    const trimmed = params.replyText.trim();
    if (!trimmed) {
      return { handled: false, action: 'ignored', evaluatedBy: 'deterministic', reason: 'Empty reply' };
    }

    let active: PurchaseWindowRecord | null = null;
    if (params.windowId) {
      active = this.getWindow(params.windowId);
    } else {
      const now = Date.now();
      const rows = this.db.query<
        {
          id: string; session_id: string; profile_id: string; merchant_name: string; merchant_domain: string;
          summary: string; total_minor: number; currency: string; amount_usd: number | null; fx_rate_to_usd: number | null;
          verification_id: string | null; shipping_address_id: string | null; standing_rule_id: string | null;
          exposed_session: number | null; state: string; created_at: number;
          expires_at: number; resolved_at: number | null; resolution_note: string | null;
        },
        [number]
      >(
        `SELECT * FROM mod_payment_windows
         WHERE state IN ('pending_approval', 'awaiting_security_code') AND expires_at > ?
         ORDER BY created_at DESC`,
      ).all(now);
      const candidates = rows.map((r) => this.mapWindow(r));
      if (candidates.length > 1) {
        return {
          handled: false,
          action: 'ignored',
          evaluatedBy: 'deterministic',
          reason: `Ambiguous reply: ${candidates.length} active purchase windows are awaiting a reply — specify windowId explicitly.`,
        };
      }
      active = candidates[0] ?? null;
    }

    if (
      !active
      || active.expiresAt <= Date.now()
      || (active.state !== 'pending_approval' && active.state !== 'awaiting_security_code')
    ) {
      return { handled: false, action: 'ignored', evaluatedBy: 'deterministic', reason: 'No active purchase window awaiting reply' };
    }

    // NEVER forward raw PAN sequences or live card/CVV material to any external classifier or transcript
    const cleanedTrimmed = stripInvisibleFormatChars(trimmed);
    if (hasRawPan(trimmed) || hasRawPan(cleanedTrimmed)) {
      throw new Error('Refused raw payment card number in owner reply; card numbers must never be sent via chat replies.');
    }
    const isBareSecurityCodeReply = active.state === 'awaiting_security_code' && /^\d{3,4}$/.test(trimmed);
    if (
      !isBareSecurityCodeReply
      && (
        this.redactor?.containsLiveMaterial(trimmed, active.sessionId)
        || (cleanedTrimmed !== trimmed && this.redactor?.containsLiveMaterial(cleanedTrimmed, active.sessionId))
      )
    ) {
      throw new Error('Refused live payment card or security code material in owner reply.');
    }

    // H-7: Build external-LLM reply payloads from invisible-stripped text AND redact both 3-4 digit
    // unarmed CVVs and 5-8 digit 3DS bank OTP codes (contiguous or space/dash-grouped) before judgmentPort.
    const scrubReplyForJudgment = (cleanedInput: string, sessionId: string): string => {
      const extra = this.getExtraSecrets?.();
      const base = this.redactor
        ? this.redactor.redact(redactLocalText(cleanedInput, extra), sessionId)
        : redactLocalText(cleanedInput, extra);
      return base
        .replace(OTP_GROUPED_DIGITS_RE, '[REDACTED_CODE]')
        .replace(OTP_OR_CVV_DIGITS_RE, '[REDACTED_CODE]');
    };

    // Security code step
    if (active.state === 'awaiting_security_code') {
      const codeMatch = /^\d{3,4}$/.exec(trimmed);
      if (codeMatch) {
        // STRICT ENTRY-POLICY AXIS: raw CVV/CVC may ONLY enter on local-cli or local-webui (NEVER paired-channel!)
        assertAllowedCardEntryTransport(params.transport);
        if (!this.cardStore) {
          throw new Error('Refused security code reply: isolated card store is not configured.');
        }
        this.claimTransition(active.id, ['awaiting_security_code'], 'approved', 'Owner supplied one-time security code');
        this.cardStore.setEphemeralSecurityCode(active.sessionId, active.profileId, codeMatch[0]);
        return {
          handled: true,
          windowId: active.id,
          action: 'security_code_accepted',
          evaluatedBy: 'deterministic',
          reason: 'One-time security code held ephemerally in memory (never logged or persisted).',
        };
      }
      // Refuse trailing-punctuated standalone 3-4 digit codes or CVV/security-code markers BEFORE calling judgmentPort
      if (
        STANDALONE_CODE_PUNCT_RE.test(trimmed)
        || STANDALONE_CODE_PUNCT_RE.test(cleanedTrimmed)
        || CVV_MARKER_REPLY_RE.test(trimmed)
        || CVV_MARKER_REPLY_RE.test(cleanedTrimmed)
      ) {
        throw new Error('Refused security code or CVV marker in owner reply; enter only the bare 3–4 digit code over local-cli or local-webui.');
      }
      // Run deterministic owner abort BEFORE calling System One so "no"/"cancel"/"stop"/"abort"
      // always cancels cleanly even when System One is unavailable or times out.
      if (/^(no|cancel|stop|abort)\b/i.test(cleanedTrimmed)) {
        this.claimTransition(active.id, ['awaiting_security_code'], 'denied', 'Owner aborted verification');
        return { handled: true, windowId: active.id, action: 'aborted', evaluatedBy: 'deterministic', reason: 'Owner aborted purchase verification.' };
      }
      const port = this.judgmentPort?.();
      if (port) {
        const scrubbedReply = scrubReplyForJudgment(cleanedTrimmed, active.sessionId);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error('Security code reply classification timed out')), 15_000);
        (timer as unknown as { unref?: () => void }).unref?.();
        let run: Awaited<ReturnType<typeof securityCodeReplyBattery.run>> | null = null;
        try {
          run = await securityCodeReplyBattery.run(
            port,
            { reply: scrubbedReply },
            { site: 'mod-payments.security-code-reply', signal: controller.signal },
          );
        } catch {
          run = null;
        } finally {
          clearTimeout(timer);
        }
        if (run && run.readings.action.outcome === 'act') {
          if (run.readings.action.choice === 'abort') {
            this.claimTransition(active.id, ['awaiting_security_code'], 'denied', 'Owner aborted during verification');
            return { handled: true, windowId: active.id, action: 'aborted', evaluatedBy: 'system-one', reason: 'Owner aborted purchase verification.' };
          }
          if (run.readings.action.choice === 'confirm') {
            const fresh = this.getWindow(active.id);
            if (!fresh || fresh.state !== 'awaiting_security_code') {
              throw new Error(
                `Purchase window "${active.id}" cannot confirm verification from state "${fresh?.state ?? 'missing'}"`,
              );
            }
            if (fresh.expiresAt <= Date.now()) {
              this.claimTransition(active.id, ['awaiting_security_code'], 'expired', 'Purchase window expired');
              throw new Error('Purchase window has expired.');
            }
            this.claimTransition(active.id, ['awaiting_security_code'], 'approved', 'Owner confirmed external bank/3DS challenge');
            return { handled: true, windowId: active.id, action: 'approved', evaluatedBy: 'system-one', reason: 'Owner confirmed verification challenge.' };
          }
        }
      }
      return { handled: false, windowId: active.id, action: 'ignored', evaluatedBy: 'deterministic', reason: 'Reply did not resolve security verification.' };
    }

    const cleanedApprovalReply = stripInvisibleFormatChars(trimmed);
    // Refuse raw CVV/security-code markers and standalone 3-4 digit codes during purchase approval
    if (
      STANDALONE_CODE_PUNCT_RE.test(trimmed)
      || STANDALONE_CODE_PUNCT_RE.test(cleanedApprovalReply)
      || CVV_MARKER_REPLY_RE.test(trimmed)
      || CVV_MARKER_REPLY_RE.test(cleanedApprovalReply)
    ) {
      throw new Error('Refused security code or CVV marker in purchase approval reply.');
    }

    // Pending owner approval step — only accept unambiguous plain approvals deterministically;
    // conditional, hedged, or extra-clause replies fall through to System One (or stay pending).
    const hasNegationOrHedge = /\?|\b(no|not|wait|hold|stop|cancel|abort|decline|don't|dont|actually|never\s*mind)\b/i.test(cleanedApprovalReply);
    if (
      !hasNegationOrHedge
      && /^(?:yes|approve|approved|confirm|confirmed|go ahead)(?:[,\s]+(?:please|thanks|thank you|go ahead|place (?:the )?order|buy it|do it))?[.!]*$/i.test(cleanedApprovalReply)
    ) {
      this.approvePendingWindow(active.id, 'Approved via owner reply');
      return { handled: true, windowId: active.id, action: 'approved', evaluatedBy: 'deterministic', reason: 'Owner approved purchase.' };
    }
    if (/^(no|deny|denied|cancel|stop|abort|decline)\b/i.test(cleanedApprovalReply)) {
      this.claimTransition(active.id, ['pending_approval'], 'denied', 'Declined via owner reply');
      return { handled: true, windowId: active.id, action: 'denied', evaluatedBy: 'deterministic', reason: 'Owner declined purchase.' };
    }

    const port = this.judgmentPort?.();
    if (port) {
      const extra = this.getExtraSecrets?.();
      const scrubbedReply = scrubReplyForJudgment(cleanedApprovalReply, active.sessionId);
      const rawSummary = `${active.merchantName} ${formatMinorUnits(active.totalMinor, active.currency)} — ${active.summary}`;
      const scrubbedSummary = this.redactor ? this.redactor.redact(redactLocalText(rawSummary, extra), active.sessionId) : redactLocalText(rawSummary, extra);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('Payment reply classification timed out')), 15_000);
      (timer as unknown as { unref?: () => void }).unref?.();
      let run: Awaited<ReturnType<typeof paymentReplyBattery.run>> | null = null;
      try {
        run = await paymentReplyBattery.run(
          port,
          { summary: scrubbedSummary, reply: scrubbedReply },
          { site: 'mod-payments.payment-reply', signal: controller.signal },
        );
      } catch {
        run = null;
      } finally {
        clearTimeout(timer);
      }
      if (run && run.readings.decision.outcome === 'act') {
        if (run.readings.decision.choice === 'approve') {
          this.approvePendingWindow(active.id, 'Approved via System One reply classification');
          return { handled: true, windowId: active.id, action: 'approved', evaluatedBy: 'system-one', reason: 'Owner approved purchase.' };
        }
        if (run.readings.decision.choice === 'decline') {
          this.claimTransition(active.id, ['pending_approval'], 'denied', 'Declined via System One reply classification');
          return { handled: true, windowId: active.id, action: 'denied', evaluatedBy: 'system-one', reason: 'Owner declined purchase.' };
        }
      }
    }

    return { handled: false, windowId: active.id, action: 'ignored', evaluatedBy: 'deterministic', reason: 'Owner reply was ambiguous; purchase remains pending.' };
  }

  /**
   * Boot crash-recovery sweep lifted from v3 `platform/payments/checkout-recovery.ts`:
   * - Marks any in-flight `filling` / `submitted` checkouts left behind by a daemon crash as `aborted_on_boot`
   *   so the operator knows to check merchant receipt/email before retrying (prevents double-charging).
   * - Marks any past-expiry `pending_approval` / `awaiting_security_code` / `approved` windows as `expired`.
   */
  runRecoverySweep(
    nowMs = Date.now(),
    options?: { readonly excludeWindowIds?: ReadonlySet<string> | undefined },
  ): {
    readonly expiredCount: number;
    readonly abortedInFlightIds: readonly string[];
  } {
    const excluded = options?.excludeWindowIds;
    const expiredRows = this.db.query<{ id: string; session_id: string }, [number]>(
      `SELECT id, session_id FROM mod_payment_windows
       WHERE state IN ('pending_approval', 'awaiting_security_code', 'approved', 'filled') AND expires_at <= ?`,
    ).all(nowMs);
    let expiredCount = 0;
    for (const r of expiredRows) {
      if (excluded?.has(r.id)) continue;
      try {
        this.claimTransition(
          r.id,
          ['pending_approval', 'awaiting_security_code', 'approved', 'filled'],
          'expired',
          'Expired during boot recovery sweep',
        );
        expiredCount += 1;
      } catch {
        // Concurrently transitioned out of pre-fill state
      }
    }

    const inFlightRows = this.db.query<{ id: string; session_id: string }, []>(
      `SELECT id, session_id FROM mod_payment_windows WHERE state IN ('filling', 'submitted')`,
    ).all();
    const abortedIds: string[] = [];
    for (const r of inFlightRows) {
      if (excluded?.has(r.id)) continue;
      try {
        this.claimTransition(
          r.id,
          ['filling', 'submitted'],
          'aborted_on_boot',
          'Daemon restarted while checkout was in progress; verify merchant confirmation before retrying to avoid duplicate charge.',
        );
        abortedIds.push(r.id);
      } catch {
        // Concurrently transitioned out of in-flight state
      }
    }

    return { expiredCount, abortedInFlightIds: abortedIds };
  }
}
