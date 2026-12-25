import type { Database } from 'bun:sqlite';
import { unrefTimer } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { sanitizeInboundHeader } from './headers-and-attachments.ts';
import { rereadViaImap, type ImapFetchedMessage, type ImapMailbox, type ImapReread } from './imap.ts';

/**
 * 4.3.0 and before kept only the first 16 KB of a mail from an IMAP server, and the time it was fetched as its date.
 * Each of those mails carries in `reread_tries` how often it may still be read again; the mark goes away once that is
 * done. So a job that was interrupted goes on where it stopped, and once all is done there is nothing left to do.
 */
export const REREAD_TRIES = 3;
const REREAD_BATCH = 25;
/** Every batch logs in anew; mail servers refuse logins that come too fast, and new mail needs them as well. */
const REREAD_PAUSE_MS = 5_000;

interface OldMail {
  readonly id: string;
  readonly uid: number;
  readonly messageId: string | null;
  readonly fromAddr: string;
  readonly subject: string;
  readonly tries: number;
}

/** The newest first; one that failed before comes last and alone, so that it cannot spoil the others. */
function nextOldMails(db: Database, accountId: string): readonly OldMail[] {
  const mails = db.query<OldMail, [string, number]>(
    `SELECT id, uid, message_id AS messageId, from_addr AS fromAddr, subject, reread_tries AS tries
     FROM mod_emails WHERE account_id = ? AND reread_tries > 0
     ORDER BY reread_tries DESC, uid DESC LIMIT ?`,
  ).all(accountId, REREAD_BATCH);
  const first = mails[0];
  if (first && first.tries < REREAD_TRIES) return [first];
  return mails.filter((m) => m.tries === REREAD_TRIES);
}

function isSameMail(stored: OldMail, found: ImapFetchedMessage): boolean {
  // 4.3.0 kept a header with its passwords hidden
  const isHeader = (raw: string, kept: string): boolean => {
    const header = sanitizeInboundHeader(raw);
    return header === kept || redactLocalText(header) === kept;
  };
  return stored.messageId !== null
    ? isHeader(found.messageId ?? '', stored.messageId)
    : !found.messageId && isHeader(found.fromAddr, stored.fromAddr) && isHeader(found.subject, stored.subject);
}

export function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    unrefTimer(timer);
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Put date and text of the mails right that 4.3.0 stored from an IMAP mailbox. Runs beside the syncs of the mailbox
 * and changes nothing but these two, so no mail counts as new or is matched to a wait. A mail that is no longer on
 * the server stays as it is.
 */
export async function rereadOldImapMails(job: {
  readonly db: Database;
  /** The account as it is written in the stored mails. */
  readonly accountId: string;
  readonly mailbox: ImapMailbox & { readonly signal: AbortSignal };
  readonly uidValidity: number;
  /** The id under which the mail with a UID is stored, for the numbering `uidValidity` stands for. */
  readonly storedId: (uid: number) => string;
  readonly isStopped: () => boolean;
}): Promise<void> {
  const { db, accountId, isStopped } = job;
  const setTries = (mail: OldMail, tries: number | null): void => {
    db.query('UPDATE mod_emails SET reread_tries = ? WHERE id = ?').run(tries, mail.id);
  };
  while (!isStopped()) {
    const batch = nextOldMails(db, accountId);
    if (batch.length === 0) return;
    const mails: OldMail[] = [];
    for (const mail of batch) {
      // Stored under an earlier numbering of the server, its UID means another mail now
      if (mail.id === job.storedId(mail.uid)) mails.push(mail);
      else setTries(mail, null);
    }
    if (mails.length === 0) continue;

    let answer: ImapReread | undefined;
    try {
      answer = await rereadViaImap({ ...job.mailbox, uids: mails.map((m) => m.uid), uidValidity: job.uidValidity });
    } catch { /* counted below; the next sync goes on */ }
    if (isStopped()) return;
    if (answer && !answer.isSameNumbering) {
      db.query('UPDATE mod_emails SET reread_tries = NULL WHERE account_id = ? AND reread_tries > 0').run(accountId);
      return;
    }
    const reached = mails.filter((m) => answer && !answer.notReached.has(m.uid));
    if (!answer || reached.length === 0) {
      for (const mail of mails) setTries(mail, mail.tries - 1);
      return;
    }

    const found = new Map(answer.messages.map((m) => [m.uid, m]));
    for (const mail of reached) {
      const now = found.get(mail.uid);
      if (now && isSameMail(mail, now)) {
        const isLastTry = mail.tries === 1;
        // The date is right even when the text did not come whole; the text itself waits for a better try.
        const isTextUsable = now.incomplete === undefined || (now.incomplete === 'cut' && isLastTry);
        db.query(
          `UPDATE mod_emails SET received_at = COALESCE(?, received_at), body = COALESCE(NULLIF(?, ''), body), reread_tries = ?
           WHERE id = ?`,
        ).run(
          now.receivedAt ?? null,
          isTextUsable ? now.body : null,
          isTextUsable ? null : mail.tries - 1,
          mail.id,
        );
      } else {
        setTries(mail, null);
      }
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      if (isStopped()) return;
    }
    if (nextOldMails(db, accountId).length === 0) return;
    await pause(REREAD_PAUSE_MS, job.mailbox.signal);
  }
}
