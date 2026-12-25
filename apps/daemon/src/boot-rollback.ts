import { Database } from 'bun:sqlite';
import { randomBytes } from 'node:crypto';
import { accessSync, chmodSync, constants, existsSync, lstatSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { unrefTimer } from '@goodvibes/contracts';
import { syncDirectoryBestEffort, writeFileAtomic } from '@goodvibes/sandbox';

/** Consecutive failed starts within the crash-loop window that arm automatic rollback. */
export const CRASH_LOOP_FAILED_START_THRESHOLD = 3;

/** Time window (ms) in which consecutive failed starts count as a crash loop. */
export const CRASH_LOOP_WINDOW_MS = 10 * 60 * 1000;

/** Default post-boot uptime window (ms) required before a newly started daemon clears its failed-start record. */
export const DEFAULT_BOOT_STABILITY_WINDOW_MS = 30_000;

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
        | 'unknown-previous-version'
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
  if (input.previousVersion === undefined || !parseSemver(input.previousVersion)) {
    return { rollback: false, reason: 'unknown-previous-version' };
  }
  if (
    input.rejectedVersion !== undefined
    && normalizeVersion(input.previousVersion) === normalizeVersion(input.rejectedVersion)
  ) {
    return { rollback: false, reason: 'previous-is-rejected' };
  }
  if (compareVersions(input.previousVersion, input.currentVersion) >= 0) {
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
  /** Optional SQLite database path so pre-migration backups are captured on upgrade and restored on binary rollback. */
  readonly dbPath?: string | undefined;
  readonly threshold?: number | undefined;
  readonly windowMs?: number | undefined;
  /** Post-boot uptime (ms) required before `scheduleHealthyBootCommit()` clears failed-start history (default 30s). */
  readonly stabilityWindowMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

export interface PreMigrationDbBackupMeta {
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly createdAt: number;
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
        | 'unknown-previous-version'
        | 'previous-is-rejected'
        | 'previous-not-older'
        | 'rollback-failed';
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

const MAX_SIDECAR_VERSION_BYTES = 1_024;

function isRegularNonSymlinkFile(filePath: string): boolean {
  try {
    const st = lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function resolveCanonicalTargetPath(rawPath: string): string {
  const abs = resolve(rawPath);
  const parent = dirname(abs);
  try {
    return join(realpathSync(parent), basename(abs));
  } catch {
    return abs;
  }
}

function assertParentDirCustody(targetPath: string): void {
  const parentDir = dirname(targetPath);
  const st = lstatSync(parentDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refused rollback: parent directory ${parentDir} is a symlink or not a directory`);
  }
  if (process.platform !== 'win32') {
    const isWorldWritableNonSticky = (st.mode & 0o002) !== 0 && (st.mode & 0o1000) === 0;
    if (isWorldWritableNonSticky) {
      throw new Error(`Refused rollback: parent directory ${parentDir} is world-writable without sticky bit`);
    }
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (uid !== undefined && st.uid !== uid && st.uid !== 0) {
      throw new Error(`Refused rollback: parent directory ${parentDir} is owned by untrusted uid ${st.uid}`);
    }
  }
}

function deduplicateRollbackTargets(targets: readonly RollbackTargetFile[]): readonly RollbackTargetFile[] {
  const seen = new Map<string, RollbackTargetFile>();
  for (const target of targets) {
    const canonical = resolveCanonicalTargetPath(target.path);
    const existing = seen.get(canonical);
    if (!existing) {
      seen.set(canonical, { ...target, path: canonical });
    } else if (
      existing.previousVersion !== undefined
      && target.previousVersion !== undefined
      && normalizeVersion(existing.previousVersion) !== normalizeVersion(target.previousVersion)
    ) {
      throw new Error(
        `Refused rollback: duplicate canonical target ${canonical} with conflicting previousVersion`,
      );
    }
  }
  return [...seen.values()];
}

function lstatPathState(filePath: string): 'missing' | 'regular-file' | 'invalid' {
  try {
    const st = lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile() ? 'regular-file' : 'invalid';
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return 'missing';
    }
    return 'invalid';
  }
}

function readPreviousVersionSidecar(targetPath: string): string | undefined {
  const sidecarPath = `${targetPath}.previous.version`;
  try {
    const st = lstatSync(sidecarPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_SIDECAR_VERSION_BYTES) {
      return undefined;
    }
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

function removePreviousVersionSidecarBestEffort(targetPath: string): void {
  const sidecarPath = `${targetPath}.previous.version`;
  try {
    const st = lstatSync(sidecarPath);
    if (!st.isSymbolicLink() && st.isFile()) {
      unlinkSync(sidecarPath);
    }
  } catch {
    // Best-effort cleanup; ignore missing or unwritable sidecar
  }
}

/** The newest update each part of GoodVibes has made to a database; `undefined` when it cannot be read. */
function schemaOf(dbPath: string): string | undefined {
  const db = new Database(dbPath);
  try {
    return JSON.stringify(db.query('SELECT namespace, MAX(version) FROM schema_migrations GROUP BY namespace ORDER BY namespace').values());
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

export class BootRollbackCoordinator {
  readonly markerPath: string;
  private readonly currentVersion: string;
  private readonly targets: readonly RollbackTargetFile[];
  private readonly dbPath: string | undefined;
  private readonly threshold: number;
  private readonly windowMs: number;
  private readonly stabilityWindowMs: number;
  private readonly now: () => number;
  private pendingHealthyTimer: ReturnType<typeof setTimeout> | null = null;
  private bootHealthyCommitted = false;
  private supersededByUpgradeInstall = false;

  constructor(options: BootRollbackCoordinatorOptions) {
    this.markerPath = join(options.dataDir, 'lifecycle.json');
    this.currentVersion = options.currentVersion;
    this.targets = options.targets ?? [];
    this.dbPath = options.dbPath && options.dbPath !== ':memory:' ? resolve(options.dbPath) : undefined;
    this.threshold = Math.max(1, options.threshold ?? CRASH_LOOP_FAILED_START_THRESHOLD);
    this.windowMs = Math.max(1_000, options.windowMs ?? CRASH_LOOP_WINDOW_MS);
    this.stabilityWindowMs = Math.max(0, Math.floor(options.stabilityWindowMs ?? DEFAULT_BOOT_STABILITY_WINDOW_MS));
    this.now = options.now ?? (() => Date.now());
  }

  getStabilityWindowMs(): number {
    return this.stabilityWindowMs;
  }

  isBootHealthyCommitted(): boolean {
    return this.bootHealthyCommitted;
  }

  getDbRollbackBackupPath(): string | undefined {
    return this.dbPath ? `${this.dbPath}.rollback-backup` : undefined;
  }

  private getDbRollbackBackupMetaPath(): string | undefined {
    return this.dbPath ? `${this.dbPath}.rollback-backup.json` : undefined;
  }

  private readDbBackupMeta(): PreMigrationDbBackupMeta | null {
    const metaPath = this.getDbRollbackBackupMetaPath();
    if (!metaPath || !isRegularNonSymlinkFile(metaPath)) return null;
    try {
      const raw = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<PreMigrationDbBackupMeta>;
      if (
        typeof raw.fromVersion === 'string'
        && typeof raw.toVersion === 'string'
        && typeof raw.createdAt === 'number'
      ) {
        return {
          fromVersion: normalizeVersion(raw.fromVersion),
          toVersion: normalizeVersion(raw.toVersion),
          createdAt: raw.createdAt,
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Create a consistent pre-migration SQLite snapshot (`VACUUM INTO`) BEFORE opening `EventSink`
   * and running schema migrations when upgrading versions or when pending schema migrations exist.
   * Never overwrites an existing pre-upgrade backup already taken for the same target `currentVersion`
   * so crash-loop attempts #2/#3 preserve the original pre-migration database intact.
   */
  ensurePreMigrationDbBackup(opts?: {
    readonly coreLatestVersion?: number | undefined;
    readonly daemonLatestVersion?: number | undefined;
    /** Also when nothing seems to change: this start may be undone. */
    readonly always?: boolean | undefined;
  }): boolean {
    const dbPath = this.dbPath;
    const backupPath = this.getDbRollbackBackupPath();
    const metaPath = this.getDbRollbackBackupMetaPath();
    if (!dbPath || !backupPath || !metaPath || !isRegularNonSymlinkFile(dbPath)) {
      return false;
    }
    try {
      if (statSync(dbPath).size === 0) return false;
    } catch {
      return false;
    }

    const existingMeta = this.readDbBackupMeta();
    if (
      existingMeta
      && !opts?.always
      && isRegularNonSymlinkFile(backupPath)
      && normalizeVersion(existingMeta.toVersion) === normalizeVersion(this.currentVersion)
    ) {
      return false;
    }

    const marker = this.readMarker();
    const fromCandidate = marker.lastStartedVersion ?? marker.previousVersion;
    const versionUpgraded =
      fromCandidate !== undefined
      && normalizeVersion(fromCandidate) !== normalizeVersion(this.currentVersion);

    let pendingMigrations = false;
    let probeDb: Database | undefined;
    try {
      probeDb = new Database(dbPath);
      probeDb.exec('PRAGMA busy_timeout = 5000;');
      const hasMigrationsTable = Boolean(
        probeDb
          .query<{ name: string }, []>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
          )
          .get(),
      );
      if (hasMigrationsTable) {
        if (opts?.coreLatestVersion !== undefined) {
          const coreVer = probeDb
            .query<{ v: number | null }, []>(
              "SELECT MAX(version) AS v FROM schema_migrations WHERE namespace = 'core'",
            )
            .get()?.v ?? 0;
          if (coreVer < opts.coreLatestVersion) pendingMigrations = true;
        }
        if (opts?.daemonLatestVersion !== undefined) {
          const daemonVer = probeDb
            .query<{ v: number | null }, []>(
              "SELECT MAX(version) AS v FROM schema_migrations WHERE namespace = 'daemon'",
            )
            .get()?.v ?? 0;
          if (daemonVer < opts.daemonLatestVersion) pendingMigrations = true;
        }
      } else if (opts?.coreLatestVersion !== undefined || opts?.daemonLatestVersion !== undefined) {
        pendingMigrations = true;
      }

      if (!versionUpgraded && !pendingMigrations && !opts?.always) {
        return false;
      }

      assertParentDirCustody(dbPath);
      const tmpPath = `${backupPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
      const escapedTmp = tmpPath.replace(/'/g, "''");
      try {
        probeDb.exec(`VACUUM INTO '${escapedTmp}';`);
      } catch (err) {
        try { unlinkSync(tmpPath); } catch { /* ignore */ }
        throw err;
      }
      probeDb.close();
      probeDb = undefined;

      if (process.platform !== 'win32') {
        try { chmodSync(tmpPath, 0o600); } catch { /* best-effort */ }
      }
      renameSync(tmpPath, backupPath);
      syncDirectoryBestEffort(dirname(backupPath));

      const effectiveFromVersion = normalizeVersion(fromCandidate ?? marker.version);
      const meta: PreMigrationDbBackupMeta = {
        fromVersion: effectiveFromVersion,
        toVersion: normalizeVersion(this.currentVersion),
        createdAt: this.now(),
      };
      writeFileAtomic(metaPath, JSON.stringify(meta, null, 2), { mode: 0o600, ensurePrivateParent: false });
      return true;
    } finally {
      if (probeDb) {
        try { probeDb.close(); } catch { /* ignore */ }
      }
    }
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
    this.cancelPendingHealthyBootCommit();
    if (
      installedVersion !== undefined
      && normalizeVersion(installedVersion) !== normalizeVersion(this.currentVersion)
    ) {
      this.supersededByUpgradeInstall = true;
    }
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
   * Evaluate whether prior rapid failed starts have already reached the rollback threshold and,
   * if so, restore `.previous` binaries (plus matching pre-migration DB snapshot) WITHOUT recording
   * a new failed start attempt yet. Call BEFORE opening SQLite on boot so rollback can safely
   * swap the DB file before any handle opens it.
   */
  checkAndApplyRollbackOnly(): BootAttemptResult {
    return this.evaluateBootRollback(false);
  }

  /**
   * Record a boot attempt timestamp (call AFTER the HTTP/WS listener binds so unrelated port
   * conflicts like EADDRINUSE never count toward crash-loop rollback).
   */
  recordBootAttempt(): void {
    const ts = this.now();
    const prev = this.readMarker();
    const sameVersion = normalizeVersion(prev.version) === normalizeVersion(this.currentVersion);
    const isRejectedCurrent =
      prev.rejectedVersion !== undefined
      && normalizeVersion(prev.rejectedVersion) === normalizeVersion(this.currentVersion);
    const effectiveAutoRollbackAt = !sameVersion && !isRejectedCurrent ? undefined : prev.autoRollbackAt;
    const recentFailures = sameVersion
      ? prev.failedStartTimestamps.filter((t) => t <= ts && ts - t <= this.windowMs)
      : [];
    const updatedFailures = [...recentFailures, ts].slice(-20);
    this.writeMarker({
      version: this.currentVersion,
      ...(prev.lastStartedVersion !== undefined ? { lastStartedVersion: prev.lastStartedVersion } : {}),
      ...(prev.previousVersion !== undefined ? { previousVersion: prev.previousVersion } : {}),
      failedStartTimestamps: updatedFailures,
      ...(effectiveAutoRollbackAt !== undefined ? { autoRollbackAt: effectiveAutoRollbackAt } : {}),
      ...(prev.rejectedVersion !== undefined ? { rejectedVersion: prev.rejectedVersion } : {}),
      receipts: prev.receipts,
    });
  }

  /**
   * Called at the very top of daemon boot before starting subsystems that can fail.
   * Evaluates whether prior rapid failed starts require restoring `.previous` binaries.
   * Multi-target swaps are all-or-nothing: any failure unwinds previously swapped targets.
   */
  recordBootAttemptAndCheckRollback(): BootAttemptResult {
    return this.evaluateBootRollback(true);
  }

  private evaluateBootRollback(recordAttemptIfNotRolledBack: boolean): BootAttemptResult {
    const ts = this.now();
    const prev = this.readMarker();
    const sameVersion = normalizeVersion(prev.version) === normalizeVersion(this.currentVersion);
    const isRejectedCurrent =
      prev.rejectedVersion !== undefined
      && normalizeVersion(prev.rejectedVersion) === normalizeVersion(this.currentVersion);
    // Clear stale autoRollbackAt when a distinct (non-rejected) version starts (e.g. external upgrade after an unrecovered rollback)
    const effectiveAutoRollbackAt = !sameVersion && !isRejectedCurrent ? undefined : prev.autoRollbackAt;
    // Reject future timestamps (e.g. backwards NTP clock step) so stale failures don't stay pinned forever
    const recentFailures = sameVersion
      ? prev.failedStartTimestamps.filter((t) => t <= ts && ts - t <= this.windowMs)
      : [];

    // Canonicalize and deduplicate targets so duplicate paths can never swap `.previous` back into live on pass 2.
    let deduplicatedTargets: readonly RollbackTargetFile[];
    let duplicateTargetConflict = false;
    try {
      deduplicatedTargets = deduplicateRollbackTargets(this.targets);
    } catch {
      deduplicatedTargets = [];
      duplicateTargetConflict = true;
    }

    // Multi-target rollback must be all-or-nothing: never leave a mixed-version install
    // by rolling back only a subset of configured targets, and require regular non-symlink `.previous` files.
    const allTargetsRestorable =
      !duplicateTargetConflict
      && deduplicatedTargets.length > 0
      && deduplicatedTargets.every((t) => isRegularNonSymlinkFile(`${t.path}.previous`));
    const restorable = allTargetsRestorable ? deduplicatedTargets : [];

    // Validate previousVersion/sidecar across ALL restorable targets (not only target 0)
    // so multi-target installs refuse mixed-version, rejected-version, or non-older targets.
    let previousVersion: string | undefined;
    if (restorable.length > 0) {
      const targetVersions = restorable.map(
        (t) => t.previousVersion ?? readPreviousVersionSidecar(t.path) ?? prev.previousVersion,
      );
      const hasMissingOrInvalid = targetVersions.some((v) => v === undefined || !parseSemver(v));
      if (hasMissingOrInvalid) {
        previousVersion = undefined;
      } else {
        const rejectedTarget = prev.rejectedVersion !== undefined
          ? targetVersions.find(
              (v) => normalizeVersion(v!) === normalizeVersion(prev.rejectedVersion!),
            )
          : undefined;
        const notOlderTarget = targetVersions.find((v) => compareVersions(v!, this.currentVersion) >= 0);
        const uniqueNormalized = new Set(targetVersions.map((v) => normalizeVersion(v!)));
        if (rejectedTarget !== undefined) {
          previousVersion = rejectedTarget;
        } else if (notOlderTarget !== undefined) {
          previousVersion = notOlderTarget;
        } else if (uniqueNormalized.size !== 1) {
          previousVersion = undefined;
        } else {
          previousVersion = targetVersions[0];
        }
      }
    }

    const verdict = decideCrashLoopRollback({
      currentVersion: this.currentVersion,
      lastStartedVersion: prev.lastStartedVersion,
      failedStarts: recentFailures.length,
      autoRollbackAt: effectiveAutoRollbackAt,
      hasKeptPrevious: restorable.length > 0,
      previousVersion,
      rejectedVersion: prev.rejectedVersion,
      threshold: this.threshold,
    });

    if (verdict.rollback) {
      const swapped: Array<{ readonly target: RollbackTargetFile; readonly hadLive: boolean }> = [];
      let dbRestored = false;
      let dbHadLive = false;
      let dbSwapPath: string | undefined;
      const dbBackupPath = this.getDbRollbackBackupPath();
      const dbBackupMetaPath = this.getDbRollbackBackupMetaPath();
      const dbBackupMeta = this.readDbBackupMeta();
      const shouldRestoreDbBackup = Boolean(
        this.dbPath
        && dbBackupPath
        && isRegularNonSymlinkFile(dbBackupPath)
        && dbBackupMeta !== null
        && previousVersion !== undefined
        && (
          normalizeVersion(dbBackupMeta.fromVersion) === normalizeVersion(previousVersion)
          || (
            normalizeVersion(dbBackupMeta.toVersion) === normalizeVersion(this.currentVersion)
            && compareVersions(dbBackupMeta.fromVersion, this.currentVersion) < 0
          )
        ),
      );
      const unwindSwapped = (): void => {
        if (dbRestored && this.dbPath && dbBackupPath) {
          try {
            if (isRegularNonSymlinkFile(this.dbPath)) {
              renameSync(this.dbPath, dbBackupPath);
            }
            if (dbHadLive && dbSwapPath && isRegularNonSymlinkFile(dbSwapPath)) {
              renameSync(dbSwapPath, this.dbPath);
            }
          } catch {
            // Preserve swap/backup files intact for manual recovery
          }
        }
        // Unwind all previously swapped targets in reverse order so install is never half-rolled-back
        for (let i = swapped.length - 1; i >= 0; i -= 1) {
          const entry = swapped[i]!;
          const previousPath = `${entry.target.path}.previous`;
          const unwindPath = `${entry.target.path}.rollback-unwind.${process.pid}.${randomBytes(6).toString('hex')}`;
          try {
            if (entry.hadLive && isRegularNonSymlinkFile(previousPath) && isRegularNonSymlinkFile(entry.target.path)) {
              renameSync(entry.target.path, unwindPath);
              renameSync(previousPath, entry.target.path);
              renameSync(unwindPath, previousPath);
            } else if (!entry.hadLive && isRegularNonSymlinkFile(entry.target.path)) {
              renameSync(entry.target.path, previousPath);
            }
          } catch {
            if (isRegularNonSymlinkFile(unwindPath)) {
              if (lstatPathState(entry.target.path) === 'missing') {
                try { renameSync(unwindPath, entry.target.path); } catch { /* leave unwindPath intact */ }
              } else if (lstatPathState(previousPath) === 'missing') {
                try {
                  renameSync(entry.target.path, previousPath);
                  renameSync(unwindPath, entry.target.path);
                } catch { /* leave unwindPath intact */ }
              }
            }
            // NEVER unconditionally rmSync(unwindPath): if recovery failed, unwindPath holds the preserved binary.
          }
        }
      };

      const recordRollbackFailureAndAllowBoot = (err: unknown): BootAttemptResult => {
        const errCode = (err as NodeJS.ErrnoException | undefined)?.code;
        const errMsg = err instanceof Error ? err.message : String(err);
        const receipt: BootReceipt = {
          at: ts,
          kind: 'update-error',
          message:
            `Automatic rollback could not complete at ${formatReceiptTimestamp(ts)} `
            + `(${errCode ? `${errCode}: ` : ''}${errMsg}); proceeding with current build ${this.currentVersion}.`,
        };
        try {
          this.writeMarker({
            version: this.currentVersion,
            ...(prev.lastStartedVersion !== undefined ? { lastStartedVersion: prev.lastStartedVersion } : {}),
            ...(prev.previousVersion !== undefined ? { previousVersion: prev.previousVersion } : {}),
            // Reset failed-start timestamps so an unwritable binary directory cannot deny boot for 10 minutes
            failedStartTimestamps: [],
            ...(effectiveAutoRollbackAt !== undefined ? { autoRollbackAt: effectiveAutoRollbackAt } : {}),
            ...(prev.rejectedVersion !== undefined ? { rejectedVersion: prev.rejectedVersion } : {}),
            receipts: [...prev.receipts.slice(-19), receipt],
          });
        } catch {
          // Best-effort marker update; still allow boot to proceed cleanly
        }
        return {
          rolledBack: false,
          reason: 'rollback-failed',
          failedStarts: recentFailures.length,
        };
      };

      // Pre-flight writability, parent-directory custody, and regular-file integrity checks across ALL targets so
      // non-writable/untrusted directories, symlinks, or directories at `.previous`/live paths never perform partial swaps.
      for (const target of restorable) {
        try {
          assertParentDirCustody(target.path);
          accessSync(dirname(target.path), constants.W_OK);
          if (!isRegularNonSymlinkFile(`${target.path}.previous`)) {
            throw new Error(`Refused rollback: ${target.path}.previous is not a regular file`);
          }
          if (lstatPathState(target.path) === 'invalid') {
            throw new Error(`Refused rollback: ${target.path} is not a regular file`);
          }
        } catch (preflightErr) {
          return recordRollbackFailureAndAllowBoot(preflightErr);
        }
      }
      if (shouldRestoreDbBackup && this.dbPath && dbBackupPath) {
        try {
          assertParentDirCustody(this.dbPath);
          accessSync(dirname(this.dbPath), constants.W_OK);
          if (!isRegularNonSymlinkFile(dbBackupPath)) {
            throw new Error(`Refused rollback: ${dbBackupPath} is not a regular file`);
          }
          if (lstatPathState(this.dbPath) === 'invalid') {
            throw new Error(`Refused rollback: ${this.dbPath} is not a regular file`);
          }
        } catch (preflightErr) {
          return recordRollbackFailureAndAllowBoot(preflightErr);
        }
      }

      try {
        for (const target of restorable) {
          const previousPath = `${target.path}.previous`;
          const swapPath = `${target.path}.rollback-swap.${process.pid}.${randomBytes(6).toString('hex')}`;
          if (!isRegularNonSymlinkFile(previousPath)) {
            throw new Error(`Refused rollback: ${previousPath} is not a regular file`);
          }
          const liveState = lstatPathState(target.path);
          if (liveState === 'invalid') {
            throw new Error(`Refused rollback: ${target.path} is not a regular file`);
          }
          const hadLive = liveState === 'regular-file';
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
            if (isRegularNonSymlinkFile(swapPath)) {
              if (lstatPathState(target.path) === 'missing') {
                try { renameSync(swapPath, target.path); } catch { /* leave swapPath intact for recovery */ }
              } else if (lstatPathState(previousPath) === 'missing') {
                // Step 3 failed after Step 2 moved `.previous` -> live: restore `.previous` first, then live
                try {
                  renameSync(target.path, previousPath);
                  renameSync(swapPath, target.path);
                } catch { /* leave swapPath intact for recovery */ }
              }
            }
            // NEVER unconditionally rmSync(swapPath): if recovery rename failed, swapPath holds the live binary.
            throw err;
          }
        }

        if (shouldRestoreDbBackup && this.dbPath && dbBackupPath) {
          const liveDbState = lstatPathState(this.dbPath);
          if (liveDbState === 'invalid') {
            throw new Error(`Refused rollback: ${this.dbPath} is not a regular file`);
          }
          dbHadLive = liveDbState === 'regular-file';
          dbSwapPath = `${this.dbPath}.rollback-swap.${process.pid}.${randomBytes(6).toString('hex')}`;
          if (dbHadLive) {
            renameSync(this.dbPath, dbSwapPath);
          }
          renameSync(dbBackupPath, this.dbPath);
          dbRestored = true;
          // Remove stale WAL/SHM sidecars from the migrated schema so the restored pre-migration DB opens cleanly
          for (const sidecar of [`${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
            try {
              if (isRegularNonSymlinkFile(sidecar)) unlinkSync(sidecar);
            } catch { /* ignore */ }
          }
          syncDirectoryBestEffort(dirname(this.dbPath));
        }

        const restoredLabels = [
          ...swapped.map((s) => s.target.label),
          ...(dbRestored && this.dbPath ? [basename(this.dbPath)] : []),
        ];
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

        const anyHasKeptPrevious = swapped.some((entry) => entry.hadLive);
        const nextMarker: LifecycleMarker = {
          version: previousVersion ?? prev.lastStartedVersion ?? this.currentVersion,
          ...(prev.lastStartedVersion !== undefined ? { lastStartedVersion: prev.lastStartedVersion } : {}),
          ...(anyHasKeptPrevious ? { previousVersion: normalizeVersion(this.currentVersion) } : {}),
          failedStartTimestamps: [],
          autoRollbackAt: ts,
          rejectedVersion: this.currentVersion,
          receipts: [...prev.receipts.slice(-19), receipt],
        };
        // Persist lifecycle marker INSIDE the unwind boundary so a write failure unwinds
        // the swapped binaries and DB snapshot instead of desynchronizing disk state from lifecycle.json.
        this.writeMarker(nextMarker);

        // Clean up DB swap file & backup metadata after marker commit succeeded
        if (dbRestored) {
          if (dbSwapPath && isRegularNonSymlinkFile(dbSwapPath)) {
            try { unlinkSync(dbSwapPath); } catch { /* best-effort */ }
          }
          if (dbBackupMetaPath && isRegularNonSymlinkFile(dbBackupMetaPath)) {
            try { unlinkSync(dbBackupMetaPath); } catch { /* best-effort */ }
          }
        }

        // Now `.previous` holds the failing `currentVersion` only for targets that had a live binary;
        // remove any stale `.previous.version` sidecar where `.previous` was moved into place with no live binary left behind.
        for (const entry of swapped) {
          if (entry.hadLive) {
            writePreviousVersionSidecar(entry.target.path, this.currentVersion);
          } else {
            removePreviousVersionSidecarBestEffort(entry.target.path);
          }
        }

        return {
          rolledBack: true,
          failedStarts: verdict.failedStarts,
          restored: restoredLabels,
          rejectedVersion: this.currentVersion,
          receipt,
        };
      } catch (err) {
        unwindSwapped();
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'EACCES' || code === 'EROFS' || code === 'EPERM' || code === 'EXDEV') {
          return recordRollbackFailureAndAllowBoot(err);
        }
        return recordRollbackFailureAndAllowBoot(err);
      }
    }

    if (recordAttemptIfNotRolledBack) {
      const updatedFailures = [...recentFailures, ts].slice(-20);
      this.writeMarker({
        version: this.currentVersion,
        ...(prev.lastStartedVersion !== undefined ? { lastStartedVersion: prev.lastStartedVersion } : {}),
        ...(prev.previousVersion !== undefined ? { previousVersion: prev.previousVersion } : {}),
        failedStartTimestamps: updatedFailures,
        ...(effectiveAutoRollbackAt !== undefined ? { autoRollbackAt: effectiveAutoRollbackAt } : {}),
        ...(prev.rejectedVersion !== undefined ? { rejectedVersion: prev.rejectedVersion } : {}),
        receipts: prev.receipts,
      });
    }

    return {
      rolledBack: false,
      reason: verdict.reason,
      failedStarts: recentFailures.length,
    };
  }

  /**
   * Schedule committing healthy boot (`markBootHealthy()`) only after the daemon has stayed alive
   * for `windowMs` (default: `this.stabilityWindowMs`, 30s). Returns an idempotent cancel handle.
   *
   * If the process crashes before the stability window elapses, the failed-start attempt recorded
   * during startup remains in `lifecycle.json`, so repeated quick post-boot crashes trigger rollback.
   */
  scheduleHealthyBootCommit(windowMs?: number, onCommitted?: () => void): () => void {
    this.cancelPendingHealthyBootCommit();
    if (this.bootHealthyCommitted || this.supersededByUpgradeInstall) {
      return () => {};
    }
    const delayMs = Math.max(0, Math.floor(windowMs ?? this.stabilityWindowMs));
    if (delayMs === 0) {
      this.markBootHealthy();
      onCommitted?.();
      return () => {};
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled) return;
      if (this.pendingHealthyTimer === timer) {
        this.pendingHealthyTimer = null;
      }
      if (this.bootHealthyCommitted || this.supersededByUpgradeInstall) return;
      try {
        this.markBootHealthy();
        onCommitted?.();
      } catch {
        // Best-effort marker commit; never crash a live daemon from an unref'd timer
      }
    }, delayMs);
    unrefTimer(timer);
    this.pendingHealthyTimer = timer;
    return () => {
      if (cancelled) return;
      cancelled = true;
      if (this.pendingHealthyTimer === timer) {
        this.pendingHealthyTimer = null;
      }
      clearTimeout(timer);
    };
  }

  /** Cancel any pending stability-window healthy-boot timer without modifying `lifecycle.json`. */
  cancelPendingHealthyBootCommit(): void {
    if (this.pendingHealthyTimer !== null) {
      clearTimeout(this.pendingHealthyTimer);
      this.pendingHealthyTimer = null;
    }
  }

  /**
   * Handle an intentional graceful daemon shutdown (`daemon.stop()` / `SIGTERM` / `SIGINT`).
   * Cancels any pending stability-window timer and commits healthy boot when this instance has
   * not been superseded by an upgrade handover, so clean quick restarts never accumulate toward
   * crash-loop rollback while actual crashes (which bypass graceful shutdown) retain their failed starts.
   */
  handleGracefulShutdown(): void {
    const hadPending = this.pendingHealthyTimer !== null;
    this.cancelPendingHealthyBootCommit();
    if (!hadPending || this.bootHealthyCommitted || this.supersededByUpgradeInstall) {
      return;
    }
    const currentMarker = this.readMarker();
    if (normalizeVersion(currentMarker.version) !== normalizeVersion(this.currentVersion)) {
      return;
    }
    this.markBootHealthy();
  }

  /** Called once the daemon has cleanly bound its listener and remained healthy through its stability window. */
  markBootHealthy(): void {
    this.cancelPendingHealthyBootCommit();
    this.bootHealthyCommitted = true;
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
    // Current version booted healthy: prune pre-migration DB rollback backup created for this upgrade
    const dbBackupPath = this.getDbRollbackBackupPath();
    const dbBackupMetaPath = this.getDbRollbackBackupMetaPath();
    const meta = this.readDbBackupMeta();
    if (meta && normalizeVersion(meta.toVersion) === normalizeVersion(this.currentVersion)) {
      if (dbBackupPath && isRegularNonSymlinkFile(dbBackupPath)) {
        try { unlinkSync(dbBackupPath); } catch { /* best-effort */ }
      }
      if (dbBackupMetaPath && isRegularNonSymlinkFile(dbBackupMetaPath)) {
        try { unlinkSync(dbBackupMetaPath); } catch { /* best-effort */ }
      }
    }
  }

  /** How often the version that is in place since `at` has started and ended soon after, once that is too often. */
  crashesSince(at: number): number | undefined {
    const { version, failedStartTimestamps } = this.readMarker();
    if (normalizeVersion(version) !== normalizeVersion(this.currentVersion)) return undefined;
    const now = this.now();
    const { length } = failedStartTimestamps.filter((t) => t >= at && t <= now && now - t <= this.windowMs);
    return length >= this.threshold ? length : undefined;
  }

  /** A Git checkout went back from this version. It is not installed again. */
  rejectCheckout(label: string): void {
    this.writeMarker({ ...this.readMarker(), failedStartTimestamps: [], rejectedVersion: label });
  }

  /**
   * Puts the database back that a start since `at` has backed up before it changed it for a newer version;
   * with `onlyWhenChanged` only when the version before could not read it any more. Nothing may have the database open.
   */
  restoreDbBackupSince(at: number, { onlyWhenChanged = false }: { readonly onlyWhenChanged?: boolean } = {}): void {
    const { dbPath } = this;
    const backupPath = this.getDbRollbackBackupPath();
    const metaPath = this.getDbRollbackBackupMetaPath();
    const meta = this.readDbBackupMeta();
    if (!dbPath || !backupPath || !metaPath || !meta || meta.createdAt < at || !isRegularNonSymlinkFile(backupPath)) return;
    if (onlyWhenChanged && schemaOf(dbPath) === schemaOf(backupPath)) return;
    for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
      if (isRegularNonSymlinkFile(sidecar)) unlinkSync(sidecar);
    }
    renameSync(backupPath, dbPath);
    syncDirectoryBestEffort(dirname(dbPath));
    unlinkSync(metaPath);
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
