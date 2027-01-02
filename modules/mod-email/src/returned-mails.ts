/**
 * A mail that leaves the inbox in another mail program and comes back later has another number or id there. Here it stays
 * the one that is stored already, and this keeps what else it is known as.
 */
import type { Database } from 'bun:sqlite';
import { runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';

const RETURNED_MAILS_DDL = `
  CREATE TABLE IF NOT EXISTS mod_email_returned (
    id TEXT PRIMARY KEY,
    mail_id TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_email_returned_mail ON mod_email_returned(mail_id);
  CREATE TRIGGER IF NOT EXISTS mod_email_returned_gone AFTER DELETE ON mod_emails BEGIN
    DELETE FROM mod_email_returned WHERE mail_id = old.id;
  END;
`;

export const RETURNED_MAILS_MIGRATION: SchemaMigrationSpec = {
  version: 17,
  name: 'mod_email_v17_returned_mails',
  checksumSource: RETURNED_MAILS_DDL,
  up(db: Database): void {
    runStatements(db, RETURNED_MAILS_DDL);
  },
};

const STORED_TWICE_DDL = `
  CREATE TABLE IF NOT EXISTS mod_email_stored_twice (
    mail_id TEXT PRIMARY KEY
  );
`;

/** 4.7.1 and before stored such a mail once more each time it came back. Its mailbox is asked which of them are still there. */
export const STORED_TWICE_MIGRATION: SchemaMigrationSpec = {
  version: 19,
  name: 'mod_email_v19_stored_twice',
  checksumSource: STORED_TWICE_DDL,
  up(db: Database): void {
    runStatements(db, STORED_TWICE_DDL);
    db.exec(`
      INSERT INTO mod_email_stored_twice (mail_id)
      SELECT m.id FROM mod_emails m JOIN (
        SELECT message_id, account_id FROM mod_emails
        WHERE message_id IS NOT NULL AND id LIKE 'ext\\_%' ESCAPE '\\' GROUP BY 1, 2 HAVING COUNT(*) > 1
      ) t ON m.message_id = t.message_id AND m.account_id = t.account_id
      WHERE m.id LIKE 'ext\\_%' ESCAPE '\\'
    `);
  },
};

export class ReturnedMails {
  constructor(private readonly db: Database) {}

  /** The stored mail that this id stands for by now. */
  mailOf(id: string): string | undefined {
    return this.db.query<{ mailId: string }, [string]>('SELECT mail_id AS mailId FROM mod_email_returned WHERE id = ?').get(id)?.mailId;
  }

  /** `uid` is its number now, on a server that numbers its mails. */
  cameBack(mailId: string, id: string, uid: number | undefined): void {
    this.db.transaction(() => {
      // What stood for a mail that was stored a second time stands for the first one too
      this.db.query('UPDATE mod_email_returned SET mail_id = ? WHERE mail_id = ?').run(mailId, id);
      this.db.query('INSERT OR REPLACE INTO mod_email_returned (id, mail_id) VALUES (?, ?)').run(id, mailId);
      if (uid !== undefined) this.db.query('UPDATE mod_emails SET uid = ? WHERE id = ?').run(uid, mailId);
    })();
  }

  /** The Message-IDs of an account under which more than one mail is stored, and nobody has asked yet whether all of them are in the inbox. */
  storedTwice(accountId: string): readonly string[] {
    return this.db.query<{ messageId: string }, [string]>(
      `SELECT DISTINCT m.message_id AS messageId FROM mod_email_stored_twice t JOIN mod_emails m ON m.id = t.mail_id
       WHERE m.account_id = ? AND m.message_id IS NOT NULL`,
    ).all(accountId).map(({ messageId }) => messageId);
  }

  isSettled(mailIds: readonly string[]): void {
    this.db.query('DELETE FROM mod_email_stored_twice WHERE mail_id IN (SELECT value FROM json_each(?))').run(JSON.stringify(mailIds));
  }
}
