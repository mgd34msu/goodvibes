/** Which mails stand on one page of a folder, and which of them a search is after. */
import type { Database } from 'bun:sqlite';
import { foldSearchText } from '@goodvibes/contracts';
import { rowsWithWord, runStatements, searchedWords, type IndexedTexts, type SchemaMigrationSpec } from '@goodvibes/kernel';
import type { EmailFolder } from './headers-and-attachments.ts';

const MAIL_TEXTS: IndexedTexts = { table: 'mod_emails', index: 'mod_emails_fts', text: 'body' };

const MAIL_LIST_DDL = `
  CREATE INDEX IF NOT EXISTS idx_emails_list ON mod_emails(folder, received_at, from_addr, to_addr, subject);
  CREATE VIRTUAL TABLE IF NOT EXISTS mod_emails_fts USING fts5(body, content='mod_emails', content_rowid='rowid');
  DROP TRIGGER IF EXISTS mod_emails_ai;
  DROP TRIGGER IF EXISTS mod_emails_ad;
  DROP TRIGGER IF EXISTS mod_emails_au;
  CREATE TRIGGER mod_emails_ai AFTER INSERT ON mod_emails BEGIN
    INSERT INTO mod_emails_fts(rowid, body) VALUES (new.rowid, new.body);
  END;
  CREATE TRIGGER mod_emails_ad AFTER DELETE ON mod_emails BEGIN
    INSERT INTO mod_emails_fts(mod_emails_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
  END;
  CREATE TRIGGER mod_emails_au AFTER UPDATE OF body ON mod_emails BEGIN
    INSERT INTO mod_emails_fts(mod_emails_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
    INSERT INTO mod_emails_fts(rowid, body) VALUES (new.rowid, new.body);
  END;
`;

export const MAIL_LIST_MIGRATION: SchemaMigrationSpec = {
  version: 6,
  name: 'mod_email_v6_list_and_search',
  checksumSource: MAIL_LIST_DDL,
  up(db: Database): void {
    runStatements(db, MAIL_LIST_DDL);
    db.exec("INSERT INTO mod_emails_fts(mod_emails_fts) VALUES ('rebuild')");
  },
};

/** The mails that have a file with this in its name. */
function mailsWithFile(db: Database, files: ReadonlyArray<{ readonly mail: string; readonly name: string }>, folded: string): readonly number[] {
  const mails = files.filter((file) => file.name.includes(folded)).map((file) => file.mail);
  if (mails.length === 0) return [];
  return db.query<{ r: number }, [string]>('SELECT rowid AS r FROM mod_emails WHERE id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(mails)).map((row) => row.r);
}

/**
 * The rowids of one page of the mails, the newest first, when the last of them came in, and how many there are in all.
 * With a query: of those that hold every word of it. A word counts anywhere in the addresses, the subject and the names
 * of the files, and at the start of a word in the text.
 */
export function pageOfMails(db: Database, page: {
  readonly folder?: EmailFolder | undefined;
  readonly query?: string | undefined;
  readonly limit: number;
  readonly offset: number;
}): { readonly rowIds: readonly number[]; readonly lastAt?: number | undefined; readonly total: number } {
  const where = page.folder === undefined ? '' : 'WHERE folder = ?';
  const folder = page.folder === undefined ? [] : [page.folder];
  const words = searchedWords(page.query ?? '');
  if (words.length === 0) {
    const total = db.query<{ c: number }, string[]>(`SELECT COUNT(*) AS c FROM mod_emails ${where}`).get(...folder)?.c ?? 0;
    const rows = db.query<{ r: number; at: number }, (string | number)[]>(
      `SELECT rowid AS r, received_at AS at FROM mod_emails ${where} ORDER BY received_at DESC, rowid DESC LIMIT ? OFFSET ?`,
    ).all(...folder, page.limit, page.offset);
    return { rowIds: rows.map((row) => row.r), lastAt: rows.at(-1)?.at, total };
  }
  const files = db.query<{ mail: string; name: string }, []>('SELECT email_id AS mail, filename AS name FROM mod_email_attachments').all()
    .map(({ mail, name }) => ({ mail, name: foldSearchText(name) }));
  const wanted = words.map((word) => {
    const folded = foldSearchText(word);
    return { folded, rows: new Set([...rowsWithWord(db, MAIL_TEXTS, word), ...mailsWithFile(db, files, folded)]) };
  });
  const found = db.query<{ r: number; at: number; heading: string }, string[]>(
    `SELECT rowid AS r, received_at AS at, from_addr || char(10) || to_addr || char(10) || subject AS heading FROM mod_emails ${where} ORDER BY received_at DESC, rowid DESC`,
  ).all(...folder).filter((row) => {
    const heading = foldSearchText(row.heading);
    return wanted.every(({ folded, rows }) => rows.has(row.r) || heading.includes(folded));
  });
  const shown = found.slice(page.offset, page.offset + page.limit);
  return { rowIds: shown.map((row) => row.r), lastAt: shown.at(-1)?.at, total: found.length };
}
