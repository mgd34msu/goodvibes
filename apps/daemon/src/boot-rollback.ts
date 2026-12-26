import { Database } from 'bun:sqlite';
import { randomBytes } from 'node:crypto';
import { accessSync, chmodSync, constants, existsSync, linkSync, lstatSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { unrefTimer } from '@goodvibes/contracts';
import { syncDirectoryBestEffort, writeFileAtomic } from '@goodvibes/sandbox';
import { keptDatabaseSince, putDatabaseBack, removeDatabaseBackup, whatIsKept, type PutBack } from './kept-database.ts';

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
  readonly failed?: FailedVersion | undefined;
}

/** A version that was not to be installed or did not run. */
export interface FailedVersion {
  readonly version: string;
  readonly reason: string;
  /** The version that has stayed or come back. */
  readonly stayed?: string | undefined;
}

/** Why a version that is in place has to go. */
export interface UndoReason {
  /** For the user, as the beginning of a message that says which version is back. */
  readonly message: string;
  /** What is wrong with the version. */
  readonly reason: string;
}

export function crashedAgain(version: string, failedStarts: number): UndoReason {
  const crashed = `crashed ${failedStarts} times in a row after its start`;
  return { message: `${version} ${crashed}`, reason: `it ${crashed}` };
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
  /** So many of the places are done. */
  readonly exchanged: number;
  readonly restored: readonly string[];
  readonly receipt: BootReceipt;
}

type BegunUndo = UndoNote & { readonly begun: GoingBack };

export interface LifecycleMarker {
  readonly version: string;
  readonly lastStartedVersion?: string | undefined;
  readonly previousVersion?: string | undefined;
  readonly failedStartTimestamps: readonly number[];
  readonly autoRollbackAt?: number | undefined;
  readonly rejectedVersion?: string | undefined;
  /** The opt-in modules that ran in the version before, until this one has shown that it runs. */
  readonly modulesBefore?: readonly string[] | undefined;
  readonly undoNext?: UndoNote | undefined;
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

/** The version before is back. */
export type Undone = Extract<BootAttemptResult, { rolledBack: true }>;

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

const MAX_SIDECAR_VERSION_BYTES = 1_024;
/** What a release brings beside its programs. It belongs to them: the service hands out the web app it finds there. */
const RELEASE_FOLDERS = ['web-dist', 'sdk'] as const;

function isRealFolder(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

const asideOf = (path: string): string => `${path}.going-back`;

/**
 * Exchanges a program or a folder with the one that was kept of the version before. It can be repeated after a power cut
 * at any step, and a program is never missing from its place. The end looks like the beginning, so `done` writes down
 * that the one before is in place.
 */
function exchangeWithPrevious(path: string, done: () => void): void {
  if (existsSync(`${path}.previous`)) {
    if (existsSync(path) && !existsSync(asideOf(path))) {
      try {
        linkSync(path, asideOf(path));
      } catch {
        renameSync(path, asideOf(path)); // A folder, or a disk without links
      }
    }
    renameSync(`${path}.previous`, path);
    syncDirectoryBestEffort(dirname(path));
  }
  done();
  keepAside(path);
}

function keepAside(path: string): void {
  if (existsSync(asideOf(path))) renameSync(asideOf(path), `${path}.previous`);
}

/** Undoes an exchange, however far it got. */
function takeExchangeBack(path: string, isDone: boolean): void {
  if (isDone && existsSync(`${path}.previous`)) renameSync(`${path}.previous`, asideOf(path));
  if (!existsSync(`${path}.previous`)) renameSync(path, `${path}.previous`);
  if (existsSync(asideOf(path))) renameSync(asideOf(path), path);
  rmSync(asideOf(path), { force: true }); // Still there when it was a link to the same file
}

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

/** Before anything is changed, so that nothing is left half done where it cannot be done. */
function assertCanBeExchanged(path: string, kept: string): void {
  assertParentDirCustody(path);
  accessSync(dirname(path), constants.W_OK);
  if (!isRegularNonSymlinkFile(kept)) throw new Error(`Refused rollback: ${kept} is not a regular file`);
  if (lstatPathState(path) === 'invalid') throw new Error(`Refused rollback: ${path} is not a regular file`);
}

/** The folders first and the program that runs last: a power cut in between leaves one that goes on with it. */
function placesToExchange(programs: readonly RollbackTargetFile[]): string[] {
  const paths = programs.map(({ path }) => path);
  const folders = [...new Set(paths.map((path) => dirname(path)))]
    .flatMap((place) => RELEASE_FOLDERS.map((name) => join(place, name)))
    .filter((folder) => isRealFolder(folder) && isRealFolder(`${folder}.previous`));
  const running = resolveCanonicalTargetPath(process.execPath);
  return [...folders, ...paths.filter((path) => path !== running), ...paths.filter((path) => path === running)];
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

  /** What the copy of the database takes that the first start of a new version makes, when it is on the disk of `folder`. */
  dbBackupNeeds(folder: string): number {
    try {
      if (!this.dbPath) return 0;
      const { dev, size } = statSync(this.dbPath);
      return dev === statSync(folder).dev ? size + (statSync(`${this.dbPath}-wal`, { throwIfNoEntry: false })?.size ?? 0) : 0;
    } catch {
      return 0;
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
      removeDatabaseBackup(backupPath);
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
        ...(Array.isArray(raw.modulesBefore) ? { modulesBefore: raw.modulesBefore } : {}),
        ...(typeof raw.undoNext?.version === 'string' ? { undoNext: raw.undoNext } : {}),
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

  /**
   * Record the version preserved in `.previous` right after an update swaps binaries, resetting crash-loop counters.
   * `modules` are the opt-in modules that ran in it.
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
    const { autoRollbackAt: _clearedRollback, modulesBefore: _ofAnEarlierUpdate, undoNext: _ofIt, ...rest } = prev;
    this.writeMarker({
      ...rest,
      ...(installedVersion !== undefined ? { version: installedVersion } : {}),
      ...(modules !== undefined ? { modulesBefore: modules } : {}),
      previousVersion: normalizeVersion(previousVersion),
      failedStartTimestamps: [],
    });
  }

  /**
   * Evaluate whether prior rapid failed starts have already reached the rollback threshold, or the
   * last start wanted this version gone, and if so, restore `.previous` binaries (plus matching
   * pre-migration DB snapshot) WITHOUT recording a new failed start attempt yet. Call BEFORE opening
   * SQLite on boot so rollback can safely swap the DB file before any handle opens it.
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
      ...(sameVersion && prev.modulesBefore !== undefined ? { modulesBefore: prev.modulesBefore } : {}),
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

  /** The modules that ran before the update to this version, while that one has yet to show that it runs. */
  modulesBefore(): readonly string[] {
    const { version, modulesBefore = [] } = this.readMarker();
    return normalizeVersion(version) === normalizeVersion(this.currentVersion) ? modulesBefore : [];
  }

  /**
   * Has the next start go back from this version, before it opens the database. A start that has had it open cannot:
   * SQLite keeps a connection until every statement made on it is collected.
   */
  noteUndo({ message, reason }: UndoReason): void {
    this.writeMarker({ ...this.readMarker(), undoNext: { version: this.currentVersion, message, reason } });
  }

  /** Why the last start of this version wanted it gone. */
  notedUndo(): UndoNote | undefined {
    const { undoNext } = this.readMarker();
    return undoNext && this.isThisVersion(undoNext.version) ? undoNext : undefined;
  }

  /** For when it could not be done: this version stays, and nothing counts against it any more. */
  dropNotedUndo(): void {
    const { undoNext: _notDone, modulesBefore: _noMore, ...rest } = this.readMarker();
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

  private autoRollbackAtOf(marker: LifecycleMarker): number | undefined {
    const sameVersion = normalizeVersion(marker.version) === normalizeVersion(this.currentVersion);
    const isRejectedCurrent =
      marker.rejectedVersion !== undefined
      && normalizeVersion(marker.rejectedVersion) === normalizeVersion(this.currentVersion);
    // Clear stale autoRollbackAt when a distinct (non-rejected) version starts (e.g. external upgrade after an unrecovered rollback)
    return !sameVersion && !isRejectedCurrent ? undefined : marker.autoRollbackAt;
  }

  private decide(marker: LifecycleMarker, { restorable, previousVersion }: KeptPrograms, failedStarts: number): CrashLoopRollbackVerdict {
    return decideCrashLoopRollback({
      currentVersion: this.currentVersion,
      lastStartedVersion: marker.lastStartedVersion,
      failedStarts,
      autoRollbackAt: this.autoRollbackAtOf(marker),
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
    return { restorable, previousVersion };
  }

  private isThisVersion(version: string): boolean {
    return normalizeVersion(version) === normalizeVersion(this.currentVersion);
  }

  /** The copy of the database that `to` left, before `from` changed it. */
  private dbBackupOf(to: string | undefined, from: string): { readonly dbPath: string; readonly path: string; readonly meta: PreMigrationDbBackupMeta } | undefined {
    const { dbPath } = this;
    const path = this.getDbRollbackBackupPath();
    const meta = this.readDbBackupMeta();
    if (!dbPath || !path || !meta || to === undefined) return undefined;
    const isOfThatUpdate = normalizeVersion(meta.toVersion) === normalizeVersion(from) && compareVersions(meta.fromVersion, from) < 0;
    return normalizeVersion(meta.fromVersion) === normalizeVersion(to) || isOfThatUpdate ? { dbPath, path, meta } : undefined;
  }

  /** Puts the database back, and writes down what is left to do and what the user is told then. */
  private beginUndo(prev: LifecycleMarker, { restorable, previousVersion }: KeptPrograms, { message, reason }: UndoReason): BegunUndo {
    const described = this.dbBackupOf(previousVersion, this.currentVersion);
    const backup = described && isRegularNonSymlinkFile(described.path) ? described : undefined;
    for (const path of restorable.map((target) => target.path)) assertCanBeExchanged(path, `${path}.previous`);
    if (backup) assertCanBeExchanged(backup.dbPath, backup.path);
    // Before the programs: this version can read either database, the one before only its own. So nothing has to be
    // undone here when a program cannot be exchanged or the power is cut.
    const database = backup && putDatabaseBack(backup.dbPath, backup.path, this.currentVersion, backup.meta.createdAt);
    const at = this.now();
    const to = previousVersion ?? 'the version before';
    const told = `${message}. ${to} is back.`;
    const receipt: BootReceipt = {
      at,
      kind: 'rollback',
      message: database ? `${told} ${whatIsKept(database, to)}` : told,
      failed: { version: this.currentVersion, reason, stayed: previousVersion },
    };
    const places = placesToExchange(restorable);
    for (const path of places) rmSync(asideOf(path), { recursive: true, force: true });
    const undoNext: BegunUndo = {
      message,
      reason,
      version: this.currentVersion,
      begun: {
        to,
        places,
        exchanged: 0,
        restored: [...restorable.map(({ label }) => label), ...(database?.isPutBack && backup ? [basename(backup.dbPath)] : [])],
        receipt,
      },
    };
    this.writeMarker({
      version: previousVersion ?? prev.lastStartedVersion ?? this.currentVersion,
      ...(prev.lastStartedVersion !== undefined ? { lastStartedVersion: prev.lastStartedVersion } : {}),
      ...(restorable.some(({ path }) => existsSync(path)) ? { previousVersion: normalizeVersion(this.currentVersion) } : {}),
      failedStartTimestamps: [],
      autoRollbackAt: at,
      rejectedVersion: this.currentVersion,
      undoNext,
      receipts: [...prev.receipts.slice(-19), receipt],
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
    try {
      for (const [at, path] of places) {
        if (at < exchanged) {
          keepAside(path);
          continue;
        }
        exchangeWithPrevious(path, () => {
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
    if (this.dbBackupOf(begun.to, why.version)) this.dropDbBackup();
    for (const { path } of deduplicateRollbackTargets(this.targets)) {
      if (existsSync(`${path}.previous`)) writePreviousVersionSidecar(path, why.version);
      else removePreviousVersionSidecarBestEffort(path);
    }
    try { this.writeMarker(marker); } catch { /* The next start finds that nothing is left to do */ }
  }

  private evaluateBootRollback(recordAttemptIfNotRolledBack: boolean): BootAttemptResult {
    const ts = this.now();
    const prev = this.readMarker();
    const sameVersion = this.isThisVersion(prev.version);
    const effectiveAutoRollbackAt = this.autoRollbackAtOf(prev);
    // Reject future timestamps (e.g. backwards NTP clock step) so stale failures don't stay pinned forever
    const recentFailures = sameVersion
      ? prev.failedStartTimestamps.filter((t) => t <= ts && ts - t <= this.windowMs)
      : [];
    const noted = this.notedUndo();
    const cutOff = this.cutOffUndo(prev);
    const kept = this.keptPrograms(prev);
    const verdict = this.decide(prev, kept, noted ? this.threshold : recentFailures.length);

    if (cutOff || verdict.rollback) {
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
            // Without the one that says that it is done.
            receipts: [...prev.receipts.filter(({ at }) => at !== cutOff?.begun.receipt.at).slice(-19), receipt],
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

      try {
        const undo = cutOff ?? this.beginUndo(prev, kept, noted ?? crashedAgain(this.currentVersion, recentFailures.length));
        this.putProgramsBack(undo);
        if (this.isThisVersion(undo.version)) {
          return {
            rolledBack: true,
            failedStarts: recentFailures.length,
            restored: undo.begun.restored,
            rejectedVersion: undo.version,
            receipt: undo.begun.receipt,
          };
        }
      } catch (err) {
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
        ...(sameVersion && prev.modulesBefore !== undefined ? { modulesBefore: prev.modulesBefore } : {}),
        receipts: prev.receipts,
      });
    }

    return {
      rolledBack: false,
      reason: verdict.rollback ? 'healthy' : verdict.reason,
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
   * Says whether that has just shown that this version runs.
   */
  handleGracefulShutdown(): boolean {
    const hadPending = this.pendingHealthyTimer !== null;
    this.cancelPendingHealthyBootCommit();
    if (!hadPending || this.bootHealthyCommitted || this.supersededByUpgradeInstall) {
      return false;
    }
    const currentMarker = this.readMarker();
    if (normalizeVersion(currentMarker.version) !== normalizeVersion(this.currentVersion)) {
      return false;
    }
    this.markBootHealthy();
    return true;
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
    if (this.dbBackupOfThisUpdate()) this.dropDbBackup();
    // An older version that came back in the moment of a power cut has left it.
    for (const { path } of this.targets) {
      try { rmSync(asideOf(path), { force: true }); } catch { /* The next update puts it away */ }
    }
  }

  /** The database as it was before the update to this version, while that can still be undone. */
  dbBackupOfThisUpdate(): string | undefined {
    const backupPath = this.getDbRollbackBackupPath();
    const meta = this.readDbBackupMeta();
    return meta && normalizeVersion(meta.toVersion) === normalizeVersion(this.currentVersion) && backupPath && isRegularNonSymlinkFile(backupPath)
      ? backupPath
      : undefined;
  }

  private dropDbBackup(): void {
    const backupPath = this.getDbRollbackBackupPath();
    const metaPath = this.getDbRollbackBackupMetaPath();
    try {
      if (backupPath) removeDatabaseBackup(backupPath);
      if (metaPath && isRegularNonSymlinkFile(metaPath)) unlinkSync(metaPath);
    } catch {
      // Best-effort: the next update writes over them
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
    const { undoNext: _done, ...rest } = this.readMarker();
    this.writeMarker({ ...rest, failedStartTimestamps: [], rejectedVersion: label });
  }

  /**
   * Puts the database back as a start since `at` has found it, for a start that was only a trial.
   * Nothing may have the database open.
   */
  restoreDbBackupSince(at: number): void {
    const { dbPath } = this;
    const backupPath = this.dbBackupSince(at);
    if (!dbPath || !backupPath) return;
    for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
      if (isRegularNonSymlinkFile(sidecar)) unlinkSync(sidecar);
    }
    renameSync(backupPath, dbPath);
    syncDirectoryBestEffort(dirname(dbPath));
    this.dropDbBackup();
  }

  /**
   * Puts the database back in place for the version before, with what was done with `label` since it came at `at`.
   * Nothing may have the database open.
   */
  putDbBackSince(at: number, label: string): PutBack {
    const { dbPath } = this;
    const backupPath = this.dbBackupSince(at);
    if (!dbPath) return { isPutBack: false };
    if (!backupPath) return { isPutBack: false, keptFile: keptDatabaseSince(dbPath, label, at) };
    const done = putDatabaseBack(dbPath, backupPath, label, at);
    this.dropDbBackup();
    return done;
  }

  private dbBackupSince(at: number): string | undefined {
    const backupPath = this.getDbRollbackBackupPath();
    const meta = this.readDbBackupMeta();
    return meta && meta.createdAt >= at && backupPath && isRegularNonSymlinkFile(backupPath) ? backupPath : undefined;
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
