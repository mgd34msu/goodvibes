import type { RiskClass } from '@goodvibes/contracts';
import { pathsOnDisk, pathsOverlap } from '@goodvibes/tools-core';

/**
 * Parallel read-only tool call wave planner, post-approval runtime `AdmittedLanes` gate,
 * and bounded worker pool (`DEFAULT_MAX_PARALLEL_TOOL_CALLS = 8`).
 */

export const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 8;

export type ToolLane =
  | { readonly kind: 'alone' }
  /** It only reads what lies on other computers. */
  | { readonly kind: 'elsewhere' }
  | { readonly kind: 'read'; readonly paths: readonly string[] | undefined }
  | { readonly kind: 'write'; readonly paths: readonly string[] };

export interface ToolLaneInput {
  readonly riskClass?: RiskClass | undefined;
  readonly isRepeatable?: boolean | undefined;
  readonly targetPaths?: readonly string[] | undefined;
  /** What the tool says of this call itself, where its class doesn't tell. */
  readonly amongOthers?: 'alone' | 'waits' | undefined;
  readonly argumentError?: string | undefined;
  readonly cwd: string;
}

/** Classify a tool call into `'read'`, `'elsewhere'`, `'write'`, or `'alone'` for safe wave scheduling. */
export function toolCallLane(input: ToolLaneInput): ToolLane {
  if (input.argumentError !== undefined) {
    return { kind: 'read', paths: [] };
  }
  if (!input.riskClass || input.amongOthers === 'alone') return { kind: 'alone' };
  if (input.riskClass === 'network' && input.isRepeatable) return { kind: 'elsewhere' };
  if (input.riskClass === 'exec' || input.riskClass === 'network' || input.riskClass === 'admin') {
    return { kind: 'alone' };
  }
  if (input.riskClass === 'read') {
    // Unbounded read (e.g. workspace grep/glob) can run concurrently with other reads,
    // but never concurrently with writes.
    return { kind: 'read', paths: pathsOnDisk(input.targetPaths, input.cwd) };
  }
  // riskClass === 'write'
  const paths = pathsOnDisk(input.targetPaths, input.cwd);
  return paths ? { kind: 'write', paths } : { kind: 'alone' };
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
  if (a.kind === 'elsewhere' || b.kind === 'elsewhere') return false;
  if (a.kind === 'read' && b.kind === 'read') return false;
  return a.paths === undefined || b.paths === undefined || anyPathOverlap(a.paths, b.paths);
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

    if (lane.kind === 'elsewhere') {
      open.indices.push(i);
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
