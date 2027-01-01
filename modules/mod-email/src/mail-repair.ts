import type { Database } from 'bun:sqlite';
import { unrefTimer } from '@goodvibes/contracts';
import { Pace } from '@goodvibes/sandbox';
import { bareSubject, LOCAL_THREAD, localThread } from './reply-threading.ts';
import type { HeldText, LongTexts } from './large-mail-text.ts';
import { SAYS_MISSING } from './mail-text.ts';
import { keepReceivedAttachments, type ReceivedAttachment } from './received-attachments.ts';

/**
 * A stored mail that misses something its account may still have: a text the mail server did not send, or what an
 * earlier version did not keep. 4.4.0 and before kept only one text of a fetched mail, without the addresses its links
 * go to, and neither what it has attached nor where its answers go; 4.3.0 only the first 16 KB of a mail from an IMAP
 * server, with the time it was fetched as its date. Each of those mails has a number in `refusals`: how often in a row
 * the mail server said nothing about it. It is asked for from `ask_at` on, until it is here or the server says that it
 * is gone.
 */
export interface OldMail {
  readonly id: string;
  /** Only mails from an IMAP server have one. */
  readonly uid: number | null;
  readonly messageId: string | null;
  readonly receivedAt: number;
  /** Whether its text is missing, in whole or in part, or has letters that could not be read. */
  readonly isTextBroken: boolean;
  readonly isDateWrong: boolean;
}

/** A stored mail as its account has it now. */
export interface FoundMail {
  /** Missing when the stored text is right, or when it could not be read now. */
  readonly text?: string | undefined;
  /** Whether something of the text is missing that another try can bring. */
  readonly isIncomplete: boolean;
  readonly attachments: readonly ReceivedAttachment[];
  readonly receivedAt?: number | undefined;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly replyTo?: string | undefined;
  readonly subject?: string | undefined;
}

/**
 * `refused`: the mail server did not say anything about the mail. `interrupted`: the connection broke at it and there
 * was no other, so nobody knows which of the two is at fault.
 */
export type MailAnswer = FoundMail | 'gone' | 'refused' | 'interrupted';

/** How the mails of one mailbox are looked up. */
export interface OldMailLookUp {
  readonly isImap: boolean;
  /** How many at once, and how long to wait before the next ones. */
  readonly atOnce: number;
  readonly pauseMs: number;
  /**
   * Mails missing from the answer were not asked for, as the connection to the server went away. Fails when there is
   * none at all or the sign-in is refused.
   */
  readonly lookUp: (mails: readonly OldMail[], signal: AbortSignal) => Promise<ReadonlyMap<OldMail, MailAnswer>>;
}

const FIRST_PAUSE_MS = 5 * 60_000;
const LONGEST_PAUSE_MS = 24 * 60 * 60_000;

/** A long text is not looked through: a mail that waits with one misses something. */
const OLD_MAIL = `id, uid, message_id AS messageId, received_at AS receivedAt, refusals, reread_tries IS NOT NULL AS isDateWrong,
  body = '' OR text_rest IS NOT NULL OR instr(body, char(65533)) > 0 OR instr(body, '${SAYS_MISSING}') > 0
  OR reread_tries IS NOT NULL AS isTextBroken`;

interface OldMailRow extends Omit<OldMail, 'isTextBroken' | 'isDateWrong'> {
  readonly refusals: number;
  readonly isTextBroken: number;
  readonly isDateWrong: number;
}

function oldMail({ id, uid, messageId, receivedAt, isTextBroken, isDateWrong }: OldMailRow): OldMail {
  return { id, uid, messageId, receivedAt, isTextBroken: isTextBroken === 1, isDateWrong: isDateWrong === 1 };
}

/** The newest first. Those that were refused before come last and by themselves, so that they cannot hold up the others. */
function nextOldMails(db: Database, accountId: string, { isImap, atOnce }: OldMailLookUp): readonly OldMail[] {
  const rows = db.query<OldMailRow, [string, number, number]>(
    `SELECT ${OLD_MAIL} FROM mod_emails
     WHERE account_id = ? AND refusals IS NOT NULL AND ask_at <= ? AND uid IS ${isImap ? 'NOT NULL' : 'NULL'}
     ORDER BY refusals, received_at DESC LIMIT ?`,
  ).all(accountId, Date.now(), atOnce);
  return rows.filter((row) => (row.refusals === 0) === (rows[0]!.refusals === 0)).map(oldMail);
}

/** A stored mail that is still to be asked for. `isKnown` when it is known to miss something, and not only not looked at yet. */
export function waitingMail(db: Database, id: string): { readonly mail: OldMail; readonly accountId: string; readonly isKnown: boolean } | undefined {
  const row = db.query<OldMailRow & { readonly accountId: string }, [string]>(
    `SELECT COALESCE(account_id, 'default') AS accountId, ${OLD_MAIL} FROM mod_emails WHERE id = ? AND refusals IS NOT NULL`,
  ).get(id);
  return row ? { mail: oldMail(row), accountId: row.accountId, isKnown: row.refusals > 0 || row.isTextBroken === 1 } : undefined;
}

/** Whether a stored mail is known to miss something. */
export const isIncompleteMail = (db: Database, id: string): boolean => waitingMail(db, id)?.isKnown === true;

/** What was answered from here stands in the conversation of the mail it answers, and goes with it when that gets another. */
function moveAnswers(
  db: Database,
  mail: { readonly messageId: string | null; readonly account: string; readonly subject: string },
  from: string,
  to: string,
): void {
  let others = db.query<{ id: string; messageId: string | null; inReplyTo: string | null; subject: string }, [string, string]>(
    `SELECT id, message_id AS messageId, in_reply_to AS inReplyTo, subject FROM mod_emails
     WHERE thread_id = ? AND COALESCE(account_id, 'default') = ?`,
  ).all(from, mail.account);
  const subject = bareSubject(mail.subject);
  const answered = new Set(mail.messageId === null ? [] : [mail.messageId]);
  // One without a header for it belongs to the conversation by its subject; those that were received are looked up themselves.
  const isAnswer = (other: (typeof others)[number]): boolean => (other.inReplyTo === null
    ? subject !== '' && !other.id.startsWith('ext_') && bareSubject(other.subject) === subject
    : answered.has(other.inReplyTo));
  for (let answers = others.filter(isAnswer); answers.length > 0; answers = others.filter(isAnswer)) {
    for (const { id, messageId } of answers) {
      db.query('UPDATE mod_emails SET thread_id = ? WHERE id = ?').run(to, id);
      if (messageId !== null) answered.add(messageId);
    }
    others = others.filter((other) => !answers.includes(other));
  }
}

/** Put a stored mail right. No mail counts as new through it or is matched to a wait. `held`: the text that was found. */
function takeOver(db: Database, { id, messageId, isDateWrong }: OldMail, found: FoundMail, held: HeldText | undefined): void {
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
  const text = isOwnVersion ? undefined : held;
  keepReceivedAttachments(db, id, text === undefined ? found.attachments.map(({ textAt: _, ...attachment }) => attachment) : found.attachments);
  const subject = now.subject || stored.subject || '(no subject)';
  const isThreadOfSubject = !stored.inReplyTo && (stored.thread?.startsWith(LOCAL_THREAD) ?? false);
  const thread = isThreadOfSubject ? localThread(stored.account, bareSubject(subject) || id) : stored.thread;
  if (text) db.query('UPDATE mod_emails SET body = ?, text_rest = ? WHERE id = ?').run(text.body, text.rest, id);
  db.query(
    `UPDATE mod_emails SET received_at = COALESCE(?, received_at), from_addr = ?, to_addr = ?, reply_to = ?, subject = ?, thread_id = ?
     WHERE id = ?`,
  ).run(
    (isDateWrong ? found.receivedAt : undefined) ?? null,
    now.from || stored.from,
    now.to || stored.to,
    found.replyTo ?? null,
    subject,
    thread,
    id,
  );
  if (stored.thread !== null && thread !== null && thread !== stored.thread) {
    moveAnswers(db, { messageId, account: stored.account, subject: stored.subject }, stored.thread, thread);
  }
}

/** Where the mails are stored. */
interface MailStore {
  readonly db: Database;
  readonly texts: LongTexts;
}

/**
 * Keep what the mail server said. A mail it said nothing about is asked for again, each time after a longer pause. When
 * it was asked because somebody `opened` the mail, a refusal makes no pause longer. Returns whether a stored mail was put
 * right.
 */
export async function keepAnswers(
  { db, texts }: MailStore, answers: ReadonlyMap<OldMail, MailAnswer>, why: 'opened' | 'pending',
): Promise<boolean> {
  let isAnyChanged = false;
  const keep = db.transaction((mail: OldMail, answer: MailAnswer, held: HeldText | undefined) => {
    if (typeof answer === 'object') {
      takeOver(db, mail, answer, held);
      isAnyChanged = true;
    }
    const isMissing = answer === 'refused' || answer === 'interrupted' || (answer !== 'gone' && answer.isIncomplete);
    if (isMissing && why === 'opened') return;
    if (answer === 'interrupted') {
      // Not first the next time, so that it does not keep the others waiting if it was the mail.
      db.query('UPDATE mod_emails SET ask_at = ? WHERE id = ? AND refusals IS NOT NULL').run(Date.now() + FIRST_PAUSE_MS, mail.id);
    } else if (isMissing) {
      db.query(
        `UPDATE mod_emails SET refusals = refusals + 1, ask_at = ? + MIN(? * (1 << MIN(refusals, 20)), ?)
         WHERE id = ? AND refusals IS NOT NULL`,
      ).run(Date.now(), FIRST_PAUSE_MS, LONGEST_PAUSE_MS, mail.id);
    } else {
      db.query('UPDATE mod_emails SET refusals = NULL, ask_at = NULL, reread_tries = NULL WHERE id = ?').run(mail.id);
    }
  });
  const pace = new Pace();
  for (const [mail, answer] of answers) {
    const text = typeof answer === 'object' ? answer.text : undefined;
    const held = text === undefined ? undefined : await texts.keep(text);
    try {
      keep(mail, answer, held);
    } finally {
      held?.letGo();
    }
    if (pace.isDue()) await pace.rest();
  }
  return isAnyChanged;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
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

/** Look at the marked mails of a mailbox again. Runs beside its syncs; the next one goes on where this one stopped. */
export async function lookAtOldMails(job: OldMailLookUp & MailStore & {
  /** The account as it is written in the stored mails. */
  readonly accountId: string;
  readonly signal: AbortSignal;
  readonly isStopped: () => boolean;
  readonly onChanged: () => void;
}): Promise<void> {
  const { db, accountId, isStopped } = job;
  let mails = nextOldMails(db, accountId, job);
  while (mails.length > 0 && !isStopped()) {
    const answers = await job.lookUp(mails, job.signal);
    if (isStopped()) return;
    if (await keepAnswers(job, answers, 'pending')) job.onChanged();
    if (isStopped()) return;
    // A server that cannot be reached or says nothing about any of them is left alone until the next sync.
    if (answers.size < mails.length || [...answers.values()].every((answer) => answer === 'refused' || answer === 'interrupted')) return;
    mails = nextOldMails(db, accountId, job);
    if (mails.length > 0 && job.pauseMs > 0) await pause(job.pauseMs, job.signal);
  }
}
