import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Database } from 'bun:sqlite';
import { z } from 'zod';
import type { JudgmentPort } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import { assertWithinWorkspace, compileSafeRegex, type SafeRegex } from '@goodvibes/sandbox';
import { codeSearchRerankBattery, DEFAULT_TOOLS_BATTERY_TIMEOUT_MS, withBatteryAbortSignal } from '../batteries.ts';
import type { CoreToolDefinition } from '../index.ts';
import {
  isSensitiveWorkspaceFilePath,
  redactTextPreservingLines,
  sliceUtf16SafeStart,
} from '../sensitive-files.ts';
import { chunkCodeFile, chunkedRevision, OLD_CHUNKING_SQL } from './chunking.ts';
import {
  EmbeddingProviderRegistry,
  embeddingSpaceKey,
  HASHED_EMBEDDING_PROVIDER,
  type EmbeddingProvider,
} from './embeddings.ts';
import {
  CODE_VECTOR_DIMS,
  distanceToSimilarity,
  encodeEmbeddingBlob,
  loadSqliteVecOrFallback,
  topKCosineSearch,
  type VectorBackend,
} from './sqlite-vec-loader.ts';
import {
  buildCodebaseForContext,
  getCodebaseStatusForContext,
  runCodebaseSearchForContext,
} from './multi-root.ts';

/**
 * SQLite (`sqlite-vec` `vec0` + automatic `pure-ts-cosine` fallback) Semantic Code Index,
 * incremental SHA-256 reindex scheduler, nested `.gitignore` walker, and honest provider-space
 * mismatch lexical/System-One fallback, lifted from `main@0793f5bee:platform/state/code-index-*.ts`.
 */

export const CODE_INDEX_SCHEMA_VERSION = 5;
export const CODE_INDEX_MAX_FILES = 50_000;
export const CODE_INDEX_MAX_FILE_BYTES = 1024 * 1024;
export const CODE_INDEX_MAX_TOTAL_BYTES = 256 * 1024 * 1024;
export const EMBED_BATCH_SIZE = 64;
export const EMBED_BATCH_MAX_BYTES = 128 * 1024;
export const MAX_EMBED_QUERY_CHARS = 4_096;
export const MAX_CONSECUTIVE_INDEX_FAILURES = 5;
export const DEFAULT_REINDEX_DEBOUNCE_MS = 300;
const STALE_MTIME_TOLERANCE_MS = 1;
const MAX_LEXICAL_SOURCE_BYTES = 1024 * 1024;
const MAX_RERANK_CHUNK_CHARS = 24_000;
const RERANK_OVERLAP_CHARS = 1_000;
const MAX_RERANK_CANDIDATES = 20;
const MAX_RERANK_SLICES_PER_CHUNK = 4;
const MAX_RERANK_CALLS_PER_SEARCH = 32;

function escapesRelativePath(rel: string): boolean {
  return rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel);
}

function resolveRelativeWithinWorkspaceRoots(
  root: string,
  rootReal: string,
  relPathRaw: string,
): string | null {
  if (!relPathRaw || relPathRaw.includes('\0')) return null;
  if (isAbsolute(relPathRaw)) {
    // Reject any raw `..` segments on absolute inputs so intermediate symlinks cannot be bypassed
    if (relPathRaw.replace(/\\/g, '/').split('/').includes('..')) return null;
    const absNorm = resolve(relPathRaw);
    const relFromRoot = relative(root, absNorm);
    if (relFromRoot && !escapesRelativePath(relFromRoot)) {
      return relFromRoot.replace(/\\/g, '/');
    }
    const relFromReal = relative(rootReal, absNorm);
    if (relFromReal && !escapesRelativePath(relFromReal)) {
      return relFromReal.replace(/\\/g, '/');
    }
    return null;
  }
  return relPathRaw.replace(/\\/g, '/');
}

/**
 * Walk every path component of the raw un-dereferenced `resolve(workspaceRoot, relPathRaw)`
 * with `lstatSync` BEFORE `assertWithinWorkspace` dereferences symlinks via `realpathSync`.
 * Prevents in-workspace symlinks (e.g. `victim.ts -> .env`) from bypassing `O_NOFOLLOW` or `.gitignore`.
 */
function resolveSafeNonSymlinkFile(
  workspaceRoot: string,
  relPathRaw: string,
):
  | { readonly kind: 'ok'; readonly fullPath: string; readonly relPath: string; readonly stat: ReturnType<typeof lstatSync> }
  | { readonly kind: 'missing' }
  | { readonly kind: 'rejected' } {
  const root = resolve(workspaceRoot);
  if (!relPathRaw || relPathRaw.includes('\0')) return { kind: 'rejected' };
  let rootReal: string;
  try {
    rootReal = realpathSync(root);
  } catch {
    return { kind: 'rejected' };
  }
  const relCandidate = resolveRelativeWithinWorkspaceRoots(root, rootReal, relPathRaw);
  if (!relCandidate) return { kind: 'rejected' };
  const walkParts = relCandidate.split('/').filter((s) => s.length > 0 && s !== '.');
  if (walkParts.length === 0) return { kind: 'rejected' };
  let cur = rootReal;
  let lastStat: ReturnType<typeof lstatSync> | undefined;
  for (const part of walkParts) {
    if (part === '..') {
      // Never traverse `..` from a non-directory component (e.g. `file.ts/..`)
      if (lastStat !== undefined && !lastStat.isDirectory()) return { kind: 'rejected' };
      cur = resolve(cur, '..');
      const relBack = relative(rootReal, cur);
      if (escapesRelativePath(relBack)) return { kind: 'rejected' };
      try {
        const backStat = lstatSync(cur);
        if (backStat.isSymbolicLink() || !backStat.isDirectory()) return { kind: 'rejected' };
        lastStat = backStat;
      } catch {
        return { kind: 'rejected' };
      }
      continue;
    }
    cur = join(cur, part);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
      return { kind: 'rejected' };
    }
    if (st.isSymbolicLink()) return { kind: 'rejected' };
    lastStat = st;
  }
  const finalRel = relative(rootReal, cur).replace(/\\/g, '/');
  if (!finalRel || escapesRelativePath(finalRel)) return { kind: 'rejected' };
  if (!lastStat || !lastStat.isFile()) return { kind: 'rejected' };
  let fullPath: string;
  try {
    fullPath = assertWithinWorkspace(workspaceRoot, finalRel);
  } catch {
    return { kind: 'rejected' };
  }
  if (resolve(fullPath) !== resolve(cur)) {
    return { kind: 'rejected' };
  }
  return { kind: 'ok', fullPath, relPath: finalRel, stat: lastStat };
}

const ALWAYS_IGNORE_DIRS = new Set(['.git', 'node_modules', 'dist', 'dist-types', 'target', '.next', '.turbo', '.goodvibes']);

export class CodeSourceChangedError extends Error {
  constructor(relPath: string) {
    super(`File "${relPath}" changed during embedding; skipping stale write.`);
    this.name = 'CodeSourceChangedError';
  }
}

export interface CodeIndexSkipReport {
  tooLarge: number;
  overFileCap: number;
  overTotalBytes: number;
  binary: number;
  ignoredByGitignore: number;
  readErrors: number;
  chunkedByWindow: number;
}

export interface CodeIndexBuildReport {
  readonly indexedFiles: number;
  readonly skippedUnchanged: number;
  readonly removedFiles: number;
  readonly totalChunks: number;
  readonly vectorBackend: VectorBackend;
  readonly embeddingSpace: string;
  readonly skipped: CodeIndexSkipReport;
  readonly durationMs: number;
  readonly aborted: boolean;
}

export interface CodeIndexSearchHit {
  readonly chunkId: string;
  readonly path: string;
  readonly lang: string;
  readonly symbol: string;
  readonly kind: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly score: number;
  readonly retrieval: 'semantic' | 'lexical';
  readonly snippet?: string | undefined;
}

export interface CodeIndexStatus {
  readonly dbPath: string;
  readonly schemaVersion: number;
  readonly vectorBackend: VectorBackend;
  readonly storedEmbeddingSpace: string | null;
  readonly activeEmbeddingSpace: string;
  readonly semanticReady: boolean;
  readonly fileCount: number;
  readonly chunkCount: number;
  readonly keepCurrent: boolean;
  readonly lastBuild?: CodeIndexBuildReport | undefined;
}

interface GitignoreRule {
  readonly baseDir: string;
  readonly negated: boolean;
  readonly dirOnly: boolean;
  readonly test: (value: string) => boolean;
}

function compileGitignorePattern(pattern: string): (value: string) => boolean {
  const trimmed = pattern.replace(/\/+$/, '');
  const hasLeadingSlash = trimmed.startsWith('/');
  const anchored = trimmed.includes('/');
  // Collapse consecutive `**` / `**/**` / `***` wildcard runs to prevent ReDoS/NFA state blowup
  const clean = (hasLeadingSlash ? trimmed.slice(1) : trimmed)
    .replace(/\*{3,}/g, '**')
    .replace(/(?:\*\*\/)+(?=\*\*)/g, '')
    .replace(/\*\*\/?\*\*/g, '**');
  let rx = anchored ? '^' : '(?:^|/)';
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i]!;
    if (ch === '*' && clean[i + 1] === '*') {
      if (clean[i + 2] === '/') {
        rx += '(?:.*/)?';
        i += 2;
      } else {
        rx += '.*';
        i += 1;
      }
    } else if (ch === '*') {
      rx += '[^/]*';
    } else if (ch === '?') {
      rx += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      rx += `\\${ch}`;
    } else {
      rx += ch;
    }
  }
  rx += '(?:/|$)';
  let compiled: SafeRegex | null = null;
  try {
    compiled = compileSafeRegex(rx, { label: 'gitignore pattern', maxInputChars: 4_096 });
  } catch {
    compiled = null;
  }
  if (compiled) {
    const safe = compiled;
    return (value: string) => safe.test(value);
  }
  const literal = clean.replace(/[*?]/g, '');
  if (!literal) return () => false;
  return anchored
    ? (value: string) => value === literal || value.startsWith(`${literal}/`)
    : (value: string) => value === literal || value.endsWith(`/${literal}`) || value.includes(`/${literal}/`) || value.startsWith(`${literal}/`);
}

const MAX_GITIGNORE_BYTES = 256 * 1024;

function loadGitignoreRules(dir: string, workspaceRoot: string): GitignoreRule[] {
  const giPath = join(dir, '.gitignore');
  let raw: string;
  let fd: number;
  try {
    fd = openSync(giPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
  } catch {
    return [];
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_GITIGNORE_BYTES) {
      return [];
    }
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    raw = buf.subarray(0, offset).toString('utf8');
  } catch {
    return [];
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
  const baseDir = relative(workspaceRoot, dir).replace(/\\/g, '/');
  const rules: GitignoreRule[] = [];
  for (const rawLine of raw.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const negated = line.startsWith('!');
    let body = negated ? line.slice(1) : line;
    const dirOnly = body.endsWith('/');
    if (dirOnly) body = body.slice(0, -1);
    if (!body) continue;
    rules.push({ baseDir, negated, dirOnly, test: compileGitignorePattern(body) });
  }
  return rules;
}

function isIgnoredByRules(relPosix: string, isDir: boolean, rules: readonly GitignoreRule[]): boolean {
  let ignored = false;
  for (const rule of rules) {
    let target = relPosix;
    if (rule.baseDir) {
      if (relPosix !== rule.baseDir && !relPosix.startsWith(`${rule.baseDir}/`)) continue;
      target = relPosix.slice(rule.baseDir.length + 1);
    }
    if (rule.dirOnly && !isDir) {
      // Directory-only rule only ignores files INSIDE a matching directory (never a regular file sharing the dir name)
      const parts = target.split('/');
      let matchedAncestor = false;
      for (let i = 1; i < parts.length; i += 1) {
        const dirPrefix = parts.slice(0, i).join('/');
        if (rule.test(dirPrefix)) {
          matchedAncestor = true;
          break;
        }
      }
      if (matchedAncestor) {
        ignored = !rule.negated;
      }
      continue;
    }
    if (rule.test(target)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

interface ReadCodeFileResult {
  readonly kind: 'ok' | 'binary' | 'too-large' | 'error';
  readonly content?: string | undefined;
  readonly bytes?: number | undefined;
  readonly revision?: string | undefined;
  readonly mtimeMs?: number | undefined;
  readonly statIdentity?: string | undefined;
}

function statIdentityOf(st: ReturnType<typeof fstatSync>): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}

function readCodeIndexFile(fullPath: string, relPath: string, maxBytes: number): ReadCodeFileResult {
  let fd: number;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(fullPath, flags);
  } catch {
    return { kind: 'error' };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { kind: 'error' };
    if (st.size > maxBytes) return { kind: 'too-large', bytes: st.size };
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const slice = buf.subarray(0, offset);
    const probeLen = Math.min(8_192, slice.length);
    for (let i = 0; i < probeLen; i += 1) {
      if (slice[i] === 0) return { kind: 'binary', bytes: offset };
    }
    const revision = chunkedRevision(relPath, createHash('sha256').update(slice).digest('hex'));
    return {
      kind: 'ok',
      content: slice.toString('utf8'),
      bytes: offset,
      revision,
      mtimeMs: Math.floor(st.mtimeMs),
      statIdentity: statIdentityOf(st),
    };
  } catch {
    return { kind: 'error' };
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
}

export interface CodeIndexStoreOptions {
  readonly workspaceRoot: string;
  readonly dbPath: string;
  readonly embeddings?: EmbeddingProviderRegistry | undefined;
  readonly maxFiles?: number | undefined;
  readonly maxFileBytes?: number | undefined;
  readonly maxTotalBytes?: number | undefined;
  readonly keepCurrent?: boolean | undefined;
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
}

export class CodeIndexStore {
  readonly workspaceRoot: string;
  readonly dbPath: string;
  readonly embeddings: EmbeddingProviderRegistry;
  private readonly maxFiles: number;
  private readonly maxFileBytes: number;
  private readonly maxTotalBytes: number;
  private readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  private db: Database | null = null;
  private vectorBackend: VectorBackend = 'pure-ts-cosine';
  private vectorDims: number = CODE_VECTOR_DIMS;
  private epoch = 0;
  private mutationEpoch = 0;
  private activeBuild: Promise<CodeIndexBuildReport> | null = null;
  private lastBuild?: CodeIndexBuildReport | undefined;
  private keepCurrentFlag: boolean;
  /** Until a search has found none left: new ones are never added, and the look at all of them takes time. */
  private mayHoldOldChunks = true;

  constructor(opts: CodeIndexStoreOptions) {
    this.workspaceRoot = resolve(opts.workspaceRoot);
    this.dbPath = opts.dbPath === ':memory:' ? ':memory:' : resolve(opts.dbPath);
    this.embeddings = opts.embeddings ?? new EmbeddingProviderRegistry(HASHED_EMBEDDING_PROVIDER);
    this.maxFiles = opts.maxFiles ?? CODE_INDEX_MAX_FILES;
    this.maxFileBytes = opts.maxFileBytes ?? CODE_INDEX_MAX_FILE_BYTES;
    this.maxTotalBytes = opts.maxTotalBytes ?? CODE_INDEX_MAX_TOTAL_BYTES;
    this.keepCurrentFlag = opts.keepCurrent ?? false;
    this.secretValuesProvider = opts.secretValuesProvider;
    this.open();
  }

  private mergeSecretValues(extra?: readonly string[]): readonly string[] | undefined {
    const provided = this.secretValuesProvider?.();
    if (!provided?.length && !extra?.length) return undefined;
    if (!provided?.length) return extra;
    if (!extra?.length) return provided;
    return [...provided, ...extra];
  }

  private open(): void {
    if (this.dbPath !== ':memory:') {
      mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 });
    }
    const db = new Database(this.dbPath, { create: true });
    try {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
      this.vectorBackend = loadSqliteVecOrFallback(db);

      db.exec(`
        CREATE TABLE IF NOT EXISTS code_chunks (
          rowid INTEGER PRIMARY KEY AUTOINCREMENT,
          chunk_id TEXT NOT NULL UNIQUE,
          path TEXT NOT NULL,
          lang TEXT NOT NULL,
          symbol TEXT NOT NULL DEFAULT '',
          kind TEXT NOT NULL DEFAULT '',
          start_line INTEGER NOT NULL,
          end_line INTEGER NOT NULL,
          mtime INTEGER NOT NULL,
          file_revision TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS code_chunks_path_idx ON code_chunks(path);
        CREATE TABLE IF NOT EXISTS code_index_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        PRAGMA user_version = ${CODE_INDEX_SCHEMA_VERSION};
      `);

      const initialDims = Math.max(1, Math.floor(this.embeddings.getActive().dimensions || CODE_VECTOR_DIMS));
      const storedDimsRaw = this.readMeta(db, 'vector_dims');
      const storedDims = storedDimsRaw ? Number.parseInt(storedDimsRaw, 10) : NaN;
      this.vectorDims = Number.isInteger(storedDims) && storedDims > 0 ? storedDims : initialDims;

      if (this.vectorBackend === 'sqlite-vec') {
        try {
          this.createCodeVectorsTable(db, this.vectorDims);
        } catch {
          this.vectorBackend = 'pure-ts-cosine';
        }
      }
      if (this.vectorBackend === 'pure-ts-cosine') {
        this.ensureCodeVectorsFallbackTable(db);
      }

      // Reconcile vector backend switches: auto-clear stale chunks & build markers when backend changed
      const storedBackend = this.readMeta(db, 'vector_backend');
      if (storedBackend && storedBackend !== this.vectorBackend) {
        db.exec('DELETE FROM code_chunks;');
        if (this.vectorBackend === 'sqlite-vec') {
          try { db.exec('DELETE FROM code_vectors;'); } catch { /* ignore */ }
        } else {
          try { db.exec('DELETE FROM code_vectors_fallback;'); } catch { /* ignore */ }
        }
        db.query('DELETE FROM code_index_meta WHERE key IN (?, ?)').run('embedding_space', 'built_at');
      }
      this.writeMeta(db, 'vector_backend', this.vectorBackend);
      this.writeMeta(db, 'vector_dims', String(this.vectorDims));
      this.db = db;
    } catch (err) {
      try { db.close(); } catch { /* ignore */ }
      throw err;
    }
  }

  private createCodeVectorsTable(db: Database, dims: number): void {
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS code_vectors USING vec0(embedding float[${dims}]);`);
  }

  private ensureCodeVectorsFallbackTable(db: Database): void {
    db.exec('CREATE TABLE IF NOT EXISTS code_vectors_fallback (rowid INTEGER PRIMARY KEY, embedding BLOB NOT NULL);');
  }

  private resetIndexForProvider(db: Database, dims: number): void {
    this.mutationEpoch += 1;
    const safeDims = Math.max(1, Math.floor(dims || CODE_VECTOR_DIMS));
    db.exec('DELETE FROM code_chunks;');
    db.query('DELETE FROM code_index_meta WHERE key IN (?, ?)').run('embedding_space', 'built_at');
    if (this.vectorBackend === 'sqlite-vec') {
      if (safeDims !== this.vectorDims) {
        try { db.exec('DROP TABLE IF EXISTS code_vectors;'); } catch { /* ignore */ }
        try {
          this.createCodeVectorsTable(db, safeDims);
        } catch {
          this.vectorBackend = 'pure-ts-cosine';
          this.ensureCodeVectorsFallbackTable(db);
          this.writeMeta(db, 'vector_backend', this.vectorBackend);
        }
      } else {
        try { db.exec('DELETE FROM code_vectors;'); } catch { /* ignore */ }
      }
    } else {
      try { db.exec('DELETE FROM code_vectors_fallback;'); } catch { /* ignore */ }
    }
    this.vectorDims = safeDims;
    this.writeMeta(db, 'vector_dims', String(safeDims));
  }

  private requireDb(): Database {
    if (!this.db) throw new Error('CodeIndexStore is closed.');
    return this.db;
  }

  private readMeta(db: Database, key: string): string | null {
    const row = db.query('SELECT value FROM code_index_meta WHERE key = ?').get(key) as { value?: string } | null;
    return typeof row?.value === 'string' ? row.value : null;
  }

  private writeMeta(db: Database, key: string, value: string): void {
    db.query('INSERT INTO code_index_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  getVectorBackend(): VectorBackend {
    return this.vectorBackend;
  }

  setKeepCurrent(enabled: boolean): void {
    this.keepCurrentFlag = enabled;
  }

  isKeepCurrent(): boolean {
    return this.keepCurrentFlag;
  }

  /** True once `buildFull()` has completed at least once (or for pre-existing populated DBs). */
  hasCompletedBuild(): boolean {
    if (!this.db) return false;
    if (this.readMeta(this.db, 'built_at') !== null) return true;
    const row = this.db.query('SELECT COUNT(*) AS n FROM code_chunks').get() as { n: number };
    return row.n > 0;
  }

  close(): void {
    this.epoch += 1;
    this.mutationEpoch += 1;
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  status(): CodeIndexStatus {
    const db = this.requireDb();
    const provider = this.embeddings.getActive();
    const activeSpace = embeddingSpaceKey(provider);
    const storedSpace = this.readMeta(db, 'embedding_space');
    const counts = db.query('SELECT COUNT(*) AS chunks, COUNT(DISTINCT path) AS files FROM code_chunks').get() as { chunks: number; files: number };
    const semanticReady =
      provider.semanticRetrievalAvailable
      && storedSpace === activeSpace
      && counts.chunks > 0;
    return {
      dbPath: this.dbPath,
      schemaVersion: CODE_INDEX_SCHEMA_VERSION,
      vectorBackend: this.vectorBackend,
      storedEmbeddingSpace: storedSpace,
      activeEmbeddingSpace: activeSpace,
      semanticReady,
      fileCount: counts.files,
      chunkCount: counts.chunks,
      keepCurrent: this.keepCurrentFlag,
      ...(this.lastBuild ? { lastBuild: this.lastBuild } : {}),
    };
  }

  private replaceFileChunks(
    db: Database,
    relPath: string,
    mtime: number,
    revision: string,
    chunks: ReadonlyArray<{
      readonly chunkId: string;
      readonly lang: string;
      readonly symbol: string;
      readonly kind: string;
      readonly startLine: number;
      readonly endLine: number;
      readonly vector: readonly number[];
    }>,
    dims: number,
    stampEmbeddingSpace?: string,
  ): void {
    const safeDims = Math.max(1, Math.floor(dims || CODE_VECTOR_DIMS));
    const tx = db.transaction(() => {
      if (stampEmbeddingSpace !== undefined) {
        this.writeMeta(db, 'embedding_space', stampEmbeddingSpace);
      }
      const existing = db.query('SELECT rowid FROM code_chunks WHERE path = ?').all(relPath) as Array<{ rowid: number }>;
      if (existing.length > 0) {
        for (const { rowid } of existing) {
          if (this.vectorBackend === 'sqlite-vec') {
            db.query('DELETE FROM code_vectors WHERE rowid = ?').run(rowid);
          } else {
            db.query('DELETE FROM code_vectors_fallback WHERE rowid = ?').run(rowid);
          }
        }
        db.query('DELETE FROM code_chunks WHERE path = ?').run(relPath);
      }

      const insertChunk = db.query(`
        INSERT INTO code_chunks (chunk_id, path, lang, symbol, kind, start_line, end_line, mtime, file_revision)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const c of chunks) {
        const res = insertChunk.run(c.chunkId, relPath, c.lang, c.symbol, c.kind, c.startLine, c.endLine, mtime, revision);
        const rowid = Number(res.lastInsertRowid);
        const blob = encodeEmbeddingBlob(c.vector, safeDims);
        if (this.vectorBackend === 'sqlite-vec') {
          db.query('INSERT INTO code_vectors (rowid, embedding) VALUES (?, ?)').run(rowid, blob);
        } else {
          db.query('INSERT INTO code_vectors_fallback (rowid, embedding) VALUES (?, ?)').run(rowid, blob);
        }
      }
    });
    tx();
  }

  private removeFileChunks(db: Database, relPath: string): void {
    const tx = db.transaction(() => {
      const existing = db.query('SELECT rowid FROM code_chunks WHERE path = ?').all(relPath) as Array<{ rowid: number }>;
      for (const { rowid } of existing) {
        if (this.vectorBackend === 'sqlite-vec') {
          db.query('DELETE FROM code_vectors WHERE rowid = ?').run(rowid);
        } else {
          db.query('DELETE FROM code_vectors_fallback WHERE rowid = ?').run(rowid);
        }
      }
      db.query('DELETE FROM code_chunks WHERE path = ?').run(relPath);
    });
    tx();
  }

  /**
   * Re-index a single workspace-relative file (atomic per-file transaction with concurrent-edit verification).
   */
  async indexSingleFile(relPathRaw: string, options?: { readonly forceReembed?: boolean | undefined; readonly signal?: AbortSignal | undefined }): Promise<'indexed' | 'unchanged' | 'removed' | 'skipped'> {
    if (this.activeBuild !== null) return 'skipped';
    const startEpoch = this.epoch;
    const startMutationEpoch = this.mutationEpoch;
    const db = this.requireDb();
    if (!relPathRaw || relPathRaw.includes('\0')) return 'skipped';
    const absRoot = resolve(this.workspaceRoot);
    let rootReal: string;
    try {
      rootReal = realpathSync(absRoot);
    } catch {
      return 'skipped';
    }
    const relCandidate = resolveRelativeWithinWorkspaceRoots(absRoot, rootReal, relPathRaw);
    if (!relCandidate) {
      return 'skipped';
    }
    const hasParentTraversal = relCandidate.split('/').includes('..');
    const lexRelPath = relative(rootReal, resolve(rootReal, relCandidate)).replace(/\\/g, '/');
    if (!lexRelPath || escapesRelativePath(lexRelPath)) {
      return 'skipped';
    }
    const lexSegments = lexRelPath.split('/').filter(Boolean);
    if (lexSegments.some((seg) => ALWAYS_IGNORE_DIRS.has(seg))) {
      if (!hasParentTraversal) {
        this.removeFileChunks(db, lexRelPath);
      }
      return 'skipped';
    }
    const checked = resolveSafeNonSymlinkFile(this.workspaceRoot, relPathRaw);
    if (checked.kind === 'missing') {
      if (hasParentTraversal && resolveSafeNonSymlinkFile(this.workspaceRoot, lexRelPath).kind === 'ok') {
        return 'skipped';
      }
      this.removeFileChunks(db, lexRelPath);
      return 'removed';
    }
    if (checked.kind !== 'ok') {
      if (hasParentTraversal) {
        return 'skipped';
      }
      this.removeFileChunks(db, lexRelPath);
      return 'skipped';
    }
    const relPath = checked.relPath;
    const fullPath = checked.fullPath;
    const segments = relPath.split('/').filter(Boolean);
    if (segments.some((seg) => ALWAYS_IGNORE_DIRS.has(seg)) || isSensitiveWorkspaceFilePath(relPath)) {
      this.removeFileChunks(db, relPath);
      return 'skipped';
    }

    const rules: GitignoreRule[] = [...loadGitignoreRules(rootReal, rootReal)];
    let curDir = rootReal;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const dirRel = segments.slice(0, i + 1).join('/');
      if (isIgnoredByRules(dirRel, true, rules)) {
        this.removeFileChunks(db, relPath);
        return 'skipped';
      }
      curDir = join(curDir, segments[i]!);
      rules.push(...loadGitignoreRules(curDir, rootReal));
    }
    if (isIgnoredByRules(relPath, false, rules)) {
      this.removeFileChunks(db, relPath);
      return 'skipped';
    }

    const read = readCodeIndexFile(fullPath, relPath, this.maxFileBytes);
    if (read.kind === 'binary' || read.kind === 'too-large') {
      this.removeFileChunks(db, relPath);
      return 'skipped';
    }
    if (read.kind !== 'ok' || read.content === undefined || read.revision === undefined || read.mtimeMs === undefined) {
      return 'skipped';
    }

    const provider = this.embeddings.getActive();
    const activeSpace = embeddingSpaceKey(provider);
    const storedSpace = this.readMeta(db, 'embedding_space');
    const initialCount = (db.query('SELECT COUNT(*) AS n FROM code_chunks').get() as { n: number }).n;
    if (storedSpace !== null && storedSpace !== activeSpace) {
      // Never mix vectors from incompatible embedding spaces inside a single index; require full rebuild
      return 'skipped';
    }
    if (initialCount > 0 && (storedSpace === null || provider.dimensions !== this.vectorDims)) {
      // Existing rows without a stamped embedding_space (e.g. partial build) or with mismatched dims:
      // refuse incremental writes so incompatible vectors can never mix; require full rebuild.
      return 'skipped';
    }
    const force = options?.forceReembed === true;

    if (!force) {
      const existing = db.query('SELECT file_revision FROM code_chunks WHERE path = ? LIMIT 1').get(relPath) as { file_revision?: string } | null;
      if (existing?.file_revision === read.revision) return 'unchanged';
    }

    const mergedSecrets = this.mergeSecretValues();
    const redactedContent = redactTextPreservingLines(read.content, mergedSecrets);
    const chunked = await chunkCodeFile(relPath, redactedContent);
    if (
      this.epoch !== startEpoch
      || this.mutationEpoch !== startMutationEpoch
      || this.activeBuild !== null
      || !this.db
    ) {
      return 'skipped';
    }
    if (chunked.mode === 'empty' || chunked.chunks.length === 0) {
      this.removeFileChunks(db, relPath);
      return 'removed';
    }

    const redactedTexts = chunked.chunks.map((c) => redactTextPreservingLines(c.embedText, mergedSecrets));
    const vectors = await this.embedTextsBatched(provider, redactedTexts, options?.signal);
    if (
      this.epoch !== startEpoch
      || this.mutationEpoch !== startMutationEpoch
      || this.activeBuild !== null
      || !this.db
    ) {
      return 'skipped';
    }

    // Re-verify non-symlink directory/file path AND physical stat identity after embedding
    const postChecked = resolveSafeNonSymlinkFile(this.workspaceRoot, relPath);
    if (postChecked.kind !== 'ok' || postChecked.fullPath !== fullPath) {
      throw new CodeSourceChangedError(relPath);
    }
    try {
      const postFd = openSync(postChecked.fullPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
      try {
        const postStat = fstatSync(postFd);
        if (statIdentityOf(postStat) !== read.statIdentity) {
          throw new CodeSourceChangedError(relPath);
        }
      } finally {
        closeSync(postFd);
      }
    } catch (err) {
      if (err instanceof CodeSourceChangedError) throw err;
      return 'skipped';
    }

    if (embeddingSpaceKey(this.embeddings.getActive()) !== activeSpace) {
      return 'skipped';
    }
    const currentStoredSpace = this.readMeta(db, 'embedding_space');
    if (currentStoredSpace !== null && currentStoredSpace !== activeSpace) {
      return 'skipped';
    }
    const hadRows = (db.query('SELECT COUNT(*) AS n FROM code_chunks').get() as { n: number }).n > 0;
    if (hadRows && (currentStoredSpace === null || provider.dimensions !== this.vectorDims)) {
      return 'skipped';
    }
    if (!hadRows && provider.dimensions !== this.vectorDims) {
      this.resetIndexForProvider(db, provider.dimensions);
    }
    if (provider.dimensions !== this.vectorDims) {
      return 'skipped';
    }
    this.replaceFileChunks(
      db,
      relPath,
      read.mtimeMs,
      read.revision,
      chunked.chunks.map((c, idx) => ({ ...c, vector: vectors[idx]! })),
      provider.dimensions,
      !hadRows && !currentStoredSpace ? activeSpace : undefined,
    );
    return 'indexed';
  }

  private async embedTextsBatched(
    provider: EmbeddingProvider,
    texts: readonly string[],
    signal?: AbortSignal,
  ): Promise<readonly (readonly number[])[]> {
    const out: Array<readonly number[]> = [];
    let batch: string[] = [];
    let batchBytes = 0;
    const flush = async (): Promise<void> => {
      if (batch.length === 0) return;
      const toSend = batch;
      batch = [];
      batchBytes = 0;
      const vecs = await provider.embedBatch(toSend, signal);
      out.push(...vecs);
    };
    for (const text of texts) {
      const itemBytes = Buffer.byteLength(text, 'utf8');
      if (batch.length > 0 && (batch.length >= EMBED_BATCH_SIZE || batchBytes + itemBytes > EMBED_BATCH_MAX_BYTES)) {
        await flush();
      }
      batch.push(text);
      batchBytes += itemBytes;
    }
    await flush();
    return out;
  }

  /**
   * Single-flight full workspace build respecting nested `.gitignore` files, byte/file caps,
   * sensitive-file exclusions, secret redaction, SHA-256 skip of unchanged files, and monotonic
   * close-epoch cancellation.
   */
  buildFull(
    signal?: AbortSignal,
    options?: { readonly secretValues?: readonly string[] | undefined },
  ): Promise<CodeIndexBuildReport> {
    if (this.activeBuild) return this.activeBuild;
    const run = this.runBuildFull(signal, options?.secretValues).finally(() => {
      this.activeBuild = null;
    });
    this.activeBuild = run;
    return run;
  }

  private async runBuildFull(
    signal?: AbortSignal,
    extraSecretValues?: readonly string[],
  ): Promise<CodeIndexBuildReport> {
    const startedAt = Date.now();
    const startEpoch = this.epoch;
    const db = this.requireDb();
    const provider = this.embeddings.getActive();
    const activeSpace = embeddingSpaceKey(provider);
    const storedSpace = this.readMeta(db, 'embedding_space');
    const existingCount = (db.query('SELECT COUNT(*) AS n FROM code_chunks').get() as { n: number }).n;
    const dimsChanged = provider.dimensions !== this.vectorDims;
    const forceReembed = (existingCount > 0 && storedSpace !== activeSpace) || dimsChanged;
    if (forceReembed) {
      // Clear old-space chunks & embedding_space upfront so aborted/partial builds NEVER mix spaces or dims
      this.resetIndexForProvider(db, provider.dimensions);
    }
    const buildMutationEpoch = ++this.mutationEpoch;

    const skipped: CodeIndexSkipReport = {
      tooLarge: 0,
      overFileCap: 0,
      overTotalBytes: 0,
      binary: 0,
      ignoredByGitignore: 0,
      readErrors: 0,
      chunkedByWindow: 0,
    };

    const discovered: string[] = [];
    const walk = (dir: string, inheritedRules: readonly GitignoreRule[]): void => {
      const localRules = [...inheritedRules, ...loadGitignoreRules(dir, this.workspaceRoot)];
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        skipped.readErrors += 1;
        return;
      }
      entries.sort();
      for (const name of entries) {
        const full = join(dir, name);
        const rel = relative(this.workspaceRoot, full).replace(/\\/g, '/');
        let st: ReturnType<typeof lstatSync>;
        try {
          st = lstatSync(full);
        } catch {
          skipped.readErrors += 1;
          continue;
        }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          if (ALWAYS_IGNORE_DIRS.has(name)) continue;
          if (isIgnoredByRules(rel, true, localRules)) {
            skipped.ignoredByGitignore += 1;
            continue;
          }
          walk(full, localRules);
        } else if (st.isFile()) {
          if (isSensitiveWorkspaceFilePath(rel) || isIgnoredByRules(rel, false, localRules)) {
            skipped.ignoredByGitignore += 1;
            continue;
          }
          if (discovered.length >= this.maxFiles) {
            skipped.overFileCap += 1;
            continue;
          }
          discovered.push(rel);
        }
      }
    };
    walk(this.workspaceRoot, []);

    const existingRows = db.query('SELECT DISTINCT path, file_revision FROM code_chunks').all() as Array<{ path: string; file_revision: string }>;
    const existingByPath = new Map<string, string>(existingRows.map((r) => [r.path, r.file_revision]));
    const discoveredSet = new Set(discovered);

    let indexedFiles = 0;
    let skippedUnchanged = 0;
    let totalBytes = 0;
    let consecutiveFailures = 0;
    let aborted = false;

    for (let idx = 0; idx < discovered.length; idx += 1) {
      if (signal?.aborted || this.epoch !== startEpoch || this.mutationEpoch !== buildMutationEpoch || !this.db) {
        aborted = true;
        break;
      }
      const rel = discovered[idx]!;
      // Re-validate every directory and leaf component right before reading so intermediate
      // directories swapped to symlinks during slow async builds are never followed.
      const preChecked = resolveSafeNonSymlinkFile(this.workspaceRoot, rel);
      if (preChecked.kind !== 'ok') {
        discoveredSet.delete(rel);
        if (preChecked.kind === 'rejected') skipped.readErrors += 1;
        continue;
      }
      const full = preChecked.fullPath;
      const read = readCodeIndexFile(full, rel, this.maxFileBytes);
      if (read.kind === 'too-large') {
        discoveredSet.delete(rel);
        skipped.tooLarge += 1;
        continue;
      }
      if (read.kind === 'binary') {
        discoveredSet.delete(rel);
        skipped.binary += 1;
        continue;
      }
      if (read.kind !== 'ok' || read.content === undefined || read.revision === undefined || read.mtimeMs === undefined) {
        skipped.readErrors += 1;
        continue;
      }
      const nextTotalBytes = totalBytes + (read.bytes ?? 0);
      if (nextTotalBytes > this.maxTotalBytes) {
        skipped.overTotalBytes += 1;
        continue;
      }
      totalBytes = nextTotalBytes;
      if (!forceReembed && existingByPath.get(rel) === read.revision) {
        skippedUnchanged += 1;
        continue;
      }

      try {
        const mergedSecrets = this.mergeSecretValues(extraSecretValues);
        const redactedContent = redactTextPreservingLines(read.content, mergedSecrets);
        const chunked = await chunkCodeFile(rel, redactedContent);
        if (this.epoch !== startEpoch || this.mutationEpoch !== buildMutationEpoch || !this.db) { aborted = true; break; }
        if (chunked.mode === 'window') skipped.chunkedByWindow += 1;
        if (chunked.mode === 'empty' || chunked.chunks.length === 0) {
          this.removeFileChunks(db, rel);
        } else {
          const redactedTexts = chunked.chunks.map((c) => redactTextPreservingLines(c.embedText, mergedSecrets));
          const vectors = await this.embedTextsBatched(provider, redactedTexts, signal);
          if (
            this.epoch !== startEpoch
            || this.mutationEpoch !== buildMutationEpoch
            || !this.db
            || provider.dimensions !== this.vectorDims
          ) {
            aborted = true;
            break;
          }
          const curStoredSpace = this.readMeta(db, 'embedding_space');
          if (curStoredSpace !== null && curStoredSpace !== activeSpace) {
            aborted = true;
            break;
          }
          // Re-verify non-symlink path and physical stat identity after async embedding
          let postChanged = false;
          const postChecked = resolveSafeNonSymlinkFile(this.workspaceRoot, rel);
          if (postChecked.kind !== 'ok' || postChecked.fullPath !== full) {
            postChanged = true;
          } else {
            try {
              const postFd = openSync(postChecked.fullPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
              try {
                const postStat = fstatSync(postFd);
                if (statIdentityOf(postStat) !== read.statIdentity) {
                  postChanged = true;
                }
              } finally {
                closeSync(postFd);
              }
            } catch {
              postChanged = true;
            }
          }
          if (postChanged) {
            continue;
          }
          this.replaceFileChunks(
            db,
            rel,
            read.mtimeMs,
            read.revision,
            chunked.chunks.map((c, ci) => ({ ...c, vector: vectors[ci]! })),
            provider.dimensions,
          );
          indexedFiles += 1;
        }
        consecutiveFailures = 0;
      } catch {
        skipped.readErrors += 1;
        consecutiveFailures += 1;
        if (consecutiveFailures >= MAX_CONSECUTIVE_INDEX_FAILURES) {
          aborted = true;
          break;
        }
      }

      if ((idx + 1) % 20 === 0) {
        await Promise.resolve();
      }
    }

    let removedFiles = 0;
    if (
      !aborted
      && this.epoch === startEpoch
      && this.mutationEpoch === buildMutationEpoch
      && this.db
      && provider.dimensions === this.vectorDims
    ) {
      for (const oldPath of existingByPath.keys()) {
        if (!discoveredSet.has(oldPath)) {
          this.removeFileChunks(db, oldPath);
          removedFiles += 1;
        }
      }
      // Every non-aborted build guarantees all remaining rows belong to `activeSpace`
      // (either `forceReembed` reset the index up front, DB started empty, or `storedSpace === activeSpace`),
      // even when individual unreadable/over-cap/concurrently-changed files were skipped.
      if (forceReembed || existingCount === 0 || storedSpace === activeSpace) {
        this.writeMeta(db, 'embedding_space', activeSpace);
      }
      this.writeMeta(db, 'built_at', String(Date.now()));
    }

    const totalChunks = this.db
      ? (this.db.query('SELECT COUNT(*) AS n FROM code_chunks').get() as { n: number }).n
      : 0;
    const report: CodeIndexBuildReport = {
      indexedFiles,
      skippedUnchanged,
      removedFiles,
      totalChunks,
      vectorBackend: this.vectorBackend,
      embeddingSpace: activeSpace,
      skipped,
      durationMs: Date.now() - startedAt,
      aborted,
    };
    if (!aborted && this.epoch === startEpoch) {
      this.lastBuild = report;
    }
    return report;
  }

  /**
   * Search the semantic code index.
   * Honors provider-space mismatch honesty: if stored `embedding_space !== activeSpace` or active
   * provider is non-semantic (`hashed`), degrades honestly to lexical + optional System One rerank
   * and labels hits `'lexical'`.
   */
  async search(
    query: string,
    options?: {
      readonly limit?: number | undefined;
      readonly judgmentPort?: JudgmentPort | undefined;
      readonly signal?: AbortSignal | undefined;
      readonly secretValues?: readonly string[] | undefined;
    },
  ): Promise<{
    readonly hits: readonly CodeIndexSearchHit[];
    readonly retrieval: 'semantic' | 'lexical';
    readonly reason?: string | undefined;
  }> {
    const startEpoch = this.epoch;
    const startMutationEpoch = this.mutationEpoch;
    const db = this.requireDb();
    const rawLimit = options?.limit;
    const normalizedLimit = typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 10;
    const limit = Math.max(1, Math.min(50, normalizedLimit));
    const provider = this.embeddings.getActive();
    const activeSpace = embeddingSpaceKey(provider);
    const storedSpace = this.readMeta(db, 'embedding_space');

    const mergedSecrets = this.mergeSecretValues(options?.secretValues);
    if (storedSpace !== activeSpace || provider.dimensions !== this.vectorDims) {
      const lexical = await this.searchLexical(query, limit, options?.judgmentPort, mergedSecrets, options?.signal, startEpoch);
      return {
        hits: lexical,
        retrieval: 'lexical',
        reason: storedSpace !== activeSpace
          ? (storedSpace
            ? `Embedding space mismatch (index=${storedSpace}, active=${activeSpace}); degraded to lexical search.`
            : 'Code index has no stamped embedding space yet; degraded to lexical search.')
          : `Embedding dimension mismatch (index=${this.vectorDims}, active=${provider.dimensions}); degraded to lexical search.`,
      };
    }

    const boundedQuery = sliceUtf16SafeStart(query, MAX_EMBED_QUERY_CHARS);
    const safeEmbedQuery = redactLocalText(boundedQuery, mergedSecrets);
    const [queryVec] = await provider.embedBatch([safeEmbedQuery], options?.signal);
    if (this.epoch !== startEpoch || !this.db) {
      throw new Error('CodeIndexStore was closed during search.');
    }
    const postActiveSpace = embeddingSpaceKey(this.embeddings.getActive());
    const postStoredSpace = this.readMeta(db, 'embedding_space');
    if (
      this.mutationEpoch !== startMutationEpoch
      || postStoredSpace !== activeSpace
      || postActiveSpace !== activeSpace
      || provider.dimensions !== this.vectorDims
    ) {
      const lexical = await this.searchLexical(query, limit, options?.judgmentPort, mergedSecrets, options?.signal, startEpoch);
      return {
        hits: lexical,
        retrieval: 'lexical',
        reason: 'Embedding space or index dimensions changed during search; degraded to lexical search.',
      };
    }
    if (!queryVec) {
      return { hits: [], retrieval: provider.semanticRetrievalAvailable ? 'semantic' : 'lexical' };
    }

    let vectorMatches: Array<{ readonly rowid: number; readonly distance: number; readonly similarity: number }> = [];
    if (this.vectorBackend === 'sqlite-vec') {
      const qBlob = encodeEmbeddingBlob(queryVec, provider.dimensions);
      const rows = db
        .query('SELECT rowid, distance FROM code_vectors WHERE embedding MATCH ? AND k = ? ORDER BY distance')
        .all(qBlob, limit) as Array<{ rowid: number; distance: number }>;
      vectorMatches = rows.map((r) => ({ rowid: r.rowid, distance: r.distance, similarity: distanceToSimilarity(r.distance) }));
    } else {
      const allVecs = db.query('SELECT rowid, embedding FROM code_vectors_fallback').all() as Array<{ rowid: number; embedding: Uint8Array }>;
      vectorMatches = topKCosineSearch(queryVec, allVecs, limit);
    }

    const retrievalMode: 'semantic' | 'lexical' = provider.semanticRetrievalAvailable ? 'semantic' : 'lexical';
    const hits: CodeIndexSearchHit[] = [];
    const byRowId = db.query('SELECT chunk_id, path, lang, symbol, kind, start_line, end_line FROM code_chunks WHERE rowid = ?');
    for (const m of vectorMatches) {
      const row = byRowId.get(m.rowid) as {
        chunk_id: string;
        path: string;
        lang: string;
        symbol: string;
        kind: string;
        start_line: number;
        end_line: number;
      } | null;
      if (!row) continue;
      const snippet = this.readChunkSnippet(row.path, row.start_line, row.end_line, undefined, 600, mergedSecrets);
      hits.push({
        chunkId: row.chunk_id,
        path: row.path,
        lang: row.lang,
        symbol: row.symbol,
        kind: row.kind,
        startLine: row.start_line,
        endLine: row.end_line,
        score: m.similarity,
        retrieval: retrievalMode,
        snippet,
      });
    }
    this.mayHoldOldChunks &&= db.query(`SELECT 1 FROM code_chunks WHERE ${OLD_CHUNKING_SQL} LIMIT 1`).get() !== null;
    return {
      hits,
      retrieval: retrievalMode,
      ...(this.mayHoldOldChunks ? { reason: 'This index is from an earlier version and lacks the code outside functions. `codebase_build` adds it.' } : {}),
    };
  }

  private readChunkSnippet(
    relPath: string,
    startLine: number,
    endLine: number,
    expectedMtime?: number,
    maxChars = 600,
    secretValues?: readonly string[],
  ): string | undefined {
    if (isSensitiveWorkspaceFilePath(relPath)) {
      return '';
    }
    const checked = resolveSafeNonSymlinkFile(this.workspaceRoot, relPath);
    if (checked.kind !== 'ok') {
      return undefined;
    }
    if (isSensitiveWorkspaceFilePath(checked.relPath)) {
      return '';
    }
    const full = checked.fullPath;
    let fd: number | undefined;
    try {
      fd = openSync(full, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > MAX_LEXICAL_SOURCE_BYTES) return undefined;
      if (expectedMtime !== undefined && Math.abs(Math.floor(st.mtimeMs) - expectedMtime) > STALE_MTIME_TOLERANCE_MS) {
        return undefined;
      }
      const redactedContent = redactTextPreservingLines(readFileSync(fd, 'utf8'), secretValues);
      const lines = redactedContent.split('\n');
      const sliced = lines.slice(Math.max(0, startLine - 1), endLine).join('\n');
      return sliceUtf16SafeStart(sliced, maxChars);
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }
  }

  private async searchLexical(
    query: string,
    limit: number,
    judgmentPort?: JudgmentPort,
    secretValues?: readonly string[],
    signal?: AbortSignal,
    startEpoch = this.epoch,
  ): Promise<CodeIndexSearchHit[]> {
    if (signal?.aborted) {
      throw new Error('Code index search aborted.');
    }
    if (this.epoch !== startEpoch || !this.db) {
      throw new Error('CodeIndexStore was closed during search.');
    }
    const db = this.requireDb();
    const MAX_LEXICAL_TERMS = 64;
    const boundedQuery = query.slice(0, 4_096);
    const terms = [
      ...new Set(
        boundedQuery
          .toLowerCase()
          .split(/[^a-z0-9_.-]+/)
          .filter((t) => t.length > 1),
      ),
    ].slice(0, MAX_LEXICAL_TERMS);
    const maxCandidates = limit * 5;
    let candidates: Array<{
      chunk_id: string;
      path: string;
      lang: string;
      symbol: string;
      kind: string;
      start_line: number;
      end_line: number;
      mtime: number;
    }>;
    if (terms.length > 0) {
      const clauses = terms.map(() => "(lower(symbol) LIKE ? ESCAPE '\\' OR lower(path) LIKE ? ESCAPE '\\')").join(' OR ');
      const params: Array<string | number> = [];
      for (const t of terms) {
        const escaped = t.replace(/[\\%_]/g, '\\$&');
        params.push(`%${escaped}%`, `%${escaped}%`);
      }
      params.push(maxCandidates);
      candidates = db
        .query(`SELECT chunk_id, path, lang, symbol, kind, start_line, end_line, mtime FROM code_chunks WHERE ${clauses} LIMIT ?`)
        .all(...params) as typeof candidates;
      if (candidates.length === 0) {
        candidates = db
          .query('SELECT chunk_id, path, lang, symbol, kind, start_line, end_line, mtime FROM code_chunks LIMIT ?')
          .all(maxCandidates) as typeof candidates;
      }
    } else {
      candidates = db
        .query('SELECT chunk_id, path, lang, symbol, kind, start_line, end_line, mtime FROM code_chunks LIMIT ?')
        .all(maxCandidates) as typeof candidates;
    }

    const redactedQuery = redactLocalText(boundedQuery, secretValues);
    const preScored: Array<{
      readonly candidate: (typeof candidates)[number];
      readonly redactedFullSnippet: string;
      readonly snippet: string;
      score: number;
    }> = [];
    for (const c of candidates) {
      if (signal?.aborted) {
        throw new Error('Code index search aborted.');
      }
      if (this.epoch !== startEpoch || !this.db) {
        throw new Error('CodeIndexStore was closed during search.');
      }
      const readSnippet = this.readChunkSnippet(c.path, c.start_line, c.end_line, c.mtime, MAX_LEXICAL_SOURCE_BYTES, secretValues);
      const redactedFullSnippet = readSnippet !== undefined
        ? readSnippet
        : redactLocalText(`${c.path}:${c.symbol}`, secretValues);
      const snippet = sliceUtf16SafeStart(redactedFullSnippet, 600);
      const hay = `${c.path} ${c.symbol} ${redactedFullSnippet}`.toLowerCase();
      let overlap = 0;
      for (const t of terms) {
        if (hay.includes(t)) overlap += 1;
      }
      const score = terms.length > 0 ? overlap / terms.length : 0.5;
      preScored.push({
        candidate: c,
        redactedFullSnippet,
        snippet,
        score,
      });
    }

    // Pre-rank lexically so optional System One reranking only inspects the top bounded subset
    preScored.sort((a, b) => b.score - a.score);

    if (judgmentPort) {
      const rerankCandidateCap = Math.min(preScored.length, MAX_RERANK_CANDIDATES, Math.max(limit * 2, 1));
      let totalRerankCalls = 0;
      for (let idx = 0; idx < rerankCandidateCap && totalRerankCalls < MAX_RERANK_CALLS_PER_SEARCH; idx += 1) {
        const entry = preScored[idx]!;
        const c = entry.candidate;
        // Split very large chunks with overlap so System One rerank sees bounded, REDACTED context
        const slices: string[] = [];
        for (
          let off = 0;
          off < entry.redactedFullSnippet.length && slices.length < MAX_RERANK_SLICES_PER_CHUNK;
          off += MAX_RERANK_CHUNK_CHARS - RERANK_OVERLAP_CHARS
        ) {
          slices.push(entry.redactedFullSnippet.slice(off, off + MAX_RERANK_CHUNK_CHARS));
          if (off + MAX_RERANK_CHUNK_CHARS >= entry.redactedFullSnippet.length) break;
        }
        let maxProb = 0;
        for (const sl of slices) {
          if (totalRerankCalls >= MAX_RERANK_CALLS_PER_SEARCH) break;
          if (signal?.aborted) {
            throw new Error('Code index search aborted.');
          }
          if (this.epoch !== startEpoch || !this.db) {
            throw new Error('CodeIndexStore was closed during search.');
          }
          totalRerankCalls += 1;
          try {
            const run = await withBatteryAbortSignal(
              signal,
              DEFAULT_TOOLS_BATTERY_TIMEOUT_MS,
              (batSignal) =>
                codeSearchRerankBattery.run(
                  judgmentPort,
                  {
                    query: redactedQuery,
                    path: c.path,
                    snippet: sl,
                  },
                  { site: 'tools-core.code-index.rerank', signal: batSignal },
                ),
            );
            if (signal?.aborted) {
              throw new Error('Code index search aborted.');
            }
            if (this.epoch !== startEpoch || !this.db) {
              throw new Error('CodeIndexStore was closed during search.');
            }
            if (run.readings.relevant.probability > maxProb) maxProb = run.readings.relevant.probability;
          } catch (err) {
            if (signal?.aborted) {
              throw new Error('Code index search aborted.');
            }
            if (this.epoch !== startEpoch || !this.db) {
              throw new Error('CodeIndexStore was closed during search.');
            }
            // Fall back to lexical overlap on judgment error
            void err;
          }
        }
        if (maxProb > 0) entry.score = maxProb;
      }
    }

    const scored: CodeIndexSearchHit[] = preScored.map((entry) => ({
      chunkId: entry.candidate.chunk_id,
      path: entry.candidate.path,
      lang: entry.candidate.lang,
      symbol: entry.candidate.symbol,
      kind: entry.candidate.kind,
      startLine: entry.candidate.start_line,
      endLine: entry.candidate.end_line,
      score: entry.score,
      retrieval: 'lexical',
      snippet: entry.snippet,
    }));
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit);
  }
}

/**
 * Extract modified workspace paths from `write` / `edit` / `multi_edit` tool inputs for lazy reindexing.
 */
export function extractReindexPaths(toolInput: unknown): string[] {
  if (typeof toolInput !== 'object' || toolInput === null) return [];
  const obj = toolInput as Record<string, unknown>;
  const out = new Set<string>();
  const add = (v: unknown): void => {
    if (typeof v === 'string' && v.trim().length > 0) out.add(v.trim());
  };
  add(obj['path']);
  add(obj['file_path']);
  if (Array.isArray(obj['files'])) {
    for (const f of obj['files']) {
      if (typeof f === 'object' && f !== null) add((f as Record<string, unknown>)['path']);
    }
  }
  if (Array.isArray(obj['edits'])) {
    for (const e of obj['edits']) {
      if (typeof e === 'object' && e !== null) add((e as Record<string, unknown>)['path']);
    }
  }
  if (typeof obj['notebook_operations'] === 'object' && obj['notebook_operations'] !== null) {
    add((obj['notebook_operations'] as Record<string, unknown>)['path']);
  }
  return [...out];
}

/**
 * Lazy tool-site debounced incremental reindex scheduler (`300ms` per-path debounce, `unref`'d timers,
 * tracks `missedEdits` while paused and runs incremental build on `resume()`).
 */
export class CodeIndexReindexScheduler {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly missedEdits = new Set<string>();
  private paused = false;

  constructor(
    private readonly store: CodeIndexStore,
    private readonly debounceMs = DEFAULT_REINDEX_DEBOUNCE_MS,
  ) {}

  pause(): void {
    this.paused = true;
    for (const [path, t] of this.timers.entries()) {
      clearTimeout(t);
      this.missedEdits.add(path);
    }
    this.timers.clear();
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    if (this.missedEdits.size > 0) {
      this.missedEdits.clear();
      if (this.store.isKeepCurrent() && this.store.hasCompletedBuild()) {
        void this.store.buildFull().catch(() => {});
      }
    }
  }

  notifyToolWrite(toolInput: unknown): void {
    if (!this.store.isKeepCurrent()) return;
    if (!this.store.hasCompletedBuild()) return;
    const paths = extractReindexPaths(toolInput);
    for (const p of paths) {
      if (this.paused) {
        this.missedEdits.add(p);
        continue;
      }
      const prev = this.timers.get(p);
      if (prev) clearTimeout(prev);
      const timer = setTimeout(() => {
        this.timers.delete(p);
        if (!this.store.isKeepCurrent() || !this.store.hasCompletedBuild()) return;
        void this.store.indexSingleFile(p).catch(() => {});
      }, this.debounceMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.timers.set(p, timer);
    }
  }

  dispose(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.missedEdits.clear();
  }
}

export function createCodebaseTools(
  storeOrResolver: CodeIndexStore | ((workspaceRoot: string) => CodeIndexStore),
): CoreToolDefinition[] {
  const resolveStore = (workspaceRoot: string): CodeIndexStore =>
    typeof storeOrResolver === 'function' ? storeOrResolver(workspaceRoot) : storeOrResolver;

  const statusTool: CoreToolDefinition<Record<string, never>> = {
    name: 'codebase_status',
    riskClass: 'read',
    description: 'Inspect the semantic code index status (vector backend, embedding space, indexed file/chunk counts, keep-current state).',
    inputSchema: z.object({}),
    describeActivity: () => ({ label: 'Checking codebase index status' }),
    async execute(_input, ctx) {
      const { status, summary } = getCodebaseStatusForContext(storeOrResolver, ctx);
      return { ok: true, output: JSON.stringify(status, null, 2), summary };
    },
  };

  const buildTool: CoreToolDefinition<Record<string, never>> = {
    name: 'codebase_build',
    riskClass: 'write',
    description: 'Build or incrementally refresh the workspace semantic code index (SHA-256 skip unchanged, nested .gitignore aware).',
    inputSchema: z.object({}),
    describeActivity: () => ({ label: 'Building codebase semantic index' }),
    async execute(_input, ctx) {
      const { ok, report, summary } = await buildCodebaseForContext(storeOrResolver, ctx);
      return { ok, output: JSON.stringify(report, null, 2), summary };
    },
  };

  const searchTool: CoreToolDefinition<{ query: string; limit?: number | undefined }> = {
    name: 'codebase_search',
    riskClass: 'read',
    description: 'Search the workspace semantic code index (sqlite-vec / cosine similarity with honest lexical fallback on provider mismatch).',
    inputSchema: z.object({
      query: z.string().min(1).describe('Natural language or symbol query'),
      limit: z.number().int().positive().max(50).optional().describe('Maximum results (default 10)'),
    }),
    describeActivity: (input) => ({ label: `Searching codebase: ${input.query.slice(0, 48)}` }),
    async execute(input, ctx) {
      const { output, summary } = await runCodebaseSearchForContext(storeOrResolver, ctx, input.query, input.limit);
      return { ok: true, output, summary };
    },
  };

  const keepCurrentTool: CoreToolDefinition<{ enabled: boolean }> = {
    name: 'codebase_keep_current',
    riskClass: 'write',
    description: 'Enable or disable automatic incremental semantic code re-indexing on file writes/edits.',
    inputSchema: z.object({ enabled: z.boolean() }),
    describeActivity: (input) => ({ label: `Setting codebase keep-current=${input.enabled}` }),
    async execute(input, ctx) {
      const st = resolveStore(ctx.workspaceRoot);
      st.setKeepCurrent(input.enabled);
      return { ok: true, output: JSON.stringify({ keepCurrent: st.isKeepCurrent() }) };
    },
  };

  return [
    statusTool as CoreToolDefinition,
    buildTool as CoreToolDefinition,
    searchTool as CoreToolDefinition,
    keepCurrentTool as CoreToolDefinition,
  ];
}
