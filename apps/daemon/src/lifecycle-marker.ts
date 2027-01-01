/** `lifecycle.json` in the data folder: which versions have run, and which of their starts have failed. Loaded before anything large is. */
import { readFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { writeFileAside, writeFileAtomic } from '@goodvibes/sandbox';
import type { BootReceipt, UndoNote } from './boot-rollback.ts';
import { normalizeVersion } from './release-folders.ts';

/** So many failed starts in a row bring the version before back, however far they are apart. */
export const CRASH_LOOP_FAILED_START_THRESHOLD = 3;

const MAX_KEPT_STARTS = 20;

export interface LifecycleMarker {
  readonly version: string;
  /** What stood there before, until `version` has shown that it runs. */
  readonly versionBefore?: string | undefined;
  readonly lastStartedVersion?: string | undefined;
  readonly previousVersion?: string | undefined;
  /** When the starts of `version` began that have failed since one of them has run well. */
  readonly failedStartTimestamps: readonly number[];
  /** The last of those, as long as nobody knows that it has failed: it is underway, or has ended without a word. */
  readonly startUnderway?: number | undefined;
  readonly autoRollbackAt?: number | undefined;
  readonly rejectedVersion?: string | undefined;
  /** The opt-in modules that ran in the last version that has shown that it runs, or that an update has replaced. */
  readonly ranModules?: readonly string[] | undefined;
  readonly undoNext?: UndoNote | undefined;
  readonly receipts: readonly BootReceipt[];
}

export const lifecycleFile = (dataDir: string): string => join(dataDir, 'lifecycle.json');

export const isSameVersion = (a: string, b: string): boolean => normalizeVersion(a) === normalizeVersion(b);

const textOr = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const numberOr = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

/** `current` is the version that asks. Nothing is known of any before it when the file isn't there or can't be read. */
export function readLifecycle(path: string, current: string): LifecycleMarker {
  let raw: Partial<LifecycleMarker>;
  try {
    raw = (JSON.parse(readFileSync(path, 'utf8')) as Partial<LifecycleMarker> | null) ?? {};
  } catch {
    raw = {};
  }
  return {
    version: textOr(raw.version) ?? current,
    versionBefore: textOr(raw.versionBefore),
    lastStartedVersion: textOr(raw.lastStartedVersion),
    previousVersion: textOr(raw.previousVersion),
    failedStartTimestamps: Array.isArray(raw.failedStartTimestamps)
      ? raw.failedStartTimestamps.filter((at) => numberOr(at) !== undefined)
      : [],
    startUnderway: numberOr(raw.startUnderway),
    autoRollbackAt: numberOr(raw.autoRollbackAt),
    rejectedVersion: textOr(raw.rejectedVersion),
    ranModules: Array.isArray(raw.ranModules) ? raw.ranModules : undefined,
    undoNext: textOr(raw.undoNext?.version) === undefined ? undefined : raw.undoNext,
    receipts: Array.isArray(raw.receipts)
      ? raw.receipts.filter((one) => numberOr(one?.at) !== undefined && textOr(one?.message) !== undefined)
      : [],
  };
}

const written = (marker: LifecycleMarker): string => JSON.stringify(marker, null, 2);

export function writeLifecycle(path: string, marker: LifecycleMarker): void {
  writeFileAtomic(path, written(marker), { mode: 0o600, ensurePrivateParent: true });
}

/** The same while the service goes on. `place` puts it there, or leaves it when something else was noted meanwhile. */
export const writeLifecycleAside = (path: string, marker: LifecycleMarker, place: (put: () => void) => void): Promise<void> =>
  writeFileAside(path, written(marker), { place });

/** The starts of `version` that have failed in a row. One that went down with the whole computer, as in a power cut, is none. */
export function failedStarts({ version: noted, failedStartTimestamps, startUnderway }: LifecycleMarker, version: string, now: number): readonly number[] {
  if (!isSameVersion(noted, version)) return [];
  const computerStarted = now - uptime() * 1_000;
  return startUnderway !== undefined && startUnderway < computerStarted ? failedStartTimestamps.slice(0, -1) : failedStartTimestamps;
}

/** Whether the version before has come back already and has not shown since that it runs. Another version that starts then begins anew. */
export function rolledBackAt(marker: LifecycleMarker, version: string): number | undefined {
  const isRejected = marker.rejectedVersion !== undefined && isSameVersion(marker.rejectedVersion, version);
  return isSameVersion(marker.version, version) || isRejected ? marker.autoRollbackAt : undefined;
}

/** Notes a start. It counts as failed until it is known to be none, as a program that dies can't say so. */
export function withStart(marker: LifecycleMarker, version: string, at: number): LifecycleMarker {
  const isAnother = !isSameVersion(marker.version, version);
  return {
    ...marker,
    ...(isAnother ? { versionBefore: marker.version, undoNext: undefined } : {}),
    version,
    failedStartTimestamps: [...failedStarts(marker, version, at), at].slice(-MAX_KEPT_STARTS),
    startUnderway: at,
    autoRollbackAt: rolledBackAt(marker, version),
  };
}

/** For a start that has ended without having failed. */
export function withoutStart(marker: LifecycleMarker): LifecycleMarker {
  if (marker.startUnderway === undefined) return marker;
  return { ...marker, failedStartTimestamps: marker.failedStartTimestamps.slice(0, -1), startUnderway: undefined };
}
