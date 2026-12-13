import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

/** Write all bytes of `buf` to file descriptor `fd`, looping to prevent POSIX short-write truncation. */
export function writeAllSync(fd: number, buf: Uint8Array): void {
  let offset = 0;
  while (offset < buf.byteLength) {
    const written = writeSync(fd, buf, offset, buf.byteLength - offset);
    if (written <= 0) {
      throw new Error(`Short write to fd ${fd}: wrote ${offset}/${buf.byteLength} bytes`);
    }
    offset += written;
  }
}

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

/** Ensure a directory exists with private `0700` permissions (tightening pre-existing directories too). */
export function ensurePrivateDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dirPath, 0o700);
  } catch {
    // Ignore on filesystems without POSIX chmod
  }
}

/** Best-effort tighten a private state file (e.g. SQLite DB, WAL, SHM, token file) to `0600`. */
export function chmodPrivateFile(filePath: string): void {
  if (!existsSync(filePath)) return;
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Ignore on filesystems without POSIX chmod
  }
}

/**
 * Atomically write a file with `0600` (or specified) mode using a unique temp file + write-all loop + `fsync` + `rename` + dir `fsync`.
 * Prevents half-written JSON reads, POSIX short writes, and tightens permissions on existing files.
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
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    const fd = openSync(tmpPath, 'wx', mode);
    try {
      writeAllSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, filePath);
    try {
      chmodSync(filePath, mode);
    } catch {
      // Ignore on filesystems without POSIX chmod
    }
    syncDirectoryBestEffort(dir);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

function ancestorChain(targetPath: string): string[] {
  const folders: string[] = [];
  let at = targetPath;
  for (;;) {
    folders.unshift(at);
    const up = dirname(at);
    if (up === at) break;
    at = up;
  }
  return folders.length > 0 && folders[0] !== sep ? [sep, ...folders] : folders;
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
    return realpathSync(targetPath);
  } catch {
    return undefined;
  }
}

function walkCustodyChain(targetPath: string, absDisplay: string, uid: number, systemOwners: ReadonlySet<number>): string | null {
  const folders = ancestorChain(targetPath);
  let afterSticky = false;
  for (let i = 0; i < folders.length; i += 1) {
    const folder = folders[i]!;
    let entry: Stats;
    try {
      entry = statSync(folder);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        // Check lstatSync so a dangling symlink at an ancestor segment is refused rather than skipped
        try {
          const lst = lstatSync(folder);
          if (lst.isSymbolicLink()) {
            return `Refused daemon home "${absDisplay}": ancestor "${folder}" is a dangling symlink`;
          }
        } catch (lstatErr) {
          if ((lstatErr as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            return `Refused daemon home "${absDisplay}": cannot inspect ancestor "${folder}" (${lstatErr instanceof Error ? lstatErr.message : String(lstatErr)})`;
          }
        }
        continue; // Not yet created; daemon creates with 0700
      }
      return `Refused daemon home "${absDisplay}": cannot inspect ancestor "${folder}" (${err instanceof Error ? err.message : String(err)})`;
    }
    const isLast = i === folders.length - 1;
    const ownerOk = isLast || afterSticky
      ? entry.uid === uid
      : systemOwners.has(entry.uid) || entry.uid === uid;
    if (!ownerOk) {
      return `Refused daemon home "${absDisplay}": directory "${folder}" is owned by UID ${entry.uid}, expected current UID ${uid}`;
    }
    const othersWrite = (entry.mode & 0o022) !== 0;
    const sticky = (entry.mode & 0o1000) !== 0;
    if (othersWrite && (isLast || !sticky)) {
      return `Refused daemon home "${absDisplay}": directory "${folder}" is group- or world-writable (fix with: chmod go-w "${folder}")`;
    }
    afterSticky = othersWrite && sticky;
  }
  return null;
}

/**
 * Verify daemon home directory custody before creating or opening state files (parity with `main:daemon-home-custody.ts`):
 * - Calls `lstatSync` directly (without `existsSync`) so dangling symlinks are caught and refused.
 * - Refuses if `dataDir` itself is a symlink, non-directory, owned by another UID, or group/world-writable (`0o022`).
 * - On POSIX, walks BOTH the lexical chain and resolved `realpathSync` chains of existing ancestors,
 *   requiring root/overflowuid/current-UID ownership (and strictly current UID immediately below a sticky dir like `/tmp`),
 *   and refusing group- or world-writable non-sticky ancestors.
 * Returns `null` when safe, or a human-readable refusal reason.
 */
export function verifyHomeCustody(dataDir: string): string | null {
  const abs = resolve(dataDir);
  let homeEntry: Stats | undefined;
  try {
    homeEntry = lstatSync(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return `Refused daemon home "${abs}": cannot inspect path (${err instanceof Error ? err.message : String(err)})`;
    }
  }
  if (homeEntry) {
    if (homeEntry.isSymbolicLink()) {
      return `Refused daemon home "${abs}": home directory must not be a symlink`;
    }
    if (!homeEntry.isDirectory()) {
      return `Refused daemon home "${abs}": path exists and is not a directory`;
    }
  }
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    const uid = process.getuid();
    const systemOwners = systemOwnerUids();
    // Collect lexical path + realpath of abs (or deepest existing ancestor) so symlinked ancestors are walked too
    const pathsToCheck = new Set<string>([abs]);
    const directReal = safeRealpath(abs);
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
      const refusal = walkCustodyChain(p, abs, uid, systemOwners);
      if (refusal !== null) return refusal;
    }
  }
  return null;
}
