/** The usage history on disk: every request once, and how far each file of the programs was read. */
import { Database } from 'bun:sqlite';
import { chmodSync } from 'node:fs';
import { keepTextsWhole, runSchemaMigrations, runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';
import type { UsageEntry } from './entry.ts';

/**
 * Names stand in a table of their own because the same few are in hundreds of thousands of entries.
 * `cost` is what the program wrote; the `cost_...` columns are worked out from the prices.
 * `usage_prices` keeps every price of the list a model has had, so that last month keeps its cost.
 * `first_at` is the oldest entry of a program; what it did since `kept_since` was read before it could delete it.
 * `is_subscription` is NULL while nobody knows whether a subscription paid; `usage_sources` has the last answer.
 */
const V1 = `
  CREATE TABLE usage_names (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
  CREATE TABLE usage_entries (
    program INTEGER NOT NULL,
    key BLOB NOT NULL,
    source INTEGER NOT NULL,
    at INTEGER NOT NULL,
    model INTEGER NOT NULL,
    provider INTEGER NOT NULL,
    conversation INTEGER NOT NULL,
    folder INTEGER NOT NULL,
    speed TEXT NOT NULL,
    is_subscription INTEGER,
    input INTEGER NOT NULL,
    cache_read INTEGER NOT NULL,
    cache_write INTEGER NOT NULL,
    cache_write_long INTEGER NOT NULL,
    output INTEGER NOT NULL,
    thinking INTEGER NOT NULL,
    cost REAL,
    is_priced INTEGER NOT NULL DEFAULT 0,
    cost_input REAL,
    cost_cache_read REAL,
    cost_cache_write REAL,
    cost_output REAL,
    cost_undivided REAL,
    saved REAL,
    speed_extra REAL,
    PRIMARY KEY (program, key)
  ) WITHOUT ROWID;
  CREATE INDEX usage_entries_at ON usage_entries(at);
  CREATE INDEX usage_entries_conversation ON usage_entries(conversation);
  CREATE INDEX usage_entries_to_price ON usage_entries(model, provider) WHERE is_priced = 0;
  CREATE TABLE usage_files (
    program TEXT NOT NULL,
    path TEXT NOT NULL,
    size INTEGER NOT NULL,
    changed_at REAL NOT NULL,
    inode INTEGER NOT NULL,
    reader INTEGER NOT NULL,
    offset INTEGER NOT NULL,
    tail BLOB NOT NULL,
    state TEXT NOT NULL,
    unread_lines INTEGER NOT NULL,
    problem TEXT,
    PRIMARY KEY (program, path)
  ) WITHOUT ROWID;
  CREATE TABLE usage_threads (
    program TEXT NOT NULL,
    id TEXT NOT NULL,
    origin TEXT,
    parent TEXT,
    PRIMARY KEY (program, id)
  ) WITHOUT ROWID;
  CREATE TABLE usage_programs (
    program TEXT PRIMARY KEY,
    first_at INTEGER,
    read_at INTEGER,
    kept_since INTEGER,
    is_unreadable INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID;
  CREATE TABLE usage_sources (
    program TEXT NOT NULL,
    source TEXT NOT NULL,
    is_subscription INTEGER NOT NULL,
    PRIMARY KEY (program, source)
  ) WITHOUT ROWID;
  CREATE TABLE usage_models (id INTEGER PRIMARY KEY);
  CREATE TABLE usage_prices (
    model TEXT NOT NULL,
    since INTEGER NOT NULL,
    price TEXT NOT NULL,
    PRIMARY KEY (model, since)
  ) WITHOUT ROWID;
  CREATE TABLE usage_own_prices (model TEXT PRIMARY KEY, price TEXT NOT NULL) WITHOUT ROWID;
`;

export const USAGE_HISTORY_MIGRATIONS_NAMESPACE = 'usage-history';
export const USAGE_HISTORY_MIGRATIONS: readonly SchemaMigrationSpec[] = [
  { version: 1, name: 'usage_history_v1', checksumSource: V1, up: (db) => { runStatements(db, V1); } },
];

/** Opens the database, made anew or brought up to date. */
export function openUsageDatabase(path: string): Database {
  const db = keepTextsWhole(new Database(path, { create: true }));
  if (path !== ':memory:') chmodSync(path, 0o600);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA busy_timeout = 5000');
  runSchemaMigrations(db, USAGE_HISTORY_MIGRATIONS_NAMESPACE, USAGE_HISTORY_MIGRATIONS);
  return db;
}

/** `unknownForm`: it can be opened, but what it holds is not laid out in a way GoodVibes knows. */
export type FileProblem = 'unreadable' | 'unknownForm';

export interface FileProgress {
  readonly size: number;
  readonly changedAt: number;
  readonly inode: number;
  /** The version of the reader; another one begins again. */
  readonly reader: number;
  readonly offset: number;
  /** The last bytes before `offset`. */
  readonly tail: Uint8Array;
  /** What the reader has to remember to go on, as JSON. */
  readonly state: string;
  readonly unreadLines: number;
  readonly problem?: FileProblem | undefined;
}

export interface ThreadLinks {
  /** The conversation this one was branched off. */
  readonly origin?: string | undefined;
  /** The conversation this one helps. */
  readonly parent?: string | undefined;
}

/** Whose entries are being added. */
export interface EntryOwner {
  readonly program: string;
  /** Empty for what GoodVibes noted itself. */
  readonly source: string;
  /** Added by the user for a program with records of its own, about which that says nothing. */
  readonly isByHand?: boolean | undefined;
  /** Whether a subscription pays; missing while that is not known. */
  readonly isSubscription?: boolean | undefined;
}

export interface UnreadRecords {
  readonly unknownFiles: number;
  readonly unreadableFiles: number;
  readonly lines: number;
}

export interface KnownProgram {
  readonly firstAt: number | undefined;
  readonly readAt: number | undefined;
  readonly keptSince: number | undefined;
  readonly isUnreadable: boolean;
}

interface ProgramRow {
  readonly first_at: number | null;
  readonly read_at: number | null;
  readonly kept_since: number | null;
  readonly is_unreadable: number;
}

interface FileRow {
  readonly path: string;
  readonly size: number;
  readonly changed_at: number;
  readonly inode: number;
  readonly reader: number;
  readonly offset: number;
  readonly tail: Uint8Array;
  readonly state: string;
  readonly unread_lines: number;
  readonly problem: FileProblem | null;
}

const KEY_BYTES = 12;
const MAX_CHAIN = 100;

function hashed(key: string): Uint8Array {
  return new Bun.CryptoHasher('sha1').update(key).digest().subarray(0, KEY_BYTES);
}

const COUNTS = ['input', 'cache_read', 'cache_write', 'cache_write_long', 'output', 'thinking'] as const;
/** What the oldest copy of a request decides. */
const FROM_FIRST_COPY = ['source', 'model', 'provider', 'conversation', 'folder', 'speed', 'is_subscription'] as const;

/** Copies are counted once: the largest number of each kind, the rest from the oldest copy. */
const ADD_ENTRY = `
  INSERT INTO usage_entries
    (program, key, source, at, model, provider, conversation, folder, speed, is_subscription, ${COUNTS.join(', ')}, cost)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (program, key) DO UPDATE SET
    at = min(at, excluded.at),
    ${FROM_FIRST_COPY.map((name) => `${name} = iif(excluded.at < at, excluded.${name}, ${name})`).join(', ')},
    ${COUNTS.map((name) => `${name} = max(${name}, excluded.${name})`).join(', ')},
    cost = coalesce(max(cost, excluded.cost), cost, excluded.cost),
    is_priced = 0
  WHERE excluded.at < at OR excluded.cost IS NOT NULL AND (cost IS NULL OR excluded.cost > cost)
    OR ${COUNTS.map((name) => `excluded.${name} > ${name}`).join(' OR ')}
`;

export class UsageStore {
  readonly db: Database;
  /** Grows with every change of an entry. */
  revision = 0;
  private readonly names = new Map<string, number>();
  private readonly models = new Set<number>();

  constructor(path: string) {
    this.db = openUsageDatabase(path);
  }

  close(): void {
    this.db.close();
  }

  nameId(name: string): number {
    const known = this.names.get(name);
    if (known !== undefined) return known;
    this.db.query('INSERT OR IGNORE INTO usage_names (name) VALUES (?)').run(name);
    const { id } = this.db.query<{ id: number }, [string]>('SELECT id FROM usage_names WHERE name = ?').get(name)!;
    this.names.set(name, id);
    return id;
  }

  /** The names of ids, for putting an answer together. */
  nameOf(id: number): string {
    return this.db.query<{ name: string }, [number]>('SELECT name FROM usage_names WHERE id = ?').get(id)?.name ?? '';
  }

  /** Adds what was found, together with how far the file was read, so that neither is ever kept without the other. */
  save(owner: EntryOwner, entries: readonly UsageEntry[], file?: { readonly path: string; readonly progress: FileProgress }): void {
    const add = this.db.query(ADD_ENTRY);
    let changes = 0;
    let firstAt = Number.POSITIVE_INFINITY;
    try {
      this.db.transaction(() => {
        const program = this.nameId(owner.program);
        const source = this.nameId(owner.source);
        for (const entry of entries) {
          firstAt = Math.min(firstAt, Math.round(entry.at));
          const model = this.nameId(entry.model);
          if (!this.models.has(model)) {
            this.db.query('INSERT OR IGNORE INTO usage_models (id) VALUES (?)').run(model);
            this.models.add(model);
          }
          changes += add.run(
            program, hashed(entry.key), source, Math.round(entry.at), model, this.nameId(entry.provider ?? ''),
            this.nameId(entry.conversation), this.nameId(entry.folder ?? ''), entry.speed, entry.isSubscription ?? owner.isSubscription ?? null,
            entry.input, entry.cacheRead, entry.cacheWrite, entry.cacheWriteLong, entry.output, entry.thinking, entry.cost ?? null,
          ).changes;
        }
        if (entries.length > 0 && !owner.isByHand) {
          this.db.query(`
            INSERT INTO usage_programs (program, first_at) VALUES (?, ?)
            ON CONFLICT (program) DO UPDATE SET first_at = min(coalesce(first_at, excluded.first_at), excluded.first_at)
          `).run(owner.program, firstAt);
        }
        if (file) this.saveFile(owner.program, file.path, file.progress);
      })();
    } catch (err) {
      // The names it added are not on disk either.
      this.names.clear();
      this.models.clear();
      throw err;
    }
    if (changes > 0) this.revision += 1;
  }

  /** Whether a subscription pays for what is in a folder: as it is known now, else as it was known last. */
  subscriptionOf(program: string, source: string, known: boolean | undefined): boolean | undefined {
    const last = this.db.query<{ is: number }, [string, string]>('SELECT is_subscription AS "is" FROM usage_sources WHERE program = ? AND source = ?')
      .get(program, source);
    const before = last === null ? undefined : last.is === 1;
    if (known === undefined || known === before) return before;
    this.db.transaction(() => {
      this.db.query('INSERT OR REPLACE INTO usage_sources (program, source, is_subscription) VALUES (?, ?, ?)').run(program, source, known);
      this.db.query('UPDATE usage_entries SET is_subscription = ? WHERE program = ? AND source = ? AND is_subscription IS NULL')
        .run(known, this.nameId(program), this.nameId(source));
    })();
    this.revision += 1;
    return known;
  }

  /** Every model with a name there is an entry of. */
  modelNames(): ReadonlyArray<{ readonly id: number; readonly name: string }> {
    return this.db.query<{ id: number; name: string }, []>(
      "SELECT usage_names.id, name FROM usage_models JOIN usage_names ON usage_names.id = usage_models.id WHERE name <> '' ORDER BY name",
    ).all();
  }

  hasEntry(program: string, key: string): boolean {
    return this.db.query<{ n: number }, [number, Uint8Array]>('SELECT 1 AS n FROM usage_entries WHERE program = ? AND key = ?')
      .get(this.nameId(program), hashed(key)) !== null;
  }

  files(program: string): ReadonlyMap<string, FileProgress> {
    const rows = this.db.query<FileRow, [string]>('SELECT * FROM usage_files WHERE program = ?').all(program);
    return new Map(rows.map((row) => [row.path, {
      size: row.size,
      changedAt: row.changed_at,
      inode: row.inode,
      reader: row.reader,
      offset: row.offset,
      tail: row.tail,
      state: row.state,
      unreadLines: row.unread_lines,
      ...(row.problem ? { problem: row.problem } : {}),
    }]));
  }

  private saveFile(program: string, path: string, progress: FileProgress): void {
    this.db.query(`
      INSERT OR REPLACE INTO usage_files (program, path, size, changed_at, inode, reader, offset, tail, state, unread_lines, problem)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      program, path, progress.size, progress.changedAt, progress.inode, progress.reader, progress.offset, progress.tail,
      progress.state, progress.unreadLines, progress.problem ?? null,
    );
  }

  /** Files that are gone have nothing more to tell; what was read from them stays. */
  forgetFiles(program: string, paths: readonly string[]): void {
    this.db.transaction(() => {
      for (const path of paths) this.db.query('DELETE FROM usage_files WHERE program = ? AND path = ?').run(program, path);
    })();
  }

  /** What the files that could not be read whole add up to. */
  unreadIn(program: string): UnreadRecords {
    return this.db.query<UnreadRecords, [string]>(`
      SELECT coalesce(sum(problem = 'unknownForm'), 0) AS unknownFiles, coalesce(sum(problem = 'unreadable'), 0) AS unreadableFiles,
        coalesce(sum(unread_lines), 0) AS lines
      FROM usage_files WHERE program = ?
    `).get(program)!;
  }

  programs(): readonly string[] {
    return this.db.query<{ program: string }, []>('SELECT program FROM usage_programs').all().map(({ program }) => program);
  }

  program(program: string): KnownProgram | undefined {
    const row = this.db.query<ProgramRow, [string]>('SELECT * FROM usage_programs WHERE program = ?').get(program);
    return row ? {
      firstAt: row.first_at ?? undefined,
      readAt: row.read_at ?? undefined,
      keptSince: row.kept_since ?? undefined,
      isUnreadable: row.is_unreadable === 1,
    } : undefined;
  }

  /** `oldestFile`: given for a program that deletes its oldest records as time goes on. */
  noteRead(program: string, readAt: number, oldestFile: number | undefined): void {
    const before = this.program(program);
    // Files that came and went between two readings were never seen.
    const isWhole = before?.keptSince !== undefined && before.readAt !== undefined
      && (oldestFile === undefined || oldestFile <= before.readAt);
    const keptSince = isWhole ? before.keptSince : oldestFile;
    this.db.query(`
      INSERT INTO usage_programs (program, read_at, kept_since) VALUES (?, ?, ?)
      ON CONFLICT (program) DO UPDATE SET read_at = excluded.read_at, kept_since = excluded.kept_since, is_unreadable = 0
    `).run(program, readAt, keptSince === undefined ? null : Math.round(keptSince));
  }

  noteUnreadable(program: string): void {
    this.db.query(`
      INSERT INTO usage_programs (program, is_unreadable) VALUES (?, 1) ON CONFLICT (program) DO UPDATE SET is_unreadable = 1
    `).run(program);
  }

  linkThread(program: string, id: string, links: ThreadLinks): void {
    this.db.query('INSERT OR REPLACE INTO usage_threads (program, id, origin, parent) VALUES (?, ?, ?, ?)')
      .run(program, id, links.origin ?? null, links.parent ?? null);
  }

  private links(program: string, id: string): ThreadLinks {
    const row = this.db.query<{ origin: string | null; parent: string | null }, [string, string]>(
      'SELECT origin, parent FROM usage_threads WHERE program = ? AND id = ?',
    ).get(program, id);
    return { origin: row?.origin ?? undefined, parent: row?.parent ?? undefined };
  }

  /** The conversations whose history this one began with, the nearest first. */
  ancestors(program: string, id: string): readonly string[] {
    const found: string[] = [];
    for (let at: string | undefined = id; at !== undefined && found.length < MAX_CHAIN;) {
      const { origin, parent } = this.links(program, at);
      at = origin ?? parent;
      if (at === undefined || at === id || found.includes(at)) break;
      found.push(at);
    }
    return found;
  }

  /** The conversation the user holds, for one that only helps it. */
  helpedConversation(program: string, id: string): string {
    const seen = new Set<string>();
    let at = id;
    for (;;) {
      seen.add(at);
      const { parent } = this.links(program, at);
      if (parent === undefined || seen.has(parent)) return at;
      at = parent;
    }
  }
}
