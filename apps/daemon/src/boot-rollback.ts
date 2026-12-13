import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { syncDirectoryBestEffort, writeFileAtomic } from '@goodvibes/sandbox';

/** Consecutive failed starts within the crash-loop window that arm automatic rollback. */
export const CRASH_LOOP_FAILED_START_THRESHOLD = 3;

/** Time window (ms) in which consecutive failed starts count as a crash loop. */
export const CRASH_LOOP_WINDOW_MS = 10 * 60 * 1000;

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (string | number)[];
}

export function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^v/i, '');
}

export function parseSemver(raw: string): ParsedSemver | null {
  const clean = normalizeVersion(raw).split('+')[0] ?? '';
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(clean);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prerelease = match[4]
    ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return { major, minor, patch, prerelease };
}

/** Compare two semver strings (`-1` if a < b, `0` if equal, `1` if a > b). Invalid semver never beats valid semver. */
export function compareVersions(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    if (typeof ia === 'number' && typeof ib === 'number') return ia < ib ? -1 : 1;
    if (typeof ia === 'number') return -1;
    if (typeof ib === 'number') return 1;
    return ia < ib ? -1 : 1;
  }
  return 0;
}

export interface BootReceipt {
  readonly at: number;
  readonly kind: 'rollback' | 'update' | 'update-error' | 'update-recovered';
  readonly message: string;
}

export interface LifecycleMarker {
  readonly version: string;
  readonly lastStartedVersion?: string | undefined;
  readonly previousVersion?: string | undefined;
  readonly failedStartTimestamps: readonly number[];
  readonly autoRollbackAt?: number | undefined;
  readonly rejectedVersion?: string | undefined;
  readonly receipts: readonly BootReceipt[];
}

export interface CrashLoopRollbackInput {
  readonly currentVersion: string;
  readonly lastStartedVersion: string | undefined;
  readonly failedStarts: number;
  readonly autoRollbackAt: number | undefined;
  readonly hasKeptPrevious: boolean;
  readonly previousVersion?: string | undefined;
  readonly rejectedVersion?: string | undefined;
  readonly threshold?: number | undefined;
}

export type CrashLoopRollbackVerdict =
  | {
      readonly rollback: false;
      readonly reason:
        | 'healthy'
        | 'already-rolled-back'
        | 'previously-healthy-build'
        | 'no-kept-previous'
        | 'previous-is-rejected'
        | 'previous-not-older';
    }
  | { readonly rollback: true; readonly failedStarts: number };

/**
 * Pure decision logic enforcing all 4 crash-loop rollback safety invariants:
 * 1. Threshold: requires `failedStarts >= threshold` (default 3) rapid previous failed starts.
 * 2. Anti-oscillation: never rolls back twice in a row (`autoRollbackAt !== undefined`).
 * 3. Healthy-build immunity: never blames a version that has already reached healthy startup on this host.
 * 4. Valid target: never claims rollback without a kept `.previous` binary, never rolls back onto `rejectedVersion`,
 *    and never rolls back onto a kept copy that is not strictly older than the running build.
 */
export function decideCrashLoopRollback(input: CrashLoopRollbackInput): CrashLoopRollbackVerdict {
  const threshold = Math.max(1, input.threshold ?? CRASH_LOOP_FAILED_START_THRESHOLD);
  if (input.failedStarts < threshold) {
    return { rollback: false, reason: 'healthy' };
  }
  if (input.autoRollbackAt !== undefined) {
    return { rollback: false, reason: 'already-rolled-back' };
  }
  if (
    input.lastStartedVersion !== undefined
    && normalizeVersion(input.lastStartedVersion) === normalizeVersion(input.currentVersion)
  ) {
    return { rollback: false, reason: 'previously-healthy-build' };
  }
  if (!input.hasKeptPrevious) {
    return { rollback: false, reason: 'no-kept-previous' };
  }
  if (
    input.previousVersion !== undefined
    && input.rejectedVersion !== undefined
    && normalizeVersion(input.previousVersion) === normalizeVersion(input.rejectedVersion)
  ) {
    return { rollback: false, reason: 'previous-is-rejected' };
  }
  if (
    input.previousVersion !== undefined
    && compareVersions(input.previousVersion, input.currentVersion) >= 0
  ) {
    return { rollback: false, reason: 'previous-not-older' };
  }
  return { rollback: true, failedStarts: input.failedStarts };
}

export function formatReceiptTimestamp(at: number): string {
  const d = new Date(at);
  return d.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

export function crashLoopRollbackReceipt(input: {
  readonly failedStarts: number;
  readonly restoredLabels: readonly string[];
  readonly rejectedVersion: string;
  readonly at: number;
}): string {
  const files = input.restoredLabels.join(', ');
  return (
    `Rolled back to the previously installed version at ${formatReceiptTimestamp(input.at)}: `
    + `version ${input.rejectedVersion} failed to start ${input.failedStarts} times in a row `
    + `(${files} restored from kept .previous copy). The failing version is held as rejected until a newer release ships.`
  );
}

export interface RollbackTargetFile {
  readonly label: string;
  readonly path: string;
  readonly previousVersion?: string | undefined;
}

export interface BootRollbackCoordinatorOptions {
  readonly dataDir: string;
  readonly currentVersion: string;
  readonly targets?: readonly RollbackTargetFile[] | undefined;
  readonly threshold?: number | undefined;
  readonly windowMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

export type BootAttemptResult =
  | {
      readonly rolledBack: true;
      readonly failedStarts: number;
      readonly restored: readonly string[];
      readonly rejectedVersion: string;
      readonly receipt: BootReceipt;
    }
  | {
      readonly rolledBack: false;
      readonly reason:
        | 'healthy'
        | 'already-rolled-back'
        | 'previously-healthy-build'
        | 'no-kept-previous'
        | 'previous-is-rejected'
        | 'previous-not-older';
      readonly failedStarts: number;
    };

/**
 * Thrown by `startDaemon()` when crash-loop auto-rollback restored `.previous` binaries so
 * the broken build exits cleanly and the supervisor launches the restored binary instead.
 */
export class BootRollbackTriggeredError extends Error {
  readonly code = 'BOOT_ROLLBACK_TRIGGERED';
  constructor(readonly result: Extract<BootAttemptResult, { rolledBack: true }>) {
    super(result.receipt.message);
    this.name = 'BootRollbackTriggeredError';
  }
}

function readPreviousVersionSidecar(targetPath: string): string | undefined {
  const sidecarPath = `${targetPath}.previous.version`;
  if (!existsSync(sidecarPath)) return undefined;
  try {
    const text = readFileSync(sidecarPath, 'utf8').trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

export function writePreviousVersionSidecar(targetPath: string, version: string): void {
  const sidecarPath = `${targetPath}.previous.version`;
  try {
    writeFileAtomic(sidecarPath, `${normalizeVersion(version)}\n`, { mode: 0o600, ensurePrivateParent: false });
  } catch {
    // Best-effort sidecar; lifecycle.json also records previousVersion
  }
}

export class BootRollbackCoordinator {
  readonly markerPath: string;
  private readonly currentVersion: string;
  private readonly targets: readonly RollbackTargetFile[];
  private readonly threshold: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(options: BootRollbackCoordinatorOptions) {
    this.markerPath = join(options.dataDir, 'lifecycle.json');
    this.currentVersion = options.currentVersion;
    this.targets = options.targets ?? [];
    this.threshold = Math.max(1, options.threshold ?? CRASH_LOOP_FAILED_START_THRESHOLD);
    this.windowMs = Math.max(1_000, options.windowMs ?? CRASH_LOOP_WINDOW_MS);
    this.now = options.now ?? (() => Date.now());
  }

  readMarker(): LifecycleMarker {
    if (!existsSync(this.markerPath)) {
      return {
        version: this.currentVersion,
        failedStartTimestamps: [],
        receipts: [],
      };
    }
    try {
      const raw = JSON.parse(readFileSync(this.markerPath, 'utf8')) as Partial<LifecycleMarker>;
      return {
        version: typeof raw.version === 'string' ? raw.version : this.currentVersion,
        ...(typeof raw.lastStartedVersion === 'string' ? { lastStartedVersion: raw.lastStartedVersion } : {}),
        ...(typeof raw.previousVersion === 'string' ? { previousVersion: raw.previousVersion } : {}),
        failedStartTimestamps: Array.isArray(raw.failedStartTimestamps)
          ? raw.failedStartTimestamps.filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
          : [],
        ...(typeof raw.autoRollbackAt === 'number' ? { autoRollbackAt: raw.autoRollbackAt } : {}),
        ...(typeof raw.rejectedVersion === 'string' ? { rejectedVersion: raw.rejectedVersion } : {}),
        receipts: Array.isArray(raw.receipts)
          ? raw.receipts.filter(
              (r): r is BootReceipt =>
                Boolean(r && typeof r === 'object' && typeof r.at === 'number' && typeof r.message === 'string'),
            )
          : [],
      };
    } catch {
      return {
        version: this.currentVersion,
        failedStartTimestamps: [],
        receipts: [],
      };
    }
  }

  private writeMarker(marker: LifecycleMarker): void {
    writeFileAtomic(this.markerPath, JSON.stringify(marker, null, 2), { mode: 0o600, ensurePrivateParent: true });
  }

  /** Record the version preserved in `.previous` right after an update swaps binaries, resetting crash-loop counters. */
  recordPreviousVersion(previousVersion: string, installedVersion?: string): void {
    const prev = this.readMarker();
    const { autoRollbackAt: _clearedRollback, ...rest } = prev;
    this.writeMarker({
      ...rest,
      ...(installedVersion !== undefined ? { version: installedVersion } : {}),
      previousVersion: normalizeVersion(previousVersion),
      failedStartTimestamps: [],
    });
  }

  /**
   * Called at the very top of daemon boot before starting subsystems that can fail.
   * Evaluates whether prior rapid failed starts require restoring `.previous` binaries.
   * Multi-target swaps are all-or-nothing: any failure unwinds previously swapped targets.
   */
  recordBootAttemptAndCheckRollback(): BootAttemptResult {
    const ts = this.now();
    const prev = this.readMarker();
    const sameVersion = normalizeVersion(prev.version) === normalizeVersion(this.currentVersion);
    // Reject future timestamps (e.g. backwards NTP clock step) so stale failures don't stay pinned forever
    const recentFailures = sameVersion
      ? prev.failedStartTimestamps.filter((t) => t <= ts && ts - t <= this.windowMs)
      : [];

    const restorable = this.targets.filter((t) => existsSync(`${t.path}.previous`));
    const previousVersion = restorable.find((t) => t.previousVersion)?.previousVersion
      ?? restorable.map((t) => readPreviousVersionSidecar(t.path)).find((v): v is string => v !== undefined)
      ?? prev.previousVersion;

    const verdict = decideCrashLoopRollback({
      currentVersion: this.currentVersion,
      lastStartedVersion: prev.lastStartedVersion,
      failedStarts: recentFailures.length,
      autoRollbackAt: prev.autoRollbackAt,
      hasKeptPrevious: restorable.length > 0,
      previousVersion,
      rejectedVersion: prev.rejectedVersion,
      threshold: this.threshold,
    });

    if (verdict.rollback) {
      const swapped: Array<{ readonly target: RollbackTargetFile; readonly hadLive: boolean }> = [];
      try {
        for (const target of restorable) {
          const previousPath = `${target.path}.previous`;
          const swapPath = `${target.path}.rollback-swap.${process.pid}`;
          const hadLive = existsSync(target.path);
          try {
            if (hadLive) {
              renameSync(target.path, swapPath);
              renameSync(previousPath, target.path);
              renameSync(swapPath, previousPath);
            } else {
              renameSync(previousPath, target.path);
            }
            swapped.push({ target, hadLive });
            syncDirectoryBestEffort(dirname(target.path));
          } catch (err) {
            if (existsSync(swapPath)) {
              if (!existsSync(target.path)) {
                try { renameSync(swapPath, target.path); } catch { /* ignore */ }
              } else if (!existsSync(previousPath)) {
                // Step 3 failed after Step 2 moved `.previous` -> live: restore `.previous` first, then live
                try {
                  renameSync(target.path, previousPath);
                  renameSync(swapPath, target.path);
                } catch { /* ignore */ }
              }
            }
            try { rmSync(swapPath, { force: true }); } catch { /* ignore */ }
            throw err;
          }
        }
      } catch (err) {
        // Unwind all previously swapped targets in reverse order so install is never half-rolled-back
        for (let i = swapped.length - 1; i >= 0; i -= 1) {
          const entry = swapped[i]!;
          const previousPath = `${entry.target.path}.previous`;
          const unwindPath = `${entry.target.path}.rollback-unwind.${process.pid}`;
          try {
            if (entry.hadLive && existsSync(previousPath) && existsSync(entry.target.path)) {
              renameSync(entry.target.path, unwindPath);
              renameSync(previousPath, entry.target.path);
              renameSync(unwindPath, previousPath);
            } else if (!entry.hadLive && existsSync(entry.target.path)) {
              renameSync(entry.target.path, previousPath);
            }
          } catch {
            try { rmSync(unwindPath, { force: true }); } catch { /* ignore */ }
          }
        }
        throw err;
      }

      // Now `.previous` holds the failing `currentVersion`
      for (const entry of swapped) {
        writePreviousVersionSidecar(entry.target.path, this.currentVersion);
      }
      const restoredLabels = swapped.map((s) => s.target.label);

      const receipt: BootReceipt = {
        at: ts,
        kind: 'rollback',
        message: crashLoopRollbackReceipt({
          failedStarts: verdict.failedStarts,
          restoredLabels,
          rejectedVersion: this.currentVersion,
          at: ts,
        }),
      };

      const nextMarker: LifecycleMarker = {
        version: previousVersion ?? prev.lastStartedVersion ?? this.currentVersion,
        ...(prev.lastStartedVersion !== undefined ? { lastStartedVersion: prev.lastStartedVersion } : {}),
        previousVersion: normalizeVersion(this.currentVersion),
        failedStartTimestamps: [],
        autoRollbackAt: ts,
        rejectedVersion: this.currentVersion,
        receipts: [...prev.receipts.slice(-19), receipt],
      };
      this.writeMarker(nextMarker);
      return {
        rolledBack: true,
        failedStarts: verdict.failedStarts,
        restored: restoredLabels,
        rejectedVersion: this.currentVersion,
        receipt,
      };
    }

    const updatedFailures = [...recentFailures, ts].slice(-20);
    this.writeMarker({
      version: this.currentVersion,
      ...(prev.lastStartedVersion !== undefined ? { lastStartedVersion: prev.lastStartedVersion } : {}),
      ...(prev.previousVersion !== undefined ? { previousVersion: prev.previousVersion } : {}),
      failedStartTimestamps: updatedFailures,
      ...(prev.autoRollbackAt !== undefined ? { autoRollbackAt: prev.autoRollbackAt } : {}),
      ...(prev.rejectedVersion !== undefined ? { rejectedVersion: prev.rejectedVersion } : {}),
      receipts: prev.receipts,
    });

    return {
      rolledBack: false,
      reason: verdict.reason,
      failedStarts: recentFailures.length,
    };
  }

  /** Called once the daemon has cleanly bound its listener and completed initialization. */
  markBootHealthy(): void {
    const prev = this.readMarker();
    this.writeMarker({
      version: this.currentVersion,
      lastStartedVersion: this.currentVersion,
      ...(prev.previousVersion !== undefined ? { previousVersion: prev.previousVersion } : {}),
      failedStartTimestamps: [],
      ...(prev.rejectedVersion !== undefined && normalizeVersion(prev.rejectedVersion) !== normalizeVersion(this.currentVersion)
        ? { rejectedVersion: prev.rejectedVersion }
        : {}),
      receipts: prev.receipts,
    });
  }

  appendReceipt(receipt: BootReceipt): void {
    const prev = this.readMarker();
    this.writeMarker({
      ...prev,
      receipts: [...prev.receipts.slice(-19), receipt],
    });
  }

  getRejectedVersion(): string | null {
    return this.readMarker().rejectedVersion ?? null;
  }

  getReceipts(): readonly BootReceipt[] {
    return this.readMarker().receipts;
  }
}
