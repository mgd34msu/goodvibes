import { closeSync, fstatSync, lstatSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  assertLeadsWhereAdded,
  assertSafeWorkspaceDir,
  assertWithinAnyWorkspace,
  assertWithinWorkspace,
  newFolderBehindLink,
  openInPlace,
  resolvePathThroughSymlinks,
} from '@goodvibes/sandbox';
import { firstChars } from '@goodvibes/contracts';
import { readableFileText } from './file-text.ts';
import { isSensitiveWorkspaceFilePath } from './sensitive-files.ts';

export interface MultiWorkspaceContextLike {
  readonly workspaceRoot: string;
  readonly additionalWorkspaceRoots?: readonly string[] | undefined;
  readonly readOnlyWorkspaceRoots?: readonly string[] | undefined;
  readonly isReadOnlySession?: boolean | undefined;
  /** Where the copies of the session's files are that its commands can work with. */
  readonly workingCopiesDir?: string | undefined;
}

export interface ContainedWorkspaceBindOptions {
  readonly readOnlyCwd: boolean;
  readonly extraRwBinds: readonly string[];
  readonly extraRoBinds: readonly string[];
}

export interface ResolvedWorkspaceRoots {
  readonly primaryRoot: string;
  readonly primaryCanonical: string;
  readonly primaryReadOnly: boolean;
  readonly allRoots: readonly string[];
  readonly additionalRoots: readonly string[];
  readonly readOnlyRoots: readonly string[];
  readonly extraRwBinds: readonly string[];
  readonly extraRoBinds: readonly string[];
}

/** Where a file was found just now, for `openInPlace` and `openOrMakeFolder`. */
export interface PlaceOfFile {
  readonly fullPath: string;
  /** Another path than `fullPath` only while a running command has made a folder on the way, see `newFolderBehindLink`. */
  readonly realPath: string;
}

export type WorkspacePathInspection =
  | (PlaceOfFile & {
      readonly ok: true;
      readonly matchedRoot: string;
      readonly isReadOnly: boolean;
      readonly stat?: ReturnType<typeof lstatSync> | undefined;
    })
  | {
      readonly ok: false;
      readonly reason: 'missing' | 'symlink' | 'directory' | 'not-regular-file' | 'too-large' | 'read-only';
      readonly error: string;
    };

function isCaseInsensitiveFs(): boolean {
  return process.platform === 'darwin' || process.platform === 'win32';
}

function normalizeComparePath(p: string): string {
  const norm = p.length > 1 ? p.replace(/[\\/]+$/, '') : p;
  return isCaseInsensitiveFs() ? norm.toLowerCase() : norm;
}

function joinRawRootPath(baseDir: string, rawPath: string): string {
  if (!rawPath) return baseDir;
  if (isAbsolute(rawPath)) return rawPath;
  if (baseDir.endsWith('/') || (process.platform === 'win32' && baseDir.endsWith('\\'))) {
    return `${baseDir}${rawPath}`;
  }
  return `${baseDir}${sep}${rawPath}`;
}

function canonicalizeRootBestEffort(rawRoot: string, baseDir?: string): string {
  const abs = baseDir ? resolve(baseDir, rawRoot) : resolve(rawRoot);
  const uncollapsed = isAbsolute(rawRoot)
    ? rawRoot
    : (baseDir ? joinRawRootPath(resolve(baseDir), rawRoot) : abs);
  try {
    return resolvePathThroughSymlinks(uncollapsed);
  } catch {
    return abs;
  }
}

export function escapesWorkspaceRelative(rel: string): boolean {
  return rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel);
}

function isPathAtOrInside(rootPath: string, candidatePath: string): boolean {
  const normRoot = normalizeComparePath(rootPath).replaceAll('\\', '/');
  const normCand = normalizeComparePath(candidatePath).replaceAll('\\', '/');
  if (normCand === normRoot) return true;
  const prefix = normRoot === '/' || normRoot.endsWith('/') ? normRoot : `${normRoot}/`;
  return normCand.startsWith(prefix);
}

/**
 * Return `true` when `targetPath` equals OR falls inside any entry of `ctx.readOnlyWorkspaceRoots`.
 * Resolves relative paths against `ctx.workspaceRoot` and checks both lexical resolved paths and
 * symlink/nearest-ancestor canonicalized paths (fail-closed if either matches).
 */
export function isPathInsideReadOnlyRoot(targetPath: string, ctx: MultiWorkspaceContextLike): boolean {
  if (!ctx.readOnlyWorkspaceRoots || ctx.readOnlyWorkspaceRoots.length === 0) return false;
  const baseDir = resolve(ctx.workspaceRoot);
  const targetAbs = resolve(baseDir, targetPath);
  const targetCanon = canonicalizeRootBestEffort(targetPath, baseDir);
  for (const rawRo of ctx.readOnlyWorkspaceRoots) {
    if (!rawRo || !rawRo.trim()) continue;
    const trimmedRo = rawRo.trim();
    const roAbs = resolve(baseDir, trimmedRo);
    const roCanon = canonicalizeRootBestEffort(trimmedRo, baseDir);
    if (
      isPathAtOrInside(roCanon, targetCanon)
      || isPathAtOrInside(roAbs, targetAbs)
      || isPathAtOrInside(roCanon, targetAbs)
      || isPathAtOrInside(roAbs, targetCanon)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Deduplicate and classify primary, additional writable, and read-only workspace roots.
 * Fail-closed: if a root appears in both `additionalWorkspaceRoots` and `readOnlyWorkspaceRoots`
 * (or lies inside a read-only root), or when `ctx.isReadOnlySession` is true, it is treated as
 * read-only (`extraRoBinds`, never `extraRwBinds`).
 */
export function resolveWorkspaceRoots(ctx: MultiWorkspaceContextLike): ResolvedWorkspaceRoots {
  const primaryRoot = ctx.workspaceRoot;
  const baseDir = resolve(primaryRoot);
  const primaryCanonical = canonicalizeRootBestEffort(primaryRoot);
  assertLeadsWhereAdded(baseDir, primaryCanonical);
  const primaryKey = normalizeComparePath(primaryCanonical);
  const isReadOnlySession = ctx.isReadOnlySession === true;
  const primaryReadOnly = isReadOnlySession || isPathInsideReadOnlyRoot(primaryRoot, ctx);

  const normalizeEntry = (raw: string): string => (isAbsolute(raw) ? raw : resolve(baseDir, raw));

  const readOnlyKeySet = new Set<string>();
  const readOnlyRoots: string[] = [];
  for (const rawRo of ctx.readOnlyWorkspaceRoots ?? []) {
    if (!rawRo || !rawRo.trim()) continue;
    const trimmedRo = rawRo.trim();
    const resolvedEntry = normalizeEntry(trimmedRo);
    const canon = canonicalizeRootBestEffort(trimmedRo, baseDir);
    assertLeadsWhereAdded(resolvedEntry, canon);
    const key = normalizeComparePath(canon);
    if (!readOnlyKeySet.has(key)) {
      readOnlyKeySet.add(key);
      readOnlyRoots.push(resolvedEntry);
    }
  }

  const seenAll = new Set<string>([primaryKey]);
  const allRoots: string[] = [primaryRoot];
  const additionalRoots: string[] = [];
  const extraRwBinds: string[] = [];
  const extraRoBinds: string[] = primaryReadOnly ? [primaryRoot] : [];

  for (const rawAdd of ctx.additionalWorkspaceRoots ?? []) {
    if (!rawAdd || !rawAdd.trim()) continue;
    const trimmedAdd = rawAdd.trim();
    const resolvedEntry = normalizeEntry(trimmedAdd);
    const canon = canonicalizeRootBestEffort(trimmedAdd, baseDir);
    assertLeadsWhereAdded(resolvedEntry, canon);
    const key = normalizeComparePath(canon);
    if (seenAll.has(key)) continue;
    seenAll.add(key);
    allRoots.push(resolvedEntry);
    additionalRoots.push(resolvedEntry);
    if (isReadOnlySession || readOnlyKeySet.has(key) || isPathInsideReadOnlyRoot(trimmedAdd, ctx)) {
      extraRoBinds.push(resolvedEntry);
    } else {
      extraRwBinds.push(resolvedEntry);
    }
  }

  for (const rawRo of readOnlyRoots) {
    const canon = canonicalizeRootBestEffort(rawRo, baseDir);
    const key = normalizeComparePath(canon);
    if (seenAll.has(key)) continue;
    seenAll.add(key);
    allRoots.push(rawRo);
    additionalRoots.push(rawRo);
    extraRoBinds.push(rawRo);
  }

  return {
    primaryRoot,
    primaryCanonical,
    primaryReadOnly,
    allRoots,
    additionalRoots,
    readOnlyRoots,
    extraRwBinds,
    extraRoBinds,
  };
}

/**
 * Compute sandbox bind options (`readOnlyCwd`, `extraRwBinds`, `extraRoBinds`) for a
 * contained command running at `effectiveCwd`.
 * - Sets `readOnlyCwd: true` when `ctx.isReadOnlySession` is true OR `effectiveCwd` falls
 *   inside any `readOnlyWorkspaceRoots`.
 * - Guarantees `effectiveCwd` is present in `extraRoBinds` and excluded from `extraRwBinds`
 *   whenever `readOnlyCwd` is true, and never allows any read-only root in `extraRwBinds`.
 */
export function resolveContainedWorkspaceBinds(
  ctx: MultiWorkspaceContextLike,
  effectiveCwd: string,
  wsRoots: ResolvedWorkspaceRoots = resolveWorkspaceRoots(ctx),
): ContainedWorkspaceBindOptions {
  const baseDir = resolve(ctx.workspaceRoot);
  const cwdAbs = isAbsolute(effectiveCwd) ? resolve(effectiveCwd) : resolve(baseDir, effectiveCwd);
  const cwdCanon = canonicalizeRootBestEffort(effectiveCwd, baseDir);
  const cwdKey = normalizeComparePath(cwdCanon);
  const isReadOnlySession = ctx.isReadOnlySession === true;
  const readOnlyCwd =
    isReadOnlySession
    || (wsRoots.primaryReadOnly && normalizeComparePath(wsRoots.primaryCanonical) === cwdKey)
    || isPathInsideReadOnlyRoot(effectiveCwd, ctx);

  const roList: string[] = [];
  const seenRo = new Set<string>();
  const addRo = (p: string): void => {
    const k = normalizeComparePath(canonicalizeRootBestEffort(p, baseDir));
    if (!seenRo.has(k)) {
      seenRo.add(k);
      roList.push(p);
    }
  };

  if (isReadOnlySession) {
    addRo(cwdAbs);
    for (const p of wsRoots.extraRoBinds) addRo(p);
    for (const p of wsRoots.extraRwBinds) addRo(p);
    if (ctx.workingCopiesDir) addRo(ctx.workingCopiesDir);
    return { readOnlyCwd: true, extraRwBinds: [], extraRoBinds: roList };
  }

  for (const p of wsRoots.extraRoBinds) addRo(p);
  if (readOnlyCwd) {
    addRo(cwdAbs);
  }

  const rwList: string[] = ctx.workingCopiesDir ? [ctx.workingCopiesDir] : [];
  for (const p of wsRoots.extraRwBinds) {
    const pCanon = canonicalizeRootBestEffort(p, baseDir);
    const pKey = normalizeComparePath(pCanon);
    if (
      isPathInsideReadOnlyRoot(p, ctx)
      || (readOnlyCwd && (pKey === cwdKey || isPathAtOrInside(cwdCanon, pCanon)))
    ) {
      addRo(p);
    } else {
      rwList.push(p);
    }
  }

  return { readOnlyCwd, extraRwBinds: rwList, extraRoBinds: roList };
}

export function isWorkspaceRootReadOnly(matchedRoot: string, ctx: MultiWorkspaceContextLike): boolean {
  return ctx.isReadOnlySession === true || isPathInsideReadOnlyRoot(matchedRoot, ctx);
}

/**
 * Resolve a target path across primary + attached + read-only workspace roots via
 * `@goodvibes/sandbox`'s `assertWithinAnyWorkspace`, enforcing read-only roots cannot be written.
 */
export function resolveMultiWorkspaceTarget(
  ctx: MultiWorkspaceContextLike,
  targetPath: string,
  opts?: {
    readonly requireWritable?: boolean | undefined;
    readonly actionLabel?: string | undefined;
  },
): { readonly root: string; readonly resolvedPath: string; readonly isReadOnly: boolean } {
  const { allRoots } = resolveWorkspaceRoots(ctx);
  const matched = assertWithinAnyWorkspace(allRoots, targetPath);
  const readOnly =
    ctx.isReadOnlySession === true
    || isWorkspaceRootReadOnly(matched.root, ctx)
    || isPathInsideReadOnlyRoot(matched.resolvedPath, ctx);
  if (opts?.requireWritable && readOnly) {
    const action = opts.actionLabel ?? 'write';
    throw new Error(`Refused to ${action} "${targetPath}": target falls inside a read-only workspace root.`);
  }
  return {
    root: matched.root,
    resolvedPath: matched.resolvedPath,
    isReadOnly: readOnly,
  };
}

/**
 * Walk every un-collapsed path component of `rawPath` inside `workspaceRoot` with `lstatSync`
 * BEFORE lexical `..` collapse and assert the walked non-symlink path matches `assertWithinWorkspace`.
 * Prevents `sym/../target` symlink-refusal bypasses and stat/target divergence.
 */
export function inspectWorkspacePathNoSymlinks(
  workspaceRoot: string,
  rawPath: string,
  opts?: {
    readonly displayPath?: string | undefined;
    readonly requireExisting?: boolean | undefined;
    readonly maxBytes?: number | undefined;
    readonly actionLabel?: string | undefined;
  },
): WorkspacePathInspection {
  const label = opts?.displayPath ?? rawPath;
  const actionLabel = opts?.actionLabel ?? 'access';
  if (rawPath.includes('\0')) {
    assertWithinWorkspace(workspaceRoot, rawPath);
  }

  const absRoot = resolve(workspaceRoot);
  let canonicalRoot = absRoot;
  let rootExists = true;
  try {
    canonicalRoot = realpathSync(absRoot);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      rootExists = false;
    } else {
      throw err;
    }
  }

  const normalizedRaw = rawPath.replace(/\\/g, '/');
  const absRootNorm = absRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  const canonRootNorm = canonicalRoot.replace(/\\/g, '/').replace(/\/+$/, '');

  let rawRel: string;
  if (isAbsolute(rawPath)) {
    if (normalizedRaw === absRootNorm || normalizedRaw === canonRootNorm) {
      rawRel = '';
    } else if (normalizedRaw.startsWith(`${absRootNorm}/`)) {
      rawRel = normalizedRaw.slice(absRootNorm.length + 1);
    } else if (normalizedRaw.startsWith(`${canonRootNorm}/`)) {
      rawRel = normalizedRaw.slice(canonRootNorm.length + 1);
    } else {
      assertWithinWorkspace(workspaceRoot, rawPath);
      return {
        ok: false,
        reason: 'symlink',
        error: `"${label}" traverses or targets a symbolic link; refusing to ${actionLabel} through symlinks.`,
      };
    }
  } else {
    rawRel = normalizedRaw;
  }

  const rawParts = rawRel.split('/').filter((s) => s.length > 0);
  let cur = canonicalRoot;
  let leafStat: ReturnType<typeof lstatSync> | undefined;
  let seenMissing = !rootExists;
  let throughNewFolder = false;
  const isDotOnlyPath = rawParts.length === 0 || rawParts.every((p) => p === '.');
  const targetsDirectorySyntax = isDotOnlyPath || rawParts[rawParts.length - 1] === '.' || rawRel.endsWith('/');

  if (isDotOnlyPath) {
    let rootSt: ReturnType<typeof lstatSync>;
    try {
      rootSt = lstatSync(absRoot);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        if (opts?.requireExisting) {
          return {
            ok: false,
            reason: 'missing',
            error: `File not found: "${label}". Use \`glob\` to locate the exact path in the workspace.`,
          };
        }
        return {
          ok: false,
          reason: 'directory',
          error: `"${label}" is the workspace root directory, not a file.`,
        };
      }
      throw err;
    }
    if (rootSt.isSymbolicLink()) {
      return {
        ok: false,
        reason: 'symlink',
        error: `"${label}" traverses or targets a symbolic link; refusing to ${actionLabel} through symlinks.`,
      };
    }
    leafStat = rootSt;
  } else {
    for (let i = 0; i < rawParts.length; i += 1) {
      const part = rawParts[i]!;
      if (part === '.') {
        if (leafStat && !leafStat.isDirectory()) {
          return {
            ok: false,
            reason: 'not-regular-file',
            error: `"${label}" has a non-directory parent component.`,
          };
        }
        continue;
      }
      if (part === '..') {
        if (seenMissing) {
          if (opts?.requireExisting) {
            return {
              ok: false,
              reason: 'missing',
              error: `File not found: "${label}". Use \`glob\` to locate the exact path in the workspace.`,
            };
          }
          return {
            ok: false,
            reason: 'not-regular-file',
            error: `"${label}" traverses ".." across a nonexistent path component.`,
          };
        }
        if (leafStat && !leafStat.isDirectory()) {
          return {
            ok: false,
            reason: 'not-regular-file',
            error: `"${label}" has a non-directory parent component.`,
          };
        }
        const parent = dirname(cur);
        const relBack = relative(canonicalRoot, parent);
        if (escapesWorkspaceRelative(relBack)) {
          assertWithinWorkspace(workspaceRoot, rawPath);
          throw new Error(`Path "${label}" escapes workspace root.`);
        }
        cur = parent;
        try {
          leafStat = lstatSync(cur);
        } catch {
          leafStat = undefined;
        }
        continue;
      }

      cur = join(cur, part);
      if (seenMissing) {
        leafStat = undefined;
        continue;
      }

      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(cur);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          seenMissing = true;
          leafStat = undefined;
          continue;
        }
        if (code === 'ENOTDIR') {
          return {
            ok: false,
            reason: 'not-regular-file',
            error: `"${label}" has a non-directory parent component.`,
          };
        }
        throw err;
      }
      if (st.isSymbolicLink() && newFolderBehindLink(cur)) {
        // Not a link of the person's: it stands for a folder that a running command has just made here.
        st = statSync(cur);
        throughNewFolder = true;
      }
      if (st.isSymbolicLink()) {
        return {
          ok: false,
          reason: 'symlink',
          error: `"${label}" traverses or targets a symbolic link; refusing to ${actionLabel} through symlinks.`,
        };
      }
      const hasMore = i < rawParts.length - 1;
      if (hasMore && !st.isDirectory()) {
        return {
          ok: false,
          reason: 'not-regular-file',
          error: `"${label}" has a non-directory parent component.`,
        };
      }
      leafStat = st;
    }
  }

  if (rawRel.endsWith('/') && leafStat && !leafStat.isDirectory()) {
    return {
      ok: false,
      reason: 'not-regular-file',
      error: `"${label}" has a trailing slash on a non-directory path.`,
    };
  }

  const resolvedPath = assertWithinWorkspace(workspaceRoot, rawPath);
  // The folder moves to its own place when that command ends, so its files keep the path they will have then.
  const fullPath = throughNewFolder ? cur : resolvedPath;
  if (resolve(resolvedPath) !== resolve(throughNewFolder ? resolvePathThroughSymlinks(cur) : cur)) {
    return {
      ok: false,
      reason: 'symlink',
      error: `"${label}" resolved to a different target than its non-symlink workspace path; refusing to ${actionLabel}.`,
    };
  }

  if (!leafStat) {
    if (opts?.requireExisting) {
      return {
        ok: false,
        reason: 'missing',
        error: `File not found: "${label}". Use \`glob\` to locate the exact path in the workspace.`,
      };
    }
    if (targetsDirectorySyntax) {
      return {
        ok: false,
        reason: 'directory',
        error: `"${label}" refers to a directory path, not a file.`,
      };
    }
    return { ok: true, fullPath, realPath: resolvedPath, matchedRoot: canonicalRoot, isReadOnly: false };
  }
  if (leafStat.isDirectory()) {
    return { ok: false, reason: 'directory', error: `"${label}" is a directory, not a file.` };
  }
  if (!leafStat.isFile()) {
    return { ok: false, reason: 'not-regular-file', error: `"${label}" is not a regular file.` };
  }
  if (opts?.maxBytes !== undefined && leafStat.size > opts.maxBytes) {
    return {
      ok: false,
      reason: 'too-large',
      error: `File "${label}" (${leafStat.size} bytes) exceeds ${opts.maxBytes} byte ${actionLabel} limit.`,
    };
  }
  return { ok: true, fullPath, realPath: resolvedPath, matchedRoot: canonicalRoot, isReadOnly: false, stat: leafStat };
}

/**
 * Multi-repo no-symlink file path inspection: resolves `rawPath` across primary + attached +
 * read-only workspace roots using `assertWithinAnyWorkspace`, walks non-symlink components inside
 * the matched root, and refuses writes into any read-only workspace root.
 */
export function inspectMultiWorkspacePathNoSymlinks(
  ctx: MultiWorkspaceContextLike,
  rawPath: string,
  opts?: {
    readonly displayPath?: string | undefined;
    readonly requireExisting?: boolean | undefined;
    readonly requireWritable?: boolean | undefined;
    readonly maxBytes?: number | undefined;
    readonly actionLabel?: string | undefined;
  },
): WorkspacePathInspection {
  const label = opts?.displayPath ?? rawPath;
  const actionLabel = opts?.actionLabel ?? (opts?.requireWritable ? 'write' : 'access');
  const { allRoots, primaryCanonical } = resolveWorkspaceRoots(ctx);

  // Fast path: single-repo context delegates directly to preserve exact error messages & behavior
  if (allRoots.length === 1) {
    const inspected = inspectWorkspacePathNoSymlinks(ctx.workspaceRoot, rawPath, opts);
    if (!inspected.ok) return inspected;
    const readOnly =
      isWorkspaceRootReadOnly(inspected.matchedRoot, ctx)
      || isPathInsideReadOnlyRoot(inspected.fullPath, ctx);
    if (opts?.requireWritable && readOnly) {
      return {
        ok: false,
        reason: 'read-only',
        error: `Refused to ${actionLabel} "${label}": target falls inside a read-only workspace root.`,
      };
    }
    return { ...inspected, isReadOnly: readOnly };
  }

  // Multi-repo containment resolution: if rawPath is lexically inside one of the allowed roots,
  // walk non-symlink components inside that root BEFORE assertWithinAnyWorkspace dereferences symlinks
  // so in-workspace symlinks pointing outside report the canonical symlink refusal error.
  if (isAbsolute(rawPath)) {
    const normalizedRaw = rawPath.replace(/\\/g, '/');
    const candidates = allRoots
      .map((r) => ({ raw: r, abs: resolve(r).replace(/\\/g, '/').replace(/\/+$/, ''), canon: canonicalizeRootBestEffort(r).replace(/\\/g, '/').replace(/\/+$/, '') }))
      .sort((a, b) => b.canon.length - a.canon.length);
    for (const cand of candidates) {
      if (
        normalizedRaw === cand.abs
        || normalizedRaw === cand.canon
        || normalizedRaw.startsWith(`${cand.abs}/`)
        || normalizedRaw.startsWith(`${cand.canon}/`)
      ) {
        const preReadOnly =
          isWorkspaceRootReadOnly(cand.canon, ctx)
          || isPathInsideReadOnlyRoot(rawPath, ctx);
        if (opts?.requireWritable && preReadOnly) {
          return {
            ok: false,
            reason: 'read-only',
            error: `Refused to ${actionLabel} "${label}": target falls inside a read-only workspace root.`,
          };
        }
        const inspected = inspectWorkspacePathNoSymlinks(cand.raw, rawPath, {
          ...opts,
          displayPath: label,
          actionLabel,
        });
        if (!inspected.ok) return inspected;
        const readOnly = preReadOnly || isPathInsideReadOnlyRoot(inspected.fullPath, ctx);
        if (opts?.requireWritable && readOnly) {
          return {
            ok: false,
            reason: 'read-only',
            error: `Refused to ${actionLabel} "${label}": target falls inside a read-only workspace root.`,
          };
        }
        return { ...inspected, matchedRoot: cand.canon, isReadOnly: readOnly };
      }
    }
  }

  // Fallback containment resolution via @goodvibes/sandbox's assertWithinAnyWorkspace
  const matched = assertWithinAnyWorkspace(allRoots, rawPath);
  const preReadOnly =
    isWorkspaceRootReadOnly(matched.root, ctx)
    || isPathInsideReadOnlyRoot(matched.resolvedPath, ctx);
  if (opts?.requireWritable && preReadOnly) {
    return {
      ok: false,
      reason: 'read-only',
      error: `Refused to ${actionLabel} "${label}": target falls inside a read-only workspace root.`,
    };
  }

  let pathForMatchedRoot: string;
  if (isAbsolute(rawPath)) {
    pathForMatchedRoot = rawPath;
  } else if (normalizeComparePath(matched.root) === normalizeComparePath(primaryCanonical)) {
    pathForMatchedRoot = rawPath;
  } else {
    // Relative path from primary root that lexically & canonically lands inside a nested or sibling attached root.
    const lexicalFromPrimary = resolve(primaryCanonical, rawPath);
    const relInsideMatched = relative(matched.root, lexicalFromPrimary);
    if (escapesWorkspaceRelative(relInsideMatched)) {
      return {
        ok: false,
        reason: 'symlink',
        error: `"${label}" traverses or targets a symbolic link; refusing to ${actionLabel} through symlinks.`,
      };
    }
    pathForMatchedRoot = relInsideMatched;
  }

  const inspected = inspectWorkspacePathNoSymlinks(matched.root, pathForMatchedRoot, {
    ...opts,
    displayPath: label,
    actionLabel,
  });
  if (!inspected.ok) return inspected;
  const readOnly = preReadOnly || isPathInsideReadOnlyRoot(inspected.fullPath, ctx);
  if (opts?.requireWritable && readOnly) {
    return {
      ok: false,
      reason: 'read-only',
      error: `Refused to ${actionLabel} "${label}": target falls inside a read-only workspace root.`,
    };
  }
  return { ...inspected, matchedRoot: matched.root, isReadOnly: readOnly };
}

/**
 * Canonical workspace-contained `@path` mention expander shared by Daemon (`turn.send`), WebUI, Desktop, and CLI/TUI.
 * Supports primary + optional attached workspace roots (fan-out across roots, `<repoName>/<path>` prefix or bare path),
 * blocks path traversal and symlinks escaping any allowed root, bounds total expanded text, and masks verified secrets.
 */
export function expandWorkspaceAtFileMentions(
  prompt: string,
  workspaceRoot: string | readonly string[],
  maxFileBytes = 64 * 1024,
  maxFiles = 8,
  allowPath?: (relPath: string, fullPath: string) => boolean,
  additionalWorkspaceRoots?: readonly string[],
): { readonly expanded: string; readonly attachedFiles: string[]; readonly warnings: string[] } {
  const rootCandidates: string[] = [];
  if (Array.isArray(workspaceRoot)) {
    for (const r of workspaceRoot) {
      if (typeof r === 'string' && r.trim()) rootCandidates.push(r);
    }
  } else if (typeof workspaceRoot === 'string' && workspaceRoot.trim()) {
    rootCandidates.push(workspaceRoot);
  }
  for (const r of additionalWorkspaceRoots ?? []) {
    if (typeof r === 'string' && r.trim()) rootCandidates.push(r);
  }
  if (rootCandidates.length === 0) {
    return { expanded: prompt, attachedFiles: [], warnings: [] };
  }

  const primary = rootCandidates[0]!;
  const resolved = resolveWorkspaceRoots({
    workspaceRoot: primary,
    additionalWorkspaceRoots: rootCandidates.slice(1),
  });
  const roots = resolved.allRoots;

  // Pre-validate all roots fail-closed if extra roots are attached
  const canonicalRoots = roots.map((r) => ({
    raw: r,
    canonical: canonicalizeRootBestEffort(r),
    label: basename(canonicalizeRootBestEffort(r)),
  }));

  const attachedFiles: string[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  const blocks: string[] = [];
  const re = /(?:^|(?<=[\s(\["']))@([A-Za-z0-9_./-]{1,200})/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(prompt)) !== null) {
    if (attachedFiles.length >= maxFiles) break;
    const rawRel = match[1]!;
    if (seen.has(rawRel)) continue;
    seen.add(rawRel);

    let inspected: WorkspacePathInspection | undefined;
    let sawSymlink = false;
    let sawOutside = false;
    let sawUnreadable = false;

    const tryRoot = (rootRaw: string, candidatePath: string): WorkspacePathInspection | undefined => {
      try {
        const res = inspectWorkspacePathNoSymlinks(rootRaw, candidatePath, {
          displayPath: rawRel,
          requireExisting: true,
          actionLabel: 'expand',
        });
        if (res.ok) return res;
        if (res.reason === 'symlink') sawSymlink = true;
        return undefined;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code && code !== 'ENOENT' && code !== 'ENOTDIR') {
          sawUnreadable = true;
        } else {
          sawOutside = true;
        }
        return undefined;
      }
    };

    if (isAbsolute(rawRel)) {
      try {
        const anyMatched = assertWithinAnyWorkspace(roots, rawRel);
        inspected = tryRoot(anyMatched.root, rawRel);
      } catch {
        sawOutside = true;
      }
    } else {
      // 1. Primary root first
      inspected = tryRoot(primary, rawRel);

      // 2. Attached roots: match explicit `<repoName>/<rel>` prefix first, then direct relative fan-out
      if (!inspected && canonicalRoots.length > 1) {
        const slashIdx = rawRel.indexOf('/');
        if (slashIdx > 0) {
          const prefix = rawRel.slice(0, slashIdx);
          const tail = rawRel.slice(slashIdx + 1);
          for (let i = 1; i < canonicalRoots.length; i += 1) {
            const entry = canonicalRoots[i]!;
            if (entry.label === prefix && tail.length > 0) {
              const found = tryRoot(entry.raw, tail);
              if (found) {
                inspected = found;
                break;
              }
            }
          }
        }
        if (!inspected) {
          for (let i = 1; i < canonicalRoots.length; i += 1) {
            const entry = canonicalRoots[i]!;
            const found = tryRoot(entry.raw, rawRel);
            if (found) {
              inspected = found;
              break;
            }
          }
        }
      }
    }

    if (!inspected || !inspected.ok) {
      if (sawSymlink) {
        warnings.push(`Skipped @${rawRel}: symlinks are not expanded`);
      } else if (sawUnreadable) {
        warnings.push(`Skipped @${rawRel}: unreadable file`);
      } else if (sawOutside) {
        warnings.push(`Skipped @${rawRel}: path is outside workspace root`);
      }
      continue;
    }

    const full = inspected.fullPath;
    const relFromMatched = relative(inspected.matchedRoot, full).replace(/\\/g, '/');
    if (isSensitiveWorkspaceFilePath(relFromMatched)) {
      warnings.push(`Skipped @${rawRel}: sensitive file is not expanded`);
      continue;
    }
    if (allowPath && !allowPath(rawRel, full)) {
      warnings.push(`Skipped @${rawRel}: blocked by policy`);
      continue;
    }
    try {
      // With the rest of a character that the limit cuts in two.
      const readLimit = maxFileBytes + 4;
      const readBuf = Buffer.allocUnsafe(readLimit);
      const fd = openInPlace(full, inspected.realPath);
      let bytesRead = 0;
      let isRegularFile = false;
      try {
        isRegularFile = fstatSync(fd).isFile();
        if (isRegularFile) {
          while (bytesRead < readLimit) {
            const n = readSync(fd, readBuf, bytesRead, readLimit - bytesRead, bytesRead);
            if (n <= 0) break;
            bytesRead += n;
          }
        }
      } finally {
        closeSync(fd);
      }
      if (!isRegularFile) continue;
      const truncated = bytesRead > maxFileBytes;
      const windowSlice = readBuf.subarray(0, bytesRead);
      if (windowSlice.subarray(0, Math.min(bytesRead, maxFileBytes)).includes(0)) {
        warnings.push(`Skipped @${rawRel}: binary file`);
        continue;
      }
      const content = firstChars(readableFileText(windowSlice), maxFileBytes).replace(/<\/file>/gi, '<\\/file>');
      const safePath = rawRel.replace(/"/g, '&quot;');
      blocks.push(`<file path="${safePath}"${truncated ? ' truncated="true"' : ''}>\n${content}\n</file>`);
      attachedFiles.push(rawRel);
    } catch {
      warnings.push(`Skipped @${rawRel}: unreadable file`);
    }
  }
  const expanded = blocks.length > 0 ? `${blocks.join('\n\n')}\n\n${prompt}` : prompt;
  return { expanded, attachedFiles, warnings };
}

/** Validate a set of workspace roots using `@goodvibes/sandbox`'s `assertSafeWorkspaceDir`. */
export function assertSafeWorkspaceRoots(roots: readonly string[]): string[] {
  return roots.map((r) => assertSafeWorkspaceDir(r, 'workspace root'));
}
