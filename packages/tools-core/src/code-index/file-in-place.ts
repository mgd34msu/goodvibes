/** Finds a file of a project for the code index, but only where it really is, with no link on the way. */
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { assertWithinWorkspace } from '@goodvibes/sandbox';

export function escapesRelativePath(rel: string): boolean {
  return rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel);
}

/** Everywhere but on Windows a name can hold a backslash. */
export const withSlashes = (path: string): string => (sep === '/' ? path : path.replaceAll(sep, '/'));

export function resolveRelativeWithinWorkspaceRoots(
  root: string,
  rootReal: string,
  relPathRaw: string,
): string | null {
  if (!relPathRaw || relPathRaw.includes('\0')) return null;
  if (isAbsolute(relPathRaw)) {
    // Reject any raw `..` segments on absolute inputs so intermediate symlinks cannot be bypassed
    if (relPathRaw.replace(/\\/g, '/').split('/').includes('..')) return null;
    const absNorm = resolve(relPathRaw);
    const relFromRoot = relative(root, absNorm);
    if (relFromRoot && !escapesRelativePath(relFromRoot)) {
      return withSlashes(relFromRoot);
    }
    const relFromReal = relative(rootReal, absNorm);
    if (relFromReal && !escapesRelativePath(relFromReal)) {
      return withSlashes(relFromReal);
    }
    return null;
  }
  return withSlashes(relPathRaw);
}

/**
 * Walk every path component of the raw un-dereferenced `resolve(workspaceRoot, relPathRaw)`
 * with `lstatSync` BEFORE `assertWithinWorkspace` dereferences symlinks via `realpathSync`.
 * Prevents in-workspace symlinks (e.g. `victim.ts -> .env`) from bypassing `O_NOFOLLOW` or `.gitignore`.
 */
export function resolveSafeNonSymlinkFile(
  workspaceRoot: string,
  relPathRaw: string,
):
  | { readonly kind: 'ok'; readonly fullPath: string; readonly relPath: string; readonly stat: ReturnType<typeof lstatSync> }
  | { readonly kind: 'missing' }
  | { readonly kind: 'rejected' } {
  const root = resolve(workspaceRoot);
  if (!relPathRaw || relPathRaw.includes('\0')) return { kind: 'rejected' };
  let rootReal: string;
  try {
    rootReal = realpathSync(root);
  } catch {
    return { kind: 'rejected' };
  }
  const relCandidate = resolveRelativeWithinWorkspaceRoots(root, rootReal, relPathRaw);
  if (!relCandidate) return { kind: 'rejected' };
  const walkParts = relCandidate.split('/').filter((s) => s.length > 0 && s !== '.');
  if (walkParts.length === 0) return { kind: 'rejected' };
  let cur = rootReal;
  let lastStat: ReturnType<typeof lstatSync> | undefined;
  for (const part of walkParts) {
    if (part === '..') {
      // Never traverse `..` from a non-directory component (e.g. `file.ts/..`)
      if (lastStat !== undefined && !lastStat.isDirectory()) return { kind: 'rejected' };
      cur = resolve(cur, '..');
      const relBack = relative(rootReal, cur);
      if (escapesRelativePath(relBack)) return { kind: 'rejected' };
      try {
        const backStat = lstatSync(cur);
        if (backStat.isSymbolicLink() || !backStat.isDirectory()) return { kind: 'rejected' };
        lastStat = backStat;
      } catch {
        return { kind: 'rejected' };
      }
      continue;
    }
    cur = join(cur, part);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
      return { kind: 'rejected' };
    }
    if (st.isSymbolicLink()) return { kind: 'rejected' };
    lastStat = st;
  }
  const finalRel = withSlashes(relative(rootReal, cur));
  if (!finalRel || escapesRelativePath(finalRel)) return { kind: 'rejected' };
  if (!lastStat || !lastStat.isFile()) return { kind: 'rejected' };
  let fullPath: string;
  try {
    fullPath = assertWithinWorkspace(workspaceRoot, finalRel);
  } catch {
    return { kind: 'rejected' };
  }
  if (resolve(fullPath) !== resolve(cur)) {
    return { kind: 'rejected' };
  }
  return { kind: 'ok', fullPath, relPath: finalRel, stat: lastStat };
}
