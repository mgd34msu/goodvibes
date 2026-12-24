import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  watch,
  type BigIntStats,
  type FSWatcher,
} from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  defineModule,
  StartedFromSchema,
  unrefTimer,
  type GoodVibesModule,
  type ProjectResolver,
  type SessionEvent,
  type StartedFrom,
} from '@goodvibes/contracts';
import { runSchemaMigrations } from '@goodvibes/kernel';
import { redactLocalText } from '@goodvibes/redaction';
import { MOD_WATCHERS_MIGRATIONS } from './migrations.ts';
import { assertSafeWorkspaceDir, assertWithinWorkspace } from '@goodvibes/sandbox';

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
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  readonly enableLiveWatch?: boolean | undefined;
  readonly maxWatchedPaths?: number | undefined;
  readonly maxWalkFiles?: number | undefined;
}

export const FILE_WATCHER_MAX_PATHS = 500;
export const FILE_WATCHER_MAX_WALK_FILES = 2_000;
export const ASYNC_HASH_YIELD_INTERVAL = 16;
const MAX_RETAINED_WATCHER_EVENTS = 100;
const MAX_WATCH_FILE_BYTES = 16 * 1024 * 1024;
const MAX_WATCH_FILE_BYTES_BIGINT = BigInt(MAX_WATCH_FILE_BYTES);
const WATCH_HASH_CHUNK_BYTES = 65_536;
const O_NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const O_NONBLOCK_FLAG = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;
const DEFAULT_DEBOUNCE_MS = 100;
const MAX_DEBOUNCE_MS = 60_000;
const EXCLUDED_DIRS = new Set(['.git', 'node_modules', '.goodvibes']);

function fileStamp(absPath: string): string {
  try {
    const st = lstatSync(absPath, { bigint: true, throwIfNoEntry: false });
    return st ? `${st.ino}:${st.size}:${st.mtimeNs}` : 'absent';
  } catch {
    return 'absent';
  }
}

export type FileHashProbe =
  | { readonly kind: 'file'; readonly hash: string }
  | { readonly kind: 'absent' }
  | { readonly kind: 'oversized' };

export interface ProbeRegularFileFsOps {
  readonly lstatSync: (
    path: string,
    options: { readonly bigint: true },
  ) => Pick<BigIntStats, 'isSymbolicLink' | 'isFile' | 'size' | 'ino' | 'dev'>;
  readonly openSync: (path: string, flags: number) => number;
  readonly fstatSync: (
    fd: number,
    options: { readonly bigint: true },
  ) => Pick<BigIntStats, 'isFile' | 'size' | 'ino' | 'dev'>;
  readonly readSync: (
    fd: number,
    buffer: Buffer,
    offset: number,
    length: number,
    position: number | null,
  ) => number;
  readonly closeSync: (fd: number) => void;
}

const DEFAULT_PROBE_FS_OPS: ProbeRegularFileFsOps = {
  lstatSync,
  openSync,
  fstatSync,
  readSync,
  closeSync,
};

export function probeRegularFileSafe(
  fullPath: string,
  ops: ProbeRegularFileFsOps = DEFAULT_PROBE_FS_OPS,
): FileHashProbe {
  let fd = -1;
  try {
    const pre = ops.lstatSync(fullPath, { bigint: true });
    if (pre.isSymbolicLink() || !pre.isFile()) return { kind: 'absent' };
    if (pre.size > MAX_WATCH_FILE_BYTES_BIGINT) return { kind: 'oversized' };
    fd = ops.openSync(fullPath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG | O_NONBLOCK_FLAG);
    const st = ops.fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.ino !== pre.ino || st.dev !== pre.dev) {
      return { kind: 'absent' };
    }
    if (st.size > MAX_WATCH_FILE_BYTES_BIGINT) return { kind: 'oversized' };
    const hasher = createHash('sha256');
    const buf = Buffer.allocUnsafe(WATCH_HASH_CHUNK_BYTES);
    let totalRead = 0;
    while (true) {
      const n = ops.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      totalRead += n;
      if (totalRead > MAX_WATCH_FILE_BYTES) {
        return { kind: 'oversized' };
      }
      hasher.update(buf.subarray(0, n));
    }
    return { kind: 'file', hash: hasher.digest('hex') };
  } catch {
    return { kind: 'absent' };
  } finally {
    if (fd >= 0) {
      try { ops.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function hashRegularFileSafe(fullPath: string): string | null {
  const res = probeRegularFileSafe(fullPath);
  return res.kind === 'file' ? res.hash : null;
}

/**
 * Non-blocking async regular-file SHA-256 probe using `node:fs/promises`.
 * Mirrors `probeRegularFileSafe` containment, `O_NOFOLLOW | O_NONBLOCK`, `bigint` inode/dev check,
 * and 16 MiB size cap without blocking the main event loop.
 */
export async function probeRegularFileSafeAsync(fullPath: string): Promise<FileHashProbe> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    const pre = await lstat(fullPath, { bigint: true });
    if (pre.isSymbolicLink() || !pre.isFile()) return { kind: 'absent' };
    if (pre.size > MAX_WATCH_FILE_BYTES_BIGINT) return { kind: 'oversized' };
    handle = await open(fullPath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG | O_NONBLOCK_FLAG);
    const st = await handle.stat({ bigint: true });
    if (!st.isFile() || st.ino !== pre.ino || st.dev !== pre.dev) {
      return { kind: 'absent' };
    }
    if (st.size > MAX_WATCH_FILE_BYTES_BIGINT) return { kind: 'oversized' };
    const hasher = createHash('sha256');
    const buf = Buffer.allocUnsafe(WATCH_HASH_CHUNK_BYTES);
    let totalRead = 0;
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
      if (totalRead > MAX_WATCH_FILE_BYTES) {
        return { kind: 'oversized' };
      }
      hasher.update(buf.subarray(0, bytesRead));
    }
    return { kind: 'file', hash: hasher.digest('hex') };
  } catch {
    return { kind: 'absent' };
  } finally {
    if (handle !== null) {
      try { await handle.close(); } catch { /* ignore */ }
    }
  }
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolveImmediate) => {
    setImmediate(resolveImmediate);
  });
}

function toPosixRelative(root: string, absPath: string): string {
  return relative(root, absPath).split(sep).join('/');
}

function isExcludedRelative(relPath: string): boolean {
  if (!relPath) return false;
  const parts = relPath.split('/');
  for (const part of parts) {
    if (EXCLUDED_DIRS.has(part)) return true;
  }
  return false;
}

function inferEventKind(previousHash: string | null, currentHash: string | null): WatcherEventKind {
  if (previousHash === null && currentHash !== null) return 'created';
  if (previousHash !== null && currentHash === null) return 'deleted';
  return 'modified';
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

function parseWatcherKind(raw: string | undefined): WatcherKind {
  if (raw === 'directory' || raw === 'glob') return raw;
  return 'file';
}

function parseWatcherState(raw: string | undefined): WatcherState {
  if (raw === 'paused' || raw === 'degraded' || raw === 'stopped' || raw === 'failed') return raw;
  return 'running';
}

export class WatcherRegistry {
  private readonly watchers = new Map<string, WatcherRecord>();
  /** Per-watcher tracked file hashes (absPath -> sha256 | null) for directory/glob watchers. */
  private readonly fileHashes = new Map<string, Map<string, string | null>>();
  /** Monotonic mutation counter per watcherId for `fileHashes`, preventing stale async poll overwrites. */
  private readonly hashEpoch = new Map<string, number>();
  /** Active OS FSWatcher handles per watcherId (watchedPath -> FSWatcher). */
  private readonly liveHandles = new Map<string, Map<string, FSWatcher>>();
  /** Pending debounce timers keyed by `${watcherId}::${absPath}`. */
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Per-watcher async evaluation chains preventing concurrent hash races on the same watcher. */
  private readonly asyncEvalChains = new Map<string, Promise<void>>();
  /** macOS FSEvents async startup reconciliation timers keyed by `${watcherId}::${tag}`. */
  private readonly startupReconcileTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Own-write state stamps keyed by canonical absolute path. */
  private readonly ownWrites = new Map<string, string>();
  /** Compiled Bun.Glob instances per watcherId. */
  private readonly compiledGlobs = new Map<string, Bun.Glob>();
  /** Event bus listeners observing watcher changes independently of mod-triggers. */
  private readonly eventListeners = new Set<WatcherEventListener>();
  /** Bounded ring buffer of recent watcher change events. */
  private readonly recentEvents: WatcherChangeEvent[] = [];
  private readonly db?: Database | undefined;
  private readonly onChanges?: ((changes: readonly WatcherChange[]) => Promise<void> | void) | undefined;
  private readonly onChange?: ((change: WatcherChange) => Promise<void> | void) | undefined;
  private readonly publishWatcherEvent?: ((event: WatcherChangeEvent) => Promise<void> | void) | undefined;
  private readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  private readonly enableLiveWatch: boolean;
  private readonly maxWatchedPaths: number;
  private readonly maxWalkFiles: number;
  private closed = false;
  private liveWatchesSuspended = false;
  private liveWatchEpoch = 0;

  constructor(db?: Database, options?: WatcherRegistryOptions) {
    this.db = db;
    this.onChanges = options?.onChanges;
    this.onChange = options?.onChange;
    this.publishWatcherEvent = options?.publishWatcherEvent;
    this.getExtraSecrets = options?.getExtraSecrets;
    this.enableLiveWatch = options?.enableLiveWatch ?? true;
    this.maxWatchedPaths = Math.max(1, Math.min(options?.maxWatchedPaths ?? FILE_WATCHER_MAX_PATHS, FILE_WATCHER_MAX_PATHS));
    this.maxWalkFiles = Math.max(1, Math.min(options?.maxWalkFiles ?? FILE_WATCHER_MAX_WALK_FILES, 10_000));
    if (db) {
      this.ensureSchema(db);
      this.loadFromDb();
    }
  }

  private extraSecrets(): readonly string[] | undefined {
    return this.getExtraSecrets?.();
  }

  subscribe(listener: WatcherEventListener): () => void {
    if (this.closed) return () => {};
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  getRecentEvents(limit = 50): readonly WatcherChangeEvent[] {
    const cap = Math.max(1, Math.min(limit, MAX_RETAINED_WATCHER_EVENTS));
    return this.recentEvents.slice(-cap);
  }

  emitChanges(changes: readonly WatcherChange[]): void {
    if (this.closed || changes.length === 0) return;
    const event: WatcherChangeEvent = {
      type: 'watcher.changed',
      timestamp: Date.now(),
      changes,
    };
    this.recentEvents.push(event);
    if (this.recentEvents.length > MAX_RETAINED_WATCHER_EVENTS) {
      this.recentEvents.splice(0, this.recentEvents.length - MAX_RETAINED_WATCHER_EVENTS);
    }
    if (this.onChanges) {
      const cb = this.onChanges;
      void Promise.resolve().then(() => cb(changes)).catch(() => {});
    }
    if (this.onChange) {
      const cb = this.onChange;
      for (const change of changes) {
        void Promise.resolve().then(() => cb(change)).catch(() => {});
      }
    }
    if (this.publishWatcherEvent) {
      const cb = this.publishWatcherEvent;
      void Promise.resolve().then(() => cb(event)).catch(() => {});
    }
    for (const listener of [...this.eventListeners]) {
      void Promise.resolve().then(() => listener(event)).catch(() => {});
    }
  }

  /** True when a watcher is degraded or has no live OS `fs.watch` handles attached and therefore needs periodic fallback scans. */
  isWatcherDegradedOrUnwatched(id: string): boolean {
    if (this.closed || this.liveWatchesSuspended) return false;
    const record = this.watchers.get(id);
    if (!record || record.state === 'paused' || record.state === 'stopped') return false;
    if (record.state === 'degraded') return true;
    const handles = this.liveHandles.get(id);
    return !handles || handles.size === 0;
  }

  private ensureSchema(db: Database): void {
    runSchemaMigrations(db, 'mod-watchers', MOD_WATCHERS_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });
  }

  private totalKernelWatchCount(): number {
    let total = 0;
    for (const map of this.liveHandles.values()) {
      total += map.size;
    }
    return total;
  }

  private loadFromDb(): void {
    if (this.closed || !this.db) return;
    const rows = this.db.query<WatcherDbRow, []>(
      `SELECT id, project_id, workspace_root, path, label, kind, glob_pattern, recursive, debounce_ms, state, last_hash, last_event_at, last_error, updated_at
       FROM mod_watchers ORDER BY updated_at DESC, rowid DESC`,
    ).all();
    const extra = this.extraSecrets();
    for (const r of rows) {
      if (this.watchers.has(r.id)) continue;
      const record: WatcherRecord = {
        id: r.id,
        ...(r.project_id ? { projectId: r.project_id } : {}),
        workspaceRoot: r.workspace_root,
        path: r.path,
        label: redactLocalText(r.label, extra),
        kind: parseWatcherKind(r.kind),
        ...(r.glob_pattern ? { globPattern: r.glob_pattern } : {}),
        recursive: r.recursive !== 0,
        debounceMs: Math.max(0, Math.min(r.debounce_ms, MAX_DEBOUNCE_MS)),
        state: parseWatcherState(r.state),
        lastHash: r.last_hash,
        ...(r.last_event_at !== null ? { lastEventAt: r.last_event_at } : {}),
        ...(r.last_error !== null ? { lastError: redactLocalText(r.last_error, extra) } : {}),
        updatedAt: r.updated_at,
      };
      this.watchers.set(r.id, record);
      if (record.globPattern) {
        this.compiledGlobs.set(record.id, new Bun.Glob(record.globPattern));
      }
      if (record.kind !== 'file') {
        this.snapshotDirectoryHashes(record);
      }
      if (this.enableLiveWatch && !this.closed && (record.state === 'running' || record.state === 'degraded')) {
        this.attachLiveWatches(record);
      }
    }
  }

  private persistRecord(record: WatcherRecord): void {
    if (this.closed || !this.db) return;
    const extra = this.extraSecrets();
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
        redactLocalText(record.label, extra),
        record.kind,
        record.globPattern ?? null,
        record.recursive ? 1 : 0,
        record.debounceMs,
        record.state,
        record.lastHash,
        record.lastEventAt ?? null,
        record.lastError !== undefined ? redactLocalText(record.lastError, extra) : null,
        record.updatedAt,
      );
    } catch (err) {
      if (this.closed || (err instanceof Error && /closed/i.test(err.message))) return;
      throw err;
    }
  }

  private updateRecord(id: string, patch: Partial<Omit<WatcherRecord, 'id' | 'workspaceRoot' | 'path'>>): WatcherRecord | undefined {
    if (this.closed) return undefined;
    const existing = this.watchers.get(id);
    if (!existing) return undefined;
    const extra = this.extraSecrets();
    const sanitizedPatch: Partial<Omit<WatcherRecord, 'id' | 'workspaceRoot' | 'path'>> = {
      ...patch,
      ...(patch.label !== undefined ? { label: redactLocalText(patch.label, extra) } : {}),
      ...(patch.lastError !== undefined ? { lastError: redactLocalText(patch.lastError, extra) } : {}),
    };
    const next: WatcherRecord = {
      ...existing,
      ...sanitizedPatch,
      updatedAt: patch.updatedAt ?? Date.now(),
    };
    this.watchers.set(id, next);
    this.persistRecord(next);
    return next;
  }

  /**
   * Record that our own tool just wrote/edited/deleted `absPath`.
   * State-based (inode + size + mtimeNs), not time-based: if the watcher observes
   * the file in that exact state, it updates its hash silently without firing an external change.
   */
  noteOwnWrite(absPath: string): void {
    const resolved = resolve(absPath);
    let canonical = resolved;
    try {
      canonical = realpathSync(resolved);
    } catch {
      try {
        canonical = join(realpathSync(dirname(resolved)), basename(resolved));
      } catch {
        // Deleted or not yet created; use resolved path
      }
    }
    const stamp = fileStamp(canonical);
    this.ownWrites.set(canonical, stamp);
    if (canonical !== resolved) {
      this.ownWrites.set(resolved, stamp);
    }
    // Bound map size to avoid unbounded memory growth
    while (this.ownWrites.size > this.maxWatchedPaths * 2) {
      const oldest = this.ownWrites.keys().next().value;
      if (oldest === undefined) break;
      this.ownWrites.delete(oldest);
    }
  }

  /**
   * Check whether `fullPath` is still in the exact state written by our own tool.
   * Keeps the stamp intact while the file matches so multiple overlapping watchers
   * (e.g. a file watcher + a glob watcher) all suppress the own write; evicts as soon
   * as an external writer changes the file's stamp.
   */
  private isOwnWrite(fullPath: string): boolean {
    const expected = this.ownWrites.get(fullPath);
    if (expected === undefined) return false;
    const current = fileStamp(fullPath);
    if (current === expected) {
      return true;
    }
    // File has since been modified again by an external writer — clear stale stamp
    this.ownWrites.delete(fullPath);
    return false;
  }

  private matchesWatcher(record: WatcherRecord, fullPath: string): boolean {
    let baseDir: string;
    try {
      baseDir = assertWithinWorkspace(record.workspaceRoot, record.path);
    } catch {
      return false;
    }
    const relFromBase = toPosixRelative(baseDir, fullPath);
    if (!relFromBase || relFromBase === '..' || relFromBase.startsWith('../') || isAbsolute(relFromBase)) return false;
    const relFromRoot = toPosixRelative(record.workspaceRoot, fullPath);
    if (isExcludedRelative(relFromRoot) || isExcludedRelative(relFromBase)) return false;
    if (!record.recursive && relFromBase.includes('/')) return false;
    if (record.kind === 'glob' && record.globPattern) {
      const glob = this.compiledGlobs.get(record.id) ?? new Bun.Glob(record.globPattern);
      this.compiledGlobs.set(record.id, glob);
      return glob.match(relFromBase) || glob.match(relFromRoot);
    }
    return true;
  }

  private walkDirectoryFiles(
    record: WatcherRecord,
    dirPath: string,
    prevMap?: ReadonlyMap<string, string | null>,
  ): { readonly map: Map<string, string | null>; readonly truncated: boolean } {
    const result = new Map<string, string | null>();
    const queue: string[] = [dirPath];
    let visitedDirs = 0;
    let hashedFiles = 0;
    let truncated = false;
    while (queue.length > 0 && visitedDirs < this.maxWatchedPaths) {
      if (hashedFiles >= this.maxWalkFiles) {
        truncated = true;
        break;
      }
      const current = queue.shift()!;
      visitedDirs += 1;
      let entries;
      try {
        entries = readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (EXCLUDED_DIRS.has(entry.name)) continue;
        const childPath = join(current, entry.name);
        let safeChild: string;
        try {
          safeChild = assertWithinWorkspace(record.workspaceRoot, childPath);
        } catch {
          continue;
        }
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (record.recursive) queue.push(safeChild);
          continue;
        }
        if (entry.isFile() && this.matchesWatcher(record, safeChild)) {
          if (hashedFiles >= this.maxWalkFiles) {
            truncated = true;
            break;
          }
          hashedFiles += 1;
          const probe = probeRegularFileSafe(safeChild);
          if (probe.kind === 'oversized') {
            const prev = prevMap?.get(safeChild);
            if (prev !== undefined) result.set(safeChild, prev);
          } else if (probe.kind === 'file') {
            result.set(safeChild, probe.hash);
          }
        }
      }
    }
    if (queue.length > 0) truncated = true;
    return { map: result, truncated };
  }

  private async walkDirectoryFilesAsync(
    record: WatcherRecord,
    dirPath: string,
    prevMap?: ReadonlyMap<string, string | null>,
    onYield?: (hashedCount: number) => void,
  ): Promise<{ readonly map: Map<string, string | null>; readonly truncated: boolean; readonly yields: number }> {
    const result = new Map<string, string | null>();
    const queue: string[] = [dirPath];
    let visitedDirs = 0;
    let hashedFiles = 0;
    let yields = 0;
    let truncated = false;
    while (queue.length > 0 && visitedDirs < this.maxWatchedPaths) {
      if (this.closed) {
        truncated = true;
        break;
      }
      if (hashedFiles >= this.maxWalkFiles) {
        truncated = true;
        break;
      }
      const current = queue.shift()!;
      visitedDirs += 1;
      let entries;
      try {
        entries = await readdir(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (this.closed) {
          truncated = true;
          break;
        }
        if (EXCLUDED_DIRS.has(entry.name)) continue;
        const childPath = join(current, entry.name);
        let safeChild: string;
        try {
          safeChild = assertWithinWorkspace(record.workspaceRoot, childPath);
        } catch {
          continue;
        }
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (record.recursive) queue.push(safeChild);
          continue;
        }
        if (entry.isFile() && this.matchesWatcher(record, safeChild)) {
          if (hashedFiles >= this.maxWalkFiles) {
            truncated = true;
            break;
          }
          hashedFiles += 1;
          const probe = await probeRegularFileSafeAsync(safeChild);
          if (probe.kind === 'oversized') {
            const prev = prevMap?.get(safeChild);
            if (prev !== undefined) result.set(safeChild, prev);
          } else if (probe.kind === 'file') {
            result.set(safeChild, probe.hash);
          }
          if (hashedFiles % ASYNC_HASH_YIELD_INTERVAL === 0) {
            yields += 1;
            onYield?.(hashedFiles);
            await yieldToEventLoop();
          }
        }
      }
    }
    if (queue.length > 0) truncated = true;
    return { map: result, truncated, yields };
  }

  private bumpHashEpoch(watcherId: string): void {
    this.hashEpoch.set(watcherId, (this.hashEpoch.get(watcherId) ?? 0) + 1);
  }

  private snapshotDirectoryHashes(record: WatcherRecord): Map<string, string | null> {
    try {
      assertSafeWorkspaceDir(record.workspaceRoot);
      const baseDir = assertWithinWorkspace(record.workspaceRoot, record.path);
      const { map } = this.walkDirectoryFiles(record, baseDir);
      this.fileHashes.set(record.id, map);
      this.bumpHashEpoch(record.id);
      return map;
    } catch {
      const empty = new Map<string, string | null>();
      this.fileHashes.set(record.id, empty);
      this.bumpHashEpoch(record.id);
      return empty;
    }
  }

  register(input: WatcherRegisterInput): WatcherRecord {
    if (this.closed) {
      throw new Error('WatcherRegistry is closed');
    }
    const safeRoot = assertSafeWorkspaceDir(resolve(input.workspaceRoot));
    const canonicalRoot = realpathSync(safeRoot);
    const full = assertWithinWorkspace(canonicalRoot, input.path);
    const id = `watch_${randomUUID().slice(0, 10)}`;

    let kind: WatcherKind = input.kind ?? (input.globPattern ? 'glob' : 'file');
    if (!input.kind && !input.globPattern) {
      try {
        if (lstatSync(full).isDirectory()) {
          kind = 'directory';
        }
      } catch {
        // Non-existent target defaults to 'file'
      }
    }
    if (kind === 'glob' && !input.globPattern) {
      throw new Error('Glob watcher requires globPattern');
    }

    const debounceMs = Math.max(0, Math.min(input.debounceMs ?? DEFAULT_DEBOUNCE_MS, MAX_DEBOUNCE_MS));
    const recursive = input.recursive ?? true;
    const lexicalTarget = this.resolveLexicalFileTarget(canonicalRoot, input.path);
    let initialHash: string | null = null;
    if (kind === 'file' && lexicalTarget && this.isWatchableRegularFile(canonicalRoot, lexicalTarget)) {
      try {
        const canonicalFile = assertWithinWorkspace(canonicalRoot, lexicalTarget);
        if (this.isWatchableRegularFile(canonicalRoot, canonicalFile)) {
          initialHash = hashRegularFileSafe(canonicalFile);
        }
      } catch {
        initialHash = null;
      }
    }
    const record: WatcherRecord = {
      id,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      workspaceRoot: canonicalRoot,
      path: input.path,
      label: redactLocalText(input.label ?? `Watch ${input.path}${input.globPattern ? ` (${input.globPattern})` : ''}`, this.extraSecrets()),
      kind,
      ...(input.globPattern ? { globPattern: input.globPattern } : {}),
      recursive,
      debounceMs,
      state: 'running',
      lastHash: initialHash,
      updatedAt: Date.now(),
    };
    const compiledGlob = record.globPattern ? new Bun.Glob(record.globPattern) : undefined;
    this.persistRecord(record);
    this.watchers.set(id, record);
    if (compiledGlob) {
      this.compiledGlobs.set(id, compiledGlob);
    }
    if (kind !== 'file') {
      this.snapshotDirectoryHashes(record);
    }

    if (this.enableLiveWatch && !this.closed) {
      this.attachLiveWatches(record);
    }
    return this.watchers.get(id) ?? record;
  }

  list(): WatcherRecord[] {
    if (this.closed) return [];
    this.loadFromDb();
    return [...this.watchers.values()];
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
    this.loadFromDb();
    return this.watchers.get(id);
  }

  pause(id: string): WatcherRecord | undefined {
    if (this.closed) return undefined;
    this.loadFromDb();
    const record = this.watchers.get(id);
    if (!record) return undefined;
    this.detachLiveWatches(id);
    return this.updateRecord(id, { state: 'paused' });
  }

  resume(id: string): WatcherRecord | undefined {
    if (this.closed) return undefined;
    this.loadFromDb();
    const record = this.watchers.get(id);
    if (!record) return undefined;
    const updated = this.updateRecord(id, { state: 'running', lastError: undefined });
    if (updated && this.enableLiveWatch && !this.closed) {
      this.attachLiveWatches(updated);
    }
    return this.watchers.get(id);
  }

  remove(id: string): boolean {
    if (this.closed) return false;
    this.detachLiveWatches(id);
    this.fileHashes.delete(id);
    this.hashEpoch.delete(id);
    this.compiledGlobs.delete(id);
    const removedMem = this.watchers.delete(id);
    const removedDb = this.db ? this.db.query('DELETE FROM mod_watchers WHERE id = ?').run(id).changes > 0 : false;
    return removedMem || removedDb;
  }

  activeHandleCount(): number {
    return this.totalKernelWatchCount();
  }

  /**
   * Release all OS FSWatcher handles and pending timers without permanently closing the registry.
   * Used when disposing a module that wraps an externally injected `WatcherRegistry` so re-enabling works.
   */
  detachAllLiveWatches(): void {
    this.liveWatchesSuspended = true;
    this.liveWatchEpoch += 1;
    for (const id of [...this.liveHandles.keys()]) {
      this.detachLiveWatches(id);
    }
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    for (const timer of this.startupReconcileTimers.values()) {
      clearTimeout(timer);
    }
    this.startupReconcileTimers.clear();
  }

  /** Re-attach live OS FSWatcher handles for active watchers on a non-closed registry. */
  reattachAllLiveWatches(): void {
    if (this.closed) return;
    this.liveWatchesSuspended = false;
    if (!this.enableLiveWatch) return;
    this.loadFromDb();
    for (const record of this.watchers.values()) {
      if ((record.state === 'running' || record.state === 'degraded') && (this.liveHandles.get(record.id)?.size ?? 0) === 0) {
        this.attachLiveWatches(record);
      }
    }
  }

  clear(): void {
    this.closed = true;
    this.detachAllLiveWatches();
    this.asyncEvalChains.clear();
    this.watchers.clear();
    this.fileHashes.clear();
    this.hashEpoch.clear();
    this.compiledGlobs.clear();
    this.ownWrites.clear();
    this.eventListeners.clear();
    this.recentEvents.length = 0;
  }

  private detachLiveWatches(watcherId: string): void {
    const handles = this.liveHandles.get(watcherId);
    if (handles) {
      for (const h of handles.values()) {
        try { h.close(); } catch { /* already closed */ }
      }
      handles.clear();
      this.liveHandles.delete(watcherId);
    }
    const prefix = `${watcherId}::`;
    for (const [key, timer] of [...this.debounceTimers.entries()]) {
      if (key.startsWith(prefix)) {
        clearTimeout(timer);
        this.debounceTimers.delete(key);
      }
    }
    for (const [key, timer] of [...this.startupReconcileTimers.entries()]) {
      if (key.startsWith(prefix)) {
        clearTimeout(timer);
        this.startupReconcileTimers.delete(key);
      }
    }
  }

  private resolveLexicalFileTarget(workspaceRoot: string, targetPath: string): string | null {
    const candidate = isAbsolute(targetPath) ? resolve(targetPath) : resolve(workspaceRoot, targetPath);
    const rel = relative(workspaceRoot, candidate);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      return null;
    }
    return candidate;
  }

  private attachLiveWatches(record: WatcherRecord): void {
    if (this.closed || this.liveWatchesSuspended || record.state === 'paused' || record.state === 'stopped') return;
    this.detachLiveWatches(record.id);
    const handles = new Map<string, FSWatcher>();
    this.liveHandles.set(record.id, handles);

    try {
      assertSafeWorkspaceDir(record.workspaceRoot);
      if (record.kind === 'file') {
        const lexicalTarget = this.resolveLexicalFileTarget(record.workspaceRoot, record.path);
        const targetPath = lexicalTarget ?? assertWithinWorkspace(record.workspaceRoot, record.path);
        this.attachFileWatch(record, targetPath, handles);
      } else {
        const targetPath = assertWithinWorkspace(record.workspaceRoot, record.path);
        this.attachDirectoryWatchTree(record, targetPath, handles);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.updateRecord(record.id, { state: 'degraded', lastError: msg });
    } finally {
      if (handles.size === 0 && this.liveHandles.get(record.id) === handles) {
        this.liveHandles.delete(record.id);
      }
    }
  }

  private attachSingleHandle(
    record: WatcherRecord,
    watchTarget: string,
    handles: Map<string, FSWatcher>,
    listener: (eventType: string, filename: string | null) => void,
  ): boolean {
    if (this.closed || this.liveWatchesSuspended || this.liveHandles.get(record.id) !== handles) return false;
    if (handles.has(watchTarget)) return true;
    if (this.totalKernelWatchCount() >= this.maxWatchedPaths) {
      this.updateRecord(record.id, {
        state: 'degraded',
        lastError: `Kernel watch cap (${this.maxWatchedPaths}) reached; falling back to polling for remaining paths`,
      });
      return false;
    }
    try {
      const w = watch(watchTarget, { persistent: false }, (eventType, filename) => {
        if (
          this.closed
          || this.liveWatchesSuspended
          || this.liveHandles.get(record.id) !== handles
          || handles.get(watchTarget) !== w
        ) {
          return;
        }
        const current = this.watchers.get(record.id);
        if (!current || current.state === 'paused' || current.state === 'stopped') return;
        try {
          listener(eventType, typeof filename === 'string' ? filename : null);
        } catch (err) {
          if (
            this.closed
            || this.liveWatchesSuspended
            || this.liveHandles.get(record.id) !== handles
            || handles.get(watchTarget) !== w
          ) {
            return;
          }
          const msg = err instanceof Error ? err.message : String(err);
          this.updateRecord(record.id, { state: 'degraded', lastError: msg });
        }
      });
      handles.set(watchTarget, w);
      w.on('error', (err) => {
        try { w.close(); } catch { /* ignore */ }
        if (
          this.closed
          || this.liveWatchesSuspended
          || this.liveHandles.get(record.id) !== handles
          || handles.get(watchTarget) !== w
        ) {
          return;
        }
        handles.delete(watchTarget);
        const msg = redactLocalText(err instanceof Error ? err.message : String(err), this.extraSecrets());
        this.updateRecord(record.id, { state: 'degraded', lastError: msg });
        if (record.kind !== 'file') {
          this.scheduleDirectoryRescan(record.id, watchTarget);
        }
      });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.updateRecord(record.id, { state: 'degraded', lastError: msg });
      return false;
    }
  }

  private isWatchableRegularFile(workspaceRoot: string, fullPath: string): boolean {
    try {
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink() || !st.isFile()) return false;
      assertWithinWorkspace(workspaceRoot, fullPath);
      return true;
    } catch {
      return false;
    }
  }

  private isWatchableDirectory(workspaceRoot: string, dirPath: string): boolean {
    try {
      const st = lstatSync(dirPath);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
      assertWithinWorkspace(workspaceRoot, dirPath);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * On macOS, Bun's `fs.watch` uses FSEvents which initializes asynchronously after returning,
   * so filesystem mutations executed immediately after attach can race ahead of stream start.
   * Schedule a single unref'd post-attach reconciliation check on darwin so no startup mutation is missed.
   */
  private scheduleDarwinStartupReconcile(watcherId: string, tag: string, fn: () => void): void {
    if (process.platform !== 'darwin' || this.closed || this.liveWatchesSuspended) return;
    const key = `${watcherId}::${tag}`;
    const prev = this.startupReconcileTimers.get(key);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.startupReconcileTimers.delete(key);
      if (this.closed || this.liveWatchesSuspended) return;
      const current = this.watchers.get(watcherId);
      if (!current || current.state === 'paused' || current.state === 'stopped') return;
      fn();
    }, 60);
    unrefTimer(timer);
    this.startupReconcileTimers.set(key, timer);
  }

  private attachFileWatch(record: WatcherRecord, fullPath: string, handles: Map<string, FSWatcher>): void {
    if (this.closed || this.liveHandles.get(record.id) !== handles) return;
    const parentDir = dirname(fullPath);
    const baseName = basename(fullPath);

    if (this.isWatchableRegularFile(record.workspaceRoot, fullPath)) {
      this.attachSingleHandle(record, fullPath, handles, (eventType) => {
        if (this.closed || this.liveHandles.get(record.id) !== handles) return;
        if (eventType === 'rename' || !this.isWatchableRegularFile(record.workspaceRoot, fullPath)) {
          // Atomic rename, deletion, or symlink replacement: close old inode handle and re-attach safely
          const existing = handles.get(fullPath);
          if (existing) {
            try { existing.close(); } catch { /* ignore */ }
            handles.delete(fullPath);
          }
          if (this.isWatchableRegularFile(record.workspaceRoot, fullPath)) {
            this.attachFileWatch(record, fullPath, handles);
          } else if (this.isWatchableDirectory(record.workspaceRoot, parentDir)) {
            this.attachParentFallbackWatch(record, parentDir, baseName, fullPath, handles);
          } else if (handles.size === 0) {
            this.updateRecord(record.id, {
              state: 'degraded',
              lastError: `Watch target and parent directory no longer exist: ${parentDir}`,
            });
          }
        }
        this.schedulePathCheck(record.id, fullPath);
      });
      this.scheduleDarwinStartupReconcile(record.id, `file:${fullPath}`, () => {
        if (this.closed || this.liveHandles.get(record.id) !== handles) return;
        if (!this.isWatchableRegularFile(record.workspaceRoot, fullPath)) {
          const existing = handles.get(fullPath);
          if (existing) {
            try { existing.close(); } catch { /* ignore */ }
            handles.delete(fullPath);
          }
          if (this.isWatchableDirectory(record.workspaceRoot, parentDir)) {
            this.attachParentFallbackWatch(record, parentDir, baseName, fullPath, handles);
          } else if (handles.size === 0) {
            this.updateRecord(record.id, {
              state: 'degraded',
              lastError: `Watch target and parent directory no longer exist: ${parentDir}`,
            });
          }
        }
        this.schedulePathCheck(record.id, fullPath);
      });
    } else if (this.isWatchableDirectory(record.workspaceRoot, parentDir)) {
      this.attachParentFallbackWatch(record, parentDir, baseName, fullPath, handles);
    } else {
      this.updateRecord(record.id, { state: 'degraded', lastError: `Watch target parent directory does not exist: ${parentDir}` });
    }
  }

  private attachParentFallbackWatch(
    record: WatcherRecord,
    parentDir: string,
    baseName: string,
    fullPath: string,
    handles: Map<string, FSWatcher>,
  ): void {
    if (this.closed || this.liveHandles.get(record.id) !== handles) return;
    this.attachSingleHandle(record, parentDir, handles, (_eventType, filename) => {
      if (this.closed || this.liveHandles.get(record.id) !== handles) return;
      if (this.isWatchableRegularFile(record.workspaceRoot, fullPath)) {
        const parentHandle = handles.get(parentDir);
        if (parentHandle) {
          try { parentHandle.close(); } catch { /* ignore */ }
          handles.delete(parentDir);
        }
        this.attachFileWatch(record, fullPath, handles);
        this.schedulePathCheck(record.id, fullPath);
        return;
      }
      if (!this.isWatchableDirectory(record.workspaceRoot, parentDir)) {
        const parentHandle = handles.get(parentDir);
        if (parentHandle) {
          try { parentHandle.close(); } catch { /* ignore */ }
          handles.delete(parentDir);
        }
        if (handles.size === 0) {
          this.updateRecord(record.id, {
            state: 'degraded',
            lastError: `Watch target parent directory no longer exists: ${parentDir}`,
          });
        }
        this.schedulePathCheck(record.id, fullPath);
        return;
      }
      if (!filename || filename === baseName) {
        this.schedulePathCheck(record.id, fullPath);
      }
    });
    this.scheduleDarwinStartupReconcile(record.id, `parent:${fullPath}`, () => {
      if (this.closed || this.liveHandles.get(record.id) !== handles) return;
      if (this.isWatchableRegularFile(record.workspaceRoot, fullPath)) {
        const parentHandle = handles.get(parentDir);
        if (parentHandle) {
          try { parentHandle.close(); } catch { /* ignore */ }
          handles.delete(parentDir);
        }
        this.attachFileWatch(record, fullPath, handles);
        this.schedulePathCheck(record.id, fullPath);
      } else {
        this.schedulePathCheck(record.id, fullPath);
      }
    });
  }

  private attachDirectoryWatchTree(record: WatcherRecord, rootDir: string, handles: Map<string, FSWatcher>): void {
    if (this.closed || this.liveHandles.get(record.id) !== handles) return;
    if (!this.isWatchableDirectory(record.workspaceRoot, rootDir)) {
      this.updateRecord(record.id, { state: 'degraded', lastError: `Watch directory does not exist: ${rootDir}` });
      return;
    }
    const queue: string[] = [rootDir];
    const visited = new Set<string>([rootDir]);
    while (queue.length > 0) {
      const dir = queue.shift()!;
      const attached = this.attachSingleHandle(record, dir, handles, (_eventType, filename) => {
        if (this.closed || this.liveHandles.get(record.id) !== handles) return;
        if (!filename) {
          if (!this.isWatchableDirectory(record.workspaceRoot, dir)) {
            const dead = handles.get(dir);
            if (dead) {
              try { dead.close(); } catch { /* ignore */ }
              handles.delete(dir);
            }
            if (handles.size === 0) {
              this.updateRecord(record.id, {
                state: 'degraded',
                lastError: `Watch directory no longer exists: ${dir}`,
              });
            }
          }
          this.scheduleDirectoryRescan(record.id, dir);
          return;
        }
        const candidate = join(dir, filename);
        let lexStat;
        try {
          lexStat = lstatSync(candidate, { throwIfNoEntry: false });
        } catch {
          return;
        }
        if (lexStat?.isSymbolicLink()) {
          // If a previously watched real subdirectory (or descendant) was replaced by a symlink,
          // cancel pending per-path debounce timers under candidate, prune its handles,
          // and rescan if any handles were pruned OR a tracked regular file was replaced by a symlink.
          this.cancelDebounceTimersForPath(record.id, candidate);
          let pruned = false;
          for (const [watchedDir, h] of [...handles.entries()]) {
            if (watchedDir === candidate || watchedDir.startsWith(`${candidate}${sep}`)) {
              try { h.close(); } catch { /* ignore */ }
              handles.delete(watchedDir);
              pruned = true;
            }
          }
          if (handles.size === 0) {
            this.updateRecord(record.id, {
              state: 'degraded',
              lastError: 'Watch root directory replaced by symlink; waiting for recovery',
            });
          }
          if (pruned || this.fileHashes.get(record.id)?.has(candidate)) {
            this.scheduleDirectoryRescan(record.id, dir);
          }
          return;
        }
        let safeCandidate: string;
        try {
          safeCandidate = assertWithinWorkspace(record.workspaceRoot, candidate);
        } catch {
          return;
        }
        // If a new non-symlink subdirectory appeared within baseDir and we are recursive, watch it too
        if (record.recursive) {
          if (lexStat) {
            if (lexStat.isDirectory() && safeCandidate === candidate) {
              const rel = toPosixRelative(record.workspaceRoot, safeCandidate);
              let inWatchedBase = false;
              try {
                const baseDir = assertWithinWorkspace(record.workspaceRoot, record.path);
                const relFromBase = toPosixRelative(baseDir, safeCandidate);
                inWatchedBase = Boolean(relFromBase) && relFromBase !== '..' && !relFromBase.startsWith('../');
              } catch {
                inWatchedBase = false;
              }
              if (inWatchedBase && !isExcludedRelative(rel) && !handles.has(safeCandidate)) {
                this.attachDirectoryWatchTree(record, safeCandidate, handles);
                this.scheduleDirectoryRescan(record.id, safeCandidate);
              }
              return;
            }
          } else {
            // Deleted subdirectory or file: prune dead subdir/descendant handles, cancel pending timers & rescan
            let pruned = false;
            for (const [watchedDir, h] of [...handles.entries()]) {
              if (watchedDir === safeCandidate || watchedDir.startsWith(`${safeCandidate}${sep}`)) {
                try { h.close(); } catch { /* ignore */ }
                handles.delete(watchedDir);
                pruned = true;
              }
            }
            if (pruned) {
              if (handles.size === 0) {
                this.updateRecord(record.id, {
                  state: 'degraded',
                  lastError: `Watch root directory no longer exists: ${safeCandidate}`,
                });
              }
              this.cancelDebounceTimersForPath(record.id, candidate);
              if (safeCandidate !== candidate) {
                this.cancelDebounceTimersForPath(record.id, safeCandidate);
              }
              this.scheduleDirectoryRescan(record.id, dir);
              return;
            }
            if (!this.isWatchableDirectory(record.workspaceRoot, dir)) {
              for (const [watchedDir, h] of [...handles.entries()]) {
                if (watchedDir === dir || watchedDir.startsWith(`${dir}${sep}`)) {
                  try { h.close(); } catch { /* ignore */ }
                  handles.delete(watchedDir);
                }
              }
              this.cancelDebounceTimersForPath(record.id, dir);
              if (handles.size === 0) {
                this.updateRecord(record.id, {
                  state: 'degraded',
                  lastError: `Watch directory no longer exists: ${dir}`,
                });
              }
              this.scheduleDirectoryRescan(record.id, dirname(dir));
              return;
            }
          }
        }
        if (this.matchesWatcher(record, safeCandidate)) {
          this.schedulePathCheck(record.id, safeCandidate);
        }
      });
      if (!attached) break;

      if (record.recursive) {
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (EXCLUDED_DIRS.has(entry.name) || entry.isSymbolicLink() || !entry.isDirectory()) continue;
          const childDir = join(dir, entry.name);
          try {
            const safeChild = assertWithinWorkspace(record.workspaceRoot, childDir);
            if (!visited.has(safeChild)) {
              visited.add(safeChild);
              queue.push(safeChild);
            }
          } catch {
            // Escaped symlink — skip
          }
        }
      }
    }
    this.scheduleDarwinStartupReconcile(record.id, `dir:${rootDir}`, () => {
      if (this.closed || this.liveHandles.get(record.id) !== handles) return;
      for (const [watchedDir, h] of [...handles.entries()]) {
        if (!this.isWatchableDirectory(record.workspaceRoot, watchedDir)) {
          try { h.close(); } catch { /* ignore */ }
          handles.delete(watchedDir);
          this.cancelDebounceTimersForPath(record.id, watchedDir);
        }
      }
      if (handles.size === 0) {
        this.updateRecord(record.id, {
          state: 'degraded',
          lastError: `Watch root directory no longer exists: ${rootDir}`,
        });
      }
      const prefix = `${record.id}::`;
      for (const key of [...this.debounceTimers.keys()]) {
        if (!key.startsWith(prefix) || key === `${prefix}dir` || key.startsWith(`${prefix}dir::`)) continue;
        const targetPath = key.slice(prefix.length);
        try {
          const st = lstatSync(targetPath, { throwIfNoEntry: false });
          if (!st || st.isSymbolicLink()) {
            this.cancelDebounceTimersForPath(record.id, targetPath);
          }
        } catch {
          this.cancelDebounceTimersForPath(record.id, targetPath);
        }
      }
      this.scheduleDirectoryRescan(record.id, rootDir);
    });
  }

  private cancelDebounceTimersForPath(watcherId: string, targetPath: string): void {
    const exactPathKey = `${watcherId}::${targetPath}`;
    const childPathPrefix = `${exactPathKey}${sep}`;
    const exactDirKey = `${watcherId}::dir::${targetPath}`;
    const childDirPrefix = `${exactDirKey}${sep}`;
    for (const [key, timer] of [...this.debounceTimers.entries()]) {
      if (
        key === exactPathKey
        || key.startsWith(childPathPrefix)
        || key === exactDirKey
        || key.startsWith(childDirPrefix)
      ) {
        clearTimeout(timer);
        this.debounceTimers.delete(key);
      }
    }
  }

  private runSerializedForWatcher<T>(watcherId: string, task: () => Promise<T>, fallback: T): Promise<T> {
    const prev = this.asyncEvalChains.get(watcherId) ?? Promise.resolve();
    const resultPromise = prev
      .catch(() => {})
      .then(async (): Promise<T> => {
        if (this.closed) return fallback;
        return task();
      });
    const chainPromise = resultPromise.then(() => undefined, () => undefined);
    const wrapped = chainPromise.finally(() => {
      if (this.asyncEvalChains.get(watcherId) === wrapped) {
        this.asyncEvalChains.delete(watcherId);
      }
    });
    this.asyncEvalChains.set(watcherId, wrapped);
    return resultPromise;
  }

  private enqueueAsyncEval(watcherId: string, task: () => Promise<void>): void {
    if (this.closed || this.liveWatchesSuspended) return;
    void this.runSerializedForWatcher(watcherId, task, undefined).catch(() => {});
  }

  private schedulePathCheck(watcherId: string, fullPath: string): void {
    if (this.closed || this.liveWatchesSuspended) return;
    const record = this.watchers.get(watcherId);
    if (!record || record.state === 'paused' || record.state === 'stopped') return;
    const key = `${watcherId}::${fullPath}`;
    const existing = this.debounceTimers.get(key);
    if (existing) clearTimeout(existing);
    const scheduledEpoch = this.liveWatchEpoch;

    const run = (): void => {
      this.debounceTimers.delete(key);
      if (this.closed || this.liveWatchesSuspended || this.liveWatchEpoch !== scheduledEpoch) return;
      if (this.asyncEvalChains.has(watcherId)) {
        this.enqueueAsyncEval(watcherId, async () => {
          if (this.closed || this.liveWatchesSuspended || this.liveWatchEpoch !== scheduledEpoch) return;
          const change = this.evaluateSinglePath(watcherId, fullPath);
          if (change && !this.closed && !this.liveWatchesSuspended && this.liveWatchEpoch === scheduledEpoch) {
            this.emitChanges([change]);
          }
        });
        return;
      }
      const change = this.evaluateSinglePath(watcherId, fullPath);
      if (change && !this.closed && !this.liveWatchesSuspended && this.liveWatchEpoch === scheduledEpoch) {
        this.emitChanges([change]);
      }
    };

    if (record.debounceMs === 0) {
      run();
      return;
    }
    const timer = setTimeout(run, record.debounceMs);
    unrefTimer(timer);
    this.debounceTimers.set(key, timer);
  }

  private scheduleDirectoryRescan(watcherId: string, _dirPath?: string): void {
    if (this.closed || this.liveWatchesSuspended) return;
    const record = this.watchers.get(watcherId);
    if (!record || record.state === 'paused' || record.state === 'stopped') return;
    // Debounce directory rescans per watcher ID (not per subdirectory) since `pollWatcherAsync`
    // walks the entire watched tree, preventing O(K * maxWalkFiles) amplification on multi-dir batches.
    const key = `${watcherId}::dir`;
    const existing = this.debounceTimers.get(key);
    if (existing) clearTimeout(existing);
    const scheduledEpoch = this.liveWatchEpoch;

    const run = (): void => {
      this.debounceTimers.delete(key);
      if (this.closed || this.liveWatchesSuspended || this.liveWatchEpoch !== scheduledEpoch) return;
      void this.pollWatcherAsync(watcherId, undefined, scheduledEpoch).then((changes) => {
        if (this.closed || this.liveWatchesSuspended || this.liveWatchEpoch !== scheduledEpoch || changes.length === 0) return;
        this.emitChanges(changes);
      }).catch(() => {});
    };

    if (record.debounceMs === 0) {
      run();
      return;
    }
    const timer = setTimeout(run, record.debounceMs);
    unrefTimer(timer);
    this.debounceTimers.set(key, timer);
  }

  private evaluateSinglePath(watcherId: string, fullPath: string): WatcherChange | null {
    const record = this.watchers.get(watcherId);
    if (!record || record.state === 'paused' || record.state === 'stopped') return null;
    try {
      assertSafeWorkspaceDir(record.workspaceRoot);
    } catch {
      return null;
    }

    if (record.kind === 'file') {
      let currentHash: string | null = null;
      let safePath: string | null = null;
      if (this.isWatchableRegularFile(record.workspaceRoot, fullPath)) {
        try {
          safePath = assertWithinWorkspace(record.workspaceRoot, fullPath);
          const probe = probeRegularFileSafe(safePath);
          if (probe.kind === 'oversized') return null;
          currentHash = probe.kind === 'file' ? probe.hash : null;
        } catch {
          currentHash = null;
        }
      }
      if (currentHash === record.lastHash) return null;
      const ownCheckPath = safePath ?? this.resolveLexicalFileTarget(record.workspaceRoot, record.path);
      if (ownCheckPath && this.isOwnWrite(ownCheckPath)) {
        this.updateRecord(watcherId, { lastHash: currentHash });
        this.bumpHashEpoch(watcherId);
        return null;
      }
      const change: WatcherChange = {
        watcherId,
        path: record.path,
        label: record.label,
        eventKind: inferEventKind(record.lastHash, currentHash),
        previousHash: record.lastHash,
        currentHash,
      };
      const now = Date.now();
      this.updateRecord(watcherId, { lastHash: currentHash, lastEventAt: now, updatedAt: now });
      this.bumpHashEpoch(watcherId);
      return change;
    }

    const lexicalPath = this.resolveLexicalFileTarget(record.workspaceRoot, fullPath);
    if (!lexicalPath) return null;

    let currentHash: string | null = null;
    if (this.isWatchableRegularFile(record.workspaceRoot, lexicalPath)) {
      let safePath: string | null = null;
      try {
        safePath = assertWithinWorkspace(record.workspaceRoot, lexicalPath);
      } catch {
        safePath = null;
      }
      if (safePath === lexicalPath) {
        const probe = probeRegularFileSafe(safePath);
        if (probe.kind === 'oversized') return null;
        currentHash = probe.kind === 'file' ? probe.hash : null;
      }
    }

    if (!this.matchesWatcher(record, lexicalPath)) return null;
    let hashMap = this.fileHashes.get(watcherId);
    if (!hashMap) {
      hashMap = new Map<string, string | null>();
      this.fileHashes.set(watcherId, hashMap);
    }
    const previousHash = hashMap.get(lexicalPath) ?? null;
    if (currentHash === previousHash) return null;

    if (currentHash === null) {
      hashMap.delete(lexicalPath);
    } else {
      hashMap.set(lexicalPath, currentHash);
    }
    this.bumpHashEpoch(watcherId);

    if (this.isOwnWrite(lexicalPath)) {
      return null;
    }

    const now = Date.now();
    this.updateRecord(watcherId, { lastEventAt: now, updatedAt: now });
    return {
      watcherId,
      path: toPosixRelative(record.workspaceRoot, lexicalPath),
      label: record.label,
      eventKind: inferEventKind(previousHash, currentHash),
      previousHash,
      currentHash,
    };
  }

  private hasUnwatchedDirectories(
    record: WatcherRecord,
    rootDir: string,
    handles: ReadonlyMap<string, FSWatcher>,
  ): boolean {
    if (!this.isWatchableDirectory(record.workspaceRoot, rootDir)) return true;
    const queue: string[] = [rootDir];
    const visited = new Set<string>([rootDir]);
    while (queue.length > 0) {
      const dir = queue.shift()!;
      if (!handles.has(dir)) {
        return true;
      }
      if (record.recursive) {
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (EXCLUDED_DIRS.has(entry.name) || entry.isSymbolicLink() || !entry.isDirectory()) continue;
          const childDir = join(dir, entry.name);
          try {
            const safeChild = assertWithinWorkspace(record.workspaceRoot, childDir);
            if (!visited.has(safeChild)) {
              visited.add(safeChild);
              queue.push(safeChild);
            }
          } catch {
            // Escaped symlink — skip
          }
        }
      }
    }
    return false;
  }

  private tryRecoverDegradedWatch(record: WatcherRecord): void {
    if (!this.enableLiveWatch || this.closed || this.liveWatchesSuspended) return;
    const existingHandles = this.liveHandles.get(record.id);
    const needsRecovery = record.state === 'degraded'
      || (record.state === 'running' && (existingHandles?.size ?? 0) === 0);
    if (!needsRecovery) return;

    // Prune dead deleted-directory handles BEFORE checking the global watch cap,
    // without closing live handles or touching pending debounce timers.
    if (existingHandles && existingHandles.size > 0) {
      for (const [watchedPath, h] of [...existingHandles.entries()]) {
        const stillWatchable = record.kind === 'file'
          ? this.isWatchableRegularFile(record.workspaceRoot, watchedPath) || this.isWatchableDirectory(record.workspaceRoot, watchedPath)
          : this.isWatchableDirectory(record.workspaceRoot, watchedPath);
        if (!stillWatchable) {
          try { h.close(); } catch { /* ignore */ }
          existingHandles.delete(watchedPath);
        }
      }
    }

    let targetPath: string;
    try {
      assertSafeWorkspaceDir(record.workspaceRoot);
      if (record.kind === 'file') {
        const lexicalTarget = this.resolveLexicalFileTarget(record.workspaceRoot, record.path);
        targetPath = lexicalTarget ?? assertWithinWorkspace(record.workspaceRoot, record.path);
      } else {
        targetPath = assertWithinWorkspace(record.workspaceRoot, record.path);
      }
    } catch {
      return;
    }

    const attachedCount = existingHandles?.size ?? 0;

    // Never thrash working handles or drop pending debounce timers when the global watch cap is still saturated.
    if (this.totalKernelWatchCount() >= this.maxWatchedPaths) {
      if (
        record.kind !== 'file' &&
        attachedCount > 0 &&
        existingHandles &&
        !this.hasUnwatchedDirectories(record, targetPath, existingHandles)
      ) {
        this.updateRecord(record.id, { state: 'running', lastError: undefined });
      }
      return;
    }

    const recoverable = record.kind === 'file'
      ? this.isWatchableRegularFile(record.workspaceRoot, targetPath) || this.isWatchableDirectory(record.workspaceRoot, dirname(targetPath))
      : this.isWatchableDirectory(record.workspaceRoot, targetPath);
    if (!recoverable) return;

    // Optimistically clear degraded state before attaching; attach helpers re-set 'degraded' on any failure/cap
    const cleared = this.updateRecord(record.id, { state: 'running', lastError: undefined });
    if (!cleared) return;

    if (attachedCount > 0 && existingHandles && record.kind !== 'file') {
      try {
        this.attachDirectoryWatchTree(cleared, targetPath, existingHandles);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.updateRecord(record.id, { state: 'degraded', lastError: msg });
      }
    } else if (attachedCount === 0) {
      this.attachLiveWatches(cleared);
    }

    const current = this.watchers.get(record.id);
    if (current && current.state === 'running' && (this.liveHandles.get(record.id)?.size ?? 0) === 0) {
      this.updateRecord(record.id, { state: 'degraded', lastError: record.lastError ?? 'No live watch handle attached' });
    }
  }

  private pollWatcher(id: string): WatcherChange[] {
    if (this.closed) return [];
    let w = this.watchers.get(id);
    if (!w || w.state === 'paused' || w.state === 'stopped') return [];

    if (w.state === 'degraded' || this.isWatcherDegradedOrUnwatched(id)) {
      this.tryRecoverDegradedWatch(w);
      w = this.watchers.get(id);
      if (!w || w.state === 'paused' || w.state === 'stopped') return [];
    }

    try {
      assertSafeWorkspaceDir(w.workspaceRoot);
    } catch {
      return [];
    }

    if (w.kind === 'file') {
      let currentHash: string | null = null;
      let fullPath: string | null = null;
      const lexicalTarget = this.resolveLexicalFileTarget(w.workspaceRoot, w.path);
      if (lexicalTarget && this.isWatchableRegularFile(w.workspaceRoot, lexicalTarget)) {
        try {
          fullPath = assertWithinWorkspace(w.workspaceRoot, lexicalTarget);
          const probe = probeRegularFileSafe(fullPath);
          if (probe.kind === 'oversized') return [];
          currentHash = probe.kind === 'file' ? probe.hash : null;
        } catch {
          currentHash = null;
        }
      }
      if (currentHash === w.lastHash) return [];
      const ownCheckPath = fullPath ?? lexicalTarget;
      if (ownCheckPath && this.isOwnWrite(ownCheckPath)) {
        this.updateRecord(id, { lastHash: currentHash });
        this.bumpHashEpoch(id);
        return [];
      }
      const now = Date.now();
      this.updateRecord(id, { lastHash: currentHash, lastEventAt: now, updatedAt: now });
      this.bumpHashEpoch(id);
      return [{
        watcherId: id,
        path: w.path,
        label: w.label,
        eventKind: inferEventKind(w.lastHash, currentHash),
        previousHash: w.lastHash,
        currentHash,
      }];
    }

    // Directory / glob watcher scan
    let baseDir: string;
    try {
      baseDir = assertWithinWorkspace(w.workspaceRoot, w.path);
    } catch {
      return [];
    }
    const prevMap = this.fileHashes.get(id) ?? new Map<string, string | null>();
    const { map: nextMap, truncated } = this.walkDirectoryFiles(w, baseDir, prevMap);
    const changes: WatcherChange[] = [];

    for (const [absPath, currentHash] of nextMap.entries()) {
      const previousHash = prevMap.get(absPath) ?? null;
      if (currentHash !== previousHash) {
        if (this.isOwnWrite(absPath)) continue;
        changes.push({
          watcherId: id,
          path: toPosixRelative(w.workspaceRoot, absPath),
          label: w.label,
          eventKind: inferEventKind(previousHash, currentHash),
          previousHash,
          currentHash,
        });
      }
    }
    if (!truncated) {
      for (const [absPath, previousHash] of prevMap.entries()) {
        if (!nextMap.has(absPath) && previousHash !== null) {
          if (this.isOwnWrite(absPath)) continue;
          changes.push({
            watcherId: id,
            path: toPosixRelative(w.workspaceRoot, absPath),
            label: w.label,
            eventKind: 'deleted',
            previousHash,
            currentHash: null,
          });
        }
      }
      this.fileHashes.set(id, nextMap);
    } else {
      // Preserve previously known hashes for paths not reached due to file-walk cap to avoid false deletions
      const merged = new Map<string, string | null>(prevMap);
      for (const [absPath, currentHash] of nextMap.entries()) {
        merged.set(absPath, currentHash);
      }
      this.fileHashes.set(id, merged);
    }
    this.bumpHashEpoch(id);
    if (changes.length > 0) {
      const now = Date.now();
      this.updateRecord(id, { lastEventAt: now, updatedAt: now });
    }
    return changes;
  }

  private pollWatcherAsync(
    id: string,
    onYield?: (hashedCount: number) => void,
    expectedLiveWatchEpoch?: number,
  ): Promise<WatcherChange[]> {
    return this.runSerializedForWatcher(
      id,
      () => this.pollWatcherAsyncSerialized(id, onYield, expectedLiveWatchEpoch),
      [],
    );
  }

  private async pollWatcherAsyncSerialized(
    id: string,
    onYield?: (hashedCount: number) => void,
    expectedLiveWatchEpoch?: number,
  ): Promise<WatcherChange[]> {
    const isCancelled = (): boolean =>
      this.closed
      || (expectedLiveWatchEpoch !== undefined && (this.liveWatchesSuspended || this.liveWatchEpoch !== expectedLiveWatchEpoch));
    if (isCancelled()) return [];
    let w = this.watchers.get(id);
    if (!w || w.state === 'paused' || w.state === 'stopped') return [];

    if (w.state === 'degraded' || this.isWatcherDegradedOrUnwatched(id)) {
      this.tryRecoverDegradedWatch(w);
      w = this.watchers.get(id);
      if (!w || w.state === 'paused' || w.state === 'stopped') return [];
    }

    try {
      assertSafeWorkspaceDir(w.workspaceRoot);
    } catch {
      return [];
    }

    if (w.kind === 'file') {
      const probeFile = async (rec: WatcherRecord): Promise<{
        readonly oversized: boolean;
        readonly hash: string | null;
        readonly fullPath: string | null;
        readonly lexicalTarget: string | null;
      }> => {
        let hash: string | null = null;
        let fullPath: string | null = null;
        const lexicalTarget = this.resolveLexicalFileTarget(rec.workspaceRoot, rec.path);
        if (lexicalTarget && this.isWatchableRegularFile(rec.workspaceRoot, lexicalTarget)) {
          try {
            fullPath = assertWithinWorkspace(rec.workspaceRoot, lexicalTarget);
            const probe = await probeRegularFileSafeAsync(fullPath);
            if (probe.kind === 'oversized') {
              return { oversized: true, hash: null, fullPath, lexicalTarget };
            }
            hash = probe.kind === 'file' ? probe.hash : null;
          } catch {
            hash = null;
          }
        }
        return { oversized: false, hash, fullPath, lexicalTarget };
      };

      let startEpoch = this.hashEpoch.get(id) ?? 0;
      let probeRes = await probeFile(w);
      if (isCancelled()) return [];
      if ((this.hashEpoch.get(id) ?? 0) !== startEpoch) {
        // A synchronous poll() or hash mutation interleaved while yielding; re-probe once against fresh state.
        const refreshed = this.watchers.get(id);
        if (!refreshed || refreshed.state === 'paused' || refreshed.state === 'stopped') return [];
        startEpoch = this.hashEpoch.get(id) ?? 0;
        probeRes = await probeFile(refreshed);
        if (isCancelled()) return [];
        if ((this.hashEpoch.get(id) ?? 0) !== startEpoch) {
          return [];
        }
      }
      if (probeRes.oversized) return [];
      const currentHash = probeRes.hash;
      const latest = this.watchers.get(id);
      if (!latest || latest.state === 'paused' || latest.state === 'stopped') return [];
      if (currentHash === latest.lastHash) return [];
      const ownCheckPath = probeRes.fullPath ?? probeRes.lexicalTarget;
      if (ownCheckPath && this.isOwnWrite(ownCheckPath)) {
        this.updateRecord(id, { lastHash: currentHash });
        this.bumpHashEpoch(id);
        return [];
      }
      const now = Date.now();
      this.updateRecord(id, { lastHash: currentHash, lastEventAt: now, updatedAt: now });
      this.bumpHashEpoch(id);
      return [{
        watcherId: id,
        path: latest.path,
        label: latest.label,
        eventKind: inferEventKind(latest.lastHash, currentHash),
        previousHash: latest.lastHash,
        currentHash,
      }];
    }

    let baseDir: string;
    try {
      baseDir = assertWithinWorkspace(w.workspaceRoot, w.path);
    } catch {
      return [];
    }

    let prevMap = new Map<string, string | null>(this.fileHashes.get(id) ?? []);
    let startEpoch = this.hashEpoch.get(id) ?? 0;
    let walkResult = await this.walkDirectoryFilesAsync(w, baseDir, prevMap, onYield);
    if (isCancelled()) return [];
    if ((this.hashEpoch.get(id) ?? 0) !== startEpoch) {
      // A synchronous poll() or hash mutation interleaved while yielding; re-walk once against fresh state.
      const refreshed = this.watchers.get(id);
      if (!refreshed || refreshed.state === 'paused' || refreshed.state === 'stopped') return [];
      prevMap = new Map<string, string | null>(this.fileHashes.get(id) ?? []);
      startEpoch = this.hashEpoch.get(id) ?? 0;
      walkResult = await this.walkDirectoryFilesAsync(refreshed, baseDir, prevMap, onYield);
      if (isCancelled()) return [];
      if ((this.hashEpoch.get(id) ?? 0) !== startEpoch) {
        return [];
      }
    }
    const { map: nextMap, truncated } = walkResult;
    const latest = this.watchers.get(id);
    if (!latest || latest.state === 'paused' || latest.state === 'stopped') return [];
    const changes: WatcherChange[] = [];

    for (const [absPath, currentHash] of nextMap.entries()) {
      const previousHash = prevMap.get(absPath) ?? null;
      if (currentHash !== previousHash) {
        if (this.isOwnWrite(absPath)) continue;
        changes.push({
          watcherId: id,
          path: toPosixRelative(latest.workspaceRoot, absPath),
          label: latest.label,
          eventKind: inferEventKind(previousHash, currentHash),
          previousHash,
          currentHash,
        });
      }
    }
    if (!truncated) {
      for (const [absPath, previousHash] of prevMap.entries()) {
        if (!nextMap.has(absPath) && previousHash !== null) {
          if (this.isOwnWrite(absPath)) continue;
          changes.push({
            watcherId: id,
            path: toPosixRelative(latest.workspaceRoot, absPath),
            label: latest.label,
            eventKind: 'deleted',
            previousHash,
            currentHash: null,
          });
        }
      }
      this.fileHashes.set(id, nextMap);
    } else {
      const merged = new Map<string, string | null>(prevMap);
      for (const [absPath, currentHash] of nextMap.entries()) {
        merged.set(absPath, currentHash);
      }
      this.fileHashes.set(id, merged);
    }
    this.bumpHashEpoch(id);
    if (changes.length > 0) {
      const now = Date.now();
      this.updateRecord(id, { lastEventAt: now, updatedAt: now });
    }
    return changes;
  }

  poll(): WatcherChange[] {
    if (this.closed) return [];
    this.loadFromDb();
    const changes: WatcherChange[] = [];
    for (const id of [...this.watchers.keys()]) {
      changes.push(...this.pollWatcher(id));
    }
    return changes;
  }

  /**
   * Non-blocking async reconciliation using chunked `fs/promises` hashing (yielding every 16 files).
   * When `degradedOnly: true`, healthy live `fs.watch` watchers are skipped so periodic scans never walk healthy trees.
   */
  async pollAsync(opts?: {
    readonly degradedOnly?: boolean | undefined;
    readonly onYield?: ((hashedCount: number) => void) | undefined;
  }): Promise<WatcherChange[]> {
    if (this.closed) return [];
    this.loadFromDb();
    const changes: WatcherChange[] = [];
    for (const id of [...this.watchers.keys()]) {
      if (this.closed) break;
      if (opts?.degradedOnly && !this.isWatcherDegradedOrUnwatched(id)) {
        continue;
      }
      changes.push(...(await this.pollWatcherAsync(id, opts?.onYield)));
    }
    return changes;
  }
}

export function createWatchersModule(
  registryOrDb?: WatcherRegistry | Database,
  options?: {
    readonly onChanges?: ((changes: readonly WatcherChange[]) => Promise<void> | void) | undefined;
    readonly onChange?: ((change: WatcherChange) => Promise<void> | void) | undefined;
    readonly publishWatcherEvent?: ((event: WatcherChangeEvent) => Promise<void> | void) | undefined;
    readonly mapToSessionEvent?: ((event: WatcherChangeEvent) => SessionEvent | null) | undefined;
    readonly pollIntervalMs?: number | undefined;
    readonly enableLiveWatch?: boolean | undefined;
    readonly getExtraSecrets?: (() => readonly string[]) | undefined;
    readonly onReady?: ((registry: WatcherRegistry | null) => void) | undefined;
    readonly resolveProject?: ProjectResolver | undefined;
  },
): GoodVibesModule {
  /** A folder outside every project may be watched too, but then the watcher belongs to none. */
  const projectOfRoot = (workspaceRoot: string): string | undefined => {
    try {
      return options?.resolveProject?.({ cwd: workspaceRoot });
    } catch {
      return undefined;
    }
  };
  const projectForNew = (asked: string | undefined, from: StartedFrom | undefined, workspaceRoot: string): string | undefined => {
    if (!options?.resolveProject) return asked;
    if (asked) return options.resolveProject({ projectId: asked });
    return from ? options.resolveProject(from) : projectOfRoot(workspaceRoot);
  };
  const injectedRegistry = registryOrDb instanceof WatcherRegistry ? registryOrDb : undefined;
  let registry: WatcherRegistry | undefined = injectedRegistry;
  const db: Database | undefined = registryOrDb && !(registryOrDb instanceof WatcherRegistry) ? registryOrDb : undefined;
  let poller: ReturnType<typeof setInterval> | null = null;
  let unsubscribeEvents: (() => void) | null = null;
  let reconciling = false;
  let disposed = false;
  let generation = 0;
  const getRegistry = (): WatcherRegistry => {
    registry ??= new WatcherRegistry(db, {
      onChanges: options?.onChanges,
      onChange: options?.onChange,
      publishWatcherEvent: options?.publishWatcherEvent,
      getExtraSecrets: options?.getExtraSecrets,
      enableLiveWatch: options?.enableLiveWatch ?? true,
    });
    return registry;
  };
  return defineModule({
    manifest: {
      id: 'mod-watchers',
      name: 'Workspace Watchers',
      version: '4.3.0',
      kind: 'tool-pack',
      description: 'Native fs.watch file, directory, and glob workspace watchers with async chunked hashing, debouncing, own-write suppression, and standalone event bus emission',
      capabilities: [
        'watchers.register',
        'watchers.list',
        'watchers.poll',
        'watchers.pause',
        'watchers.resume',
        'watchers.remove',
      ],
    },
    setup(ctx) {
      disposed = false;
      generation += 1;
      const gen = generation;
      const ns = ctx.getStorageNamespace?.();
      ns?.registerOwnedTables(['mod_watchers']);
      if (poller) { clearInterval(poller); poller = null; }
      if (unsubscribeEvents) { unsubscribeEvents(); unsubscribeEvents = null; }
      reconciling = false;
      const reg = getRegistry();
      if (injectedRegistry) {
        injectedRegistry.reattachAllLiveWatches();
      }
      const assertActive = (): WatcherRegistry => {
        if (disposed || gen !== generation || !registry) {
          throw new Error('Watchers module disposed');
        }
        return reg;
      };
      // Bridge watcher change events to ModuleContext.publishEvent (and module callbacks for injected registries)
      // even when mod-triggers / onChanges is disabled.
      unsubscribeEvents = reg.subscribe((event) => {
        if (disposed || gen !== generation) return;
        if (injectedRegistry) {
          if (options?.onChanges) {
            const cb = options.onChanges;
            void Promise.resolve().then(() => cb(event.changes)).catch(() => {});
          }
          if (options?.onChange) {
            const cb = options.onChange;
            for (const change of event.changes) {
              void Promise.resolve().then(() => cb(change)).catch(() => {});
            }
          }
          if (options?.publishWatcherEvent) {
            const cb = options.publishWatcherEvent;
            void Promise.resolve().then(() => cb(event)).catch(() => {});
          }
        }
        if (options?.mapToSessionEvent) {
          const mapped = options.mapToSessionEvent(event);
          if (mapped) {
            try {
              ctx.publishEvent(mapped);
            } catch {
              // Ignore publish errors during teardown
            }
          }
        }
      });
      if (options?.resolveProject) reg.assignProjects(projectOfRoot);
      options?.onReady?.(reg);
      // Async non-blocking fallback reconciliation ONLY for degraded/unwatched watchers — runs even when mod-triggers is disabled
      if (options?.pollIntervalMs && options.pollIntervalMs >= 1_000) {
        poller = setInterval(() => {
          if (disposed || gen !== generation || reconciling) return;
          reconciling = true;
          return reg.pollAsync({ degradedOnly: true }).then((changes) => {
            if (disposed || gen !== generation) return;
            if (changes.length > 0) {
              reg.emitChanges(changes);
            }
          }).catch(() => {}).finally(() => {
            if (gen === generation) reconciling = false;
          });
        }, options.pollIntervalMs);
        unrefTimer(poller);
      }
      ctx.registerRpc({
        method: 'watchers.register',
        riskClass: 'admin',
        description: 'Register a live file, directory, or glob workspace watcher',
        inputSchema: z.object({
          projectId: z.string().trim().min(1).max(128).optional(),
          from: StartedFromSchema.optional(),
          workspaceRoot: z.string().min(1),
          path: z.string().min(1),
          label: z.string().optional(),
          kind: z.enum(['file', 'directory', 'glob']).optional(),
          globPattern: z.string().min(1).optional(),
          recursive: z.boolean().optional(),
          debounceMs: z.number().int().min(0).max(MAX_DEBOUNCE_MS).optional(),
        }),
        handler: async ({ from, ...input }) => assertActive().register({
          ...input,
          projectId: projectForNew(input.projectId, from, input.workspaceRoot),
        }),
      });
      ctx.registerRpc({
        method: 'watchers.list',
        riskClass: 'read',
        description: 'List active workspace watchers',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          const active = assertActive();
          return { watchers: active.list(), activeHandles: active.activeHandleCount() };
        },
      });
      ctx.registerRpc({
        method: 'watchers.poll',
        riskClass: 'write',
        description: 'Reconcile watchers asynchronously and report any changed files',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          const active = assertActive();
          const changes = await active.pollAsync();
          assertActive();
          if (changes.length > 0) {
            active.emitChanges(changes);
          }
          return { changes };
        },
      });
      ctx.registerRpc({
        method: 'watchers.pause',
        riskClass: 'admin',
        description: 'Pause a workspace watcher and release its OS handles',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          const watcher = assertActive().pause(p.id);
          if (!watcher) throw new Error(`Watcher not found: ${p.id}`);
          return watcher;
        },
      });
      ctx.registerRpc({
        method: 'watchers.resume',
        riskClass: 'admin',
        description: 'Resume a paused workspace watcher',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          const watcher = assertActive().resume(p.id);
          if (!watcher) throw new Error(`Watcher not found: ${p.id}`);
          return watcher;
        },
      });
      ctx.registerRpc({
        method: 'watchers.remove',
        riskClass: 'admin',
        description: 'Remove a watcher and close its OS handles',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ removed: assertActive().remove(p.id) }),
      });
    },
    dispose() {
      disposed = true;
      generation += 1;
      reconciling = false;
      if (poller) { clearInterval(poller); poller = null; }
      if (unsubscribeEvents) { unsubscribeEvents(); unsubscribeEvents = null; }
      options?.onReady?.(null);
      if (injectedRegistry) {
        injectedRegistry.detachAllLiveWatches();
      } else {
        registry?.clear();
        registry = undefined;
      }
    },
  });
}
