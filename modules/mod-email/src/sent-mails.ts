/**
 * What is still to be known or done about mails that were handed over: whether one went out whose sending did not end
 * here, and which are still missing in the folder for sent mails of their mail account.
 */
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { cutAt } from '@goodvibes/contracts';
import { runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';
import { doInSteps } from '@goodvibes/sandbox';
import type { EmailMessageRecord } from './headers-and-attachments.ts';
import type { StoredText } from './large-mail-text.ts';

const SENT_MAILS_DDL = `
  CREATE TABLE IF NOT EXISTS mod_email_sendings (
    message_id TEXT PRIMARY KEY,
    draft_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    sending_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_email_sendings_draft ON mod_email_sendings(draft_id);
  CREATE TABLE IF NOT EXISTS mod_email_missing_copies (
    mail_id TEXT PRIMARY KEY,
    written_at INTEGER NOT NULL,
    problem TEXT
  );
`;

export const SENT_MAILS_MIGRATION: SchemaMigrationSpec = {
  version: 12,
  name: 'mod_email_v12_sent_mails',
  checksumSource: SENT_MAILS_DDL,
  up(db: Database): void {
    runStatements(db, SENT_MAILS_DDL);
  },
};

/** So much of a text is gone through at once, which takes less than a millisecond. */
const CHARS_AT_ONCE = 64 * 1024;

/** What a draft says and has attached, to be compared with another one. */
export async function lookOfDraft(
  { toAddr, subject, body, inReplyTo }: Pick<EmailMessageRecord, 'toAddr' | 'subject' | 'body' | 'inReplyTo'>, fileIds: readonly string[],
): Promise<string> {
  // All of it as one list in JSON
  const look = createHash('sha256').update(`[${JSON.stringify(toAddr.trim())},${JSON.stringify(subject.trim())},"`);
  await doInSteps((function* () {
    for (let at = 0; at < body.length;) {
      const end = cutAt(body, at + CHARS_AT_ONCE);
      look.update(JSON.stringify(body.slice(at, end)).slice(1, -1));
      at = end;
      yield;
    }
  })());
  return look.update(`",${JSON.stringify(inReplyTo ?? '')},${JSON.stringify([...fileIds].sort())}]`).digest('base64url');
}

/** The draft that a mail was sent from. */
export interface SentDraft {
  readonly id: string;
  /** When the version of it was saved that the sender had before them. */
  readonly savedAt: number;
  /** The `lookOfDraft` of what was sent. */
  readonly look: string;
}

/** A mail that is handed over, with all it takes to keep it as sent. Its text is stored already. */
export interface HandedOver extends StoredText {
  readonly messageId: string;
  readonly fromAddr: string;
  readonly toAddr: string;
  readonly subject: string;
  readonly accountId: string;
  readonly threadId?: string | undefined;
  readonly inReplyTo?: string | undefined;
  readonly references?: string | undefined;
  /** The date it carries. */
  readonly writtenAt: number;
  readonly draft?: SentDraft | undefined;
}

export interface FileSentAlong {
  readonly id: string;
  readonly name: string;
  /** Made for this mail, while the original stays where it is. */
  readonly isCopy: boolean;
}

/** A mail that was sent from a draft, and of which nobody here knows whether it went out. */
export interface OpenSending extends HandedOver {
  readonly draft: SentDraft;
  readonly files: readonly FileSentAlong[];
}

export interface MissingCopy {
  readonly mailId: string;
  readonly writtenAt: number;
}

export class SentMails {
  constructor(private readonly db: Database) {}

  /** The next step can be the one with which the mail goes out. */
  begin(sending: OpenSending): void {
    this.db.query('INSERT OR REPLACE INTO mod_email_sendings (message_id, draft_id, account_id, sending_json) VALUES (?, ?, ?, ?)')
      .run(sending.messageId, sending.draft.id, sending.accountId, JSON.stringify(sending));
  }

  /** Gives the files that were made for these mails. */
  private remove(column: 'message_id' | 'draft_id', id: string): readonly string[] {
    return this.db.query<{ json: string }, [string]>(`DELETE FROM mod_email_sendings WHERE ${column} = ? RETURNING sending_json AS json`).all(id)
      .flatMap(({ json }) => (JSON.parse(json) as OpenSending).files.filter(({ isCopy }) => isCopy).map((file) => file.id));
  }

  /** It is known now whether the mail went out. Gives the files that were made for it. */
  end(messageId: string): readonly string[] {
    return this.remove('message_id', messageId);
  }

  /** A draft is gone, and with it what was not known about it. Gives the files that were made for its mails. */
  forget(draftId: string): readonly string[] {
    return this.remove('draft_id', draftId);
  }

  /** The Message-IDs of those in an account of which it is not known whether they went out. `names`: the ids it has and had here. */
  openIn(names: readonly string[]): readonly string[] {
    return this.db.query<{ id: string }, [string]>(
      'SELECT message_id AS id FROM mod_email_sendings WHERE account_id IN (SELECT value FROM json_each(?)) ORDER BY rowid',
    ).all(JSON.stringify(names)).map(({ id }) => id);
  }

  openSending(messageId: string): OpenSending | undefined {
    const row = this.db.query<{ json: string }, [string]>('SELECT sending_json AS json FROM mod_email_sendings WHERE message_id = ?').get(messageId);
    return row ? JSON.parse(row.json) as OpenSending : undefined;
  }

  /** Which of these drafts may have gone out already. */
  maybeSent(draftIds: readonly string[]): ReadonlySet<string> {
    if (draftIds.length === 0) return new Set();
    return new Set(this.db.query<{ id: string }, [string]>(
      'SELECT draft_id AS id FROM mod_email_sendings WHERE draft_id IN (SELECT value FROM json_each(?))',
    ).all(JSON.stringify(draftIds)).map(({ id }) => id));
  }

  /** The mail account is to get a copy of this mail unless it has one. */
  addMissingCopy({ mailId, writtenAt }: MissingCopy): void {
    this.db.query('INSERT OR REPLACE INTO mod_email_missing_copies (mail_id, written_at) VALUES (?, ?)').run(mailId, writtenAt);
  }

  copiesMissingIn(accountId: string): readonly MissingCopy[] {
    return this.db.query<MissingCopy, [string]>(
      `SELECT c.mail_id AS mailId, c.written_at AS writtenAt
       FROM mod_email_missing_copies c JOIN mod_emails m ON m.id = c.mail_id WHERE m.account_id = ? ORDER BY c.written_at`,
    ).all(accountId);
  }

  /** Says whether there was a problem with it before. */
  copyIsThere(mailId: string): boolean {
    return this.db.query<{ problem: string | null }, [string]>('DELETE FROM mod_email_missing_copies WHERE mail_id = ? RETURNING problem')
      .all(mailId).some(({ problem }) => problem !== null);
  }

  copyFailed(mailId: string, problem: string): void {
    this.db.query('UPDATE mod_email_missing_copies SET problem = ? WHERE mail_id = ?').run(problem, mailId);
  }

  /** Why the mail account has no copy of these mails, for those where that was tried and failed. */
  problemsWithCopies(mailIds: readonly string[]): ReadonlyMap<string, string> {
    if (mailIds.length === 0) return new Map();
    return new Map(this.db.query<{ id: string; problem: string }, [string]>(
      'SELECT mail_id AS id, problem FROM mod_email_missing_copies WHERE problem IS NOT NULL AND mail_id IN (SELECT value FROM json_each(?))',
    ).all(JSON.stringify(mailIds)).map(({ id, problem }) => [id, problem]));
  }
}
