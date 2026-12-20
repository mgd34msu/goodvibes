import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { EventSink } from '@goodvibes/kernel';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
import {
  assertSafeWorkspaceDir,
  assertWithinWorkspace,
  FORBIDDEN_SYSTEM_PREFIXES,
  FORBIDDEN_SYSTEM_ROOTS,
  isRestrictedHost,
} from '@goodvibes/sandbox';

export interface ImportV3Options {
  /** Source v3 directory (defaults to `~/.goodvibes/v3` if present, else `~/.goodvibes`). Read-only — NEVER mutated. */
  readonly sourceDir?: string | undefined;
  /** Target v4 EventSink (`~/.goodvibes/v4/goodvibes.db`). */
  readonly sink: EventSink;
  /** Active v4 data directory; importing from this path or any descendant of it is strictly refused. */
  readonly activeDataDir?: string | undefined;
}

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

const RESERVED_VERSION_DIR_RE = /^(?:v\d+|next)$/i;
const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;
const MAX_IMPORT_JSON_OR_MD_BYTES = 8 * 1024 * 1024;
const MAX_IMPORT_JSONL_BYTES = 32 * 1024 * 1024;
const MAX_IMPORT_SQLITE_BYTES = 128 * 1024 * 1024;
const MAX_IMPORT_SQLITE_ROWS = 50_000;
const MAX_IMPORT_SQLITE_EXTRACTED_BYTES = 64 * 1024 * 1024;
const MAX_IMPORT_JSON_ARRAY_ITEMS = 10_000;
const MAX_IMPORT_JSONL_LINES = 50_000;
const MAX_IMPORT_DIR_ENTRIES = 5_000;
const IMPORT_CRON_MAX_LENGTH = 128;
const IMPORT_CRON_MAX_LIST_PARTS = 64;
const IMPORT_CRON_MONTH_LENGTHS = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const IMPORT_CRON_MONTH_ALIASES: Readonly<Record<string, string>> = {
  JAN: '1', FEB: '2', MAR: '3', APR: '4', MAY: '5', JUN: '6',
  JUL: '7', AUG: '8', SEP: '9', OCT: '10', NOV: '11', DEC: '12',
};
const IMPORT_CRON_DOW_ALIASES: Readonly<Record<string, string>> = {
  SUN: '0', MON: '1', TUE: '2', WED: '3', THU: '4', FRI: '5', SAT: '6',
};

function parseImportedCronField(token: string, min: number, max: number): Set<number> | 'any' | null {
  if (token === '*') return 'any';
  const parts = token.split(',');
  if (parts.length === 0 || parts.length > IMPORT_CRON_MAX_LIST_PARTS) return null;
  const values = new Set<number>();
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) return null;
    if (part === '*') {
      for (let v = min; v <= max; v += 1) values.add(v);
      continue;
    }
    const [base, stepRaw, extraStep] = part.split('/');
    if (extraStep !== undefined || !base) return null;
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw)) return null;
      step = Number(stepRaw);
      if (!Number.isInteger(step) || step < 1 || step > max - min + 1) return null;
    }
    let from: number;
    let to: number;
    if (base === '*') {
      from = min;
      to = max;
    } else if (stepRaw !== undefined && !base.includes('-')) {
      if (!/^\d+$/.test(base)) return null;
      from = Number(base);
      if (!Number.isInteger(from) || from < min || from > max) return null;
      to = max;
    } else {
      const [fromRaw, toRaw, extraRange] = base.split('-');
      if (extraRange !== undefined || !fromRaw || !/^\d+$/.test(fromRaw)) return null;
      from = Number(fromRaw);
      if (!Number.isInteger(from) || from < min || from > max) return null;
      if (toRaw === undefined) {
        to = from;
      } else {
        if (!/^\d+$/.test(toRaw)) return null;
        to = Number(toRaw);
        if (!Number.isInteger(to) || to < min || to > max) return null;
      }
      if (from > to) return null;
    }
    for (let v = from; v <= to; v += step) values.add(v);
  }
  return values.size > 0 ? values : null;
}

/** Validate a standard 5-field POSIX cron expression (matching `mod-schedules` syntax & reachability). */
function isValidImportedCronExpression(source: string): boolean {
  const trimmed = source.trim();
  if (trimmed.length === 0 || trimmed.length > IMPORT_CRON_MAX_LENGTH) return false;
  const rawParts = trimmed.split(/\s+/);
  if (rawParts.length !== 5) return false;
  const normalized = rawParts.map((field, idx) => {
    const upper = field.trim().toUpperCase();
    if (idx === 3) {
      return upper.replace(/\b(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\b/g, (m) => IMPORT_CRON_MONTH_ALIASES[m] ?? m);
    }
    if (idx === 4) {
      const withUpperSun = upper.replace(/\b(MON|TUE|WED|THU|FRI|SAT|[1-6])-SUN\b/g, '$1-7');
      return withUpperSun.replace(/\b(SUN|MON|TUE|WED|THU|FRI|SAT)\b/g, (m) => IMPORT_CRON_DOW_ALIASES[m] ?? m);
    }
    return upper;
  });
  const minute = parseImportedCronField(normalized[0]!, 0, 59);
  const hour = parseImportedCronField(normalized[1]!, 0, 23);
  const dom = parseImportedCronField(normalized[2]!, 1, 31);
  const month = parseImportedCronField(normalized[3]!, 1, 12);
  const dow = parseImportedCronField(normalized[4]!, 0, 7);
  if (!minute || !hour || !dom || !month || !dow) return false;
  if (dom !== 'any' && dow === 'any') {
    let firstDay = 31;
    for (let d = 1; d <= 31; d += 1) {
      if (dom.has(d)) { firstDay = d; break; }
    }
    let reachable = false;
    for (let m = 1; m <= 12; m += 1) {
      if (month !== 'any' && !month.has(m)) continue;
      if (firstDay <= IMPORT_CRON_MONTH_LENGTHS[m]!) {
        reachable = true;
        break;
      }
    }
    if (!reachable) return false;
  }
  return true;
}

const SENSITIVE_HOME_DIR_NAMES = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.gpg',
  '.kube',
  '.docker',
  '.config',
  '.local',
  '.cache',
  '.pki',
  '.netrc',
  '.git',
  '.github',
  '.npm',
  '.cargo',
  '.rustup',
  '.pyenv',
  '.rbenv',
  '.nvm',
  '.mozilla',
  '.chrome',
  '.chromium',
  '.1password',
  '.password-store',
  '.azure',
  '.gcloud',
  '.terraform.d',
  'desktop',
  'documents',
  'downloads',
  'library',
  'pictures',
  'movies',
  'music',
]);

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

const V4_DATA_DIR_MARKER_FILES = new Set(['goodvibes.db', 'daemon.lock', 'v4-meta.json']);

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

function collectActiveV4DataDirs(explicitActiveDataDir?: string): readonly string[] {
  const dirs = new Set<string>();
  if (explicitActiveDataDir !== undefined && explicitActiveDataDir.trim().length > 0) {
    dirs.add(explicitActiveDataDir.trim());
  }
  const envHome = process.env['GOODVIBES_HOME'];
  if (typeof envHome === 'string' && envHome.trim().length > 0) {
    dirs.add(envHome.trim());
  }
  return [...dirs];
}

function safeErrorSummary(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactLocalText(raw).slice(0, 300);
}

function pathExistsNoFollow(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function isPathEqualOrInside(basePath: string, candidatePath: string): boolean {
  const normBase = basePath.length > 1 ? basePath.replace(/\/+$/, '') : basePath;
  const normCand = candidatePath.length > 1 ? candidatePath.replace(/\/+$/, '') : candidatePath;
  if (normBase === normCand) return true;
  const rel = relative(normBase, normCand);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel);
}

function resolvePathVariants(rawPath: string): readonly string[] {
  const resolved = resolve(rawPath);
  const normResolved = resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
  const out = new Set<string>([normResolved]);
  try {
    const real = realpathSync(normResolved);
    out.add(real.length > 1 ? real.replace(/\/+$/, '') : real);
  } catch {
    // If leaf does not exist yet, canonicalize the nearest existing ancestor so symlinked
    // prefixes (e.g. /var -> /private/var) still match canonical root paths.
    let probe = dirname(normResolved);
    const tail: string[] = [basename(normResolved)];
    while (probe !== dirname(probe)) {
      try {
        const realProbe = realpathSync(probe);
        const combined = join(realProbe, ...tail.reverse());
        out.add(combined.length > 1 ? combined.replace(/\/+$/, '') : combined);
        break;
      } catch {
        tail.push(basename(probe));
        probe = dirname(probe);
      }
    }
  }
  return [...out];
}

function isSensitiveHomeSubpath(candidatePath: string): boolean {
  const homeResolved = resolve(homedir());
  const homes = new Set<string>([homeResolved]);
  try { homes.add(realpathSync(homeResolved)); } catch { /* ignore */ }
  for (const h of homes) {
    const rel = relative(h, candidatePath);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) {
      continue;
    }
    const firstSeg = rel.split(/[\\/]+/).filter(Boolean)[0]?.toLowerCase();
    if (firstSeg && SENSITIVE_HOME_DIR_NAMES.has(firstSeg)) {
      return true;
    }
  }
  return false;
}

function isInsideGoodVibesVersionedDir(candidatePath: string): { readonly inside: boolean; readonly isExactV3: boolean } {
  const segments = candidatePath.split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg.toLowerCase() === '.goodvibes' && i + 1 < segments.length) {
      const nextSeg = segments[i + 1]!;
      if (RESERVED_VERSION_DIR_RE.test(nextSeg)) {
        const isExactV3 = nextSeg.toLowerCase() === 'v3' && i + 2 === segments.length;
        return { inside: true, isExactV3 };
      }
    }
  }
  // Also check any path inside `<home>/.goodvibes/<vN|next>` even if accessed through a different root name
  const defaultGv = resolve(homedir(), '.goodvibes');
  const gvRoots = new Set<string>([defaultGv]);
  try { gvRoots.add(realpathSync(defaultGv)); } catch { /* ignore */ }
  for (const gvRoot of gvRoots) {
    if (isPathEqualOrInside(gvRoot, candidatePath) && candidatePath !== gvRoot) {
      const rel = relative(gvRoot, candidatePath);
      const firstSeg = rel.split(/[\\/]+/).filter(Boolean)[0] ?? '';
      if (RESERVED_VERSION_DIR_RE.test(firstSeg)) {
        const isExactV3 = firstSeg.toLowerCase() === 'v3' && rel.split(/[\\/]+/).filter(Boolean).length === 1;
        return { inside: true, isExactV3 };
      }
    }
  }
  return { inside: false, isExactV3: false };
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

/**
 * Validate a project/workspace/watcher root imported from v3 metadata or permission rules.
 * Rejects relative paths, NUL bytes, system roots/prefixes, GoodVibes product homes (`~/.goodvibes*`),
 * top-level `$HOME` / `tmpdir()`, sensitive home dotfiles (`~/.ssh`, `~/.aws`, `~/.gnupg`, etc.),
 * and any path equal to, inside, or containing the v3 `sourceDir` (both lexically and through symlinks).
 */
function validateImportedWorkspaceRoot(
  rawPath: string,
  sourceDir: string,
  sourceDirReal: string,
  label: string,
  activeV4Variants: readonly string[] = [],
): string {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) {
    throw new Error(`${label} must be an absolute path without NUL bytes`);
  }
  if (trimmed.split(/[\\/]+/).includes('..')) {
    throw new Error(`Refused traversal segment ".." in ${label}`);
  }
  const safePath = assertSafeWorkspaceDir(trimmed, label);
  const absNorm = resolve(trimmed).replace(/\/+$/, '') || '/';
  const safeNorm = safePath.length > 1 ? safePath.replace(/\/+$/, '') : safePath;
  const homeResolved = resolve(homedir());
  let homeReal = homeResolved;
  try { homeReal = realpathSync(homeResolved); } catch { /* ignore */ }
  const tmpResolved = resolve(tmpdir());
  let tmpReal = tmpResolved;
  try { tmpReal = realpathSync(tmpResolved); } catch { /* ignore */ }
  const srcResolved = resolve(sourceDir);
  const srcRealNorm = sourceDirReal.length > 1 ? sourceDirReal.replace(/\/+$/, '') : sourceDirReal;
  const envGvHome = process.env['GOODVIBES_HOME']?.trim();
  const gvHomeVariants = new Set<string>(activeV4Variants);
  if (envGvHome) {
    for (const v of resolvePathVariants(envGvHome)) {
      gvHomeVariants.add(v);
    }
  }

  for (const candidate of [absNorm, safeNorm]) {
    if (
      candidate === homeResolved
      || candidate === homeReal
      || candidate === tmpResolved
      || candidate === tmpReal
    ) {
      throw new Error(`Refused top-level directory "${candidate}" as ${label}`);
    }
    if (isSensitiveHomeSubpath(candidate)) {
      throw new Error(`Refused sensitive user directory "${candidate}" as ${label}`);
    }
    if (isInsideGoodVibesVersionedDir(candidate).inside) {
      throw new Error(`Refused GoodVibes versioned state directory "${candidate}" as ${label}`);
    }
    for (const activeCand of gvHomeVariants) {
      if (isPathEqualOrInside(activeCand, candidate) || isPathEqualOrInside(candidate, activeCand)) {
        throw new Error(`Refused GoodVibes active data directory "${candidate}" as ${label}`);
      }
    }
    if (
      isPathEqualOrInside(srcResolved, candidate)
      || isPathEqualOrInside(srcRealNorm, candidate)
      || isPathEqualOrInside(candidate, srcResolved)
      || isPathEqualOrInside(candidate, srcRealNorm)
    ) {
      throw new Error(`Refused v3 state directory "${candidate}" as ${label}`);
    }
  }
  return safeNorm;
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

export interface ImportV3Report {
  readonly sourceDir: string;
  readonly settingsImported: number;
  readonly projectsImported: number;
  readonly sessionsImported: number;
  readonly messagesImported: number;
  readonly memoriesImported: number;
  readonly calendarEventsImported: number;
  readonly permissionRulesImported: number;
  readonly knowledgeNodesImported: number;
  readonly knowledgeEdgesImported: number;
  readonly skillsImported: number;
  readonly templatesImported: number;
  readonly bookmarksImported: number;
  readonly schedulesImported: number;
  readonly workflowsImported: number;
  readonly occasionsImported: number;
  readonly watchersImported: number;
  readonly channelsImported: number;
  readonly ownerProfileImported: boolean;
  readonly warnings: readonly string[];
}

const SENSITIVE_SETTING_RE = /(?:secret|token|api[_-]?key|access[_-]?key|signing[_-]?key|master[_-]?key|encryption[_-]?key|private[_-]?key|key$|password|passwd|passphrase|credential|auth|cookie|bearer|jwt|oauth|webhook(?:[_-]?url)?|cvv|cvc|pan$|card[_-]?number|ssn|pin$)/i;
const SENSITIVE_QUERY_PARAM_RE = /(?:token|api[_-]?key|key|secret|password|passwd|passphrase|auth|access[_-]?token|session|sig|signature)/i;
const VALID_OCCASION_KINDS = new Set(['birthday', 'anniversary', 'holiday', 'other']);
const VALID_CHANNEL_KINDS = new Set(['telegram', 'slack', 'discord', 'webhook']);
const MAX_DAYS_PER_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function deterministicId(prefix: string, seed: string): string {
  const hash = createHash('sha256').update(seed).digest('hex').slice(0, 12);
  return `v3_${prefix}_${hash}`;
}

function isContainedPathNoSymlinks(sourceRoot: string, sourceRootReal: string, targetPath: string): boolean {
  const rel = relative(sourceRoot, targetPath);
  if (!rel || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) {
    return false;
  }
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  let cur = sourceRoot;
  for (const part of parts) {
    cur = join(cur, part);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch {
      return false;
    }
    if (st.isSymbolicLink()) return false;
  }
  try {
    const realTarget = realpathSync(targetPath);
    const realRel = relative(sourceRootReal, realTarget);
    return Boolean(realRel) && realRel !== '..' && !realRel.startsWith('../') && !realRel.startsWith('..\\') && !isAbsolute(realRel);
  } catch {
    return false;
  }
}

function isSafeContainedFile(sourceRoot: string, sourceRootReal: string, filePath: string): boolean {
  if (!isContainedPathNoSymlinks(sourceRoot, sourceRootReal, filePath)) return false;
  try {
    return lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isSafeContainedDir(sourceRoot: string, sourceRootReal: string, dirPath: string): boolean {
  if (!isContainedPathNoSymlinks(sourceRoot, sourceRootReal, dirPath)) return false;
  try {
    return lstatSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function readContainedFileBytesNoFollow(
  sourceRoot: string,
  sourceRootReal: string,
  filePath: string,
  maxBytes: number,
): Buffer {
  if (!isSafeContainedFile(sourceRoot, sourceRootReal, filePath)) {
    throw new Error(`Refused unreadable or uncontained file "${basename(filePath)}"`);
  }
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, openFlags);
  } catch (err) {
    throw new Error(`Refused unreadable or symlinked file "${basename(filePath)}": ${safeErrorSummary(err)}`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refused non-regular file "${basename(filePath)}"`);
    }
    if (st.size > maxBytes) {
      throw new Error(`File "${basename(filePath)}" exceeds import size limit (${st.size} > ${maxBytes} bytes)`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, Math.max(4096, maxBytes));
    while (true) {
      const buf = Buffer.allocUnsafe(chunkSize);
      const n = readSync(fd, buf, 0, chunkSize, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        throw new Error(`File "${basename(filePath)}" exceeds import size limit (${total} > ${maxBytes} bytes)`);
      }
      chunks.push(n === chunkSize ? buf : buf.subarray(0, n));
    }
    return Buffer.concat(chunks, total);
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
}

function copyContainedFileNoFollow(
  sourceRoot: string,
  sourceRootReal: string,
  srcPath: string,
  dstPath: string,
  maxBytes: number,
): number {
  if (!isSafeContainedFile(sourceRoot, sourceRootReal, srcPath)) {
    throw new Error(`Refused unreadable or uncontained file "${basename(srcPath)}"`);
  }
  const readFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const writeFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL;
  let srcFd: number;
  try {
    srcFd = openSync(srcPath, readFlags);
  } catch (err) {
    throw new Error(`Refused unreadable or symlinked file "${basename(srcPath)}": ${safeErrorSummary(err)}`);
  }
  let dstFd: number | undefined;
  try {
    const st = fstatSync(srcFd);
    if (!st.isFile()) {
      throw new Error(`Refused non-regular file "${basename(srcPath)}"`);
    }
    if (st.size > maxBytes) {
      throw new Error(`File "${basename(srcPath)}" exceeds import size limit (${st.size} > ${maxBytes} bytes)`);
    }
    dstFd = openSync(dstPath, writeFlags, 0o600);
    const buf = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    while (true) {
      const n = readSync(srcFd, buf, 0, buf.byteLength, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        throw new Error(`File "${basename(srcPath)}" exceeds import size limit (${total} > ${maxBytes} bytes)`);
      }
      let offset = 0;
      while (offset < n) {
        offset += writeSync(dstFd, buf, offset, n - offset);
      }
    }
    return total;
  } finally {
    if (dstFd !== undefined) {
      try { closeSync(dstFd); } catch { /* ignore */ }
    }
    try { closeSync(srcFd); } catch { /* ignore */ }
  }
}

function readBoundedContainedTextFile(
  sourceRoot: string,
  sourceRootReal: string,
  filePath: string,
  maxBytes: number,
): string {
  return readContainedFileBytesNoFollow(sourceRoot, sourceRootReal, filePath, maxBytes).toString('utf8');
}

function openReadOnlyStagedSqlite(
  sourceRoot: string,
  sourceRootReal: string,
  dbFile: string,
): { readonly db: Database; readonly cleanup: () => void } {
  const dbStat = lstatSync(dbFile);
  if (dbStat.isSymbolicLink() || !dbStat.isFile()) {
    throw new Error(`Refused non-regular SQLite database "${basename(dbFile)}"`);
  }
  let totalBytes = dbStat.size;
  const sidecarsToCopy: string[] = [];
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = `${dbFile}${suffix}`;
    if (isSafeContainedFile(sourceRoot, sourceRootReal, sidecar)) {
      totalBytes += lstatSync(sidecar).size;
      sidecarsToCopy.push(suffix);
    }
  }
  if (totalBytes > MAX_IMPORT_SQLITE_BYTES) {
    throw new Error(
      `SQLite database "${basename(dbFile)}" (including sidecars) exceeds import size limit (${totalBytes} > ${MAX_IMPORT_SQLITE_BYTES} bytes)`,
    );
  }
  const stageDir = mkdtempSync(join(tmpdir(), 'gv-import-v3-sqlite-'));
  try { chmodSync(stageDir, 0o700); } catch { /* ignore */ }
  let db: Database | null = null;
  try {
    const base = basename(dbFile);
    const stagedDb = join(stageDir, base);
    let remaining = MAX_IMPORT_SQLITE_BYTES;
    const copiedMain = copyContainedFileNoFollow(sourceRoot, sourceRootReal, dbFile, stagedDb, remaining);
    remaining -= copiedMain;
    try { chmodSync(stagedDb, 0o600); } catch { /* ignore */ }
    for (const suffix of sidecarsToCopy) {
      const sidecar = `${dbFile}${suffix}`;
      const stagedSidecar = `${stagedDb}${suffix}`;
      const copiedSidecar = copyContainedFileNoFollow(sourceRoot, sourceRootReal, sidecar, stagedSidecar, remaining);
      remaining -= copiedSidecar;
      try { chmodSync(stagedSidecar, 0o600); } catch { /* ignore */ }
    }
    // Recover and checkpoint any uncheckpointed WAL / missing -shm on the private staged copy
    // (source v3 files are NEVER touched), then reopen strictly `{ readonly: true }` with
    // `PRAGMA trusted_schema = OFF` and `PRAGMA query_only = ON` so untrusted SQLite schemas
    // cannot evaluate unsafe functions, triggers, or virtual tables.
    let recoveryDb: Database | null = null;
    try {
      recoveryDb = new Database(stagedDb);
      recoveryDb.exec('PRAGMA trusted_schema = OFF;');
      recoveryDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      recoveryDb.exec('PRAGMA journal_mode = DELETE;');
    } catch {
      // If the staged copy is already non-WAL or read-only compatible, proceed to readonly open
    } finally {
      try { recoveryDb?.close(); } catch { /* ignore */ }
    }
    db = new Database(stagedDb, { readonly: true });
    db.exec('PRAGMA trusted_schema = OFF;');
    db.exec('PRAGMA query_only = ON;');
    return {
      db,
      cleanup: () => {
        try { db?.close(); } catch { /* ignore */ }
        try { rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
      },
    };
  } catch (err) {
    try { db?.close(); } catch { /* ignore */ }
    try { rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function knowledgeDbSpacePrefix(sqliteRel: string): string {
  const base = basename(sqliteRel, '.sqlite').toLowerCase();
  if (base === 'knowledge-wiki') return 'wiki';
  if (base === 'knowledge-home-graph') return 'home-graph';
  if (base === 'knowledge-agent') return 'agent';
  if (base === 'memory') return 'memory';
  return 'default';
}

function readJsonRecordSafe(sourceRoot: string, sourceRootReal: string, path: string): Record<string, unknown> | null {
  if (!isSafeContainedFile(sourceRoot, sourceRootReal, path)) return null;
  try {
    const raw = readBoundedContainedTextFile(sourceRoot, sourceRootReal, path, MAX_IMPORT_JSON_OR_MD_BYTES);
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const MEMORY_TABLE_ALLOWED_COLS: ReadonlySet<string> = new Set([
  'id', 'scope', 'scope_id', 'scopeId', 'project', 'title', 'summary', 'detail', 'content', 'body', 'tags_json', 'tags', 'updated_at', 'updatedAt',
]);
const KNOWLEDGE_NODES_ALLOWED_COLS: ReadonlySet<string> = new Set([
  'id', 'space', 'kind', 'slug', 'title', 'body', 'content', 'summary', 'source_uri', 'revision', 'updated_at',
]);
const KNOWLEDGE_EDGES_ALLOWED_COLS: ReadonlySet<string> = new Set([
  'id', 'from_id', 'source_id', 'to_id', 'target_id', 'relation', 'kind', 'created_at',
]);

function selectNonGeneratedAllowedColumns(
  srcDb: Database,
  tableName: string,
  allowedCols: ReadonlySet<string>,
): readonly string[] {
  // Use `PRAGMA table_xinfo` (falling back to `PRAGMA table_info`, which also omits generated columns)
  // to strictly exclude virtual/stored generated columns (`hidden !== 0`) and prevent schema-amplification DoS.
  let cols: Array<{ readonly name: string; readonly hidden?: number | undefined }>;
  try {
    cols = srcDb.query<{ name: string; hidden: number }, []>(`PRAGMA table_xinfo("${tableName}")`).all();
  } catch {
    cols = srcDb.query<{ name: string }, []>(`PRAGMA table_info("${tableName}")`).all();
  }
  const selected: string[] = [];
  for (const col of cols) {
    if (col.hidden !== undefined && col.hidden !== 0) continue;
    if (!allowedCols.has(col.name) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(col.name)) continue;
    selected.push(col.name);
  }
  return selected;
}

function estimateRowExtractedBytes(row: Readonly<Record<string, unknown>>): number {
  let bytes = 32;
  for (const val of Object.values(row)) {
    if (typeof val === 'string') {
      bytes += val.length * 2;
    } else if (val instanceof Uint8Array) {
      bytes += val.byteLength;
    } else {
      bytes += 16;
    }
  }
  return bytes;
}

function extractArrayFromJson(parsed: unknown, keys: readonly string[]): unknown[] {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    for (const k of keys) {
      if (Array.isArray(obj[k])) return obj[k] as unknown[];
    }
  }
  return [];
}

function extractBoundedArrayFromJson(
  parsed: unknown,
  keys: readonly string[],
  rel: string,
  addWarning: (msg: string) => void,
): unknown[] {
  const list = extractArrayFromJson(parsed, keys);
  if (list.length > MAX_IMPORT_JSON_ARRAY_ITEMS) {
    addWarning(`Truncated ${rel} JSON array import at ${MAX_IMPORT_JSON_ARRAY_ITEMS} entries`);
    return list.slice(0, MAX_IMPORT_JSON_ARRAY_ITEMS);
  }
  return list;
}

const DISCORD_WEBHOOK_URL_RE = /(https?:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/|\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/|(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)[^\s"'`?#]+/gi;
const SLACK_WEBHOOK_URL_RE = /(https?:\/\/hooks\.slack\.com\/services\/|\/\/hooks\.slack\.com\/services\/|hooks\.slack\.com\/services\/)[^\s"'`?#]+/gi;

function scrubWebhookAndBotUrls(text: string): string {
  return maskInlineBotTokens(
    text
      .replace(DISCORD_WEBHOOK_URL_RE, '$1[REDACTED_WEBHOOK]')
      .replace(SLACK_WEBHOOK_URL_RE, '$1[REDACTED_WEBHOOK]'),
  );
}

function stripSensitiveSettingKeys(val: unknown, depth = 0): unknown {
  if (depth > 32) return '[REDACTED_DEPTH_LIMIT]';
  if (typeof val === 'string') return redactLocalText(scrubWebhookAndBotUrls(val));
  if (Array.isArray(val)) return val.map((item) => stripSensitiveSettingKeys(item, depth + 1));
  if (val && typeof val === 'object') {
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (SENSITIVE_SETTING_RE.test(k)) continue;
      clean[k] = stripSensitiveSettingKeys(v, depth + 1);
    }
    return clean;
  }
  return val;
}

function sanitizeSettingValue(val: unknown): unknown {
  return redactValue(stripSensitiveSettingKeys(val), 'local');
}

const REQUIRES_HTTPS_CHANNEL_KINDS = new Set(['slack', 'discord', 'telegram']);

function maskInlineBotTokens(text: string): string {
  return text
    .replace(/(\/bot|\bbot)\d{6,}(?::|%3A)[A-Za-z0-9_-]{20,}/gi, '$1[REDACTED_BOT_TOKEN]')
    .replace(/(?<![A-Za-z0-9])\d{6,}(?::|%3A)[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/gi, '[REDACTED_BOT_TOKEN]');
}

function sanitizeHttpUrl(rawUrl: string, blockPrivateHosts = false): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.username = '';
    parsed.password = '';
    if (blockPrivateHosts && isRestrictedHost(parsed.hostname)) {
      return null;
    }
    const rawOriginPath = `${parsed.origin}${parsed.pathname}`
      .replace(/(https?:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)[^\s?#]+/gi, '$1[REDACTED_WEBHOOK]');
    const base = redactLocalText(maskInlineBotTokens(rawOriginPath));
    const queryParts: string[] = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      if (SENSITIVE_QUERY_PARAM_RE.test(k)) {
        queryParts.push(`${encodeURIComponent(k)}=[REDACTED]`);
      } else {
        queryParts.push(`${encodeURIComponent(k)}=${encodeURIComponent(redactLocalText(maskInlineBotTokens(v)))}`);
      }
    }
    const query = queryParts.length > 0 ? `?${queryParts.join('&')}` : '';
    const hash = parsed.hash ? `#${redactLocalText(maskInlineBotTokens(parsed.hash.slice(1)))}` : '';
    return `${base}${query}${hash}`;
  } catch {
    return null;
  }
}

/**
 * Validate and mask a URL channel target identically to `mod-channels`'s secret-storage contract:
 * - Enforces `https:` for `slack`, `discord`, and `telegram` (rejecting cleartext `http://`).
 * - Rejects embedded URL credentials and restricted/private/metadata hosts.
 * - Masks ALL path/query/hash credentials so zero plaintext webhook or bot secrets are persisted
 *   in SQLite and `mod-channels`'s `/\[REDACTED(?:_WEBHOOK)?\]/` missing-secret guard always fires.
 */
function sanitizeImportedChannelUrl(
  kind: string,
  rawUrl: string,
): { readonly ok: true; readonly maskedTarget: string } | { readonly ok: false; readonly reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: 'invalid URL' };
  }
  if (REQUIRES_HTTPS_CHANNEL_KINDS.has(kind)) {
    if (parsed.protocol !== 'https:') {
      return { ok: false, reason: `${kind} URL targets must use https:// (got ${parsed.protocol})` };
    }
  } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `unsupported channel URL protocol ${parsed.protocol}` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'URL with embedded credentials is not permitted' };
  }
  if (isRestrictedHost(parsed.hostname)) {
    return { ok: false, reason: `blocked restricted channel host "${parsed.hostname}"` };
  }
  const normalized = parsed.toString();
  if (/^https:\/\/hooks\.slack\.com\/services\//i.test(normalized)) {
    return { ok: true, maskedTarget: 'https://hooks.slack.com/services/[REDACTED_WEBHOOK]' };
  }
  const discordMatch = /^(https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)/i.exec(normalized);
  if (discordMatch) {
    return { ok: true, maskedTarget: `${discordMatch[1]!}[REDACTED_WEBHOOK]` };
  }
  const maskedSearch = parsed.search ? '?[REDACTED]' : '';
  return { ok: true, maskedTarget: `${parsed.origin}/[REDACTED]${maskedSearch}` };
}

const PERMISSION_MODE_STRICTNESS: Readonly<Record<string, number>> = {
  plan: 5,
  ask: 4,
  'jev-decides': 3,
  'just-vibes': 2,
  yolo: 1,
};
const DEFAULT_V4_PERMISSION_MODE_STRICTNESS = PERMISSION_MODE_STRICTNESS['jev-decides']!;

function normalizeV3PermissionMode(raw: string): string | undefined {
  const m = raw.trim().toLowerCase();
  if (m === 'ask-me' || m === 'ask') return 'ask';
  if (m === 'auto' || m === 'just-vibes') return 'just-vibes';
  if (m === 'jev-decides' || m === 'plan' || m === 'yolo') return m;
  return undefined;
}

function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'item';
}

function parseMarkdownFrontmatter(raw: string): { readonly meta: Record<string, string>; readonly body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) return { meta: {}, body: raw.trim() };
  const meta: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
    if (key && val) meta[key] = val;
  }
  return { meta, body: match[2]!.trim() };
}

/**
 * Explicit, strictly read-only, one-way migrator from GoodVibes v3 (`~/.goodvibes/v3/` or legacy `~/.goodvibes/`)
 * into GoodVibes v4 (`~/.goodvibes/v4/goodvibes.db`).
 * Supports BOTH real v3 multi-tier disk layouts (`shared/workspace-registrations.json`,
 * `shared/permission-rules.json`, `shared/memory.sqlite` `memory_records` + knowledge graph,
 * `daemon/calendar/events.json` `{ version, events }`, `daemon/owner-profile.md`,
 * `skills/<name>/SKILL.md`, `templates/<name>.md`, `bookmarks/<name>.txt`, `daemon/schedules/jobs.json`,
 * `agent/routines/routines.json`, `daemon/occasions-state.json`, `shared/watchers.json`,
 * `agent/notes/notes.json`, `daemon/channels.json`, `companion-chat/sessions/*.jsonl`,
 * `tui/sessions/*.jsonl`, `agent/sessions/*.jsonl`) AND flat legacy fixture layouts.
 * NEVER modifies or deletes any file in the v3 directory.
 */
export function importFromV3(options: ImportV3Options): ImportV3Report {
  const sourceDir = options.sourceDir ?? resolveDefaultV3SourceDir();
  const warnings: string[] = [];
  const addWarning = (msg: string): void => {
    warnings.push(redactLocalText(msg));
  };
  let settingsImported = 0;
  let projectsImported = 0;
  let sessionsImported = 0;
  let messagesImported = 0;
  let memoriesImported = 0;
  let calendarEventsImported = 0;
  let permissionRulesImported = 0;
  let knowledgeNodesImported = 0;
  let knowledgeEdgesImported = 0;
  let skillsImported = 0;
  let templatesImported = 0;
  let bookmarksImported = 0;
  let schedulesImported = 0;
  let workflowsImported = 0;
  let occasionsImported = 0;
  let watchersImported = 0;
  let channelsImported = 0;
  let ownerProfileImported = false;

  let sourceStat: ReturnType<typeof lstatSync>;
  try {
    sourceStat = lstatSync(sourceDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return {
        sourceDir,
        settingsImported,
        projectsImported,
        sessionsImported,
        messagesImported,
        memoriesImported,
        calendarEventsImported,
        permissionRulesImported,
        knowledgeNodesImported,
        knowledgeEdgesImported,
        skillsImported,
        templatesImported,
        bookmarksImported,
        schedulesImported,
        workflowsImported,
        occasionsImported,
        watchersImported,
        channelsImported,
        ownerProfileImported,
        warnings: [redactLocalText(`v3 directory does not exist: ${sourceDir}`)],
      };
    }
    return {
      sourceDir,
      settingsImported,
      projectsImported,
      sessionsImported,
      messagesImported,
      memoriesImported,
      calendarEventsImported,
      permissionRulesImported,
      knowledgeNodesImported,
      knowledgeEdgesImported,
      skillsImported,
      templatesImported,
      bookmarksImported,
      schedulesImported,
      workflowsImported,
      occasionsImported,
      watchersImported,
      channelsImported,
      ownerProfileImported,
      warnings: [redactLocalText(`Could not access v3 directory "${sourceDir}": ${safeErrorSummary(err)}`)],
    };
  }
  if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
    throw new Error(`Refused symlinked or non-directory v3 sourceDir: "${sourceDir}"`);
  }

  let sourceDirReal: string;
  try {
    sourceDirReal = realpathSync(sourceDir);
  } catch (err) {
    return {
      sourceDir,
      settingsImported,
      projectsImported,
      sessionsImported,
      messagesImported,
      memoriesImported,
      calendarEventsImported,
      permissionRulesImported,
      knowledgeNodesImported,
      knowledgeEdgesImported,
      skillsImported,
      templatesImported,
      bookmarksImported,
      schedulesImported,
      workflowsImported,
      occasionsImported,
      watchersImported,
      channelsImported,
      ownerProfileImported,
      warnings: [redactLocalText(`Could not access v3 directory "${sourceDir}": ${safeErrorSummary(err)}`)],
    };
  }
  const normSourceReal = sourceDirReal.length > 1 ? sourceDirReal.replace(/\/+$/, '') : sourceDirReal;
  const normSourceLex = resolve(sourceDir).length > 1 ? resolve(sourceDir).replace(/\/+$/, '') : resolve(sourceDir);
  const homeResolved = resolve(homedir());
  let homeReal = homeResolved;
  try { homeReal = realpathSync(homeResolved); } catch { /* ignore */ }
  const tmpResolved = resolve(tmpdir());
  let tmpReal = tmpResolved;
  try { tmpReal = realpathSync(tmpResolved); } catch { /* ignore */ }
  const activeV4Dirs = new Set<string>(collectActiveV4DataDirs(options.activeDataDir));
  const sinkDbFilename = typeof options.sink.db.filename === 'string' ? options.sink.db.filename.trim() : '';
  if (sinkDbFilename && sinkDbFilename !== ':memory:') {
    activeV4Dirs.add(dirname(resolve(sinkDbFilename)));
  }
  const activeV4Variants: string[] = [];
  for (const dir of activeV4Dirs) {
    for (const variant of resolvePathVariants(dir)) {
      if (!activeV4Variants.includes(variant)) activeV4Variants.push(variant);
    }
  }
  for (const candidate of [normSourceLex, normSourceReal]) {
    if (
      FORBIDDEN_SYSTEM_ROOTS.has(candidate)
      || FORBIDDEN_SYSTEM_PREFIXES.some((prefix) => candidate.startsWith(prefix))
      || candidate === homeResolved
      || candidate === homeReal
      || candidate === tmpResolved
      || candidate === tmpReal
      || isSensitiveHomeSubpath(candidate)
    ) {
      throw new Error(`Refused unsafe v3 sourceDir: "${sourceDir}"`);
    }
    const gvVer = isInsideGoodVibesVersionedDir(candidate);
    if (gvVer.inside && !gvVer.isExactV3) {
      throw new Error(`Refused versioned GoodVibes directory as v3 sourceDir: "${sourceDir}"`);
    }
    for (const activeCand of activeV4Variants) {
      if (isPathEqualOrInside(activeCand, candidate)) {
        throw new Error(`Refused active GoodVibes v4 data directory as v3 sourceDir: "${sourceDir}"`);
      }
    }
  }
  const safeFile = (fullPath: string): boolean => isSafeContainedFile(sourceDirReal, sourceDirReal, fullPath);
  const safeDir = (fullPath: string): boolean => isSafeContainedDir(sourceDirReal, sourceDirReal, fullPath);
  const readSafeText = (fullPath: string, maxBytes = MAX_IMPORT_JSON_OR_MD_BYTES): string =>
    readBoundedContainedTextFile(sourceDirReal, sourceDirReal, fullPath, maxBytes);
  const resolveSrc = (...parts: string[]): string => join(sourceDirReal, ...parts);

  // Warn explicitly if v3 encrypted secrets exist (never auto-decrypted across major versions)
  for (const rel of [join('daemon', 'secrets.enc'), join('shared', 'secrets.enc'), 'secrets.enc']) {
    if (safeFile(resolveSrc(rel))) {
      warnings.push(
        `Detected v3 encrypted secrets (${rel}); secrets are intentionally not auto-migrated across versions. Re-add API keys via "goodvibes secrets set <KEY>" or WebUI Settings.`,
      );
      break;
    }
  }

  // 1. Settings across real v3 tiers AND flat settings.json/config.json — map known v4 keys cleanly
  //    Idempotent, atomic, & fail-safe: compute merged `v3.*`, `permissions.mode`, and theme values
  //    across ALL v3 settings files in memory before committing in a single SQLite transaction so
  //    interrupted retries can NEVER corrupt `permissions.mode` precedence, never clobber existing v4
  //    settings, and never downgrade default (`jev-decides`) or stricter v4 modes.
  const existingV4PermMode = options.sink.getSetting<string | undefined>('permissions.mode', undefined);
  const hadV4PermMode = existingV4PermMode !== undefined;
  let currentPermMode = existingV4PermMode;
  let pendingPermMode: string | undefined;
  const hadUiTheme = options.sink.getSetting<string | undefined>('ui.theme', undefined) !== undefined;
  const hadDisplayTheme = options.sink.getSetting<string | undefined>('display.theme', undefined) !== undefined;
  let pendingUiTheme: string | undefined;
  let pendingDisplayTheme: string | undefined;
  const pendingV3Settings = new Map<string, unknown>();
  const settingPaths = [
    'settings.json',
    'config.json',
    join('shared', 'settings.json'),
    join('daemon', 'settings.json'),
    join('tui', 'settings.json'),
    join('agent', 'settings.json'),
  ];
  for (const rel of settingPaths) {
    const cfg = readJsonRecordSafe(sourceDirReal, sourceDirReal, resolveSrc(rel));
    if (!cfg) continue;
    for (const [k, v] of Object.entries(cfg)) {
      if (SENSITIVE_SETTING_RE.test(k)) continue;
      const safeVal = sanitizeSettingValue(v);
      const v3Key = `v3.${k}`;
      if (!pendingV3Settings.has(v3Key) && options.sink.getSetting<unknown>(v3Key, undefined) === undefined) {
        pendingV3Settings.set(v3Key, safeVal);
      }
      if (k === 'permissions' && safeVal && typeof safeVal === 'object') {
        const rawMode = (safeVal as Record<string, unknown>)['mode'];
        if (typeof rawMode === 'string') {
          const normalized = normalizeV3PermissionMode(rawMode);
          if (normalized) {
            const baselineStrictness = currentPermMode
              ? (PERMISSION_MODE_STRICTNESS[currentPermMode] ?? DEFAULT_V4_PERMISSION_MODE_STRICTNESS)
              : DEFAULT_V4_PERMISSION_MODE_STRICTNESS;
            const nextStrictness = PERMISSION_MODE_STRICTNESS[normalized] ?? 0;
            if (!hadV4PermMode && nextStrictness >= DEFAULT_V4_PERMISSION_MODE_STRICTNESS && (currentPermMode === undefined || nextStrictness > baselineStrictness)) {
              pendingPermMode = normalized;
              currentPermMode = normalized;
            } else if (currentPermMode !== normalized) {
              addWarning(
                `Preserved ${currentPermMode ? `existing permissions.mode "${currentPermMode}"` : 'default permissions.mode "jev-decides"'} instead of downgrading to v3 mode "${normalized}" from ${rel}.`,
              );
            }
          }
        }
      }
      if (k === 'theme' && typeof safeVal === 'string') {
        if (!hadUiTheme) pendingUiTheme = safeVal;
        if (!hadDisplayTheme) pendingDisplayTheme = safeVal;
      }
      if (k === 'display' && safeVal && typeof safeVal === 'object') {
        const dTheme = (safeVal as Record<string, unknown>)['theme'];
        if (typeof dTheme === 'string') {
          if (!hadUiTheme) pendingUiTheme = dTheme;
          if (!hadDisplayTheme) pendingDisplayTheme = dTheme;
        }
      }
    }
  }
  if (
    pendingV3Settings.size > 0
    || pendingPermMode !== undefined
    || pendingUiTheme !== undefined
    || pendingDisplayTheme !== undefined
  ) {
    let txSettingsImported = 0;
    const commitSettingsTx = options.sink.db.transaction(() => {
      for (const [v3Key, safeVal] of pendingV3Settings) {
        options.sink.setSetting(v3Key, safeVal);
        txSettingsImported += 1;
      }
      if (pendingPermMode !== undefined) {
        options.sink.setSetting('permissions.mode', pendingPermMode);
      }
      if (pendingUiTheme !== undefined) {
        options.sink.setSetting('ui.theme', pendingUiTheme);
      }
      if (pendingDisplayTheme !== undefined) {
        options.sink.setSetting('display.theme', pendingDisplayTheme);
      }
    });
    commitSettingsTx();
    settingsImported += txSettingsImported;
  }

  // 2. Workspaces / projects (includes real v3 `shared/workspace-registrations.json`)
  const existingProjects = options.sink.listProjects();
  const existingByPath = new Map(existingProjects.map((p) => [p.path, p.id]));
  const existingById = new Map(existingProjects.map((p) => [p.id, p.path]));
  const importedProjectIds = new Map<string, string>();
  const projectPaths = [
    'projects.json',
    'workspaces.json',
    join('shared', 'workspace-registrations.json'),
    join('shared', 'workspaces.json'),
    join('shared', 'projects.json'),
    join('daemon', 'workspaces.json'),
  ];
  for (const rel of projectPaths) {
    const full = resolveSrc(rel);
    if (!safeFile(full)) continue;
    try {
      const parsed = JSON.parse(readSafeText(full)) as unknown;
      const list = extractBoundedArrayFromJson(parsed, ['registrations', 'workspaces', 'projects'], rel, addWarning);
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const r = item as Record<string, unknown>;
        const rawRootPath = typeof r['rootPath'] === 'string'
          ? r['rootPath']
          : typeof r['path'] === 'string'
            ? r['path']
            : typeof r['cwd'] === 'string'
              ? r['cwd']
              : undefined;
        if (!rawRootPath) continue;
        let rootPath: string;
        try {
          rootPath = validateImportedWorkspaceRoot(
            rawRootPath,
            sourceDir,
            sourceDirReal,
            'imported project root',
            activeV4Variants,
          );
        } catch (err) {
          addWarning(
            `Skipped unsafe v3 project root "${rawRootPath}" in ${rel}: ${safeErrorSummary(err)}`,
          );
          continue;
        }
        const existingProjectId = existingByPath.get(rootPath) ?? existingByPath.get(rawRootPath);
        if (existingProjectId !== undefined) {
          // Idempotent: never overwrite existing v4 project metadata on re-import
          importedProjectIds.set(rootPath, existingProjectId);
          continue;
        }
        const rawId = typeof r['id'] === 'string' && r['id'].trim() ? r['id'].trim() : undefined;
        let id = rawId ?? deterministicId('proj', rootPath);
        // Never allow an imported v3 project to collide with and overwrite an existing v4 project ID
        // (which would overwrite its path/metadata and mutate `allowedWorkspaceRoots`).
        if (existingById.has(id)) {
          const namespaced = rawId
            ? (rawId.startsWith('v3_') ? deterministicId('proj', `${rawId}:${rootPath}`) : `v3_${rawId}`)
            : deterministicId('proj', `${id}:${rootPath}`);
          id = existingById.has(namespaced) ? deterministicId('proj', `${id}:${rootPath}`) : namespaced;
        }
        if (existingById.has(id)) {
          addWarning(`Skipped v3 project "${rootPath}" in ${rel}: colliding project id`);
          continue;
        }
        const label = typeof r['name'] === 'string'
          ? redactLocalText(r['name'])
          : typeof r['label'] === 'string'
            ? redactLocalText(r['label'])
            : basename(rootPath);
        const now = Date.now();
        options.sink.commit([{
          event: {
            type: 'project.upserted',
            project: {
              id,
              name: label,
              path: rootPath,
              createdAt: typeof r['createdAt'] === 'number' ? r['createdAt'] : now,
              updatedAt: now,
            },
          },
        }]);
        existingByPath.set(rootPath, id);
        existingById.set(id, rootPath);
        importedProjectIds.set(rootPath, id);
        projectsImported += 1;
      }
    } catch (err) {
      addWarning(`Could not parse ${rel}: ${safeErrorSummary(err)}`);
    }
  }

  // 3. Sessions & Companion Chats (namespaces explicit IDs per-session & deduplicates append-only edits)
  const chatDirs = [
    'chats',
    'sessions',
    join('companion-chat', 'sessions'),
    join('tui', 'sessions'),
    join('agent', 'sessions'),
  ];
  const seenSessions = new Set<string>();
  let warnedPlaceholderDefaultProject = false;
  for (const sub of chatDirs) {
    const dir = resolveSrc(sub);
    if (!safeDir(dir)) continue;
    let files: string[];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort();
    } catch {
      continue;
    }
    if (files.length > MAX_IMPORT_DIR_ENTRIES) {
      warnings.push(`Truncated session listing in ${sub} at ${MAX_IMPORT_DIR_ENTRIES} files`);
      files = files.slice(0, MAX_IMPORT_DIR_ENTRIES);
    }
    const surfaceTag = sub.replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '');
    for (const file of files) {
      const fullChat = join(dir, file);
      if (!safeFile(fullChat)) continue;
      const stem = basename(file, '.jsonl');
      let sessionId = `v3_${stem}`;
      if (seenSessions.has(sessionId)) {
        sessionId = `v3_${surfaceTag}_${stem}`;
      }
      if (seenSessions.has(sessionId)) continue;
      const meta = readJsonRecordSafe(sourceDirReal, sourceDirReal, join(dir, `${stem}.meta.json`));
      const metaTitle = typeof meta?.['title'] === 'string' ? redactLocalText(meta['title']) : `Imported: ${stem}`;
      let rawChatContent: string;
      try {
        rawChatContent = readSafeText(fullChat, MAX_IMPORT_JSONL_BYTES);
      } catch (err) {
        addWarning(`Could not read ${join(sub, file)}: ${safeErrorSummary(err)}`);
        continue;
      }
      let rawLines = rawChatContent.split('\n').filter((l) => l.trim());
      if (rawLines.length === 0) continue;
      if (rawLines.length > MAX_IMPORT_JSONL_LINES) {
        warnings.push(`Truncated ${join(sub, file)} at ${MAX_IMPORT_JSONL_LINES} JSONL lines`);
        rawLines = rawLines.slice(0, MAX_IMPORT_JSONL_LINES);
      }

      const dedupedMessages = new Map<string, {
        readonly id: string;
        readonly role: 'user' | 'assistant' | 'system';
        readonly content: string;
        readonly createdAt: number;
      }>();
      let seqIdx = 0;
      for (const line of rawLines) {
        try {
          const parsedRow = JSON.parse(line) as Record<string, unknown>;
          const row = (parsedRow['m'] && typeof parsedRow['m'] === 'object' ? parsedRow['m'] : parsedRow) as Record<string, unknown>;
          const role = row['role'] === 'user' || row['role'] === 'assistant' || row['role'] === 'system'
            ? row['role']
            : undefined;
          const rawContent = typeof row['content'] === 'string' ? row['content'] : typeof row['text'] === 'string' ? row['text'] : undefined;
          if (!role || !rawContent) continue;
          seqIdx += 1;
          // Derive collision-free per-session message IDs via null-delimited hash so underscore-bearing
          // session stems (`foo` vs `foo_bar`) and message IDs (`bar_1` vs `1`) can NEVER collide.
          const rawMsgId = typeof row['id'] === 'string' && row['id'].trim() ? row['id'].trim() : undefined;
          const msgId = rawMsgId !== undefined
            ? deterministicId('msg', `${sessionId}\0id\0${rawMsgId}`)
            : deterministicId('msg', `${sessionId}\0seq\0${seqIdx}`);
          const createdAt = typeof row['createdAt'] === 'number'
            ? row['createdAt']
            : typeof parsedRow['ts'] === 'number'
              ? parsedRow['ts']
              : Date.now();
          dedupedMessages.set(msgId, {
            id: msgId,
            role,
            content: redactLocalText(rawContent),
            createdAt,
          });
        } catch {
          warnings.push(`Skipped malformed JSONL line in ${file}`);
        }
      }
      if (dedupedMessages.size === 0) continue;

      const now = Date.now();
      let firstProject = importedProjectIds.values().next().value;
      if (!firstProject) {
        // Never register `sourceDir` (e.g. `~/.goodvibes` or `~/.goodvibes/v3`) as a v4 project
        // workspace, as `sink.listProjects()` feeds non-admin workspace containment. Attach
        // orphaned v3 sessions to the logical placeholder ID without upserting a project row.
        firstProject = 'proj_v3_default';
        if (!warnedPlaceholderDefaultProject) {
          warnedPlaceholderDefaultProject = true;
          warnings.push(
            'Imported v3 sessions without a valid workspace registration were attached to placeholder projectId "proj_v3_default" without registering the v3 state directory as a workspace.',
          );
        }
      }

      const existingSession = options.sink.getSessionDetail(sessionId);
      const sessionEvents: Array<Parameters<EventSink['commit']>[0][number]> = [];
      let createdNewSession = false;
      if (!existingSession) {
        sessionEvents.push({
          event: {
            type: 'session.created',
            session: {
              id: sessionId,
              projectId: firstProject,
              title: metaTitle,
              driverId: 'native',
              status: 'idle',
              activeTurnId: null,
              createdAt: now,
              updatedAt: now,
            },
          },
        });
        createdNewSession = true;
      }
      seenSessions.add(sessionId);

      const existingMsgIds = new Set(existingSession?.messages.map((m) => m.id) ?? []);
      let newMessagesForSession = 0;
      for (const msg of dedupedMessages.values()) {
        if (existingMsgIds.has(msg.id)) continue;
        sessionEvents.push({
          event: {
            type: 'message.upserted',
            message: {
              id: msg.id,
              sessionId,
              role: msg.role,
              content: msg.content,
              deliveryState: 'sent',
              createdAt: msg.createdAt,
              updatedAt: msg.createdAt,
            },
          },
        });
        existingMsgIds.add(msg.id);
        newMessagesForSession += 1;
      }
      if (sessionEvents.length > 0) {
        options.sink.commit(sessionEvents);
        if (createdNewSession) sessionsImported += 1;
        messagesImported += newMessagesForSession;
      }
    }
  }

  // 4. Read-only import of v3 memories & knowledge graph (`shared/memory.sqlite` + `shared/knowledge.sqlite`)
  const ensureMemoryTable = (): void => {
    options.sink.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_memories (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        scope_id TEXT,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  };
  const ensureKnowledgeTables = (): void => {
    options.sink.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_knowledge_nodes (
        id TEXT PRIMARY KEY,
        space TEXT NOT NULL,
        slug TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        source_uri TEXT,
        revision INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL,
        UNIQUE(space, slug)
      );
      CREATE TABLE IF NOT EXISTS mod_knowledge_edges (
        id TEXT PRIMARY KEY,
        from_id TEXT NOT NULL REFERENCES mod_knowledge_nodes(id) ON DELETE CASCADE,
        to_id TEXT NOT NULL REFERENCES mod_knowledge_nodes(id) ON DELETE CASCADE,
        relation TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  };

  for (const sqliteRel of [
    join('shared', 'memory.sqlite'),
    join('shared', 'knowledge.sqlite'),
    join('daemon', 'knowledge-wiki.sqlite'),
    join('daemon', 'knowledge-home-graph.sqlite'),
    join('daemon', 'knowledge-agent.sqlite'),
  ]) {
    const dbFile = resolveSrc(sqliteRel);
    if (!safeFile(dbFile)) continue;
    let staged: { readonly db: Database; readonly cleanup: () => void } | null = null;
    try {
      staged = openReadOnlyStagedSqlite(sourceDirReal, sourceDirReal, dbFile);
      const srcDb = staged.db;
      const masterTables = srcDb
        .query<{ name: string; sql: string | null }, []>("SELECT name, sql FROM sqlite_master WHERE type='table'")
        .all();
      const tables = new Set<string>();
      for (const tbl of masterTables) {
        if (typeof tbl.sql === 'string' && /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(tbl.sql)) {
          addWarning(`Skipped untrusted SQLite virtual table "${tbl.name}" in ${sqliteRel}`);
          continue;
        }
        tables.add(tbl.name);
      }

      const memTable = tables.has('memory_records') ? 'memory_records' : tables.has('memories') ? 'memories' : undefined;
      if (memTable) ensureMemoryTable();
      if (tables.has('knowledge_nodes')) ensureKnowledgeTables();

      let extractedBytes = 0;
      let hitByteCap = false;
      let txMemoriesImported = 0;
      let txKnowledgeNodesImported = 0;
      let txKnowledgeEdgesImported = 0;
      const importSqliteTx = options.sink.db.transaction(() => {
        // 4a. Memories (`memory_records` uses `summary`/`detail` and `project` column; maps v3 `workspace` scope -> v4 `project`)
        if (memTable) {
          const safeCols = selectNonGeneratedAllowedColumns(srcDb, memTable, MEMORY_TABLE_ALLOWED_COLS);
          if (safeCols.length === 0) {
            addWarning(`Skipped ${sqliteRel} (${memTable}): no safe non-generated columns found`);
          } else {
            const colListSql = safeCols.map((c) => `"${c}"`).join(', ');
            const query = srcDb.query<Record<string, unknown>, [number]>(`SELECT ${colListSql} FROM "${memTable}" LIMIT ?`);
            const insert = options.sink.db.query(
              'INSERT OR IGNORE INTO mod_memories (id, scope, scope_id, title, content, tags_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
            );
            let idx = 0;
            for (const r of query.iterate(MAX_IMPORT_SQLITE_ROWS)) {
              extractedBytes += estimateRowExtractedBytes(r);
              if (extractedBytes > MAX_IMPORT_SQLITE_EXTRACTED_BYTES) {
                hitByteCap = true;
                addWarning(`Truncated ${sqliteRel} (${memTable}) import at ${MAX_IMPORT_SQLITE_EXTRACTED_BYTES} extracted bytes`);
                break;
              }
              const detail = typeof r['detail'] === 'string' && r['detail'].trim()
                ? r['detail'].trim()
                : typeof r['content'] === 'string' && r['content'].trim()
                  ? r['content'].trim()
                  : typeof r['body'] === 'string' && r['body'].trim()
                    ? r['body'].trim()
                    : typeof r['summary'] === 'string' && r['summary'].trim()
                      ? r['summary'].trim()
                      : '';
              if (!detail) {
                idx += 1;
                continue;
              }
              const rawTitle = typeof r['summary'] === 'string' && r['summary'].trim()
                ? r['summary'].trim()
                : typeof r['title'] === 'string' && r['title'].trim()
                  ? r['title'].trim()
                  : detail.split('\n')[0]!.slice(0, 80);
              const id = typeof r['id'] === 'string' && r['id'].trim()
                ? `v3_${r['id'].trim()}`
                : deterministicId('mem', `${sqliteRel}:${idx}:${rawTitle}:${detail}`);
              const rawScope = typeof r['scope'] === 'string' ? r['scope'].trim().toLowerCase() : 'global';
              const scope = rawScope === 'workspace' || rawScope === 'project'
                ? 'project'
                : rawScope === 'session'
                  ? 'session'
                  : 'global';
              const scopeId = typeof r['scope_id'] === 'string' && r['scope_id'].trim()
                ? r['scope_id'].trim()
                : typeof r['scopeId'] === 'string' && r['scopeId'].trim()
                  ? r['scopeId'].trim()
                  : typeof r['project'] === 'string' && r['project'].trim()
                    ? r['project'].trim()
                    : null;
              let tags: string[] = ['v3-import'];
              const rawTags = r['tags_json'] ?? r['tags'];
              if (typeof rawTags === 'string') {
                try {
                  const parsedTags = JSON.parse(rawTags) as unknown;
                  if (Array.isArray(parsedTags)) {
                    tags = [...new Set(['v3-import', ...parsedTags.filter((t): t is string => typeof t === 'string').map((t) => redactLocalText(t))])];
                  }
                } catch {
                  const split = rawTags.split(',').map((s) => redactLocalText(s.trim())).filter(Boolean);
                  tags = [...new Set(['v3-import', ...split])];
                }
              }
              const updatedAt = typeof r['updated_at'] === 'number'
                ? r['updated_at']
                : typeof r['updatedAt'] === 'number'
                  ? r['updatedAt']
                  : Date.now();
              const res = insert.run(id, scope, scopeId, redactLocalText(rawTitle), redactLocalText(detail), JSON.stringify(tags), updatedAt);
              if (res.changes > 0) txMemoriesImported += 1;
              idx += 1;
            }
            if (!hitByteCap && idx >= MAX_IMPORT_SQLITE_ROWS) {
              addWarning(`Truncated ${sqliteRel} (${memTable}) import at ${MAX_IMPORT_SQLITE_ROWS} rows`);
            }
          }
        }

        // 4b. Knowledge graph nodes & edges (handles real v3 `kind` column & per-DB spaces without FK failures)
        if (!hitByteCap && tables.has('knowledge_nodes')) {
          const safeNodeCols = selectNonGeneratedAllowedColumns(srcDb, 'knowledge_nodes', KNOWLEDGE_NODES_ALLOWED_COLS);
          if (safeNodeCols.length === 0) {
            addWarning(`Skipped ${sqliteRel} (knowledge_nodes): no safe non-generated columns found`);
          } else {
            const dbSpace = knowledgeDbSpacePrefix(sqliteRel);
            const nodeIdMap = new Map<string, string>();
            const nodeQuery = srcDb.query<Record<string, unknown>, [number]>(
              `SELECT ${safeNodeCols.map((c) => `"${c}"`).join(', ')} FROM "knowledge_nodes" LIMIT ?`,
            );
            const insertNode = options.sink.db.query(
              'INSERT OR IGNORE INTO mod_knowledge_nodes (id, space, slug, title, body, source_uri, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            );
            const lookupNode = options.sink.db.query<{ id: string }, [string, string, string]>(
              'SELECT id FROM mod_knowledge_nodes WHERE id = ? OR (space = ? AND slug = ?) LIMIT 1',
            );
            let idx = 0;
            for (const n of nodeQuery.iterate(MAX_IMPORT_SQLITE_ROWS)) {
              extractedBytes += estimateRowExtractedBytes(n);
              if (extractedBytes > MAX_IMPORT_SQLITE_EXTRACTED_BYTES) {
                hitByteCap = true;
                addWarning(`Truncated ${sqliteRel} (knowledge_nodes) import at ${MAX_IMPORT_SQLITE_EXTRACTED_BYTES} extracted bytes`);
                break;
              }
              const title = typeof n['title'] === 'string' && n['title'].trim() ? n['title'].trim() : `node_${idx + 1}`;
              const explicitSpace = typeof n['space'] === 'string' && n['space'].trim() ? n['space'].trim() : '';
              const rawKind = typeof n['kind'] === 'string' && n['kind'].trim() ? n['kind'].trim() : '';
              const space = explicitSpace
                ? explicitSpace
                : rawKind
                  ? (dbSpace === 'default' ? rawKind : `${dbSpace}:${rawKind}`)
                  : dbSpace;
              const slug = typeof n['slug'] === 'string' && n['slug'].trim() ? n['slug'].trim() : slugify(title);
              const origId = typeof n['id'] === 'string' && n['id'].trim() ? n['id'].trim() : `${space}:${slug}:${idx}`;
              const rawNodeId = typeof n['id'] === 'string' && n['id'].trim() ? n['id'].trim() : '';
              const newId = rawNodeId
                ? (dbSpace === 'default' || dbSpace === 'memory' ? `v3_${rawNodeId}` : `v3_${dbSpace}_${rawNodeId}`)
                : deterministicId('kn', `${sqliteRel}:${origId}`);
              const body = typeof n['body'] === 'string'
                ? n['body']
                : typeof n['content'] === 'string'
                  ? n['content']
                  : typeof n['summary'] === 'string'
                    ? n['summary']
                    : '';
              const rawSourceUri = typeof n['source_uri'] === 'string' && n['source_uri'].trim() ? n['source_uri'].trim() : null;
              const sourceUri = rawSourceUri ? (sanitizeHttpUrl(rawSourceUri) ?? redactLocalText(rawSourceUri)) : null;
              const revision = typeof n['revision'] === 'number' ? n['revision'] : 1;
              const updatedAt = typeof n['updated_at'] === 'number' ? n['updated_at'] : Date.now();
              const res = insertNode.run(newId, space, slug, redactLocalText(title), redactLocalText(body), sourceUri, revision, updatedAt);
              if (res.changes > 0) {
                nodeIdMap.set(origId, newId);
                txKnowledgeNodesImported += 1;
              } else {
                const existing = lookupNode.get(newId, space, slug);
                if (existing) {
                  nodeIdMap.set(origId, existing.id);
                }
              }
              idx += 1;
            }
            if (!hitByteCap && idx >= MAX_IMPORT_SQLITE_ROWS) {
              addWarning(`Truncated ${sqliteRel} (knowledge_nodes) import at ${MAX_IMPORT_SQLITE_ROWS} rows`);
            }
            if (!hitByteCap && tables.has('knowledge_edges')) {
              const safeEdgeCols = selectNonGeneratedAllowedColumns(srcDb, 'knowledge_edges', KNOWLEDGE_EDGES_ALLOWED_COLS);
              if (safeEdgeCols.length > 0) {
                const edgeQuery = srcDb.query<Record<string, unknown>, [number]>(
                  `SELECT ${safeEdgeCols.map((c) => `"${c}"`).join(', ')} FROM "knowledge_edges" LIMIT ?`,
                );
                const insertEdge = options.sink.db.query(
                  'INSERT OR IGNORE INTO mod_knowledge_edges (id, from_id, to_id, relation, created_at) VALUES (?, ?, ?, ?, ?)',
                );
                let edgeIdx = 0;
                for (const e of edgeQuery.iterate(MAX_IMPORT_SQLITE_ROWS)) {
                  extractedBytes += estimateRowExtractedBytes(e);
                  if (extractedBytes > MAX_IMPORT_SQLITE_EXTRACTED_BYTES) {
                    hitByteCap = true;
                    addWarning(`Truncated ${sqliteRel} (knowledge_edges) import at ${MAX_IMPORT_SQLITE_EXTRACTED_BYTES} extracted bytes`);
                    break;
                  }
                  const fromOrig = typeof e['from_id'] === 'string' ? e['from_id'] : typeof e['source_id'] === 'string' ? e['source_id'] : '';
                  const toOrig = typeof e['to_id'] === 'string' ? e['to_id'] : typeof e['target_id'] === 'string' ? e['target_id'] : '';
                  const fromId = nodeIdMap.get(fromOrig);
                  const toId = nodeIdMap.get(toOrig);
                  if (!fromId || !toId) {
                    edgeIdx += 1;
                    continue;
                  }
                  const relation = typeof e['relation'] === 'string' ? e['relation'] : typeof e['kind'] === 'string' ? e['kind'] : 'related';
                  const rawEdgeId = typeof e['id'] === 'string' && e['id'].trim() ? e['id'].trim() : '';
                  const edgeId = rawEdgeId
                    ? (dbSpace === 'default' || dbSpace === 'memory' ? `v3_${rawEdgeId}` : `v3_${dbSpace}_${rawEdgeId}`)
                    : deterministicId('ke', `${sqliteRel}:${fromId}:${toId}:${relation}:${edgeIdx}`);
                  const createdAt = typeof e['created_at'] === 'number' ? e['created_at'] : Date.now();
                  const res = insertEdge.run(edgeId, fromId, toId, redactLocalText(relation), createdAt);
                  if (res.changes > 0) txKnowledgeEdgesImported += 1;
                  edgeIdx += 1;
                }
                if (!hitByteCap && edgeIdx >= MAX_IMPORT_SQLITE_ROWS) {
                  addWarning(`Truncated ${sqliteRel} (knowledge_edges) import at ${MAX_IMPORT_SQLITE_ROWS} rows`);
                }
              }
            }
          }
        }
      });
      importSqliteTx();
      memoriesImported += txMemoriesImported;
      knowledgeNodesImported += txKnowledgeNodesImported;
      knowledgeEdgesImported += txKnowledgeEdgesImported;
    } catch (err) {
      addWarning(`Could not import ${sqliteRel}: ${safeErrorSummary(err)}`);
    } finally {
      staged?.cleanup();
    }
  }

  // 5. Calendar events (`daemon/calendar/events.json`, `agent/calendar/events.json` — supports `{ version, events }` and arrays)
  for (const calRel of [join('daemon', 'calendar', 'events.json'), join('agent', 'calendar', 'events.json')]) {
    const v3CalPath = resolveSrc(calRel);
    if (!safeFile(v3CalPath)) continue;
    try {
      const parsed = JSON.parse(readSafeText(v3CalPath)) as unknown;
      const list = extractBoundedArrayFromJson(parsed, ['events', 'items'], calRel, addWarning);
      if (list.length > 0) {
        options.sink.db.exec(`
          CREATE TABLE IF NOT EXISTS mod_calendar_events (
            id TEXT PRIMARY KEY,
            calendar_id TEXT NOT NULL,
            title TEXT NOT NULL,
            start_ms INTEGER NOT NULL,
            end_ms INTEGER NOT NULL,
            start_iso TEXT NOT NULL,
            end_iso TEXT NOT NULL,
            location TEXT,
            notes TEXT
          );
        `);
        const insert = options.sink.db.query(
          'INSERT OR IGNORE INTO mod_calendar_events (id, calendar_id, title, start_ms, end_ms, start_iso, end_iso, location, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        );
        let txCalendarEventsImported = 0;
        const tx = options.sink.db.transaction(() => {
          for (let idx = 0; idx < list.length; idx += 1) {
            const item = list[idx];
            if (!item || typeof item !== 'object') continue;
            const r = item as Record<string, unknown>;
            const title = typeof r['title'] === 'string' ? redactLocalText(r['title']) : '';
            const startIso = typeof r['startIso'] === 'string' ? r['startIso'] : typeof r['start'] === 'string' ? r['start'] : '';
            const endIso = typeof r['endIso'] === 'string' ? r['endIso'] : typeof r['end'] === 'string' ? r['end'] : '';
            const startMs = Date.parse(startIso);
            if (!title || !Number.isFinite(startMs)) continue;
            const parsedEnd = endIso ? Date.parse(endIso) : startMs + 3_600_000;
            const endMs = Number.isFinite(parsedEnd) && parsedEnd >= startMs ? parsedEnd : startMs + 3_600_000;
            const id = typeof r['id'] === 'string' && r['id'].trim()
              ? `v3_${r['id'].trim()}`
              : deterministicId('cal', `${calRel}:${idx}:${title}:${startMs}:${endMs}`);
            const calendarId = typeof r['calendarId'] === 'string' && r['calendarId'].trim() ? r['calendarId'].trim() : 'primary';
            const location = typeof r['location'] === 'string' && r['location'].trim() ? redactLocalText(r['location'].trim()) : null;
            const notes = typeof r['notes'] === 'string' && r['notes'].trim()
              ? redactLocalText(r['notes'].trim())
              : typeof r['description'] === 'string' && r['description'].trim()
                ? redactLocalText(r['description'].trim())
                : null;
            const res = insert.run(id, calendarId, title, startMs, endMs, new Date(startMs).toISOString(), new Date(endMs).toISOString(), location, notes);
            if (res.changes > 0) txCalendarEventsImported += 1;
          }
        });
        tx();
        calendarEventsImported += txCalendarEventsImported;
      }
    } catch (err) {
      addWarning(`Could not import v3 calendar events (${calRel}): ${safeErrorSummary(err)}`);
    }
  }

  // 6. Durable Permission Rules (`shared/permission-rules.json`, `tui/permission-rules.json`, `agent/permission-rules.json`)
  const existingRuleIds = new Set(options.sink.listPermissionRules().map((r) => r.id));
  for (const rel of [
    join('shared', 'permission-rules.json'),
    join('tui', 'permission-rules.json'),
    join('agent', 'permission-rules.json'),
    'permission-rules.json',
  ]) {
    const full = resolveSrc(rel);
    if (!safeFile(full)) continue;
    try {
      const parsed = JSON.parse(readSafeText(full)) as unknown;
      const list = extractBoundedArrayFromJson(parsed, ['rules', 'items'], rel, addWarning);
      const pendingRuleIds = new Set<string>();
      let txPermissionRulesImported = 0;
      const tx = options.sink.db.transaction(() => {
        for (let idx = 0; idx < list.length; idx += 1) {
          const item = list[idx];
          if (!item || typeof item !== 'object') continue;
          const r = item as Record<string, unknown>;
          const rawToolName = typeof r['toolName'] === 'string' ? r['toolName'] : typeof r['tool'] === 'string' ? r['tool'] : undefined;
          const toolName = rawToolName?.trim();
          const action = r['action'] === 'allow' || r['action'] === 'deny'
            ? r['action']
            : r['decision'] === 'allow' || r['decision'] === 'deny'
              ? r['decision']
              : undefined;
          if (!toolName || !action) continue;
          // Reject wildcard tool names on `'allow'` rules so imported v3 rules can never install
          // a broad catch-all auto-allow bypass across v4 tools.
          if (action === 'allow' && (toolName === '*' || toolName.includes('*'))) {
            addWarning(`Skipped overly broad wildcard v3 allow permission rule for "${toolName}" in ${rel}`);
            continue;
          }
          if (typeof r['scope'] !== 'string' || !r['scope'].trim()) {
            addWarning(`Skipped v3 permission rule for "${toolName}" in ${rel}: missing scope`);
            continue;
          }
          const rawScope = r['scope'].trim().toLowerCase();
          let scope: 'workspace' | 'session' | 'always';
          if (rawScope === 'workspace' || rawScope === 'project') {
            scope = 'workspace';
          } else if (rawScope === 'session') {
            scope = 'session';
          } else if (rawScope === 'always') {
            scope = 'always';
          } else {
            // Never escalate ephemeral (`once`, `turn`, `request`) or unrecognized scopes to global `'always'`.
            addWarning(`Skipped non-durable or unsupported v3 permission rule scope "${r['scope']}" for "${toolName}" in ${rel}`);
            continue;
          }

          const rawWorkspaceRoot =
            typeof r['workspaceRoot'] === 'string' && r['workspaceRoot'].trim()
              ? r['workspaceRoot'].trim()
              : typeof r['projectRoot'] === 'string' && r['projectRoot'].trim()
                ? r['projectRoot'].trim()
                : typeof r['projectPath'] === 'string' && r['projectPath'].trim()
                  ? r['projectPath'].trim()
                  : rawScope === 'project' && typeof r['path'] === 'string' && r['path'].trim()
                    ? r['path'].trim()
                    : undefined;

          let workspaceRoot: string | undefined;
          if (rawWorkspaceRoot !== undefined) {
            if (action === 'allow') {
              try {
                workspaceRoot = validateImportedWorkspaceRoot(
                  rawWorkspaceRoot,
                  sourceDir,
                  sourceDirReal,
                  'permission rule workspaceRoot',
                  activeV4Variants,
                );
              } catch (err) {
                addWarning(
                  `Skipped v3 permission rule for "${toolName}" in ${rel}: unsafe workspaceRoot "${rawWorkspaceRoot}" (${safeErrorSummary(err)})`,
                );
                continue;
              }
            } else {
              if (
                rawWorkspaceRoot.includes('\0')
                || /[\x00-\x1f\x7f]/.test(rawWorkspaceRoot)
                || !isAbsolute(rawWorkspaceRoot)
                || rawWorkspaceRoot.startsWith('~')
                || rawWorkspaceRoot.includes('$HOME')
                || rawWorkspaceRoot.split(/[\\/]+/).includes('..')
              ) {
                addWarning(
                  `Skipped v3 permission rule for "${toolName}" in ${rel}: unsafe workspaceRoot "${rawWorkspaceRoot}"`,
                );
                continue;
              }
              const normWs = resolve(rawWorkspaceRoot);
              workspaceRoot = normWs.length > 1 ? normWs.replace(/\/+$/, '') : normWs;
            }
          }
          if (scope === 'workspace' && workspaceRoot === undefined) {
            addWarning(`Skipped ${rawScope}-scoped v3 permission rule for "${toolName}" in ${rel}: missing workspaceRoot`);
            continue;
          }

          const rawSessionId = typeof r['sessionId'] === 'string' && r['sessionId'].trim()
            ? r['sessionId'].trim()
            : undefined;
          if (scope === 'session' && rawSessionId === undefined) {
            addWarning(`Skipped session-scoped v3 permission rule for "${toolName}" in ${rel}: missing sessionId`);
            continue;
          }
          // Always normalize imported session IDs to the `v3_` namespace and require session-scoped
          // rules to bind only to an actually imported v3 session (never a live v4 session ID).
          let sessionId: string | undefined;
          if (rawSessionId !== undefined) {
            const normalizedSessionId = rawSessionId.startsWith('v3_') ? rawSessionId : `v3_${rawSessionId}`;
            if (
              scope === 'session'
              && !seenSessions.has(normalizedSessionId)
              && !options.sink.getSessionDetail(normalizedSessionId)
            ) {
              addWarning(
                `Skipped session-scoped v3 permission rule for "${toolName}" in ${rel}: session "${rawSessionId}" was not imported`,
              );
              continue;
            }
            sessionId = normalizedSessionId;
          }

          const commandPrefix = typeof r['commandPrefix'] === 'string' && r['commandPrefix'].trim()
            ? redactLocalText(r['commandPrefix'])
            : undefined;
          const rawPathPrefix = typeof r['pathPrefix'] === 'string' && r['pathPrefix'].trim()
            ? r['pathPrefix'].trim()
            : undefined;
          let pathPrefix: string | undefined;
          if (rawPathPrefix !== undefined) {
            if (
              rawPathPrefix.includes('\0')
              || /[\x00-\x1f\x7f]/.test(rawPathPrefix)
              || rawPathPrefix.startsWith('~')
              || rawPathPrefix.includes('$HOME')
              || rawPathPrefix.split(/[\\/]+/).includes('..')
            ) {
              addWarning(`Skipped v3 permission rule for "${toolName}" in ${rel}: unsafe pathPrefix`);
              continue;
            }
            if (action === 'allow') {
              try {
                pathPrefix = validateImportedWorkspaceRoot(
                  rawPathPrefix,
                  sourceDir,
                  sourceDirReal,
                  'permission rule pathPrefix',
                  activeV4Variants,
                );
              } catch (err) {
                addWarning(
                  `Skipped v3 permission rule for "${toolName}" in ${rel}: unsafe pathPrefix (${safeErrorSummary(err)})`,
                );
                continue;
              }
            } else if (isAbsolute(rawPathPrefix)) {
              const normAbs = resolve(rawPathPrefix);
              pathPrefix = normAbs.length > 1 ? normAbs.replace(/\/+$/, '') : normAbs;
            } else {
              // Preserve clean workspace-relative deny prefixes (e.g. `secrets/`, `./private/keys`)
              const normRel = rawPathPrefix
                .replace(/\\/g, '/')
                .replace(/^(?:\.\/)+/, '')
                .replace(/\/+$/, '');
              if (!normRel || normRel === '.') {
                addWarning(`Skipped v3 permission rule for "${toolName}" in ${rel}: empty relative pathPrefix`);
                continue;
              }
              pathPrefix = normRel;
            }
          }
          const id = typeof r['id'] === 'string' && r['id'].trim()
            ? `v3_${r['id'].trim()}`
            : deterministicId(
                'rule',
                `${rel}:${idx}:${scope}:${sessionId ?? ''}:${workspaceRoot ?? ''}:${toolName}:${action}:${commandPrefix ?? ''}:${pathPrefix ?? ''}`,
              );
          if (existingRuleIds.has(id) || pendingRuleIds.has(id)) continue;
          options.sink.savePermissionRule({
            id,
            scope,
            toolName,
            action,
            ...(sessionId ? { sessionId } : {}),
            ...(workspaceRoot ? { workspaceRoot } : {}),
            ...(commandPrefix ? { commandPrefix } : {}),
            ...(pathPrefix ? { pathPrefix } : {}),
            createdAt: typeof r['createdAt'] === 'number' ? r['createdAt'] : Date.now(),
          });
          pendingRuleIds.add(id);
          txPermissionRulesImported += 1;
        }
      });
      tx();
      for (const id of pendingRuleIds) {
        existingRuleIds.add(id);
      }
      permissionRulesImported += txPermissionRulesImported;
    } catch (err) {
      addWarning(`Could not import ${rel}: ${safeErrorSummary(err)}`);
    }
  }

  // 7. Owner Profile (`daemon/owner-profile.md` / `shared/owner-profile.json`)
  const ownerMdPaths = [join('daemon', 'owner-profile.md'), join('shared', 'owner-profile.md'), 'owner-profile.md'];
  const ownerJsonPaths = [join('daemon', 'owner-profile.json'), join('shared', 'owner-profile.json')];
  const ensureOwnerProfileTable = (): void => {
    options.sink.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_owner_profile (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        display_name TEXT NOT NULL,
        email TEXT,
        phone TEXT,
        timezone TEXT,
        aliases_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  };
  for (const rel of ownerJsonPaths) {
    const rec = readJsonRecordSafe(sourceDirReal, sourceDirReal, resolveSrc(rel));
    if (!rec) continue;
    const displayName = typeof rec['displayName'] === 'string'
      ? rec['displayName']
      : typeof rec['name'] === 'string'
        ? rec['name']
        : '';
    if (!displayName.trim()) continue;
    ensureOwnerProfileTable();
    const aliases = Array.isArray(rec['aliases']) ? rec['aliases'].filter((a): a is string => typeof a === 'string') : [];
    const res = options.sink.db.query(
      'INSERT OR IGNORE INTO mod_owner_profile (id, display_name, email, phone, timezone, aliases_json, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?)',
    ).run(
      redactLocalText(displayName.trim()),
      typeof rec['email'] === 'string' ? redactLocalText(rec['email'].trim()) : null,
      typeof rec['phone'] === 'string' ? redactLocalText(rec['phone'].trim()) : null,
      typeof rec['timezone'] === 'string' ? rec['timezone'].trim() : null,
      JSON.stringify(aliases.map((a) => redactLocalText(a))),
      Date.now(),
    );
    if (res.changes > 0) ownerProfileImported = true;
    break;
  }
  for (const rel of ownerMdPaths) {
    const full = resolveSrc(rel);
    if (!safeFile(full)) continue;
    let md: string;
    try {
      md = readSafeText(full).trim();
    } catch (err) {
      addWarning(`Could not read ${rel}: ${safeErrorSummary(err)}`);
      continue;
    }
    if (!md) continue;
    const safeMd = redactLocalText(md);
    if (options.sink.getSetting<string | undefined>('owner.profileMarkdown', undefined) === undefined) {
      options.sink.setSetting('owner.profileMarkdown', safeMd);
    }
    if (!ownerProfileImported) {
      ensureOwnerProfileTable();
      const nameMatch = /^(?:#\s+|Name:\s*)(.+)$/im.exec(safeMd);
      const emailMatch = /^Email:\s*([^\s]+@[^\s]+)$/im.exec(safeMd);
      const tzMatch = /^Timezone:\s*(.+)$/im.exec(safeMd);
      const res = options.sink.db.query(
        'INSERT OR IGNORE INTO mod_owner_profile (id, display_name, email, phone, timezone, aliases_json, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?)',
      ).run(
        nameMatch?.[1]?.trim() || 'Owner',
        emailMatch?.[1]?.trim() || null,
        null,
        tzMatch?.[1]?.trim() || null,
        '[]',
        Date.now(),
      );
      if (res.changes > 0) ownerProfileImported = true;
    }
    break;
  }

  // 8. Skills (`skills/*.md`, `skills/<name>/SKILL.md`, `shared/skills/...`) -> matches live `mod-skills` SQLite schema
  const ensureSkillsTable = (): void => {
    options.sink.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_skills (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        body TEXT NOT NULL,
        source_path TEXT,
        root_dir TEXT,
        source_tier TEXT,
        updated_at INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        review_state TEXT NOT NULL DEFAULT 'draft',
        triggers_json TEXT NOT NULL DEFAULT '[]',
        tags_json TEXT NOT NULL DEFAULT '[]',
        requires_env_json TEXT NOT NULL DEFAULT '[]',
        requires_cmds_json TEXT NOT NULL DEFAULT '[]'
      );
    `);
    const cols = new Set(
      options.sink.db.query<{ name: string }, []>('PRAGMA table_info(mod_skills)').all().map((c) => c.name),
    );
    if (!cols.has('root_dir')) options.sink.db.exec('ALTER TABLE mod_skills ADD COLUMN root_dir TEXT');
    if (!cols.has('source_tier')) options.sink.db.exec('ALTER TABLE mod_skills ADD COLUMN source_tier TEXT');
    if (!cols.has('enabled')) options.sink.db.exec('ALTER TABLE mod_skills ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1');
    if (!cols.has('review_state')) options.sink.db.exec("ALTER TABLE mod_skills ADD COLUMN review_state TEXT NOT NULL DEFAULT 'draft'");
    if (!cols.has('triggers_json')) options.sink.db.exec("ALTER TABLE mod_skills ADD COLUMN triggers_json TEXT NOT NULL DEFAULT '[]'");
    if (!cols.has('tags_json')) options.sink.db.exec("ALTER TABLE mod_skills ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'");
    if (!cols.has('requires_env_json')) options.sink.db.exec("ALTER TABLE mod_skills ADD COLUMN requires_env_json TEXT NOT NULL DEFAULT '[]'");
    if (!cols.has('requires_cmds_json')) options.sink.db.exec("ALTER TABLE mod_skills ADD COLUMN requires_cmds_json TEXT NOT NULL DEFAULT '[]'");
  };
  const parseFrontmatterList = (rawVal: string | undefined): string[] => {
    if (!rawVal) return [];
    const trimmed = rawVal.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      return trimmed
        .slice(1, -1)
        .split(',')
        .map((s) => s.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean);
    }
    return [trimmed.replace(/^["']|["']$/g, '')].filter(Boolean);
  };
  const resolveImportedSkillGovernance = (
    meta: Readonly<Record<string, string>>,
  ): { readonly reviewState: 'draft' | 'rejected'; readonly sourceTier: 'db'; readonly enabled: number } => {
    // NEVER trust self-attested v3 Markdown frontmatter to grant `source_tier: 'builtin'` or
    // `review_state: 'approved'`. Imported skills are always third-party (`db`) and require
    // explicit owner review (`draft`), unless explicitly marked `rejected`.
    const rawState = (meta['review_state'] ?? meta['reviewstate'] ?? '').trim().toLowerCase();
    const reviewState: 'draft' | 'rejected' = rawState === 'rejected' ? 'rejected' : 'draft';
    const enabled = (meta['enabled'] ?? '').trim().toLowerCase() === 'false' ? 0 : 1;
    return {
      reviewState,
      sourceTier: 'db',
      enabled,
    };
  };
  const skillDirs = ['skills', join('shared', 'skills')];
  for (const sub of skillDirs) {
    const dir = resolveSrc(sub);
    if (!safeDir(dir)) continue;
    let entries: string[];
    try { entries = readdirSync(dir).sort().slice(0, MAX_IMPORT_DIR_ENTRIES); } catch { continue; }
    const candidates: Array<{ name: string; filePath: string }> = [];
    for (const entry of entries) {
      const full = join(dir, entry);
      if (safeFile(full) && entry.endsWith('.md')) {
        candidates.push({ name: basename(entry, '.md'), filePath: full });
      } else if (safeDir(full)) {
        const skillMd = join(full, 'SKILL.md');
        if (safeFile(skillMd)) candidates.push({ name: entry, filePath: skillMd });
      }
    }
    if (candidates.length > 0) {
      ensureSkillsTable();
      const insert = options.sink.db.query(
        `INSERT OR IGNORE INTO mod_skills
         (id, name, description, body, source_path, root_dir, source_tier, updated_at, enabled, review_state, triggers_json, tags_json, requires_env_json, requires_cmds_json)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, '[]', '[]')`,
      );
      let txSkillsImported = 0;
      const tx = options.sink.db.transaction(() => {
        for (const c of candidates) {
          try {
            const raw = readSafeText(c.filePath);
            const { meta, body } = parseMarkdownFrontmatter(raw);
            const name = meta['name'] || c.name;
            const desc = meta['description'] || body.split('\n')[0]?.slice(0, 140) || `Imported skill ${name}`;
            const gov = resolveImportedSkillGovernance(meta);
            const triggers = parseFrontmatterList(meta['triggers']).map((t) => redactLocalText(t));
            const tags = parseFrontmatterList(meta['tags']).map((t) => redactLocalText(t));
            const res = insert.run(
              `v3_skill_${slugify(name)}`,
              redactLocalText(name),
              redactLocalText(desc),
              redactLocalText(body),
              c.filePath,
              gov.sourceTier,
              Date.now(),
              gov.enabled,
              gov.reviewState,
              JSON.stringify(triggers),
              JSON.stringify(tags),
            );
            if (res.changes > 0) txSkillsImported += 1;
          } catch (err) {
            addWarning(`Could not import skill ${basename(c.filePath)}: ${safeErrorSummary(err)}`);
          }
        }
      });
      tx();
      skillsImported += txSkillsImported;
    }
  }

  // 9. Templates (`templates/*.md`, `shared/templates/*.md`, `templates.json`, `shared/templates.json`)
  const ensureTemplatesTable = (): void => {
    options.sink.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'global',
        project_id TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(scope, project_id, name)
      );
    `);
    const cols = new Set(
      options.sink.db.query<{ name: string }, []>('PRAGMA table_info(mod_templates)').all().map((c) => c.name),
    );
    if (!cols.has('scope')) {
      options.sink.db.exec("ALTER TABLE mod_templates ADD COLUMN scope TEXT NOT NULL DEFAULT 'global'");
    }
    if (!cols.has('project_id')) {
      options.sink.db.exec("ALTER TABLE mod_templates ADD COLUMN project_id TEXT NOT NULL DEFAULT ''");
    }
  };
  for (const sub of ['templates', join('shared', 'templates')]) {
    const dir = resolveSrc(sub);
    if (!safeDir(dir)) continue;
    let entries: string[];
    try { entries = readdirSync(dir).filter((f) => f.endsWith('.md') || f.endsWith('.txt')).sort().slice(0, MAX_IMPORT_DIR_ENTRIES); } catch { continue; }
    if (entries.length === 0) continue;
    ensureTemplatesTable();
    const insert = options.sink.db.query(
      'INSERT OR IGNORE INTO mod_templates (id, name, scope, project_id, body, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    let txTemplatesImported = 0;
    const tx = options.sink.db.transaction(() => {
      for (const entry of entries) {
        const fullTpl = join(dir, entry);
        if (!safeFile(fullTpl)) continue;
        const name = basename(entry, extname(entry));
        let body: string;
        try {
          body = readSafeText(fullTpl).trim();
        } catch (err) {
          addWarning(`Could not read template ${join(sub, entry)}: ${safeErrorSummary(err)}`);
          continue;
        }
        if (!body) continue;
        const res = insert.run(`v3_tpl_${slugify(name)}`, redactLocalText(name), 'global', '', redactLocalText(body), Date.now());
        if (res.changes > 0) txTemplatesImported += 1;
      }
    });
    tx();
    templatesImported += txTemplatesImported;
  }
  for (const rel of ['templates.json', join('shared', 'templates.json')]) {
    const full = resolveSrc(rel);
    if (!safeFile(full)) continue;
    try {
      const list = extractBoundedArrayFromJson(JSON.parse(readSafeText(full)), ['templates', 'items'], rel, addWarning);
      if (list.length > 0) {
        ensureTemplatesTable();
        const insert = options.sink.db.query(
          'INSERT OR IGNORE INTO mod_templates (id, name, scope, project_id, body, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        );
        let txTemplatesImported = 0;
        const tx = options.sink.db.transaction(() => {
          for (const item of list) {
            if (!item || typeof item !== 'object') continue;
            const r = item as Record<string, unknown>;
            const name = typeof r['name'] === 'string' ? r['name'].trim() : '';
            const body = typeof r['body'] === 'string' ? r['body'] : typeof r['content'] === 'string' ? r['content'] : '';
            if (!name || !body.trim()) continue;
            const id = typeof r['id'] === 'string' && r['id'].trim() ? `v3_${r['id'].trim()}` : `v3_tpl_${slugify(name)}`;
            const rawScope = typeof r['scope'] === 'string' ? r['scope'].trim().toLowerCase() : 'global';
            const rawProjectId =
              typeof r['projectId'] === 'string'
                ? r['projectId'].trim()
                : typeof r['project_id'] === 'string'
                  ? r['project_id'].trim()
                  : '';
            const scope = rawScope === 'project' || Boolean(rawProjectId) ? 'project' : 'global';
            const projectId = scope === 'project' ? (rawProjectId || 'default') : '';
            const res = insert.run(id, redactLocalText(name), scope, projectId, redactLocalText(body), Date.now());
            if (res.changes > 0) txTemplatesImported += 1;
          }
        });
        tx();
        templatesImported += txTemplatesImported;
      }
    } catch (err) {
      addWarning(`Could not import ${rel}: ${safeErrorSummary(err)}`);
    }
  }

  // 10. Bookmarks (`bookmarks/*.txt`, `bookmarks.json`, `shared/bookmarks.json`) — sanitizes URLs & query params
  const ensureBookmarksTable = (): void => {
    options.sink.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_bookmarks (
        id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        notes TEXT,
        tags_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  };
  const insertSafeBookmark = (id: string, rawUrl: string, rawTitle: string, notes: string | null, tags: string[]): boolean => {
    const safeUrl = sanitizeHttpUrl(rawUrl, false);
    if (!safeUrl) return false;
    ensureBookmarksTable();
    const cleanTags = [...new Set(tags.map((t) => redactLocalText(t.trim()).toLowerCase()).filter(Boolean))];
    const title = redactLocalText(rawTitle.trim()) || safeUrl;
    const res = options.sink.db.query(
      'INSERT OR IGNORE INTO mod_bookmarks (id, url, title, notes, tags_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, safeUrl, title, notes ? redactLocalText(notes) : null, JSON.stringify(cleanTags), Date.now());
    return res.changes > 0;
  };
  for (const sub of ['bookmarks', join('shared', 'bookmarks')]) {
    const dir = resolveSrc(sub);
    if (!safeDir(dir)) continue;
    let entries: string[];
    try { entries = readdirSync(dir).filter((f) => f.endsWith('.txt')).sort().slice(0, MAX_IMPORT_DIR_ENTRIES); } catch { continue; }
    if (entries.length === 0) continue;
    ensureBookmarksTable();
    let txBookmarksImported = 0;
    const tx = options.sink.db.transaction(() => {
      for (const entry of entries) {
        const fullBm = join(dir, entry);
        if (!safeFile(fullBm)) continue;
        let rawBm: string;
        try {
          rawBm = readSafeText(fullBm);
        } catch (err) {
          addWarning(`Could not read bookmark ${join(sub, entry)}: ${safeErrorSummary(err)}`);
          continue;
        }
        const lines = rawBm.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const urlLine = lines.find((l) => /^https?:\/\//i.test(l));
        if (!urlLine) continue;
        const title = basename(entry, '.txt');
        const notes = lines.filter((l) => l !== urlLine).join('\n') || null;
        if (insertSafeBookmark(`v3_bm_${slugify(title)}`, urlLine, title, notes, ['v3-import'])) {
          txBookmarksImported += 1;
        }
      }
    });
    tx();
    bookmarksImported += txBookmarksImported;
  }
  for (const rel of ['bookmarks.json', join('shared', 'bookmarks.json')]) {
    const full = resolveSrc(rel);
    if (!safeFile(full)) continue;
    try {
      const list = extractBoundedArrayFromJson(JSON.parse(readSafeText(full)), ['bookmarks', 'items'], rel, addWarning);
      if (list.length > 0) {
        ensureBookmarksTable();
        let txBookmarksImported = 0;
        const tx = options.sink.db.transaction(() => {
          for (let idx = 0; idx < list.length; idx += 1) {
            const item = list[idx];
            if (!item || typeof item !== 'object') continue;
            const r = item as Record<string, unknown>;
            const url = typeof r['url'] === 'string' ? r['url'] : '';
            const title = typeof r['title'] === 'string' ? r['title'] : url;
            const notes = typeof r['notes'] === 'string' ? r['notes'] : null;
            const tags = Array.isArray(r['tags']) ? r['tags'].filter((t): t is string => typeof t === 'string') : [];
            const id = typeof r['id'] === 'string' && r['id'].trim()
              ? `v3_${r['id'].trim()}`
              : deterministicId('bm', `${rel}:${idx}:${url}:${title}`);
            if (insertSafeBookmark(id, url, title, notes, ['v3-import', ...tags])) {
              txBookmarksImported += 1;
            }
          }
        });
        tx();
        bookmarksImported += txBookmarksImported;
      }
    } catch (err) {
      addWarning(`Could not import ${rel}: ${safeErrorSummary(err)}`);
    }
  }

  // 11. Schedules (`daemon/automation-jobs.json`, `daemon/schedules/jobs.json`, `schedules/jobs.json`, `jobs.json`)
  for (const rel of [
    join('daemon', 'automation-jobs.json'),
    join('daemon', 'schedules', 'jobs.json'),
    join('schedules', 'jobs.json'),
    'jobs.json',
  ]) {
    const full = resolveSrc(rel);
    if (!safeFile(full)) continue;
    try {
      const list = extractBoundedArrayFromJson(JSON.parse(readSafeText(full)), ['jobs', 'schedules', 'items'], rel, addWarning);
      if (list.length > 0) {
        options.sink.db.exec(`
          CREATE TABLE IF NOT EXISTS mod_schedules (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            cron TEXT NOT NULL,
            prompt TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            last_run_at INTEGER,
            created_at INTEGER NOT NULL
          );
        `);
        const insert = options.sink.db.query(
          'INSERT OR IGNORE INTO mod_schedules (id, name, cron, prompt, enabled, last_run_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        );
        let txSchedulesImported = 0;
        const tx = options.sink.db.transaction(() => {
          for (let idx = 0; idx < list.length; idx += 1) {
            const item = list[idx];
            if (!item || typeof item !== 'object') continue;
            const r = item as Record<string, unknown>;
            const name = typeof r['name'] === 'string' ? r['name'].trim() : '';
            const schedObj = r['schedule'] && typeof r['schedule'] === 'object' ? (r['schedule'] as Record<string, unknown>) : null;
            const cron = typeof r['cron'] === 'string'
              ? r['cron'].trim()
              : typeof r['schedule'] === 'string'
                ? r['schedule'].trim()
                : schedObj && typeof schedObj['expr'] === 'string'
                  ? schedObj['expr'].trim()
                  : '';
            const prompt = typeof r['prompt'] === 'string'
              ? r['prompt'].trim()
              : typeof r['command'] === 'string'
                ? r['command'].trim()
                : typeof r['task'] === 'string'
                  ? r['task'].trim()
                  : '';
            if (!name || !cron || !prompt) continue;
            const normalizedCron = cron.split(/\s+/).join(' ');
            const redactedCron = redactLocalText(normalizedCron);
            if (redactedCron !== normalizedCron || !isValidImportedCronExpression(normalizedCron)) {
              addWarning(redactLocalText(`Skipped schedule "${name}" from ${rel}: invalid 5-field cron expression "${redactedCron}".`));
              continue;
            }
            const id = typeof r['id'] === 'string' && r['id'].trim()
              ? `v3_${r['id'].trim()}`
              : deterministicId('sched', `${rel}:${idx}:${name}:${normalizedCron}`);
            const enabled = r['enabled'] === false ? 0 : 1;
            const res = insert.run(id, redactLocalText(name), redactedCron, redactLocalText(prompt), enabled, null, Date.now());
            if (res.changes > 0) txSchedulesImported += 1;
          }
        });
        tx();
        schedulesImported += txSchedulesImported;
      }
    } catch (err) {
      addWarning(`Could not import ${rel}: ${safeErrorSummary(err)}`);
    }
  }

  // 12. Workflows / Routines (`agent/routines/routines.json`, `daemon/workflows.json`) -> matches live `mod-workflows` schema
  for (const rel of [join('agent', 'routines', 'routines.json'), join('daemon', 'workflows.json'), 'workflows.json']) {
    const full = resolveSrc(rel);
    if (!safeFile(full)) continue;
    try {
      const list = extractBoundedArrayFromJson(JSON.parse(readSafeText(full)), ['routines', 'workflows', 'items'], rel, addWarning);
      if (list.length > 0) {
        options.sink.db.exec(`
          CREATE TABLE IF NOT EXISTS mod_workflows (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            description TEXT NOT NULL,
            steps_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );
        `);
        const insert = options.sink.db.query(
          'INSERT OR IGNORE INTO mod_workflows (id, name, description, steps_json, updated_at) VALUES (?, ?, ?, ?, ?)',
        );
        let txWorkflowsImported = 0;
        const tx = options.sink.db.transaction(() => {
          for (let idx = 0; idx < list.length; idx += 1) {
            const item = list[idx];
            if (!item || typeof item !== 'object') continue;
            const r = item as Record<string, unknown>;
            const name = typeof r['name'] === 'string' ? r['name'].trim() : '';
            if (!name) continue;
            const desc = typeof r['description'] === 'string' ? r['description'] : '';
            const rawSteps = Array.isArray(r['steps'])
              ? r['steps']
              : typeof r['prompt'] === 'string'
                ? [{ id: 'step_1', name: 'Step 1', prompt: r['prompt'] }]
                : [];
            const normalizedSteps = rawSteps
              .map((st, sIdx) => {
                if (!st || typeof st !== 'object') return null;
                const sr = st as Record<string, unknown>;
                const prompt = typeof sr['prompt'] === 'string' ? sr['prompt'].trim() : '';
                if (!prompt) return null;
                const sid = typeof sr['id'] === 'string' && sr['id'].trim() ? sr['id'].trim() : `step_${sIdx + 1}`;
                const sname = typeof sr['name'] === 'string' && sr['name'].trim() ? sr['name'].trim() : `Step ${sIdx + 1}`;
                const dependsOn = Array.isArray(sr['dependsOn'])
                  ? sr['dependsOn'].filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
                  : undefined;
                return {
                  id: sid,
                  name: redactLocalText(sname),
                  prompt: redactLocalText(prompt),
                  ...(dependsOn && dependsOn.length > 0 ? { dependsOn } : {}),
                };
              })
              .filter((s): s is NonNullable<typeof s> => s !== null);
            if (normalizedSteps.length === 0) continue;
            const id = typeof r['id'] === 'string' && r['id'].trim()
              ? `v3_${r['id'].trim()}`
              : deterministicId('wf', `${rel}:${idx}:${name}`);
            const res = insert.run(id, redactLocalText(name), redactLocalText(desc), JSON.stringify(normalizedSteps), Date.now());
            if (res.changes > 0) txWorkflowsImported += 1;
          }
        });
        tx();
        workflowsImported += txWorkflowsImported;
      }
    } catch (err) {
      addWarning(`Could not import ${rel}: ${safeErrorSummary(err)}`);
    }
  }

  // 13. Occasions (`daemon/occasions-state.json`, `occasions-state.json`, `daemon/occasions.json`)
  for (const rel of [join('daemon', 'occasions-state.json'), 'occasions-state.json', join('daemon', 'occasions.json')]) {
    const full = resolveSrc(rel);
    if (!safeFile(full)) continue;
    try {
      const list = extractBoundedArrayFromJson(JSON.parse(readSafeText(full)), ['occasions', 'items'], rel, addWarning);
      if (list.length > 0) {
        options.sink.db.exec(`
          CREATE TABLE IF NOT EXISTS mod_occasions (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            kind TEXT NOT NULL,
            month INTEGER NOT NULL,
            day INTEGER NOT NULL,
            year INTEGER,
            notes TEXT
          );
        `);
        const insert = options.sink.db.query(
          'INSERT OR IGNORE INTO mod_occasions (id, title, kind, month, day, year, notes) VALUES (?, ?, ?, ?, ?, ?, ?)',
        );
        let txOccasionsImported = 0;
        const tx = options.sink.db.transaction(() => {
          for (let idx = 0; idx < list.length; idx += 1) {
            const item = list[idx];
            if (!item || typeof item !== 'object') continue;
            const r = item as Record<string, unknown>;
            const title = typeof r['title'] === 'string' ? r['title'].trim() : typeof r['name'] === 'string' ? r['name'].trim() : '';
            const month = typeof r['month'] === 'number' && Number.isInteger(r['month']) ? r['month'] : 0;
            const day = typeof r['day'] === 'number' && Number.isInteger(r['day']) ? r['day'] : 0;
            const maxDay = MAX_DAYS_PER_MONTH[month] ?? 0;
            if (!title || month < 1 || month > 12 || day < 1 || day > maxDay) continue;
            const id = typeof r['id'] === 'string' && r['id'].trim()
              ? `v3_${r['id'].trim()}`
              : deterministicId('occ', `${rel}:${idx}:${title}:${month}:${day}`);
            const rawKind = typeof r['kind'] === 'string' ? r['kind'].trim().toLowerCase() : 'other';
            const kind = VALID_OCCASION_KINDS.has(rawKind) ? rawKind : 'other';
            const year = typeof r['year'] === 'number' && Number.isInteger(r['year']) ? r['year'] : null;
            const notes = typeof r['notes'] === 'string' ? redactLocalText(r['notes']) : null;
            const res = insert.run(id, redactLocalText(title), kind, month, day, year, notes);
            if (res.changes > 0) txOccasionsImported += 1;
          }
        });
        tx();
        occasionsImported += txOccasionsImported;
      }
    } catch (err) {
      addWarning(`Could not import ${rel}: ${safeErrorSummary(err)}`);
    }
  }

  // 14. Watchers (`shared/watchers.json`, `daemon/watchers.json`, `watchers.json`) -> matches live `mod-watchers` schema
  for (const rel of [join('shared', 'watchers.json'), join('daemon', 'watchers.json'), 'watchers.json']) {
    const full = resolveSrc(rel);
    if (!safeFile(full)) continue;
    try {
      const list = extractBoundedArrayFromJson(JSON.parse(readSafeText(full)), ['watchers', 'items'], rel, addWarning);
      if (list.length > 0) {
        options.sink.db.exec(`
          CREATE TABLE IF NOT EXISTS mod_watchers (
            id TEXT PRIMARY KEY,
            workspace_root TEXT NOT NULL,
            path TEXT NOT NULL,
            label TEXT NOT NULL,
            last_hash TEXT,
            updated_at INTEGER NOT NULL
          );
        `);
        const insert = options.sink.db.query(
          'INSERT OR IGNORE INTO mod_watchers (id, workspace_root, path, label, last_hash, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        );
        let txWatchersImported = 0;
        const tx = options.sink.db.transaction(() => {
          for (let idx = 0; idx < list.length; idx += 1) {
            const item = list[idx];
            if (!item || typeof item !== 'object') continue;
            const r = item as Record<string, unknown>;
            const rawTarget = typeof r['path'] === 'string' ? r['path'].trim() : typeof r['targetPath'] === 'string' ? r['targetPath'].trim() : '';
            if (!rawTarget || rawTarget.includes('\0')) continue;
            const explicitWsRoot = typeof r['workspaceRoot'] === 'string' && r['workspaceRoot'].trim()
              ? r['workspaceRoot'].trim()
              : undefined;
            let candidateWsRoot = explicitWsRoot;
            if (!candidateWsRoot) {
              if (isAbsolute(rawTarget)) {
                // Prefer the longest matching registered project root containing `rawTarget`.
                // NEVER fall back to `dirname(absTarget)` (prevents admitting `$HOME`, `~/.ssh`, `~/.aws`, or `tmpdir()`).
                const targetVariants = resolvePathVariants(rawTarget);
                let bestMatch = '';
                for (const projPath of existingByPath.keys()) {
                  const absProj = resolve(projPath);
                  for (const absTarget of targetVariants) {
                    const relFromProj = relative(absProj, absTarget);
                    if (
                      relFromProj
                      && relFromProj !== '..'
                      && !relFromProj.startsWith(`..${sep}`)
                      && !relFromProj.startsWith('../')
                      && !isAbsolute(relFromProj)
                      && absProj.length > bestMatch.length
                    ) {
                      bestMatch = absProj;
                    }
                  }
                }
                if (!bestMatch) {
                  addWarning(`Skipped watcher "${rawTarget}" in ${rel}: missing workspaceRoot and outside registered projects`);
                  continue;
                }
                candidateWsRoot = bestMatch;
              } else {
                // Relative watcher target without workspaceRoot: only bind to a project imported from this v3 source
                // (never silently attach to an unrelated pre-existing v4 project).
                const firstImportedProject = importedProjectIds.keys().next().value;
                if (!firstImportedProject) {
                  addWarning(`Skipped watcher "${rawTarget}" in ${rel}: missing workspaceRoot and no imported v3 project`);
                  continue;
                }
                candidateWsRoot = firstImportedProject;
              }
            }
            let safeWsRoot: string;
            let safeTarget: string;
            try {
              safeWsRoot = validateImportedWorkspaceRoot(
                candidateWsRoot,
                sourceDir,
                sourceDirReal,
                'watcher workspaceRoot',
                activeV4Variants,
              );
              safeTarget = assertWithinWorkspace(safeWsRoot, rawTarget);
            } catch (err) {
              addWarning(`Rejected unsafe watcher path "${rawTarget}" in ${rel}: ${safeErrorSummary(err)}`);
              continue;
            }
            const relTarget = relative(safeWsRoot, safeTarget);
            if (
              !relTarget
              || relTarget === '.'
              || relTarget === '..'
              || relTarget.startsWith(`..${sep}`)
              || relTarget.startsWith('../')
              || isAbsolute(relTarget)
            ) {
              addWarning(`Rejected escaping watcher path "${rawTarget}" outside workspace "${safeWsRoot}" in ${rel}`);
              continue;
            }
            const label = typeof r['label'] === 'string' && r['label'].trim()
              ? r['label'].trim()
              : typeof r['name'] === 'string' && r['name'].trim()
                ? r['name'].trim()
                : `Watch ${basename(relTarget)}`;
            const id = typeof r['id'] === 'string' && r['id'].trim()
              ? `v3_${r['id'].trim()}`
              : deterministicId('watch', `${rel}:${idx}:${safeWsRoot}:${relTarget}`);
            const res = insert.run(id, safeWsRoot, relTarget, redactLocalText(label), null, Date.now());
            if (res.changes > 0) txWatchersImported += 1;
          }
        });
        tx();
        watchersImported += txWatchersImported;
      }
    } catch (err) {
      addWarning(`Could not import ${rel}: ${safeErrorSummary(err)}`);
    }
  }

  // 15. Notes (`agent/notes/notes.json`, `shared/notes.json`) -> `mod_memories` tagged `["v3-import","note"]`
  for (const rel of [join('agent', 'notes', 'notes.json'), join('shared', 'notes.json')]) {
    const full = resolveSrc(rel);
    if (!safeFile(full)) continue;
    try {
      const list = extractBoundedArrayFromJson(JSON.parse(readSafeText(full)), ['notes', 'items'], rel, addWarning);
      if (list.length > 0) {
        ensureMemoryTable();
        const insert = options.sink.db.query(
          'INSERT OR IGNORE INTO mod_memories (id, scope, scope_id, title, content, tags_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        );
        let txNotesImported = 0;
        const tx = options.sink.db.transaction(() => {
          for (let idx = 0; idx < list.length; idx += 1) {
            const item = list[idx];
            if (!item || typeof item !== 'object') continue;
            const r = item as Record<string, unknown>;
            const body = typeof r['body'] === 'string' ? r['body'] : typeof r['content'] === 'string' ? r['content'] : typeof r['text'] === 'string' ? r['text'] : '';
            if (!body.trim()) continue;
            const title = typeof r['title'] === 'string' && r['title'].trim() ? r['title'].trim() : body.trim().split('\n')[0]!.slice(0, 80);
            const id = typeof r['id'] === 'string' && r['id'].trim()
              ? `v3_note_${r['id'].trim()}`
              : deterministicId('note', `${rel}:${idx}:${title}:${body}`);
            const res = insert.run(id, 'global', null, redactLocalText(title), redactLocalText(body), '["v3-import","note"]', Date.now());
            if (res.changes > 0) txNotesImported += 1;
          }
        });
        tx();
        memoriesImported += txNotesImported;
      }
    } catch (err) {
      addWarning(`Could not import ${rel}: ${safeErrorSummary(err)}`);
    }
  }

  // 16. Channel profiles (`daemon/channel-profiles.json`, `daemon/channels.json`, `shared/channels.json`)
  for (const rel of [
    join('daemon', 'channel-profiles.json'),
    join('daemon', 'channels.json'),
    join('shared', 'channels.json'),
    'channels.json',
  ]) {
    const full = resolveSrc(rel);
    if (!safeFile(full)) continue;
    try {
      const list = extractBoundedArrayFromJson(JSON.parse(readSafeText(full)), ['bindings', 'channels', 'profiles', 'items'], rel, addWarning);
      if (list.length > 0) {
        options.sink.db.exec(`
          CREATE TABLE IF NOT EXISTS mod_channel_profiles (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            label TEXT NOT NULL,
            target TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL
          );
        `);
        const insert = options.sink.db.query(
          'INSERT OR IGNORE INTO mod_channel_profiles (id, kind, label, target, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        );
        let txChannelsImported = 0;
        const txChannelWarnings: string[] = [];
        const tx = options.sink.db.transaction(() => {
          for (let idx = 0; idx < list.length; idx += 1) {
            const item = list[idx];
            if (!item || typeof item !== 'object') continue;
            const r = item as Record<string, unknown>;
            const rawKind = (
              typeof r['kind'] === 'string'
                ? r['kind']
                : typeof r['surfaceKind'] === 'string'
                  ? r['surfaceKind']
                  : typeof r['type'] === 'string'
                    ? r['type']
                    : ''
            ).trim().toLowerCase();
            const label = typeof r['label'] === 'string'
              ? r['label'].trim()
              : typeof r['name'] === 'string'
                ? r['name'].trim()
                : typeof r['id'] === 'string'
                  ? r['id'].trim()
                  : '';
            const rawTarget = typeof r['target'] === 'string'
              ? r['target'].trim()
              : typeof r['channel'] === 'string'
                ? r['channel'].trim()
                : typeof r['chatId'] === 'string'
                  ? r['chatId'].trim()
                  : typeof r['webhookUrl'] === 'string'
                    ? r['webhookUrl'].trim()
                    : '';
            if (!VALID_CHANNEL_KINDS.has(rawKind) || !label || !rawTarget) continue;
            const safeLabel = redactLocalText(label);
            const looksLikeSchemeLessUrl =
              rawTarget.startsWith('//')
              || /^[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?\//i.test(rawTarget);
            const isUrlTarget =
              rawKind === 'webhook'
              || /^[a-z][a-z0-9+.-]*:\/\//i.test(rawTarget)
              || looksLikeSchemeLessUrl;
            let safeTarget: string;
            let requiresSecretReregistration = false;
            if (isUrlTarget) {
              const normalizedUrl = rawTarget.startsWith('//')
                ? `https:${rawTarget}`
                : (!/^[a-z][a-z0-9+.-]*:\/\//i.test(rawTarget) && looksLikeSchemeLessUrl)
                  ? `https://${rawTarget}`
                  : rawTarget;
              const checked = sanitizeImportedChannelUrl(rawKind, normalizedUrl);
              if (!checked.ok) {
                addWarning(`Skipped v3 ${rawKind} channel "${safeLabel}" in ${rel}: ${checked.reason}`);
                continue;
              }
              safeTarget = checked.maskedTarget;
              requiresSecretReregistration = true;
            } else {
              safeTarget = redactLocalText(scrubWebhookAndBotUrls(rawTarget));
              if (safeTarget !== rawTarget || /\[REDACTED(?:_[A-Z]+)*\]/.test(safeTarget)) {
                requiresSecretReregistration = true;
              }
            }
            const id = typeof r['id'] === 'string' && r['id'].trim()
              ? `v3_${r['id'].trim()}`
              : deterministicId('ch', `${rel}:${idx}:${rawKind}:${safeLabel}:${safeTarget}`);
            const enabled = requiresSecretReregistration || r['enabled'] === false ? 0 : 1;
            const res = insert.run(id, rawKind, safeLabel, safeTarget, enabled, Date.now());
            if (res.changes > 0) {
              txChannelsImported += 1;
              if (requiresSecretReregistration) {
                txChannelWarnings.push(
                  `Imported v3 ${rawKind} channel "${safeLabel}" disabled with a masked target; re-register its secret target via "channels.upsert".`,
                );
              }
            }
          }
        });
        tx();
        channelsImported += txChannelsImported;
        for (const w of txChannelWarnings) {
          addWarning(w);
        }
      }
    } catch (err) {
      addWarning(`Could not import ${rel}: ${safeErrorSummary(err)}`);
    }
  }

  return {
    sourceDir,
    settingsImported,
    projectsImported,
    sessionsImported,
    messagesImported,
    memoriesImported,
    calendarEventsImported,
    permissionRulesImported,
    knowledgeNodesImported,
    knowledgeEdgesImported,
    skillsImported,
    templatesImported,
    bookmarksImported,
    schedulesImported,
    workflowsImported,
    occasionsImported,
    watchersImported,
    channelsImported,
    ownerProfileImported,
    warnings: warnings.map((w) => redactLocalText(w)),
  };
}
