import { realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { CONTRACT_WORKTREE_KINDS, liesInProductWorktreeOfKind } from '../git/product-worktree-marker.js';

// Revocation never makes a previously captured root an ordinary live workspace.
// Only roots outside the product-owned layout are kept: that layout is denied by pattern alone, so
// remembering every view and worktree of every contract would only grow the set and slow each lookup.
const capturedRoots = new Set<string>();

/** The contract kinds of the product worktree layout (git/product-worktree-marker.ts), read from a path alone. */
function isReservedViewPath(path: string): boolean {
  return liesInProductWorktreeOfKind(path, CONTRACT_WORKTREE_KINDS);
}

function resolvedPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    /* A missing reserved view still fails closed below. */
    return absolute;
  }
}

export function rememberCapturedRoot(path: string): void {
  if (!isReservedViewPath(resolvedPath(path))) capturedRoots.add(resolve(path));
}

/** How many roots are remembered individually; the product-owned layout is not one of them. */
export function capturedInputRootCount(): number {
  return capturedRoots.size;
}

export function markCapturedInputPath(path: string): void {
  rememberCapturedRoot(path);
}

export function isCapturedInputPath(path: string): boolean {
  const absolute = resolvedPath(path);
  for (const root of capturedRoots) if (absolute === root || absolute.startsWith(`${root}${sep}`)) return true;
  // Reserved runtime views also fail closed before a restored lease is rebound.
  // This is only a denial check; prefixes never confer original-owner authority.
  return isReservedViewPath(absolute);
}

/**
 * {@link isCapturedInputPath} for an entry a directory listing named, without
 * resolving it: `directoryRealPath` is the real path of a directory that is not
 * captured input, and the entry is not a symbolic link, so its real path is
 * that directory's joined with its name. Nothing at or above the directory is
 * captured, so only the entry itself can be a remembered root or complete the
 * reserved layout.
 */
export function isCapturedInputEntry(directoryRealPath: string, name: string): boolean {
  const absolute = join(directoryRealPath, name);
  return capturedRoots.has(absolute) || isReservedViewPath(absolute);
}
