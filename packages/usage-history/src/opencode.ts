/**
 * OpenCode: databases, one for each of its channels, and in older versions a file for each message.
 * Version 1 has its messages in the table `message`, version 2 in `session_message`.
 */
import { Database } from 'bun:sqlite';
import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { inBackground } from '@goodvibes/sandbox/worker-thread-state';
import { count, fields, hasTokens, text, time, type Fields, type UsageEntry } from './entry.ts';
import { isMissing, recordFile, type RecordFile } from './record-files.ts';
import { progressOf, type RecordReader, type SaveProgress } from './readers.ts';
import type { FileProgress, UsageStore } from './store.ts';

const PROGRAM = 'opencode';
const VERSION = 1;
const DATABASE = /^opencode(?:-.+)?\.db$/u;
const MESSAGE_FOLDER = join('storage', 'message');
const WAIT_MS = 100;

const OWN_SERVICES = new Set(['opencode', 'opencode-go']);

/** OpenCode writes 0 for everything a subscription pays. Only its own free models cost nothing. */
function paidFor(cost: unknown, provider: string | undefined, model: string): Pick<UsageEntry, 'cost' | 'isSubscription'> {
  if (typeof cost !== 'number' || cost < 0) return {};
  const isFree = provider !== undefined && OWN_SERVICES.has(provider) && model.endsWith('-free');
  return cost > 0 || isFree ? { cost, isSubscription: false } : { isSubscription: true };
}

interface Message {
  readonly id: string;
  readonly conversation: string;
  readonly createdAt: unknown;
  readonly data: Fields;
  readonly folder: string | undefined;
}

function entryOf({ id, conversation, createdAt, data, folder }: Message): UsageEntry | undefined {
  const tokens = fields(data['tokens']);
  if (!tokens) return undefined;
  const named = fields(data['model']);
  const model = text(data['modelID']) ?? text(named?.['modelID']) ?? text(named?.['id']);
  const provider = text(data['providerID']) ?? text(named?.['providerID']);
  const at = time(fields(data['time'])?.['created']) ?? time(createdAt);
  if (!model || at === undefined) throw new Error('A message without a model or a time');
  const cache = fields(tokens['cache']);
  const thinking = count(tokens['reasoning']);
  const path = fields(data['path']);
  const entry: UsageEntry = {
    key: id,
    at,
    model,
    provider,
    conversation,
    folder: text(path?.['root']) === '/' ? text(path?.['cwd']) : text(path?.['root']) ?? text(path?.['cwd']) ?? folder,
    input: count(tokens['input']),
    cacheRead: count(cache?.['read']),
    cacheWrite: count(cache?.['write']),
    cacheWriteLong: 0,
    output: count(tokens['output']) + thinking,
    thinking,
    ...paidFor(data['cost'], provider, model),
    speed: 'standard',
  };
  return hasTokens(entry) ? entry : undefined;
}

type Row = Readonly<Record<string, unknown>>;

function columns(db: Database, table: string): ReadonlySet<string> {
  return new Set(db.query<{ name: string }, [string]>('SELECT name FROM pragma_table_info(?)').all(table).map(({ name }) => name));
}

/** The columns of a table that are there, and `NULL` for the others. */
function select(known: ReadonlySet<string>, wanted: readonly string[]): string {
  return wanted.map((name) => (known.has(name) ? name : `NULL AS ${name}`)).join(', ');
}

/** Notes which conversations are helpers of which, and answers the folder of each. */
function readSessions(db: Database, table: string, store: UsageStore): ReadonlyMap<string, string> {
  const known = columns(db, table);
  const folders = new Map<string, string>();
  if (!known.has('id')) return folders;
  for (const row of db.query<Row, []>(`SELECT id, ${select(known, ['parent_id', 'directory'])} FROM ${table}`).iterate()) {
    const id = text(row['id']);
    const parent = text(row['parent_id']);
    const folder = text(row['directory']);
    if (id && parent) store.linkThread(PROGRAM, id, { parent });
    if (id && folder) folders.set(id, folder);
  }
  return folders;
}

interface Newest {
  readonly message: number;
  readonly session_message: number;
}

const NOTHING_READ: Newest = { message: 0, session_message: 0 };

/** So many rows are read at a time; then others may have the thread. */
const ROWS_AT_ONCE = 2_000;

class OpenCodeDatabase {
  unreadRows = 0;
  private folders: ReadonlyMap<string, string> = new Map();

  constructor(
    private readonly db: Database,
    private readonly store: UsageStore,
    private readonly saveFound: (entries: readonly UsageEntry[]) => void,
  ) {}

  /** Reads the rows of a table that changed since `since`, and answers the time of the newest one. */
  private async readRows(
    table: keyof Newest,
    known: ReadonlySet<string>,
    since: number,
    keyOf: (row: Row, data: Fields) => string,
  ): Promise<number> {
    let newest = since;
    let entries: UsageEntry[] = [];
    let read = 0;
    const changed = known.has('time_updated') ? `WHERE time_updated >= ${since}` : '';
    const rows = this.db.query<Row, []>(
      `SELECT id, session_id, data, ${select(known, ['time_created', 'time_updated', 'type'])} FROM ${table} ${changed}`,
    );
    for (const row of rows.iterate()) {
      read += 1;
      if (read % ROWS_AT_ONCE === 0) {
        this.saveFound(entries);
        entries = [];
        await new Promise<void>((resolve) => { setImmediate(resolve); });
      }
      if (typeof row['time_updated'] === 'number') newest = Math.max(newest, row['time_updated']);
      try {
        const data = fields(JSON.parse(String(row['data'])));
        const kind = row['type'] ?? data?.['role'];
        if (!data || (kind !== 'assistant' && kind !== 'compaction')) continue;
        const session = String(row['session_id']);
        const entry = entryOf({
          id: keyOf(row, data),
          conversation: this.store.helpedConversation(PROGRAM, session),
          createdAt: row['time_created'],
          data,
          folder: this.folders.get(session),
        });
        if (entry) entries.push(entry);
      } catch {
        // The newest rows of the last time come again.
        if (row['time_updated'] !== since) this.unreadRows += 1;
      }
    }
    this.saveFound(entries);
    return newest;
  }

  async read(since: Newest): Promise<Newest | undefined> {
    const first = columns(this.db, 'message');
    const second = columns(this.db, 'session_message');
    const isKnown = (table: ReadonlySet<string>): boolean => ['id', 'session_id', 'data'].every((name) => table.has(name));
    if (!isKnown(first) && !isKnown(second)) return undefined;
    let { message, session_message } = since;
    if (isKnown(first)) {
      this.folders = readSessions(this.db, 'session', this.store);
      message = await this.readRows('message', first, message, (row) => String(row['id']));
    }
    if (isKnown(second)) {
      this.folders = readSessions(this.db, 'session_v2', this.store);
      const origins = new OpenCodeBranches(this.db, second);
      session_message = await this.readRows('session_message', second, session_message, (row, data) => origins.idOf(row, data));
    }
    return { message, session_message };
  }
}

function signature(createdAt: unknown, data: Fields): string {
  return JSON.stringify([fields(data['time'])?.['created'] ?? createdAt, data['tokens']]);
}

/** A branched conversation of version 2 begins with copies under new ids. This finds the ids they had. */
class OpenCodeBranches {
  /** For each branch the id of the message a signature had where it came from. */
  private readonly originals = new Map<string, ReadonlyMap<string, string>>();
  private readonly canBranch: boolean;

  constructor(private readonly db: Database, private readonly messageColumns: ReadonlySet<string>) {
    const known = columns(db, 'session_v2');
    this.canBranch = known.has('fork_session_id') && messageColumns.has('seq');
  }

  idOf(row: Row, data: Fields): string {
    const id = String(row['id']);
    return this.canBranch ? this.originalsOf(String(row['session_id'])).get(signature(row['time_created'], data)) ?? id : id;
  }

  private originalsOf(session: string): ReadonlyMap<string, string> {
    const known = this.originals.get(session);
    if (known) return known;
    const found = new Map<string, string>();
    // Also ends a branch that would lead back to itself.
    this.originals.set(session, found);
    const branch = this.db.query<{ origin: string | null; boundary: string | null }, [string]>(
      'SELECT fork_session_id AS origin, fork_boundary AS boundary FROM session_v2 WHERE id = ?',
    ).get(session);
    if (!branch?.origin) return found;
    const boundary = fields(JSON.parse(branch.boundary ?? '{}'));
    const until = this.db.query<{ seq: number }, [string]>('SELECT seq FROM session_message WHERE id = ?')
      .get(text(boundary?.['messageID']) ?? '')?.seq ?? Number.MAX_SAFE_INTEGER;
    const last = boundary?.['type'] === 'before' ? until - 1 : until;
    const before = this.originalsOf(branch.origin);
    const rows = this.db.query<Row, [string, number]>(
      `SELECT id, data, ${select(this.messageColumns, ['time_created'])} FROM session_message WHERE session_id = ? AND seq <= ?`,
    );
    for (const row of rows.iterate(branch.origin, last)) {
      const mark = signature(row['time_created'], fields(JSON.parse(String(row['data']))) ?? {});
      found.set(mark, before.get(mark) ?? String(row['id']));
    }
    return found;
  }
}

async function readDatabase(file: RecordFile, known: FileProgress | undefined, store: UsageStore, save: SaveProgress): Promise<void> {
  const isSame = known !== undefined && known.reader === VERSION && known.inode === file.inode && known.state !== '';
  const { state, unreadLines } = isSame ? known : { state: JSON.stringify(NOTHING_READ), unreadLines: 0 };
  const db = new Database(file.path, { readonly: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${WAIT_MS}`);
    // Without the size of the file the reading counts as unfinished until all rows were seen.
    const reading = new OpenCodeDatabase(db, store, (entries) => save(entries, progressOf(file, VERSION, { size: -1, state, unreadLines })));
    const newest = await reading.read(JSON.parse(state) as Newest);
    save([], progressOf(file, VERSION, newest
      ? { state: JSON.stringify(newest), unreadLines: unreadLines + reading.unreadRows }
      : { problem: 'unknownForm' }));
  } finally {
    db.close();
  }
}

/** One folder for each conversation, with a file for each of its messages. */
async function readMessageFolder(file: RecordFile, store: UsageStore, save: SaveProgress): Promise<void> {
  const entries: UsageEntry[] = [];
  let unreadLines = 0;
  for (const name of await inBackground(() => readdir(file.path))) {
    if (!name.endsWith('.json')) continue;
    try {
      const data = fields(JSON.parse(await inBackground(() => readFile(join(file.path, name), 'utf8'))));
      if (data?.['role'] !== 'assistant') continue;
      const entry = entryOf({
        id: text(data['id']) ?? basename(name, '.json'),
        conversation: store.helpedConversation(PROGRAM, text(data['sessionID']) ?? basename(file.path)),
        createdAt: undefined,
        data,
        folder: undefined,
      });
      if (entry) entries.push(entry);
    } catch {
      unreadLines += 1;
    }
  }
  save(entries, progressOf(file, VERSION, { unreadLines }));
}

async function namesIn(folder: string): Promise<readonly string[]> {
  try {
    return await inBackground(() => readdir(folder));
  } catch (err) {
    if (isMissing(err)) return [];
    throw err;
  }
}

/** A database with what is still in SQLite's own file beside it. `look`: see `recordFile`. */
export async function databaseFile(path: string, look?: Parameters<typeof recordFile>[1]): Promise<RecordFile | undefined> {
  const [file, log] = await Promise.all([recordFile(path, look), recordFile(`${path}-wal`, look)]);
  return file && { ...file, size: file.size + (log?.size ?? 0), changedAt: Math.max(file.changedAt, log?.changedAt ?? 0) };
}

export const openCodeRecords: RecordReader = {
  version: VERSION,
  files: async (root) => {
    const databases = (await namesIn(root)).filter((name) => DATABASE.test(name)).map((name) => databaseFile(join(root, name)));
    const messages = join(root, MESSAGE_FOLDER);
    const folders = (await namesIn(messages)).map((name) => recordFile(join(messages, name)));
    return (await Promise.all([...databases, ...folders])).filter((file) => file !== undefined);
  },
  read: async (file, known, store, save) => {
    if (DATABASE.test(basename(file.path)) && !dirname(file.path).endsWith(MESSAGE_FOLDER)) await readDatabase(file, known, store, save);
    else await readMessageFolder(file, store, save);
  },
};
