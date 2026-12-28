import type { Database } from 'bun:sqlite';

export type Signal = 'metrics' | 'traces';

export interface WaitingItem {
  readonly id: number;
  /** As it is sent, in JSON. */
  readonly payload: string;
}

/** The measurements of one kind that wait to be sent, the oldest first. They are still there when GoodVibes starts again. */
export class WaitingItems {
  private total: number;

  constructor(private readonly db: Database, private readonly signal: Signal) {
    this.total = db.query<{ total: number }, [string]>('SELECT COUNT(*) AS total FROM mod_observe_waiting WHERE signal = ?').get(signal)?.total ?? 0;
  }

  get count(): number {
    return this.total;
  }

  add(payload: Record<string, unknown>): void {
    this.db.query('INSERT INTO mod_observe_waiting (signal, payload) VALUES (?, ?)').run(this.signal, JSON.stringify(payload));
    this.total += 1;
  }

  first(count: number): readonly WaitingItem[] {
    return this.db.query<{ id: number; payload: string }, [string, number]>(
      'SELECT id, payload FROM mod_observe_waiting WHERE signal = ? ORDER BY id LIMIT ?',
    ).all(this.signal, count);
  }

  /** Those that were the first ones. */
  remove(items: readonly WaitingItem[]): void {
    const last = items.at(-1);
    if (!last) return;
    this.db.query('DELETE FROM mod_observe_waiting WHERE signal = ? AND id <= ?').run(this.signal, last.id);
    this.total -= items.length;
  }

  removeAll(): void {
    this.db.query('DELETE FROM mod_observe_waiting WHERE signal = ?').run(this.signal);
    this.total = 0;
  }
}
