/** The files that go out with mails, while these are written and after they were sent. They lie in the database in pieces, so that a large one is written and read bit by bit. */
import type { Database } from 'bun:sqlite';
import { runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';
import { Pace } from '@goodvibes/sandbox';
import { piecesOf, type FileContent } from './mime.ts';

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

export const inTurn = (db: Database): WriteInSteps => async (writes) => {
  const pace = new Pace();
  for (let isDone = false; !isDone; await pace.rest()) {
    db.transaction(() => {
      do isDone = writes.next().done === true; while (!isDone && !pace.isDue());
    })();
  }
};

interface FileToKeep extends FileContent {
  readonly id: string;
}

export class KeptFiles {
  /** Files that stay although no mail may list them, and how often each is held: they are being written, or go out. */
  private readonly held = new Map<string, number>();

  constructor(
    private readonly db: Database,
    private readonly writeInSteps: WriteInSteps = inTurn(db),
  ) {
    this.clear();
  }

  /** Files that are held stay until they are let go. After that, those stay that a mail lists. */
  hold(ids: readonly string[]): { readonly letGo: () => void } {
    for (const id of ids) this.held.set(id, (this.held.get(id) ?? 0) + 1);
    return {
      letGo: () => {
        for (const id of ids) {
          const others = (this.held.get(id) ?? 1) - 1;
          if (others > 0) this.held.set(id, others);
          else this.held.delete(id);
        }
        if (ids.length > 0) this.clear();
      },
    };
  }

  isHeld(id: string): boolean {
    return this.held.has(id);
  }

  /** Writes files and holds them. */
  keep(files: readonly FileToKeep[]): { readonly written: Promise<void>; readonly letGo: () => void } {
    const { letGo } = this.hold(files.map(({ id }) => id));
    if (files.length === 0) return { written: Promise.resolve(), letGo };
    const isSmall = files.reduce((sum, { sizeBytes }) => sum + sizeBytes, 0) <= AT_ONCE_BYTES;
    const written = isSmall ? this.writeAtOnce(files) : this.writeInSteps(this.writeAll(files));
    written.catch(() => { /* whoever waits for it hears of it */ });
    return { written, letGo };
  }

  private async writeAtOnce(files: readonly FileToKeep[]): Promise<void> {
    this.db.transaction(() => Array.from(this.writeAll(files)))();
  }

  private* writeAll(files: readonly FileToKeep[]): Generator<void> {
    for (const file of files) {
      let at = 0;
      for (const piece of piecesOf(file, PIECE_BYTES)) {
        if (!this.held.has(file.id)) break;
        this.add(file.id, piece, at);
        at += piece.length;
        yield;
      }
    }
  }

  /** Writes a small file, or a small part of one, at once. */
  add(id: string, bytes: Uint8Array, at = 0): void {
    const insert = this.db.query('INSERT OR REPLACE INTO mod_email_file_pieces (file_id, at, bytes) VALUES (?, ?, ?)');
    for (let from = 0; from < bytes.length; from += PIECE_BYTES) insert.run(id, at + from, bytes.subarray(from, from + PIECE_BYTES));
  }

  /** How much of a file is here that comes from its beginning on. */
  sizeOf(id: string): number {
    return this.db.query<{ size: number }, [string]>(
      'SELECT at + length(bytes) AS size FROM mod_email_file_pieces WHERE file_id = ? ORDER BY at DESC LIMIT 1',
    ).get(id)?.size ?? 0;
  }

  /** The bytes of a file from `from` up to `to`. */
  read(id: string, from: number, to: number): Buffer {
    const pieces = this.db.query<{ at: number; bytes: Uint8Array }, [string, number, number]>(
      'SELECT at, bytes FROM mod_email_file_pieces WHERE file_id = ? AND at > ? AND at < ? ORDER BY at',
    ).all(id, from - PIECE_BYTES, to);
    return Buffer.concat(pieces.map(({ at, bytes }) => bytes.subarray(Math.max(0, from - at), to - at)));
  }

  /** What is in a file of `sizeBytes`. */
  contentOf(id: string, sizeBytes: number): FileContent {
    return {
      sizeBytes,
      read: (from, to) => {
        const bytes = this.read(id, from, to);
        if (bytes.length !== to - from) throw new Error('This file was deleted.');
        return bytes;
      },
    };
  }

  /** All of a file of `sizeBytes`. */
  async readWhole(id: string, sizeBytes: number): Promise<Buffer> {
    const whole = Buffer.allocUnsafe(sizeBytes);
    const pace = new Pace();
    let at = 0;
    for (const piece of piecesOf(this.contentOf(id, sizeBytes), PIECE_BYTES)) {
      whole.set(piece, at);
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
    ).all().filter(({ id }) => !this.held.has(id));
    if (unlisted.length === 0) return;
    const removeOne = this.db.query(
      'DELETE FROM mod_email_file_pieces WHERE rowid = (SELECT rowid FROM mod_email_file_pieces WHERE file_id = ? LIMIT 1)',
    );
    const { held } = this;
    await this.writeInSteps((function* () {
      for (const { id } of unlisted) while (!held.has(id) && removeOne.run(id).changes > 0) yield;
    })());
  }
}
