/** Which mails stand on one page of a folder, and which of them a search is after. */
import type { Database } from 'bun:sqlite';
import { foldSearchText } from '@goodvibes/contracts';
import { runStatements, searchedWords, TableReads, type IndexedTexts, type ReadApart, type SchemaMigrationSpec } from '@goodvibes/kernel';
import { doInSteps } from '@goodvibes/sandbox';
import type { EmailFolder } from './headers-and-attachments.ts';
import { TEXT_PIECES } from './large-mail-text.ts';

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

/** One page of the mails. */
export interface MailRows {
  readonly rowIds: readonly number[];
  /** When the last of them came in. */
  readonly lastAt?: number | undefined;
  /** How many there are on all pages. */
  readonly total: number;
}

/** Reads what stands in the lists of mails, in a thread when there are many mails. */
export const readsOfMails = (db: Database, readApart: ReadApart | undefined): TableReads => new TableReads(db, MAIL_TEXTS.table, readApart);

/**
 * One page of the mails, the newest first. With a query: of those that hold every word of it. A word counts anywhere in
 * the addresses, the subject and the names of the files, and at the start of a word in the text.
 */
export async function pageOfMails(reads: TableReads, { folder, query = '', limit, offset }: {
  readonly folder?: EmailFolder | undefined;
  readonly query?: string | undefined;
  readonly limit: number;
  readonly offset: number;
}, signal?: AbortSignal): Promise<MailRows> {
  const where = folder === undefined ? '' : 'WHERE folder = ?';
  const params = folder === undefined ? [] : [folder];
  const words = searchedWords(query);
  if (words.length === 0) {
    const [count] = await reads.rows<{ c: number }>(`SELECT COUNT(*) AS c FROM mod_emails ${where}`, params, signal);
    const rows = [...await reads.rows<{ r: number; at: number }>(
      `SELECT rowid AS r, received_at AS at FROM mod_emails ${where} ORDER BY received_at DESC, rowid DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
      signal,
    )];
    return { rowIds: rows.map((row) => row.r), lastAt: rows.at(-1)?.at, total: count?.c ?? 0 };
  }
  // The mails are read first, so that the texts of all of them are there when those are looked through. What others read
  // in the thread comes in between.
  const mails = await reads.rows<{ r: number; at: number; heading: string }>(
    `SELECT rowid AS r, received_at AS at, from_addr || char(10) || to_addr || char(10) || subject AS heading
     FROM mod_emails ${where} ORDER BY received_at DESC, rowid DESC`,
    params,
    signal,
  );
  const files = await reads.rows<{ r: number; name: string }>(
    'SELECT m.rowid AS r, a.filename AS name FROM mod_email_attachments a JOIN mod_emails m ON m.id = a.email_id', [], signal,
  );
  /** The pieces of long texts, which stand beside their mails. */
  const pieces = [...await reads.rows<{ r: number; piece: number }>(
    'SELECT m.rowid AS r, p.piece FROM mod_emails m JOIN mod_email_text_pieces p ON p.text_id = m.text_rest WHERE m.text_rest IS NOT NULL', [], signal,
  )];
  const wanted: Array<{ readonly folded: string; readonly rows: Set<number>; readonly pieces: ReadonlySet<number> }> = [];
  for (const word of words) {
    wanted.push({
      folded: foldSearchText(word),
      rows: await reads.rowsWithWord(MAIL_TEXTS, word, signal),
      pieces: pieces.length > 0 ? await reads.rowsWithWord(TEXT_PIECES, word, signal) : new Set<number>(),
    });
  }
  return doInSteps((function* () {
    for (const { r, piece } of pieces) {
      for (const word of wanted) if (word.pieces.has(piece)) word.rows.add(r);
      yield;
    }
    for (const { r, name } of files) {
      const folded = foldSearchText(name);
      for (const word of wanted) if (folded.includes(word.folded)) word.rows.add(r);
      yield;
    }
    const rowIds: number[] = [];
    let lastAt: number | undefined;
    let total = 0;
    for (const mail of mails) {
      yield;
      const heading = foldSearchText(mail.heading);
      if (!wanted.every(({ folded, rows }) => rows.has(mail.r) || heading.includes(folded))) continue;
      total += 1;
      if (total <= offset || rowIds.length === limit) continue;
      rowIds.push(mail.r);
      lastAt = mail.at;
    }
    return { rowIds, lastAt, total };
  })(), signal);
}
