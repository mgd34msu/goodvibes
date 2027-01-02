import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { CALL_LIMIT_MS, withCallLimit, type JudgmentPort } from '@goodvibes/judgment';
import { onceAfterImport, runSchemaMigrations } from '@goodvibes/kernel';
import { redactPaymentCards } from '@goodvibes/redaction';
import { isCodeForBank, joinCode } from './bank-checks.ts';
import { MOD_PAYMENTS_CHECKOUT_MIGRATIONS, MOD_PAYMENTS_VAULT_MIGRATIONS } from './migrations.ts';
import { paymentReplyBattery, securityCodeReplyBattery } from './batteries.ts';
import type { CardMaterialStore } from './card-material.ts';
import { hasCardData, hasCardNumber, hideCardData } from './card-data.ts';
import type { CardFieldGuard } from './card-redaction.ts';
import { extractCanonicalHostname, registrableDomain, type ApprovedCheckoutDecision } from './fill-card.ts';
import { convertMinorUnitsToUsd, formatMinorUnits, minorUnitsToUsd, normalizeCurrencyCode, stripInvisibleFormatChars, type MinorUnits } from './money.ts';
import type { SentOrder } from './shared-payments.ts';
import { firstChars, type ListPage } from '@goodvibes/contracts';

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
  /** What it counts toward the limits: nothing without a rate for its currency. */
  readonly amountUsd: number;
  /** The rate of the day it was opened. */
  readonly fxRateToUsd?: number | undefined;
  readonly shippingAddressId?: string | undefined;
  readonly state: PurchaseWindowState;
  /** The agent asked the user about it and goes on once it is decided. */
  readonly agentWaits: boolean;
  /**
   * When it may be bought without an answer. None when only the user's confirmation counts. An approved purchase that
   * still has it was approved without an answer.
   */
  readonly buysAt?: number | undefined;
  /** The payment services or other hosts of the shop that may take the card, as the user is told before the purchase. */
  readonly cardGoesTo?: readonly string[] | undefined;
  /** The one that got it. */
  readonly cardWentTo?: string | undefined;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly resolvedAt?: number | undefined;
  readonly resolutionNote?: string | undefined;
}

/** Its currency had no exchange rate, so no limit can be compared with it. */
export const isWithoutRate = ({ currency, fxRateToUsd }: Pick<PurchaseWindowRecord, 'currency' | 'fxRateToUsd'>): boolean =>
  currency !== 'USD' && fxRateToUsd === undefined;

interface PurchaseWindowRow {
  readonly id: string;
  readonly session_id: string;
  readonly profile_id: string;
  readonly merchant_name: string;
  readonly merchant_domain: string;
  readonly summary: string;
  readonly total_minor: number;
  readonly currency: string;
  readonly amount_usd: number;
  readonly fx_rate_to_usd: number | null;
  readonly shipping_address_id: string | null;
  readonly state: string;
  readonly agent_waits: number;
  readonly buys_at: number | null;
  readonly card_goes_to: string | null;
  readonly card_went_to: string | null;
  readonly created_at: number;
  readonly expires_at: number;
  readonly resolved_at: number | null;
  readonly resolution_note: string | null;
}

/** How long a purchase waits for the user's confirmation, and how long an approved one stays good for filling the card in and ordering. */
export const WAITS_FOR_CONFIRMATION_MS = 15 * 60_000;
const GOOD_AFTER_APPROVAL_MS = 30 * 60_000;

// Kept with a purchase as what became of it, for the agent and, in `forTheUser`, for the list of purchases. How it came
// about is in the journal.
export const CONFIRMED = 'The user confirmed it.';
export const DECLINED = 'The user declined it.';
export const NOT_CONFIRMED_IN_TIME = 'The user did not confirm it in time.';
export const ORDERED_ELSEWHERE = 'It was ordered on another computer meanwhile.';
const STOPPED_AT_BANK = 'The user stopped it when the bank asked.';
const NOT_ORDERED_IN_TIME = 'It was not ordered in time.';
const OPEN_IN_BACKUP = 'It was open when the backup was made and may have been bought since, so it is not bought here by itself. Look in the shop before you have it bought again.';
export const FILLING_IN = 'The card is being filled in.';
export const NOT_FILLED_IN = 'The card could not be filled in. The agent can try again.';
export const ORDER_SENT = 'The order was sent. The shop has not answered yet.';
export const ORDER_CUT_OFF = 'The order was sent, but GoodVibes ended before the shop answered.';
export const BANK_CUT_OFF = 'The bank was still checking the payment when GoodVibes ended.';
/** The phase in the journal of an order that another machine of the group sent. */
const SENT_ELSEWHERE = 'order:elsewhere';

/** What became of a purchase, said to the user. */
export const forTheUser = (note: string): string => note
  .replace(/\bThe user's\b/g, 'Your').replace(/\bthe user's\b/g, 'your')
  .replace(/\bThe user\b/g, 'You').replace(/\bthe user\b/g, 'you');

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
const CVV_MARKER_REPLY_RE = /(?:^|[^a-z0-9])(?:cvv2?|cvc2?|csc|cid|security[\s_-]*code)(?:$|[^a-z0-9]|(?=\d{3,4}(?:$|[^0-9])))/i;
const STANDALONE_CODE_PUNCT_RE = /^\d{3,4}[.!?]*$/;
/** Plain answers to the question whether something is bought. */
const CONFIRMS_RE = /^(?:yes|approve|approved|confirm|confirmed|go ahead)(?:[,\s]+(?:please|thanks|thank you|go ahead|place (?:the )?order|buy it|do it))?[.!]*$/i;
const DECLINES_RE = /^(?:deny|denied|decline|declined)\b/i;
/** These are also said of an order that the bank checks. */
const STOPS_RE = /^(?:no|cancel|stop|abort)\b/i;

const SEVERAL_WAIT = 'Several purchases are waiting, so nothing was decided. Answer in the app.';
export const NO_CARD_DATA_HERE =
  'This was not passed on, because it looks like a card number or a security code. Those are only taken in the app, never in a chat service. If it was one, delete the message here. If it was something else, write it in other words.';

/** What the user wrote holds a card number or a security code, or looks like it, where none is taken. */
class CardDataInReply extends Error {}

/** A short number on its own, or one that is called a security code. A bank that waits may have sent such a one. */
const readsAsSecurityCode = (text: string): boolean => STANDALONE_CODE_PUNCT_RE.test(text) || CVV_MARKER_REPLY_RE.test(text);

/** What purchases on one or more machines wait for. */
export interface WaitingPurchases {
  /** One of them for "confirm" or "decline". */
  readonly isToDecide: boolean;
  /** One of them for what its bank asks. */
  readonly isAtBank: boolean;
}

/** Those on the user's other machines that wait for a reply from the same chat, so nobody knows which one it is for. */
export interface OtherPurchases extends WaitingPurchases {
  /** The chat has been told already that the reply decides nothing. */
  readonly isTold: boolean;
}

/** What a text is that was written in the chat these purchases are asked about in: a clear answer to one of them, a code for its bank, card data, or something else. */
export function readReplyTo({ isToDecide, isAtBank }: WaitingPurchases, text: string): 'answer' | 'code' | 'cardData' | 'other' {
  const said = stripInvisibleFormatChars(text.trim());
  if (hasCardNumber(said) || (!isAtBank && readsAsSecurityCode(said))) return 'cardData';
  if (CONFIRMS_RE.test(said) || DECLINES_RE.test(said) ? isToDecide : STOPS_RE.test(said)) return 'answer';
  return isAtBank && isCodeForBank(said) ? 'code' : 'other';
}

const OTP_OR_CVV_DIGITS_RE = /(?<![\d$€£¥₹₩]|\d[.,])\d{3,8}(?!\d|[.,]\d)/g;
const OTP_GROUPED_DIGITS_RE = /(?<![\d$€£¥₹₩]|\d[.,])(?:\d{3,4}[\s-]\d{3,4}|\d(?:[\s-]\d){2,7})(?!\d|[.,]\d)/g;

const TERMINAL_WINDOW_STATES: ReadonlySet<PurchaseWindowState> = new Set<PurchaseWindowState>([
  'confirmed',
  'denied',
  'cancelled',
  'expired',
  'aborted_on_boot',
]);

const ALLOWED_WINDOW_TRANSITIONS: Readonly<Record<PurchaseWindowState, ReadonlySet<PurchaseWindowState>>> = {
  pending_approval: new Set<PurchaseWindowState>(['approved', 'awaiting_security_code', 'denied', 'cancelled', 'expired']),
  awaiting_security_code: new Set<PurchaseWindowState>(['submitted', 'approved', 'confirmed', 'denied', 'cancelled', 'expired']),
  approved: new Set<PurchaseWindowState>(['filling', 'submitted', 'awaiting_security_code', 'denied', 'cancelled', 'expired']),
  filling: new Set<PurchaseWindowState>(['approved', 'filled', 'submitted', 'awaiting_security_code', 'denied', 'cancelled']),
  filled: new Set<PurchaseWindowState>(['filling', 'submitted', 'awaiting_security_code', 'denied', 'cancelled', 'expired']),
  submitted: new Set<PurchaseWindowState>(['confirmed', 'approved', 'awaiting_security_code', 'cancelled']),
  confirmed: new Set<PurchaseWindowState>(),
  denied: new Set<PurchaseWindowState>(),
  cancelled: new Set<PurchaseWindowState>(),
  expired: new Set<PurchaseWindowState>(),
  aborted_on_boot: new Set<PurchaseWindowState>(),
};

const WHERE_IT_STANDS: Readonly<Record<PurchaseWindowState, string>> = {
  pending_approval: 'still waits for an answer',
  awaiting_security_code: 'waits for the bank or the security code',
  approved: 'is approved already',
  filling: 'is having the card filled in right now',
  filled: 'has the card filled in already',
  submitted: 'was sent to the shop already',
  confirmed: 'is bought already',
  denied: 'was declined already',
  cancelled: 'was cancelled already',
  expired: 'has run out of time',
  aborted_on_boot: 'was sent to the shop already',
};

/** Another app, the agent or the time was faster. */
const notChanged = (state: PurchaseWindowState): Error => new Error(`Nothing was changed: this purchase ${WHERE_IT_STANDS[state]}.`);

const UNSENT_WINDOW_STATES: readonly PurchaseWindowState[] = ['pending_approval', 'approved', 'filled'];
const CANCELLABLE_WINDOW_STATES: readonly PurchaseWindowState[] = [
  'pending_approval',
  'awaiting_security_code',
  'approved',
  'filling',
  'filled',
];

/** Refuses a card number or a named security code; the card the user stored is looked for by the redactor beside this. */
export function assertNoRawCardOrCvv(value: string, field: string): void {
  if (hasCardData(value)) throw new Error(`Refused sensitive payment card PAN or CVV data in "${field}"`);
}

/**
 * Defense-in-depth sanitizer for confirmed real-money ledger entries so a completed charge
 * can never fail to persist into `mod_payment_ledger` due to PAN/CVV-like patterns.
 */
export function sanitizePaymentLedgerText(value: string): string {
  const cleaned = stripInvisibleFormatChars(redactPaymentCards(value));
  return hideCardData(cleaned.replace(/\[REDACTED_CVV\]/gi, '[REDACTED_CODE]')).trim();
}

export function isAllowedCardEntryTransport(transport: PaymentEntryTransport): boolean {
  return TRUSTED_CARD_ENTRY_TRANSPORTS.has(transport);
}

/**
 * Entry-policy guard:
 * Two strictly separate axes that MUST NEVER be merged:
 * - ENTERING card details / CVV: ONLY `local-cli` or `local-webui` — NEVER remote messaging channels
 *   (`paired-channel` like Telegram/Slack/Discord), unpaired remotes, or agent tool arguments.
 * - ANSWERING (approving/declining a purchase): `local-cli`, `local-webui`, OR `paired-channel`.
 */
export function assertAllowedCardEntryTransport(transport: PaymentEntryTransport): void {
  if (!TRUSTED_CARD_ENTRY_TRANSPORTS.has(transport)) {
    const from = transport === 'paired-channel' ? 'a paired device or a chat program' : transport === 'agent-tool' ? 'the agent' : 'another computer or over the relay';
    throw new CardDataInReply(`Enter the card number and the CVV on the computer GoodVibes runs on, in the web app or the terminal app. They are not taken from ${from}.`);
  }
}

export function isAllowedApprovalTransport(transport: PaymentEntryTransport): boolean {
  return TRUSTED_APPROVAL_TRANSPORTS.has(transport);
}

export function assertAllowedApprovalTransport(transport: PaymentEntryTransport): void {
  if (!isAllowedApprovalTransport(transport)) {
    throw new Error(`Refused payment approval reply over untrusted transport "${transport}" (must be local-cli, local-webui, or paired-channel).`);
  }
}

/**
 * Persisted checkout window, owner-reply inbox, and crash-recovery journal:
 * - `mod_payment_windows`: tracks every owner approval window & expiration.
 * - `mod_payment_checkout_journal`: append-only phase audit log (NEVER stores PAN/CVV).
 * - `runRecoverySweep()`: settles interrupted and expired windows on boot.
 */
export class PurchaseWindowManager {
  constructor(
    private readonly db: Database,
    private readonly cardStore?: CardMaterialStore,
    private readonly judgmentPort?: () => JudgmentPort | undefined,
    private readonly redactor?: CardFieldGuard,
    private readonly listener?: {
      /** The state of a purchase changed. */
      readonly onTransition: (win: PurchaseWindowRecord) => void;
      /** A purchase was opened, or anything about one changed. */
      readonly onChanged: () => void;
      /** The user answered, but neither confirmed nor declined. */
      readonly onUnclearAnswer: (windowId: string) => void;
      /** What the user hears in the chat service they answered in. */
      readonly onAnsweredByChannel: (win: PurchaseWindowRecord, text: string) => void;
    },
  ) {
    runSchemaMigrations(this.db, 'mod-payments-checkout', MOD_PAYMENTS_CHECKOUT_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });
    // The budget that windows reserve depends on which orders the ledger counts.
    runSchemaMigrations(this.db, 'mod-payments-vault', MOD_PAYMENTS_VAULT_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });
  }

  private mapWindow(row: PurchaseWindowRow): PurchaseWindowRecord {
    const amountUsd = row.amount_usd > 0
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
      ...(row.fx_rate_to_usd !== null ? { fxRateToUsd: row.fx_rate_to_usd } : {}),
      ...(row.shipping_address_id ? { shippingAddressId: row.shipping_address_id } : {}),
      state: row.state as PurchaseWindowState,
      agentWaits: row.agent_waits === 1,
      ...(row.buys_at !== null ? { buysAt: row.buys_at } : {}),
      ...(row.card_goes_to !== null ? { cardGoesTo: row.card_goes_to.split(' ') } : {}),
      ...(row.card_went_to !== null ? { cardWentTo: row.card_went_to } : {}),
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      ...(row.resolved_at !== null ? { resolvedAt: row.resolved_at } : {}),
      ...(row.resolution_note !== null ? { resolutionNote: row.resolution_note } : {}),
    };
  }

  /**
   * Sum of USD budget currently reserved by open/in-flight purchase windows for a profile. A window whose order was
   * sent is in the ledger already and is not reserved as well.
   */
  reservedUsdForProfile(profileId: string, excludeWindowId?: string, nowMs = Date.now()): number {
    const row = excludeWindowId
      ? this.db.query<{ total: number | null }, [string, string, number]>(
          `SELECT SUM(amount_usd) AS total FROM mod_payment_windows
           WHERE profile_id = ? AND id != ?
             AND (
               state IN ('filling', 'submitted')
               OR (state IN ('pending_approval', 'approved', 'awaiting_security_code', 'filled') AND expires_at > ?)
             )
             AND NOT EXISTS (SELECT 1 FROM mod_payment_ledger WHERE window_id = mod_payment_windows.id)`,
        ).get(profileId, excludeWindowId, nowMs)
      : this.db.query<{ total: number | null }, [string, number]>(
          `SELECT SUM(amount_usd) AS total FROM mod_payment_windows
           WHERE profile_id = ?
             AND (
               state IN ('filling', 'submitted')
               OR (state IN ('pending_approval', 'approved', 'awaiting_security_code', 'filled') AND expires_at > ?)
             )
             AND NOT EXISTS (SELECT 1 FROM mod_payment_ledger WHERE window_id = mod_payment_windows.id)`,
        ).get(profileId, nowMs);
    const rawTotal = row?.total ?? 0;
    return rawTotal <= 0 ? 0 : Math.ceil(rawTotal * 100 - 1e-9) / 100;
  }

  /** Gives the purchases that aren't ordered yet and had no exchange rate the one there is now, so the limits count them. */
  addMissingRates(rateOf: (currency: string) => number | undefined): void {
    const without = this.db.query<{ id: string; currency: string; total_minor: number }, []>(
      `SELECT id, currency, total_minor FROM mod_payment_windows
       WHERE currency <> 'USD' AND fx_rate_to_usd IS NULL AND state IN ('pending_approval', 'approved', 'filling', 'filled')`,
    ).all();
    for (const { id, currency, total_minor: totalMinor } of without) {
      const rate = rateOf(currency);
      const amountUsd = convertMinorUnitsToUsd(totalMinor, currency, rate);
      if (rate === undefined || amountUsd === null) continue;
      this.db.query('UPDATE mod_payment_windows SET amount_usd = ?, fx_rate_to_usd = ? WHERE id = ?').run(amountUsd, rate, id);
      this.listener?.onChanged();
    }
  }

  private withoutCards(text: string, sessionId?: string): string {
    const masked = redactPaymentCards(text);
    return this.redactor ? this.redactor.redact(masked, sessionId) : masked;
  }

  recordJournal(windowId: string, sessionId: string, phase: string, detail: string): CheckoutJournalEntry {
    const id = `pjn_${randomUUID().slice(0, 10)}`;
    const safeDetail = firstChars(this.withoutCards(detail, sessionId), 500);
    const createdAt = Date.now();
    this.db.query(
      'INSERT INTO mod_payment_checkout_journal (id, window_id, session_id, phase, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, windowId, sessionId, phase, safeDetail, createdAt);
    return { id, windowId, sessionId, phase, detail: safeDetail, createdAt };
  }

  /** Notes the payment service or other host of the shop that got the card, or none when it went into the shop's page. */
  noteCardWentTo(windowId: string, to: string | undefined): void {
    this.db.query('UPDATE mod_payment_windows SET card_went_to = ? WHERE id = ?').run(to ?? null, windowId);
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
    readonly shippingAddressId?: string | undefined;
    readonly agentWaits?: boolean | undefined;
    readonly buysAt?: number | undefined;
    readonly cardGoesTo?: readonly string[] | undefined;
    /** How long it waits for the user. */
    readonly ttlMs?: number | undefined;
  }): PurchaseWindowRecord {
    const id = `pwin_${randomUUID().slice(0, 10)}`;
    const now = Date.now();
    const ttlMs = Math.max(30_000, Math.min(input.ttlMs ?? WAITS_FOR_CONFIRMATION_MS, 60 * 60_000));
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
    const merchantName = input.merchantName.trim();
    const merchantDomain = extractCanonicalHostname(input.merchantDomain);
    if (!merchantDomain || !registrableDomain(merchantDomain)) {
      throw new Error(
        `Refused opening payment window: invalid merchantDomain "${input.merchantDomain}" (must be a valid registrable DNS hostname or HTTP(S) URL; IP literals, bare public suffixes, and malformed domains are refused).`,
      );
    }
    const summary = input.summary.trim();

    this.db.query(
      `INSERT INTO mod_payment_windows
       (id, session_id, profile_id, merchant_name, merchant_domain, summary, total_minor, currency, amount_usd, fx_rate_to_usd, shipping_address_id, agent_waits, buys_at, card_goes_to, state, created_at, expires_at)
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
      input.shippingAddressId ?? null,
      input.agentWaits ? 1 : 0,
      input.buysAt ?? null,
      input.cardGoesTo?.join(' ') ?? null,
      now,
      expiresAt,
    );

    this.recordJournal(id, input.sessionId, 'opened', `Opened for ${merchantName} (${formatMinorUnits(input.totalMinor, currency)})`);
    this.listener?.onChanged();
    return this.getWindow(id)!;
  }

  getWindow(windowId: string): PurchaseWindowRecord | null {
    const row = this.db.query<PurchaseWindowRow, [string]>('SELECT * FROM mod_payment_windows WHERE id = ?').get(windowId);
    return row ? this.mapWindow(row) : null;
  }

  /** The newest first, or the ones before the one that `cursor` names. */
  pageOfWindows({ sessionId, cursor, limit }: { readonly sessionId?: string | undefined; readonly cursor?: string | undefined; readonly limit: number }): ListPage<PurchaseWindowRecord> {
    const before = cursor === undefined ? undefined : this.placeOf(cursor);
    if (cursor !== undefined && !before) throw new Error(`There is no purchase "${cursor}" to go on from.`);
    const rows = this.db.query<PurchaseWindowRow, [string | null, number | null, number | null, number]>(
      `SELECT * FROM mod_payment_windows
       WHERE (?1 IS NULL OR session_id = ?1) AND (?2 IS NULL OR (created_at, rowid) < (?2, ?3))
       ORDER BY created_at DESC, rowid DESC LIMIT ?4`,
    ).all(sessionId ?? null, before?.createdAt ?? null, before?.rowid ?? null, limit + 1);
    const items = rows.slice(0, limit).map((r) => this.mapWindow(r));
    return { items, nextCursor: rows.length > limit ? items.at(-1)?.id : undefined };
  }

  /** How many there are from the newest to this one; none when there is no such purchase. */
  countDownTo(windowId: string, sessionId?: string): number {
    const last = this.placeOf(windowId);
    if (!last) return 0;
    return this.db.query<{ count: number }, [string | null, number, number]>(
      'SELECT count(*) AS count FROM mod_payment_windows WHERE (?1 IS NULL OR session_id = ?1) AND (created_at, rowid) >= (?2, ?3)',
    ).get(sessionId ?? null, last.createdAt, last.rowid)?.count ?? 0;
  }

  /** The ones that need something from the user, however old they are: an answer, or whether the shop has the order. */
  windowsForTheUser(sessionId?: string): PurchaseWindowRecord[] {
    return this.db.query<PurchaseWindowRow, [string | null]>(
      `SELECT * FROM mod_payment_windows
       WHERE (?1 IS NULL OR session_id = ?1)
         AND (state IN ('pending_approval', 'awaiting_security_code') OR id IN (SELECT window_id FROM mod_payment_ledger WHERE unconfirmed = 1))
       ORDER BY created_at DESC, rowid DESC`,
    ).all(sessionId ?? null).map((r) => this.mapWindow(r));
  }

  private placeOf(windowId: string): { readonly createdAt: number; readonly rowid: number } | null {
    return this.db.query<{ createdAt: number; rowid: number }, [string]>(
      'SELECT created_at AS createdAt, rowid AS rowid FROM mod_payment_windows WHERE id = ?',
    ).get(windowId);
  }

  /** The purchases the agent asked about that are not decided. */
  listAgentWaits(): PurchaseWindowRecord[] {
    return this.db.query<PurchaseWindowRow, []>(
      "SELECT * FROM mod_payment_windows WHERE agent_waits = 1 AND state = 'pending_approval' ORDER BY created_at ASC",
    ).all().map((r) => this.mapWindow(r));
  }

  /** Whether a purchase of this session waits for the user or for its order to be sent. That can only go on where it was begun. */
  isBuyingIn(sessionId: string): boolean {
    return this.db.query(`
      SELECT 1 FROM mod_payment_windows
      WHERE session_id = ? AND (state = 'filling' OR (state IN ('pending_approval', 'awaiting_security_code', 'approved', 'filled') AND expires_at > ?)) LIMIT 1
    `).get(sessionId, Date.now()) !== null;
  }

  /** The purchases of this session that nobody has sent an order for yet, and that no step is at right now. */
  unsentIn(sessionId: string): string[] {
    return this.db.query<{ id: string }, [string]>(
      `SELECT id FROM mod_payment_windows WHERE session_id = ? AND state IN (${UNSENT_WINDOW_STATES.map((state) => `'${state}'`).join(', ')})`,
    ).all(sessionId).map(({ id }) => id);
  }

  isUnsent(windowId: string): boolean {
    const win = this.getWindow(windowId);
    return win !== null && UNSENT_WINDOW_STATES.includes(win.state);
  }

  /** Until when a purchase waits for the user, and from when it may be bought without an answer. */
  setWait(windowId: string, wait: { readonly buysAt?: number | undefined; readonly expiresAt: number }): PurchaseWindowRecord {
    this.db.query("UPDATE mod_payment_windows SET buys_at = ?, expires_at = ? WHERE id = ? AND state = 'pending_approval'")
      .run(wait.buysAt ?? null, wait.expiresAt, windowId);
    this.listener?.onChanged();
    return this.getWindow(windowId)!;
  }

  /** From here on only the user's confirmation counts. */
  private needsConfirmation(windowId: string): void {
    this.db.query("UPDATE mod_payment_windows SET buys_at = NULL WHERE id = ? AND state = 'pending_approval'").run(windowId);
    this.listener?.onChanged();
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
    const safeNote = note ? this.withoutCards(note, existingWin?.sessionId) : null;
    // The wait for the user is over: from here on the time for filling the card in and ordering runs.
    const waited = toState === 'approved' && allowedFrom.every((s) => s === 'pending_approval' || s === 'awaiting_security_code');
    const placeholders = allowedFrom.map(() => '?').join(', ');
    // When only a part of it could be stored, nobody would hear of it.
    const updated = this.db.transaction(() => {
      const res = this.db.query(
        `UPDATE mod_payment_windows
         SET state = ?, resolved_at = COALESCE(?, resolved_at), resolution_note = COALESCE(?, resolution_note), expires_at = COALESCE(?, expires_at)
         WHERE id = ? AND state IN (${placeholders})`,
      ).run(toState, terminal ? now : null, safeNote, waited ? now + GOOD_AFTER_APPROVAL_MS : null, windowId, ...allowedFrom);
      if (res.changes === 0) {
        const current = this.getWindow(windowId);
        if (!current) throw new Error(`Unknown purchase window: ${windowId}`);
        throw notChanged(current.state);
      }
      const win = this.getWindow(windowId)!;
      if (toState === 'denied') this.dropUnconfirmedOrder(windowId);
      this.recordJournal(windowId, win.sessionId, `state:${toState}`, safeNote ?? `Transitioned to ${toState}`);
      return win;
    })();
    this.listener?.onTransition(updated);
    this.listener?.onChanged();
    return updated;
  }

  transitionWindow(windowId: string, state: PurchaseWindowState, note?: string): PurchaseWindowRecord {
    const existing = this.getWindow(windowId);
    if (!existing) throw new Error(`Unknown purchase window: ${windowId}`);
    if (!ALLOWED_WINDOW_TRANSITIONS[existing.state].has(state)) throw notChanged(existing.state);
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
      this.claimTransition(windowId, ['pending_approval'], 'expired', NOT_CONFIRMED_IN_TIME);
      throw new Error(`Purchase window "${windowId}" has expired`);
    }
    return this.confirmWindow(windowId, note);
  }

  /** The user confirmed it on a question that is still open. */
  confirmWindow(windowId: string, note = CONFIRMED): PurchaseWindowRecord {
    this.needsConfirmation(windowId);
    return this.claimTransition(windowId, ['pending_approval'], 'approved', note);
  }

  approveWindow(windowId: string, note = CONFIRMED): PurchaseWindowRecord {
    const existing = this.getWindow(windowId);
    this.assertSafeWindowNote(windowId, note, existing);
    if (!existing) throw new Error(`Unknown purchase window: ${windowId}`);
    if (existing.state === 'awaiting_security_code' && this.isOrderSent(windowId)) {
      throw new Error('The order was sent already. After the bank\'s check the shop\'s page shows whether it went through.');
    }
    if (existing.expiresAt <= Date.now()) {
      if (existing.state === 'pending_approval' || existing.state === 'awaiting_security_code') {
        this.claimTransition(windowId, ['pending_approval', 'awaiting_security_code'], 'expired', NOT_CONFIRMED_IN_TIME);
      }
      throw new Error(`Purchase window "${windowId}" has expired`);
    }
    if (existing.state !== 'pending_approval' && existing.state !== 'awaiting_security_code') {
      throw new Error(`Purchase window "${windowId}" cannot be approved from state "${existing.state}"`);
    }
    if (existing.state === 'pending_approval') return this.confirmWindow(windowId, note);
    return this.claimTransition(windowId, ['awaiting_security_code'], 'approved', note);
  }

  denyWindow(windowId: string, note = DECLINED): PurchaseWindowRecord {
    this.assertSafeWindowNote(windowId, note);
    return this.claimTransition(windowId, CANCELLABLE_WINDOW_STATES, 'denied', note);
  }

  cancelWindow(windowId: string, note = 'It was cancelled.'): PurchaseWindowRecord {
    this.assertSafeWindowNote(windowId, note);
    const updated = this.claimTransition(windowId, CANCELLABLE_WINDOW_STATES, 'cancelled', note);
    this.dropUnconfirmedOrder(windowId);
    return updated;
  }

  /**
   * The order of this window was not placed after all, so it no longer counts toward the limit: the shop refused it, or
   * the user stopped it at the bank's check or says so. An order the shop confirmed stays.
   */
  dropUnconfirmedOrder(windowId: string): void {
    const isDropped = this.db.query('DELETE FROM mod_payment_ledger WHERE window_id = ? AND unconfirmed = 1').run(windowId).changes > 0;
    if (isDropped) this.listener?.onChanged();
  }

  /** A purchase whose order was sent, for the other machines of the group. */
  sentOrder(windowId: string): SentOrder | undefined {
    const win = this.getWindow(windowId);
    return win ? {
      id: win.id,
      sessionId: win.sessionId,
      profileId: win.profileId,
      merchantName: win.merchantName,
      merchantDomain: win.merchantDomain,
      summary: win.summary,
      totalMinor: win.totalMinor,
      currency: win.currency,
      amountUsd: win.amountUsd,
      ...(win.fxRateToUsd === undefined ? {} : { fxRateToUsd: win.fxRateToUsd }),
      isBought: win.state === 'confirmed',
      ...(win.resolutionNote === undefined ? {} : { resolutionNote: win.resolutionNote }),
      createdAt: win.createdAt,
      expiresAt: win.expiresAt,
    } : undefined;
  }

  /** Takes over what became of an order: of one that another machine sent, or of one from here that was settled there. */
  keepSentOrder(order: SentOrder): void {
    const known = this.getWindow(order.id);
    const isFromHere = known !== null
      && this.db.query('SELECT 1 FROM mod_payment_checkout_journal WHERE window_id = ? AND phase = ?').get(order.id, SENT_ELSEWHERE) === null;
    if (isFromHere) {
      if (order.isBought && (known.state === 'submitted' || known.state === 'awaiting_security_code')) {
        this.claimTransition(order.id, [known.state], 'confirmed', order.resolutionNote);
      }
      return;
    }
    this.db.query(
      `INSERT INTO mod_payment_windows
        (id, session_id, profile_id, merchant_name, merchant_domain, summary, total_minor, currency, amount_usd, fx_rate_to_usd, agent_waits,
          state, created_at, expires_at, resolved_at, resolution_note)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, ?11, ?12, ?13, CASE ?11 WHEN 'confirmed' THEN ?14 END, ?15)
        ON CONFLICT (id) DO UPDATE SET state = excluded.state, resolved_at = excluded.resolved_at, resolution_note = excluded.resolution_note`,
    ).run(
      order.id, order.sessionId, order.profileId, order.merchantName, order.merchantDomain, order.summary, order.totalMinor, order.currency, order.amountUsd,
      order.fxRateToUsd ?? null, order.isBought ? 'confirmed' : 'submitted', order.createdAt, order.expiresAt, Date.now(), order.resolutionNote ?? null,
    );
    // The machine that sent it tells the user if it ends before the shop answers.
    if (!known) this.recordJournal(order.id, order.sessionId, SENT_ELSEWHERE, 'The order was sent on another machine.');
  }

  /**
   * Another machine sent this order at `sentAt`. While the two could not reach each other, the assistant may have gone on
   * with the same purchase here: that is over then, before it is bought twice.
   */
  endSame({ id, sessionId, merchantDomain, totalMinor, currency }: SentOrder, sentAt: number): void {
    const same = this.db.query<{ id: string }, [string, string, string, number, string, number]>(`
      SELECT id FROM mod_payment_windows
      WHERE id <> ? AND session_id = ? AND merchant_domain = ? AND total_minor = ? AND currency = ? AND created_at < ?
        AND state IN (${CANCELLABLE_WINDOW_STATES.map((state) => `'${state}'`).join(', ')})
    `).all(id, sessionId, merchantDomain, totalMinor, currency, sentAt);
    for (const { id: windowId } of same) this.cancelWindow(windowId, ORDERED_ELSEWHERE);
  }

  private isOrderSent(windowId: string): boolean {
    return this.db.query('SELECT 1 FROM mod_payment_ledger WHERE window_id = ?').get(windowId) !== null;
  }

  private ordersAtBank(): readonly { readonly id: string; readonly session_id: string }[] {
    return this.db.query<{ id: string; session_id: string }, []>(
      `SELECT id, session_id FROM mod_payment_windows
       WHERE state = 'awaiting_security_code' AND EXISTS (SELECT 1 FROM mod_payment_ledger WHERE window_id = mod_payment_windows.id AND unconfirmed = 1)`,
    ).all();
  }

  /** The bank asks nothing more, and it is still open what became of the order. */
  leaveBank(windowId: string, note: string): void {
    const win = this.claimTransition(windowId, ['awaiting_security_code'], 'submitted', note);
    this.recordJournal(windowId, win.sessionId, 'bank:over', note);
  }

  /**
   * Cancel all pre-fill open purchase windows (`pending_approval`, `awaiting_security_code`, `approved`)
   * owned by `sessionId`.
   * Leaves in-flight `filling`/`submitted` windows untouched so active charges are never silently masked.
   */
  cancelSessionWindows(sessionId: string): {
    readonly cancelledWindows: number;
  } {
    const cleanSessionId = sessionId.trim();
    if (!cleanSessionId) {
      return { cancelledWindows: 0 };
    }
    for (const { id, session_id: owner } of this.ordersAtBank()) {
      if (owner === cleanSessionId) this.leaveBank(id, 'The chat was deleted while the bank checked the payment.');
    }
    const openRows = this.db.query<{ id: string }, [string]>(
      `SELECT id FROM mod_payment_windows
       WHERE session_id = ? AND state IN ('pending_approval', 'awaiting_security_code', 'approved', 'filled')`,
    ).all(cleanSessionId);
    let cancelledWindows = 0;
    for (const row of openRows) {
      try {
        this.claimTransition(
          row.id,
          ['pending_approval', 'awaiting_security_code', 'approved', 'filled'],
          'cancelled',
          'The session it belonged to was deleted.',
        );
        cancelledWindows += 1;
      } catch {
        // Window transitioned concurrently out of cancellable pre-fill state
      }
    }
    return { cancelledWindows };
  }

  /**
   * Cancel all pre-fill open purchase windows (`pending_approval`, `awaiting_security_code`, `approved`)
   * associated with `profileId`.
   * Leaves in-flight `filling`/`submitted` windows untouched so active charges are never silently masked.
   * Gives back those it cancelled.
   */
  cancelProfileWindows(profileId: string): PurchaseWindowRecord[] {
    const openRows = this.db.query<{ id: string }, [string]>(
      `SELECT id FROM mod_payment_windows
       WHERE profile_id = ? AND state IN ('pending_approval', 'awaiting_security_code', 'approved', 'filled')`,
    ).all(profileId.trim());
    // An order that is sent goes on without the card here.
    const atBank = new Set(this.ordersAtBank().map(({ id }) => id));
    return openRows.filter(({ id }) => !atBank.has(id)).flatMap(({ id }) => {
      try {
        return [this.claimTransition(id, ['pending_approval', 'awaiting_security_code', 'approved', 'filled'], 'cancelled', 'The card was deleted.')];
      } catch {
        // Window transitioned concurrently out of cancellable pre-fill state
        return [];
      }
    });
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
      ...(win.cardGoesTo !== undefined ? { cardGoesTo: win.cardGoesTo } : {}),
    };
  }

  /** The purchases that wait for a word of the user. */
  listWaitingForReply(): PurchaseWindowRecord[] {
    return this.db.query<PurchaseWindowRow, [number]>(
      `SELECT * FROM mod_payment_windows
       WHERE state IN ('pending_approval', 'awaiting_security_code') AND expires_at > ?
       ORDER BY created_at DESC`,
    ).all(Date.now()).map((row) => this.mapWindow(row));
  }

  /** Of those, the ones that "confirm" or "decline" is about. A bank that checks an order isn't answered with that. */
  listWaitingForDecision(): PurchaseWindowRecord[] {
    return this.listWaitingForReply().filter(({ id, state }) => state === 'pending_approval' || !this.isOrderSent(id));
  }

  /**
   * Process an owner reply arriving from a trusted channel (e.g. Telegram/CLI/WebUI)
   * against the most recent active pending/security-code purchase window.
   */
  async offerOwnerReply(params: {
    readonly replyText: string;
    readonly transport: PaymentEntryTransport;
    readonly windowId?: string | undefined;
    readonly others?: OtherPurchases | undefined;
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
      const said = stripInvisibleFormatChars(trimmed);
      const isDecision = CONFIRMS_RE.test(said) || DECLINES_RE.test(said);
      const candidates = isDecision ? this.listWaitingForDecision() : this.listWaitingForReply();
      const [latest] = candidates;
      if (latest && (candidates.length > 1 || (isDecision ? params.others?.isToDecide : params.others))) {
        // The answer is for one of them, so none of them has gone unanswered.
        for (const candidate of candidates) this.leaveUnclear(candidate.id);
        if (params.transport === 'paired-channel') {
          if (this.holdsCardData(trimmed, candidates, params.others?.isAtBank === true)) {
            this.listener?.onAnsweredByChannel(latest, NO_CARD_DATA_HERE);
            throw new CardDataInReply('Refused card number or security code in owner reply.');
          }
          if (!params.others?.isTold && (isDecision || STOPS_RE.test(said))) {
            this.listener?.onAnsweredByChannel(latest, SEVERAL_WAIT);
          }
        }
        return {
          handled: false,
          action: 'ignored',
          evaluatedBy: 'deterministic',
          reason: `Ambiguous reply: ${candidates.length > 1 ? `${candidates.length} active purchase windows are` : 'more than one active purchase window is'} awaiting a reply — specify windowId explicitly.`,
        };
      }
      active = latest ?? null;
    }

    if (
      !active
      || active.expiresAt <= Date.now()
      || (active.state !== 'pending_approval' && active.state !== 'awaiting_security_code')
    ) {
      return { handled: false, action: 'ignored', evaluatedBy: 'deterministic', reason: 'No active purchase window awaiting reply' };
    }
    // Held from here on, so that it is not bought as unanswered while the reply is read.
    this.needsConfirmation(active.id);
    try {
      return await this.readReply(active, trimmed, params.transport);
    } catch (err) {
      // Over a chat service nobody else says that it wasn't taken, and the message goes no further.
      if (params.transport === 'paired-channel') {
        this.listener?.onAnsweredByChannel(active, err instanceof CardDataInReply ? NO_CARD_DATA_HERE : 'Your answer came too late: this purchase has been decided, or its time ran out. The app shows what became of it.');
      }
      throw err;
    } finally {
      this.leaveUnclear(active.id);
    }
  }

  /** Whether a text that can be for each of these purchases holds a card number or a security code, or looks like it. */
  private holdsCardData(text: string, waiting: readonly PurchaseWindowRecord[], isBankWaiting: boolean): boolean {
    const isAtBank = isBankWaiting || waiting.some(({ id, state }) => state === 'awaiting_security_code' && this.isOrderSent(id));
    const said = [...new Set([text, stripInvisibleFormatChars(text)])].map((each) => (isAtBank ? joinCode(each) : each));
    return hasCardNumber(text)
      || said.some((each) => waiting.some(({ sessionId }) => this.redactor?.containsLiveMaterial(each, sessionId)))
      || (!isAtBank && said.some(readsAsSecurityCode));
  }

  /** An answer that neither confirmed nor declined is still an answer: the purchase waits for a clear one. */
  private leaveUnclear(windowId: string): void {
    if (this.getWindow(windowId)?.state !== 'pending_approval') return;
    this.needsConfirmation(windowId);
    this.listener?.onUnclearAnswer(windowId);
  }

  private async readReply(active: PurchaseWindowRecord, trimmed: string, transport: PaymentEntryTransport): Promise<OwnerReplyOutcome> {
    // NEVER forward raw PAN sequences or live card/CVV material to any external classifier or transcript
    const cleanedTrimmed = stripInvisibleFormatChars(trimmed);
    if (hasCardNumber(trimmed)) {
      throw new CardDataInReply('Refused raw payment card number in owner reply; card numbers must never be sent via chat replies.');
    }
    // Once the order is sent it is the bank that waits. A code is for its page then, and goes to the agent in the chat.
    const isAtBank = active.state === 'awaiting_security_code' && this.isOrderSent(active.id);
    const isBareSecurityCodeReply = active.state === 'awaiting_security_code' && !isAtBank && /^\d{3,4}$/.test(trimmed);
    const said = [trimmed, ...(cleanedTrimmed !== trimmed ? [cleanedTrimmed] : [])].map((text) => (isAtBank ? joinCode(text) : text));
    if (!isBareSecurityCodeReply && said.some((text) => this.redactor?.containsLiveMaterial(text, active.sessionId))) {
      throw new CardDataInReply('Refused live payment card or security code material in owner reply.');
    }

    // H-7: Build external-LLM reply payloads from invisible-stripped text AND redact both 3-4 digit
    // unarmed CVVs and 5-8 digit 3DS bank OTP codes (contiguous or space/dash-grouped) before judgmentPort.
    const scrubReplyForJudgment = (cleanedInput: string, sessionId: string): string =>
      this.withoutCards(cleanedInput, sessionId)
        .replace(OTP_GROUPED_DIGITS_RE, '[REDACTED_CODE]')
        .replace(OTP_OR_CVV_DIGITS_RE, '[REDACTED_CODE]');

    // Security code step
    if (active.state === 'awaiting_security_code') {
      if (isBareSecurityCodeReply) {
        // STRICT ENTRY-POLICY AXIS: raw CVV/CVC may ONLY enter on local-cli or local-webui (NEVER paired-channel!)
        assertAllowedCardEntryTransport(transport);
        if (!this.cardStore) {
          throw new Error('Refused security code reply: isolated card store is not configured.');
        }
        this.cardStore.setSecurityCode(active.profileId, trimmed);
        this.claimTransition(active.id, ['awaiting_security_code'], 'approved', 'The user gave the CVV.');
        return {
          handled: true,
          windowId: active.id,
          action: 'security_code_accepted',
          evaluatedBy: 'deterministic',
          reason: 'The CVV is stored encrypted with the card.',
        };
      }
      // Refuse trailing-punctuated standalone 3-4 digit codes or CVV/security-code markers BEFORE calling judgmentPort
      if (!isAtBank && (readsAsSecurityCode(trimmed) || readsAsSecurityCode(cleanedTrimmed))) {
        throw new CardDataInReply('Refused security code or CVV marker in owner reply; enter only the bare 3–4 digit code over local-cli or local-webui.');
      }
      // Run deterministic owner abort BEFORE calling System One so "no"/"cancel"/"stop"/"abort"
      // always cancels cleanly even when System One is unavailable or times out. "No code has come" stops nothing.
      if ((isAtBank ? /^(no|cancel|stop|abort)[\s.!]*$/i : STOPS_RE).test(cleanedTrimmed)) {
        this.claimTransition(active.id, ['awaiting_security_code'], 'denied', STOPPED_AT_BANK);
        return { handled: true, windowId: active.id, action: 'aborted', evaluatedBy: 'deterministic', reason: 'Owner aborted purchase verification.' };
      }
      const port = this.judgmentPort?.();
      if (port) {
        const scrubbedReply = scrubReplyForJudgment(cleanedTrimmed, active.sessionId);
        const run = await withCallLimit(port, CALL_LIMIT_MS, undefined, (signal) => securityCodeReplyBattery.run(
          port,
          { reply: scrubbedReply },
          { site: 'mod-payments.security-code-reply', signal },
        )).catch(() => null);
        if (run && run.readings.action.outcome === 'act') {
          if (run.readings.action.choice === 'abort') {
            this.claimTransition(active.id, ['awaiting_security_code'], 'denied', STOPPED_AT_BANK);
            return { handled: true, windowId: active.id, action: 'aborted', evaluatedBy: 'system-one', reason: 'Owner aborted purchase verification.' };
          }
          // Once the order is sent, only the shop's page says whether it went through.
          if (run.readings.action.choice === 'confirm' && !isAtBank) {
            const fresh = this.getWindow(active.id);
            if (!fresh || fresh.state !== 'awaiting_security_code') {
              throw new Error(
                `Purchase window "${active.id}" cannot confirm verification from state "${fresh?.state ?? 'missing'}"`,
              );
            }
            if (fresh.expiresAt <= Date.now()) {
              this.claimTransition(active.id, ['awaiting_security_code'], 'expired', NOT_CONFIRMED_IN_TIME);
              throw new Error('Purchase window has expired.');
            }
            this.claimTransition(active.id, ['awaiting_security_code'], 'approved', 'The user confirmed it with the bank.');
            return { handled: true, windowId: active.id, action: 'approved', evaluatedBy: 'system-one', reason: 'Owner confirmed verification challenge.' };
          }
        }
      }
      return { handled: false, windowId: active.id, action: 'ignored', evaluatedBy: 'deterministic', reason: 'Reply did not resolve security verification.' };
    }

    const cleanedApprovalReply = stripInvisibleFormatChars(trimmed);
    // Refuse raw CVV/security-code markers and standalone 3-4 digit codes during purchase approval
    if (readsAsSecurityCode(trimmed) || readsAsSecurityCode(cleanedApprovalReply)) {
      throw new CardDataInReply('Refused security code or CVV marker in purchase approval reply.');
    }

    // Pending owner approval step — only accept unambiguous plain approvals deterministically;
    // conditional, hedged, or extra-clause replies fall through to System One (or stay pending).
    const hasNegationOrHedge = /\?|\b(no|not|wait|hold|stop|cancel|abort|decline|don't|dont|actually|never\s*mind)\b/i.test(cleanedApprovalReply);
    if (!hasNegationOrHedge && CONFIRMS_RE.test(cleanedApprovalReply)) {
      this.approvePendingWindow(active.id, CONFIRMED);
      return { handled: true, windowId: active.id, action: 'approved', evaluatedBy: 'deterministic', reason: 'Owner approved purchase.' };
    }
    if (STOPS_RE.test(cleanedApprovalReply) || DECLINES_RE.test(cleanedApprovalReply)) {
      this.claimTransition(active.id, ['pending_approval'], 'denied', DECLINED);
      return { handled: true, windowId: active.id, action: 'denied', evaluatedBy: 'deterministic', reason: 'Owner declined purchase.' };
    }

    const port = this.judgmentPort?.();
    if (port) {
      const scrubbedReply = scrubReplyForJudgment(cleanedApprovalReply, active.sessionId);
      const rawSummary = `${active.merchantName} ${formatMinorUnits(active.totalMinor, active.currency)} — ${active.summary}`;
      const scrubbedSummary = this.withoutCards(rawSummary, active.sessionId);
      const run = await withCallLimit(port, CALL_LIMIT_MS, undefined, (signal) => paymentReplyBattery.run(
        port,
        { summary: scrubbedSummary, reply: scrubbedReply },
        { site: 'mod-payments.payment-reply', signal },
      )).catch(() => null);
      if (run && run.readings.decision.outcome === 'act') {
        if (run.readings.decision.choice === 'approve') {
          this.approvePendingWindow(active.id, CONFIRMED);
          return { handled: true, windowId: active.id, action: 'approved', evaluatedBy: 'system-one', reason: 'Owner approved purchase.' };
        }
        if (run.readings.decision.choice === 'decline') {
          this.claimTransition(active.id, ['pending_approval'], 'denied', DECLINED);
          return { handled: true, windowId: active.id, action: 'denied', evaluatedBy: 'system-one', reason: 'Owner declined purchase.' };
        }
      }
    }

    return { handled: false, windowId: active.id, action: 'ignored', evaluatedBy: 'deterministic', reason: 'Owner reply was ambiguous; purchase remains pending.' };
  }

  /**
   * The purchases that are over once their time is up, the next one first. What the agent waits for ends where the user is
   * asked about it, and an order that was sent has no such time.
   */
  private withTime(): readonly { readonly id: string; readonly state: PurchaseWindowState; readonly expires_at: number }[] {
    return this.db.query<{ id: string; state: PurchaseWindowState; expires_at: number }, []>(
      `SELECT id, state, expires_at FROM mod_payment_windows
       WHERE state IN ('pending_approval', 'awaiting_security_code', 'approved', 'filled')
         AND NOT (agent_waits = 1 AND state = 'pending_approval')
         AND NOT EXISTS (SELECT 1 FROM mod_payment_ledger WHERE window_id = mod_payment_windows.id)
       ORDER BY expires_at`,
    ).all();
  }

  /** When the time of the next purchase is up, without those something is being done with right now. */
  nextEnd(busy: ReadonlySet<string>): number | undefined {
    return this.withTime().find(({ id }) => !busy.has(id))?.expires_at;
  }

  /** Ends the purchases whose time is up. Gives how many that were. */
  endOverdue(busy: ReadonlySet<string> | undefined, nowMs = Date.now()): number {
    let count = 0;
    for (const { id, state, expires_at: expiresAt } of this.withTime()) {
      if (expiresAt > nowMs) break;
      if (busy?.has(id)) continue;
      try {
        this.claimTransition(id, [state], 'expired', state === 'pending_approval' ? NOT_CONFIRMED_IN_TIME : NOT_ORDERED_IN_TIME);
        count += 1;
      } catch {
        // Transitioned meanwhile.
      }
    }
    return count;
  }

  /**
   * Settles what the last end of GoodVibes left behind:
   * - An order that was sent before the shop answered stays sent, and counts, until somebody has looked in the shop.
   * - A purchase whose card was only being filled in is approved as before: the page is gone with its card, and nothing
   *   was ordered.
   * - One whose time ran out before the order was sent is over, except the ones the agent waits for: the user is asked
   *   about those again.
   * - In a home that came here in a backup, no purchase that was open then is asked about or bought again.
   */
  runRecoverySweep(
    nowMs = Date.now(),
    options?: { readonly excludeWindowIds?: ReadonlySet<string> | undefined },
  ): {
    readonly expiredCount: number;
    readonly cutOffOrders: readonly PurchaseWindowRecord[];
  } {
    const excluded = options?.excludeWindowIds;
    onceAfterImport(this.db, 'payments', () => {
      const open = this.db.query<{ id: string; state: PurchaseWindowState }, []>(
        `SELECT id, state FROM mod_payment_windows
         WHERE state IN ('pending_approval', 'awaiting_security_code', 'approved', 'filling', 'filled')
           AND NOT EXISTS (SELECT 1 FROM mod_payment_ledger WHERE window_id = mod_payment_windows.id)`,
      ).all();
      for (const { id, state } of open) this.claimTransition(id, [state], 'cancelled', OPEN_IN_BACKUP);
    });
    const filling = this.db.query<{ id: string }, []>("SELECT id FROM mod_payment_windows WHERE state = 'filling'").all();
    for (const { id } of filling) {
      if (excluded?.has(id)) continue;
      try {
        this.claimTransition(id, ['filling'], 'approved', 'GoodVibes ended while the card was filled in. Nothing was ordered.');
      } catch {
        // Transitioned meanwhile.
      }
    }
    const expiredCount = this.endOverdue(excluded, nowMs);

    // The page of the bank went with the browser, so nothing more can come of its check here.
    for (const { id } of this.ordersAtBank()) {
      if (!excluded?.has(id)) this.claimTransition(id, ['awaiting_security_code'], 'submitted', BANK_CUT_OFF);
    }

    // Once the shop has answered, the journal says so after the order.
    const cutOff = this.db.query<{ id: string; resolution_note: string | null }, []>(
      `SELECT id, resolution_note FROM mod_payment_windows AS w
       WHERE state = 'submitted' AND NOT EXISTS (
         SELECT 1 FROM mod_payment_checkout_journal WHERE window_id = w.id AND phase = '${SENT_ELSEWHERE}'
       ) AND NOT EXISTS (
         SELECT 1 FROM mod_payment_checkout_journal AS j WHERE j.window_id = w.id AND j.rowid > (
           SELECT MAX(rowid) FROM mod_payment_checkout_journal WHERE window_id = w.id AND phase = 'state:submitted'))`,
    ).all().filter(({ id }) => !excluded?.has(id));
    for (const { id, resolution_note: note } of cutOff) if (note !== BANK_CUT_OFF) this.noteOutcome(id, ORDER_CUT_OFF);
    return { expiredCount, cutOffOrders: cutOff.map(({ id }) => this.getWindow(id)!) };
  }

  /** The user has been told about this order. Until then every sweep gives it, since GoodVibes may end before that. */
  noteCutOffTold({ id, sessionId }: Pick<PurchaseWindowRecord, 'id' | 'sessionId'>): void {
    this.recordJournal(id, sessionId, 'submit:cut-off', ORDER_CUT_OFF);
  }

  /** What is known by now about an order whose state stays as it is. */
  noteOutcome(windowId: string, note: string): void {
    this.db.query('UPDATE mod_payment_windows SET resolution_note = ? WHERE id = ?').run(note, windowId);
    this.listener?.onChanged();
  }

  /** The orders sent to a shop, from any session, as long as nobody knows whether it took them. */
  openOrdersAt(merchantDomain: string): PurchaseWindowRecord[] {
    const shop = registrableDomain(merchantDomain);
    return this.db.query<PurchaseWindowRow, []>(
      `SELECT w.* FROM mod_payment_windows AS w JOIN mod_payment_ledger AS l ON l.window_id = w.id
       WHERE l.unconfirmed = 1 ORDER BY w.created_at DESC`,
    ).all().map((row) => this.mapWindow(row)).filter((win) => registrableDomain(win.merchantDomain) === shop);
  }

  /** An open order at this shop for the same thing or the same total. */
  findOpenOrder(purchase: Pick<PurchaseWindowRecord, 'merchantDomain' | 'totalMinor' | 'currency' | 'summary'>): PurchaseWindowRecord | undefined {
    return this.openOrdersAt(purchase.merchantDomain).find((win) =>
      win.summary === purchase.summary || (win.totalMinor === purchase.totalMinor && win.currency === purchase.currency));
  }
}
