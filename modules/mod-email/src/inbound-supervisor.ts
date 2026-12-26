import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { unrefTimer } from '@goodvibes/contracts';

/**
 * Inbound daemon email triage & expectation supervisor lifted from v3 `platform/email/inbound-supervisor.ts`:
 * - Tracks per-account durable sync cursors (`mod_email_cursors`: `historyId` / `uidValidity` / `lastUid`).
 * - Tracks owner-registered email expectations (`mod_email_expectations`: e.g., waiting for order confirmation,
 *   flight receipt, or reply from a specific sender/subject keyword).
 * - Record-before-notice discipline: persists the matched triage record BEFORE firing the notification callback,
 *   and NEVER auto-spawns privileged agent runs from untrusted email content.
 */

export interface EmailSyncCursor {
  readonly accountId: string;
  readonly mailbox: string;
  readonly historyId?: string | undefined;
  readonly uidValidity?: number | undefined;
  readonly lastUid?: number | undefined;
  readonly updatedAt: number;
}

export interface EmailExpectation {
  readonly id: string;
  readonly label: string;
  readonly fromPattern?: string | undefined;
  readonly subjectPattern?: string | undefined;
  readonly expiresAt: number;
  readonly matchedEmailId?: string | undefined;
  readonly matchedAt?: number | undefined;
  readonly createdAt: number;
}

export interface InboundTriageNotice {
  readonly emailId: string;
  readonly accountId: string;
  readonly fromAddr: string;
  readonly subject: string;
  readonly matchedExpectationIds: readonly string[];
  readonly receivedAt: number;
  /** The `Message-ID` the mail carries, the same on every machine that fetches it. */
  readonly messageId?: string | undefined;
}

export interface InboundMailSupervisorOptions {
  readonly secretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  readonly warmSecrets?: (() => Promise<void>) | undefined;
}

const MAX_EMAIL_EXPECTATIONS = 1_000;
const MAX_EXPECTATION_TEXT_CHARS = 256;
const UNRESOLVED_SUPERVISOR_SECRET_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
const DISALLOWED_SUPERVISOR_INTERNAL_REF_RE = /(?:^|[\s=,;:'"])(?:(?:secret|goodvibes):\/\/|(?:env|file):)/i;
/** The first dot of the host with something in front is found without going back, for others write these headers. */
const CANONICAL_ADDR_SPEC_RE = /^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\=?][^\s@<>(),;:"\\=?.]*\.[^\s@<>(),;:"\\=?]+$/;

/**
 * Extract the canonical RFC 5322 addr-spec (`local@domain`) from a RAW (pre-RFC-2047) `From:` header,
 * stripping quoted display names and comments so `"billing@stripe.com" <spam@evil.org>` or
 * RFC 2047 encoded angle-brackets/comments can never spoof the sender address.
 */
export function extractCanonicalEmailAddress(rawFrom: string): string {
  const clean = rawFrom.replace(/[\r\n\0]+/g, ' ').trim();
  if (!clean) return '';
  // Strip RFC 5322 quoted strings and parenthesized comments so embedded `<...>` or `@` in display names are ignored.
  let unquoted = '';
  let inQuote = false;
  let commentDepth = 0;
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i]!;
    if (inQuote) {
      if (ch === '\\' && i + 1 < clean.length) {
        i += 1;
      } else if (ch === '"') {
        inQuote = false;
      }
      continue;
    }
    if (commentDepth > 0) {
      if (ch === '\\' && i + 1 < clean.length) {
        i += 1;
      } else if (ch === '(') {
        commentDepth += 1;
      } else if (ch === ')') {
        commentDepth -= 1;
      }
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      continue;
    }
    if (ch === '(') {
      commentDepth = 1;
      continue;
    }
    if (ch === ')') {
      return '';
    }
    unquoted += ch;
  }
  // Fail closed on unclosed quoted strings or comments at EOF
  if (inQuote || commentDepth > 0) return '';
  const trimmed = unquoted.trim();
  if (!trimmed) return '';
  // Prefer angle-addr `<local@domain>` when present (RFC 5322 §3.4)
  const firstLt = trimmed.indexOf('<');
  const lastLt = trimmed.lastIndexOf('<');
  const firstGt = trimmed.indexOf('>');
  const lastGt = trimmed.lastIndexOf('>');
  if (firstLt !== -1 || firstGt !== -1) {
    if (
      firstLt === -1
      || firstGt === -1
      || firstLt !== lastLt
      || firstGt !== lastGt
      || lastGt <= lastLt
      || lastGt !== trimmed.length - 1
    ) {
      return '';
    }
    const candidate = trimmed.slice(lastLt + 1, lastGt).trim().toLowerCase();
    return CANONICAL_ADDR_SPEC_RE.test(candidate) ? candidate : '';
  }
  const bare = trimmed.toLowerCase();
  return CANONICAL_ADDR_SPEC_RE.test(bare) ? bare : '';
}

function matchesFromPattern(canonicalAddr: string, pattern: string): boolean {
  if (!canonicalAddr) return false;
  const normalizedPattern = pattern.trim().toLowerCase();
  if (!normalizedPattern) return false;
  if (normalizedPattern.startsWith('@')) {
    const targetDomain = normalizedPattern.slice(1);
    if (!targetDomain) return false;
    const atIdx = canonicalAddr.lastIndexOf('@');
    const addrDomain = atIdx !== -1 ? canonicalAddr.slice(atIdx + 1) : '';
    return addrDomain === targetDomain;
  }
  if (normalizedPattern.includes('@')) {
    return canonicalAddr === normalizedPattern;
  }
  const atIdx = canonicalAddr.lastIndexOf('@');
  const addrDomain = atIdx !== -1 ? canonicalAddr.slice(atIdx + 1) : '';
  return addrDomain === normalizedPattern || addrDomain.endsWith(`.${normalizedPattern}`);
}

export class InboundMailSupervisor {
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private activeTickAbort: AbortController | null = null;
  private pollGen = 0;
  private stopped = false;

  constructor(
    private readonly db: Database,
    private readonly onNotice?: (notice: InboundTriageNotice) => void,
    private readonly options?: InboundMailSupervisorOptions,
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_email_cursors (
        account_id TEXT NOT NULL,
        mailbox TEXT NOT NULL,
        history_id TEXT,
        uid_validity INTEGER,
        last_uid INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, mailbox)
      );
      CREATE TABLE IF NOT EXISTS mod_email_expectations (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        from_pattern TEXT,
        subject_pattern TEXT,
        expires_at INTEGER NOT NULL,
        matched_email_id TEXT,
        matched_at INTEGER,
        created_at INTEGER NOT NULL
      );
    `);
  }

  getCursor(accountId: string, mailbox = 'INBOX'): EmailSyncCursor | null {
    const row = this.db.query<
      { account_id: string; mailbox: string; history_id: string | null; uid_validity: number | null; last_uid: number | null; updated_at: number },
      [string, string]
    >('SELECT * FROM mod_email_cursors WHERE account_id = ? AND mailbox = ?').get(accountId, mailbox);
    if (!row) return null;
    return {
      accountId: row.account_id,
      mailbox: row.mailbox,
      ...(row.history_id !== null ? { historyId: row.history_id } : {}),
      ...(row.uid_validity !== null ? { uidValidity: row.uid_validity } : {}),
      ...(row.last_uid !== null ? { lastUid: row.last_uid } : {}),
      updatedAt: row.updated_at,
    };
  }

  saveCursor(input: {
    readonly accountId: string;
    readonly mailbox?: string | undefined;
    readonly historyId?: string | null | undefined;
    readonly resetHistoryId?: boolean | undefined;
    readonly uidValidity?: number | null | undefined;
    readonly lastUid?: number | null | undefined;
  }): EmailSyncCursor {
    const mailbox = input.mailbox ?? 'INBOX';
    const now = Date.now();
    const existing = this.getCursor(input.accountId, mailbox);

    // Prevent backward cursor races on concurrent/out-of-order sync completions:
    // - Numeric Gmail historyId only moves forward unless explicitly cleared (`null`) or reset (`resetHistoryId: true` on 404).
    // - IMAP lastUid only moves forward unless uidValidity rotated or explicitly cleared (`null`).
    let effectiveHistoryId: string | null = existing?.historyId ?? null;
    if (input.historyId !== undefined) {
      if (input.historyId === null) {
        effectiveHistoryId = null;
      } else if (
        !input.resetHistoryId
        && existing?.historyId
        && /^\d+$/.test(existing.historyId)
        && /^\d+$/.test(input.historyId)
      ) {
        effectiveHistoryId = BigInt(input.historyId) >= BigInt(existing.historyId)
          ? input.historyId
          : existing.historyId;
      } else {
        effectiveHistoryId = input.historyId;
      }
    }

    const uidValidityChanged =
      input.uidValidity !== undefined
      && input.uidValidity !== null
      && existing?.uidValidity !== undefined
      && existing.uidValidity !== input.uidValidity;

    const effectiveUidValidity: number | null = input.uidValidity !== undefined
      ? input.uidValidity
      : (existing?.uidValidity ?? null);

    let effectiveLastUid: number | null = existing?.lastUid ?? null;
    if (input.lastUid !== undefined) {
      if (input.lastUid === null || uidValidityChanged || existing?.lastUid === undefined) {
        effectiveLastUid = input.lastUid;
      } else {
        effectiveLastUid = Math.max(existing.lastUid, input.lastUid);
      }
    }

    this.db.query(
      `INSERT INTO mod_email_cursors (account_id, mailbox, history_id, uid_validity, last_uid, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id, mailbox) DO UPDATE SET
         history_id = excluded.history_id,
         uid_validity = excluded.uid_validity,
         last_uid = excluded.last_uid,
         updated_at = excluded.updated_at`,
    ).run(
      input.accountId,
      mailbox,
      effectiveHistoryId,
      effectiveUidValidity,
      effectiveLastUid,
      now,
    );
    return this.getCursor(input.accountId, mailbox)!;
  }

  addExpectation(input: {
    readonly label: string;
    readonly fromPattern?: string | undefined;
    readonly subjectPattern?: string | undefined;
    readonly ttlMs?: number | undefined;
  }): EmailExpectation {
    const id = `eexp_${randomUUID().slice(0, 10)}`;
    const now = Date.now();
    const ttl = typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs)
      ? input.ttlMs
      : 7 * 24 * 3600_000;
    const expiresAt = now + Math.max(60_000, Math.min(ttl, 30 * 24 * 3600_000));
    const label = input.label.trim().slice(0, MAX_EXPECTATION_TEXT_CHARS);
    if (!label) {
      throw new Error('Email expectation label cannot be empty');
    }
    const fromPattern = input.fromPattern?.trim().toLowerCase().slice(0, MAX_EXPECTATION_TEXT_CHARS) || null;
    const subjectPattern = input.subjectPattern?.trim().toLowerCase().slice(0, MAX_EXPECTATION_TEXT_CHARS) || null;
    if (!fromPattern && !subjectPattern) {
      throw new Error('Email expectation requires at least one of fromPattern or subjectPattern (wildcard expectations are disallowed)');
    }
    this.pruneExpiredExpectations(now);
    this.db.query(
      `INSERT INTO mod_email_expectations (id, label, from_pattern, subject_pattern, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(id, label, fromPattern, subjectPattern, expiresAt, now);
    return {
      id,
      label,
      ...(fromPattern ? { fromPattern } : {}),
      ...(subjectPattern ? { subjectPattern } : {}),
      expiresAt,
      createdAt: now,
    };
  }

  pruneExpiredExpectations(now = Date.now()): void {
    this.db.query(
      'DELETE FROM mod_email_expectations WHERE matched_email_id IS NULL AND expires_at <= ?',
    ).run(now);
    const total = this.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_email_expectations').get()?.c ?? 0;
    if (total > MAX_EMAIL_EXPECTATIONS) {
      const excess = total - MAX_EMAIL_EXPECTATIONS;
      this.db.query(
        `DELETE FROM mod_email_expectations WHERE id IN (
           SELECT id FROM mod_email_expectations
           ORDER BY CASE WHEN matched_email_id IS NULL THEN 1 ELSE 0 END ASC, created_at ASC, rowid ASC
           LIMIT ?
         )`,
      ).run(excess);
    }
  }

  listExpectations(includeMatched = false, limit = 100): EmailExpectation[] {
    const now = Date.now();
    const clampedLimit = Math.max(1, Math.min(MAX_EMAIL_EXPECTATIONS, Math.floor(Number.isFinite(limit) ? limit : 100)));
    const rows = includeMatched
      ? this.db.query<
          { id: string; label: string; from_pattern: string | null; subject_pattern: string | null; expires_at: number; matched_email_id: string | null; matched_at: number | null; created_at: number },
          [number]
        >('SELECT * FROM mod_email_expectations ORDER BY created_at DESC LIMIT ?').all(clampedLimit)
      : this.db.query<
          { id: string; label: string; from_pattern: string | null; subject_pattern: string | null; expires_at: number; matched_email_id: string | null; matched_at: number | null; created_at: number },
          [number, number]
        >('SELECT * FROM mod_email_expectations WHERE matched_email_id IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT ?').all(now, clampedLimit);
    return rows.map((r) => ({
      id: r.id,
      label: r.label,
      ...(r.from_pattern ? { fromPattern: r.from_pattern } : {}),
      ...(r.subject_pattern ? { subjectPattern: r.subject_pattern } : {}),
      expiresAt: r.expires_at,
      ...(r.matched_email_id ? { matchedEmailId: r.matched_email_id } : {}),
      ...(r.matched_at !== null ? { matchedAt: r.matched_at } : {}),
      createdAt: r.created_at,
    }));
  }

  /**
   * Match an already-persisted inbound email against active expectations (record-before-notice).
   * Only mail that reached the mailbox after the wait began can be what is being waited for.
   */
  triagePersistedInbound(msg: {
    readonly emailId: string;
    readonly accountId: string;
    readonly fromAddr: string;
    readonly rawFromAddr?: string | undefined;
    readonly subject: string;
    readonly receivedAt: number;
    /** When the mail reached the mailbox, where that differs from the date it carries. */
    readonly arrivedAt?: number | undefined;
    readonly messageId?: string | undefined;
  }): InboundTriageNotice {
    const arrivedAt = msg.arrivedAt ?? msg.receivedAt;
    const now = Date.now();
    this.pruneExpiredExpectations(now);
    const active = this.listExpectations(false, MAX_EMAIL_EXPECTATIONS);
    const canonicalFrom = extractCanonicalEmailAddress(msg.rawFromAddr ?? msg.fromAddr);
    const subjLower = msg.subject.toLowerCase();
    const matchedIds: string[] = [];

    for (const exp of active) {
      // Skip malformed legacy wildcard rows that have neither pattern
      if (!exp.fromPattern && !exp.subjectPattern) continue;
      // Mail servers tell the time in whole seconds.
      if (arrivedAt < Math.floor(exp.createdAt / 1000) * 1000) continue;
      const fromOk = !exp.fromPattern || matchesFromPattern(canonicalFrom, exp.fromPattern);
      const subjOk = !exp.subjectPattern || subjLower.includes(exp.subjectPattern);
      if (fromOk && subjOk) {
        const res = this.db.query(
          'UPDATE mod_email_expectations SET matched_email_id = ?, matched_at = ? WHERE id = ? AND matched_email_id IS NULL',
        ).run(msg.emailId, now, exp.id);
        if (res.changes > 0) {
          matchedIds.push(exp.id);
        }
      }
    }

    const notice: InboundTriageNotice = {
      emailId: msg.emailId,
      accountId: msg.accountId,
      fromAddr: msg.fromAddr,
      subject: msg.subject,
      matchedExpectationIds: matchedIds,
      receivedAt: msg.receivedAt,
      ...(msg.messageId ? { messageId: msg.messageId } : {}),
    };
    if (matchedIds.length > 0) {
      this.onNotice?.(notice);
    }
    return notice;
  }

  /** Resolve a secret asynchronously (refreshing external `op://` refs across TTLs; rejects internal vault URIs). */
  async getSecret(key: string): Promise<string | undefined> {
    if (!this.options?.secretResolverAsync) return undefined;
    if (DISALLOWED_SUPERVISOR_INTERNAL_REF_RE.test(key.trim())) return undefined;
    const resolved = await this.options.secretResolverAsync(key);
    const trimmed = resolved?.trim();
    if (!trimmed || /[\r\n\0]/.test(trimmed) || UNRESOLVED_SUPERVISOR_SECRET_REF_RE.test(trimmed)) return undefined;
    return trimmed;
  }

  startPolling(
    intervalMs: number,
    tick: (signal: AbortSignal) => Promise<void>,
    options?: { readonly tickTimeoutMs?: number | undefined },
  ): void {
    this.stop();
    this.stopped = false;
    const gen = ++this.pollGen;
    const clamped = Math.max(15_000, Number.isFinite(intervalMs) ? Math.floor(intervalMs) : 60_000);
    const tickTimeoutMs = Math.max(
      15_000,
      options?.tickTimeoutMs !== undefined && Number.isFinite(options.tickTimeoutMs)
        ? Math.floor(options.tickTimeoutMs)
        : Math.max(120_000, clamped * 2),
    );
    let inFlight = false;
    this.pollTimer = setInterval(() => {
      if (inFlight || this.stopped || gen !== this.pollGen) return;
      inFlight = true;
      const tickAc = new AbortController();
      this.activeTickAbort = tickAc;
      let watchdogTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
        watchdogTimer = null;
        try {
          tickAc.abort(new Error(`Inbound mail poll tick exceeded overall deadline (${tickTimeoutMs}ms)`));
        } catch { /* ignore */ }
      }, tickTimeoutMs);
      unrefTimer(watchdogTimer);

      const runTick = async (): Promise<void> => {
        if (this.options?.warmSecrets) {
          await this.options.warmSecrets().catch(() => { /* best-effort secret warm before poll */ });
        }
        if (this.stopped || gen !== this.pollGen || tickAc.signal.aborted) return;
        await tick(tickAc.signal);
      };

      // Keep `inFlight = true` until `runTick()` settles (watchdog aborts `tickAc` to cancel sockets/fetches)
      // so overlapping background poll storms can never accumulate across ticks.
      void runTick()
        .catch(() => { /* resilient background poll */ })
        .finally(() => {
          if (watchdogTimer) {
            clearTimeout(watchdogTimer);
            watchdogTimer = null;
          }
          if (this.activeTickAbort === tickAc) {
            this.activeTickAbort = null;
          }
          inFlight = false;
        });
    }, clamped);
    unrefTimer(this.pollTimer);
  }

  stop(): void {
    this.stopped = true;
    this.pollGen += 1;
    if (this.activeTickAbort) {
      try { this.activeTickAbort.abort(new Error('InboundMailSupervisor stopped')); } catch { /* ignore */ }
      this.activeTickAbort = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }
}
