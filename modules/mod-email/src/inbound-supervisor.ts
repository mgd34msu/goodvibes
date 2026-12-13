import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { redactLocalText } from '@goodvibes/redaction';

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
}

export class InboundMailSupervisor {
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly db: Database,
    private readonly onNotice?: (notice: InboundTriageNotice) => void,
    private readonly getExtraSecrets?: (() => readonly string[]) | undefined,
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
    readonly uidValidity?: number | null | undefined;
    readonly lastUid?: number | null | undefined;
  }): EmailSyncCursor {
    const mailbox = input.mailbox ?? 'INBOX';
    const now = Date.now();
    const hasHistoryId = input.historyId !== undefined ? 1 : 0;
    const hasUidValidity = input.uidValidity !== undefined ? 1 : 0;
    const hasLastUid = input.lastUid !== undefined ? 1 : 0;
    this.db.query(
      `INSERT INTO mod_email_cursors (account_id, mailbox, history_id, uid_validity, last_uid, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_id, mailbox) DO UPDATE SET
         history_id = CASE WHEN ? THEN excluded.history_id ELSE mod_email_cursors.history_id END,
         uid_validity = CASE WHEN ? THEN excluded.uid_validity ELSE mod_email_cursors.uid_validity END,
         last_uid = CASE WHEN ? THEN excluded.last_uid ELSE mod_email_cursors.last_uid END,
         updated_at = excluded.updated_at`,
    ).run(
      input.accountId,
      mailbox,
      input.historyId ?? null,
      input.uidValidity ?? null,
      input.lastUid ?? null,
      now,
      hasHistoryId,
      hasUidValidity,
      hasLastUid,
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
    const expiresAt = now + Math.max(60_000, Math.min(input.ttlMs ?? 7 * 24 * 3600_000, 30 * 24 * 3600_000));
    const label = redactLocalText(input.label.trim(), this.getExtraSecrets?.());
    const fromPattern = input.fromPattern?.trim().toLowerCase() || null;
    const subjectPattern = input.subjectPattern?.trim().toLowerCase() || null;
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

  listExpectations(includeMatched = false): EmailExpectation[] {
    const rows = this.db.query<
      { id: string; label: string; from_pattern: string | null; subject_pattern: string | null; expires_at: number; matched_email_id: string | null; matched_at: number | null; created_at: number },
      []
    >(includeMatched
      ? 'SELECT * FROM mod_email_expectations ORDER BY created_at DESC LIMIT 100'
      : 'SELECT * FROM mod_email_expectations WHERE matched_email_id IS NULL ORDER BY created_at DESC LIMIT 100').all();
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
   */
  triagePersistedInbound(msg: {
    readonly emailId: string;
    readonly accountId: string;
    readonly fromAddr: string;
    readonly subject: string;
    readonly receivedAt: number;
  }): InboundTriageNotice {
    const now = Date.now();
    const active = this.listExpectations(false).filter((e) => e.expiresAt > now);
    const fromLower = msg.fromAddr.toLowerCase();
    const subjLower = msg.subject.toLowerCase();
    const matchedIds: string[] = [];

    for (const exp of active) {
      const fromOk = !exp.fromPattern || fromLower.includes(exp.fromPattern);
      const subjOk = !exp.subjectPattern || subjLower.includes(exp.subjectPattern);
      if (fromOk && subjOk) {
        this.db.query(
          'UPDATE mod_email_expectations SET matched_email_id = ?, matched_at = ? WHERE id = ? AND matched_email_id IS NULL',
        ).run(msg.emailId, now, exp.id);
        matchedIds.push(exp.id);
      }
    }

    const notice: InboundTriageNotice = {
      emailId: msg.emailId,
      accountId: msg.accountId,
      fromAddr: msg.fromAddr,
      subject: msg.subject,
      matchedExpectationIds: matchedIds,
      receivedAt: msg.receivedAt,
    };
    if (matchedIds.length > 0) {
      this.onNotice?.(notice);
    }
    return notice;
  }

  startPolling(intervalMs: number, tick: () => Promise<void>): void {
    this.stop();
    const clamped = Math.max(15_000, intervalMs);
    let inFlight = false;
    this.pollTimer = setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      try {
        void Promise.resolve(tick())
          .catch(() => { /* resilient background poll */ })
          .finally(() => {
            inFlight = false;
          });
      } catch {
        inFlight = false;
      }
    }, clamped);
    (this.pollTimer as unknown as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }
}
