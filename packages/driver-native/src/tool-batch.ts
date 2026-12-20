import { isAbsolute, normalize, resolve, sep } from 'node:path';
import type { RiskClass } from '@goodvibes/contracts';
import { resolvePathPreservingSymlinksBeforeDotDot } from '@goodvibes/driver-core';

/**
 * Parallel read-only tool call wave planner, post-approval runtime `AdmittedLanes` gate,
 * and bounded worker pool (`DEFAULT_MAX_PARALLEL_TOOL_CALLS = 8`) lifted from `main`.
 */

export const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 8;

export type ToolLane =
  | { readonly kind: 'alone' }
  | { readonly kind: 'read'; readonly paths: readonly string[] | undefined }
  | { readonly kind: 'write'; readonly paths: readonly string[] };

export interface ToolLaneInput {
  readonly riskClass?: RiskClass | undefined;
  readonly targetPaths?: readonly string[] | undefined;
  readonly argumentError?: string | undefined;
  readonly cwd: string;
}

function joinRawPath(base: string, tail: string): string {
  if (!tail) return base;
  if (isAbsolute(tail)) return tail;
  if (base.endsWith('/') || (process.platform === 'win32' && base.endsWith('\\'))) {
    return `${base}${tail}`;
  }
  return `${base}${sep}${tail}`;
}

function canonicalizeForOverlap(raw: string): readonly string[] | null {
  const norm = normalize(raw);
  if (!isAbsolute(raw) && !isAbsolute(norm)) {
    return [norm.toLowerCase()];
  }
  try {
    const resolved = normalize(resolvePathPreservingSymlinksBeforeDotDot(raw));
    const lowerNorm = norm.toLowerCase();
    const lowerResolved = resolved.toLowerCase();
    return lowerNorm === lowerResolved ? [lowerResolved] : [lowerResolved, lowerNorm];
  } catch {
    return null;
  }
}

function normalizeLanePaths(rawPaths: readonly string[] | undefined, cwd: string): { readonly ok: boolean; readonly paths: string[] } {
  if (!rawPaths || rawPaths.length === 0) return { ok: true, paths: [] };
  const resolvedCwd = (() => {
    try {
      return resolvePathPreservingSymlinksBeforeDotDot(cwd);
    } catch {
      return null;
    }
  })();
  if (resolvedCwd === null) return { ok: false, paths: [] };
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawPaths) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('~') || trimmed.includes('\0')) return { ok: false, paths: [] };
    const rawCandidate = isAbsolute(trimmed) ? trimmed : joinRawPath(resolvedCwd, trimmed);
    const abs = isAbsolute(trimmed) ? normalize(trimmed) : resolve(resolvedCwd, trimmed);
    let canonical: string;
    try {
      canonical = normalize(resolvePathPreservingSymlinksBeforeDotDot(rawCandidate));
    } catch {
      return { ok: false, paths: [] };
    }
    for (const candidate of [canonical, abs]) {
      const key = candidate.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(candidate);
      }
    }
  }
  return { ok: true, paths: out };
}

/** Classify a tool call into `'read'`, `'write'`, or `'alone'` for safe wave scheduling. */
export function toolCallLane(input: ToolLaneInput): ToolLane {
  if (input.argumentError !== undefined) {
    return { kind: 'read', paths: [] };
  }
  if (!input.riskClass) return { kind: 'alone' };
  if (input.riskClass === 'exec' || input.riskClass === 'network' || input.riskClass === 'admin') {
    return { kind: 'alone' };
  }
  if (input.riskClass === 'read') {
    const norm = normalizeLanePaths(input.targetPaths, input.cwd);
    if (!norm.ok || norm.paths.length === 0) {
      // Unbounded read (e.g. workspace grep/glob) can run concurrently with other reads,
      // but never concurrently with writes.
      return { kind: 'read', paths: undefined };
    }
    return { kind: 'read', paths: norm.paths };
  }
  // riskClass === 'write'
  const norm = normalizeLanePaths(input.targetPaths, input.cwd);
  if (!norm.ok || norm.paths.length === 0) {
    return { kind: 'alone' };
  }
  return { kind: 'write', paths: norm.paths };
}

function foldedPathsOverlap(na: string, nb: string): boolean {
  if (na === nb) return true;
  const aPrefix = na.endsWith(sep) ? na : `${na}${sep}`;
  const bPrefix = nb.endsWith(sep) ? nb : `${nb}${sep}`;
  return nb.startsWith(aPrefix) || na.startsWith(bPrefix);
}

/** Returns true if two paths are equal, nested inside one another, alias via symlinks/case, or cannot be proven disjoint. */
export function pathsOverlap(a: string, b: string): boolean {
  const aAbs = isAbsolute(a);
  const bAbs = isAbsolute(b);
  if (aAbs !== bAbs) return true;
  if (!aAbs && !bAbs) {
    // Normalize relative path pairs against a shared synthetic absolute root deep enough
    // that leading `..` segments never clip at filesystem root, so `.` and `..` properly
    // overlap their relative descendants (e.g. `.` vs `src/app.ts`, `..` vs `.`).
    const countDotDot = (p: string): number =>
      p.split(/[\\/]+/).filter((part) => part === '..').length;
    const depth = Math.max(countDotDot(a), countDotDot(b)) + 2;
    let seg = '__gv_rel__';
    while (a.includes(seg) || b.includes(seg)) seg += '_';
    const rootPrefix = process.platform === 'win32' ? 'C:\\' : '/';
    const syntheticRoot = `${rootPrefix}${Array.from({ length: depth }, (_, i) => `${seg}${i}`).join(sep)}`;
    const ra = normalize(resolve(syntheticRoot, a)).toLowerCase();
    const rb = normalize(resolve(syntheticRoot, b)).toLowerCase();
    return foldedPathsOverlap(ra, rb);
  }
  const ca = canonicalizeForOverlap(a);
  const cb = canonicalizeForOverlap(b);
  if (ca === null || cb === null) return true;
  for (const pa of ca) {
    for (const pb of cb) {
      if (foldedPathsOverlap(pa, pb)) return true;
    }
  }
  return false;
}

export function anyPathOverlap(a: readonly string[], b: readonly string[]): boolean {
  for (const pa of a) {
    for (const pb of b) {
      if (pathsOverlap(pa, pb)) return true;
    }
  }
  return false;
}

export function lanesConflict(a: ToolLane, b: ToolLane): boolean {
  if (a.kind === 'alone' || b.kind === 'alone') return true;
  if (a.kind === 'read' && b.kind === 'read') return false;
  if (a.kind === 'read' && b.kind === 'write') {
    if (a.paths === undefined) return true;
    return anyPathOverlap(a.paths, b.paths);
  }
  if (a.kind === 'write' && b.kind === 'read') {
    if (b.paths === undefined) return true;
    return anyPathOverlap(a.paths, b.paths);
  }
  return anyPathOverlap((a as { readonly paths: readonly string[] }).paths, (b as { readonly paths: readonly string[] }).paths);
}

interface OpenWave {
  readonly indices: number[];
  readonly read: string[];
  readonly written: string[];
  readUnknown: boolean;
}

/**
 * Partition tool call lanes into ordered sequential waves where every call inside a wave
 * can safely execute concurrently without violating read/write or write/write isolation.
 */
export function planToolBatch(lanes: readonly ToolLane[]): number[][] {
  const waves: number[][] = [];
  let open: OpenWave | null = null;

  const closeOpen = (): void => {
    if (open && open.indices.length > 0) {
      waves.push(open.indices);
    }
    open = null;
  };

  for (let i = 0; i < lanes.length; i += 1) {
    const lane = lanes[i]!;
    if (lane.kind === 'alone') {
      closeOpen();
      waves.push([i]);
      continue;
    }
    if (!open) {
      open = {
        indices: [i],
        read: lane.kind === 'read' && lane.paths ? [...lane.paths] : [],
        written: lane.kind === 'write' ? [...lane.paths] : [],
        readUnknown: lane.kind === 'read' && lane.paths === undefined,
      };
      continue;
    }

    if (lane.kind === 'read') {
      const canJoin = lane.paths === undefined
        ? open.written.length === 0
        : !anyPathOverlap(lane.paths, open.written);
      if (canJoin) {
        open.indices.push(i);
        if (lane.paths === undefined) open.readUnknown = true;
        else open.read.push(...lane.paths);
      } else {
        closeOpen();
        open = {
          indices: [i],
          read: lane.paths ? [...lane.paths] : [],
          written: [],
          readUnknown: lane.paths === undefined,
        };
      }
      continue;
    }

    // lane.kind === 'write'
    const canJoin = !open.readUnknown
      && !anyPathOverlap(lane.paths, open.read)
      && !anyPathOverlap(lane.paths, open.written);
    if (canJoin) {
      open.indices.push(i);
      open.written.push(...lane.paths);
    } else {
      closeOpen();
      open = {
        indices: [i],
        read: [],
        written: [...lane.paths],
        readUnknown: false,
      };
    }
  }

  closeOpen();
  return waves;
}

/**
 * Runtime post-approval lane gate ensuring conflicting tool lanes never overlap
 * even if hooks/approvals mutated arguments after wave planning.
 */
export class AdmittedLanes {
  private readonly active = new Set<{ readonly lane: ToolLane }>();
  private readonly waiters: Array<() => void> = [];

  private hasConflict(lane: ToolLane): boolean {
    for (const entry of this.active) {
      if (lanesConflict(entry.lane, lane)) return true;
    }
    return false;
  }

  async enter(lane: ToolLane, signal?: AbortSignal): Promise<() => void> {
    const makeAbortError = (): Error => {
      if (signal?.reason instanceof Error) return signal.reason;
      const err = new Error('Tool lane admission aborted');
      err.name = 'AbortError';
      return err;
    };
    if (signal?.aborted) {
      throw makeAbortError();
    }
    while (this.hasConflict(lane)) {
      if (signal?.aborted) {
        throw makeAbortError();
      }
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const onWake = (): void => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        const onAbort = (): void => {
          if (settled) return;
          settled = true;
          const idx = this.waiters.indexOf(onWake);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(makeAbortError());
        };
        this.waiters.push(onWake);
        if (signal) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    }
    if (signal?.aborted) {
      throw makeAbortError();
    }
    const token = { lane };
    this.active.add(token);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active.delete(token);
      const pending = this.waiters.splice(0, this.waiters.length);
      for (const wake of pending) wake();
    };
  }
}

/**
 * Execute `items` with up to `maxParallel` concurrent workers, returning results in exact
 * original input order. On a fatal throw, stops starting new items, awaits already-started
 * workers so receipts settle cleanly, and rethrows the first fatal error.
 */
export async function runBounded<TItem, TResult>(
  items: readonly TItem[],
  maxParallel: number,
  worker: (item: TItem, index: number) => Promise<TResult>,
  onFatalError?: () => void,
): Promise<TResult[]> {
  if (items.length === 0) return [];
  const safeMax = Number.isFinite(maxParallel) ? Math.floor(maxParallel) : DEFAULT_MAX_PARALLEL_TOOL_CALLS;
  const limit = Math.max(1, Math.min(safeMax, items.length));
  const results = new Array<TResult>(items.length);
  let nextIdx = 0;
  let fatalErr: unknown = undefined;
  let hasFatal = false;

  const runWorker = async (): Promise<void> => {
    while (!hasFatal) {
      const idx = nextIdx;
      if (idx >= items.length) return;
      nextIdx += 1;
      try {
        results[idx] = await worker(items[idx]!, idx);
      } catch (err) {
        if (!hasFatal) {
          hasFatal = true;
          fatalErr = err;
          onFatalError?.();
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  if (hasFatal) throw fatalErr;
  return results;
}
