/**
 * Antigravity: a database for each conversation, whose rows are protobuf messages without a published
 * description. A set of numbers is taken for the tokens of a request only when everything known about such
 * a set holds; otherwise the file is reported as one GoodVibes cannot read.
 */
import { constants, Database } from 'bun:sqlite';
import { lstat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { byteFields, protobufFields, type ProtobufField, type ProtobufValue } from '@goodvibes/driver-core/protobuf';
import { hasTokens, type UsageEntry } from './entry.ts';
import { databaseFile } from './opencode.ts';
import { filesAndLinksBelow } from './record-files.ts';
import { progressOf, type RecordReader } from './readers.ts';

const VERSION = 1;
const WAIT_MS = 100;
const MAX_DEPTH = 10;

/** The numbers of the fields with a request's tokens. */
const FIELD = { model: 1, input: 2, output: 3, cacheWrite: 4, cacheRead: 5, thinking: 9, answer: 10 } as const;
/** Fields that can hold an id of the request. */
const ID_FIELDS = [11, 7, 12];
const ID = /^[\w.:/+=-]{8,200}$/u;
const MODEL_NAME = /^(?:models\/)?((?:gemini|claude|gpt)-[a-z0-9][a-z0-9.-]{1,60})$/u;
/** No request has more tokens than this. */
const MAX_TOKENS = 100_000_000;
const FIRST_SECOND = Date.UTC(2024, 0) / 1000;

interface Request {
  readonly id: string;
  readonly model: number | undefined;
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
  readonly thinking: number;
}

/** What one row says about requests. */
interface Found {
  readonly requests: Request[];
  readonly times: number[];
  readonly models: Set<string>;
}

function textIn(value: ProtobufValue | undefined): string | undefined {
  if (value === undefined || typeof value === 'number') return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(value);
  } catch {
    return undefined;
  }
}

function requestIn(message: ReadonlyMap<number, ProtobufValue>): Request | undefined {
  const tokens = (field: number): number | undefined => {
    const value = message.get(field);
    return value === undefined ? 0 : typeof value === 'number' && value <= MAX_TOKENS ? value : undefined;
  };
  const [input, whole, cacheWrite, cacheRead, thinking, answer] = [
    FIELD.input, FIELD.output, FIELD.cacheWrite, FIELD.cacheRead, FIELD.thinking, FIELD.answer,
  ].map(tokens);
  if (input === undefined || whole === undefined || cacheWrite === undefined || cacheRead === undefined
    || thinking === undefined || answer === undefined) return undefined;
  const parts = thinking + answer;
  // The whole output is written beside its parts. When they differ, these are other numbers.
  if (whole > 0 && parts > 0 && whole !== parts) return undefined;
  const output = parts || whole;
  const id = ID_FIELDS.map((field) => textIn(message.get(field))).find((value) => value !== undefined && ID.test(value));
  if (!id || input + cacheRead === 0 || output === 0) return undefined;
  const model = message.get(FIELD.model);
  return { id, model: typeof model === 'number' ? model : undefined, input, cacheRead, cacheWrite, output, thinking };
}

/** Seconds and nanoseconds, and nothing else. */
function timeIn(parts: readonly ProtobufField[]): number | undefined {
  const [seconds, nanos] = [parts[0], parts[1]];
  if (!seconds || seconds[0] !== 1 || typeof seconds[1] !== 'number' || parts.length > 2) return undefined;
  if (seconds[1] < FIRST_SECOND || seconds[1] > Date.now() / 1000 + 24 * 60 * 60) return undefined;
  if (nanos && (nanos[0] !== 2 || typeof nanos[1] !== 'number' || nanos[1] >= 1e9)) return undefined;
  return seconds[1] * 1000 + (typeof nanos?.[1] === 'number' ? nanos[1] / 1e6 : 0);
}

function search(bytes: Uint8Array, found: Found, depth = 0): void {
  let parts: readonly ProtobufField[];
  try {
    parts = protobufFields(bytes);
  } catch {
    return;
  }
  const at = timeIn(parts);
  if (at !== undefined) {
    found.times.push(at);
    return;
  }
  const request = requestIn(new Map(parts));
  if (request) {
    found.requests.push(request);
    return;
  }
  for (const [, value] of parts) {
    if (typeof value === 'number' || value.length === 0) continue;
    const name = value.length <= 80 ? MODEL_NAME.exec(textIn(value) ?? '')?.[1] : undefined;
    if (name) found.models.add(name);
    else if (depth < MAX_DEPTH) search(value, found, depth + 1);
  }
}

const FOLDER_ENTRY = 1;
const FOLDER_ENTRY_ADDRESS = 1;
const FOLDER_ADDRESS = 7;

function folderIn(metadata: unknown): string | undefined {
  if (!(metadata instanceof Uint8Array)) return undefined;
  try {
    const addresses = byteFields(metadata).flatMap(([field, value]) => {
      if (field === FOLDER_ADDRESS) return [value];
      return field === FOLDER_ENTRY ? byteFields(value).filter(([part]) => part === FOLDER_ENTRY_ADDRESS).map(([, address]) => address) : [];
    });
    const address = textIn(addresses[0]);
    return address ? fileURLToPath(address) : undefined;
  } catch {
    return undefined;
  }
}

function rowsOf(db: Database, table: string, column: string): readonly unknown[] {
  return db.query<{ value: unknown }, []>(`SELECT ${column} AS value FROM ${table}`).all().map(({ value }) => value);
}

interface Conversation {
  readonly entries: readonly UsageEntry[];
  /** Rows about requests in which their tokens, their time or their id were not found. */
  readonly unreadRows: number;
}

function readConversation(db: Database, conversation: string): Conversation {
  const folder = folderIn(rowsOf(db, 'trajectory_metadata_blob', 'data')[0]);
  const requests = new Map<string, { readonly request: Request; at?: number | undefined; model?: string | undefined }>();
  let unreadRows = 0;
  const readRow = (row: unknown, isAboutRequest: boolean): void => {
    const found: Found = { requests: [], times: [], models: new Set() };
    if (row instanceof Uint8Array) search(row, found);
    if (isAboutRequest && found.requests.length === 0) unreadRows += 1;
    for (const request of found.requests) {
      const known = requests.get(request.id) ?? { request };
      if (found.times.length > 0) known.at = Math.min(known.at ?? Number.POSITIVE_INFINITY, ...found.times);
      if (found.models.size === 1) [known.model] = found.models;
      requests.set(request.id, known);
    }
  };
  for (const row of rowsOf(db, 'gen_metadata', 'data')) readRow(row, true);
  for (const row of rowsOf(db, 'steps', 'metadata')) readRow(row, false);

  const entries: UsageEntry[] = [];
  for (const { request, at, model } of requests.values()) {
    const { id, input, cacheRead, cacheWrite, output, thinking } = request;
    const entry: UsageEntry = {
      key: id,
      at: at ?? 0,
      model: model ?? `Antigravity, model number ${request.model ?? 'unknown'}`,
      conversation,
      folder,
      input,
      cacheRead,
      cacheWrite,
      cacheWriteLong: 0,
      output,
      thinking,
      speed: 'standard',
    };
    if (at === undefined || !hasTokens(entry)) unreadRows += 1;
    else entries.push(entry);
  }
  return { entries, unreadRows };
}

export const antigravityRecords: RecordReader = {
  version: VERSION,
  files: async (root) => {
    const paths = await filesAndLinksBelow(join(root, 'conversations'), (name) => name.endsWith('.db'));
    return (await Promise.all(paths.map((path) => databaseFile(path, lstat)))).filter((file) => file !== undefined);
  },
  read: async (file, _known, _store, save) => {
    // Refuses a link anywhere in the path.
    const db = new Database(file.path, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_NOFOLLOW);
    try {
      db.exec(`PRAGMA busy_timeout = ${WAIT_MS}`);
      const tables = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(({ name }) => name));
      if (!['gen_metadata', 'steps', 'trajectory_metadata_blob'].every((table) => tables.has(table))) {
        save([], progressOf(file, VERSION, { problem: 'unknownForm' }));
        return;
      }
      const { entries, unreadRows } = readConversation(db, basename(file.path, '.db'));
      save(entries, progressOf(file, VERSION, {
        unreadLines: unreadRows, ...(unreadRows > 0 && entries.length === 0 ? { problem: 'unknownForm' as const } : {}),
      }));
    } finally {
      db.close();
    }
  },
};
