import type { Database } from 'bun:sqlite';
import { pause } from './imap-reread.ts';
import { keepReceivedAttachments, type AttachmentList } from './received-attachments.ts';

/**
 * 4.4.0 and before did not keep what a fetched mail has attached, and from an IMAP server showed the raw files where
 * there was no text. Each of those mails carries in `attachment_tries` how often it may still be looked up; the mark
 * goes away once that is done, so a job that was interrupted goes on where it stopped.
 */
export const ATTACHMENT_TRIES = 3;

export interface OldMail {
  readonly id: string;
  /** Only mails from an IMAP server have one. */
  readonly uid: number | null;
  readonly messageId: string | null;
  readonly receivedAt: number;
  readonly tries: number;
}

/** How the mails of one mailbox are looked up. */
export interface OldMailLookUp {
  readonly isImap: boolean;
  /** How many at once, and how long to wait before the next ones. */
  readonly atOnce: number;
  readonly pauseMs: number;
  /** Finds what the mails have attached; those that are gone are missing from the answer. */
  readonly lookUp: (mails: readonly OldMail[]) => Promise<ReadonlyMap<OldMail, AttachmentList>>;
}

/** The newest first; one that failed before comes last and alone, so that it cannot spoil the others. */
function nextOldMails(db: Database, accountId: string, { isImap, atOnce }: OldMailLookUp): readonly OldMail[] {
  const mails = db.query<OldMail, [string, number]>(
    `SELECT id, uid, message_id AS messageId, received_at AS receivedAt, attachment_tries AS tries
     FROM mod_emails WHERE account_id = ? AND attachment_tries > 0 AND uid IS ${isImap ? 'NOT NULL' : 'NULL'}
     ORDER BY attachment_tries DESC, received_at DESC LIMIT ?`,
  ).all(accountId, atOnce);
  const first = mails[0];
  if (first && first.tries < ATTACHMENT_TRIES) return [first];
  return mails.filter((m) => m.tries === ATTACHMENT_TRIES);
}

/** Bring in the list for the mails that have none yet. Runs beside the syncs; no mail counts as new through it. */
export async function listOldAttachments(job: OldMailLookUp & {
  readonly db: Database;
  /** The account as it is written in the stored mails. */
  readonly accountId: string;
  readonly signal: AbortSignal;
  readonly isStopped: () => boolean;
}): Promise<void> {
  const { db, accountId, isStopped } = job;
  let mails = nextOldMails(db, accountId, job);
  while (mails.length > 0 && !isStopped()) {
    let found: ReadonlyMap<OldMail, AttachmentList> | undefined;
    try {
      found = await job.lookUp(mails);
    } catch { /* counted below; the next sync goes on */ }
    if (isStopped()) return;
    db.transaction(() => {
      for (const mail of mails) {
        const list = found?.get(mail);
        if (list && list.attachments.length > 0) {
          keepReceivedAttachments(db, mail.id, list.attachments);
          if (!list.hasText) db.query("UPDATE mod_emails SET body = '' WHERE id = ?").run(mail.id);
        }
        db.query('UPDATE mod_emails SET attachment_tries = ? WHERE id = ?').run(found ? null : mail.tries - 1, mail.id);
      }
    })();
    if (!found) return;
    mails = nextOldMails(db, accountId, job);
    if (mails.length > 0 && job.pauseMs > 0) await pause(job.pauseMs, job.signal);
  }
}
