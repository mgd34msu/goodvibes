import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { foldSearchText, unrefTimer } from '@goodvibes/contracts';
import { runStatements } from '@goodvibes/kernel';
import { sameForAddress } from './mail-address.ts';

/**
 * Inbound daemon email triage & expectation supervisor:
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
  /** Missing when another machine of the group has fetched it. */
  readonly matchedEmailId?: string | undefined;
  /** When it arrived; missing while it is waited for. */
  readonly matchedAt?: number | undefined;
  readonly createdAt: number;
}

export interface InboundTriageNotice {
  readonly emailId: string;
  /** `default` is the mailbox set up in the settings. */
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
}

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

const comparableAddress = (text: string): string => sameForAddress(text.trim().normalize('NFC'));

/** `wanted` is an address, `@` and a host, or only a host, which stands for those below it too. */
function isFrom(canonicalAddr: string, wanted: string): boolean {
  const address = comparableAddress(canonicalAddr);
  const pattern = comparableAddress(wanted);
  if (!address || !pattern) return false;
  const host = address.slice(address.lastIndexOf('@') + 1);
  if (pattern.startsWith('@')) return host === pattern.slice(1);
  if (pattern.includes('@')) return address === pattern;
  return host === pattern || host.endsWith(`.${pattern}`);
}

const comparableSubject = (text: string): string => foldSearchText(text).replace(/\s+/g, ' ').trim();

export class InboundMailSupervisor {
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private activeTickAbort: AbortController | null = null;
  private pollGen = 0;
  private stopped = false;
  /** Hears when the user waits for another mail or for one less, and when one has arrived. */
  onExpectationsChanged: (() => void) | undefined;

  constructor(
    private readonly db: Database,
    private readonly onNotice?: (notice: InboundTriageNotice) => void,
    private readonly options?: InboundMailSupervisorOptions,
  ) {
    runStatements(this.db, `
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
    const expiresAt = now + Math.max(60_000, ttl);
    if (Number.isNaN(new Date(expiresAt).getTime())) {
      throw new Error('There is no date that far away. Give a shorter time to wait');
    }
    const label = input.label.trim();
    if (!label) {
      throw new Error('Email expectation label cannot be empty');
    }
    const fromPattern = input.fromPattern?.trim() || null;
    const subjectPattern = input.subjectPattern?.trim() || null;
    if (!fromPattern && !subjectPattern) {
      throw new Error('Email expectation requires at least one of fromPattern or subjectPattern (wildcard expectations are disallowed)');
    }
    this.db.query(
      `INSERT INTO mod_email_expectations (id, label, from_pattern, subject_pattern, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(id, label, fromPattern, subjectPattern, expiresAt, now);
    this.onExpectationsChanged?.();
    return {
      id,
      label,
      ...(fromPattern ? { fromPattern } : {}),
      ...(subjectPattern ? { subjectPattern } : {}),
      expiresAt,
      createdAt: now,
    };
  }

  /** One that was added or changed on another machine. What has arrived here stays arrived. */
  putExpectation({ id, label, fromPattern, subjectPattern, expiresAt, matchedAt, createdAt }: EmailExpectation): void {
    this.db.query(
      `INSERT INTO mod_email_expectations (id, label, from_pattern, subject_pattern, expires_at, matched_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET label = excluded.label, from_pattern = excluded.from_pattern, subject_pattern = excluded.subject_pattern,
         expires_at = excluded.expires_at, matched_at = COALESCE(excluded.matched_at, matched_at), created_at = excluded.created_at`,
    ).run(id, label, fromPattern ?? null, subjectPattern ?? null, expiresAt, matchedAt ?? null, createdAt);
  }

  /** Stops waiting for it, or takes it off the list when that is over. */
  removeExpectation(id: string): boolean {
    const isRemoved = this.db.query('DELETE FROM mod_email_expectations WHERE id = ?').run(id).changes > 0;
    if (isRemoved) this.onExpectationsChanged?.();
    return isRemoved;
  }

  /** What is still waited for; with `isWithPast` also what arrived or did not come in time, after it, until the owner takes it off the list. */
  listExpectations(isWithPast = false): EmailExpectation[] {
    const rows = this.db.query<
      { id: string; label: string; from_pattern: string | null; subject_pattern: string | null; expires_at: number; matched_email_id: string | null; matched_at: number | null; created_at: number },
      [number, boolean]
    >(
      `SELECT * FROM (SELECT *, matched_at IS NULL AND expires_at > ? AS is_waiting FROM mod_email_expectations)
       WHERE is_waiting OR ? ORDER BY is_waiting DESC, created_at DESC, id`,
    ).all(Date.now(), isWithPast);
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
    const active = this.listExpectations();
    const canonicalFrom = extractCanonicalEmailAddress(msg.rawFromAddr ?? msg.fromAddr);
    const subject = active.length > 0 ? comparableSubject(msg.subject) : '';
    const matchedIds: string[] = [];

    for (const exp of active) {
      // Skip malformed legacy wildcard rows that have neither pattern
      if (!exp.fromPattern && !exp.subjectPattern) continue;
      // Mail servers tell the time in whole seconds.
      if (arrivedAt < Math.floor(exp.createdAt / 1000) * 1000) continue;
      const fromOk = !exp.fromPattern || isFrom(canonicalFrom, exp.fromPattern);
      const subjOk = !exp.subjectPattern || subject.includes(comparableSubject(exp.subjectPattern));
      if (fromOk && subjOk) {
        const res = this.db.query(
          'UPDATE mod_email_expectations SET matched_email_id = ?, matched_at = ? WHERE id = ? AND matched_at IS NULL',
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
      this.onExpectationsChanged?.();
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

  /** The first time comes with `whenStarted`, without it only after `intervalMs`. */
  startPolling(intervalMs: number, tick: (signal: AbortSignal) => Promise<void>, whenStarted?: Promise<void>): void {
    this.stop();
    this.stopped = false;
    const gen = ++this.pollGen;
    const clamped = Math.max(15_000, Number.isFinite(intervalMs) ? Math.floor(intervalMs) : 60_000);
    let inFlight = false;
    const poll = (): void => {
      if (inFlight || this.stopped || gen !== this.pollGen) return;
      inFlight = true;
      const tickAc = new AbortController();
      this.activeTickAbort = tickAc;

      const runTick = async (): Promise<void> => {
        if (this.stopped || gen !== this.pollGen || tickAc.signal.aborted) return;
        await tick(tickAc.signal);
      };

      // Keep `inFlight = true` until `runTick()` settles so overlapping background poll storms can never accumulate across ticks.
      void runTick()
        .catch(() => { /* resilient background poll */ })
        .finally(() => {
          if (this.activeTickAbort === tickAc) {
            this.activeTickAbort = null;
          }
          inFlight = false;
        });
    };
    this.pollTimer = setInterval(poll, clamped);
    unrefTimer(this.pollTimer);
    void whenStarted?.then(poll, () => {});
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
