import { homedir } from 'node:os';
import { isAbsolute, resolve, sep } from 'node:path';
import { normalizeCandidatePath } from '@goodvibes/policy';
import { resolvePathThroughSymlinks } from '@goodvibes/sandbox';

function isPlainObj(val: unknown): val is Readonly<Record<string, unknown>> {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto: unknown = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function joinRawBindPath(baseDir: string, rawPath: string): string {
  if (!rawPath) return baseDir;
  if (isAbsolute(rawPath)) return rawPath;
  if (baseDir.endsWith('/') || (process.platform === 'win32' && baseDir.endsWith('\\'))) {
    return `${baseDir}${rawPath}`;
  }
  return `${baseDir}${sep}${rawPath}`;
}

function canonicalizeBindRootBestEffort(rawPath: string, baseDir?: string): string {
  const abs = baseDir ? resolve(baseDir, rawPath) : resolve(rawPath);
  const uncollapsed = isAbsolute(rawPath)
    ? rawPath
    : (baseDir ? joinRawBindPath(resolve(baseDir), rawPath) : abs);
  try {
    return resolvePathThroughSymlinks(uncollapsed);
  } catch {
    return abs;
  }
}

function normalizeBindCompare(p: string): string {
  const norm = p.length > 1 ? p.replace(/[\\/]+$/, '') : p;
  const fwd = norm.replaceAll('\\', '/');
  return process.platform === 'darwin' || process.platform === 'win32' ? fwd.toLowerCase() : fwd;
}

function isBindPathAtOrInside(rootPath: string, candidatePath: string): boolean {
  const normRoot = normalizeBindCompare(rootPath);
  const normCand = normalizeBindCompare(candidatePath);
  if (normCand === normRoot) return true;
  const prefix = normRoot === '/' || normRoot.endsWith('/') ? normRoot : `${normRoot}/`;
  return normCand.startsWith(prefix);
}

/**
 * Return `true` when `candidatePath` equals or lies inside any entry of `roots`,
 * comparing both lexical resolved paths and symlink/nearest-ancestor canonicalized paths
 * (resolving relative paths against `baseDir` when provided).
 */
export function isPathWithinAnyBindRoot(
  candidatePath: string,
  roots: readonly string[] | undefined,
  baseDir?: string,
  rootsBaseDir: string | undefined = baseDir,
): boolean {
  if (!roots || roots.length === 0) return false;
  const trimmedCandidate = candidatePath.trim();
  if (!trimmedCandidate) return false;
  const candAbs = baseDir ? resolve(baseDir, trimmedCandidate) : resolve(trimmedCandidate);
  const candCanon = canonicalizeBindRootBestEffort(trimmedCandidate, baseDir);
  for (const rawRoot of roots) {
    const trimmedRoot = typeof rawRoot === 'string' ? rawRoot.trim() : '';
    if (!trimmedRoot) continue;
    const rootAbs = rootsBaseDir ? resolve(rootsBaseDir, trimmedRoot) : resolve(trimmedRoot);
    const rootCanon = canonicalizeBindRootBestEffort(trimmedRoot, rootsBaseDir);
    if (
      isBindPathAtOrInside(rootCanon, candCanon)
      || isBindPathAtOrInside(rootAbs, candAbs)
      || isBindPathAtOrInside(rootCanon, candAbs)
      || isBindPathAtOrInside(rootAbs, candCanon)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Partition attached workspace roots into writable (`rwRoots`) vs read-only (`roRoots`)
 * sandbox binds for external CLI/ACP harnesses. Fail-closed:
 * - Rejects NUL bytes and leading-dash flag-injection paths across both lists.
 * - If `isReadOnlySession` is true (`plan` mode or non-owner turn), primary `cwd` is marked
 *   `primaryReadOnly: true` (and included in `roRoots`) and ALL attached roots go to `roRoots`.
 * - Any root equal to or nested inside any entry in `readOnlyWorkspaceRoots` goes to `roRoots` ONLY
 *   (never `rwRoots`), even if also present in `additionalWorkspaceRoots`.
 */
export function partitionWorkspaceBinds(
  cwd: string,
  additionalWorkspaceRoots?: readonly string[] | undefined,
  readOnlyWorkspaceRoots?: readonly string[] | undefined,
  isReadOnlySession = false,
): {
  readonly allAdditionalRoots: string[];
  readonly rwRoots: string[];
  readonly roRoots: string[];
  readonly primaryReadOnly: boolean;
} {
  const primary = resolve(cwd);
  const primaryCanon = canonicalizeBindRootBestEffort(cwd);
  const validateRoot = (raw: string, label: string): { readonly trimmed: string; readonly abs: string } | null => {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) return null;
    if (trimmed.includes('\0')) {
      throw new Error(`Invalid ${label}: NUL byte not permitted`);
    }
    if (trimmed.startsWith('-')) {
      throw new Error(`Invalid ${label} "${trimmed}": path must not start with "-"`);
    }
    return { trimmed, abs: resolve(primary, trimmed) };
  };

  const roList: Array<{ readonly abs: string; readonly canon: string }> = [];
  const seenRoKeys = new Set<string>();
  for (const rawRo of readOnlyWorkspaceRoots ?? []) {
    const validated = validateRoot(rawRo, 'readOnlyWorkspaceRoot');
    if (!validated) continue;
    const canon = canonicalizeBindRootBestEffort(validated.trimmed, primary);
    const key = normalizeBindCompare(canon);
    if (!seenRoKeys.has(key)) {
      seenRoKeys.add(key);
      roList.push({ abs: validated.abs, canon });
    }
  }

  const isInsideRo = (abs: string, canon: string): boolean =>
    roList.some(
      (ro) =>
        isBindPathAtOrInside(ro.canon, canon)
        || isBindPathAtOrInside(ro.abs, abs)
        || isBindPathAtOrInside(ro.canon, abs)
        || isBindPathAtOrInside(ro.abs, canon),
    );

  const primaryReadOnly = isReadOnlySession || isInsideRo(primary, primaryCanon);
  const primaryKey = normalizeBindCompare(primaryCanon);
  const seenAdditional = new Set<string>([primaryKey]);
  const allAdditionalRoots: string[] = [];
  const rwRoots: string[] = [];
  const roRoots: string[] = primaryReadOnly ? [primary] : [];

  for (const rawAdd of additionalWorkspaceRoots ?? []) {
    const validated = validateRoot(rawAdd, 'additionalWorkspaceRoot');
    if (!validated) continue;
    const canon = canonicalizeBindRootBestEffort(validated.trimmed, primary);
    const key = normalizeBindCompare(canon);
    if (seenAdditional.has(key)) continue;
    seenAdditional.add(key);
    allAdditionalRoots.push(validated.abs);
    if (isReadOnlySession || isInsideRo(validated.abs, canon)) {
      roRoots.push(validated.abs);
    } else {
      rwRoots.push(validated.abs);
    }
  }

  for (const ro of roList) {
    const key = normalizeBindCompare(ro.canon);
    if (seenAdditional.has(key)) continue;
    seenAdditional.add(key);
    allAdditionalRoots.push(ro.abs);
    roRoots.push(ro.abs);
  }

  return { allAdditionalRoots, rwRoots, roRoots, primaryReadOnly };
}

/**
 * Collect normalized working directories declared anywhere in `rawInput` (`cwd`, `working_dir`,
 * `workingDirectory`) up to nesting depth 4, always including `workspaceRoot`.
 */
export function collectCandidateCwds(
  rawInput: Readonly<Record<string, unknown>> | undefined,
  workspaceRoot: string,
  homeDir: string = process.env['HOME']?.trim() || homedir(),
): Set<string> {
  const candidateCwds = new Set<string>([workspaceRoot]);
  if (!rawInput) return candidateCwds;
  const visitCwd = (node: unknown, depth: number): void => {
    if (depth > 4 || node === null || node === undefined) return;
    if (Array.isArray(node)) {
      for (const item of node) visitCwd(item, depth + 1);
      return;
    }
    if (!isPlainObj(node)) return;
    for (const k of ['cwd', 'working_dir', 'workingDirectory'] as const) {
      const v = node[k];
      if (typeof v === 'string' && v.trim()) {
        const norm = normalizeCandidatePath(v, workspaceRoot, homeDir);
        if (norm) candidateCwds.add(norm);
      }
    }
    for (const val of Object.values(node)) {
      if (isPlainObj(val) || Array.isArray(val)) visitCwd(val, depth + 1);
    }
  };
  visitCwd(rawInput, 0);
  return candidateCwds;
}
