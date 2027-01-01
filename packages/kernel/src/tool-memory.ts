import type { Database } from 'bun:sqlite';
import { Pace } from '@goodvibes/sandbox';
import type { Renamed } from './model-conversation.ts';
import type { StepwiseWrites } from './incremental-writes.ts';

/** One takes 1 to 3 ms to write. */
const PIECE_BYTES = 256 * 1024;
/** So many are looked at in one step. */
const NAMES_AT_ONCE = 100;

interface Item {
  readonly name: string;
  readonly value: string;
}

/** Session, kind and name. */
type Name = [string, string, string];

/**
 * What the tools keep for a chat between their calls: its plan, what scripts stored, the edits that can be taken back. It
 * is there again after a restart, and goes with the chat. A program that uses the tools without a chat has its own here too,
 * until it leaves or GoodVibes ends.
 */
export class ToolMemory {
  constructor(private readonly db: Database, private readonly stepwise: StepwiseWrites) {
    try {
      db.exec('DELETE FROM tool_memory WHERE session_id NOT IN (SELECT id FROM sessions)');
      if (db.query('SELECT 1 FROM tool_memory_pieces LIMIT 1').get() !== null) this.dropLater(allPiecesLeft(db));
    } catch { /* The database is damaged, which is said elsewhere. */ }
  }

  /** All of it, or what has names that begin like this, in the order in which it came. A later value of a name stays in its place. */
  list(sessionId: string, kind: string, beginning = ''): Item[] {
    if (beginning === '') {
      return this.db.query<Item, [string, string]>('SELECT name, value FROM tool_memory WHERE session_id = ? AND kind = ? ORDER BY rowid')
        .all(sessionId, kind);
    }
    return this.db.query<Item, [string, string, string]>(`
      SELECT name, value FROM tool_memory WHERE session_id = ?1 AND kind = ?2 AND name >= ?3 AND name < ?3 || char(0x10ffff) ORDER BY +rowid
    `).all(sessionId, kind, beginning);
  }

  /** What came last of all whose names begin like this. */
  last(sessionId: string, kind: string, beginning: string): Item | undefined {
    return this.db.query<Item, [string, string, string]>(`
      SELECT name, value FROM tool_memory WHERE rowid = (
        SELECT max(+rowid) FROM tool_memory WHERE session_id = ?1 AND kind = ?2 AND name >= ?3 AND name < ?3 || char(0x10ffff)
      )
    `).get(sessionId, kind, beginning) ?? undefined;
  }

  /** It is read with other work between its pieces. */
  async body(sessionId: string, kind: string, name: string): Promise<Uint8Array | undefined> {
    const bytes = this.db.query<{ readonly bytes: number | null }, [string, string, string]>(
      'SELECT sum(length(body)) AS bytes FROM tool_memory_pieces WHERE session_id = ? AND kind = ? AND name = ?',
    ).get(sessionId, kind, name)?.bytes;
    if (bytes == null) return undefined;
    const pieceAt = this.db.query<{ readonly body: Uint8Array }, [string, string, string, number]>(
      'SELECT body FROM tool_memory_pieces WHERE session_id = ? AND kind = ? AND name = ? AND seq = ?',
    );
    const body = new Uint8Array(bytes);
    const pace = new Pace();
    for (let seq = 0, at = 0; at < bytes; seq += 1) {
      if (pace.isDue()) await pace.rest();
      const piece = pieceAt.get(sessionId, kind, name, seq)?.body;
      // The chat was deleted meanwhile.
      if (!piece) return undefined;
      body.set(piece, at);
      at += piece.byteLength;
    }
    return body;
  }

  /** All of it or, when it throws, none. What has no value is no longer kept. A chat that was deleted keeps nothing more. */
  keep(sessionId: string, kind: string, items: readonly { readonly name: string; readonly value: string | undefined }[]): void {
    this.db.transaction(() => {
      const remove = this.db.query('DELETE FROM tool_memory WHERE session_id = ? AND kind = ? AND name = ?');
      for (const { name, value } of items) {
        if (value !== undefined) {
          this.put(sessionId, kind, name, value);
        } else if (remove.run(sessionId, kind, name).changes > 0) {
          this.dropPieces(sessionId, kind, name);
        }
      }
    })();
  }

  /** Something with a new name and a body that can be large, one part behind the other. That is written with other work between its pieces. */
  async keepWithBody(sessionId: string, kind: string, { name, value, body }: Item & { readonly body: readonly Uint8Array[] }): Promise<void> {
    const add = this.db.query('INSERT INTO tool_memory_pieces (session_id, kind, name, seq, body) VALUES (?, ?, ?, ?, ?)');
    const dropPieces = (): void => this.dropPieces(sessionId, kind, name);
    const finish = (): void => {
      if (!this.put(sessionId, kind, name, value)) dropPieces();
    };
    const bytes = body.reduce((sum, { byteLength }) => sum + byteLength, 0);
    if (bytes <= PIECE_BYTES) {
      this.stepwise.runSmall(bytes, this.db.transaction(() => {
        add.run(sessionId, kind, name, 0, Buffer.concat(body));
        finish();
      }));
      return;
    }
    try {
      await this.stepwise.run((function* () {
        let seq = 0;
        for (const part of body) {
          for (let at = 0; at < part.byteLength; seq += 1, at += PIECE_BYTES) {
            add.run(sessionId, kind, name, seq, part.subarray(at, at + PIECE_BYTES));
            yield;
          }
        }
        finish();
      })());
    } catch (err) {
      try {
        dropPieces();
      } catch { /* They go at the next start. */ }
      throw err;
    }
  }

  forget(sessionId: string): void {
    const { changes } = this.db.query('DELETE FROM tool_memory WHERE session_id = ?').run(sessionId);
    if (changes > 0) this.dropLater(allPiecesLeft(this.db, sessionId));
  }

  private put(sessionId: string, kind: string, name: string, value: string): boolean {
    return this.db.query(`
      INSERT INTO tool_memory (session_id, kind, name, value)
      SELECT ?1, ?2, ?3, ?4
      WHERE EXISTS (SELECT 1 FROM sessions WHERE id = ?1) OR NOT EXISTS (SELECT 1 FROM deleted_sessions WHERE id = ?1)
      ON CONFLICT (session_id, kind, name) DO UPDATE SET value = excluded.value
    `).run(sessionId, kind, name, value).changes > 0;
  }

  /** What has only one piece, as most does, goes at once. */
  private dropPieces(...item: Name): void {
    const pieces = piecesLeftOf(this.db, item);
    if (!pieces.next().done && !pieces.next().done) this.dropLater(piecesLeftOf(this.db, item));
  }

  /** With other work between the steps. What a stop leaves goes at the next start. */
  private dropLater(steps: Iterator<void>): void {
    void this.stepwise.runBehind(steps).catch(() => {});
  }
}

/** Deletes the pieces of something that is no longer kept, one each time it is asked. */
function* piecesLeftOf(db: Database, item: Name): Generator<void> {
  const of = 'session_id = ? AND kind = ? AND name = ?';
  if (db.query(`SELECT 1 FROM tool_memory WHERE ${of}`).get(...item) !== null) return;
  const dropOne = db.query(`DELETE FROM tool_memory_pieces WHERE rowid = (SELECT rowid FROM tool_memory_pieces WHERE ${of} LIMIT 1)`);
  while (dropOne.run(...item).changes > 0) yield;
}

/** The same for all that is no longer kept, of one chat or of every one. */
function* allPiecesLeft(db: Database, sessionId?: string): Generator<void> {
  const next = db.query<{ readonly session_id: string; readonly kind: string; readonly name: string; readonly is_kept: number }, Name>(`
    SELECT *, (session_id, kind, name) IN (SELECT session_id, kind, name FROM tool_memory) AS is_kept FROM (
      SELECT DISTINCT session_id, kind, name FROM tool_memory_pieces
      WHERE ${sessionId === undefined ? '' : 'session_id = ?1 AND'} (session_id, kind, name) > (?1, ?2, ?3)
      ORDER BY session_id, kind, name LIMIT ${NAMES_AT_ONCE}
    )
  `);
  for (let at: Name | undefined = [sessionId ?? '', '', '']; at; yield) {
    const some = next.all(...at);
    for (const { session_id, kind, name, is_kept } of some) if (!is_kept) yield* piecesLeftOf(db, [session_id, kind, name]);
    const last = some.at(-1);
    at = last && [last.session_id, last.kind, last.name];
  }
}

/**
 * A copy of a chat goes on with the same plan and the same stored values. The edits stay with the chat that made them. The
 * variables of its Python scripts are in a program that belongs to that chat, so the copy only knows that it has none.
 */
export function copyToolMemory(db: Database, from: string, to: string, renamed?: Renamed): void {
  // Nothing in the place of nothing changes nothing
  db.query(`
    INSERT INTO tool_memory (session_id, kind, name, value)
    SELECT ?2, kind, name, iif(kind = 'python', 'copied', replace(value, ?3, ?4)) FROM tool_memory WHERE session_id = ?1 AND kind <> 'edits' ORDER BY rowid
  `).run(from, to, renamed?.from ?? '', renamed?.to ?? '');
}
