import { Database } from 'bun:sqlite';
import { chmodSync, closeSync, constants, lstatSync, openSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ensurePrivateDir, verifyHomeCustody, writeFileAtomic } from '@goodvibes/sandbox';

/**
 * Single-writer process guard for a GoodVibes v4 state directory (`~/.goodvibes/next/`),
 * lifted from v3 (`home-single-writer.ts` + `process-lock.ts`).
 *
 * Uses a kernel-released SQLite `BEGIN IMMEDIATE` byte-range lock on
 * `<dataDir>/owner.writer.sqlite` so the OS automatically releases the claim on
 * process exit or SIGKILL (zero stale-PID guesswork). An advisory `owner.json`
 * beside it records `{ pid, claimedAt }` so refusals name the live holder.
 */
export interface HomeOwnerClaim {
  readonly pid: number;
  readonly claimedAt: number;
}

export interface HeldHomeLock {
  readonly lockPath: string;
  readonly claimPath: string;
  release(): void;
}

export class HomeLockBusyError extends Error {
  readonly code = 'HOME_LOCK_BUSY';
  constructor(
    readonly dataDir: string,
    readonly holderPid: number,
    readonly claimedAt: number,
  ) {
    const ownerLine = holderPid > 0
      ? `  owner pid: ${holderPid}${claimedAt > 0 ? ` (claimed ${new Date(claimedAt).toISOString()})` : ''}`
      : '  owner pid: starting in another process';
    super([
      'Refusing to start: this GoodVibes v4 state directory is already owned by a live daemon process.',
      `  home: ${dataDir}`,
      ownerLine,
      'Two processes writing one state directory can corrupt sessions and active turn state.',
      holderPid > 0 ? `Use the running daemon, or stop pid ${holderPid} before starting another.` : 'Stop the other daemon before starting another.',
    ].join('\n'));
    this.name = 'HomeLockBusyError';
  }
}

interface ActiveLocalClaim {
  readonly db: Database;
  readonly claimPath: string;
  count: number;
}

const heldByLockPath = new Map<string, ActiveLocalClaim>();

function readAdvisoryClaim(claimPath: string): HomeOwnerClaim | null {
  try {
    const raw = readFileSync(claimPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<HomeOwnerClaim>;
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return {
        pid: parsed.pid,
        claimedAt: typeof parsed.claimedAt === 'number' && Number.isFinite(parsed.claimedAt) ? parsed.claimedAt : 0,
      };
    }
  } catch {
    // Advisory file may not exist yet or be unreadable
  }
  return null;
}

export class HomeLockUnavailableError extends Error {
  readonly code = 'HOME_LOCK_UNAVAILABLE';
  constructor(readonly dataDir: string, readonly detail: string) {
    super(`Unable to acquire GoodVibes v4 single-writer home lock in "${dataDir}": ${detail}`);
    this.name = 'HomeLockUnavailableError';
  }
}

export interface AcquireHomeLockOptions {
  /** Restart-handover grace retry window in ms via SQLite busy_timeout (default 500ms; pass 0 for immediate fail). */
  readonly retryMs?: number | undefined;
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
    throw new HomeLockUnavailableError(resolvedDir, custodyRefusal);
  }
  try {
    ensurePrivateDir(resolvedDir);
  } catch (err) {
    throw new HomeLockUnavailableError(resolvedDir, err instanceof Error ? err.message : String(err));
  }
  const canonicalDir = (() => {
    try { return realpathSync(resolvedDir); } catch { return resolvedDir; }
  })();
  const lockPath = join(canonicalDir, 'owner.writer.sqlite');
  const claimPath = join(canonicalDir, 'owner.json');

  const existing = heldByLockPath.get(lockPath);
  if (existing) {
    existing.count += 1;
    let released = false;
    return {
      lockPath,
      claimPath,
      release() {
        if (released) return;
        released = true;
        releaseLocalClaim(lockPath, existing);
      },
    };
  }

  const retryMs = Math.max(0, Math.min(5_000, Math.floor(options?.retryMs ?? 500)));
  let db: Database;
  try {
    ensurePrivateLockFile(lockPath);
    db = new Database(lockPath);
  } catch (err) {
    throw new HomeLockUnavailableError(resolvedDir, err instanceof Error ? err.message : String(err));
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
    throw new HomeLockUnavailableError(resolvedDir, err instanceof Error ? err.message : String(err));
  }

  try {
    writeAdvisoryClaimAtomic(claimPath, { pid: process.pid, claimedAt: Date.now() });
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
    try { db.close(); } catch { /* ignore */ }
    throw new HomeLockUnavailableError(resolvedDir, `Failed to write owner claim: ${err instanceof Error ? err.message : String(err)}`);
  }

  const record: ActiveLocalClaim = { db, claimPath, count: 1 };
  heldByLockPath.set(lockPath, record);
  let released = false;
  return {
    lockPath,
    claimPath,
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
