import { isAbsolute, normalize, resolve, sep } from 'node:path';
import { resolvePathPreservingSymlinksBeforeDotDot } from '@goodvibes/driver-core';

function joinRawPath(base: string, tail: string): string {
  if (!tail) return base;
  if (isAbsolute(tail)) return tail;
  if (base.endsWith('/') || (process.platform === 'win32' && base.endsWith('\\'))) {
    return `${base}${tail}`;
  }
  return `${base}${sep}${tail}`;
}

/** The paths that a tool call names as they are on the disk, or nothing when one can't be told. */
export function pathsOnDisk(rawPaths: readonly string[] | undefined, cwd: string): readonly string[] | undefined {
  if (!rawPaths || rawPaths.length === 0) return undefined;
  try {
    const resolvedCwd = resolvePathPreservingSymlinksBeforeDotDot(cwd);
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of rawPaths) {
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith('~') || trimmed.includes('\0')) return undefined;
      const rawCandidate = isAbsolute(trimmed) ? trimmed : joinRawPath(resolvedCwd, trimmed);
      const abs = isAbsolute(trimmed) ? normalize(trimmed) : resolve(resolvedCwd, trimmed);
      const canonical = normalize(resolvePathPreservingSymlinksBeforeDotDot(rawCandidate));
      for (const candidate of [canonical, abs]) {
        const key = candidate.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          out.push(candidate);
        }
      }
    }
    return out;
  } catch {
    return undefined;
  }
}

function canonicalizeForOverlap(raw: string): readonly string[] | null {
  const norm = normalize(raw);
  if (!isAbsolute(raw) && !isAbsolute(norm)) {
    return [norm.toLowerCase()];
  }
  try {
    const resolved = normalize(resolvePathPreservingSymlinksBeforeDotDot(raw));
    const lowerNorm = norm.toLowerCase();
    const lowerResolved = resolved.toLowerCase();
    return lowerNorm === lowerResolved ? [lowerResolved] : [lowerResolved, lowerNorm];
  } catch {
    return null;
  }
}

/** Whether two paths are the same or one lies in the other, both in small letters and without links. */
export function foldedPathsOverlap(na: string, nb: string): boolean {
  if (na === nb) return true;
  const aPrefix = na.endsWith(sep) ? na : `${na}${sep}`;
  const bPrefix = nb.endsWith(sep) ? nb : `${nb}${sep}`;
  return nb.startsWith(aPrefix) || na.startsWith(bPrefix);
}

/** Returns true if two paths are equal, nested inside one another, alias via symlinks/case, or cannot be proven disjoint. */
export function pathsOverlap(a: string, b: string): boolean {
  const aAbs = isAbsolute(a);
  const bAbs = isAbsolute(b);
  if (aAbs !== bAbs) return true;
  if (!aAbs && !bAbs) {
    // Normalize relative path pairs against a shared synthetic absolute root deep enough
    // that leading `..` segments never clip at filesystem root, so `.` and `..` properly
    // overlap their relative descendants (e.g. `.` vs `src/app.ts`, `..` vs `.`).
    const countDotDot = (p: string): number =>
      p.split(/[\\/]+/).filter((part) => part === '..').length;
    const depth = Math.max(countDotDot(a), countDotDot(b)) + 2;
    let seg = '__gv_rel__';
    while (a.includes(seg) || b.includes(seg)) seg += '_';
    const syntheticRoot = `/${Array.from({ length: depth }, (_, i) => `${seg}${i}`).join(sep)}`;
    const ra = normalize(resolve(syntheticRoot, a)).toLowerCase();
    const rb = normalize(resolve(syntheticRoot, b)).toLowerCase();
    return foldedPathsOverlap(ra, rb);
  }
  const ca = canonicalizeForOverlap(a);
  const cb = canonicalizeForOverlap(b);
  if (ca === null || cb === null) return true;
  for (const pa of ca) {
    for (const pb of cb) {
      if (foldedPathsOverlap(pa, pb)) return true;
    }
  }
  return false;
}
