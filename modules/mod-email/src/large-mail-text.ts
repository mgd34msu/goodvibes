/** The texts of mails that are too long to be written in one go. Their beginning stands with the mail, the rest in pieces of its own. */
import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { cutAt } from '@goodvibes/contracts';
import { runStatements, type IndexedTexts, type SchemaMigrationSpec } from '@goodvibes/kernel';
import { Pace } from '@goodvibes/sandbox';
import { inTurn, type WriteInSteps } from './attachment-store.ts';

const LONG_TEXTS_DDL = `
  CREATE TABLE IF NOT EXISTS mod_email_text_pieces (
    piece INTEGER PRIMARY KEY,
    text_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    text TEXT NOT NULL,
    UNIQUE (text_id, at)
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS mod_email_text_pieces_fts USING fts5(text, content='mod_email_text_pieces', content_rowid='rowid');
  DROP TRIGGER IF EXISTS mod_email_text_pieces_ai;
  DROP TRIGGER IF EXISTS mod_email_text_pieces_ad;
  DROP TRIGGER IF EXISTS mod_email_text_pieces_au;
  CREATE TRIGGER mod_email_text_pieces_ai AFTER INSERT ON mod_email_text_pieces BEGIN
    INSERT INTO mod_email_text_pieces_fts(rowid, text) VALUES (new.rowid, new.text);
  END;
  CREATE TRIGGER mod_email_text_pieces_ad AFTER DELETE ON mod_email_text_pieces BEGIN
    INSERT INTO mod_email_text_pieces_fts(mod_email_text_pieces_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  END;
  CREATE TRIGGER mod_email_text_pieces_au AFTER UPDATE OF text ON mod_email_text_pieces BEGIN
    INSERT INTO mod_email_text_pieces_fts(mod_email_text_pieces_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
    INSERT INTO mod_email_text_pieces_fts(rowid, text) VALUES (new.rowid, new.text);
  END;
`;

export const LONG_TEXTS_MIGRATION: SchemaMigrationSpec = {
  version: 14,
  name: 'mod_email_v14_long_texts',
  checksumSource: `${LONG_TEXTS_DDL}\n-- additive-v14:mod_emails.text_rest`,
  up(db: Database): void {
    runStatements(db, LONG_TEXTS_DDL);
    const cols = db.query<{ name: string }, []>('PRAGMA table_info(mod_emails)').all();
    if (!cols.some((c) => c.name === 'text_rest')) db.exec('ALTER TABLE mod_emails ADD COLUMN text_rest TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS idx_emails_text_rest ON mod_emails(text_rest) WHERE text_rest IS NOT NULL');
  },
};

/** The pieces, for a search. The mail they belong to has their `text_id` as its `text_rest`. */
export const TEXT_PIECES: IndexedTexts = { table: 'mod_email_text_pieces', index: 'mod_email_text_pieces_fts', text: 'text' };

/** So many characters stand with the mail, and in each piece. A piece is written and found again in a few milliseconds. */
const BEGINNING_CHARS = 128 * 1024;
const PIECE_CHARS = 32 * 1024;
/** A piece ends behind a space or a line if one stands this close to its end, so that no word is parted. */
const NEAR_CHARS = 1024;
/** The beginning of a long text is longer than this, in characters as the database counts them. */
export const SHORTEST_BEGINNING = 60_000;

/** The whole text of a mail in `mod_emails`, as SQL. */
export const WHOLE_TEXT = `CASE WHEN text_rest IS NULL THEN body ELSE body || (
  SELECT group_concat(text, '') FROM (SELECT text FROM mod_email_text_pieces WHERE text_id = text_rest ORDER BY at)) END`;

/** A text as it is stored with its mail. */
export interface StoredText {
  readonly body: string;
  /** Where the rest of a long one is. */
  readonly text_rest?: string | null | undefined;
}

/** The whole text of a stored mail, read at once. */
export function readWhole(db: Database, { body, text_rest: rest }: StoredText): string {
  if (!rest) return body;
  return body + db.query<{ text: string }, [string]>('SELECT text FROM mod_email_text_pieces WHERE text_id = ? ORDER BY at')
    .all(rest).map(({ text }) => text).join('');
}

/** A text that is held until its mail is stored. */
export interface HeldText {
  readonly body: string;
  readonly rest: string | null;
  readonly letGo: () => void;
}

/** Where the piece that begins at `from` ends. */
function endOfPiece(text: string, from: number, chars: number): number {
  const end = from + chars;
  if (end >= text.length) return text.length;
  const near = text.slice(end - NEAR_CHARS, end).search(/\s\S*$/);
  return near === -1 ? cutAt(text, end) : end - NEAR_CHARS + near + 1;
}

export class LongTexts {
  /** Texts that stay although no mail may have them, and how often each is held: they are being written or read. */
  private readonly held = new Map<string, number>();
  private isClearing = false;

  constructor(
    private readonly db: Database,
    private readonly writeInSteps: WriteInSteps = inTurn(db),
  ) {
    this.clear();
  }

  private hold(id: string): () => void {
    this.held.set(id, (this.held.get(id) ?? 0) + 1);
    return () => {
      const others = (this.held.get(id) ?? 1) - 1;
      if (others > 0) this.held.set(id, others);
      else this.held.delete(id);
      this.clear();
    };
  }

  /** Writes what is too long to stand with the mail. `letGo` also takes away what the mail had before. */
  async keep(text: string): Promise<HeldText> {
    if (text.length <= BEGINNING_CHARS) return { body: text, rest: null, letGo: () => this.clear() };
    const rest = randomUUID();
    const letGo = this.hold(rest);
    const end = endOfPiece(text, 0, BEGINNING_CHARS);
    try {
      await this.writeInSteps(this.write(rest, text, end));
    } catch (err) {
      letGo();
      throw err;
    }
    return { body: text.slice(0, end), rest, letGo };
  }

  private* write(id: string, text: string, from: number): Generator<void> {
    const insert = this.db.query('INSERT INTO mod_email_text_pieces (text_id, at, text) VALUES (?, ?, ?)');
    for (let at = from; at < text.length;) {
      const end = endOfPiece(text, at, PIECE_CHARS);
      insert.run(id, at, text.slice(at, end));
      at = end;
      yield;
    }
  }

  /** The whole text of a stored mail, read with everything else going on in between. */
  async read({ body, text_rest: rest }: StoredText): Promise<string> {
    if (!rest) return body;
    const letGo = this.hold(rest);
    try {
      const pace = new Pace();
      const next = this.db.query<{ at: number; text: string }, [string, number]>(
        'SELECT at, text FROM mod_email_text_pieces WHERE text_id = ? AND at > ? ORDER BY at LIMIT 1',
      );
      const pieces = [body];
      for (let piece = next.get(rest, -1); piece; piece = next.get(rest, piece.at)) {
        pieces.push(piece.text);
        if (pace.isDue()) await pace.rest();
      }
      return pieces.join('');
    } finally {
      letGo();
    }
  }

  /**
   * Takes away what no mail has any more, nor what was sent and may have gone out. Nothing waits for it, and what is left
   * over goes the next time.
   */
  clear(): void {
    if (this.isClearing) return;
    this.isClearing = true;
    // Once for all the mails that are stored one after the other
    setImmediate(() => {
      this.isClearing = false;
      void this.removeUnused().catch(() => {});
    });
  }

  private async removeUnused(): Promise<void> {
    // Goes from text to text, not through all the pieces
    const unused = this.db.query<{ id: string }, []>(
      `WITH RECURSIVE texts(id) AS (
         SELECT MIN(text_id) FROM mod_email_text_pieces
         UNION ALL SELECT (SELECT MIN(text_id) FROM mod_email_text_pieces WHERE text_id > texts.id) FROM texts WHERE texts.id IS NOT NULL
       )
       SELECT id FROM texts WHERE id IS NOT NULL AND id NOT IN (SELECT text_rest FROM mod_emails WHERE text_rest IS NOT NULL)
         AND id NOT IN (SELECT sending_json ->> 'text_rest' FROM mod_email_sendings WHERE sending_json ->> 'text_rest' IS NOT NULL)`,
    ).all().filter(({ id }) => !this.held.has(id));
    if (unused.length === 0) return;
    const removeOne = this.db.query(
      'DELETE FROM mod_email_text_pieces WHERE piece = (SELECT piece FROM mod_email_text_pieces WHERE text_id = ? LIMIT 1)',
    );
    await this.writeInSteps((function* () {
      for (const { id } of unused) while (removeOne.run(id).changes > 0) yield;
    })());
  }
}
