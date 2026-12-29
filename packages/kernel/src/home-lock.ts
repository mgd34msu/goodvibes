import { Database } from 'bun:sqlite';
import { chmodSync, closeSync, constants, existsSync, lstatSync, openSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { asTyped, ensurePrivateDir, finishHomeReplacement, isDiskFull, isRefused, lockHolder, realPath, stopCommand, verifyHomeCustody, waitsForRoom, whyDiskFull, whyNoRoom, writeFileAtomic } from '@goodvibes/sandbox';

// ---------------------------------------------------------------------------
// OS Filesystem Detection (Pure-Node `/proc/self/mountinfo` Inspector)
// ---------------------------------------------------------------------------

export interface MountInfoEntry {
  readonly mountPoint: string;
  readonly fsType: string;
}

export interface DetectFilesystemOptions {
  /** Override `/proc/self/mountinfo` contents (for deterministic tests without mocking `node:fs`). */
  readonly mountInfoContent?: string | undefined;
  /** Override platform check (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform | undefined;
  /** Skip `realPath` resolution when matching synthetic paths against synthetic mountinfo. */
  readonly skipRealpath?: boolean | undefined;
}

function unescapeMountInfoPath(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

function normalizePosixMountPath(pathStr: string): string {
  if (!pathStr || pathStr === '/') return '/';
  const trimmed = pathStr.replace(/\/+$/, '');
  return trimmed || '/';
}

/**
 * Parse Linux `/proc/self/mountinfo` lines into `{ mountPoint, fsType }` entries.
 * Format (proc(5)):
 *   mountID parentID major:minor root mountPoint mountOptions [optionalFields...] - fsType mountSource superOptions
 */
export function parseProcMountInfo(content: string): MountInfoEntry[] {
  const entries: MountInfoEntry[] = [];
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const fields = line.split(' ');
    if (fields.length < 7) continue;
    const sepIdx = fields.indexOf('-', 6);
    if (sepIdx === -1 || sepIdx + 1 >= fields.length) continue;
    const rawMountPoint = fields[4];
    const fsType = fields[sepIdx + 1];
    if (!rawMountPoint || !fsType) continue;
    entries.push({
      mountPoint: normalizePosixMountPath(unescapeMountInfoPath(rawMountPoint)),
      fsType,
    });
  }
  return entries;
}

/**
 * Returns true when SQLite WAL shared-memory (`-shm`) mmap semantics are known to be
 * unsafe or unreliable on the given filesystem type (`virtiofs`, `9p*`, `nfs*`, `cifs`, `smb*`, `sshfs`).
 */
export function isWalUnsafeFilesystem(fsType: string | null | undefined): boolean {
  if (!fsType) return false;
  const normalized = fsType.trim().toLowerCase().replace(/^fuse\./, '');
  return (
    normalized === 'virtiofs'
    || normalized.startsWith('9p')
    || normalized.startsWith('nfs')
    || normalized === 'cifs'
    || normalized.startsWith('smb')
    || normalized === 'sshfs'
  );
}

function resolveDeepestExistingPath(targetPath: string): string {
  const abs = resolve(targetPath);
  const trailing: string[] = [];
  let cur = abs;
  while (cur && !existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    const base = cur.slice(parent.endsWith('/') ? parent.length : parent.length + 1);
    if (base) trailing.unshift(base);
    cur = parent;
  }
  let canonicalBase = cur;
  if (existsSync(cur)) {
    try {
      canonicalBase = realPath(cur);
    } catch {
      canonicalBase = cur;
    }
  }
  return normalizePosixMountPath(trailing.length > 0 ? posix.join(canonicalBase, ...trailing) : canonicalBase);
}

/**
 * Pure-Node Linux `/proc/self/mountinfo` filesystem inspector.
 * Resolves the deepest matching mountpoint for `targetPath` and returns its filesystem type
 * (e.g. `'ext4'`, `'btrfs'`, `'virtiofs'`, `'nfs4'`, `'9p'`), or `null` if unavailable.
 */
export function detectFilesystemTypeForPath(targetPath: string, options?: DetectFilesystemOptions): string | null {
  const effectivePlatform = options?.platform ?? process.platform;
  let content = options?.mountInfoContent;
  if (content === undefined) {
    if (effectivePlatform !== 'linux') return null;
    try {
      content = readFileSync('/proc/self/mountinfo', 'utf8');
    } catch {
      return null;
    }
  }
  const entries = parseProcMountInfo(content);
  if (entries.length === 0) return null;

  const resolvedPath = options?.skipRealpath
    ? normalizePosixMountPath(resolve(targetPath))
    : resolveDeepestExistingPath(targetPath);

  let bestMountLen = -1;
  let bestFsType: string | null = null;
  for (const entry of entries) {
    const mp = entry.mountPoint;
    const matches =
      mp === '/'
      || resolvedPath === mp
      || resolvedPath.startsWith(`${mp}/`);
    if (matches && mp.length >= bestMountLen) {
      bestMountLen = mp.length;
      bestFsType = entry.fsType;
    }
  }
  return bestFsType;
}

/**
 * `copying`: it is starting, and keeps a copy of the data from before an update first. `waiting`: it is starting, and goes on
 * as soon as something outside of GoodVibes lets it, such as a keychain that is locked.
 */
const SERVICE_STATES = ['starting', 'copying', 'waiting', 'running', 'ending'] as const;
export type ServiceState = (typeof SERVICE_STATES)[number];

/**
 * Single-writer process guard for a GoodVibes v4 state directory (`~/.goodvibes/v4/`).
 *
 * Uses a kernel-released SQLite `BEGIN IMMEDIATE` byte-range lock on
 * `<dataDir>/owner.writer.sqlite` so the OS automatically releases the claim on
 * process exit or SIGKILL (zero stale-PID guesswork). An advisory `owner.json`
 * beside it records `{ pid, claimedAt }` so refusals name the live holder, and for a
 * service how far it is.
 */
export interface HomeOwnerClaim {
  readonly pid: number;
  readonly claimedAt: number;
  /** How far the service is that holds it. A command that works on the data, or a service older than this, says nothing. */
  readonly service?: ServiceState | undefined;
  /** For `waiting`: for what, as a sentence. */
  readonly why?: string | undefined;
  /** For `waiting`, when that may never come: how the person can go on without it. */
  readonly wayOut?: WayOut | undefined;
}

/** `without-secrets`: the service starts without the stored passwords and API keys, which it can't open. */
export type WayOut = 'without-secrets';

/** All of it for someone at a terminal, with the command that goes on without what is waited for. */
export function whyItWaits(dataDir: string, { why, wayOut }: Pick<HomeOwnerClaim, 'why' | 'wayOut'>): string | undefined {
  return why !== undefined && wayOut === 'without-secrets' ? `${why} To start without them: ${asTyped('goodvibes secrets reset', dataDir)}` : why;
}

export interface HeldHomeLock {
  readonly lockPath: string;
  readonly claimPath: string;
  noteService(state: ServiceState, why?: string, wayOut?: WayOut): void;
  release(): void;
}

export class HomeLockBusyError extends Error {
  readonly code = 'HOME_LOCK_BUSY';
  constructor(
    readonly dataDir: string,
    readonly holderPid: number,
    readonly claimedAt: number,
  ) {
    super(`GoodVibes already runs with the data in ${dataDir}${holderPid > 0 ? ` (process ${holderPid})` : ''}. To end it: ${stopCommand(dataDir)}`);
    this.name = 'HomeLockBusyError';
  }
}

interface ActiveLocalClaim {
  readonly db: Database;
  readonly claimPath: string;
  readonly claimedAt: number;
  count: number;
}

const heldByLockPath = new Map<string, ActiveLocalClaim>();

function readAdvisoryClaim(claimPath: string): HomeOwnerClaim | null {
  try {
    const raw = readFileSync(claimPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<HomeOwnerClaim>;
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      const service = SERVICE_STATES.find((state) => state === parsed.service);
      return {
        pid: parsed.pid,
        claimedAt: typeof parsed.claimedAt === 'number' && Number.isFinite(parsed.claimedAt) ? parsed.claimedAt : 0,
        ...(service ? { service } : {}),
        ...(typeof parsed.why === 'string' ? { why: parsed.why } : {}),
        ...(parsed.wayOut === 'without-secrets' ? { wayOut: parsed.wayOut } : {}),
      };
    }
  } catch {
    // Advisory file may not exist yet or be unreadable
  }
  return null;
}

export class HomeLockUnavailableError extends Error {
  readonly code = 'HOME_LOCK_UNAVAILABLE';
  constructor(readonly dataDir: string, readonly detail: string, message = `GoodVibes can't use its data folder ${dataDir}: ${detail}`) {
    super(message);
    this.name = 'HomeLockUnavailableError';
  }
}

function unavailable(dataDir: string, err: unknown, step = ''): HomeLockUnavailableError {
  const detail = isDiskFull(err)
    ? whyDiskFull(err, dataDir)
    : isRefused(err)
      ? 'it may not write there. Look who owns it and what its permissions are, or choose another place with GOODVIBES_HOME.'
      : `${step}${err instanceof Error ? err.message : String(err)}`;
  return new HomeLockUnavailableError(dataDir, detail);
}

export interface AcquireHomeLockOptions {
  /** Restart-handover grace retry window in ms via SQLite busy_timeout (default 500ms; pass 0 for immediate fail). */
  readonly retryMs?: number | undefined;
  /** A service takes it, which is starting now. */
  readonly forService?: boolean | undefined;
  /**
   * A service takes it that can't start yet: for what it waits, as a sentence. It also has the folder when that can't be
   * written down there.
   */
  readonly waitsFor?: string | undefined;
}

function isSqliteBusyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
  const msg = err instanceof Error ? err.message : String(err);
  return (
    code.startsWith('SQLITE_BUSY')
    || code.startsWith('SQLITE_LOCKED')
    || /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(msg)
  );
}

/** What the last one that took a home folder has said of itself. Only `homeHolder` says whether it still has it. */
export const claimIn = (dataDir: string): HomeOwnerClaim | null => readAdvisoryClaim(join(resolve(dataDir), 'owner.json'));

/** Only a service that waits for room on the disk has the folder without being able to say so. */
function unwrittenClaim(dataDir: string, lockPath: string): HomeOwnerClaim {
  const claim = { pid: lockHolder(lockPath) ?? 0, claimedAt: 0 };
  const noRoom = whyNoRoom(dataDir);
  return noRoom === undefined ? claim : { ...claim, service: 'waiting', why: waitsForRoom(noRoom) };
}

function isTaken(lockPath: string): boolean {
  let db: Database | undefined;
  try {
    db = new Database(lockPath, { readwrite: true });
    db.exec('PRAGMA busy_timeout = 0;');
    // By itself: of several statements in one string, Bun only reports the error of the last.
    db.exec('BEGIN IMMEDIATE;');
    return false;
  } catch (err) {
    // For anything else, whoever claims it says what is wrong.
    return isSqliteBusyError(err);
  } finally {
    db?.close();
  }
}

/** Whoever takes the folder says what it is right afterwards, which a busy disk holds up for a moment. */
const SAYS_SO_WITHIN_MS = 1_000;

/** What has a home folder now: a service, also one that is only starting, or a command that works on its data. Null when nothing has it. */
export function homeHolder(dataDir: string): HomeOwnerClaim | null {
  const lockPath = join(resolve(dataDir), 'owner.writer.sqlite');
  if (!existsSync(lockPath)) return null;
  const until = performance.now() + SAYS_SO_WITHIN_MS;
  while (isTaken(lockPath)) {
    const claim = claimIn(dataDir) ?? unwrittenClaim(resolve(dataDir), lockPath);
    if (claim.claimedAt > 0 || claim.service !== undefined || performance.now() > until) return claim;
    Bun.sleepSync(5);
  }
  return null;
}

function writeAdvisoryClaimAtomic(claimPath: string, claim: HomeOwnerClaim): void {
  writeFileAtomic(claimPath, `${JSON.stringify(claim, null, 2)}\n`, { mode: 0o600, ensurePrivateParent: true });
}

function ensurePrivateLockFile(lockPath: string): void {
  try {
    const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600);
    closeSync(fd);
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
    if (code !== 'EEXIST') throw err;
    const lst = lstatSync(lockPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(`Refused lock file "${lockPath}": must be a regular file, not a symlink`);
    }
  }
  try { chmodSync(lockPath, 0o600); } catch { /* ignore */ }
}

/**
 * Claim exclusive single-writer ownership of `dataDir`.
 * Re-entrant within the same process (ref-counted by canonical realpath); refuses with `HomeLockBusyError`
 * when another live process owns the kernel lock, or `HomeLockUnavailableError` on
 * filesystem/permission/corruption failures.
 */
export function acquireHomeSingleWriterLock(dataDir: string, options?: AcquireHomeLockOptions): HeldHomeLock {
  const resolvedDir = resolve(dataDir);
  const custodyRefusal = verifyHomeCustody(resolvedDir);
  if (custodyRefusal) {
    throw new HomeLockUnavailableError(resolvedDir, custodyRefusal, custodyRefusal);
  }
  try {
    ensurePrivateDir(resolvedDir);
  } catch (err) {
    throw unavailable(resolvedDir, err);
  }
  const postCreateCustodyRefusal = verifyHomeCustody(resolvedDir);
  if (postCreateCustodyRefusal) {
    throw new HomeLockUnavailableError(resolvedDir, postCreateCustodyRefusal, postCreateCustodyRefusal);
  }
  const canonicalDir = (() => {
    try { return realPath(resolvedDir); } catch { return resolvedDir; }
  })();
  const lockPath = join(canonicalDir, 'owner.writer.sqlite');
  const claimPath = join(canonicalDir, 'owner.json');

  const existing = heldByLockPath.get(lockPath);
  if (existing) {
    existing.count += 1;
    return holdOf(lockPath, existing);
  }

  const retryMs = Math.max(0, Math.min(5_000, Math.floor(options?.retryMs ?? 500)));
  let db: Database;
  try {
    ensurePrivateLockFile(lockPath);
    db = new Database(lockPath);
  } catch (err) {
    throw unavailable(resolvedDir, err);
  }

  try {
    db.exec(`PRAGMA busy_timeout = ${retryMs};`);
    db.exec('PRAGMA journal_mode = MEMORY;');
    db.exec('BEGIN IMMEDIATE;');
  } catch (err) {
    try { db.close(); } catch { /* ignore */ }
    if (isSqliteBusyError(err)) {
      const holder = readAdvisoryClaim(claimPath);
      throw new HomeLockBusyError(resolvedDir, holder?.pid ?? 0, holder?.claimedAt ?? 0);
    }
    throw unavailable(resolvedDir, err);
  }

  let step = 'write owner claim';
  const claimedAt = Date.now();
  try {
    if (options?.waitsFor === undefined) {
      writeAdvisoryClaimAtomic(claimPath, { pid: process.pid, claimedAt, ...(options?.forService ? { service: 'starting' } : {}) });
      step = 'finish the backup import that was cut off';
      finishHomeReplacement(canonicalDir);
    } else {
      try {
        writeAdvisoryClaimAtomic(claimPath, { pid: process.pid, claimedAt, service: 'waiting', why: options.waitsFor });
      } catch {
        // It would name a process that has ended.
        rmSync(claimPath, { force: true });
      }
    }
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
    try { db.close(); } catch { /* ignore */ }
    throw unavailable(resolvedDir, err, `Failed to ${step}: `);
  }

  const record: ActiveLocalClaim = { db, claimPath, claimedAt, count: 1 };
  heldByLockPath.set(lockPath, record);
  return holdOf(lockPath, record);
}

function holdOf(lockPath: string, record: ActiveLocalClaim): HeldHomeLock {
  let released = false;
  return {
    lockPath,
    claimPath: record.claimPath,
    noteService(service, why, wayOut) {
      if (!released) writeAdvisoryClaimAtomic(record.claimPath, { pid: process.pid, claimedAt: record.claimedAt, service, why, wayOut });
    },
    release() {
      if (released) return;
      released = true;
      releaseLocalClaim(lockPath, record);
    },
  };
}

function releaseLocalClaim(lockPath: string, record: ActiveLocalClaim): void {
  if (heldByLockPath.get(lockPath) !== record) return;
  record.count -= 1;
  if (record.count > 0) return;
  heldByLockPath.delete(lockPath);
  try { rmSync(record.claimPath, { force: true }); } catch { /* ignore */ }
  try { record.db.exec('ROLLBACK;'); } catch { /* ignore */ }
  try { record.db.close(); } catch { /* ignore */ }
}
