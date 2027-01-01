/**
 * A chat that every machine of the user's has whole: its messages with what belongs to them, row by row. Which of its
 * rows have changed is noted by the database itself, in the step that changes them, so none is missed, whatever changed
 * it and however GoodVibes ended after that.
 */
import type { Database, SQLQueryBindings } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import type { SessionEvent } from '@goodvibes/contracts';
import { z } from 'zod';
import type { CommitEntry } from './event-sink.ts';
import { packedWithNewName, type Renamed } from './model-conversation.ts';
import { BEFORE_FIRST_MESSAGE } from './session-tree-and-durable.ts';

export const COPIED_CHAT_DDL = `
  CREATE TABLE IF NOT EXISTS copied_chat_changes (
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    PRIMARY KEY (kind, id)
  );
`;

/** The settings of the chat, and what it does right now. Both stand in the row of the session. */
export const CHAT_SETTINGS = 'session';
export const CHAT_STATE = 'state';
/** The id of those there is only one of. */
export const ONE_ROW = '["one"]';

type Cell = string | number | null | { readonly base64: string };

export interface CopiedRow {
  readonly row: Readonly<Record<string, Cell>>;
  /** What belongs to it in the table that has the long part of it. */
  readonly pieces?: readonly Readonly<Record<string, Cell>>[] | undefined;
}

export interface CopiedTable {
  readonly name: string;
  /** What tells its rows apart in one chat. */
  readonly keys: readonly string[];
  /** Its columns that say the same as `keys` of the row that a piece belongs to. */
  readonly pieces?: { readonly name: string; readonly keys: readonly string[]; readonly hasSession: boolean } | undefined;
  /** Only the rows this is true for, with `ROW` in the place of the row. */
  readonly only?: string | undefined;
  /** Its columns that say something of this machine alone, such as a number that each one counts for itself. */
  readonly own?: readonly string[] | undefined;
  /** It is about messages that are to be there before it. */
  readonly isAfterMessages?: boolean | undefined;
}

/** What of the row of the session goes along: the rest belongs to the machine it is on. */
const OF_SESSION: Readonly<Record<string, readonly string[]>> = {
  [CHAT_SETTINGS]: ['title', 'driver_id', 'model', 'options_json'],
  [CHAT_STATE]: ['status', 'active_turn_id', 'active_leaf_id', 'last_usage_json'],
};

/** By the name each has among the changes. */
const TABLES: Readonly<Record<string, CopiedTable>> = {
  summary: { name: 'chat_summaries', keys: ['id'], pieces: { name: 'chat_summary_pieces', keys: ['summary_id'], hasSession: false } },
  output: { name: 'tool_outputs', keys: ['turn_id', 'call_id'] },
  part: { name: 'conversation_parts', keys: ['turn_id', 'seq'] },
  edit: { name: 'context_edits', keys: ['edit_id'] },
  branch: { name: 'branch_summaries', keys: ['id'] },
  // The edits that can be taken back are of files on this machine.
  memory: {
    name: 'tool_memory', keys: ['kind', 'name'], only: "ROW.kind <> 'edits'",
    pieces: { name: 'tool_memory_pieces', keys: ['kind', 'name'], hasSession: true },
  },
  source: { name: 'session_exposure', keys: ['surface', 'origin'] },
  note: { name: 'session_notes', keys: ['id'] },
  queued: { name: 'queued_messages', keys: ['id'] },
  card: { name: 'approvals', keys: ['id'] },
  message: { name: 'messages', keys: ['id'] },
};

export interface CopiedChange {
  readonly kind: string;
  readonly id: string;
}

const quoted = (text: string): string => `'${text.replaceAll("'", "''")}'`;

/** How everything begins that is stored packed. */
const PACKED = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function withNames(value: unknown, names: readonly Renamed[]): SQLQueryBindings {
  if (typeof value === 'string') return names.reduce((text, { from, to }) => text.replaceAll(from, () => to), value);
  if (!(value instanceof Uint8Array)) return value as SQLQueryBindings;
  return PACKED.equals(value.subarray(0, PACKED.length)) ? names.reduce(packedWithNewName, value) : value;
}

/** The columns that say when something was. */
const isTime = (column: string): boolean => column === 'at' || column.endsWith('_at');
const movedBy = <T>(at: T, by: (at: number) => number): T | number => (typeof at === 'number' && at > 0 ? at + by(at) : at);

const ToolsSchema = z.array(z.object({ startedAt: z.number(), finishedAt: z.number().optional(), progressSince: z.number().optional() }).passthrough());

/** How long a call has been at work, or has taken, is told from these. */
function toolsWithTimes(json: string, by: number): string {
  const tools = ToolsSchema.safeParse(JSON.parse(json)).data;
  return tools ? JSON.stringify(tools.map(({ startedAt, finishedAt, progressSince, ...tool }) => ({
    ...tool, startedAt: startedAt + by,
    ...(finishedAt === undefined ? {} : { finishedAt: finishedAt + by }),
    ...(progressSince === undefined ? {} : { progressSince: progressSince + by }),
  }))) : json;
}

export const isCopiedRow = (value: unknown): value is CopiedRow => (
  value !== null && typeof value === 'object' && 'row' in value && value.row !== null && typeof value.row === 'object');

export class CopiedChat {
  private readonly tables = new Map<string, CopiedTable>();
  private readonly columns = new Map<string, ReadonlyMap<string, number>>();
  private outward: readonly Renamed[] = [];
  private inward: readonly Renamed[] = [];
  private now: () => number = Date.now;

  constructor(private readonly db: Database, readonly sessionId: string) {
    for (const [kind, table] of Object.entries(TABLES)) this.follow(kind, table);
    const whose = (row: 'NEW' | 'OLD'): string => `${row}.id = ${quoted(sessionId)}`;
    for (const [kind, columns] of Object.entries(OF_SESSION)) {
      const differs = columns.map((column) => `NEW.${column} IS NOT OLD.${column}`).join(' OR ');
      this.trigger('sessions', `${kind}_new`, 'INSERT', whose('NEW'), kind, quoted(ONE_ROW));
      this.trigger('sessions', `${kind}_changed`, 'UPDATE', `${whose('NEW')} AND (${differs})`, kind, quoted(ONE_ROW));
      this.trigger('sessions', `${kind}_gone`, 'DELETE', whose('OLD'), kind, quoted(ONE_ROW));
    }
    for (const [on, row] of [['INSERT', 'NEW'], ['UPDATE', 'NEW'], ['DELETE', 'OLD']] as const) {
      this.trigger('settings', `overrides_${on}`, on, `${row}.key = ${quoted(`session.overrides.${sessionId}`)}`, CHAT_SETTINGS, quoted(ONE_ROW));
    }
  }

  /** The folders that belong to the chat are called differently on each machine. `to` is what they are called between them. */
  setOwnFolders(folders: readonly Renamed[]): void {
    this.outward = folders;
    this.inward = folders.map(({ from, to }) => ({ from: to, to: from }));
  }

  private asCells(found: Readonly<Record<string, unknown>>): Record<string, Cell> {
    const cells: Record<string, Cell> = {};
    for (const [column, value] of Object.entries(found)) {
      if (column === 'session_id') continue;
      const cell = withNames(value, this.outward);
      cells[column] = cell instanceof Uint8Array ? { base64: Buffer.from(cell).toString('base64') } : cell as Cell;
    }
    return cells;
  }

  private asBinding(cell: Cell): SQLQueryBindings {
    return withNames(cell !== null && typeof cell === 'object' ? Buffer.from(cell.base64, 'base64') : cell, this.inward);
  }

  /** From now on the rows of this table belong to the chat too. */
  follow(kind: string, table: CopiedTable): void {
    this.tables.set(kind, table);
    const { name, keys, pieces } = table;
    const only = (row: 'NEW' | 'OLD'): string => (table.only ? ` AND ${table.only.replaceAll('ROW', row)}` : '');
    const idOf = (row: 'NEW' | 'OLD', columns: readonly string[]): string => `json_array(${columns.map((column) => `${row}.${column}`).join(', ')})`;
    const whose = (row: 'NEW' | 'OLD'): string => `${row}.session_id = ${quoted(this.sessionId)}${only(row)}`;
    this.trigger(name, 'new', 'INSERT', whose('NEW'), kind, idOf('NEW', keys));
    // Messages that leave the chat belong to no session at first.
    this.trigger(name, 'changed', 'UPDATE', `(${whose('NEW')} OR ${whose('OLD')})`, kind, idOf('OLD', keys));
    this.trigger(name, 'gone', 'DELETE', whose('OLD'), kind, idOf('OLD', keys));
    if (!pieces) return;
    const ofChat = (row: 'NEW' | 'OLD'): string => (pieces.hasSession ? whose(row) : `EXISTS (
      SELECT 1 FROM ${name} WHERE session_id = ${quoted(this.sessionId)} AND ${keys.map((key, at) => `${key} = ${row}.${pieces.keys[at]}`).join(' AND ')}
    )`);
    this.trigger(pieces.name, 'new', 'INSERT', ofChat('NEW'), kind, idOf('NEW', pieces.keys));
    this.trigger(pieces.name, 'changed', 'UPDATE', ofChat('NEW'), kind, idOf('NEW', pieces.keys));
    this.trigger(pieces.name, 'gone', 'DELETE', ofChat('OLD'), kind, idOf('OLD', pieces.keys));
  }

  private trigger(table: string, name: string, on: 'INSERT' | 'UPDATE' | 'DELETE', when: string, kind: string, id: string): void {
    this.db.exec(`
      CREATE TEMP TRIGGER IF NOT EXISTS copied_${table}_${name} AFTER ${on} ON main.${table} WHEN ${when}
      BEGIN
        INSERT INTO copied_chat_changes (kind, id) SELECT ${quoted(kind)}, ${id}
        WHERE NOT EXISTS (SELECT 1 FROM copied_chat_changes WHERE kind = ${quoted(kind)} AND id = ${id});
      END
    `);
  }

  /** What has changed since this was called last, in the order the other machines are to get it. */
  takeChanges(): CopiedChange[] {
    const after = [...this.tables].filter(([, { isAfterMessages }]) => isAfterMessages).map(([kind]) => `WHEN ${quoted(kind)} THEN 3 `);
    const changes = this.db.query<CopiedChange, []>(`
      SELECT changed.kind, changed.id FROM copied_chat_changes AS changed
      LEFT JOIN messages ON changed.kind = 'message' AND messages.id = json_extract(changed.id, '$[0]')
      ORDER BY CASE changed.kind WHEN '${CHAT_SETTINGS}' THEN 0 WHEN 'message' THEN 2 ${after.join('')}WHEN '${CHAT_STATE}' THEN 4 ELSE 1 END,
        messages.created_at, messages.rowid, changed.rowid
    `).all();
    if (changes.length > 0) this.forgetChanges();
    return changes;
  }

  /** Has the other machines told of this row again, though nothing in it has changed. */
  noteChange(kind: string, id: string): void {
    this.db.query('INSERT OR IGNORE INTO copied_chat_changes (kind, id) VALUES (?, ?)').run(kind, id);
  }

  /** What was written just now came from another machine, so it is no change of this one. */
  forgetChanges(): void {
    this.db.exec('DELETE FROM copied_chat_changes');
  }

  /**
   * The messages it shows, when it has a marked place: those of its other branches stand beside them. Without one it shows
   * all of them, in the order of their times.
   */
  shownIds(): ReadonlySet<string> | undefined {
    const shown = this.db.query<{ id: string }, [string]>(`
      WITH RECURSIVE chain(id, parent_id) AS (
        SELECT messages.id, messages.parent_id FROM sessions JOIN messages ON messages.id = sessions.active_leaf_id AND messages.session_id = sessions.id WHERE sessions.id = ?1
        UNION SELECT messages.id, messages.parent_id FROM chain JOIN messages ON messages.id = chain.parent_id AND messages.session_id = ?1
      ) SELECT id FROM chain
    `).all(this.sessionId);
    const isBeforeFirst = shown.length === 0
      && this.db.query('SELECT 1 FROM sessions WHERE id = ? AND active_leaf_id = ?').get(this.sessionId, BEFORE_FIRST_MESSAGE) !== null;
    return shown.length > 0 || isBeforeFirst ? new Set(shown.map(({ id }) => id)) : undefined;
  }

  /** Which of these messages it has, and when its last one was written. */
  whichOf(ids: readonly string[]): { readonly known: ReadonlySet<string>; readonly lastAt: number } {
    const known = this.db.query<{ id: string }, [string, string]>('SELECT id FROM messages WHERE session_id = ? AND id IN (SELECT value FROM json_each(?))')
      .all(this.sessionId, JSON.stringify(ids));
    return { known: new Set(known.map(({ id }) => id)), lastAt: this.lastAt() };
  }

  /** How long the replies are that are being written: the whole of one goes to the other machines each time. */
  lengthInWriting(): number {
    return this.db.query<{ length: number | null }, [string]>(`
      SELECT sum(length(content) + ifnull(length(thinking), 0) + ifnull(length(tools_json), 0) + ifnull(length(parts_json), 0)) AS length
      FROM messages WHERE session_id = ? AND delivery_state = 'streaming'
    `).get(this.sessionId)?.length ?? 0;
  }

  private lastAt(): number {
    return this.db.query<{ at: number | null }, [string]>('SELECT max(created_at) AS at FROM messages WHERE session_id = ?').get(this.sessionId)?.at ?? 0;
  }

  /**
   * These messages were written on another machine while neither knew of the other: from now on they stand among those this
   * chat shows, by their times.
   */
  weaveIn(ids: readonly string[]): void {
    const { db, sessionId } = this;
    const shown = this.shownIds();
    const added = ids.filter((id) => !shown?.has(id));
    if (!shown || added.length === 0) return;
    const rows = db.query<{ id: string; parent_id: string | null; branch_id: string | null }, [string, string]>(`
      SELECT id, parent_id, branch_id FROM messages WHERE session_id = ? AND id IN (SELECT value FROM json_each(?)) ORDER BY created_at, rowid
    `).all(sessionId, JSON.stringify([...shown, ...added]));
    const place = db.query('UPDATE messages SET parent_id = ?, branch_id = ? WHERE id = ?');
    const branchId = shown.size === 0 ? randomUUID() : rows.findLast(({ id }) => shown.has(id))?.branch_id ?? null;
    rows.forEach(({ id, parent_id: parentId, branch_id: ownBranch }, at) => {
      const before = rows[at - 1]?.id ?? (shown.has(id) ? parentId : null);
      const isAdded = !shown.has(id);
      if (before !== parentId || (isAdded && ownBranch !== branchId)) place.run(before, isAdded ? branchId : ownBranch, id);
    });
    db.query('UPDATE sessions SET active_leaf_id = ? WHERE id = ?').run(rows.at(-1)!.id, sessionId);
  }

  /** These messages leave the chat. What stood below one of them stands below the one above it. */
  takeOut(ids: readonly string[]): void {
    const { db, sessionId } = this;
    const above = db.query<{ parent_id: string | null }, [string, string]>('SELECT parent_id FROM messages WHERE session_id = ? AND id = ?');
    for (const id of ids) {
      const row = above.get(sessionId, id);
      if (!row) continue;
      db.query('UPDATE messages SET parent_id = ? WHERE session_id = ? AND parent_id = ?').run(row.parent_id, sessionId, id);
      db.query('UPDATE sessions SET active_leaf_id = ? WHERE id = ? AND active_leaf_id = ?').run(row.parent_id, sessionId, id);
      db.query('DELETE FROM messages WHERE session_id = ? AND id = ?').run(sessionId, id);
    }
  }

  /**
   * What is new in the chat comes after what is there. Its messages stand in the order of their times on all machines, and
   * the clocks of two machines are never quite the same.
   */
  inOrder(entries: readonly CommitEntry[], now: number): readonly CommitEntry[] {
    if (!entries.some(({ event }) => this.placesSomething(event))) return entries;
    let last = this.lastAt();
    // They say when it was by the clock of this computer, which somebody may have set just now.
    const by = this.now() - now;
    const next = (at: number): number => {
      last = Math.max(at + by, last + 1);
      return last;
    };
    return entries.map((entry): CommitEntry => {
      const { event } = entry;
      if (!this.placesSomething(event)) return entry;
      switch (event.type) {
        case 'turn.started': return this.timeOfMessage(event.assistantMessageId) === undefined ? { ...entry, at: next(entry.at ?? now) } : entry;
        case 'message.moved': return this.timeOfMessage(event.messageId) === event.at ? entry : { ...entry, event: { ...event, at: next(event.at) } };
        case 'message.upserted': {
          const { message } = event;
          if (this.timeOfMessage(message.id) !== undefined) return entry;
          const createdAt = next(message.createdAt);
          return { ...entry, event: { ...event, message: { ...message, createdAt, updatedAt: Math.max(createdAt, message.updatedAt + by) } } };
        }
        case 'session.noted': {
          const { note } = event;
          return this.isThere('note', copiedId(note.id)) ? entry : { ...entry, event: { ...event, note: { ...note, createdAt: note.createdAt + by } } };
        }
      }
    });
  }

  private placesSomething(event: SessionEvent): event is Extract<SessionEvent, { type: 'turn.started' | 'message.moved' | 'message.upserted' | 'session.noted' }> {
    switch (event.type) {
      case 'turn.started':
      case 'message.moved': return event.sessionId === this.sessionId;
      // These two are put where they belong.
      case 'message.upserted': return event.message.sessionId === this.sessionId && !event.message.isFromElsewhere && !event.message.isSummary;
      case 'session.noted': return event.note.sessionId === this.sessionId;
      default: return false;
    }
  }

  private timeOfMessage(id: string): number | undefined {
    return this.db.query<{ at: number }, [string]>('SELECT created_at AS at FROM messages WHERE id = ?').get(id)?.at;
  }

  /** What time it is in this chat, instead of what the clock of this computer says at that very moment. */
  goBy(now: () => number): void {
    this.now = now;
  }

  /**
   * The clock of this computer is set, and so much further ahead now of the time that all machines go by: the times in this
   * chat go along. `moveOf` says by how much one of them was wrong besides, where that can be.
   */
  moveTimes(by: number, moveOf?: (kind: string, id: string, at: number) => number): void {
    for (const [kind, { name, keys }] of this.tables) {
      const times = [...this.columnsOf(name).keys()].filter(isTime);
      if (times.length === 0) continue;
      if (moveOf) {
        const rows = this.db.query<Record<string, string | number | null>, [string]>(
          `SELECT rowid AS row_id, ${[...keys, ...times].join(', ')} FROM ${name} WHERE session_id = ?`,
        ).all(this.sessionId);
        const move = this.db.query(`UPDATE ${name} SET ${times.map((time) => `${time} = ?`).join(', ')} WHERE rowid = ?`);
        for (const row of rows) {
          const id = JSON.stringify(keys.map((key) => row[key]));
          const moved = times.map((time) => movedBy(row[time] ?? null, (at) => moveOf(kind, id, at)));
          if (moved.some((at, i) => at !== row[times[i]!])) move.run(...moved, row['row_id']!);
        }
      }
      if (by !== 0) this.moveAll(name, times, 'session_id', by);
    }
    if (by !== 0) this.moveAll('sessions', ['created_at', 'updated_at'], 'id', by);
  }

  private moveAll(table: string, times: readonly string[], whose: string, by: number): void {
    this.db.query(`UPDATE ${table} SET ${times.map((time) => `${time} = CASE WHEN ${time} > 0 THEN ${time} + ?1 ELSE ${time} END`).join(', ')} WHERE ${whose} = ?2`)
      .run(by, this.sessionId);
  }

  /** A row of a machine whose clock is so far behind this one, as it is here. */
  withTimes(value: CopiedRow, by: number): CopiedRow {
    if (by === 0) return value;
    const row: Record<string, Cell> = { ...value.row };
    for (const [column, cell] of Object.entries(row)) {
      if (isTime(column) && typeof cell === 'number') row[column] = movedBy(cell, () => by);
      else if (column === 'tools_json' && typeof cell === 'string') row[column] = toolsWithTimes(cell, by);
    }
    return { ...value, row };
  }

  isThere(kind: string, id: string): boolean {
    if (OF_SESSION[kind]) return this.db.query('SELECT 1 FROM sessions WHERE id = ?').get(this.sessionId) !== null;
    const { name, keys } = this.tableOf(kind);
    return this.db.query<unknown, SQLQueryBindings[]>(
      `SELECT 1 FROM ${name} WHERE session_id = ?${keys.map((key) => ` AND ${key} = ?`).join('')}`,
    ).get(this.sessionId, ...this.keysOf(id)) !== null;
  }

  /** Undefined when it isn't there. */
  read(kind: string, id: string): CopiedRow | undefined {
    const ofSession = OF_SESSION[kind];
    if (ofSession) {
      const session = this.db.query<Record<string, unknown>, [string]>(`SELECT ${ofSession.join(', ')} FROM sessions WHERE id = ?`).get(this.sessionId);
      return session ? { row: this.asCells(session) } : undefined;
    }
    const { name, keys, pieces, own = [] } = this.tableOf(kind);
    const values = this.keysOf(id);
    const found = this.db.query<Record<string, unknown>, SQLQueryBindings[]>(
      `SELECT * FROM ${name} WHERE session_id = ?${keys.map((key) => ` AND ${key} = ?`).join('')}`,
    ).get(this.sessionId, ...values);
    if (!found) return undefined;
    for (const column of own) delete found[column];
    if (!pieces) return { row: this.asCells(found) };
    return {
      row: this.asCells(found),
      pieces: this.db.query<Record<string, unknown>, SQLQueryBindings[]>(
        `SELECT * FROM ${pieces.name} WHERE ${this.wherePieces(pieces)} ORDER BY seq`,
      ).all(...(pieces.hasSession ? [this.sessionId] : []), ...values).map((piece) => this.asCells(piece)),
    };
  }

  /** Puts in the row another machine has, or takes it away when `value` is undefined. */
  write(kind: string, id: string, value: unknown): void {
    const ofSession = OF_SESSION[kind];
    if (ofSession) {
      if (!isCopiedRow(value)) return;
      const { row } = value;
      const columns = ofSession.filter((column) => row[column] !== undefined);
      this.db.query(`UPDATE sessions SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`)
        .run(...columns.map((column) => this.asBinding(row[column] ?? null)), this.sessionId);
      return;
    }
    const { name, keys, pieces, own } = this.tableOf(kind);
    const values = this.keysOf(id);
    if (pieces) {
      this.db.query(`DELETE FROM ${pieces.name} WHERE ${this.wherePieces(pieces)}`).run(...(pieces.hasSession ? [this.sessionId] : []), ...values);
    }
    if (value === undefined) {
      this.db.query(`DELETE FROM ${name} WHERE session_id = ?${keys.map((key) => ` AND ${key} = ?`).join('')}`).run(this.sessionId, ...values);
      return;
    }
    if (!isCopiedRow(value)) throw new Error('This is no row of a chat.');
    // The variables themselves are in a Python program there.
    this.put(name, kind === 'memory' && values[0] === 'python' ? { ...value.row, value: 'moved' } : value.row, true, own && keys);
    if (pieces) for (const piece of value.pieces ?? []) this.put(pieces.name, piece, pieces.hasSession);
    if (kind === 'message') this.orderSameTime(id);
  }

  /**
   * Two machines that didn't see each other can have written a message in the same millisecond. Such messages stand in the
   * order of their ids on all machines, each after the one it follows, and not in the order they came in, which is that of
   * their numbers.
   */
  private orderSameTime(id: string): void {
    const { db, sessionId } = this;
    const stored = db.query<{ id: string; parent_id: string | null }, SQLQueryBindings[]>(`
      SELECT id, parent_id FROM messages WHERE session_id = ?1 AND created_at = (SELECT created_at FROM messages WHERE id = ?2) ORDER BY rowid
    `).all(sessionId, ...this.keysOf(id));
    if (stored.length < 2) return;
    const left = stored.toSorted((a, b) => (a.id < b.id ? -1 : 1));
    const inOrder: string[] = [];
    while (left.length > 0) {
      const next = left.findIndex((message) => !left.some((other) => other.id === message.parent_id));
      inOrder.push(...left.splice(Math.max(next, 0), 1).map((message) => message.id));
    }
    if (stored.every((message, at) => message.id === inOrder[at])) return;
    for (const one of inOrder) {
      const row = db.query<Record<string, SQLQueryBindings>, [string]>('SELECT * FROM messages WHERE id = ?').get(one);
      if (!row) continue;
      const columns = Object.keys(row);
      // Stored anew it gets the next number, also in the search.
      db.query('DELETE FROM messages WHERE id = ?').run(one);
      db.query(`INSERT INTO messages (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...Object.values(row));
    }
  }

  /** `keys` when the primary key is one that each machine counts for itself. */
  private put(table: string, given: Readonly<Record<string, Cell>>, hasSession: boolean, keys?: readonly string[]): void {
    const known = this.columnsOf(table);
    // The other machine can have another version, with a column more.
    const cells = Object.entries(given).filter(([column]) => known.has(column) && column !== 'session_id');
    const columns = [...(hasSession ? ['session_id'] : []), ...cells.map(([column]) => column)];
    const primary = keys ?? [...known].filter(([, place]) => place > 0).map(([column]) => column);
    const changed = columns.filter((column) => !primary.includes(column));
    this.db.query(`
      INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})
      ON CONFLICT (${primary.join(', ')}) DO ${changed.length > 0 ? `UPDATE SET ${changed.map((column) => `${column} = excluded.${column}`).join(', ')}` : 'NOTHING'}
    `).run(...(hasSession ? [this.sessionId] : []), ...cells.map(([, cell]) => this.asBinding(cell)));
  }

  /** The columns of a table, each with its place in the primary key, or 0. */
  private columnsOf(table: string): ReadonlyMap<string, number> {
    const known = this.columns.get(table)
      ?? new Map(this.db.query<{ name: string; pk: number }, []>(`PRAGMA table_info(${table})`).all().map(({ name, pk }) => [name, pk]));
    this.columns.set(table, known);
    return known;
  }

  private wherePieces({ keys, hasSession }: NonNullable<CopiedTable['pieces']>): string {
    return [...(hasSession ? ['session_id'] : []), ...keys].map((key) => `${key} = ?`).join(' AND ');
  }

  private tableOf(kind: string): CopiedTable {
    const table = this.tables.get(kind);
    if (!table) throw new Error(`A chat has no "${kind}".`);
    return table;
  }

  private keysOf(id: string): SQLQueryBindings[] {
    const keys: unknown = JSON.parse(id);
    if (!Array.isArray(keys)) throw new Error('This names no row of a chat.');
    return keys as SQLQueryBindings[];
  }
}

/** The id under which a row goes to the other machines. */
export const copiedId = (...keys: readonly (string | number)[]): string => JSON.stringify(keys);
export const keyInCopiedId = (id: string): string => String((JSON.parse(id) as unknown[])[0]);
