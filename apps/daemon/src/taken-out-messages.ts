/**
 * The messages that are gone from a chat which several of the user's machines have, each with the machines that don't know
 * it yet. One that is off now is told when it is back, so that nothing comes back from it.
 */
import type { EventSink } from '@goodvibes/kernel';

/** Nobody can be told before the group is there after a start. */
const NOT_KNOWN_YET = '';

export class TakenOutMessages {
  constructor(private readonly sink: EventSink, private readonly otherMachines: () => readonly string[] | undefined) {}

  /** The group is there now. Who has left it meanwhile need not be told. */
  start(): void {
    const others = this.otherMachines();
    if (!others) return;
    const { db } = this.sink;
    const unknown = db.query<{ id: string }, [string]>('SELECT id FROM daemon_taken_out_messages WHERE node_id = ?').all(NOT_KNOWN_YET);
    db.transaction(() => {
      this.keep(unknown.map(({ id }) => id), others);
      db.query('DELETE FROM daemon_taken_out_messages WHERE node_id NOT IN (SELECT value FROM json_each(?))').run(JSON.stringify(others));
    })();
  }

  /** `toldBy`: the machine that this was heard from. */
  add(ids: readonly string[], toldBy?: string): void {
    this.keep(ids, this.otherMachines()?.filter((nodeId) => nodeId !== toldBy) ?? [NOT_KNOWN_YET]);
  }

  has(id: string): boolean {
    return this.sink.db.query('SELECT 1 FROM daemon_taken_out_messages WHERE id = ? LIMIT 1').get(id) !== null;
  }

  /** The chat shows this message again. */
  isBack(id: string): void {
    this.sink.db.query('DELETE FROM daemon_taken_out_messages WHERE id = ?').run(id);
  }

  toTell(nodeId: string): string[] {
    return this.sink.db.query<{ id: string }, [string]>('SELECT id FROM daemon_taken_out_messages WHERE node_id = ?').all(nodeId).map(({ id }) => id);
  }

  isTold(nodeId: string, ids: readonly string[]): void {
    const told = this.sink.db.query('DELETE FROM daemon_taken_out_messages WHERE id = ? AND node_id = ?');
    this.sink.db.transaction(() => { for (const id of ids) told.run(id, nodeId); })();
  }

  private keep(ids: readonly string[], nodeIds: readonly string[]): void {
    const insert = this.sink.db.query('INSERT OR IGNORE INTO daemon_taken_out_messages (id, node_id) VALUES (?, ?)');
    for (const nodeId of nodeIds) for (const id of ids) insert.run(id, nodeId);
  }
}
