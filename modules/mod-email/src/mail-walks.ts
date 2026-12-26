/**
 * How far down each mailbox has been fetched. A sync brings what is new. What lies below comes in walks from the top
 * down, a few mails at a time: the mails that came in since the last one there was, when a sync could not go on from it,
 * and older ones when somebody scrolls to them or searches for them.
 */
import type { Database } from 'bun:sqlite';
import type { SchemaMigrationSpec } from '@goodvibes/kernel';
import type { EmailFolder } from './headers-and-attachments.ts';
import type { MailAttachments } from './received-attachments.ts';

export const MAIL_WALKS_DDL = `
  CREATE TABLE IF NOT EXISTS mod_email_walks (
    mailbox TEXT NOT NULL,
    walk TEXT NOT NULL,
    at INTEGER,
    uid INTEGER,
    numbering INTEGER,
    until INTEGER,
    is_done INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (mailbox, walk)
  );
`;

const MESSAGE_ID_INDEX = 'CREATE INDEX IF NOT EXISTS idx_emails_message ON mod_emails(message_id, account_id)';

export const MAIL_WALKS_MIGRATION: SchemaMigrationSpec = {
  version: 9,
  name: 'mod_email_v9_older_mails',
  checksumSource: `${MAIL_WALKS_DDL}\n${MESSAGE_ID_INDEX}`,
  up(db: Database): void {
    db.exec(MAIL_WALKS_DDL);
    db.exec(MESSAGE_ID_INDEX);
  },
};

/** Where a walk has come to: everything above it is here. */
export interface Place {
  /** When the next mail came in, or the last one that was fetched, in milliseconds. */
  readonly at: number;
  /** The number of the lowest mail that was looked at, and the way the server numbers them; only on IMAP servers. */
  readonly uid?: number | undefined;
  readonly numbering?: number | undefined;
  /** The page of its answer a search has come to; only in Outlook. */
  readonly link?: string | undefined;
  /** The day that search goes back from, and how many mails it has found. */
  readonly searched?: { readonly day?: string | undefined; readonly hits: number } | undefined;
}

export interface Walk {
  /** Missing at the top. */
  readonly place?: Place | undefined;
  /** Only mails that came in since then are wanted. */
  readonly until?: number | undefined;
  readonly isDone: boolean;
}

/** What the next step of a walk is after. */
export interface WalkWish extends Walk {
  readonly folder?: EmailFolder | undefined;
  /** Only mails that hold all of these words. */
  readonly words: readonly string[];
}

/** Where a walk has come to with a step. */
export interface Reached {
  readonly place: Place;
  readonly isDone: boolean;
}

/** The mails a step brought that were not here yet. */
export interface WalkStep<M> extends Reached {
  readonly mails: readonly M[];
}

/** A step fetches so many mails at most. */
export const STEP_MAILS = 25;

/** A mail as Gmail or Outlook has it. */
export interface FetchedMail {
  /** The id it has there. */
  readonly remoteId: string;
  readonly threadId?: string | undefined;
  readonly messageId?: string | undefined;
  readonly inReplyTo?: string | undefined;
  readonly references?: string | undefined;
  readonly fromAddr: string;
  readonly toAddr: string;
  readonly replyTo?: string | undefined;
  readonly subject: string;
  readonly body: string;
  readonly receivedAt: number;
  /** Where Gmail has the mail, and the labels that say so. */
  readonly folder?: EmailFolder | undefined;
  readonly flags?: readonly string[] | undefined;
  readonly received: MailAttachments;
  /** Whether something of the text is missing that another try can bring. */
  readonly isIncomplete: boolean;
}

/**
 * Fetches mails, `atOnce` at a time, until one fails. `upTo` tells how many of the first ones were fetched without a gap;
 * some behind them can have come too.
 */
export async function fetchInTurn<T, M>(
  wanted: readonly T[], atOnce: number, fetchOne: (one: T) => Promise<M>,
): Promise<{ readonly fetched: ReadonlyMap<T, M>; readonly upTo: number; readonly fault?: unknown }> {
  const fetched = new Map<T, M>();
  let fault: unknown;
  let next = 0;
  await Promise.all(Array.from({ length: atOnce }, async () => {
    while (fault === undefined && next < wanted.length) {
      const one = wanted[next]!;
      next += 1;
      try {
        fetched.set(one, await fetchOne(one));
      } catch (err) {
        fault ??= err;
      }
    }
  }));
  const missing = wanted.findIndex((one) => !fetched.has(one));
  return { fetched, upTo: missing < 0 ? wanted.length : missing, ...(fault !== undefined ? { fault } : {}) };
}

/** The walk that closes the gap between the mails that were here and those a sync brought. */
export const GAP = 'gap';

interface WalkRow {
  readonly at: number | null;
  readonly uid: number | null;
  readonly numbering: number | null;
  readonly until: number | null;
  readonly isDone: number;
}

export function readWalk(db: Database, mailbox: string, walk: string): Walk | undefined {
  const row = db.query<WalkRow, [string, string]>(
    'SELECT at, uid, numbering, until, is_done AS isDone FROM mod_email_walks WHERE mailbox = ? AND walk = ?',
  ).get(mailbox, walk);
  if (!row) return undefined;
  return {
    ...(row.at !== null ? { place: { at: row.at, ...(row.uid !== null ? { uid: row.uid, numbering: row.numbering ?? 0 } : {}) } } : {}),
    ...(row.until !== null ? { until: row.until } : {}),
    isDone: row.isDone === 1,
  };
}

export function saveWalk(db: Database, mailbox: string, walk: string, { place, until, isDone }: Walk): void {
  db.query('INSERT OR REPLACE INTO mod_email_walks (mailbox, walk, at, uid, numbering, until, is_done) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(mailbox, walk, place?.at ?? null, place?.uid ?? null, place?.numbering ?? null, until ?? null, isDone ? 1 : 0);
}

/** Mails since then can be missing: a walk brings them, from the top down. One that was under way starts again. */
export function openGap(db: Database, mailbox: string, until: number): void {
  const open = readWalk(db, mailbox, GAP);
  saveWalk(db, mailbox, GAP, { until: open && !open.isDone ? Math.min(open.until ?? until, until) : until, isDone: false });
}

/** An account gets the mails of a former one, and with them how far down that was fetched. */
export function takeOverWalks(db: Database, former: string, now: string): void {
  const gap = readWalk(db, former, GAP);
  if (gap && !gap.isDone && gap.until !== undefined) openGap(db, now, gap.until);
  db.query('UPDATE OR IGNORE mod_email_walks SET mailbox = ? WHERE mailbox = ? AND walk <> ?').run(now, former, GAP);
  dropWalks(db, former);
}

export function dropWalks(db: Database, mailbox: string, walk = '%'): void {
  db.query('DELETE FROM mod_email_walks WHERE mailbox = ? AND walk LIKE ?').run(mailbox, walk);
}
