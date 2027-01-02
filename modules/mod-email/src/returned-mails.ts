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

export class ReturnedMails {
  constructor(private readonly db: Database) {}

  /** The stored mail that this id stands for by now. */
  mailOf(id: string): string | undefined {
    return this.db.query<{ mailId: string }, [string]>('SELECT mail_id AS mailId FROM mod_email_returned WHERE id = ?').get(id)?.mailId;
  }

  /** `uid` is its number now, on a server that numbers its mails. */
  cameBack(mailId: string, id: string, uid: number | undefined): void {
    this.db.transaction(() => {
      this.db.query('INSERT OR REPLACE INTO mod_email_returned (id, mail_id) VALUES (?, ?)').run(id, mailId);
      if (uid !== undefined) this.db.query('UPDATE mod_emails SET uid = ? WHERE id = ?').run(uid, mailId);
    })();
  }
}
