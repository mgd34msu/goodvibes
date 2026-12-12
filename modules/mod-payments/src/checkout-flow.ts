import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import type { JudgmentPort } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import { paymentReplyBattery, securityCodeReplyBattery } from './batteries.ts';
import type { CardMaterialStore } from './card-material.ts';
import type { ApprovedCheckoutDecision } from './fill-card.ts';
import { formatMinorUnits, type MinorUnits } from './money.ts';

export type PaymentEntryTransport = 'local-cli' | 'local-webui' | 'paired-channel' | 'remote-unpaired' | 'agent-tool';

export type PurchaseWindowState =
  | 'pending_approval'
  | 'approved'
  | 'awaiting_security_code'
  | 'filling'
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
  readonly state: PurchaseWindowState;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly resolvedAt?: number | undefined;
  readonly resolutionNote?: string | undefined;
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

const TRUSTED_CARD_ENTRY_TRANSPORTS = new Set<PaymentEntryTransport>(['local-cli', 'local-webui', 'paired-channel']);

/**
 * Entry-policy guard lifted from v3 `platform/payments/entry-policy.ts`:
 * Card material and security codes may ONLY enter the system via local CLI/WebUI or an
 * owner-paired channel — NEVER from an unpaired remote caller or untrusted agent tool argument.
 */
export function assertAllowedCardEntryTransport(transport: PaymentEntryTransport): void {
  if (!TRUSTED_CARD_ENTRY_TRANSPORTS.has(transport)) {
    throw new Error(`Refused sensitive payment entry over untrusted transport "${transport}" (must be local-cli, local-webui, or paired-channel).`);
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
    `);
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
    state: string;
    created_at: number;
    expires_at: number;
    resolved_at: number | null;
    resolution_note: string | null;
  }): PurchaseWindowRecord {
    return {
      id: row.id,
      sessionId: row.session_id,
      profileId: row.profile_id,
      merchantName: row.merchant_name,
      merchantDomain: row.merchant_domain,
      summary: row.summary,
      totalMinor: row.total_minor,
      currency: row.currency,
      state: row.state as PurchaseWindowState,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      ...(row.resolved_at !== null ? { resolvedAt: row.resolved_at } : {}),
      ...(row.resolution_note !== null ? { resolutionNote: row.resolution_note } : {}),
    };
  }

  recordJournal(windowId: string, sessionId: string, phase: string, detail: string): CheckoutJournalEntry {
    const id = `pjn_${randomUUID().slice(0, 10)}`;
    const safeDetail = redactLocalText(detail).slice(0, 500);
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
    readonly ttlMs?: number | undefined;
  }): PurchaseWindowRecord {
    const id = `pwin_${randomUUID().slice(0, 10)}`;
    const now = Date.now();
    const ttlMs = Math.max(30_000, Math.min(input.ttlMs ?? 15 * 60_000, 60 * 60_000));
    const expiresAt = now + ttlMs;
    const currency = (input.currency ?? 'USD').trim().toUpperCase() || 'USD';
    const merchantName = redactLocalText(input.merchantName.trim());
    const merchantDomain = input.merchantDomain.trim().toLowerCase();
    const summary = redactLocalText(input.summary.trim());

    this.db.query(
      `INSERT INTO mod_payment_windows
       (id, session_id, profile_id, merchant_name, merchant_domain, summary, total_minor, currency, state, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending_approval', ?, ?)`,
    ).run(id, input.sessionId, input.profileId, merchantName, merchantDomain, summary, input.totalMinor, currency, now, expiresAt);

    this.recordJournal(id, input.sessionId, 'opened', `Awaiting owner approval for ${merchantName} (${formatMinorUnits(input.totalMinor, currency)})`);
    return this.getWindow(id)!;
  }

  getWindow(windowId: string): PurchaseWindowRecord | null {
    const row = this.db.query<
      {
        id: string; session_id: string; profile_id: string; merchant_name: string; merchant_domain: string;
        summary: string; total_minor: number; currency: string; state: string; created_at: number;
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
            summary: string; total_minor: number; currency: string; state: string; created_at: number;
            expires_at: number; resolved_at: number | null; resolution_note: string | null;
          },
          [string]
        >('SELECT * FROM mod_payment_windows WHERE session_id = ? ORDER BY created_at DESC LIMIT 50').all(sessionId)
      : this.db.query<
          {
            id: string; session_id: string; profile_id: string; merchant_name: string; merchant_domain: string;
            summary: string; total_minor: number; currency: string; state: string; created_at: number;
            expires_at: number; resolved_at: number | null; resolution_note: string | null;
          },
          []
        >('SELECT * FROM mod_payment_windows ORDER BY created_at DESC LIMIT 50').all();
    return rows.map((r) => this.mapWindow(r));
  }

  transitionWindow(windowId: string, state: PurchaseWindowState, note?: string): PurchaseWindowRecord {
    const existing = this.getWindow(windowId);
    if (!existing) throw new Error(`Unknown purchase window: ${windowId}`);
    const now = Date.now();
    const terminal = state === 'confirmed' || state === 'denied' || state === 'cancelled' || state === 'expired' || state === 'aborted_on_boot';
    const safeNote = note ? redactLocalText(note) : null;
    this.db.query(
      'UPDATE mod_payment_windows SET state = ?, resolved_at = COALESCE(?, resolved_at), resolution_note = COALESCE(?, resolution_note) WHERE id = ?',
    ).run(state, terminal ? now : null, safeNote, windowId);
    this.recordJournal(windowId, existing.sessionId, `state:${state}`, safeNote ?? `Transitioned to ${state}`);
    return this.getWindow(windowId)!;
  }

  approveWindow(windowId: string, note = 'Approved by owner'): PurchaseWindowRecord {
    const existing = this.getWindow(windowId);
    if (!existing) throw new Error(`Unknown purchase window: ${windowId}`);
    if (existing.expiresAt <= Date.now()) {
      this.transitionWindow(windowId, 'expired', 'Window expired before approval');
      throw new Error(`Purchase window "${windowId}" has expired`);
    }
    if (existing.state !== 'pending_approval' && existing.state !== 'awaiting_security_code') {
      throw new Error(`Purchase window "${windowId}" cannot be approved from state "${existing.state}"`);
    }
    return this.transitionWindow(windowId, 'approved', note);
  }

  denyWindow(windowId: string, note = 'Denied by owner'): PurchaseWindowRecord {
    return this.transitionWindow(windowId, 'denied', note);
  }

  cancelWindow(windowId: string, note = 'Cancelled'): PurchaseWindowRecord {
    return this.transitionWindow(windowId, 'cancelled', note);
  }

  toApprovedDecision(windowId: string): ApprovedCheckoutDecision | null {
    const win = this.getWindow(windowId);
    if (!win) return null;
    const active = (win.state === 'approved' || win.state === 'filling') && win.expiresAt > Date.now();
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
    assertAllowedCardEntryTransport(params.transport);
    const trimmed = params.replyText.trim();
    if (!trimmed) {
      return { handled: false, action: 'ignored', evaluatedBy: 'deterministic', reason: 'Empty reply' };
    }

    const active = params.windowId
      ? this.getWindow(params.windowId)
      : this.listWindows().find(
          (w) => (w.state === 'pending_approval' || w.state === 'awaiting_security_code') && w.expiresAt > Date.now(),
        ) ?? null;

    if (
      !active
      || active.expiresAt <= Date.now()
      || (active.state !== 'pending_approval' && active.state !== 'awaiting_security_code')
    ) {
      return { handled: false, action: 'ignored', evaluatedBy: 'deterministic', reason: 'No active purchase window awaiting reply' };
    }

    // Security code step
    if (active.state === 'awaiting_security_code') {
      const codeMatch = /^\d{3,4}$/.exec(trimmed);
      if (codeMatch && this.cardStore) {
        this.cardStore.setEphemeralSecurityCode(active.sessionId, active.profileId, codeMatch[0]);
        this.transitionWindow(active.id, 'approved', 'Owner supplied one-time security code');
        return {
          handled: true,
          windowId: active.id,
          action: 'security_code_accepted',
          evaluatedBy: 'deterministic',
          reason: 'One-time security code held ephemerally in memory (never logged or persisted).',
        };
      }
      const port = this.judgmentPort?.();
      if (port) {
        const run = await securityCodeReplyBattery.run(port, { reply: trimmed }, { site: 'mod-payments.security-code-reply' });
        if (run.readings.action.outcome === 'act') {
          if (run.readings.action.choice === 'abort') {
            this.denyWindow(active.id, 'Owner aborted during verification');
            return { handled: true, windowId: active.id, action: 'aborted', evaluatedBy: 'system-one', reason: 'Owner aborted purchase verification.' };
          }
          if (run.readings.action.choice === 'confirm') {
            this.transitionWindow(active.id, 'approved', 'Owner confirmed external bank/3DS challenge');
            return { handled: true, windowId: active.id, action: 'approved', evaluatedBy: 'system-one', reason: 'Owner confirmed verification challenge.' };
          }
        }
      }
      if (/^(no|cancel|stop|abort)\b/i.test(trimmed)) {
        this.denyWindow(active.id, 'Owner aborted verification');
        return { handled: true, windowId: active.id, action: 'aborted', evaluatedBy: 'deterministic', reason: 'Owner aborted purchase verification.' };
      }
      return { handled: false, windowId: active.id, action: 'ignored', evaluatedBy: 'deterministic', reason: 'Reply did not resolve security verification.' };
    }

    // Pending owner approval step — reject hedged/negated/interrogative phrases like "yes?" or "yes, wait, cancel that"
    const hasNegationOrHedge = /\?|\b(no|not|wait|hold|stop|cancel|abort|decline|don't|dont|actually|never\s*mind)\b/i.test(trimmed);
    if (!hasNegationOrHedge && /^(yes|approve|approved|confirm|go ahead)\b/i.test(trimmed)) {
      this.approveWindow(active.id, 'Approved via owner reply');
      return { handled: true, windowId: active.id, action: 'approved', evaluatedBy: 'deterministic', reason: 'Owner approved purchase.' };
    }
    if (/^(no|deny|denied|cancel|stop|abort|decline)\b/i.test(trimmed)) {
      this.denyWindow(active.id, 'Declined via owner reply');
      return { handled: true, windowId: active.id, action: 'denied', evaluatedBy: 'deterministic', reason: 'Owner declined purchase.' };
    }

    const port = this.judgmentPort?.();
    if (port) {
      const run = await paymentReplyBattery.run(
        port,
        { summary: `${active.merchantName} ${formatMinorUnits(active.totalMinor, active.currency)} — ${active.summary}`, reply: trimmed },
        { site: 'mod-payments.payment-reply' },
      );
      if (run.readings.decision.outcome === 'act') {
        if (run.readings.decision.choice === 'approve') {
          this.approveWindow(active.id, 'Approved via System One reply classification');
          return { handled: true, windowId: active.id, action: 'approved', evaluatedBy: 'system-one', reason: 'Owner approved purchase.' };
        }
        if (run.readings.decision.choice === 'decline') {
          this.denyWindow(active.id, 'Declined via System One reply classification');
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
  runRecoverySweep(nowMs = Date.now()): {
    readonly expiredCount: number;
    readonly abortedInFlightIds: readonly string[];
  } {
    const expiredRows = this.db.query<{ id: string; session_id: string }, [number]>(
      `SELECT id, session_id FROM mod_payment_windows
       WHERE state IN ('pending_approval', 'awaiting_security_code', 'approved') AND expires_at <= ?`,
    ).all(nowMs);
    for (const r of expiredRows) {
      this.transitionWindow(r.id, 'expired', 'Expired during boot recovery sweep');
    }

    const inFlightRows = this.db.query<{ id: string; session_id: string }, []>(
      `SELECT id, session_id FROM mod_payment_windows WHERE state IN ('filling', 'submitted')`,
    ).all();
    const abortedIds: string[] = [];
    for (const r of inFlightRows) {
      this.transitionWindow(
        r.id,
        'aborted_on_boot',
        'Daemon restarted while checkout was in progress; verify merchant confirmation before retrying to avoid duplicate charge.',
      );
      abortedIds.push(r.id);
    }

    return { expiredCount: expiredRows.length, abortedInFlightIds: abortedIds };
  }
}
