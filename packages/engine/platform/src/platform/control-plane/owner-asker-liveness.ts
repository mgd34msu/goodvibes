/**
 * Whether the session or agent that left the owner a question is running right
 * now, in any process on this machine.
 *
 * The fact is a kernel-released lock (utils/process-lock.ts): while an asker
 * waits on a question, the process running it holds one lock file named after
 * the asker, beside the owner inbox store. Any process reads "running" by
 * trying that lock once without waiting: held means running. A process that
 * exits, however it exits, has its lock released by the kernel, so nothing a
 * crash leaves can read as running, and no process id or age is compared.
 *
 * The file exists only while that asker has an open question (or is running
 * and waiting on an answer). A clean release removes it. After a crash, the
 * first process that closes one of the asker's questions (answers or
 * withdraws it, records the answer taken or not deliverable, settles a
 * deleted or ended session), or reads the asker while none of its questions
 * is open any more, takes the lock without waiting and, only when it gets it
 * and the asker has no open question, removes the file while still holding
 * the lock. A process taking the lock at that moment either holds it (so the
 * file is left) or has not opened it yet (and creates a fresh one). The
 * directory itself is left in place: removing it could race a process that
 * has created it and is about to create its file.
 *
 * Cost: holding is one lock taken when an asker starts waiting on a question
 * and given up when it stops; reading or settling is one `stat`, and when the
 * file exists one lock attempt (a SQLite write reservation and rollback, no
 * write) plus, when the asker may be idle, one indexed read of its questions.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  ProcessLockBusyError,
  acquireProcessLock,
  holdProcessLock,
  withProcessLockSync,
  type HeldProcessLock,
} from '../utils/process-lock.js';
import { logger } from '../utils/logger.js';
import { canonicalFilePath } from '../utils/canonical-path.js';

export type OwnerAskerKind = 'session' | 'agent';

/**
 * The one identity of a session asker: its saved file when it has one (a
 * terminal session: the file names the app, the project store and the id, so
 * namesakes in another app or project are other sessions), otherwise its id (a
 * hosted session, a channel's). The file is taken in canonical form
 * (utils/canonical-path.ts), so a recorded spelling through a symlink or a
 * relative part is the same identity. Locks, delivery and settling key by it.
 */
export function sessionAskerKey(asker: { readonly session: string; readonly sessionFile?: string | undefined }): string {
  return asker.sessionFile !== undefined ? canonicalFilePath(asker.sessionFile) : asker.session;
}

/** The lock file that says asker `id` of `kind` is running, beside the store at `storePath`. */
export function askerLivenessPath(storePath: string, kind: OwnerAskerKind, id: string): string {
  // Hashed: an id is never used as a file name, whatever characters it holds.
  const digest = createHash('sha256').update(id).digest('hex').slice(0, 32);
  return join(dirname(storePath), 'owner-askers', `${kind}-${digest}.writer.sqlite`);
}

/** True while some process (this one included) holds the asker's lock. Never creates the file. */
export function isAskerRunning(path: string): boolean {
  return settleAskerLock(path);
}

/**
 * True while some process holds the asker's lock. Otherwise, when `idle()`
 * says the asker has no open question, the file is removed while this process
 * holds the lock, so nothing is left behind by an asker that crashed. Never
 * creates the file and never waits.
 */
export function settleAskerLock(path: string, idle?: () => boolean): boolean {
  if (!existsSync(path)) return false;
  try {
    withProcessLockSync(path, () => { if (idle?.()) removeFile(path); }, { waitMs: 0 });
    return false;
  } catch (error) {
    if (error instanceof ProcessLockBusyError) return true;
    logger.debug('[owner-inbox] an asker lock could not be read; the asker reads as not running', { path, error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

interface Holding {
  count: number;
  lock: HeldProcessLock | null;
  /** Settles once the current attempt to take the lock ended: true when this process holds it. */
  taken: Promise<boolean>;
  /** The last attempt ended without the lock (another process held it). */
  missed: boolean;
}

const holdings = new Map<string, Holding>();

/** A reader's one-shot attempt can overlap the holder's start; the holder waits this long for it. */
const HOLD_WAIT_MS = 1_000;

function removeFile(path: string): void {
  try { unlinkSync(path); } catch { /* already gone */ }
}

function giveUp(path: string, lock: HeldProcessLock): void {
  // Removed while still held, so no reader can find an unheld file of a run that ended cleanly.
  removeFile(path);
  lock.release();
}

/**
 * Take the asker's lock, waiting briefly for a reader's one-shot attempt. A
 * process that removed the file while this one was opening it leaves this one
 * holding a file nobody can find; then it is taken again on a fresh file.
 */
async function takeAskerLock(path: string): Promise<HeldProcessLock> {
  for (let attempt = 0; ; attempt += 1) {
    const lock = await acquireProcessLock(path, { waitMs: HOLD_WAIT_MS });
    if (existsSync(path) || attempt >= 2) return lock;
    lock.release();
  }
}

/** Start taking the lock for `holding`; its `taken` settles with the outcome. */
function attemptHold(path: string, holding: Holding): void {
  holding.missed = false;
  holding.taken = takeAskerLock(path).then((lock) => {
    if (holding.count > 0 && holdings.get(path) === holding) { holding.lock = lock; return true; }
    giveUp(path, lock);
    return false;
  }, (error: unknown) => {
    // Another process runs the same asker (the same session open twice); it is the one that reads as running.
    holding.missed = true;
    logger.debug('[owner-inbox] could not mark an asker running', { path, error: error instanceof Error ? error.message : String(error) });
    return false;
  });
}

/** This process's holding of `path`, taking the lock when nothing here holds or is taking it. */
function holdingOf(path: string): Holding {
  let holding = holdings.get(path);
  if (!holding) {
    holding = { count: 0, lock: null, taken: Promise.resolve(false), missed: false };
    holdings.set(path, holding);
    attemptHold(path, holding);
  } else if (holding.missed && holding.lock === null) {
    // The holder that kept it then may have exited; try again.
    attemptHold(path, holding);
  }
  return holding;
}

/**
 * Mark the asker at `path` running in this process until the returned function
 * is called. Holders in one process share the lock; the last one to stop gives
 * it up and removes the file.
 */
export function holdAskerRunning(path: string): () => void {
  return releaseOf(path, holdingOf(path));
}

/**
 * Mark the asker at `path` running here only if no other process does: resolves
 * with the release once this process holds the lock, or with null when another
 * process holds it (after a wait of at most a second, which covers a reader's
 * one-shot attempt). For a caller that must not go on while another process has
 * the asker (a run resuming a session someone else is writing).
 */
export async function claimAskerRunning(path: string): Promise<(() => void) | null> {
  const holding = holdingOf(path);
  const release = releaseOf(path, holding);
  if (await holding.taken && holding.lock) return release;
  release();
  return null;
}

/**
 * For a holding this process keeps at `path`: when its last attempt found
 * another process holding the lock, try again (that process may have exited);
 * resolves true once this process holds the lock. False when nothing here
 * holds `path`, or another process still does (after at most a second).
 */
export async function retakeAskerHold(path: string): Promise<boolean> {
  const holding = holdings.get(path);
  if (!holding || holding.count === 0) return false;
  if (holding.missed && holding.lock === null) attemptHold(path, holding);
  return await holding.taken && holding.lock !== null;
}

function releaseOf(path: string, holding: Holding): () => void {
  holding.count += 1;
  const held = holding;
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    held.count -= 1;
    if (held.count > 0) return;
    if (holdings.get(path) === held) holdings.delete(path);
    if (held.lock) {
      giveUp(path, held.lock);
      held.lock = null;
    }
  };
}

/**
 * This process as the taker of owner answers (and the applier of owner
 * decisions) for the store at `storePath`: a random token, and a
 * kernel-released lock named after it that this process holds while it runs.
 * A row marked taken by a token whose lock nobody holds was taken by a process
 * that died before the request carrying the answer was accepted, so the answer
 * is handed again. The lock is taken on the first take (one lock file per
 * process, beside the store) and its file is removed when the process exits.
 */
export function processTaker(storePath: string): string {
  let taker = takers.get(storePath);
  if (taker) return taker.token;
  const token = randomBytes(12).toString('hex');
  // A store held in memory is this process's alone: no other process can have taken from it.
  if (storePath === ':memory:') {
    takers.set(storePath, { token, lock: null });
    return token;
  }
  const path = takerLockPath(storePath, token);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = holdProcessLock(path);
  taker = { token, lock };
  takers.set(storePath, taker);
  if (lock) process.once('exit', () => { removeFile(path); });
  return token;
}

/** True when the process that holds `token` for the store at `storePath` is gone (its lock is not held); never for this process. */
export function isTakerGone(storePath: string, token: string): boolean {
  if (takers.get(storePath)?.token === token || storePath === ':memory:') return false;
  const path = takerLockPath(storePath, token);
  // Not held: the taker died. Its file is removed on the way, under the lock.
  return !settleAskerLock(path, () => true);
}

/**
 * True when the process holding a decision claim (`<taker>:<uuid>`, its taker
 * token and the claim's own id) is gone; never for this process's own claims.
 * The taker part names the lock; the whole token names no file.
 */
export function isClaimGone(storePath: string, claimToken: string): boolean {
  const separator = claimToken.indexOf(':');
  return isTakerGone(storePath, separator < 0 ? claimToken : claimToken.slice(0, separator));
}

const takers = new Map<string, { readonly token: string; readonly lock: HeldProcessLock | null }>();

function takerLockPath(storePath: string, token: string): string {
  // The token is hex; it is still never used as a file name as given.
  return join(dirname(storePath), 'owner-askers', `taker-${createHash('sha256').update(token).digest('hex').slice(0, 32)}.writer.sqlite`);
}
