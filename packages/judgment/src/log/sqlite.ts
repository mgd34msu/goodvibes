import type { Database, Statement } from 'bun:sqlite';
import type { JsonValue } from '../port/types.ts';
import { OWNER_ANSWERS, type DecisionEntry, type DecisionId, type DecisionLog, type DecisionNote, type DecisionQuery, type DecisionSummary, type DecisionTruth, type DecisionVolumeEntry, type NewDecisionEntry } from './types.ts';
import { decisionVolumeRow, type DecisionVolumeRow } from './volume-row.ts';
import { COLUMNS, NOTES_TABLE, QUESTIONS_TABLE, TABLE, openLog, openSyncedWriter, rowsOf, type Params } from './sqlite-schema.ts';

/** What reading an entry back needs from its row. */
interface Row {
  readonly id: string;
  readonly entry: string;
  /** The row's questions from the questions table; null on a row that still carries them in `entry`. */
  readonly questions: string | null;
  readonly notes: string;
}

/** An entry as `forget` goes through them. */
interface RecordedRow {
  readonly rowid: number;
  readonly at: string;
  readonly id: string;
  readonly hash: string | null;
  readonly is_marked: 0 | 1;
}

/** So much of `forget` is done at once, in about a millisecond. */
const ENTRIES_OF_A_PIECE = 20;
const PAGES_OF_A_PIECE = 32;
/** `forget` moves this many pages from SQLite's log file to the database before a decision written meanwhile would have to, which is at a thousand. */
const PAGES_IN_LOG_FILE = 250;

/** One row of the payload-free summary read. */
interface SummaryRow {
  readonly id: string;
  readonly status: DecisionEntry['status'];
  readonly requested_model: string | null;
  readonly model: string | null;
}

/** The kinds of note; the ordered note table holds every one. */
type NoteColumn = DecisionNote['kind'];
/** How a note of one kind is written to the notes table and read back. */
interface NoteCodec<N extends DecisionNote> {
  write(note: N): string;
  read(text: string): N;
}
const NOTE_CODECS: { readonly [K in NoteColumn]: NoteCodec<Extract<DecisionNote, { kind: K }>> } = {
  readings: { write: (note) => JSON.stringify(note.readings), read: (text) => ({ kind: 'readings', readings: JSON.parse(text) as JsonValue }) },
  action: { write: (note) => note.action, read: (text) => ({ kind: 'action', action: text }) },
  truth: { write: (note) => JSON.stringify(note.truth), read: (text) => ({ kind: 'truth', truth: JSON.parse(text) as DecisionTruth }) },
};
/** A new row stores its id, the entry without its questions, and their key; SQLite derives the rest, and notes attach later. */
const INSERT_COLUMNS = ['id', 'entry', 'questions_hash'] as const satisfies readonly (keyof typeof COLUMNS)[];
type InsertParams = Readonly<Record<(typeof INSERT_COLUMNS)[number], string>>;
const codecFor = (column: NoteColumn): NoteCodec<DecisionNote> => NOTE_CODECS[column] as NoteCodec<DecisionNote>;

/** An entry split for storage: the row's text without its questions, and the questions with their key. */
interface StoredEntry {
  readonly entry: string;
  readonly questions: string;
  readonly hash: string;
}

/** Splits an entry's questions from the rest of it; equal question sets get equal keys. */
function splitQuestions(entry: NewDecisionEntry): StoredEntry {
  const { questions, ...rest } = entry;
  const text = JSON.stringify(questions ?? null);
  return { entry: JSON.stringify(rest), questions: text, hash: Bun.CryptoHasher.hash('sha256', text, 'hex') };
}

const toParams = (id: DecisionId, stored: StoredEntry): InsertParams => ({ id, entry: stored.entry, questions_hash: stored.hash });

function toEntry(row: Row): DecisionEntry {
  const parsed = JSON.parse(row.entry) as NewDecisionEntry;
  const entry = { ...parsed, ...(row.questions === null ? {} : { questions: JSON.parse(row.questions) as JsonValue }), id: row.id as DecisionId };
  if (entry.status === 'failed') return entry;
  const saved = JSON.parse(row.notes) as { kind: NoteColumn; payload: string }[];
  const notes = saved.map(note => codecFor(note.kind).read(note.payload));
  return { ...entry, notes };
}

/** Every value is bound under its column's name. */
const param = (column: keyof typeof COLUMNS): string => `$${column}`;
const equals = (column: keyof typeof COLUMNS): string => `${column} = ${param(column)}`;
const ID_IS = equals('id');
/** Entry and ID projections must retain exactly the same window semantics. */
const matchingWindow = (conditions: readonly string[]) =>
  `FROM ${TABLE} WHERE ${['TRUE', ...conditions].join(' AND ')} ORDER BY at DESC, id DESC LIMIT $limit`;
/** Every statement the log runs. */
const SQL = {
  insert: `INSERT INTO ${TABLE} (${INSERT_COLUMNS.join(', ')}) VALUES (${INSERT_COLUMNS.map(param).join(', ')})`,
  /** A question set is written once; every later decision asking it names it by its key. */
  insertQuestions: `INSERT OR IGNORE INTO ${QUESTIONS_TABLE} (hash, questions) VALUES ($hash, $questions)`,
  /** A question set no remaining entry names. */
  deleteOrphanQuestions: `DELETE FROM ${QUESTIONS_TABLE} WHERE hash IN (SELECT value FROM json_each($hashes))
    AND NOT EXISTS (SELECT 1 FROM ${TABLE} WHERE questions_hash = ${QUESTIONS_TABLE}.hash)`,
  /** A note attaches only to an answered entry; one statement, so it needs no transaction. */
  append: `INSERT INTO ${NOTES_TABLE} (decision_id, kind, payload)
    SELECT $id, $kind, $payload WHERE EXISTS (SELECT 1 FROM ${TABLE} WHERE ${ID_IS} AND status = 'answered')`,
  /**
   * Many notes in one statement, in the order given; a note whose entry is
   * not answered is left out. Returns the decision of each note written.
   */
  appendMany: `INSERT INTO ${NOTES_TABLE} (decision_id, kind, payload)
    SELECT json_extract(note.value, '$.id'), json_extract(note.value, '$.kind'), json_extract(note.value, '$.payload')
    FROM json_each($notes) AS note
    WHERE EXISTS (SELECT 1 FROM ${TABLE} WHERE id = json_extract(note.value, '$.id') AND status = 'answered')
    ORDER BY note.key
    RETURNING decision_id`,
  /** Oldest first, what follows the given one. Read by the time index, which holds the row's number too. */
  recordedBefore: `SELECT rowid, at, id, questions_hash AS hash,
      EXISTS (SELECT 1 FROM ${NOTES_TABLE} WHERE decision_id = ${TABLE}.id
        AND (kind = 'truth' OR (kind = 'action' AND payload IN ('${OWNER_ANSWERS.approved}', '${OWNER_ANSWERS.denied}')))) AS is_marked
    FROM ${TABLE} WHERE at < $before AND at >= $at AND (at > $at OR rowid > $rowid) ORDER BY at, rowid LIMIT $limit`,
  deleteNotes: `DELETE FROM ${NOTES_TABLE} WHERE decision_id IN (SELECT value FROM json_each($ids))`,
  deleteEntries: `DELETE FROM ${TABLE} WHERE id IN (SELECT value FROM json_each($ids))`,
  /** Looked up by primary key; reads two small fields of the entry, never its questions, answers or notes. */
  summaries: `SELECT id, status, json_extract(entry, '$.requestedModel') AS requested_model, json_extract(entry, '$.model') AS model
    FROM ${TABLE} WHERE id IN (SELECT value FROM json_each($ids))`,
  /** Newest first, up to $limit, meeting every condition given. */
  matching: (conditions: readonly string[]) =>
    `SELECT ${TABLE}.id, ${TABLE}.entry,
       (SELECT questions FROM ${QUESTIONS_TABLE} WHERE hash = ${TABLE}.questions_hash) AS questions,
       (SELECT json_group_array(json_object('kind', kind, 'payload', payload)) FROM
         (SELECT kind, payload FROM ${NOTES_TABLE} WHERE decision_id = ${TABLE}.id ORDER BY seq)) AS notes
     ${matchingWindow(conditions)}`,
  matchingIds: (conditions: readonly string[]) => `SELECT ${TABLE}.id ${matchingWindow(conditions)}`,
  /** Limit the indexed entry window before expanding only its lineage.
   * No question, answer or note payload is returned. */
  volume: (conditions: readonly string[]) => `WITH selected AS (
      SELECT id, at, battery, site,
        json_type(entry, '$.context') AS context_kind,
        json_type(entry, '$.context.battery') AS battery_kind,
        json_type(entry, '$.context.site') AS site_kind,
        json_type(entry, '$.lineage') AS lineage_kind,
        CASE WHEN json_type(entry, '$.lineage') = 'object' THEN json_extract(entry, '$.lineage') END AS lineage
      FROM ${TABLE} WHERE ${['TRUE', ...conditions].join(' AND ')}
      ORDER BY at DESC, id DESC LIMIT $limit
    ) SELECT selected.id, selected.at, selected.battery, selected.site,
      selected.context_kind, selected.battery_kind, selected.site_kind, selected.lineage_kind,
      json_extract(selected.lineage, '$.logicalRequestId') AS logical_id,
      json_type(selected.lineage, '$.logicalRequestId') AS logical_kind,
      json_type(selected.lineage, '$.attempts') AS attempts_kind,
      json_array_length(selected.lineage, '$.attempts') AS attempt_count,
      json_extract(selected.lineage, '$.omittedAttempts') AS omitted_count,
      json_type(selected.lineage, '$.omittedAttempts') AS omitted_kind,
      sum(CASE WHEN attempt.type = 'object'
        THEN CASE WHEN json_type(attempt.value, '$.dispatched') = 'true' THEN 1 ELSE 0 END ELSE 0 END) AS wire_attempts,
      sum(CASE WHEN attempt.type = 'object'
        THEN CASE WHEN json_type(attempt.value, '$.dispatched') IS NULL THEN 1 ELSE 0 END ELSE 0 END) AS unknown_attempts,
      sum(CASE WHEN attempt.key IS NULL THEN 0 WHEN attempt.type <> 'object' THEN 1
        WHEN json_type(attempt.value, '$.dispatched') IS NULL OR json_type(attempt.value, '$.dispatched') IN ('true', 'false') THEN 0
        ELSE 1 END) AS invalid_attempts
    FROM selected LEFT JOIN json_each(selected.lineage, '$.attempts') AS attempt ON TRUE
    GROUP BY selected.id ORDER BY selected.at DESC, selected.id DESC`,
};

const OUTCOME_FILTER =
  `EXISTS (SELECT 1 FROM ${NOTES_TABLE}, json_tree(${NOTES_TABLE}.payload)
    WHERE decision_id = ${TABLE}.id AND kind = 'readings'
      AND json_tree.key = 'outcome' AND json_tree.type = 'text' AND json_tree.atom = $outcome)`;

/** The condition each query filter puts on a row; the filter's value is bound under the filter's own name. */
const FILTERS: Readonly<Record<Exclude<keyof DecisionQuery, 'limit' | 'after'>, string>> = {
  battery: equals('battery'),
  site: equals('site'),
  excludeSite: '(site IS NULL OR site <> $excludeSite)',
  since: 'at >= $since',
  until: 'at < $until',
  outcome: OUTCOME_FILTER,
  status: equals('status'),
  excludeErrorKind: `(status <> 'failed' OR json_extract(entry, '$.error.kind') IS NOT $excludeErrorKind)`,
};

/** The WHERE clauses and parameters for a query. */
function filterFor(query: DecisionQuery): { where: string[]; params: Params } {
  const active = (Object.keys(FILTERS) as (keyof typeof FILTERS)[]).flatMap((name) => {
    const value = query[name];
    return value === undefined ? [] : [{ name, value }];
  });
  const { after } = query;
  return {
    where: [...active.map(({ name }) => FILTERS[name]), ...(after ? [FOLLOWS] : [])],
    params: { ...Object.fromEntries(active.map(({ name, value }) => [name, value])), ...(after ? { afterAt: after.at, afterId: after.id } : {}) },
  };
}

/** Written so that the time index is used. */
const FOLLOWS = 'at <= $afterAt AND (at < $afterAt OR id < $afterId)';

const DEFAULT_QUERY_LIMIT = 1000;
/** A longer part of the record is read page by page (`after`). */
const MAX_QUERY_LIMIT = 100_000;

function validateQueryLimit(raw: number | undefined, context: string): number {
  const limit = raw ?? DEFAULT_QUERY_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_QUERY_LIMIT) {
    throw new RangeError(`${context} requires a positive bounded limit (1..${MAX_QUERY_LIMIT}).`);
  }
  return limit;
}

/** A note waiting for the next batched write, and who hears if it is not written. */
interface PendingNote {
  readonly id: string;
  readonly kind: NoteColumn;
  readonly payload: string;
  readonly onUnrecorded: () => void;
}

/**
 * A decision log in a SQLite file (or `:memory:`), created on first use.
 *
 * Two connections, each with its sync mode set once at open, so no write
 * switches modes:
 * - Synced (FULL): every entry, an entry written with its notes, and a note
 *   attached directly (truth notes: owner corrections, outcomes, calibration
 *   fixtures). A caller acts on the answer an entry records, and contract and
 *   work-ledger proofs read entries back by id later, so an entry is on disk
 *   before `record` returns.
 * - Unsynced (NORMAL): readings and action notes written through
 *   `attachLater`, batched into one statement per turn, and pruning. After a
 *   power loss the newest of these can be missing, never an entry, and the
 *   file is never damaged; the next synced commit also makes them durable.
 */
export class SqliteDecisionLog implements DecisionLog, Disposable {
  readonly #db: Database;
  /** The synced writer; the same connection when the log is in memory. */
  readonly #synced: Database;
  /** The writing statements, prepared once. */
  readonly #insert: Statement;
  readonly #insertQuestions: Statement;
  readonly #append: Statement;
  readonly #appendMany: Statement;
  #pending: PendingNote[] = [];
  #flushQueued = false;
  #closed = false;

  constructor(path: string) {
    this.#db = openLog(path);
    try { this.#synced = openSyncedWriter(path, this.#db); }
    catch (error) { this.#db.close(); throw error; }
    this.#insert = this.#synced.prepare(SQL.insert);
    this.#insertQuestions = this.#synced.prepare(SQL.insertQuestions);
    this.#append = this.#synced.prepare(SQL.append);
    this.#appendMany = this.#db.prepare(SQL.appendMany);
  }

  /**
   * One synced commit per entry, as before version 6: the question set's row (written only the first time
   * that set is asked) and the entry's row go in the same transaction.
   */
  record(entry: NewDecisionEntry): DecisionId {
    const id = Bun.randomUUIDv7() as DecisionId;
    const stored = splitQuestions(entry);
    this.#synced.transaction(() => {
      this.#insertQuestions.run({ hash: stored.hash, questions: stored.questions });
      this.#insert.run(toParams(id, stored));
    }).immediate();
    return id;
  }

  recordWithNotes(entry: NewDecisionEntry, notes: readonly DecisionNote[]): DecisionId {
    const id = Bun.randomUUIDv7() as DecisionId;
    const stored = splitQuestions(entry);
    this.#synced.transaction(() => {
      this.#insertQuestions.run({ hash: stored.hash, questions: stored.questions });
      this.#insert.run(toParams(id, stored));
      for (const note of notes) this.#note(id, note);
    }).immediate();
    return id;
  }

  attach(id: string, note: DecisionNote): void {
    this.flushNotes();
    this.#note(id, note);
  }

  /**
   * Queues a note for the batched write at the end of this turn: one
   * statement for every note queued in the turn, unsynced. Never throws; a
   * note that cannot be written (its entry is not answered, or the write
   * fails) calls `onUnrecorded`. Every read and write of this log writes the
   * queue first, so this log never reads without its own notes.
   */
  attachLater(id: string, note: DecisionNote, onUnrecorded: () => void): void {
    // Truth notes protect entries from retention pruning and record owner
    // ground truth; never defer them to an unsynced microtask batch.
    if (note.kind === 'truth') {
      try { this.attach(id, note); }
      catch { onUnrecorded(); }
      return;
    }
    let payload: string;
    try { payload = codecFor(note.kind).write(note); }
    catch { onUnrecorded(); return; }
    this.#pending.push({ id, kind: note.kind, payload, onUnrecorded });
    if (this.#flushQueued) return;
    this.#flushQueued = true;
    queueMicrotask(() => this.flushNotes());
  }

  /** Writes the queued notes now, in one statement. */
  flushNotes(): void {
    this.#flushQueued = false;
    if (this.#pending.length === 0) return;
    const batch = this.#pending;
    this.#pending = [];
    let written: Set<string>;
    try {
      const rows = this.#appendMany.all({ notes: JSON.stringify(batch.map(({ id, kind, payload }) => ({ id, kind, payload }))) }) as { decision_id: string }[];
      written = new Set(rows.map(row => row.decision_id));
    } catch {
      written = new Set();
    }
    for (const note of batch) {
      if (written.has(note.id)) continue;
      try { note.onUnrecorded(); } catch { /* a listener cannot turn finished work into a failure */ }
    }
  }

  #note(id: string, note: DecisionNote): void {
    const { changes } = this.#append.run({ id, kind: note.kind, payload: codecFor(note.kind).write(note) });
    if (changes !== 1) throw new RangeError(`decision ${id} cannot take a ${note.kind} note`);
  }

  /**
   * Deletes the entries recorded before a time with their notes, oldest first, and gives their space back to the disk.
   * What is marked right or wrong stays: entries with a truth note and those the user answered. Each piece is short and
   * whole by itself, so this can be left after any of them. What was recorded before `from` was gone through earlier.
   * The disk may take its time with a piece, so this belongs in a thread of its own (`forgetDecisions`).
   */
  *forget(before: string, from = ''): Generator<void, void> {
    this.#db.exec(`PRAGMA wal_autocheckpoint = ${PAGES_IN_LOG_FILE};`);
    let last = { at: from, rowid: 0 };
    while (!this.#closed) {
      const rows = this.#forgetSome(before, last);
      if (rows.length === 0) break;
      last = rows.at(-1)!;
      yield;
    }
    const freePages = (): number => rowsOf<{ readonly freelist_count: number }>(this.#db, 'PRAGMA freelist_count')[0]?.freelist_count ?? 0;
    for (let free = Infinity; !this.#closed;) {
      const left = freePages();
      if (left === 0 || left >= free) return;
      free = left;
      this.#db.query(`PRAGMA incremental_vacuum(${PAGES_OF_A_PIECE})`).all();
      yield;
    }
  }

  #forgetSome(before: string, last: { readonly at: string; readonly rowid: number }): readonly RecordedRow[] {
    this.flushNotes();
    return this.#db.transaction(() => {
      const rows = rowsOf<RecordedRow>(this.#db, SQL.recordedBefore, { before, at: last.at, rowid: last.rowid, limit: ENTRIES_OF_A_PIECE });
      const expired = rows.filter((row) => row.is_marked === 0);
      if (expired.length === 0) return rows;
      const ids = JSON.stringify(expired.map((row) => row.id));
      this.#db.query(SQL.deleteNotes).run({ ids });
      this.#db.query(SQL.deleteEntries).run({ ids });
      this.#db.query(SQL.deleteOrphanQuestions).run({ hashes: JSON.stringify([...new Set(expired.map((row) => row.hash))]) });
      return rows;
    }).immediate();
  }

  get(id: string): DecisionEntry | undefined {
    this.flushNotes();
    return this.#entries(SQL.matching([ID_IS]), { id, limit: 1 })[0];
  }

  query(query: DecisionQuery = {}): readonly DecisionEntry[] {
    const limit = validateQueryLimit(query.limit, 'Decision log query');
    this.flushNotes();
    const { where, params } = filterFor(query);
    return this.#entries(SQL.matching(where), { ...params, limit });
  }

  queryIds(query: DecisionQuery = {}): readonly DecisionId[] {
    const limit = validateQueryLimit(query.limit, 'Decision log id query');
    this.flushNotes();
    const { where, params } = filterFor(query);
    return rowsOf<{ readonly id: DecisionId }>(this.#db, SQL.matchingIds(where), { ...params, limit })
      .map(row => row.id);
  }

  /** Native local monitoring never materializes full entries or their notes. */
  queryVolume(query: DecisionQuery = {}): readonly DecisionVolumeEntry[] {
    const limit = validateQueryLimit(query.limit, 'Decision volume query');
    this.flushNotes();
    const { where, params } = filterFor(query);
    return rowsOf<DecisionVolumeRow>(this.#db, SQL.volume(where), { ...params, limit }).map(decisionVolumeRow);
  }

  summaries(ids: readonly string[]): readonly DecisionSummary[] {
    if (ids.length === 0) return [];
    return rowsOf<SummaryRow>(this.#db, SQL.summaries, { ids: JSON.stringify(ids) }).map(row => ({
      id: row.id as DecisionId,
      status: row.status,
      requestedModel: row.requested_model ?? '',
      ...(row.model === null ? {} : { model: row.model }),
    }));
  }

  #entries(sql: string, params: Params): DecisionEntry[] {
    return rowsOf<Row>(this.#db, sql, params).map(toEntry);
  }

  close(): void {
    this[Symbol.dispose]();
  }

  [Symbol.dispose](): void {
    if (this.#closed) return;
    this.#closed = true;
    try { this.flushNotes(); }
    finally {
      if (this.#synced !== this.#db) this.#synced.close();
      this.#db.close();
    }
  }
}
