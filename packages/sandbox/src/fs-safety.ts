import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  renameSync,
  rmSync,
  type Stats,
} from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { FolderByPath, removeDeep, writeWholeIn } from './folder-handle.ts';
import { doAtOnce, doInSteps } from './cooperative-scheduling.ts';
import { realPath } from './paths.ts';
import { folderListeners, unfinishedName } from './partial-files.ts';

/** Best-effort directory fsync so atomic renames survive power loss. */
export function syncDirectoryBestEffort(dirPath: string): void {
  try {
    const fd = openSync(dirPath, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Unsupported on some platforms/filesystems
  }
}

/**
 * Ensure a directory exists with private `0700` permissions (tightening pre-existing directories too).
 * Closes TOCTOU races between `verifyHomeCustody` and creation by pre-checking and post-verifying
 * via `lstatSync` that the directory (and any newly created intermediate directories) is not a
 * symlink, is a directory, is owned by the current UID, and has strictly private (`0700`) mode.
 */
export function ensurePrivateDir(dirPath: string): void {
  const abs = resolve(dirPath);
  const checkUid = process.platform !== 'win32' && typeof process.getuid === 'function' ? process.getuid() : null;

  // Enforce full ancestor & intermediate symlink-hop custody BEFORE creating or tightening any directory.
  const preCustodyRefusal = verifyHomeCustody(dirPath);
  if (preCustodyRefusal !== null) {
    throw new Error(preCustodyRefusal);
  }

  // Record which directories in the ancestor chain did not yet exist so we verify every newly created level too.
  const chain = ancestorChain(abs);
  const newlyExpected: string[] = [];
  for (const dir of chain) {
    let st: Stats | undefined;
    try {
      st = lstatSync(dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        newlyExpected.push(dir);
        continue;
      }
      throw err;
    }
    if (dir === abs) {
      if (st.isSymbolicLink()) {
        throw new Error(`Refused private directory "${abs}": path must not be a symlink`);
      }
      if (!st.isDirectory()) {
        throw new Error(`Refused private directory "${abs}": path exists and is not a directory`);
      }
      if (checkUid !== null && st.uid !== checkUid) {
        throw new Error(`Refused private directory "${abs}": owned by UID ${st.uid}, expected current UID ${checkUid}`);
      }
    }
  }

  const tightenPrivateDir = (target: string): void => {
    if (process.platform !== 'win32' && constants.O_NOFOLLOW !== undefined && constants.O_DIRECTORY !== undefined) {
      const fd = openSync(target, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        fchmodSync(fd, 0o700);
      } finally {
        closeSync(fd);
      }
      return;
    }
    chmodSync(target, 0o700);
  };

  const verifyPrivateLevel = (target: string): void => {
    const st = lstatSync(target);
    if (st.isSymbolicLink()) {
      throw new Error(`Refused private directory "${target}": path must not be a symlink`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Refused private directory "${target}": path exists and is not a directory`);
    }
    if (checkUid !== null) {
      if (st.uid !== checkUid) {
        throw new Error(`Refused private directory "${target}": owned by UID ${st.uid}, expected current UID ${checkUid}`);
      }
      if ((st.mode & 0o077) !== 0) {
        try {
          tightenPrivateDir(target);
        } catch {
          // Re-check below; fail closed if permissions remain exposed
        }
        const after = lstatSync(target);
        if (after.isSymbolicLink() || !after.isDirectory() || after.uid !== checkUid || (after.mode & 0o077) !== 0) {
          throw new Error(`Refused private directory "${target}": permissions are not private (expected 0700)`);
        }
      }
    } else {
      try {
        chmodSync(target, 0o700);
      } catch {
        // Ignore on filesystems without POSIX chmod
      }
    }
  };

  // Create newly expected levels shallow-to-deep with non-recursive mkdirSync and immediately
  // verify each level via lstatSync so a raced intermediate symlink under a shared sticky
  // directory cannot cause subdirectories to be created inside an attacker-chosen target.
  for (const level of newlyExpected) {
    try {
      mkdirSync(level, { mode: 0o700 });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') {
        throw err;
      }
    }
    verifyPrivateLevel(level);
  }
  if (!newlyExpected.includes(abs)) {
    verifyPrivateLevel(abs);
  }

  const postCustodyRefusal = verifyHomeCustody(dirPath);
  if (postCustodyRefusal !== null) {
    throw new Error(postCustodyRefusal);
  }
}

/**
 * Read a regular file without following a final symlink (`O_NOFOLLOW` on POSIX, `lstatSync`
 * refusal on Windows), rejecting non-regular files (directories, FIFOs, sockets, devices) and
 * enforcing an optional byte ceiling.
 */
export function readFileNoFollowSync(
  filePath: string,
  options?: { readonly maxBytes?: number | undefined },
): Buffer {
  const maxBytes = options?.maxBytes;
  let fd: number;
  if (process.platform !== 'win32' && constants.O_NOFOLLOW !== undefined) {
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);
    fd = openSync(filePath, flags);
  } else {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink()) {
      const err = new Error(`ELOOP: refused to follow symbolic link "${filePath}"`) as NodeJS.ErrnoException;
      err.code = 'ELOOP';
      throw err;
    }
    if (!lst.isFile()) {
      throw new Error(`Refused to read non-regular file "${filePath}"`);
    }
    fd = openSync(filePath, 'r');
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refused to read non-regular file "${filePath}"`);
    }
    if (maxBytes !== undefined && st.size > maxBytes) {
      throw new Error(`File "${filePath}" exceeds maximum allowed size of ${maxBytes} bytes`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = 65_536;
    for (;;) {
      const buf = Buffer.allocUnsafe(chunkSize);
      const n = readSync(fd, buf, 0, chunkSize, null);
      if (n <= 0) break;
      total += n;
      if (maxBytes !== undefined && total > maxBytes) {
        throw new Error(`File "${filePath}" exceeds maximum allowed size of ${maxBytes} bytes`);
      }
      chunks.push(n === chunkSize ? buf : buf.subarray(0, n));
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

/** Read a UTF-8 regular file without following a final symlink. */
export function readTextFileNoFollowSync(
  filePath: string,
  options?: { readonly maxBytes?: number | undefined },
): string {
  return readFileNoFollowSync(filePath, options).toString('utf8');
}

/** Linux: a handle on a file's place only, not on its contents. Node has no name for it. */
const O_PATH = 0o10000000;

/**
 * Best-effort tighten a private state file (e.g. SQLite DB, WAL, SHM, token file) to `0600` without following symlinks.
 * The file itself is never opened: closing a handle on a database would drop the locks SQLite holds on it in this
 * process (see `isGoodVibesDatabaseFile`). Closing an `O_PATH` handle leaves them alone.
 */
export function chmodPrivateFile(filePath: string): void {
  try {
    const st = lstatSync(filePath);
    if (!st.isFile() || (st.mode & 0o7777) === 0o600) return;
  } catch {
    return;
  }
  if (process.platform === 'linux' && constants.O_NOFOLLOW !== undefined) {
    try {
      const fd = openSync(filePath, O_PATH | constants.O_NOFOLLOW);
      try {
        if (fstatSync(fd).isFile()) chmodSync(`/proc/self/fd/${fd}`, 0o600);
      } finally {
        closeSync(fd);
      }
      return;
    } catch {
      // No /proc here
    }
  }
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Ignore on filesystems without POSIX chmod
  }
}

/**
 * Atomically write a file with `0600` (or specified) mode using a unique temp file + write-all loop + `fchmod` + `fsync` + `rename` + dir `fsync`.
 * Prevents half-written JSON reads, POSIX short writes, umask drift, and post-rename symlink-swap chmod races.
 */
export function writeFileAtomic(
  filePath: string,
  content: string | Uint8Array,
  options?: { readonly mode?: number | undefined; readonly ensurePrivateParent?: boolean | undefined },
): void {
  const mode = options?.mode ?? 0o600;
  const dir = dirname(filePath);
  if (options?.ensurePrivateParent !== false) {
    ensurePrivateDir(dir);
  } else {
    mkdirSync(dir, { recursive: true });
  }
  writeWholeIn(new FolderByPath(dir), basename(filePath), typeof content === 'string' ? Buffer.from(content, 'utf8') : content, mode);
}

/**
 * As `writeFileAtomic`, but nobody else waits for the drive, which can take many seconds while it is busy. `place` gets what
 * gives the new file its name, to do that together with something else, or not at all when it no longer fits.
 */
export async function writeFileAside(
  filePath: string,
  content: string | Uint8Array,
  { mode = 0o600, place = (put) => { put(); } }: { readonly mode?: number | undefined; readonly place?: ((put: () => void) => void) | undefined } = {},
): Promise<void> {
  const folder = dirname(filePath);
  for (const hear of folderListeners) hear(folder);
  const unfinished = join(folder, unfinishedName(basename(filePath)));
  try {
    const file = await open(unfinished, 'wx', 0o600);
    try {
      await file.writeFile(content, 'utf8');
      await file.chmod(mode).catch(() => {
        // Ignore on filesystems without POSIX fchmod
      });
      await file.sync();
    } finally {
      await file.close();
    }
    place(() => { renameSync(unfinished, filePath); });
  } finally {
    await rm(unfinished, { force: true });
  }
  try {
    const held = await open(folder, 'r');
    try {
      await held.sync();
    } finally {
      await held.close();
    }
  } catch {
    // Unsupported on some platforms/filesystems
  }
}

/** The first bytes of an open file. With the size it had when it was opened, whoever goes on writing to it can't make this longer. */
export function readStart(fd: number, bytes: number): Buffer {
  const start = Buffer.alloc(bytes);
  let length = 0;
  for (let more = -1; more !== 0 && length < bytes; length += more) more = readSync(fd, start, length, bytes - length, length);
  return start.subarray(0, length);
}

/** How often a deletion begins anew while another program is at work in the folder. */
export const DELETION_ROUNDS = 1000;

/** The first thing in what is left of a folder that has nothing in it. */
function firstLeftIn(path: string): string {
  try {
    const [name] = lstatSync(path).isDirectory() ? readdirSync(path) : [];
    return name === undefined ? path : firstLeftIn(join(path, name));
  } catch {
    return path;
  }
}

const isUnnamed = (err: unknown): boolean => (err as NodeJS.ErrnoException | undefined)?.code === 'EFAULT';

/** Another program has put a file or a link in the place of a folder that was about to be opened. Nothing is deleted through it. */
const isExchanged = (err: unknown): boolean => (err as NodeJS.ErrnoException | undefined)?.code === 'ENOTDIR';

const isLeft = (path: string | Buffer): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

const notDeleted = (path: string | Buffer, cause: unknown): Error => new Error(`"${firstLeftIn(path.toString())}" could not be deleted`, { cause });

/**
 * So many levels down, Bun deletes a folder in one go. For every folder that lies deeper it goes all the way down again, which at
 * some thousand levels takes half a minute.
 */
const LEVELS_AT_ONCE = 16;
const tooDeep = new Bun.Glob(Array.from({ length: LEVELS_AT_ONCE + 1 }, () => '*').join('/'));

/** For Bun's search, which reads all folders that far down, in a small part of the time that it takes to delete them. */
const lookIn = (folder: string) => ({ cwd: folder, dot: true, onlyFiles: false });

const isFolder = (path: string | Buffer): boolean => process.platform !== 'win32' && lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/** The folder itself, as a way into it. */
const ALL: ReadonlySet<string> = new Set(['']);

/** The ways to the folders at the last of these levels, of what was found below them. */
const waysTo = (found: readonly string[]): ReadonlySet<string> => (found.some((way) => way.includes('\ufffd')) ? ALL : new Set(found.map((way) => dirname(way))));

/** Another program has changed something there. What is left has its turn afterwards. */
const isChanged = (err: unknown): boolean => ['ENOENT', 'ENOTDIR', 'ELOOP', 'ENOTEMPTY'].includes((err as NodeJS.ErrnoException | undefined)?.code ?? '');

function* removeEach(path: string | Buffer, ways: ReadonlySet<string>): Generator<void, void> {
  for (const way of ways) {
    try {
      yield* removeDeep(path, way);
    } catch (err) {
      if (!isChanged(err)) throw err;
    }
  }
}

/** Deletes what lies deeper in a folder than Bun goes at once. Another program may move something down there meanwhile. */
function removeDeepOnes(path: string | Buffer): void {
  for (let round = 0; round < DELETION_ROUNDS && isFolder(path); round++) {
    let ways = ALL;
    try {
      ways = waysTo([...tooDeep.scanSync(lookIn(path.toString()))]);
    } catch {
      // Something in there can't be read, or was deleted just now.
    }
    if (ways.size === 0) return;
    doAtOnce(removeEach(path, ways));
  }
}

/** The same, while everything else goes on. */
async function removeDeepOnesInSteps(path: string | Buffer): Promise<void> {
  for (let round = 0; round < DELETION_ROUNDS && isFolder(path); round++) {
    let ways = ALL;
    try {
      ways = waysTo(await Array.fromAsync(tooDeep.scan(lookIn(path.toString()))));
    } catch {
      // As above.
    }
    if (ways.size === 0) return;
    await doInSteps(removeEach(path, ways));
  }
}

/**
 * Deletes a file, or a folder with all that is in it, also while another program deletes or makes something there. If
 * something is left, that is an error.
 *
 * Bun's `rmSync` with `force` ends as if all had gone well when an entry of a folder disappears before its turn, with the
 * rest still there. And what it has no name for is `EFAULT` there, whatever the system has said.
 *
 * A path that is not in UTF-8 comes as its bytes.
 */
export function removeTreeSync(path: string | Buffer): void {
  removeDeepOnes(path);
  let failed: unknown;
  for (let round = 0; round < DELETION_ROUNDS; round++) {
    const failedBefore = failed;
    failed = undefined;
    try {
      rmSync(path, { recursive: true, force: true });
    } catch (err) {
      if (isExchanged(err)) continue;
      if (!isUnnamed(err)) throw err;
      failed = err;
    }
    if (!isLeft(path)) return;
    if (failed && failedBefore) break;
  }
  throw notDeleted(path, failed);
}

/** As `removeTreeSync`, while everything else goes on. */
export async function removeTree(path: string | Buffer): Promise<void> {
  await removeDeepOnesInSteps(path);
  let failed: unknown;
  for (let round = 0; round < DELETION_ROUNDS; round++) {
    const failedBefore = failed;
    failed = undefined;
    try {
      await rm(path, { recursive: true, force: true });
    } catch (err) {
      if (isExchanged(err)) continue;
      if (!isUnnamed(err)) throw err;
      failed = err;
    }
    if (!isLeft(path)) return;
    if (failed && failedBefore) break;
  }
  throw notDeleted(path, failed);
}

export function ancestorChain(targetPath: string, dirnameFn: (p: string) => string = dirname): string[] {
  const folders: string[] = [];
  let at = targetPath;
  for (;;) {
    folders.unshift(at);
    const up = dirnameFn(at);
    if (up === at) break;
    at = up;
  }
  return folders;
}

function systemOwnerUids(): ReadonlySet<number> {
  const owners = new Set<number>([0]);
  try {
    const mapLines = readFileSync('/proc/self/uid_map', 'utf8')
      .trim()
      .split('\n')
      .map((line) => line.trim().split(/\s+/).map(Number));
    const identity = mapLines.length === 1 && mapLines[0]?.[0] === 0 && mapLines[0]?.[1] === 0;
    if (!identity) {
      const overflow = Number(readFileSync('/proc/sys/kernel/overflowuid', 'utf8').trim());
      owners.add(Number.isFinite(overflow) && overflow >= 0 ? overflow : 65534);
    }
  } catch {
    // Non-Linux or no procfs: root (0) only
  }
  return owners;
}

function safeRealpath(targetPath: string): string | undefined {
  try {
    return realPath(targetPath);
  } catch {
    return undefined;
  }
}

function joinRawPath(base: string, tail: string): string {
  if (!tail) return base;
  if (isAbsolute(tail)) return tail;
  if (base.endsWith('/') || (process.platform === 'win32' && base.endsWith('\\'))) {
    return `${base}${tail}`;
  }
  return `${base}${sep}${tail}`;
}

function splitRawSegments(rawAbs: string): { readonly root: string; readonly segments: string[] } {
  if (process.platform === 'win32') {
    const driveMatch = /^([A-Za-z]:[\\/])(.*)$/.exec(rawAbs);
    if (driveMatch?.[1]) {
      return { root: driveMatch[1], segments: (driveMatch[2] ?? '').split(/[\\/]+/).filter(Boolean) };
    }
  }
  const rest = rawAbs.startsWith('/') ? rawAbs.slice(1) : rawAbs;
  return { root: '/', segments: rest.split('/').filter(Boolean) };
}

interface CustodyWalkResult {
  readonly refusal: string | null;
  readonly finalStats?: Stats | undefined;
  readonly finalPath?: string | undefined;
}

/**
 * Walk a raw path component-by-component verifying ownership and non-world-writable custody at
 * EVERY ancestor AND EVERY intermediate symlink hop (`readlinkSync` + `lstatSync`) BEFORE `..`
 * can lexically collapse a symlink or `statSync` can skip intermediate hops.
 */
function walkCustodyRawPath(
  rawPath: string,
  absDisplay: string,
  uid: number,
  systemOwners: ReadonlySet<number>,
  options?: {
    readonly allowLeafSymlink?: boolean | undefined;
    readonly hopsRemaining?: number | undefined;
    readonly activeLinks?: ReadonlySet<string> | undefined;
  },
): CustodyWalkResult {
  const allowLeafSymlink = options?.allowLeafSymlink ?? false;
  const hopsRemaining = options?.hopsRemaining ?? 32;
  const activeLinks = options?.activeLinks ?? new Set<string>();

  const parsed = splitRawSegments(rawPath);
  // Inspect root first
  let current = parsed.root;
  let afterSticky = false;
  let lastStats: Stats | undefined;

  const inspectRoot = (): string | null => {
    let rootSt: Stats;
    try {
      rootSt = lstatSync(current);
    } catch (err) {
      return `GoodVibes keeps no data in "${absDisplay}": cannot inspect ancestor "${current}" (${err instanceof Error ? err.message : String(err)})`;
    }
    const ownerOk = parsed.segments.length === 0 && !allowLeafSymlink
      ? rootSt.uid === uid
      : systemOwners.has(rootSt.uid) || rootSt.uid === uid;
    if (!ownerOk) {
      return `GoodVibes keeps no data in "${absDisplay}": directory "${current}" is owned by UID ${rootSt.uid}, expected current UID ${uid}`;
    }
    if (!rootSt.isDirectory()) {
      return `GoodVibes keeps no data in "${absDisplay}": ancestor "${current}" is not a directory`;
    }
    const othersWrite = (rootSt.mode & 0o022) !== 0;
    const sticky = (rootSt.mode & 0o1000) !== 0;
    if (othersWrite && ((parsed.segments.length === 0 && !allowLeafSymlink) || !sticky)) {
      return `GoodVibes keeps no data in "${absDisplay}": directory "${current}" is group- or world-writable (fix with: chmod go-w "${current}")`;
    }
    afterSticky = othersWrite && sticky;
    lastStats = rootSt;
    return null;
  };

  const rootRefusal = inspectRoot();
  if (rootRefusal !== null) return { refusal: rootRefusal };

  // Filter out empty / `.` segments while preserving `..` in exact traversal order
  const segs = parsed.segments.filter((s) => s !== '' && s !== '.');
  let missingTail = false;

  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i]!;
    const isLast = i === segs.length - 1;

    if (seg === '..') {
      current = dirname(current);
      // Recompute `afterSticky` and `lastStats` for the parent directory we stepped up into
      try {
        const upSt = lstatSync(current);
        lastStats = upSt;
        afterSticky = (upSt.mode & 0o022) !== 0 && (upSt.mode & 0o1000) !== 0;
        missingTail = false;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          lastStats = undefined;
          missingTail = true;
          continue;
        }
        return {
          refusal: `GoodVibes keeps no data in "${absDisplay}": cannot inspect ancestor "${current}" (${err instanceof Error ? err.message : String(err)})`,
        };
      }
      continue;
    }

    const folder = join(current, seg);
    let lstatEntry: Stats;
    try {
      lstatEntry = lstatSync(folder);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        current = folder;
        lastStats = undefined;
        missingTail = true;
        continue; // Not yet created; daemon creates with 0700
      }
      return {
        refusal: `GoodVibes keeps no data in "${absDisplay}": cannot inspect ancestor "${folder}" (${err instanceof Error ? err.message : String(err)})`,
      };
    }

    missingTail = false;
    // Always verify the inode's OWN ownership BEFORE following any symlink so an attacker-owned
    // symlink (e.g. under sticky /tmp pointing to victim's directory) cannot spoof custody.
    const linkOwnerOk = (isLast && !allowLeafSymlink) || afterSticky
      ? lstatEntry.uid === uid
      : systemOwners.has(lstatEntry.uid) || lstatEntry.uid === uid;
    if (!linkOwnerOk) {
      const kind = lstatEntry.isSymbolicLink() ? 'symlink ancestor' : 'directory';
      return {
        refusal: `GoodVibes keeps no data in "${absDisplay}": ${kind} "${folder}" is owned by UID ${lstatEntry.uid}, expected current UID ${uid}`,
      };
    }

    let entry: Stats = lstatEntry;
    let resolvedDir = folder;
    if (lstatEntry.isSymbolicLink()) {
      if (isLast && !allowLeafSymlink) {
        return { refusal: `GoodVibes keeps no data in "${absDisplay}": home directory must not be a symlink` };
      }
      if (hopsRemaining <= 0 || activeLinks.has(folder)) {
        return { refusal: `GoodVibes keeps no data in "${absDisplay}": symlink loop or too many hops at "${folder}"` };
      }
      let linkTarget: string;
      try {
        linkTarget = readlinkSync(folder);
      } catch (err) {
        return {
          refusal: `GoodVibes keeps no data in "${absDisplay}": cannot read symlink "${folder}" (${err instanceof Error ? err.message : String(err)})`,
        };
      }
      const nextRawTarget = isAbsolute(linkTarget)
        ? linkTarget
        : joinRawPath(current, linkTarget);
      const nextActive = new Set(activeLinks);
      nextActive.add(folder);
      const hopRes = walkCustodyRawPath(nextRawTarget, absDisplay, uid, systemOwners, {
        allowLeafSymlink: true,
        hopsRemaining: hopsRemaining - 1,
        activeLinks: nextActive,
      });
      if (hopRes.refusal !== null) {
        return { refusal: hopRes.refusal };
      }
      if (!hopRes.finalStats || !hopRes.finalPath) {
        return { refusal: `GoodVibes keeps no data in "${absDisplay}": ancestor "${folder}" is a dangling symlink` };
      }
      entry = hopRes.finalStats;
      resolvedDir = hopRes.finalPath;
      const targetOwnerOk = afterSticky
        ? entry.uid === uid
        : systemOwners.has(entry.uid) || entry.uid === uid;
      if (!targetOwnerOk) {
        return {
          refusal: `GoodVibes keeps no data in "${absDisplay}": symlink target "${folder}" is owned by UID ${entry.uid}, expected current UID ${uid}`,
        };
      }
    }

    if (!entry.isDirectory()) {
      return { refusal: `GoodVibes keeps no data in "${absDisplay}": ancestor "${folder}" is not a directory` };
    }
    const othersWrite = (entry.mode & 0o022) !== 0;
    const sticky = (entry.mode & 0o1000) !== 0;
    if (othersWrite && ((isLast && !allowLeafSymlink) || !sticky)) {
      return {
        refusal: `GoodVibes keeps no data in "${absDisplay}": directory "${folder}" is group- or world-writable (fix with: chmod go-w "${folder}")`,
      };
    }
    afterSticky = othersWrite && sticky;
    current = resolvedDir;
    lastStats = entry;
  }

  return {
    refusal: null,
    ...(!missingTail && lastStats ? { finalStats: lastStats, finalPath: current } : {}),
  };
}

/**
 * Verify daemon home directory custody before creating or opening state files:
 * - Calls `lstatSync` directly (without `existsSync`) so dangling symlinks are caught and refused.
 * - Refuses if `dataDir` itself is a symlink, non-directory, owned by another UID, or group/world-writable (`0o022`).
 * - On POSIX, walks the raw path component-by-component AND follows every intermediate symlink hop
 *   individually via `readlinkSync` + `lstatSync` (preventing multi-hop intermediate symlink and
 *   `symlink/..` bypasses), requiring root/overflowuid/current-UID ownership (and strictly current UID
 *   immediately below a sticky dir like `/tmp`), and refusing group- or world-writable non-sticky ancestors.
 * Returns `null` when safe, or a human-readable refusal reason.
 */
export function verifyHomeCustody(dataDir: string): string | null {
  const abs = resolve(dataDir);
  const rawAbs = isAbsolute(dataDir) ? dataDir : joinRawPath(process.cwd(), dataDir);
  let homeEntry: Stats | undefined;
  try {
    homeEntry = lstatSync(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return `GoodVibes keeps no data in "${abs}": cannot inspect path (${err instanceof Error ? err.message : String(err)})`;
    }
  }
  if (homeEntry) {
    if (homeEntry.isSymbolicLink()) {
      return `GoodVibes keeps no data in "${abs}": home directory must not be a symlink`;
    }
    if (!homeEntry.isDirectory()) {
      return `GoodVibes keeps no data in "${abs}": path exists and is not a directory`;
    }
  }
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    const uid = process.getuid();
    const systemOwners = systemOwnerUids();
    // Check raw path (preserving symlinks before `..`), lexical abs path, and resolved realpath
    const pathsToCheck = new Set<string>([rawAbs, abs]);
    const directReal = safeRealpath(rawAbs) ?? safeRealpath(abs);
    if (directReal) {
      pathsToCheck.add(directReal);
    } else {
      let cur = dirname(abs);
      const seen = new Set<string>();
      while (!seen.has(cur)) {
        seen.add(cur);
        const rp = safeRealpath(cur);
        if (rp) {
          // Reconstruct the full target path under the resolved ancestor so the existing parent (e.g. /tmp)
          // is evaluated as an ancestor (isLast=false) rather than as the leaf dataDir!
          const tail = relative(cur, abs);
          pathsToCheck.add(tail ? join(rp, tail) : rp);
          break;
        }
        const next = dirname(cur);
        if (next === cur) break;
        cur = next;
      }
    }
    for (const p of pathsToCheck) {
      const res = walkCustodyRawPath(p, abs, uid, systemOwners);
      if (res.refusal !== null) return res.refusal;
    }
  }
  return null;
}
