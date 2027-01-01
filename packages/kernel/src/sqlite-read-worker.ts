import type { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import type {
  ApprovalRecord,
  DriverId,
  FleetNodeRecord,
  MessageRecord,
  PermissionMode,
  ProjectRecord,
  ReasoningEffort,
  SessionDetailSnapshot,
  SessionRecord,
  AutonomyLevel,
} from '@goodvibes/contracts';
import { foldedSearchTerms, foldSearchText, holdsEveryTerm, type FoundChats } from '@goodvibes/contracts/search-text';
import { endThread, endWithout, startThread, unrefTimer } from '@goodvibes/sandbox';
import type { ChatSearch, FoundTexts } from './chat-search.ts';
import type { ReadEventsSinceResult } from './events-since.ts';
import type { SessionPart } from './session-tree-and-durable.ts';
import { rowsInText, type TableQuery } from './background-table-reads.ts';
import type { TornText } from './split-surrogate-repair.ts';
import { matchOfWord, type NextWord } from './word-index.ts';

export interface SearchSessionsAndMessagesResult {
  readonly sessions: SessionRecord[];
  readonly messages: Array<{
    readonly sessionId: string;
    readonly sessionTitle: string;
    readonly message: MessageRecord;
  }>;
}

export interface WorkerShellSnapshotData {
  readonly cursor: number;
  readonly permissionMode: PermissionMode;
  readonly autonomyLevel: AutonomyLevel;
  readonly reasoningEffort: ReasoningEffort | undefined;
  readonly defaultDriver: DriverId;
  readonly providerDrivers: Record<string, DriverId>;
  readonly projects: ProjectRecord[];
  readonly sessions: SessionRecord[];
  readonly approvals: ApprovalRecord[];
  readonly fleet: FleetNodeRecord[];
}

export type ReadWorkerRequest =
  | { readonly kind: 'init'; readonly dbPath: string }
  | { readonly kind: 'close' }
  | {
      readonly kind: 'search';
      readonly id: number;
      readonly dbPath: string;
      readonly query: string;
      readonly limit: number;
      readonly fts5Enabled: boolean;
    }
  | {
      readonly kind: 'searchChats';
      readonly id: number;
      readonly dbPath: string;
      readonly search: ChatSearch;
      readonly fts5Enabled: boolean;
    }
  | {
      readonly kind: 'foundTexts';
      readonly id: number;
      readonly dbPath: string;
      readonly query: string;
      readonly after: number;
      readonly fts5Enabled: boolean;
    }
  | {
      readonly kind: 'readEventsSince';
      readonly id: number;
      readonly dbPath: string;
      readonly sinceSeq: number;
      readonly sessionId?: string | undefined;
      readonly mostMissed?: number | undefined;
    }
  | {
      readonly kind: 'sessionDetail';
      readonly id: number;
      readonly dbPath: string;
      readonly sessionId: string;
      readonly part: SessionPart | undefined;
    }
  | { readonly kind: 'rows'; readonly id: number; readonly dbPath: string; readonly query: TableQuery }
  | {
      readonly kind: 'archiveLines';
      readonly id: number;
      readonly dbPath: string;
      readonly seqs: readonly number[];
      readonly secretValues: readonly string[];
    }
  | { readonly kind: 'shellSnapshot' | 'syncLog' | 'checkpoint' | 'quickCheck' | 'tornTexts'; readonly id: number; readonly dbPath: string };

export type ReadWorkerResponse =
  | {
      readonly kind: 'search';
      readonly id: number;
      readonly ok: true;
      readonly result: SearchSessionsAndMessagesResult;
      readonly ftsCorrupt?: boolean | undefined;
    }
  | {
      readonly kind: 'searchChats';
      readonly id: number;
      readonly ok: true;
      readonly result: FoundChats;
      readonly ftsCorrupt: boolean;
    }
  | {
      readonly kind: 'foundTexts';
      readonly id: number;
      readonly ok: true;
      readonly result: FoundTexts;
      readonly ftsCorrupt: boolean;
    }
  | {
      readonly kind: 'readEventsSince';
      readonly id: number;
      readonly ok: true;
      readonly result: ReadEventsSinceResult;
    }
  | {
      readonly kind: 'shellSnapshot';
      readonly id: number;
      readonly ok: true;
      readonly result: WorkerShellSnapshotData;
    }
  | {
      readonly kind: 'sessionDetail';
      readonly id: number;
      readonly ok: true;
      readonly result: SessionDetailSnapshot | undefined;
    }
  | { readonly kind: 'rows' | 'archiveLines'; readonly id: number; readonly ok: true; readonly text: string }
  | { readonly kind: 'syncLog' | 'checkpoint'; readonly id: number; readonly ok: true }
  | {
      readonly kind: 'quickCheck';
      readonly id: number;
      readonly ok: true;
      readonly result: string;
    }
  | {
      readonly kind: 'tornTexts';
      readonly id: number;
      readonly ok: true;
      readonly result: readonly TornText[];
    }
  | {
      readonly kind: 'closed';
    }
  | {
      readonly kind: 'error';
      readonly id: number;
      readonly ok: false;
      readonly error: string;
    };

export class SqliteReadWorkerClosedError extends Error {
  constructor(message = 'SQLite read worker is closed') {
    super(message);
    this.name = 'SqliteReadWorkerClosedError';
  }
}

const MAX_FTS5_QUERY_CHARS = 2048;
const MAX_FTS5_QUERY_TOKENS = 32;
const MAX_FTS5_TOKEN_CHARS = 128;

function stripLoneSurrogatesAndNul(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 0) continue;
    if (code >= 0xD800 && code <= 0xDBFF) {
      if (i + 1 < input.length) {
        const next = input.charCodeAt(i + 1);
        if (next >= 0xDC00 && next <= 0xDFFF) {
          out += input[i]! + input[i + 1]!;
          i += 1;
          continue;
        }
      }
      continue;
    }
    if (code >= 0xDC00 && code <= 0xDFFF) {
      continue;
    }
    out += input[i]!;
  }
  return out;
}

export function isFts5StructuralCorruptionError(err: unknown): boolean {
  const code = err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
    ? (err as { code: string }).code
    : '';
  const msg = err instanceof Error ? err.message : String(err);
  return (
    code === 'SQLITE_CORRUPT'
    || code === 'SQLITE_CORRUPT_VTAB'
    || code === 'SQLITE_NOTADB'
    || /no such table\s*:\s*messages_fts/i.test(msg)
    || /no such module\s*:\s*fts5/i.test(msg)
    || /vtable constructor failed/i.test(msg)
    || /database disk image is malformed/i.test(msg)
    || /malformed inverted index|corrupt/i.test(msg)
  );
}

/**
 * Safely split arbitrary user input into bounded token-based FTS5 prefix `MATCH` terms
 * (`"foo"* AND "bar"*`), neutralizing FTS5 operators (`AND`, `OR`, `NOT`, `NEAR`, `:`, `^`, `*`, `(`, `)`, `-`, `+`),
 * stripping NUL bytes and unpaired UTF-16 surrogates, enforcing bounded query/token limits to prevent
 * synchronous event-loop DoS, and returning `null` when the input contains no indexable unicode61
 * letter/number tokens or exceeds safe FTS5 bounds (allowing callers to fall back safely).
 *
 * With `words`, those of the index, each word is also asked for as the index may have it written.
 */
export function buildFts5MatchQuery(rawQuery: string, words?: NextWord): string | null {
  const cleaned = stripLoneSurrogatesAndNul(rawQuery).trim();
  if (!cleaned || cleaned.length > MAX_FTS5_QUERY_CHARS) {
    return null;
  }
  const tokens = cleaned.split(/\s+/).filter((tok) => /[\p{L}\p{N}]/u.test(tok));
  if (tokens.length === 0 || tokens.length > MAX_FTS5_QUERY_TOKENS) {
    return null;
  }
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const tok of tokens) {
    if (tok.length > MAX_FTS5_TOKEN_CHARS) {
      return null;
    }
    const key = tok.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(tok);
  }
  if (words) {
    try {
      return deduped.map((tok) => `(${matchOfWord(words, tok)})`).join(' AND ');
    } catch {
      // The words of the index can't be looked at, so they are asked for only as they were typed
    }
  }
  return deduped.map((tok) => `"${tok.replaceAll('"', '""')}"*`).join(' AND ');
}

/** The first `limit` sessions whose title holds every word of the search, whatever its capitals and accents. */
export function sessionsWithTitle(
  sessions: readonly { readonly id: string; readonly title: string }[],
  query: string,
  limit: number,
): string[] {
  const terms = foldedSearchTerms(query);
  if (terms.length === 0) return [];
  return sessions.filter((s) => holdsEveryTerm(foldSearchText(s.title), terms)).slice(0, limit).map((s) => s.id);
}

/** Reads the whole file and says "ok", or the first thing that is damaged. */
export function quickCheck(db: Database): string {
  try {
    return db.query<{ quick_check: string | null }, []>('PRAGMA quick_check(1)').get()?.quick_check?.trim() || 'ok';
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

interface PendingJob {
  readonly resolve: (resp: ReadWorkerResponse) => void;
  readonly reject: (err: Error) => void;
}

function setWorkerRef(worker: Worker, ref: boolean): void {
  const fnName = ref ? 'ref' : 'unref';
  const maybeFn: unknown = Reflect.get(worker, fnName);
  if (typeof maybeFn === 'function') {
    (maybeFn as () => void).call(worker);
  }
}

const BUNDLED_READ_WORKER_PATH = '/$bunfs/root/packages/kernel/src/sqlite-read-worker-entry.js';

function resolveReadWorkerSpecifier(): string | URL {
  const inBunfs = import.meta.url.includes('/$bunfs/') || import.meta.url.includes('/~BUN/');
  if (inBunfs) {
    if (existsSync(BUNDLED_READ_WORKER_PATH)) {
      return BUNDLED_READ_WORKER_PATH;
    }
    throw new Error(`Bundled SQLite read worker missing from compiled binary (${BUNDLED_READ_WORKER_PATH})`);
  }
  return new URL('./sqlite-read-worker-entry.ts', import.meta.url);
}

/**
 * A thread that reads a WAL database, one request after the other. It is only for a database in a file, and it starts with
 * the first request, unless `start` was called before. How long one takes depends on the size of the database and on the disk, so there is no limit. A
 * search ends with the signal of its caller.
 */
export class SqliteReadWorkerClient {
  private worker: Worker | null = null;
  /** Searches for a thread that still loads its files. Who types one gives up one after the other in that time. */
  private unsent: Map<number, ReadWorkerRequest> | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingJob>();
  private closed = false;
  private closeAckResolvers: Array<() => void> = [];

  constructor(private readonly dbPath: string) {}

  isRunning(): boolean {
    return !this.closed && this.worker !== null;
  }

  isClosed(): boolean {
    return this.closed;
  }

  /** Starts the thread before the first request, which then doesn't wait until its files are loaded. */
  start(): void {
    try {
      this.ensureWorker();
    } catch {
      // Whoever asks it for something hears why
    }
  }

  private ensureWorker(): Worker {
    if (this.closed) {
      throw new SqliteReadWorkerClosedError();
    }
    if (this.worker !== null) {
      return this.worker;
    }
    const worker = startThread(resolveReadWorkerSpecifier());
    const unsent = new Map<number, ReadWorkerRequest>();
    this.unsent = unsent;
    worker.addEventListener('open', () => {
      if (this.worker !== worker) return;
      this.unsent = undefined;
      for (const req of unsent.values()) worker.postMessage(req);
    }, { once: true });
    worker.onmessage = (ev: MessageEvent): void => {
      const resp = ev.data as ReadWorkerResponse | undefined;
      if (!resp || typeof resp !== 'object') return;
      if (resp.kind === 'closed') {
        const resolvers = this.closeAckResolvers.splice(0, this.closeAckResolvers.length);
        for (const resolve of resolvers) resolve();
        return;
      }
      if (typeof resp.id !== 'number') return;
      const job = this.pending.get(resp.id);
      if (!job) return;
      this.pending.delete(resp.id);
      if (this.pending.size === 0 && this.worker === worker) {
        setWorkerRef(worker, false);
      }
      if (!resp.ok) {
        job.reject(new Error(resp.error));
        return;
      }
      job.resolve(resp);
    };
    worker.onerror = (ev: ErrorEvent): void => {
      if (this.worker === worker) this.resetWorker(new Error(ev.message || 'SQLite read worker crashed'));
    };
    setWorkerRef(worker, false);
    this.worker = worker;
    worker.postMessage({ kind: 'init', dbPath: this.dbPath } satisfies ReadWorkerRequest);
    return worker;
  }

  private resetWorker(reason: Error): void {
    const active = this.worker;
    this.worker = null;
    const jobs = [...this.pending.values()];
    this.pending.clear();
    for (const job of jobs) job.reject(reason);
    if (active !== null) {
      if (jobs.length > 0) endWithout(active);
      try {
        active.postMessage({ kind: 'close' } satisfies ReadWorkerRequest);
      } catch {
        // ignore postMessage failure on terminating worker
      }
      try {
        endThread(active);
      } catch {
        // ignore terminate failure
      }
    }
  }

  /** Nobody waits for this answer any more. The thread ends with it, unless it works for others too. */
  private drop(id: number, reason: unknown): void {
    const job = this.pending.get(id);
    if (!job) return;
    const err = reason instanceof Error ? reason : new Error(String(reason));
    const isUnsent = this.unsent?.delete(id) === true;
    if (this.pending.size === 1 && !isUnsent) {
      this.resetWorker(err);
      return;
    }
    this.pending.delete(id);
    if (this.pending.size === 0 && this.worker !== null) setWorkerRef(this.worker, false);
    job.reject(err);
  }

  private dispatch(
    buildRequest: (id: number) => ReadWorkerRequest,
    signal?: AbortSignal,
  ): Promise<ReadWorkerResponse> {
    if (this.closed) {
      return Promise.reject(new SqliteReadWorkerClosedError());
    }
    if (signal?.aborted) return Promise.reject(signal.reason);
    const worker = this.ensureWorker();
    const id = this.nextId++;
    const req = buildRequest(id);
    const onAbort = (): void => this.drop(id, signal?.reason);

    const answer = new Promise<ReadWorkerResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setWorkerRef(worker, true);
      if (signal && this.unsent) {
        this.unsent.set(id, req);
        return;
      }
      try {
        worker.postMessage(req);
      } catch (err) {
        this.pending.delete(id);
        if (this.pending.size === 0 && this.worker === worker) {
          setWorkerRef(worker, false);
        }
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    if (!signal) return answer;
    signal.addEventListener('abort', onAbort, { once: true });
    return answer.finally(() => signal.removeEventListener('abort', onAbort));
  }

  async searchSessionsAndMessages(
    query: string,
    limit: number,
    fts5Enabled: boolean,
  ): Promise<{ readonly result: SearchSessionsAndMessagesResult; readonly ftsCorrupt: boolean }> {
    const resp = await this.dispatch((id) => ({
      kind: 'search',
      id,
      dbPath: this.dbPath,
      query,
      limit,
      fts5Enabled,
    }));
    if (resp.kind !== 'search') {
      throw new Error(`Unexpected read worker response kind: ${resp.kind}`);
    }
    return { result: resp.result, ftsCorrupt: resp.ftsCorrupt === true };
  }

  async searchChats(search: ChatSearch, fts5Enabled: boolean, signal?: AbortSignal): Promise<{ readonly result: FoundChats; readonly ftsCorrupt: boolean }> {
    const resp = await this.dispatch((id) => ({ kind: 'searchChats', id, dbPath: this.dbPath, search, fts5Enabled }), signal);
    if (resp.kind !== 'searchChats') throw new Error(`Unexpected read worker response kind: ${resp.kind}`);
    return resp;
  }

  async foundTexts(query: string, after: number, fts5Enabled: boolean, signal?: AbortSignal): Promise<{ readonly result: FoundTexts; readonly ftsCorrupt: boolean }> {
    const resp = await this.dispatch((id) => ({ kind: 'foundTexts', id, dbPath: this.dbPath, query, after, fts5Enabled }), signal);
    if (resp.kind !== 'foundTexts') throw new Error(`Unexpected read worker response kind: ${resp.kind}`);
    return resp;
  }

  async readEventsSince(sinceSeq: number, sessionId?: string, mostMissed?: number): Promise<ReadEventsSinceResult> {
    const resp = await this.dispatch((id) => ({ kind: 'readEventsSince', id, dbPath: this.dbPath, sinceSeq, sessionId, mostMissed }));
    if (resp.kind !== 'readEventsSince') {
      throw new Error(`Unexpected read worker response kind: ${resp.kind}`);
    }
    return resp.result;
  }

  async getShellSnapshotData(): Promise<WorkerShellSnapshotData> {
    const resp = await this.dispatch((id) => ({ kind: 'shellSnapshot', id, dbPath: this.dbPath }));
    if (resp.kind !== 'shellSnapshot') {
      throw new Error(`Unexpected read worker response kind: ${resp.kind}`);
    }
    return resp.result;
  }

  async getSessionDetail(sessionId: string, part?: SessionPart, signal?: AbortSignal): Promise<SessionDetailSnapshot | undefined> {
    const resp = await this.dispatch((id) => ({ kind: 'sessionDetail', id, dbPath: this.dbPath, sessionId, part }), signal);
    if (resp.kind !== 'sessionDetail') {
      throw new Error(`Unexpected read worker response kind: ${resp.kind}`);
    }
    return resp.result;
  }

  /** The rows of texts and numbers that a query finds. */
  async rows<Row>(query: TableQuery, signal?: AbortSignal): Promise<Iterable<Row>> {
    const resp = await this.dispatch((id) => ({ kind: 'rows', id, dbPath: this.dbPath, query }), signal);
    if (resp.kind !== 'rows') throw new Error(`Unexpected read worker response kind: ${resp.kind}`);
    return rowsInText<Row>(resp.text);
  }

  /** What the archive holds of these events. */
  async archiveLines(seqs: readonly number[], secretValues: readonly string[]): Promise<string> {
    const resp = await this.dispatch((id) => ({ kind: 'archiveLines', id, dbPath: this.dbPath, seqs, secretValues }));
    if (resp.kind !== 'archiveLines') throw new Error(`Unexpected read worker response kind: ${resp.kind}`);
    return resp.text;
  }

  /** Has the disk write what is in the log. */
  async syncLog(): Promise<void> {
    await this.dispatch((id) => ({ kind: 'syncLog', id, dbPath: this.dbPath }));
  }

  /** Moves what is in the log to the database file. Only that waits for the disk, and here nobody waits with it. */
  async checkpoint(): Promise<void> {
    await this.dispatch((id) => ({ kind: 'checkpoint', id, dbPath: this.dbPath }));
  }

  async quickCheck(): Promise<string> {
    const resp = await this.dispatch((id) => ({ kind: 'quickCheck', id, dbPath: this.dbPath }));
    if (resp.kind !== 'quickCheck') {
      throw new Error(`Unexpected read worker response kind: ${resp.kind}`);
    }
    return resp.result;
  }

  async tornTexts(): Promise<readonly TornText[]> {
    const resp = await this.dispatch((id) => ({ kind: 'tornTexts', id, dbPath: this.dbPath }));
    if (resp.kind !== 'tornTexts') {
      throw new Error(`Unexpected read worker response kind: ${resp.kind}`);
    }
    return resp.result;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.resetWorker(new SqliteReadWorkerClosedError());
  }

  /** Says whether the thread has let go of the database. One that is in a long read does that when it is done with it. */
  async closeAsync(ackTimeoutMs = 500): Promise<boolean> {
    if (this.closed) return true;
    this.closed = true;
    const active = this.worker;
    this.worker = null;
    const closedErr = new SqliteReadWorkerClosedError();
    const jobs = [...this.pending.values()];
    this.pending.clear();
    for (const job of jobs) job.reject(closedErr);
    if (active === null) return true;
    const hasLetGo = await new Promise<boolean>((resolve) => {
      const ackTimer = setTimeout(() => resolve(false), Math.max(20, ackTimeoutMs));
      unrefTimer(ackTimer);
      this.closeAckResolvers.push(() => {
        clearTimeout(ackTimer);
        resolve(true);
      });
      try {
        active.postMessage({ kind: 'close' } satisfies ReadWorkerRequest);
      } catch {
        clearTimeout(ackTimer);
        resolve(true);
      }
    });
    if (!hasLetGo) endWithout(active);
    try {
      endThread(active);
    } catch {
      // ignore terminate failure
    }
    return hasLetGo;
  }
}
