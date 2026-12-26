import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from 'bun:sqlite';

/**
 * Lazy `sqlite-vec` extension loader with cached platform refusal and automatic
 * `pure-ts-cosine` fallback, lifted from `main@0793f5bee:platform/state/sqlite-vec-loader.ts`.
 */

export type VectorBackend = 'sqlite-vec' | 'pure-ts-cosine';
export const CODE_VECTOR_DIMS = 384;

export class SqliteVecPlatformUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SqliteVecPlatformUnsupportedError';
  }
}

let platformRefusal: string | null = null;

export function resetSqliteVecLoaderCacheForTests(): void {
  platformRefusal = null;
}

/** The library inside a compiled program. Not in one for macOS, whose SQLite loads none. */
function builtInVecLibrary(): string {
  let path: unknown;
  // Only the package for the computer the program is compiled for is there. In a `try` of its own the other one may be missing.
  if (process.arch === 'arm64') {
    try { path = require('sqlite-vec-linux-arm64/vec0.so'); } catch { /* not in this program */ }
  } else {
    try { path = require('sqlite-vec-linux-x64/vec0.so'); } catch { /* not in this program */ }
  }
  if (typeof path !== 'string') throw new SqliteVecPlatformUnsupportedError('This program has no sqlite-vec library inside.');
  return path;
}

/** SQLite loads only from a real file, and only while it opens it: it is written out for that moment. */
function loadBuiltInVec(db: Database): void {
  const library = readFileSync(builtInVecLibrary());
  const folder = mkdtempSync(join(tmpdir(), 'goodvibes-vec-'));
  try {
    const file = join(folder, 'vec0.so');
    writeFileSync(file, library, { mode: 0o700 });
    db.loadExtension(file);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/**
 * Attempt to load `sqlite-vec` into `db`.
 * Returns `'sqlite-vec'` if native `vec0` loaded cleanly, or `'pure-ts-cosine'` if the host SQLite
 * build refuses extension loading (e.g. macOS Apple SQLite with `OMIT_LOAD_EXTENSION`).
 */
export function loadSqliteVecOrFallback(db: Database): VectorBackend {
  if (platformRefusal !== null) return 'pure-ts-cosine';
  try {
    const inBunfs = import.meta.url.includes('/$bunfs/') || import.meta.url.includes('/~BUN/');
    if (inBunfs) {
      loadBuiltInVec(db);
      return 'sqlite-vec';
    }
    const req = createRequire(import.meta.url);
    const mod = req('sqlite-vec') as { load?: (target: Database) => void };
    if (typeof mod?.load !== 'function') {
      platformRefusal = 'sqlite-vec package does not expose load(db)';
      return 'pure-ts-cosine';
    }
    mod.load(db);
    return 'sqlite-vec';
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      err instanceof SqliteVecPlatformUnsupportedError
      || /OMIT_LOAD_EXTENSION|not authorized|extension loading|cannot open shared object|Cannot find module|Cannot find package|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|no such file|wrong ELF class|no suitable image|unsupported platform/i.test(msg)
    ) {
      platformRefusal = msg;
    }
    return 'pure-ts-cosine';
  }
}

export function encodeEmbeddingBlob(vec: readonly number[], dims = CODE_VECTOR_DIMS): Uint8Array {
  const arr = new Float32Array(dims);
  const len = Math.min(dims, vec.length);
  for (let i = 0; i < len; i += 1) {
    const v = vec[i]!;
    arr[i] = Number.isFinite(v) ? v : 0;
  }
  return new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
}

export function decodeEmbeddingBlob(blob: Uint8Array): Float32Array {
  if (blob.byteLength === 0 || blob.byteLength % 4 !== 0) {
    return new Float32Array(0);
  }
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}

export function normalizeVector(vec: ArrayLike<number>, dims = CODE_VECTOR_DIMS): number[] {
  const out = new Array<number>(dims).fill(0);
  let normSq = 0;
  const len = Math.min(dims, vec.length);
  for (let i = 0; i < len; i += 1) {
    const v = vec[i]!;
    const finite = Number.isFinite(v) ? v : 0;
    out[i] = finite;
    normSq += finite * finite;
  }
  const norm = Math.sqrt(normSq);
  if (norm > 0) {
    for (let i = 0; i < dims; i += 1) out[i] = out[i]! / norm;
  }
  return out;
}

export function distanceToSimilarity(distance: number): number {
  return Math.max(0, Math.min(1, 1 - (distance * distance) / 2));
}

/** So many more than are wanted are kept before the farthest of them are left out. */
const KEPT_BESIDE = 1_000;

export function topKCosineSearch(
  queryVec: readonly number[],
  rows: Iterable<{ readonly rowid: number; readonly embedding: Uint8Array }>,
  k: number,
): Array<{ readonly rowid: number; readonly distance: number; readonly similarity: number }> {
  const q = normalizeVector(queryVec, queryVec.length);
  const safeK = Number.isFinite(k) ? Math.max(1, Math.floor(k)) : 1;
  const scored: Array<{ readonly rowid: number; readonly distance: number; readonly similarity: number }> = [];
  const leaveClosest = (): void => {
    scored.sort((a, b) => a.distance - b.distance);
    scored.length = Math.min(scored.length, safeK);
  };
  for (const row of rows) {
    const vec = decodeEmbeddingBlob(row.embedding);
    if (vec.length === 0) continue;
    const len = Math.min(q.length, vec.length);
    let dot = 0;
    let qNorm = 0;
    let vNorm = 0;
    for (let i = 0; i < len; i += 1) {
      const a = q[i]!;
      const b = vec[i]!;
      dot += a * b;
      qNorm += a * a;
      vNorm += b * b;
    }
    const denom = Math.sqrt(qNorm) * Math.sqrt(vNorm);
    const cos = denom > 0 ? Math.max(-1, Math.min(1, dot / denom)) : 0;
    const distance = Math.sqrt(Math.max(0, 2 - 2 * cos));
    const similarity = distanceToSimilarity(distance);
    scored.push({ rowid: row.rowid, distance, similarity });
    if (scored.length >= safeK + KEPT_BESIDE) leaveClosest();
  }
  leaveClosest();
  return scored;
}
