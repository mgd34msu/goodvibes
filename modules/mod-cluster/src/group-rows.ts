/**
 * What every machine of a group knows, one row for each thing. The change of a row that was made last counts, wherever it
 * was made. A row that was deleted leaves a mark, so that no machine that was off brings it back.
 */
import { randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import type { AssistantChange, AssistantCopy } from '@goodvibes/contracts';

export type GroupRow = Required<Pick<AssistantChange, 'id' | 'rev' | 'origin'>> & {
  /** Undefined when it was deleted. */
  readonly value: unknown;
};

/** Decides about a change from another machine where the later one is not simply to count. */
export type RowRule = (change: AssistantChange, here: GroupRow | undefined) => boolean;

interface StoredRow {
  readonly seq: number;
  readonly kind: string;
  readonly id: string;
  readonly rev: number;
  readonly origin: string;
  readonly value: string | null;
}

export const isLaterRow = (change: Pick<AssistantChange, 'rev' | 'origin'>, here: Pick<GroupRow, 'rev' | 'origin'> | undefined): boolean =>
  !here || change.rev > here.rev || (change.rev === here.rev && change.origin > here.origin);

const asRow = ({ id, rev, origin, value }: Pick<StoredRow, 'id' | 'rev' | 'origin' | 'value'>): GroupRow =>
  ({ id, rev, origin, value: value === null ? undefined : JSON.parse(value) });

export class GroupRows implements AssistantCopy {
  private readonly listeners = new Set<() => void>();
  private readonly takers = new Map<string, Set<(rows: readonly GroupRow[]) => void>>();
  private readonly rules = new Map<string, RowRule>();
  private storeId: string | undefined;

  constructor(
    private readonly db: Database,
    private readonly nodeId: () => string,
    private readonly now: () => number,
    private readonly table: 'mod_cluster_rows' | 'mod_cluster_keys' = 'mod_cluster_rows',
  ) {}

  get(kind: string, id: string): GroupRow | undefined {
    const row = this.stored(kind, id);
    return row ? asRow(row) : undefined;
  }

  /** Those that are there, or with `withDeleted` the marks of the deleted ones too. */
  list(kind: string, withDeleted = false): GroupRow[] {
    return this.db.query<StoredRow, [string]>(`
      SELECT * FROM ${this.table} WHERE kind = ? ${withDeleted ? '' : 'AND value IS NOT NULL'} ORDER BY id
    `).all(kind).map(asRow);
  }

  /** Stores what is so on this machine from now on, unless it was already. With `rev` it counts as a change of that time. */
  put(kind: string, id: string, value: unknown, rev?: number): boolean {
    return this.change(kind, id, JSON.stringify(value), rev);
  }

  delete(kind: string, id: string): boolean {
    const before = this.stored(kind, id);
    return before !== undefined && before.value !== null && this.change(kind, id, null);
  }

  /** What a machine told of itself goes without a mark, because it is no longer in the group. */
  forgetMachine(nodeId: string): void {
    this.db.query(`DELETE FROM ${this.table} WHERE kind LIKE 'machine.%' AND id = ?`).run(nodeId);
  }

  /** What a change of this kind from another machine is held against, in place of its time alone. */
  setRule(kind: string, rule: RowRule): void {
    this.rules.set(kind, rule);
  }

  /** Called with the rows of this kind that came from another machine and count now. Gives the way to stop. */
  onTaken(kind: string, listener: (rows: readonly GroupRow[]) => void): () => void {
    const takers = this.takers.get(kind) ?? new Set();
    takers.add(listener);
    this.takers.set(kind, takers);
    return () => takers.delete(listener);
  }

  changesSince(cursor: string | undefined, maxBytes: number): ReturnType<AssistantCopy['changesSince']> {
    const store = this.store();
    const [knownStore, knownSeq] = cursor?.split(' ') ?? [];
    let seq = knownStore === store ? Number(knownSeq) || 0 : 0;
    const changes: AssistantChange[] = [];
    let bytes = 0;
    let isAll = true;
    for (const row of this.db.query<StoredRow, [number]>(`SELECT * FROM ${this.table} WHERE seq > ? ORDER BY seq`).iterate(seq)) {
      if (bytes >= maxBytes) {
        isAll = false;
        break;
      }
      const { kind, id, rev, origin, value } = row;
      changes.push({ kind, id, rev, origin, ...(value === null ? {} : { value: JSON.parse(value) }) });
      bytes += (value?.length ?? 0) + id.length;
      seq = row.seq;
    }
    return { changes, cursor: `${store} ${seq}`, isAll };
  }

  take(changes: readonly AssistantChange[]): void {
    const taken = new Map<string, GroupRow[]>();
    this.db.transaction(() => {
      for (const change of changes) {
        const { kind, id, rev, origin, value } = change;
        const isToTake = this.rules.get(kind) ?? isLaterRow;
        if (!isToTake(change, this.get(kind, id))) continue;
        this.write(kind, id, value === undefined ? null : JSON.stringify(value), rev, origin);
        taken.set(kind, [...taken.get(kind) ?? [], { id, rev, origin, value }]);
      }
    })();
    if (taken.size === 0) return;
    for (const [kind, rows] of taken) for (const taker of this.takers.get(kind) ?? []) taker(rows);
    this.tell();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private stored(kind: string, id: string): StoredRow | undefined {
    return this.db.query<StoredRow, [string, string]>(`SELECT * FROM ${this.table} WHERE kind = ? AND id = ?`).get(kind, id) ?? undefined;
  }

  private change(kind: string, id: string, value: string | null, at?: number): boolean {
    const before = this.stored(kind, id);
    if (before && before.value === value) return false;
    this.write(kind, id, value, Math.max(at ?? this.now(), (before?.rev ?? -1) + 1), this.nodeId());
    this.tell();
    return true;
  }

  /** The row gets the next number with it, so that the others are sent it. */
  private write(kind: string, id: string, value: string | null, rev: number, origin: string): void {
    this.db.query(`INSERT OR REPLACE INTO ${this.table} (kind, id, rev, origin, value) VALUES (?, ?, ?, ?, ?)`).run(kind, id, rev, origin, value);
  }

  private tell(): void {
    for (const listener of [...this.listeners]) listener();
  }

  /** A machine whose data was set up anew counts from the beginning, so the others can't go on where they stopped. */
  private store(): string {
    if (this.storeId !== undefined) return this.storeId;
    const key = `store.${this.table}`;
    const known = this.db.query<{ value_json: string }, [string]>('SELECT value_json FROM mod_cluster_meta WHERE key = ?').get(key);
    this.storeId = known ? String(JSON.parse(known.value_json)) : randomUUID();
    if (!known) this.db.query('INSERT INTO mod_cluster_meta (key, value_json) VALUES (?, ?)').run(key, JSON.stringify(this.storeId));
    return this.storeId;
  }
}
