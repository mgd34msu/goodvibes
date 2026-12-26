/** The files of the mails that were sent from here. They lie in the database in pieces, so that a large one is written and read bit by bit. */
import type { Database } from 'bun:sqlite';
import { runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';
import { Pace } from '@goodvibes/sandbox';

const FILE_PIECES_DDL = `
  CREATE TABLE IF NOT EXISTS mod_email_file_pieces (
    file_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    bytes BLOB NOT NULL,
    PRIMARY KEY (file_id, at)
  );
`;

export const FILE_PIECES_MIGRATION: SchemaMigrationSpec = {
  version: 11,
  name: 'mod_email_v11_file_pieces',
  checksumSource: FILE_PIECES_DDL,
  up(db: Database): void {
    runStatements(db, FILE_PIECES_DDL);
  },
};

const PIECE_BYTES = 256 * 1024;
/** So much is written in one go. More goes in steps, which wait for other large writes. */
const AT_ONCE_BYTES = 1024 * 1024;

/** Does one small piece of `writes` after the other, with everything else going on in between. */
export type WriteInSteps = (writes: Iterator<void>) => Promise<void>;

const inTurn = (db: Database): WriteInSteps => async (writes) => {
  const pace = new Pace();
  for (let isDone = false; !isDone; await pace.rest()) {
    db.transaction(() => {
      do isDone = writes.next().done === true; while (!isDone && !pace.isDue());
    })();
  }
};

interface FileToKeep {
  readonly id: string;
  readonly bytes: Uint8Array;
}

export class KeptFiles {
  /** Written, or being written, for a mail that does not list them yet. */
  private readonly claimed = new Set<string>();

  constructor(
    private readonly db: Database,
    private readonly writeInSteps: WriteInSteps = inTurn(db),
  ) {
    this.clear();
  }

  /** Writes files. Those that a mail lists by the time `letGo` is called stay. */
  keep(files: readonly FileToKeep[]): { readonly written: Promise<void>; readonly letGo: () => void } {
    if (files.length === 0) return { written: Promise.resolve(), letGo: () => {} };
    for (const { id } of files) this.claimed.add(id);
    const isSmall = files.reduce((sum, { bytes }) => sum + bytes.length, 0) <= AT_ONCE_BYTES;
    const written = isSmall ? this.writeAtOnce(files) : this.writeInSteps(this.writeAll(files));
    written.catch(() => { /* whoever waits for it hears of it */ });
    return {
      written,
      letGo: () => {
        for (const { id } of files) this.claimed.delete(id);
        this.clear();
      },
    };
  }

  /** Writes a small file at once. */
  add(file: FileToKeep): void {
    this.claimed.add(file.id);
    try {
      Array.from(this.write(file));
    } finally {
      this.claimed.delete(file.id);
    }
  }

  private async writeAtOnce(files: readonly FileToKeep[]): Promise<void> {
    this.db.transaction(() => Array.from(this.writeAll(files)))();
  }

  private* writeAll(files: readonly FileToKeep[]): Generator<void> {
    for (const file of files) yield* this.write(file);
  }

  private* write({ id, bytes }: FileToKeep): Generator<void> {
    const insert = this.db.query('INSERT OR REPLACE INTO mod_email_file_pieces (file_id, at, bytes) VALUES (?, ?, ?)');
    for (let at = 0; at < bytes.length && this.claimed.has(id); at += PIECE_BYTES) {
      insert.run(id, at, bytes.subarray(at, at + PIECE_BYTES));
      yield;
    }
  }

  /** The bytes of a file from `from` up to `to`. */
  read(id: string, from: number, to: number): Buffer {
    const pieces = this.db.query<{ at: number; bytes: Uint8Array }, [string, number, number]>(
      'SELECT at, bytes FROM mod_email_file_pieces WHERE file_id = ? AND at > ? AND at < ? ORDER BY at',
    ).all(id, from - PIECE_BYTES, to);
    return Buffer.concat(pieces.map(({ at, bytes }) => bytes.subarray(Math.max(0, from - at), to - at)));
  }

  /** All of a file of `size` bytes. */
  async readWhole(id: string, size: number): Promise<Buffer> {
    const whole = Buffer.allocUnsafe(size);
    const pace = new Pace();
    for (let at = 0; at < size;) {
      const piece = this.read(id, at, at + PIECE_BYTES);
      if (piece.length === 0) throw new Error('This file was deleted.');
      piece.copy(whole, at);
      at += piece.length;
      if (pace.isDue()) await pace.rest();
    }
    return whole;
  }

  /** Takes away what no mail lists any more. Nothing waits for it, and what is left over goes the next time. */
  clear(): void {
    void this.removeUnlisted().catch(() => {});
  }

  private async removeUnlisted(): Promise<void> {
    const unlisted = this.db.query<{ id: string }, []>(
      `SELECT DISTINCT file_id AS id FROM mod_email_file_pieces
       WHERE file_id NOT IN (SELECT id FROM mod_email_attachments WHERE remote_place IS NULL)`,
    ).all().filter(({ id }) => !this.claimed.has(id));
    if (unlisted.length === 0) return;
    const removeOne = this.db.query(
      'DELETE FROM mod_email_file_pieces WHERE rowid = (SELECT rowid FROM mod_email_file_pieces WHERE file_id = ? LIMIT 1)',
    );
    const { claimed } = this;
    await this.writeInSteps((function* () {
      for (const { id } of unlisted) while (!claimed.has(id) && removeOne.run(id).changes > 0) yield;
    })());
  }
}
