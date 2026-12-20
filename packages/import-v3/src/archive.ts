import { lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { redactLocalText } from '@goodvibes/redaction';
import { FORBIDDEN_SYSTEM_PREFIXES, FORBIDDEN_SYSTEM_ROOTS } from '@goodvibes/sandbox';
import {
  collectActiveV4DataDirs,
  isInsideGoodVibesVersionedDir,
  isPathEqualOrInside,
  isSensitiveHomeSubpath,
  RESERVED_VERSION_DIR_RE,
  resolvePathVariants,
  safeErrorSummary,
  V4_DATA_DIR_MARKER_FILES,
} from './importers/shared.ts';

export interface ArchiveV3Result {
  readonly rootDir: string;
  readonly targetDir: string;
  readonly archivedEntries: readonly string[];
  readonly skippedEntries: readonly string[];
  readonly warnings?: readonly string[] | undefined;
}

export interface ArchiveV3Options {
  /** Active v4 daemon dataDir; archiving this path or any descendant of it is strictly refused. */
  readonly activeDataDir?: string | undefined;
}

const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;

const GOODVIBES_ARCHIVE_MARKER_ENTRIES = new Set([
  'settings.json',
  'config.json',
  'shared',
  'daemon',
  'tui',
  'agent',
  'companion-chat',
  'skills',
  'templates',
  'bookmarks',
  'projects.json',
  'workspaces.json',
  'permission-rules.json',
  'owner-profile.md',
  'secrets.enc',
  'v3',
  'v4',
  'next',
]);

function containsV4DataDirMarker(dirPath: string, maxDepth = 3): boolean {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(dirPath);
  } catch {
    return false;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  let names: string[];
  try {
    names = readdirSync(dirPath);
  } catch {
    return false;
  }
  for (const name of names) {
    if (V4_DATA_DIR_MARKER_FILES.has(name.toLowerCase())) {
      return true;
    }
  }
  if (maxDepth <= 0) return false;
  for (const name of names) {
    if (containsV4DataDirMarker(join(dirPath, name), maxDepth - 1)) {
      return true;
    }
  }
  return false;
}

function pathExistsNoFollow(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function assertSafeArchiveRoot(candidateRoot: string, activeDataDirs: readonly string[] = []): void {
  if (!candidateRoot || candidateRoot.includes('\0')) {
    throw new Error(`Refused to archive legacy v3 state from invalid path "${candidateRoot}"`);
  }
  const norm = candidateRoot.length > 1 ? candidateRoot.replace(/\/+$/, '') : candidateRoot;
  if (
    FORBIDDEN_SYSTEM_ROOTS.has(norm)
    || FORBIDDEN_SYSTEM_PREFIXES.some((prefix) => norm.startsWith(prefix))
  ) {
    throw new Error(`Refused to archive legacy v3 state from system path "${candidateRoot}"`);
  }
  const homeResolved = resolve(homedir());
  let homeReal = homeResolved;
  try { homeReal = realpathSync(homeResolved); } catch { /* ignore */ }
  const tmpResolved = resolve(tmpdir());
  let tmpReal = tmpResolved;
  try { tmpReal = realpathSync(tmpResolved); } catch { /* ignore */ }
  if (norm === homeResolved || norm === homeReal || norm === tmpResolved || norm === tmpReal) {
    throw new Error(`Refused to archive legacy v3 state from top-level directory "${candidateRoot}"`);
  }
  if (isSensitiveHomeSubpath(norm)) {
    throw new Error(`Refused to archive legacy v3 state from sensitive user directory "${candidateRoot}"`);
  }
  const gvVer = isInsideGoodVibesVersionedDir(norm);
  if (gvVer.inside && !gvVer.isExactV3) {
    throw new Error(`Refused to archive legacy v3 state inside versioned GoodVibes directory "${candidateRoot}"`);
  }
  for (const activeDataDir of activeDataDirs) {
    if (!activeDataDir.trim()) continue;
    const activeCandidates = resolvePathVariants(activeDataDir);
    for (const activeCand of activeCandidates) {
      if (isPathEqualOrInside(activeCand, norm)) {
        throw new Error(`Refused to archive legacy v3 state from active v4 data directory "${candidateRoot}"`);
      }
    }
  }
}

function looksLikeGoodVibesArchiveRoot(realRoot: string, entries: readonly string[]): boolean {
  const baseLower = basename(realRoot).toLowerCase();
  if (baseLower === '.goodvibes' || baseLower.startsWith('goodvibes') || baseLower.startsWith('gv-')) {
    return true;
  }
  return entries.some((name) => GOODVIBES_ARCHIVE_MARKER_ENTRIES.has(name.toLowerCase()));
}

function groupArchiveCandidates(candidates: readonly string[]): readonly (readonly string[])[] {
  const candidateSet = new Set(candidates);
  const sidecarOwners = new Map<string, string>();
  for (const name of candidates) {
    for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
      if (name.endsWith(suffix) && name.length > suffix.length) {
        const baseName = name.slice(0, -suffix.length);
        if (candidateSet.has(baseName)) {
          sidecarOwners.set(name, baseName);
        }
        break;
      }
    }
  }

  const groups: string[][] = [];
  const emitted = new Set<string>();
  for (const name of candidates) {
    if (emitted.has(name) || sidecarOwners.has(name)) continue;
    const group = [name];
    emitted.add(name);
    for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
      const sidecar = `${name}${suffix}`;
      if (sidecarOwners.get(sidecar) === name && !emitted.has(sidecar)) {
        group.push(sidecar);
        emitted.add(sidecar);
      }
    }
    groups.push(group);
  }
  for (const name of candidates) {
    if (!emitted.has(name)) {
      groups.push([name]);
      emitted.add(name);
    }
  }
  return groups;
}

/**
 * Resolve the default v3 source directory: prefers `~/.goodvibes/v3` when present
 * (and is a real non-symlink directory), falling back to legacy root `~/.goodvibes`.
 */
export function resolveDefaultV3SourceDir(baseRoot = join(homedir(), '.goodvibes')): string {
  try {
    const baseSt = lstatSync(baseRoot);
    if (baseSt.isSymbolicLink()) return baseRoot;
  } catch {
    return baseRoot;
  }
  const archived = join(baseRoot, 'v3');
  try {
    const st = lstatSync(archived);
    if (!st.isSymbolicLink() && st.isDirectory()) return archived;
  } catch {
    // Fall back to baseRoot
  }
  return baseRoot;
}

/**
 * Explicitly organize loose legacy v3 files and folders at `~/.goodvibes/*` into `~/.goodvibes/v3/`,
 * strictly skipping versioned/reserved subdirectories (`v3`, `v4`, `v5`, ..., `next`).
 * Only invoked when the owner explicitly opts in (e.g. `goodvibes import-v3 --archive-v3`).
 *
 * Security & atomicity invariants:
 * - Canonicalizes `goodvibesRoot` before checking reserved version names (blocks `v3/.`, `v4/*`, `next/*`).
 * - Rejects symlinked or non-directory `goodvibesRoot` and `v3/` targets, refuses `$HOME`/system roots,
 *   sensitive home directories (`~/.ssh`, `~/.aws`, etc.), active v4 data directories, and non-GoodVibes directories.
 * - Groups SQLite databases with their `-wal`/`-shm`/`-journal` sidecars, performs symmetric sidecar
 *   conflict checks, and rolls back all moves on error so WAL sidecars and v3 state are never split.
 */
export function archiveLegacyV3ToSubdir(
  goodvibesRoot = join(homedir(), '.goodvibes'),
  options?: ArchiveV3Options,
): ArchiveV3Result {
  const archivedEntries: string[] = [];
  const skippedEntries: string[] = [];
  const warnings: string[] = [];
  const resolvedRoot = resolve(goodvibesRoot);
  const activeDataDirs = collectActiveV4DataDirs(options?.activeDataDir);
  assertSafeArchiveRoot(resolvedRoot, activeDataDirs);

  const targetDir = join(resolvedRoot, 'v3');
  let rootStat: ReturnType<typeof lstatSync>;
  try {
    rootStat = lstatSync(resolvedRoot);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      if (RESERVED_VERSION_DIR_RE.test(basename(resolvedRoot))) {
        if (basename(resolvedRoot).toLowerCase() === 'v3') {
          return { rootDir: resolvedRoot, targetDir: resolvedRoot, archivedEntries, skippedEntries, warnings };
        }
        throw new Error(`Refused to archive legacy v3 state from versioned directory "${resolvedRoot}"`);
      }
      return { rootDir: resolvedRoot, targetDir, archivedEntries, skippedEntries, warnings };
    }
    throw err;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Refused to archive legacy v3 from symlinked or non-directory root "${resolvedRoot}"`);
  }
  if (RESERVED_VERSION_DIR_RE.test(basename(resolvedRoot))) {
    if (basename(resolvedRoot).toLowerCase() === 'v3') {
      return { rootDir: resolvedRoot, targetDir: resolvedRoot, archivedEntries, skippedEntries, warnings };
    }
    throw new Error(`Refused to archive legacy v3 state from versioned directory "${resolvedRoot}"`);
  }

  // Canonicalize through any symlinked ancestors (e.g. `/tmp/link -> /` with `/tmp/link/etc`)
  // and re-validate both safety and reserved-version checks on the canonical real path.
  const realRoot = realpathSync(resolvedRoot);
  assertSafeArchiveRoot(realRoot, activeDataDirs);
  if (RESERVED_VERSION_DIR_RE.test(basename(realRoot))) {
    if (basename(realRoot).toLowerCase() === 'v3') {
      return { rootDir: resolvedRoot, targetDir: resolvedRoot, archivedEntries, skippedEntries, warnings };
    }
    throw new Error(`Refused to archive legacy v3 state from versioned directory "${resolvedRoot}"`);
  }
  const realTargetDir = join(realRoot, 'v3');

  const entries = readdirSync(realRoot).sort();
  if (entries.some((name) => V4_DATA_DIR_MARKER_FILES.has(name.toLowerCase()))) {
    throw new Error(`Refused to archive legacy v3 state from active GoodVibes v4 data directory "${resolvedRoot}"`);
  }
  if (entries.length > 0 && !looksLikeGoodVibesArchiveRoot(realRoot, entries)) {
    throw new Error(`Refused to archive legacy v3 state from unrecognized non-GoodVibes directory "${resolvedRoot}"`);
  }

  const activePaths: string[] = [];
  for (const activeDir of activeDataDirs) {
    for (const variant of resolvePathVariants(activeDir)) {
      if (!activePaths.includes(variant)) {
        activePaths.push(variant);
      }
    }
  }
  for (const activePath of activePaths) {
    for (const targetCand of [targetDir, realTargetDir]) {
      if (isPathEqualOrInside(targetCand, activePath) || isPathEqualOrInside(activePath, targetCand)) {
        throw new Error(
          `Refused to archive legacy v3 state into target "${targetDir}" overlapping active v4 data directory`,
        );
      }
    }
  }

  const overlapsActiveDataDir = (entryName: string): boolean => {
    if (activePaths.length === 0) return false;
    const candidatePaths = new Set<string>([
      join(realRoot, entryName),
      join(resolvedRoot, entryName),
    ]);
    try {
      candidatePaths.add(realpathSync(join(realRoot, entryName)));
    } catch {
      // broken symlink or inaccessible entry — lexical paths still checked
    }
    for (const candPath of candidatePaths) {
      for (const activePath of activePaths) {
        if (isPathEqualOrInside(candPath, activePath) || isPathEqualOrInside(activePath, candPath)) {
          return true;
        }
      }
    }
    return false;
  };

  const candidates: string[] = [];
  for (const name of entries) {
    if (RESERVED_VERSION_DIR_RE.test(name)) continue;
    if (overlapsActiveDataDir(name)) {
      warnings.push(redactLocalText(`Preserved active GoodVibes v4 data directory "${name}" in place.`));
      continue;
    }
    const fullEntry = join(realRoot, name);
    let entryStat: ReturnType<typeof lstatSync>;
    try {
      entryStat = lstatSync(fullEntry);
    } catch {
      continue;
    }
    // Never blindly rename symlinks into `v3/`: moving a relative symlink one directory deeper
    // silently breaks its target (e.g. `skills -> ../my-skills` or `current -> ./v4`).
    if (entryStat.isSymbolicLink()) {
      skippedEntries.push(name);
      warnings.push(redactLocalText(`Skipped symlink "${name}" while archiving legacy v3 state to avoid breaking its target.`));
      continue;
    }
    // Never move any custom-named v4 data directory containing `goodvibes.db`, `daemon.lock`,
    // or `v4-meta.json` (even if `GOODVIBES_HOME` / `activeDataDir` was not passed).
    if (entryStat.isDirectory() && containsV4DataDirMarker(fullEntry)) {
      warnings.push(redactLocalText(`Preserved GoodVibes v4 data directory "${name}" containing live v4 state markers.`));
      continue;
    }
    candidates.push(name);
  }
  if (candidates.length === 0) {
    return { rootDir: resolvedRoot, targetDir, archivedEntries, skippedEntries, warnings };
  }

  // Validate or create `v3/` without ever following symlinks
  let createdTargetDir = false;
  let targetStat: ReturnType<typeof lstatSync> | null = null;
  try {
    targetStat = lstatSync(realTargetDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') throw err;
  }
  if (targetStat !== null) {
    if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
      throw new Error(`Refused to archive legacy v3 into symlinked or non-directory target "${targetDir}"`);
    }
  } else {
    mkdirSync(realTargetDir, { mode: 0o700 });
    createdTargetDir = true;
    const createdStat = lstatSync(realTargetDir);
    if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
      throw new Error(`Refused to archive legacy v3 into unsafe target "${targetDir}"`);
    }
  }

  const groups = groupArchiveCandidates(candidates);
  const movedPairs: Array<{ readonly name: string; readonly src: string; readonly dst: string }> = [];

  try {
    for (const group of groups) {
      // Never split a SQLite DB from its sidecars or overwrite/mismatch existing entries in `v3/`
      let hasConflict = false;
      for (const name of group) {
        const src = join(realRoot, name);
        try {
          if (lstatSync(src).isSymbolicLink()) {
            hasConflict = true;
            warnings.push(redactLocalText(`Skipped symlink "${name}" while archiving legacy v3 state.`));
            break;
          }
        } catch {
          hasConflict = true;
          break;
        }
        if (pathExistsNoFollow(join(realTargetDir, name))) {
          hasConflict = true;
          break;
        }
        // Symmetric SQLite sidecar conflict check across BOTH `realTargetDir` and `realRoot`:
        // (1) Never move an orphaned sidecar onto an already-archived base DB in `v3/` or away from
        //     a skipped (e.g., symlinked) base DB or sibling sidecar still remaining in `realRoot`.
        // (2) Never move a base DB alongside pre-existing stale `-wal`/`-shm`/`-journal` sidecars in
        //     `v3/` or away from a skipped (e.g., symlinked) sidecar still remaining in `realRoot`.
        for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
          if (name.endsWith(suffix) && name.length > suffix.length) {
            const baseName = name.slice(0, -suffix.length);
            if (
              !group.includes(baseName)
              && (pathExistsNoFollow(join(realTargetDir, baseName)) || pathExistsNoFollow(join(realRoot, baseName)))
            ) {
              hasConflict = true;
              warnings.push(
                redactLocalText(
                  `Skipped "${name}" while archiving legacy v3 state to avoid splitting SQLite sidecar from "${baseName}".`,
                ),
              );
              break;
            }
            for (const otherSuffix of SQLITE_SIDECAR_SUFFIXES) {
              const siblingSidecar = `${baseName}${otherSuffix}`;
              if (
                siblingSidecar !== name
                && !group.includes(siblingSidecar)
                && (pathExistsNoFollow(join(realTargetDir, siblingSidecar)) || pathExistsNoFollow(join(realRoot, siblingSidecar)))
              ) {
                hasConflict = true;
                warnings.push(
                  redactLocalText(
                    `Skipped "${name}" while archiving legacy v3 state to avoid splitting SQLite sidecar from "${siblingSidecar}".`,
                  ),
                );
                break;
              }
            }
            if (hasConflict) break;
          }
          const sidecarName = `${name}${suffix}`;
          if (
            !group.includes(sidecarName)
            && (pathExistsNoFollow(join(realTargetDir, sidecarName)) || pathExistsNoFollow(join(realRoot, sidecarName)))
          ) {
            hasConflict = true;
            warnings.push(
              redactLocalText(
                `Skipped "${name}" while archiving legacy v3 state to avoid splitting SQLite database from "${sidecarName}".`,
              ),
            );
            break;
          }
        }
        if (hasConflict) break;
      }
      if (hasConflict) {
        skippedEntries.push(...group);
        continue;
      }

      for (const name of group) {
        const src = join(realRoot, name);
        const dst = join(realTargetDir, name);
        renameSync(src, dst);
        movedPairs.push({ name, src, dst });
        archivedEntries.push(name);
      }
    }
  } catch (err) {
    // Roll back every rename performed in this call so v3 state and WAL/SHM sidecars are never split
    for (let i = movedPairs.length - 1; i >= 0; i -= 1) {
      const pair = movedPairs[i]!;
      try {
        renameSync(pair.dst, pair.src);
      } catch {
        // Best-effort rollback
      }
    }
    if (createdTargetDir) {
      try { rmdirSync(realTargetDir); } catch { /* ignore if non-empty */ }
    }
    throw new Error(
      `Failed to archive legacy v3 entries into "${targetDir}" (rolled back partial moves): ${safeErrorSummary(err)}`,
    );
  }

  return { rootDir: resolvedRoot, targetDir, archivedEntries, skippedEntries, warnings };
}
