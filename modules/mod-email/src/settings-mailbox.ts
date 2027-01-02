/**
 * The mailbox set up in the settings can be changed to another one at any time. Its mails carry `default` as their
 * account while it is the one that is set up there. Once it isn't, they carry its name, like those of an account that
 * was removed, so that they are never taken for mails of the new one. When it is set up again, it gets them back.
 */
import type { Database } from 'bun:sqlite';
import { runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';
import { dropWalks } from './mailbox-backfill.ts';

const NAMES_IN_SETTINGS = ">= 'default-' AND account_id < 'default.'";

/** Gmail does not always say the address. */
export const nameOfGmail = (address: string | undefined): string => (address ? `default-gmail:${address.toLowerCase()}` : 'default-gmail');

export const nameOfImap = ({ host, user }: { readonly host: string; readonly user: string }): string => `default-imap:${host}:${user}`;

const userIn = (name: string): string | undefined => /^default-(?:gmail|imap:[^:]*):(.*)$/s.exec(name)?.[1]?.toLowerCase();

/**
 * Whether two names are sure to be of different mailboxes. The server alone doesn't tell: the same one can go by another
 * name. And `ann` can be how `ann@example.com` signs in there.
 */
function isOtherMailbox(a: string, b: string): boolean {
  const [one, other] = [userIn(a), userIn(b)];
  if (one === undefined || other === undefined || one === other) return false;
  return one.includes('@') === other.includes('@') || one.split('@', 1)[0] !== other.split('@', 1)[0];
}

const SETTINGS_MAILBOX_DDL = `
  CREATE TABLE IF NOT EXISTS mod_email_settings_mailbox (
    name TEXT NOT NULL
  );
`;

export const SETTINGS_MAILBOX_MIGRATION: SchemaMigrationSpec = {
  version: 16,
  name: 'mod_email_v16_settings_mailbox',
  checksumSource: SETTINGS_MAILBOX_DDL,
  up(db: Database): void {
    runStatements(db, SETTINGS_MAILBOX_DDL);
    const hasCursors = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mod_email_cursors'").get() !== null;
    if (!hasCursors) return;
    const names = db.query<{ name: string }, []>(
      `SELECT account_id AS name FROM mod_email_cursors WHERE account_id ${NAMES_IN_SETTINGS} ORDER BY updated_at DESC`,
    ).all().map(({ name }) => name);
    const [now, ...before] = names;
    if (now === undefined) return;
    db.query('INSERT INTO mod_email_settings_mailbox (name) VALUES (?)').run(now);
    // In 4.7.1 mails were taken for those with the same numbers in the mailbox of another user on the same server. So it
    // is looked through once more.
    const server = /^default-imap:[^:]*:/.exec(now)?.[0];
    if (server !== undefined && before.some((name) => name.startsWith(server))) dropWalks(db, now);
  },
};

export class SettingsMailbox {
  private name: string | undefined;

  constructor(private readonly db: Database) {
    this.name = db.query<{ name: string }, []>('SELECT name FROM mod_email_settings_mailbox').get()?.name;
  }

  /** The same on every machine that has it, in its settings or as an account: its address, or else the server and the user. */
  get sharedName(): string | undefined {
    const user = this.name && userIn(this.name);
    return user?.includes('@') ? user : this.name;
  }

  /** Whether the settings name another one by now. */
  isGone(name: string): boolean {
    return this.name !== undefined && isOtherMailbox(this.name, name);
  }

  /** Notes which one is set up now. Returns whether mails changed hands. */
  isNow(name: string): boolean {
    const before = this.name;
    if (before === name || (before !== undefined && userIn(name) === undefined)) return false;
    const move = (from: string, to: string): number => {
      // What is still being written, and what a program put here, is no mail of either
      const { changes } = this.db.query(
        "UPDATE mod_emails SET account_id = ? WHERE account_id = ? AND (folder = 'sent' OR id LIKE 'ext\\_%' ESCAPE '\\')",
      ).run(to, from);
      for (const table of ['mod_email_sendings', 'mod_email_draft_copies']) this.db.query(`UPDATE ${table} SET account_id = ? WHERE account_id = ?`).run(to, from);
      return changes;
    };
    let moved = 0;
    this.db.transaction(() => {
      if (before !== undefined && isOtherMailbox(before, name)) {
        moved += move('default', before);
        const earlier = this.db.query<{ name: string }, []>(`SELECT DISTINCT account_id AS name FROM mod_emails WHERE account_id ${NAMES_IN_SETTINGS}`).all();
        for (const { name: former } of earlier) if (!isOtherMailbox(former, name)) moved += move(former, 'default');
      }
      this.db.exec('DELETE FROM mod_email_settings_mailbox');
      this.db.query('INSERT INTO mod_email_settings_mailbox (name) VALUES (?)').run(name);
    })();
    this.name = name;
    return moved > 0;
  }
}
