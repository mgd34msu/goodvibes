import type { Database } from 'bun:sqlite';
import type { StepwiseWrites } from './stepwise-writes.ts';

/** One takes 1 to 3 ms to write. */
const PIECE_BYTES = 256 * 1024;

interface Item {
  readonly name: string;
  readonly value: string;
}

/**
 * What the tools keep for a chat between their calls: its plan, what scripts stored, the edits that can be taken back. It
 * is there again after a restart, and goes with the chat. A program that uses the tools without a chat has its own here too,
 * until it leaves or GoodVibes ends.
 */
export class ToolMemory {
  constructor(private readonly db: Database, private readonly stepwise: StepwiseWrites) {
    try {
      db.exec(`
        DELETE FROM tool_memory WHERE session_id NOT IN (SELECT id FROM sessions);
        DELETE FROM tool_memory_pieces WHERE (session_id, kind, name) NOT IN (SELECT session_id, kind, name FROM tool_memory);
      `);
    } catch { /* The database is damaged, which is said elsewhere. */ }
  }

  /** In the order in which it came. A later value of a name stays in its place. */
  list(sessionId: string, kind: string): Item[] {
    return this.db.query<Item, [string, string]>('SELECT name, value FROM tool_memory WHERE session_id = ? AND kind = ? ORDER BY rowid')
      .all(sessionId, kind);
  }

  body(sessionId: string, kind: string, name: string): Uint8Array | undefined {
    const pieces = this.db.query<{ readonly body: Uint8Array }, [string, string, string]>(
      'SELECT body FROM tool_memory_pieces WHERE session_id = ? AND kind = ? AND name = ? ORDER BY seq',
    ).all(sessionId, kind, name);
    return pieces.length > 0 ? Buffer.concat(pieces.map(({ body }) => body)) : undefined;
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

  /** Something with a new name and a body that can be large. That is written with other work between its pieces. */
  async keepWithBody(sessionId: string, kind: string, { name, value, body }: Item & { readonly body: Uint8Array }): Promise<void> {
    const add = this.db.query('INSERT INTO tool_memory_pieces (session_id, kind, name, seq, body) VALUES (?, ?, ?, ?, ?)');
    const dropPieces = (): void => this.dropPieces(sessionId, kind, name);
    const finish = (): void => {
      if (!this.put(sessionId, kind, name, value)) dropPieces();
    };
    if (body.byteLength <= PIECE_BYTES) {
      this.stepwise.runSmall(body.byteLength, this.db.transaction(() => {
        add.run(sessionId, kind, name, 0, body);
        finish();
      }));
      return;
    }
    try {
      await this.stepwise.run((function* () {
        for (let seq = 0, at = 0; at < body.byteLength; seq += 1, at += PIECE_BYTES) {
          add.run(sessionId, kind, name, seq, body.subarray(at, at + PIECE_BYTES));
          yield;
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
    deleteToolMemory(this.db, sessionId);
  }

  private put(sessionId: string, kind: string, name: string, value: string): boolean {
    return this.db.query(`
      INSERT INTO tool_memory (session_id, kind, name, value)
      SELECT ?1, ?2, ?3, ?4
      WHERE EXISTS (SELECT 1 FROM sessions WHERE id = ?1) OR NOT EXISTS (SELECT 1 FROM deleted_sessions WHERE id = ?1)
      ON CONFLICT (session_id, kind, name) DO UPDATE SET value = excluded.value
    `).run(sessionId, kind, name, value).changes > 0;
  }

  private dropPieces(sessionId: string, kind: string, name: string): void {
    this.db.query('DELETE FROM tool_memory_pieces WHERE session_id = ? AND kind = ? AND name = ?').run(sessionId, kind, name);
  }
}

export function deleteToolMemory(db: Database, sessionId: string): void {
  db.query('DELETE FROM tool_memory WHERE session_id = ?').run(sessionId);
  db.query('DELETE FROM tool_memory_pieces WHERE session_id = ?').run(sessionId);
}

/**
 * A copy of a chat goes on with the same plan and the same stored values. The edits stay with the chat that made them. The
 * variables of its Python scripts are in a program that belongs to that chat, so the copy only knows that it has none.
 */
export function copyToolMemory(db: Database, from: string, to: string): void {
  db.query(`
    INSERT INTO tool_memory (session_id, kind, name, value)
    SELECT ?2, kind, name, iif(kind = 'python', 'copied', value) FROM tool_memory WHERE session_id = ?1 AND kind <> 'edits' ORDER BY rowid
  `).run(from, to);
}
