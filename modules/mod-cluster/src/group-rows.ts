/**
 * What every machine of a group knows, one row for each thing. The change of a row that was made last counts, wherever it
 * was made, and for a row in parts, such as an entry of a list the user sets up, that of each of its fields. A row that was
 * deleted leaves a mark, so that no machine that was off brings it back.
 */
import { randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import {
  changedHere, joinedWith, movedInTime, type AssistantChange, type AssistantCopy, type InParts, type PartRules, type PartTimes,
} from '@goodvibes/contracts';
import { moveOf, type TimeChange } from '@goodvibes/kernel';

export interface GroupRow extends InParts {
  readonly id: string;
}

interface StoredRow {
  readonly seq: number;
  readonly kind: string;
  readonly id: string;
  readonly rev: number;
  readonly origin: string;
  readonly value: string | null;
  readonly parts: string | null;
}

/** A row in parts has its fields in `value`, beside what else is known of it. */
const RULES: PartRules = { open: { value: {} } };

const isLaterRow = (change: InParts, here: InParts | undefined): boolean =>
  !here || change.rev > here.rev || (change.rev === here.rev && change.origin > here.origin);

const asRow = ({ id, rev, origin, value, parts }: StoredRow): GroupRow => ({
  id, rev, origin, value: value === null ? undefined : JSON.parse(value), ...(parts === null ? {} : { parts: JSON.parse(parts) as PartTimes }),
});

export class GroupRows implements AssistantCopy {
  private readonly listeners = new Set<() => void>();
  private readonly takers = new Map<string, Set<(rows: readonly GroupRow[]) => void>>();
  private readonly takersOfAll = new Set<(kind: string) => void>();
  private storeId: string | undefined;
  private isTogether = false;
  private hasNews = false;

  constructor(
    private readonly db: Database,
    private readonly nodeId: () => string,
    /** The time of the group, by which the later one of two changes is told. */
    private readonly now: () => number,
  ) {}

  get(kind: string, id: string): GroupRow | undefined {
    const row = this.stored(kind, id);
    return row ? asRow(row) : undefined;
  }

  /** Those that are there, or with `withDeleted` the marks of the deleted ones too. */
  list(kind: string, withDeleted = false): GroupRow[] {
    return this.db.query<StoredRow, [string]>(`
      SELECT * FROM mod_cluster_rows WHERE kind = ? ${withDeleted ? '' : 'AND value IS NOT NULL'} ORDER BY id
    `).all(kind).map(asRow);
  }

  /** Stores what is so on this machine from now on, unless it was already. With `rev` it counts as a change of that time. */
  put(kind: string, id: string, value: unknown, rev?: number): boolean {
    const before = this.get(kind, id);
    if (before && JSON.stringify(before.value) === JSON.stringify(value)) return false;
    return this.change(kind, id, value, before, rev);
  }

  /** The same for a row in parts. `was` is what this machine had before, when the row knows of more than that already. */
  putParts(kind: string, id: string, value: object, was?: object): boolean {
    const row = changedHere(this.get(kind, id), value, { at: this.now(), origin: this.nodeId(), rules: RULES, was });
    if (!row) return false;
    this.write(kind, { id, ...row });
    this.tell();
    return true;
  }

  delete(kind: string, id: string): boolean {
    const before = this.get(kind, id);
    return before?.value !== undefined && this.change(kind, id, undefined, before);
  }

  /** What a machine told of itself goes without a mark, because it is no longer in the group. */
  forgetMachine(nodeId: string): void {
    this.db.query('DELETE FROM mod_cluster_rows WHERE kind LIKE \'machine.%\' AND id = ?').run(nodeId);
  }

  /** All of a kind goes from this machine alone, with its marks, because it is no longer in the group. */
  forgetKind(kind: string): void {
    this.db.query('DELETE FROM mod_cluster_rows WHERE kind = ?').run(kind);
    this.db.query('DELETE FROM mod_cluster_marks WHERE kind = ?').run(kind);
  }

  /** What was changed by a wrong clock counts as changed when it really was. */
  moveTimes(change: TimeChange): void {
    if (change.by === 0) return;
    for (const { kind, ...row } of this.db.query<StoredRow, []>('SELECT * FROM mod_cluster_rows ORDER BY seq').all()) {
      const moved = movedInTime(asRow({ kind, ...row }), (origin, at) => moveOf(change, origin, at));
      if (moved) this.write(kind, { ...moved, id: row.id });
    }
    this.tell();
  }

  /** What was noted on this machine for the rows of a kind, by id. The others don't get it. */
  marks(kind: string): Map<string, string> {
    return new Map(this.db.query<{ id: string; mark: string }, [string]>('SELECT id, mark FROM mod_cluster_marks WHERE kind = ?')
      .all(kind).map(({ id, mark }) => [id, mark]));
  }

  mark(kind: string, id: string, mark: string | undefined): void {
    if (mark === undefined) this.db.query('DELETE FROM mod_cluster_marks WHERE kind = ? AND id = ?').run(kind, id);
    else this.db.query('INSERT OR REPLACE INTO mod_cluster_marks (kind, id, mark) VALUES (?, ?, ?)').run(kind, id, mark);
  }

  /** Stores several changes in one write, and tells of them after it. */
  together(run: () => void): void {
    this.hasNews = false;
    this.isTogether = true;
    try {
      this.db.transaction(run)();
    } finally {
      this.isTogether = false;
    }
    if (this.hasNews) this.tell();
  }

  /** Called with the rows of this kind that came from another machine and count now. Gives the way to stop. */
  onTaken(kind: string, listener: (rows: readonly GroupRow[]) => void): () => void {
    const takers = this.takers.get(kind) ?? new Set();
    takers.add(listener);
    this.takers.set(kind, takers);
    return () => takers.delete(listener);
  }

  /** Called with each kind of which rows came from another machine. Gives the way to stop. */
  onAnyTaken(listener: (kind: string) => void): () => void {
    this.takersOfAll.add(listener);
    return () => this.takersOfAll.delete(listener);
  }

  changesSince(cursor: string | undefined, maxBytes: number): ReturnType<AssistantCopy['changesSince']> {
    const store = this.store();
    const [knownStore, knownSeq] = cursor?.split(' ') ?? [];
    let seq = knownStore === store ? Number(knownSeq) || 0 : 0;
    const changes: AssistantChange[] = [];
    let bytes = 0;
    let isAll = true;
    // Left before its end, it would keep everything from being written once another thread has written.
    using rows = this.db.prepare<StoredRow, [number]>('SELECT * FROM mod_cluster_rows WHERE seq > ? ORDER BY seq');
    for (const row of rows.iterate(seq)) {
      if (bytes >= maxBytes) {
        isAll = false;
        break;
      }
      const { value, ...known } = asRow(row);
      changes.push({ kind: row.kind, ...known, ...(value === undefined ? {} : { value }) });
      bytes += (row.value?.length ?? 0) + (row.parts?.length ?? 0) + row.id.length;
      seq = row.seq;
    }
    return { changes, cursor: `${store} ${seq}`, isAll };
  }

  take(changes: readonly AssistantChange[]): void {
    const taken = new Map<string, GroupRow[]>();
    this.db.transaction(() => {
      for (const { kind, ...change } of changes) {
        const there: GroupRow = { ...change, value: change.value };
        const here = this.get(kind, there.id);
        const isInParts = here !== undefined && (here.parts !== undefined || there.parts !== undefined);
        const row = isInParts ? joinedWith(here, there, this.nodeId(), RULES) : isLaterRow(there, here) ? there : undefined;
        if (!row) continue;
        const now: GroupRow = { ...row, id: there.id };
        this.write(kind, now);
        const rows = taken.get(kind) ?? [];
        rows.push(now);
        taken.set(kind, rows);
      }
    })();
    if (taken.size === 0) return;
    for (const [kind, rows] of taken) {
      for (const taker of this.takers.get(kind) ?? []) taker(rows);
      for (const taker of this.takersOfAll) taker(kind);
    }
    this.tell();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private stored(kind: string, id: string): StoredRow | undefined {
    return this.db.query<StoredRow, [string, string]>('SELECT * FROM mod_cluster_rows WHERE kind = ? AND id = ?').get(kind, id) ?? undefined;
  }

  private change(kind: string, id: string, value: unknown, before: GroupRow | undefined, at = this.now()): boolean {
    this.write(kind, { id, rev: Math.max(at, (before?.rev ?? -1) + 1), origin: this.nodeId(), value });
    this.tell();
    return true;
  }

  /** The row gets the next number with it, so that the others are sent it. */
  private write(kind: string, { id, rev, origin, value, parts }: GroupRow): void {
    this.db.query('INSERT OR REPLACE INTO mod_cluster_rows (kind, id, rev, origin, value, parts) VALUES (?, ?, ?, ?, ?, ?)')
      .run(kind, id, rev, origin, value === undefined ? null : JSON.stringify(value), parts ? JSON.stringify(parts) : null);
  }

  private tell(): void {
    if (this.isTogether) this.hasNews = true;
    else for (const listener of [...this.listeners]) listener();
  }

  /** A machine whose data was set up anew counts from the beginning, so the others can't go on where they stopped. */
  private store(): string {
    if (this.storeId !== undefined) return this.storeId;
    const key = 'store.rows';
    const known = this.db.query<{ value_json: string }, [string]>('SELECT value_json FROM mod_cluster_meta WHERE key = ?').get(key);
    this.storeId = known ? String(JSON.parse(known.value_json)) : randomUUID();
    if (!known) this.db.query('INSERT INTO mod_cluster_meta (key, value_json) VALUES (?, ?)').run(key, JSON.stringify(this.storeId));
    return this.storeId;
  }
}
