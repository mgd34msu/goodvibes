/** All watchers of the user: what each of them watches, what they have found, and their place in the database. */
import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { runSchemaMigrations } from '@goodvibes/kernel';
import { assertSafeWorkspaceDir, assertWithinWorkspace } from '@goodvibes/sandbox';
import { lookAt } from './file-content.ts';
import { FolderWatches } from './folder-watches.ts';
import { MOD_WATCHERS_MIGRATIONS } from './migrations.ts';
import { WatchedTree, type FileChange, type TreeSetup, type TreeState } from './watched-tree.ts';

export type WatcherKind = 'file' | 'directory' | 'glob';
export type WatcherState = 'running' | 'paused' | 'degraded' | 'stopped' | 'failed';
export type WatcherEventKind = 'created' | 'modified' | 'deleted';

export interface WatcherRecord {
  readonly id: string;
  /** The project it was made in. None when it watches a folder outside every project. */
  readonly projectId?: string | undefined;
  readonly workspaceRoot: string;
  readonly path: string;
  readonly label: string;
  readonly kind: WatcherKind;
  readonly globPattern?: string | undefined;
  readonly recursive: boolean;
  readonly debounceMs: number;
  readonly state: WatcherState;
  readonly lastHash: string | null;
  readonly lastEventAt?: number | undefined;
  readonly lastError?: string | undefined;
  readonly updatedAt: number;
}

export interface WatcherChange {
  readonly watcherId: string;
  readonly path: string;
  readonly label: string;
  readonly eventKind: WatcherEventKind;
  readonly previousHash: string | null;
  readonly currentHash: string | null;
}

export interface WatcherChangeEvent {
  readonly type: 'watcher.changed';
  readonly timestamp: number;
  readonly changes: readonly WatcherChange[];
}

export type WatcherEventListener = (event: WatcherChangeEvent) => Promise<void> | void;

export interface WatcherRegisterInput {
  readonly projectId?: string | undefined;
  readonly workspaceRoot: string;
  readonly path: string;
  readonly label?: string | undefined;
  readonly kind?: WatcherKind | undefined;
  readonly globPattern?: string | undefined;
  readonly recursive?: boolean | undefined;
  readonly debounceMs?: number | undefined;
}

export interface WatcherRegistryOptions {
  readonly onChanges?: ((changes: readonly WatcherChange[]) => Promise<void> | void) | undefined;
  readonly onChange?: ((change: WatcherChange) => Promise<void> | void) | undefined;
  readonly publishWatcherEvent?: ((event: WatcherChangeEvent) => Promise<void> | void) | undefined;
  /** The switch for all watchers. While it is off a change is only kept in the list of changes, and starts nothing. */
  readonly isOn?: (() => boolean) | undefined;
  /** Without it the system tells nothing, and everything is looked through again and again. */
  readonly enableLiveWatch?: boolean | undefined;
  /** So many folders may be watched. As many as the system has room for, when it isn't given. */
  readonly maxWatchedPaths?: number | undefined;
}

const DEFAULT_DEBOUNCE_MS = 100;
export const MAX_DEBOUNCE_MS = 60_000;
/** The last changes that are kept for the list of them. */
const EVENTS_KEPT = 100;
const CHANGES_KEPT = 10_000;
/** So much of a new watcher is read before its registration is answered, which is all of a usual folder. */
const STEPS_AT_ONCE = 1_000;
/** With more own writes than this, those are forgotten that every watcher has seen. */
const OWN_WRITES_KEPT = 1_000;

const stampOf = (path: string): string => {
  const st = lookAt(path);
  return st ? `${st.ino}:${st.size}:${st.mtimeMs}` : 'absent';
};

const posixFrom = (root: string, path: string): string => relative(root, path).split(sep).join('/');

const isOutside = (path: string): boolean => path === '..' || path.startsWith('../') || isAbsolute(path);

/** The place that a watcher names, also when a link leads from there to somewhere else. */
const placeOf = ({ workspaceRoot, path }: Pick<WatcherRecord, 'workspaceRoot' | 'path'>): string => resolve(workspaceRoot, path);

/** Whether it is to be told of what happens. */
const isAtWork = ({ state }: WatcherRecord): boolean => state === 'running' || state === 'degraded';

function setupOf(record: WatcherRecord): TreeSetup {
  const { workspaceRoot, kind, recursive, debounceMs } = record;
  const place = placeOf(record);
  const glob = kind === 'glob' && record.globPattern ? new Bun.Glob(record.globPattern) : undefined;
  let folder = '';
  return {
    folder: () => {
      assertSafeWorkspaceDir(workspaceRoot);
      const dir = kind === 'file' ? dirname(place) : place;
      const real = assertWithinWorkspace(workspaceRoot, dir);
      if (!lookAt(real)?.isDirectory()) throw new Error(`There is no folder ${dir}.`);
      folder = realpathSync(real);
      return folder;
    },
    mayEnter: (dir) => void assertWithinWorkspace(workspaceRoot, dir),
    ...(kind === 'file' ? { only: basename(place) } : {}),
    isRecursive: recursive,
    matches: (path) => !glob || glob.match(posixFrom(folder, path)) || glob.match(posixFrom(workspaceRoot, path)),
    debounceMs,
  };
}

interface WatcherDbRow {
  readonly id: string;
  readonly project_id: string | null;
  readonly workspace_root: string;
  readonly path: string;
  readonly label: string;
  readonly kind: string;
  readonly glob_pattern: string | null;
  readonly recursive: number;
  readonly debounce_ms: number;
  readonly state: string;
  readonly last_hash: string | null;
  readonly last_event_at: number | null;
  readonly last_error: string | null;
  readonly updated_at: number;
}

const recordOf = (r: WatcherDbRow): WatcherRecord => ({
  id: r.id,
  ...(r.project_id ? { projectId: r.project_id } : {}),
  workspaceRoot: r.workspace_root,
  path: r.path,
  label: r.label,
  kind: r.kind === 'directory' || r.kind === 'glob' ? r.kind : 'file',
  ...(r.glob_pattern ? { globPattern: r.glob_pattern } : {}),
  recursive: r.recursive !== 0,
  debounceMs: Math.max(0, Math.min(r.debounce_ms, MAX_DEBOUNCE_MS)),
  state: r.state === 'paused' || r.state === 'degraded' || r.state === 'stopped' || r.state === 'failed' ? r.state : 'running',
  lastHash: r.last_hash,
  ...(r.last_event_at !== null ? { lastEventAt: r.last_event_at } : {}),
  ...(r.last_error !== null ? { lastError: r.last_error } : {}),
  updatedAt: r.updated_at,
});

export class WatcherRegistry {
  private readonly watchers = new Map<string, WatcherRecord>();
  private readonly trees = new Map<string, WatchedTree>();
  private readonly watches: FolderWatches | undefined;
  /** What GoodVibes itself has written: each file with the state it was in then. */
  private readonly ownWrites = new Map<string, string>();
  private sweepOwnWritesAt = OWN_WRITES_KEPT;
  private readonly eventListeners = new Set<WatcherEventListener>();
  private readonly recentEvents: WatcherChangeEvent[] = [];
  private recentChanges = 0;
  private readonly isOn: () => boolean;
  private closed = false;
  private isSuspended = false;
  /** Called when a watcher comes, goes, has another state or has found something. */
  onListChanged: (() => void) | undefined;

  constructor(private readonly db?: Database, private readonly options: WatcherRegistryOptions = {}) {
    this.isOn = options.isOn ?? (() => true);
    if (options.enableLiveWatch !== false) this.watches = new FolderWatches(options.maxWatchedPaths);
    if (!db) return;
    runSchemaMigrations(db, 'mod-watchers', MOD_WATCHERS_MIGRATIONS, { allowBaselineChecksumAdoption: true });
    this.loadFromDb();
  }

  subscribe(listener: WatcherEventListener): () => void {
    if (this.closed) return () => {};
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  getRecentEvents(limit = 50): readonly WatcherChangeEvent[] {
    return this.recentEvents.slice(-Math.max(1, limit));
  }

  emitChanges(changes: readonly WatcherChange[]): void {
    if (this.closed || changes.length === 0) return;
    const event: WatcherChangeEvent = { type: 'watcher.changed', timestamp: Date.now(), changes };
    this.recentEvents.push(event);
    this.recentChanges += changes.length;
    while (this.recentEvents.length > EVENTS_KEPT || (this.recentChanges > CHANGES_KEPT && this.recentEvents.length > 1)) {
      this.recentChanges -= this.recentEvents.shift()!.changes.length;
    }
    this.onListChanged?.();
    if (!this.isOn()) return;
    const { onChanges, onChange, publishWatcherEvent } = this.options;
    const tell = (what: () => Promise<void> | void): void => void Promise.resolve().then(what).catch(() => {});
    if (onChanges) tell(() => onChanges(changes));
    if (onChange) for (const change of changes) tell(() => onChange(change));
    if (publishWatcherEvent) tell(() => publishWatcherEvent(event));
    for (const listener of this.eventListeners) tell(() => listener(event));
  }

  /** Whether something that it watches can change without a word from the system. */
  isWatcherDegradedOrUnwatched(id: string): boolean {
    const record = this.watchers.get(id);
    if (this.closed || this.isSuspended || !record || !isAtWork(record)) return false;
    return record.state === 'degraded' || this.trees.get(id)?.needsLook() === true;
  }

  private loadFromDb(): void {
    if (this.closed || !this.db) return;
    const rows = this.db.query<WatcherDbRow, []>(
      `SELECT id, project_id, workspace_root, path, label, kind, glob_pattern, recursive, debounce_ms, state, last_hash, last_event_at, last_error, updated_at
       FROM mod_watchers ORDER BY updated_at DESC, rowid DESC`,
    ).all();
    for (const row of rows) {
      if (this.watchers.has(row.id)) continue;
      const record = recordOf(row);
      this.watchers.set(record.id, record);
      const tree = this.treeFor(record);
      // Everything else starts first
      if (isAtWork(record) && !this.isSuspended) tree.begin('quiet', 0);
    }
  }

  private treeFor(record: WatcherRecord): WatchedTree {
    const { id } = record;
    const tree = new WatchedTree(setupOf(record), {
      watches: this.watches,
      isOwnWrite: (path) => this.isOwnWrite(path),
      onChanges: (changes) => this.emitChanges(this.found(id, changes)),
      onProblem: (problem) => {
        const known = this.watchers.get(id);
        if (!known || !isAtWork(known)) return;
        if (problem !== undefined ? known.lastError === problem && known.state === 'degraded' : known.state === 'running') return;
        this.updateRecord(id, problem === undefined ? { state: 'running', lastError: undefined } : { state: 'degraded', lastError: problem });
      },
      onRead: () => this.onListChanged?.(),
      onHash: (lastHash) => {
        if (this.watchers.get(id)?.lastHash !== lastHash) this.updateRecord(id, { lastHash });
      },
    }, record.lastHash);
    this.trees.set(id, tree);
    return tree;
  }

  private found(id: string, changes: readonly FileChange[]): WatcherChange[] {
    const record = this.watchers.get(id);
    if (!record || changes.length === 0) return [];
    this.updateRecord(id, { lastEventAt: Date.now() });
    const { workspaceRoot, label, kind } = record;
    const place = posixFrom(workspaceRoot, placeOf(record));
    return changes.map(({ path, eventKind, before, now }) => ({
      watcherId: id,
      path: kind === 'file' && !isOutside(place) ? place : posixFrom(workspaceRoot, path),
      label,
      eventKind,
      previousHash: before,
      currentHash: now,
    }));
  }

  private persistRecord(record: WatcherRecord): void {
    if (this.closed || !this.db) return;
    try {
      this.db.query(
        `INSERT OR REPLACE INTO mod_watchers
         (id, project_id, workspace_root, path, label, kind, glob_pattern, recursive, debounce_ms, state, last_hash, last_event_at, last_error, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        record.id,
        record.projectId ?? null,
        record.workspaceRoot,
        record.path,
        record.label,
        record.kind,
        record.globPattern ?? null,
        record.recursive ? 1 : 0,
        record.debounceMs,
        record.state,
        record.lastHash,
        record.lastEventAt ?? null,
        record.lastError ?? null,
        record.updatedAt,
      );
    } catch (err) {
      if (err instanceof Error && /closed/i.test(err.message)) return;
      throw err;
    }
  }

  private updateRecord(id: string, patch: Partial<Omit<WatcherRecord, 'id' | 'workspaceRoot' | 'path'>>): WatcherRecord | undefined {
    const existing = this.watchers.get(id);
    if (this.closed || !existing) return undefined;
    const next: WatcherRecord = { ...existing, ...patch, updatedAt: patch.updatedAt ?? Date.now() };
    this.watchers.set(id, next);
    this.persistRecord(next);
    if (next.state !== existing.state || next.lastError !== existing.lastError || next.projectId !== existing.projectId) this.onListChanged?.();
    return next;
  }

  /** GoodVibes itself has just written, changed or removed this file. As long as it stays like that, no watcher tells of it. */
  noteOwnWrite(absPath: string): void {
    let path = resolve(absPath);
    try {
      path = realpathSync(path);
    } catch {
      try {
        path = join(realpathSync(dirname(path)), basename(path));
      } catch {
        // Its folder is gone as well
      }
    }
    if (![...this.trees.values()].some((tree) => tree.covers(path))) return;
    this.ownWrites.set(path, stampOf(path));
    if (this.ownWrites.size < this.sweepOwnWritesAt) return;
    for (const written of this.ownWrites.keys()) {
      if ([...this.trees.values()].every((tree) => !tree.covers(written) || tree.hasSeen(written))) this.ownWrites.delete(written);
    }
    this.sweepOwnWritesAt = Math.max(OWN_WRITES_KEPT, 2 * this.ownWrites.size);
  }

  /** It stays known after the first question, because several watchers can watch the same file. */
  private isOwnWrite(path: string): boolean {
    const written = this.ownWrites.get(path);
    if (written === undefined) return false;
    if (written === stampOf(path)) return true;
    this.ownWrites.delete(path);
    return false;
  }

  register(input: WatcherRegisterInput): WatcherRecord {
    if (this.closed) throw new Error('WatcherRegistry is closed');
    const workspaceRoot = realpathSync(assertSafeWorkspaceDir(resolve(input.workspaceRoot)));
    const full = assertWithinWorkspace(workspaceRoot, input.path);
    let kind: WatcherKind = input.kind ?? (input.globPattern ? 'glob' : 'file');
    if (!input.kind && !input.globPattern && lookAt(full)?.isDirectory()) kind = 'directory';
    if (kind === 'glob' && !input.globPattern) throw new Error('Glob watcher requires globPattern');
    const record: WatcherRecord = {
      id: `watch_${randomUUID().slice(0, 10)}`,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      workspaceRoot,
      path: input.path,
      label: input.label ?? `Watch ${input.path}${input.globPattern ? ` (${input.globPattern})` : ''}`,
      kind,
      ...(input.globPattern ? { globPattern: input.globPattern } : {}),
      recursive: input.recursive ?? true,
      debounceMs: Math.max(0, Math.min(input.debounceMs ?? DEFAULT_DEBOUNCE_MS, MAX_DEBOUNCE_MS)),
      state: 'running',
      lastHash: null,
      updatedAt: Date.now(),
    };
    const tree = this.treeFor(record);
    this.watchers.set(record.id, record);
    this.persistRecord(record);
    if (!this.isSuspended) tree.begin('known', STEPS_AT_ONCE);
    this.onListChanged?.();
    return this.watchers.get(record.id) ?? record;
  }

  list(): WatcherRecord[] {
    if (this.closed) return [];
    this.loadFromDb();
    return [...this.watchers.values()];
  }

  /** How much it watches, and what it can't watch. */
  describe(id: string): TreeState | undefined {
    return this.trees.get(id)?.describe();
  }

  /** Give each watcher that has no project yet the one its folder belongs to. */
  assignProjects(projectOf: (workspaceRoot: string) => string | undefined): void {
    for (const watcher of this.list()) {
      if (watcher.projectId) continue;
      const projectId = projectOf(watcher.workspaceRoot);
      if (projectId) this.updateRecord(watcher.id, { projectId, updatedAt: watcher.updatedAt });
    }
  }

  get(id: string): WatcherRecord | undefined {
    if (this.closed) return undefined;
    if (!this.watchers.has(id)) this.loadFromDb();
    return this.watchers.get(id);
  }

  pause(id: string): WatcherRecord | undefined {
    if (!this.get(id)) return undefined;
    this.trees.get(id)?.end();
    return this.updateRecord(id, { state: 'paused' });
  }

  resume(id: string): WatcherRecord | undefined {
    if (!this.get(id)) return undefined;
    this.updateRecord(id, { state: 'running', lastError: undefined });
    if (!this.isSuspended) this.trees.get(id)?.begin('quiet', STEPS_AT_ONCE);
    return this.watchers.get(id);
  }

  remove(id: string): boolean {
    if (this.closed) return false;
    this.trees.get(id)?.end();
    this.trees.delete(id);
    const wasKnown = this.watchers.delete(id);
    const wasStored = this.db ? this.db.query('DELETE FROM mod_watchers WHERE id = ?').run(id).changes > 0 : false;
    if (wasKnown || wasStored) this.onListChanged?.();
    return wasKnown || wasStored;
  }

  /** The folders that the system watches for it. */
  activeHandleCount(): number {
    return this.watches?.count ?? 0;
  }

  /** Ends all watching until `reattachAllLiveWatches`. */
  detachAllLiveWatches(): void {
    this.isSuspended = true;
    for (const tree of this.trees.values()) tree.end();
  }

  reattachAllLiveWatches(): void {
    if (this.closed || !this.isSuspended) return;
    this.isSuspended = false;
    for (const [id, tree] of this.trees) {
      const record = this.watchers.get(id);
      if (record && isAtWork(record)) tree.begin('quiet', STEPS_AT_ONCE);
    }
    this.loadFromDb();
  }

  clear(): void {
    this.closed = true;
    this.detachAllLiveWatches();
    this.trees.clear();
    this.watchers.clear();
    this.ownWrites.clear();
    this.eventListeners.clear();
    this.recentEvents.length = 0;
    this.recentChanges = 0;
  }

  private treesAtWork(): [string, WatchedTree][] {
    if (this.closed) return [];
    this.loadFromDb();
    return [...this.trees].filter(([id]) => {
      const record = this.watchers.get(id);
      return record !== undefined && isAtWork(record);
    });
  }

  /** What has changed since it was told last. Nothing else goes on until everything was looked through. */
  poll(): WatcherChange[] {
    return this.treesAtWork().flatMap(([id, tree]) => this.found(id, tree.lookAtOnce()));
  }

  /** The same in steps, for all watchers side by side. When `signal` ends it, it tells what it has found until then. */
  async pollAsync(signal?: AbortSignal): Promise<WatcherChange[]> {
    const found = await Promise.all(this.treesAtWork().map(async ([id, tree]) => this.found(id, await tree.look(signal))));
    return found.flat();
  }

  /** Looks through what the system tells nothing about, and tells of what it finds. */
  async lookAgain(): Promise<void> {
    if (this.isSuspended) return;
    await Promise.all(this.treesAtWork().map(([, tree]) => tree.lookAgain()));
  }
}
