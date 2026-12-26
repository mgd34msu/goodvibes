import type { Database } from 'bun:sqlite';
import { bareSubject, LOCAL_THREAD, localThread } from './answered-mail.ts';
import { pause } from './imap-reread.ts';
import { SAYS_MISSING } from './mail-text.ts';
import { keepReceivedAttachments, type ReceivedAttachment } from './received-attachments.ts';

/**
 * 4.4.0 and before kept only one text of a fetched mail, without the addresses its links go to, and neither what it has
 * attached nor where its answers go. They kept one of several receivers and an Outlook sender without the name, did not
 * know every character set, and from an IMAP server showed the raw files where there was no text. Each of those mails
 * carries in `attachment_tries` how often it may still be looked at in its account; the mark goes away once that is
 * done, so a job that was interrupted goes on where it stopped.
 */
export const LOOK_AGAIN_TRIES = 3;

export interface OldMail {
  readonly id: string;
  /** Only mails from an IMAP server have one. */
  readonly uid: number | null;
  readonly messageId: string | null;
  readonly receivedAt: number;
  readonly tries: number;
  /** Whether its text is missing, in whole or in part, or has letters that could not be read. */
  readonly isTextBroken: boolean;
}

/** A stored mail as its account has it now. */
export interface FoundMail {
  /** Missing when the stored text is right, or when it could not be read now. */
  readonly text?: string | undefined;
  /** Whether a text could not be read; it is tried again then. */
  readonly isUnread: boolean;
  readonly attachments: readonly ReceivedAttachment[];
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly replyTo?: string | undefined;
  readonly subject?: string | undefined;
}

/** How the mails of one mailbox are looked up. */
export interface OldMailLookUp {
  readonly isImap: boolean;
  /** How many at once, and how long to wait before the next ones. */
  readonly atOnce: number;
  readonly pauseMs: number;
  /** Those that are gone are missing from the answer; about a refused one the mail server said nothing. */
  readonly lookUp: (mails: readonly OldMail[]) => Promise<ReadonlyMap<OldMail, FoundMail | 'refused'>>;
}

/**
 * The newest first. Those that were refused before come last, for their last try each alone, so that one that breaks
 * the connection cannot spoil the others, and not at all while they wait.
 */
function nextOldMails(
  db: Database,
  accountId: string,
  { isImap, atOnce, refusedWait }: OldMailLookUp & { readonly refusedWait: boolean },
): readonly OldMail[] {
  const mails = db.query<Omit<OldMail, 'isTextBroken'> & { readonly isTextBroken: number }, [string, string, number]>(
    `SELECT id, uid, message_id AS messageId, received_at AS receivedAt, attachment_tries AS tries,
       body = '' OR instr(body, char(65533)) > 0 OR instr(body, ?) > 0 AS isTextBroken
     FROM mod_emails WHERE account_id = ? AND attachment_tries > 0 AND uid IS ${isImap ? 'NOT NULL' : 'NULL'}
     ORDER BY attachment_tries DESC, received_at DESC LIMIT ?`,
  ).all(SAYS_MISSING, accountId, atOnce).map((mail) => ({ ...mail, isTextBroken: mail.isTextBroken === 1 }));
  const first = mails[0];
  if (!first || (refusedWait && first.tries < LOOK_AGAIN_TRIES)) return [];
  return first.tries === 1 ? [first] : mails.filter((m) => m.tries === first.tries);
}

/** Put a stored mail right. No mail counts as new through it or is matched to a wait. */
function takeOver(db: Database, id: string, found: FoundMail): void {
  const stored = db.query<{
    folder: string; from: string; to: string; subject: string; flags: string | null; thread: string | null; account: string; inReplyTo: string | null;
  }, [string]>(
    `SELECT folder, from_addr AS "from", to_addr AS "to", subject, flags_json AS flags, thread_id AS thread,
       COALESCE(account_id, 'default') AS account, in_reply_to AS inReplyTo
     FROM mod_emails WHERE id = ?`,
  ).get(id);
  if (!stored) return;
  // A draft that was changed here says something else than the one in the account.
  const isOwnVersion = stored.folder === 'drafts' && (stored.flags?.includes('\\\\Draft') ?? false);
  const now: Partial<FoundMail> = isOwnVersion ? {} : found;
  const { text } = now;
  keepReceivedAttachments(db, id, text === undefined ? found.attachments.map(({ textAt: _, ...attachment }) => attachment) : found.attachments);
  const subject = now.subject || stored.subject || '(no subject)';
  const isThreadOfSubject = !stored.inReplyTo && (stored.thread?.startsWith(LOCAL_THREAD) ?? false);
  db.query('UPDATE mod_emails SET body = COALESCE(?, body), from_addr = ?, to_addr = ?, reply_to = ?, subject = ?, thread_id = ? WHERE id = ?').run(
    text ?? null,
    now.from || stored.from,
    now.to || stored.to,
    found.replyTo ?? null,
    subject,
    isThreadOfSubject ? localThread(stored.account, bareSubject(subject) || id) : stored.thread,
    id,
  );
}

/**
 * Look at the marked mails of a mailbox again. Runs beside its syncs. Returns false when the mail server refused what
 * was asked for last: asked again at once it would use up the tries of those mails.
 */
export async function lookAtOldMails(job: OldMailLookUp & {
  readonly db: Database;
  /** The account as it is written in the stored mails. */
  readonly accountId: string;
  readonly signal: AbortSignal;
  readonly isStopped: () => boolean;
  /** Whether mails that were refused before are left alone for now. */
  readonly refusedWait: boolean;
  readonly onChanged: () => void;
}): Promise<boolean> {
  const { db, accountId, isStopped } = job;
  let mails = nextOldMails(db, accountId, job);
  while (mails.length > 0 && !isStopped()) {
    let found: ReadonlyMap<OldMail, FoundMail | 'refused'> | undefined;
    try {
      found = await job.lookUp(mails);
    } catch { /* counted below */ }
    if (isStopped()) return true;
    let isAllRefused = true;
    let isAnyChanged = false;
    db.transaction(() => {
      for (const mail of mails) {
        const now = found ? found.get(mail) : 'refused';
        if (now !== undefined && now !== 'refused') {
          takeOver(db, mail.id, now);
          isAnyChanged = true;
        }
        const isRefused = now === 'refused' || now?.isUnread === true;
        db.query('UPDATE mod_emails SET attachment_tries = ? WHERE id = ?').run(isRefused ? mail.tries - 1 : null, mail.id);
        isAllRefused &&= isRefused;
      }
    })();
    if (isAnyChanged) job.onChanged();
    if (isAllRefused) return false;
    mails = nextOldMails(db, accountId, job);
    if (mails.length > 0 && job.pauseMs > 0) await pause(job.pauseMs, job.signal);
  }
  return true;
}
