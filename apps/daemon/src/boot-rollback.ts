import type { Database } from 'bun:sqlite';
import { accessSync, constants, existsSync, lstatSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { unrefTimer } from '@goodvibes/contracts';
import { canCloneIn, removeTreeSync, withReason } from '@goodvibes/sandbox';
import { copyNeeds, DatabaseBackup, isRegularNonSymlinkFile, type DatabaseBackupMeta } from './database-backup.ts';
import { installPackage, packageFile } from './desktop-package.ts';
import { assertNobodyHas, keptDatabaseSince, whatIsKept, type PutBack } from './database-downgrade.ts';
import { mainDatabase, otherDatabases } from './database-registry.ts';
import {
  CRASH_LOOP_FAILED_START_THRESHOLD,
  failedStarts,
  isSameVersion,
  lifecycleFile,
  readLifecycle,
  rolledBackAt,
  withoutStart,
  withStart,
  writeLifecycle,
  writeLifecycleAside,
  type LifecycleMarker,
} from './lifecycle-marker.ts';
import { logProblem } from './log-problem.ts';
import {
  asideOf,
  endInstallation,
  exchangeWithPrevious,
  finishInstallation,
  installingNow,
  isRealFolder,
  isSameAgain,
  isUnfinished,
  keepAside,
  normalizeVersion,
  readPreviousVersionSidecar,
  RELEASE_FOLDERS,
  removePreviousVersionSidecarBestEffort,
  takeExchangeBack,
  writePreviousVersionSidecar,
  type Place,
} from './release-folders.ts';
import { versionOfData, versionsNotedIn } from './data-version.ts';

export { CRASH_LOOP_FAILED_START_THRESHOLD, normalizeVersion, writePreviousVersionSidecar, type LifecycleMarker };

/** Default post-boot uptime window (ms) required before a newly started daemon clears its failed-start record. */
export const DEFAULT_BOOT_STABILITY_WINDOW_MS = 30_000;

const INSTALLER_LOOK_MS = 100;

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (string | number)[];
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
  readonly failed?: FailedVersion | undefined;
  /** Whether it is still to be shown to the user. Those of 4.4.0 and earlier say nothing about it. */
  readonly isUntold?: boolean | undefined;
}

const MAX_KEPT_RECEIPTS = 20;

function withReceipt(receipts: readonly BootReceipt[], receipt: BootReceipt): readonly BootReceipt[] {
  return [...receipts.slice(1 - MAX_KEPT_RECEIPTS), { ...receipt, isUntold: true }];
}

export const A_LATER_VERSION = 'a later version';

/** The version that has left a database which `current` cannot read, as far as it is written down. */
export function laterVersionIn({ version: lastTried, versionBefore, lastStartedVersion, rejectedVersion }: LifecycleMarker, current: string): string {
  return [lastTried, versionBefore, lastStartedVersion, rejectedVersion].find((version) => version !== undefined && compareVersions(version, current) > 0)
    ?? A_LATER_VERSION;
}

/** A version that was not to be installed or did not run. */
export interface FailedVersion {
  readonly version: string;
  readonly reason: string;
  /** The version that has stayed or come back. */
  readonly stayed?: string | undefined;
  /** Only for want of space, so it may be installed again. */
  readonly needsRoom?: boolean | undefined;
}

/** Why a version that is in place has to go. */
export interface UndoReason {
  /** For the user, as the beginning of a message that says which version is back. */
  readonly message: string;
  /** What is wrong with the version. */
  readonly reason: string;
  /** Nothing is. There was only too little space for its first start. */
  readonly needsRoom?: boolean | undefined;
}

export function updateDone(from: string, to: string, at: number): BootReceipt {
  return { at, kind: 'update', message: `Updated from ${from} to ${to}.` };
}

export function updateFailed(version: string, reason: string, stayed: string, at: number): BootReceipt {
  return { at, kind: 'update-error', message: `The update to ${version} failed: ${reason.replace(/\.$/, '')}.`, failed: { version, reason, stayed } };
}

/** It has crashed, hung or ended with an error before it had shown that it runs. */
export function failedAgain(version: string, times: number): UndoReason {
  const failed = `failed to start ${times} times in a row`;
  return { message: `${version} ${failed}`, reason: `it ${failed}` };
}

/** What a start of `version` leaves to the next one: to go back, or to go on with that after a power cut. */
export interface UndoNote extends UndoReason {
  readonly version: string;
  /** Missing until the database is back. Then the programs and folders are exchanged. */
  readonly begun?: GoingBack | undefined;
}

interface GoingBack {
  /** The version that comes back. */
  readonly to: string;
  readonly places: readonly string[];
  /** The package the system has to install for that. */
  readonly package?: string | undefined;
  /** So many of the places are done. */
  readonly exchanged: number;
  readonly restored: readonly string[];
  readonly receipt: BootReceipt;
  /** What was noted before that, for when it can't be done. An older version has not written it down. */
  readonly before?: LifecycleMarker | undefined;
}

type BegunUndo = UndoNote & { readonly begun: GoingBack };

/**
 * Does work for which the user has something to do first. `why` says what that is. When this program is asked to end meanwhile,
 * the work hears it from the signal and the program ends after it. The next start goes on with it.
 */
export type WaitForUser = <T>(why: string, work: (signal: AbortSignal) => Promise<T>) => Promise<T>;

class PasswordMissingError extends Error {
  constructor() {
    super('the password was not entered');
  }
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
 * 1. Threshold: requires `failedStarts >= threshold` (default 3) failed starts in a row before this one.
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

export interface RollbackTargetFile {
  readonly label: string;
  readonly path: string;
  readonly previousVersion?: string | undefined;
  /** For the desktop app, which is one file or, on a Mac, one folder. Whatever is beside it is not of it. */
  readonly isAlone?: boolean | undefined;
  /** For what the system installs from packages, and only it can exchange: the folder with those that are kept. */
  readonly packages?: string | undefined;
}

export interface BootRollbackCoordinatorOptions {
  readonly dataDir: string;
  readonly currentVersion: string;
  readonly targets?: readonly RollbackTargetFile[] | undefined;
  /** Optional SQLite database path so pre-migration backups are captured on upgrade and restored on binary rollback. */
  readonly dbPath?: string | undefined;
  readonly threshold?: number | undefined;
  /** This start was noted already, before the service was loaded, so the last one that is noted is this one. */
  readonly isStartNoted?: boolean | undefined;
  /** Post-boot uptime (ms) required before `scheduleHealthyBootCommit()` clears failed-start history (default 30s). */
  readonly stabilityWindowMs?: number | undefined;
  /** The opt-in modules that run now. */
  readonly runningModules?: (() => readonly string[]) | undefined;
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
        | 'unknown-previous-version'
        | 'previous-is-rejected'
        | 'previous-not-older'
        | 'rollback-failed';
      readonly failedStarts: number;
    };

/** The version before is back. */
export type Undone = Extract<BootAttemptResult, { rolledBack: true }>;

type NotUndone = Exclude<BootAttemptResult, Undone>;

/** It is time to go back, or to go on with that. */
interface DueUndo {
  readonly marker: LifecycleMarker;
  readonly failures: number;
  readonly cutOff: BegunUndo | undefined;
  readonly begin: () => BegunUndo;
}

/** The programs of the version before, when all of them can come back. */
interface KeptPrograms {
  readonly restorable: readonly RollbackTargetFile[];
  readonly previousVersion: string | undefined;
}

/**
 * Thrown by `startDaemon()` when the version before was put back in place, or the next start does that,
 * so that this one ends and the supervisor launches the other one instead.
 */
export class BootRollbackTriggeredError extends Error {
  readonly code = 'BOOT_ROLLBACK_TRIGGERED';
  constructor(message: string) {
    super(message);
    this.name = 'BootRollbackTriggeredError';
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
    throw new Error(`${parentDir} is not a folder`);
  }
  if (process.platform !== 'win32') {
    const isWorldWritableNonSticky = (st.mode & 0o002) !== 0 && (st.mode & 0o1000) === 0;
    if (isWorldWritableNonSticky) {
      throw new Error(`${parentDir} is open for every account of this computer to write into`);
    }
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (uid !== undefined && st.uid !== uid && st.uid !== 0) {
      throw new Error(`${parentDir} does not belong to your account`);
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
      throw new Error(`two versions are noted as the one before in ${canonical}`);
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

const isMadeSince = (backup: DatabaseBackup, at: number): boolean => (backup.meta()?.createdAt ?? -1) >= at;

/** Whether it is what a version has in its place: a program or, for the desktop app on a Mac, a folder. */
const isPlainProgram = (path: string, isAlone: boolean | undefined): boolean => isRegularNonSymlinkFile(path) || (isAlone === true && isRealFolder(path));

/** Before anything is changed, so that nothing is left half done where it cannot be done. */
function assertCanBeExchanged(path: string, kept: string, isAlone?: boolean): void {
  assertParentDirCustody(path);
  try {
    accessSync(dirname(path), constants.W_OK);
  } catch (err) {
    throw new Error(`GoodVibes can't write into ${dirname(path)}`, { cause: err });
  }
  if (!isPlainProgram(kept, isAlone)) throw new Error(`${kept} is not a program`);
  if (lstatPathState(path) === 'invalid' && !isPlainProgram(path, isAlone)) throw new Error(`${path} is not a program`);
}

/** The version before, as far as it is written down. The system may have installed one while the service did not run. */
const versionBefore = ({ packages }: RollbackTargetFile, { versionBefore: ranBefore, previousVersion }: LifecycleMarker): string | undefined =>
  (packages === undefined ? undefined : ranBefore) ?? previousVersion;

/** What is kept of the version before. */
function keptOf(target: RollbackTargetFile, marker: LifecycleMarker): string | undefined {
  if (target.packages === undefined) return `${target.path}.previous`;
  const version = versionBefore(target, marker);
  return version === undefined ? undefined : packageFile(target.packages, 'system', normalizeVersion(version));
}

/** Where a version is installed. Nothing for what only the system can exchange. */
function placeOf(target: RollbackTargetFile | undefined): Place | undefined {
  if (!target || target.packages !== undefined) return undefined;
  const path = resolveCanonicalTargetPath(target.path);
  return { folder: dirname(path), name: basename(path), isAlone: target.isAlone };
}

/** The folders first and the program that runs last: a power cut in between leaves one that goes on with it. */
function placesToExchange(targets: readonly RollbackTargetFile[]): string[] {
  const programs = targets.filter(({ packages }) => packages === undefined);
  const paths = programs.map(({ path }) => path);
  const folders = [...new Set(programs.filter(({ isAlone }) => !isAlone).map(({ path }) => dirname(path)))]
    .flatMap((place) => RELEASE_FOLDERS.map((name) => join(place, name)))
    .filter((folder) => isRealFolder(folder) && isRealFolder(`${folder}.previous`));
  const running = resolveCanonicalTargetPath(process.execPath);
  return [...folders, ...paths.filter((path) => path !== running), ...paths.filter((path) => path === running)];
}

export class BootRollbackCoordinator {
  readonly markerPath: string;
  private readonly currentVersion: string;
  private readonly targets: readonly RollbackTargetFile[];
  /** The copies of the main database and of the ones beside it. */
  private readonly mainBackup: DatabaseBackup | undefined;
  private readonly otherBackups: readonly DatabaseBackup[];
  private readonly threshold: number;
  private readonly isStartNoted: boolean;
  private readonly stabilityWindowMs: number;
  private readonly runningModules: (() => readonly string[]) | undefined;
  private readonly now: () => number;
  private pendingHealthyTimer: ReturnType<typeof setTimeout> | null = null;
  /** Since when the service is up, and only has to go on running. */
  private upSince: number | undefined;
  private bootHealthyCommitted = false;
  private supersededByUpgradeInstall = false;

  constructor(options: BootRollbackCoordinatorOptions) {
    this.markerPath = lifecycleFile(options.dataDir);
    this.currentVersion = options.currentVersion;
    this.targets = options.targets ?? [];
    const dbPath = options.dbPath && options.dbPath !== ':memory:' ? resolve(options.dbPath) : undefined;
    this.mainBackup = dbPath === undefined ? undefined : new DatabaseBackup(mainDatabase(dbPath));
    this.otherBackups = dbPath === undefined ? [] : otherDatabases(options.dataDir).map((database) => new DatabaseBackup(database));
    this.threshold = Math.max(1, options.threshold ?? CRASH_LOOP_FAILED_START_THRESHOLD);
    this.isStartNoted = options.isStartNoted === true;
    this.stabilityWindowMs = Math.max(0, Math.floor(options.stabilityWindowMs ?? DEFAULT_BOOT_STABILITY_WINDOW_MS));
    this.runningModules = options.runningModules;
    this.now = options.now ?? (() => Date.now());
  }

  getStabilityWindowMs(): number {
    return this.stabilityWindowMs;
  }

  isBootHealthyCommitted(): boolean {
    return this.bootHealthyCommitted;
  }

  getDbRollbackBackupPath(): string | undefined {
    return this.mainBackup?.path;
  }

  private allBackups(): readonly DatabaseBackup[] {
    return [...(this.mainBackup ? [this.mainBackup] : []), ...this.otherBackups];
  }

  /** What the copy of the database takes that the first start of a new version makes, when it is on the disk of `folder`. */
  dbBackupNeeds(folder: string): number {
    try {
      if (!this.mainBackup) return 0;
      const { path } = this.mainBackup.database;
      if (statSync(path).dev !== statSync(folder).dev) return 0;
      // The database itself can be one of the files that take space all the same. The last start has noticed it then.
      const hasMissedIt = this.getReceipts().findLast(({ failed }) => failed)?.failed?.needsRoom === true;
      return !hasMissedIt && canCloneIn(dirname(path)) ? 0 : copyNeeds(path);
    } catch {
      return 0;
    }
  }

  /**
   * Create a consistent pre-migration copy of the SQLite database BEFORE opening `EventSink`
   * and running schema migrations when upgrading versions or when pending schema migrations exist.
   * Never overwrites an existing pre-upgrade backup already taken for the same target `currentVersion`
   * so crash-loop attempts #2/#3 preserve the original pre-migration database intact.
   * The databases beside it are only copied when this version changes how they are laid out. Says whether the main one was copied.
   */
  async ensurePreMigrationDbBackup(opts?: {
    readonly coreLatestVersion?: number | undefined;
    readonly daemonLatestVersion?: number | undefined;
    /** Also when nothing seems to change: this start may be undone. */
    readonly always?: boolean | undefined;
    /** Carries out what takes a while because all of the main database has to be written. */
    readonly whileWriting?: ((write: () => Promise<void>) => Promise<void>) | undefined;
  }): Promise<boolean> {
    const marker = this.readMarker();
    const isItsOwn = (marker.lastStartedVersion !== undefined && this.isThisVersion(marker.lastStartedVersion))
      || rolledBackAt(marker, this.currentVersion) !== undefined;
    // An older version may have worked with the data since, and ended before it had shown that it runs.
    const notedVersions = this.mainBackup ? versionsNotedIn(this.mainBackup.database.path) : [];
    const fromCandidate = isItsOwn
      ? this.currentVersion
      : notedVersions.find((version) => compareVersions(version, this.currentVersion) < 0) ?? marker.lastStartedVersion ?? marker.previousVersion;
    const versionUpgraded =
      fromCandidate !== undefined
      && normalizeVersion(fromCandidate) !== normalizeVersion(this.currentVersion);
    const copy = async (backup: DatabaseBackup, isNeeded: (db: Database) => boolean, whileWriting?: Parameters<DatabaseBackup['make']>[2]): Promise<boolean> => {
      if (!opts?.always && backup.meta()?.toVersion === normalizeVersion(this.currentVersion)) return false;
      // When this version has already run here, data that it has to change came in a backup.
      const cameWith = (): string | undefined => (versionUpgraded || !this.mainBackup ? undefined : versionOfData(this.mainBackup.database.path));
      const meta = (): DatabaseBackupMeta => ({
        fromVersion: normalizeVersion(cameWith() ?? fromCandidate ?? marker.versionBefore ?? marker.version),
        toVersion: normalizeVersion(this.currentVersion),
        createdAt: this.now(),
      });
      return backup.make(meta, (db) => {
        if (!isNeeded(db)) return false;
        assertParentDirCustody(backup.database.path);
        return true;
      }, whileWriting);
    };

    for (const backup of this.otherBackups) {
      try {
        await copy(backup, (db) => backup.database.structureOf(db) === 'older');
      } catch (err) {
        // The version before makes an empty one then, and takes over what it has a place for.
        logProblem(`${backup.database.path} could not be copied before the update`, err, dirname(backup.database.path));
      }
    }
    if (!this.mainBackup) return false;
    return copy(this.mainBackup, (db) => {
      if (versionUpgraded || opts?.always) return true;
      const hasMigrationsTable = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get() !== null;
      const latest = [['core', opts?.coreLatestVersion], ['daemon', opts?.daemonLatestVersion]] as const;
      return latest.some(([namespace, version]) => version !== undefined && (!hasMigrationsTable
        || (db.query<{ v: number | null }, [string]>('SELECT MAX(version) AS v FROM schema_migrations WHERE namespace = ?').get(namespace)?.v ?? 0) < version));
    }, opts?.whileWriting);
  }

  readMarker(): LifecycleMarker {
    return readLifecycle(this.markerPath, this.currentVersion);
  }

  private writeMarker(marker: LifecycleMarker): void {
    writeLifecycle(this.markerPath, marker);
  }

  /** The starts that have failed before this one. */
  private failedBefore(marker: LifecycleMarker): readonly number[] {
    const failed = failedStarts(marker, this.currentVersion, this.now());
    return this.isStartNoted && marker.startUnderway !== undefined ? failed.slice(0, -1) : failed;
  }

  /** What is noted, as it is told: the start of the service that answers is none that failed. */
  status(): LifecycleMarker {
    return withoutStart(this.readMarker());
  }

  /** What stays when nothing counts against this version any more: this start, where it is noted already. */
  private onlyThisStart({ startUnderway }: LifecycleMarker): Pick<LifecycleMarker, 'failedStartTimestamps' | 'startUnderway'> {
    return this.isStartNoted && startUnderway !== undefined
      ? { failedStartTimestamps: [startUnderway], startUnderway }
      : { failedStartTimestamps: [], startUnderway: undefined };
  }

  /**
   * Record the version preserved in `.previous` right after an update swaps binaries, resetting crash-loop counters.
   * `modules` are the opt-in modules that ran in it. Without them, those of its last run that is known count.
   */
  recordPreviousVersion(previousVersion: string, installedVersion?: string, modules?: readonly string[]): void {
    this.cancelPendingHealthyBootCommit();
    if (
      installedVersion !== undefined
      && normalizeVersion(installedVersion) !== normalizeVersion(this.currentVersion)
    ) {
      this.supersededByUpgradeInstall = true;
    }
    const prev = this.readMarker();
    const { autoRollbackAt: _clearedRollback, undoNext: _ofAnEarlierUpdate, versionBefore: _known, ...rest } = prev;
    this.writeMarker({
      ...rest,
      ...(installedVersion !== undefined ? { version: installedVersion } : {}),
      ...(modules !== undefined ? { ranModules: modules } : {}),
      previousVersion: normalizeVersion(previousVersion),
      ...(installedVersion === undefined || this.isThisVersion(installedVersion)
        ? this.onlyThisStart(prev)
        : { failedStartTimestamps: [], startUnderway: undefined }),
    });
  }

  /**
   * Waits while the installer puts a version in place, which would otherwise look like one that was cut off. Says so when
   * it is another version that is in place then, and this start has to end.
   */
  async untilInstalled(): Promise<string | undefined> {
    const place = placeOf(this.targets[0]);
    const installing = place && installingNow(place);
    if (!installing) return undefined;
    console.warn(`[goodvibes-daemon] The installer is putting GoodVibes ${installing.to} in place. The start goes on when it is done.`);
    while (installingNow(place)) await Bun.sleep(INSTALLER_LOOK_MS);
    // It may have been cut off in the meantime.
    if (isUnfinished(place, installing.work) || this.isThisVersion(installing.to)) return undefined;
    return `GoodVibes ${installing.to} is installed now and comes with the next start.`;
  }

  /**
   * Finishes an update that a power cut has stopped while its programs came into their places. To be called before
   * anything else of them is used. Says so when it is another version that is in place then, and this start has to end.
   */
  finishCutOffInstallation(): string | undefined {
    const place = placeOf(this.targets[0]);
    const cutOff = place && finishInstallation(place, (version) => this.isThisVersion(version));
    if (!cutOff) return undefined;
    const { from, to, at, failure, isTakenBack } = cutOff;
    const { version, previousVersion, receipts } = this.readMarker();
    try {
      if (failure !== undefined) {
        const receipt = updateFailed(to, failure, from, this.now());
        if (!receipts.some(({ message }) => message === receipt.message)) this.appendReceipt(receipt);
      } else {
        if (!isSameAgain(cutOff)) {
          const isNoted = normalizeVersion(version) === normalizeVersion(to) && previousVersion === normalizeVersion(from);
          if (!isNoted) this.recordPreviousVersion(from, to);
          if (!receipts.some((receipt) => receipt.kind === 'update' && receipt.at === at)) this.appendReceipt(updateDone(from, to, at));
        }
        endInstallation(place, cutOff);
      }
    } catch {
      // The next start does it
    }
    if (this.isThisVersion(to)) return isTakenBack ? `The update to ${to} failed: ${failure}. ${from} comes back with the next start.` : undefined;
    return failure === undefined ? `The update to ${to} was cut off and is finished now. ${to} comes with the next start.` : undefined;
  }

  /**
   * Evaluate whether the failed starts before this one have already reached the rollback threshold, or the
   * last start wanted this version gone, and if so, restore `.previous` binaries (plus matching
   * pre-migration DB snapshot) WITHOUT recording a new failed start attempt yet. Call BEFORE opening
   * SQLite on boot so rollback can safely swap the DB file before any handle opens it.
   */
  async checkAndApplyRollbackOnly(wait: WaitForUser = (_why, work) => work(new AbortController().signal)): Promise<BootAttemptResult> {
    const due = this.lookWhetherDue();
    if (!('begin' in due)) return due;
    try {
      const undo = due.begin();
      const { message, begun: { package: file, to } } = undo;
      if (file !== undefined && !this.isThisVersion(to)) {
        const why = `${message}. To bring ${to} back, enter your password in the window on this computer.`;
        if (!await wait(why, (signal) => installPackage(file, signal))) throw new PasswordMissingError();
      }
      return this.finishUndo(due, undo);
    } catch (err) {
      return this.staysHere(due, err);
    }
  }

  /** Notes this start, before anything of it can fail that is the fault of this version. */
  recordBootAttempt(): void {
    this.writeMarker(withStart(this.readMarker(), this.currentVersion, this.now()));
  }

  /** This start has ended, and has not failed. */
  dropStart(): void {
    const marker = this.readMarker();
    // Going back has already begun the count anew.
    if (marker.startUnderway !== undefined) this.writeMarker(withoutStart(marker));
  }

  /** This start has failed. Otherwise one that went down with the whole computer afterwards would not count. */
  noteStartFailed(): void {
    this.writeMarker({ ...this.readMarker(), startUnderway: undefined });
  }

  /**
   * Called at the very top of daemon boot before starting subsystems that can fail.
   * Evaluates whether the failed starts before this one require restoring `.previous` binaries.
   * Multi-target swaps are all-or-nothing: any failure unwinds previously swapped targets.
   * Not for what the system installs.
   */
  recordBootAttemptAndCheckRollback(): BootAttemptResult {
    const due = this.lookWhetherDue();
    let result: BootAttemptResult;
    if ('begin' in due) {
      try {
        result = this.finishUndo(due, due.begin());
      } catch (err) {
        return this.staysHere(due, err);
      }
    } else {
      result = due;
    }
    if (!result.rolledBack) this.recordBootAttempt();
    return result;
  }

  /** The modules that ran in the version before, while this one has yet to show that it runs. */
  modulesBefore(): readonly string[] {
    const { lastStartedVersion, ranModules = [] } = this.readMarker();
    return lastStartedVersion !== undefined && this.isThisVersion(lastStartedVersion) ? [] : ranModules;
  }

  /** For when the user has switched one on or off. Before this version has shown that it runs, those before it count. */
  noteRunningModules(): void {
    if (!this.bootHealthyCommitted || !this.runningModules) return;
    try {
      this.writeMarker({ ...this.readMarker(), ranModules: this.runningModules() });
    } catch {
      // The end of the service, or its next start, writes them down.
    }
  }

  /**
   * Has the next start go back from this version, before it opens the database. A start that has had it open cannot:
   * SQLite keeps a connection until every statement made on it is collected.
   */
  noteUndo({ message, reason, needsRoom }: UndoReason): void {
    this.writeMarker({ ...this.readMarker(), undoNext: { version: this.currentVersion, message, reason, needsRoom } });
  }

  /** Why the last start of this version wanted it gone. */
  notedUndo(): UndoNote | undefined {
    const { undoNext } = this.readMarker();
    return undoNext && this.isThisVersion(undoNext.version) ? undoNext : undefined;
  }

  /** For when it could not be done: this version stays, and nothing counts against it any more. */
  dropNotedUndo(): void {
    const { undoNext: _notDone, ranModules: _noMore, ...rest } = this.readMarker();
    this.writeMarker(rest);
  }

  /** For an installation: what it has put in place is whole, also when going back was cut off before. */
  dropCutOffUndo(): void {
    if (this.readMarker().undoNext?.begun) this.dropNotedUndo();
  }

  /** Going back that was cut off, when this is one of the two versions. */
  private cutOffUndo({ undoNext }: LifecycleMarker): BegunUndo | undefined {
    if (!undoNext?.begun) return undefined;
    const { version, begun } = undoNext;
    return this.isThisVersion(version) || this.isThisVersion(begun.to) ? { ...undoNext, begun } : undefined;
  }

  /** The version that can come back in place of this one. */
  versionToGoBackTo(): string | undefined {
    const marker = this.readMarker();
    const kept = this.keptPrograms(marker);
    return this.decide(marker, kept, this.threshold).rollback ? kept.previousVersion : undefined;
  }

  private decide(marker: LifecycleMarker, { restorable, previousVersion }: KeptPrograms, failedStarts: number): CrashLoopRollbackVerdict {
    return decideCrashLoopRollback({
      currentVersion: this.currentVersion,
      lastStartedVersion: marker.lastStartedVersion,
      failedStarts,
      autoRollbackAt: rolledBackAt(marker, this.currentVersion),
      hasKeptPrevious: restorable.length > 0,
      previousVersion,
      rejectedVersion: marker.rejectedVersion,
      threshold: this.threshold,
    });
  }

  private keptPrograms(prev: LifecycleMarker): KeptPrograms {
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
    const isKept = (target: RollbackTargetFile): boolean => {
      const kept = keptOf(target, prev);
      return kept !== undefined && isPlainProgram(kept, target.isAlone);
    };
    const allTargetsRestorable =
      !duplicateTargetConflict
      && deduplicatedTargets.length > 0
      && deduplicatedTargets.every(isKept);
    const restorable = allTargetsRestorable ? deduplicatedTargets : [];

    // Validate previousVersion/sidecar across ALL restorable targets (not only target 0)
    // so multi-target installs refuse mixed-version, rejected-version, or non-older targets.
    let previousVersion: string | undefined;
    if (restorable.length > 0) {
      const targetVersions = restorable.map(
        (t) => t.previousVersion ?? readPreviousVersionSidecar(t.path) ?? versionBefore(t, prev),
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
    return { restorable, previousVersion };
  }

  private isThisVersion(version: string): boolean {
    return isSameVersion(version, this.currentVersion);
  }

  /** The copies of the databases that `to` left, before `from` changed them, and when they were made. */
  private backupsOf(to: string | undefined, from: string): readonly { readonly backup: DatabaseBackup; readonly createdAt: number }[] {
    if (to === undefined) return [];
    return this.allBackups().flatMap((backup) => {
      const meta = backup.meta();
      if (!meta) return [];
      const isOfThatUpdate = meta.toVersion === normalizeVersion(from) && compareVersions(meta.fromVersion, from) < 0;
      return meta.fromVersion === normalizeVersion(to) || isOfThatUpdate ? [{ backup, createdAt: meta.createdAt }] : [];
    });
  }

  /** Puts the databases back, and writes down what is left to do and what the user is told then. */
  private beginUndo(prev: LifecycleMarker, { restorable, previousVersion }: KeptPrograms, { message, reason, needsRoom }: UndoReason): BegunUndo {
    const backups = this.backupsOf(previousVersion, this.currentVersion);
    for (const { path, isAlone, packages } of restorable) if (packages === undefined) assertCanBeExchanged(path, `${path}.previous`, isAlone);
    for (const { backup } of backups) assertCanBeExchanged(backup.database.path, backup.path);
    // Before the programs: this version can read either database, the one before only its own. So nothing has to be
    // undone here when a program cannot be exchanged or the power is cut.
    const databases = backups.map(({ backup, createdAt }) => backup.putBack(this.currentVersion, createdAt));
    const at = this.now();
    const to = previousVersion ?? 'the version before';
    const told = `${message}. ${to} is back.`;
    const receipt: BootReceipt = {
      at,
      kind: 'rollback',
      message: databases.length > 0 ? `${told} ${whatIsKept(databases, to)}` : told,
      failed: { version: this.currentVersion, reason, stayed: previousVersion, needsRoom },
    };
    const rejectedVersion = needsRoom ? prev.rejectedVersion : this.currentVersion;
    const places = placesToExchange(restorable);
    for (const path of places) removeTreeSync(asideOf(path));
    const packaged = restorable.find(({ packages }) => packages !== undefined);
    const undoNext: BegunUndo = {
      message,
      reason,
      version: this.currentVersion,
      begun: {
        to,
        places,
        package: packaged && keptOf(packaged, prev),
        exchanged: 0,
        restored: [...restorable.map(({ label }) => label), ...databases.filter(({ isPutBack }) => isPutBack).map(({ path }) => basename(path))],
        receipt,
        before: { ...prev, undoNext: undefined, receipts: [] },
      },
    };
    this.writeMarker({
      version: previousVersion ?? prev.lastStartedVersion ?? this.currentVersion,
      ...(prev.lastStartedVersion !== undefined ? { lastStartedVersion: prev.lastStartedVersion } : {}),
      ...(restorable.some(({ path }) => existsSync(path)) ? { previousVersion: normalizeVersion(this.currentVersion) } : {}),
      failedStartTimestamps: [],
      autoRollbackAt: at,
      ...(rejectedVersion !== undefined ? { rejectedVersion } : {}),
      ...(prev.ranModules !== undefined ? { ranModules: prev.ranModules } : {}),
      undoNext,
      receipts: withReceipt(prev.receipts, receipt),
    });
    return undoNext;
  }

  /**
   * Exchanges what is left. After a power cut the next start goes on with it, of whichever of the two versions it is, and
   * an older one that does not know of it finds everything done but this note. When a place cannot be exchanged, all of
   * them hold the newer version again.
   */
  private putProgramsBack({ begun, ...why }: BegunUndo): void {
    const { undoNext: _isDoneThen, ...marker } = this.readMarker();
    let { exchanged } = begun;
    const places = [...begun.places.entries()];
    const isBack = this.isThisVersion(begun.to);
    try {
      for (const [at, path] of places) {
        if (at < exchanged) {
          keepAside(path);
          continue;
        }
        exchangeWithPrevious(path, isBack, () => {
          exchanged = at + 1;
          this.writeMarker({ ...marker, undoNext: { ...why, begun: { ...begun, exchanged } } });
        });
      }
    } catch (err) {
      for (const [at, path] of places.reverse()) {
        try { takeExchangeBack(path, at < exchanged); } catch { /* The others count as much */ }
      }
      throw err;
    }
    for (const { backup } of this.backupsOf(begun.to, why.version)) backup.drop();
    for (const { path } of deduplicateRollbackTargets(this.targets)) {
      if (existsSync(`${path}.previous`)) writePreviousVersionSidecar(path, why.version);
      else removePreviousVersionSidecarBestEffort(path);
    }
    try { this.writeMarker(marker); } catch { /* The next start finds that nothing is left to do */ }
  }

  private lookWhetherDue(): DueUndo | NotUndone {
    const marker = this.readMarker();
    const failures = this.failedBefore(marker).length;
    const noted = this.notedUndo();
    const cutOff = this.cutOffUndo(marker);
    const kept = this.keptPrograms(marker);
    const verdict = this.decide(marker, kept, noted ? this.threshold : failures);
    if (!cutOff && !verdict.rollback) return { rolledBack: false, reason: verdict.reason, failedStarts: failures };
    const begin = (): BegunUndo => cutOff ?? this.beginUndo(marker, kept, noted ?? failedAgain(this.currentVersion, failures));
    return { marker, failures, cutOff, begin };
  }

  private finishUndo({ failures }: DueUndo, undo: BegunUndo): BootAttemptResult {
    this.putProgramsBack(undo);
    if (!this.isThisVersion(undo.version)) return { rolledBack: false, reason: 'healthy', failedStarts: failures };
    return {
      rolledBack: true,
      failedStarts: failures,
      restored: undo.begun.restored,
      rejectedVersion: undo.version,
      receipt: undo.begun.receipt,
    };
  }

  /** The version before can't come back now, so this one is started once more. */
  private staysHere({ marker, failures, cutOff }: DueUndo, err: unknown): NotUndone {
    const before = (cutOff && this.isThisVersion(cutOff.version) ? cutOff.begun.before : undefined) ?? marker;
    const told = withReason('The version before could not be brought back', err, dirname(this.markerPath)).replace(/\.$/, '');
    // The user can enter it the next time. Where the folder of the programs can't be written, every start would try that again.
    const mayAskAgain = err instanceof PasswordMissingError && before.failedStartTimestamps.length >= this.threshold;
    const receipt: BootReceipt = {
      at: this.now(),
      kind: 'update-error',
      message: `${told}. GoodVibes goes on with ${this.currentVersion}.${mayAskAgain ? ' If that fails again, you are asked for the password again.' : ''}`,
    };
    try {
      this.writeMarker({
        version: this.currentVersion,
        versionBefore: before.versionBefore,
        lastStartedVersion: before.lastStartedVersion,
        previousVersion: before.previousVersion,
        ...(mayAskAgain ? { failedStartTimestamps: before.failedStartTimestamps, startUnderway: before.startUnderway } : this.onlyThisStart(marker)),
        autoRollbackAt: rolledBackAt(before, this.currentVersion),
        rejectedVersion: before.rejectedVersion,
        // Without the one that says that it is done.
        receipts: withReceipt(marker.receipts.filter(({ at }) => at !== cutOff?.begun.receipt.at), receipt),
      });
    } catch {
      // Best-effort marker update; still allow boot to proceed cleanly
    }
    return { rolledBack: false, reason: 'rollback-failed', failedStarts: failures };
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
    this.upSince ??= performance.now();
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
    const isWanted = (): boolean => this.pendingHealthyTimer === timer && !this.bootHealthyCommitted && !this.supersededByUpgradeInstall;
    // Best-effort marker commit; never crash a live daemon from an unref'd timer
    const timer = setTimeout(() => { void this.markBootHealthyAside(isWanted, onCommitted).catch(() => {}); }, delayMs);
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
   * Such a start has not failed, so quick restarts never add up to a crash loop. It only shows that this version runs when
   * it has run for the stability window: until then the version before can still come back, with its data.
   * Says whether that has just been shown. A full disk can have kept it from being written down at its time.
   */
  handleGracefulShutdown(): boolean {
    this.cancelPendingHealthyBootCommit();
    if (this.upSince === undefined || this.bootHealthyCommitted || this.supersededByUpgradeInstall) {
      return false;
    }
    if (!this.isThisVersion(this.readMarker().version)) return false;
    if (performance.now() - this.upSince < this.stabilityWindowMs) {
      this.dropStart();
      return false;
    }
    this.markBootHealthy();
    return true;
  }

  /** Called once the daemon has cleanly bound its listener and remained healthy through its stability window. */
  markBootHealthy(): void {
    this.cancelPendingHealthyBootCommit();
    this.writeMarker(this.healthyMarker(this.readMarker()));
    this.nowHealthy();
  }

  /** The same while the service goes on, however long the drive takes. Something else can be noted meanwhile, also by another program. */
  private async markBootHealthyAside(isWanted: () => boolean, onCommitted?: () => void): Promise<void> {
    while (isWanted()) {
      const marker = this.healthyMarker(this.readMarker());
      await writeLifecycleAside(this.markerPath, marker, (put) => {
        if (!isWanted() || JSON.stringify(this.healthyMarker(this.readMarker())) !== JSON.stringify(marker)) return;
        put();
        this.cancelPendingHealthyBootCommit();
        this.nowHealthy();
        onCommitted?.();
      });
    }
  }

  private healthyMarker(prev: LifecycleMarker): LifecycleMarker {
    const ranModules = this.runningModules ? this.runningModules() : prev.ranModules;
    return {
      version: this.currentVersion,
      lastStartedVersion: this.currentVersion,
      ...(ranModules !== undefined ? { ranModules } : {}),
      ...(prev.previousVersion !== undefined ? { previousVersion: prev.previousVersion } : {}),
      failedStartTimestamps: [],
      ...(prev.rejectedVersion !== undefined && normalizeVersion(prev.rejectedVersion) !== normalizeVersion(this.currentVersion)
        ? { rejectedVersion: prev.rejectedVersion }
        : {}),
      receipts: prev.receipts,
    };
  }

  private nowHealthy(): void {
    this.bootHealthyCommitted = true;
    // Nobody goes back from here, and a copy that another version has left is not of the data as this one goes on with it.
    for (const backup of this.allBackups()) backup.drop();
    // An older version that came back in the moment of a power cut has left it.
    for (const { path } of this.targets) {
      try { rmSync(asideOf(path), { force: true }); } catch { /* The next update puts it away */ }
    }
  }

  /** The database as it was before the update to this version, while that can still be undone. */
  dbBackupOfThisUpdate(): string | undefined {
    return this.mainBackup?.meta()?.toVersion === normalizeVersion(this.currentVersion) ? this.mainBackup.path : undefined;
  }

  /** The version that has left a database which this one cannot read, as far as it is written down. */
  laterVersion(): string {
    return laterVersionIn(this.readMarker(), this.currentVersion);
  }

  /**
   * Puts the databases back as they were before the update to this version, with what was done since, for a person who
   * wants an older version again. While another program has one of them open, nothing is changed and it fails. Gives back
   * nothing when there is no copy of them any more.
   */
  putDataBack(): { readonly to: string; readonly databases: readonly PutBack[] } | undefined {
    const meta = this.mainBackup?.meta();
    if (meta?.toVersion !== normalizeVersion(this.currentVersion)) return undefined;
    const { fromVersion: to } = meta;
    const backups = this.allBackups().flatMap((backup) => {
      const { toVersion, createdAt } = backup.meta() ?? {};
      return toVersion === meta.toVersion && createdAt !== undefined ? [{ backup, createdAt }] : [];
    });
    for (const { backup } of backups) assertNobodyHas(backup.database.path);
    const databases = backups.map(({ backup, createdAt }) => backup.putBack(this.currentVersion, createdAt));
    const { undoNext: _noMore, versionBefore: _thatOne, startUnderway: _none, ...marker } = this.readMarker();
    this.writeMarker({ ...marker, version: to, lastStartedVersion: to, failedStartTimestamps: [] });
    // Until then this can be done once more, should it be cut off.
    for (const backup of this.allBackups()) if (backup.meta()?.toVersion === meta.toVersion) backup.drop();
    return { to, databases };
  }

  /** How often the version that is in place since `at` has failed to start, once that is too often. */
  failuresSince(at: number): number | undefined {
    const { length } = this.failedBefore(this.readMarker()).filter((failed) => failed >= at);
    return length >= this.threshold ? length : undefined;
  }

  /** A Git checkout went back to the version before. `rejected` is not installed again. */
  noteCheckoutBack(rejected: string | undefined): void {
    const { undoNext: _done, ...rest } = this.readMarker();
    this.writeMarker({ ...rest, failedStartTimestamps: [], startUnderway: undefined, ...(rejected !== undefined ? { rejectedVersion: rejected } : {}) });
  }

  /**
   * Puts the databases back as a start since `at` has found them, for a start that was only a trial.
   * Nothing may have them open.
   */
  restoreDbBackupSince(at: number): void {
    for (const backup of this.allBackups()) if (isMadeSince(backup, at)) backup.restore();
  }

  /**
   * Puts the databases back in place for the version before, with what was done with `label` since it came at `at`.
   * Nothing may have them open.
   */
  putDbBackSince(at: number, label: string): readonly PutBack[] {
    return this.allBackups().map((backup) => {
      const { path } = backup.database;
      if (!isMadeSince(backup, at)) return { path, isPutBack: false, keptFile: keptDatabaseSince(path, label, at) };
      const done = backup.putBack(label, at);
      backup.drop();
      return done;
    });
  }

  appendReceipt(receipt: BootReceipt): void {
    const prev = this.readMarker();
    this.writeMarker({ ...prev, receipts: withReceipt(prev.receipts, receipt) });
  }

  /** Writes down whether the newest receipt is still to be shown. With it, those before it are done, too. */
  noteNewestReceipt(isUntold: boolean): void {
    const { receipts, ...marker } = this.readMarker();
    const newest = receipts.at(-1);
    if (!newest || newest.isUntold === isUntold) return;
    this.writeMarker({ ...marker, receipts: [...receipts.slice(0, -1), { ...newest, isUntold }] });
  }

  getRejectedVersion(): string | null {
    return this.readMarker().rejectedVersion ?? null;
  }

  getReceipts(): readonly BootReceipt[] {
    return this.readMarker().receipts;
  }
}
