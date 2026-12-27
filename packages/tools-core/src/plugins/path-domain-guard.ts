import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { realPath, withSlashes } from '@goodvibes/sandbox';
import { PluginTierRefusalError, type PluginTrustTier } from './trust.ts';

export function normalizePluginRelativePath(rawPath: string): string | null {
  if (typeof rawPath !== 'string' || rawPath.includes('\0')) return null;
  const trimmed = rawPath.trim();
  if (trimmed === '') return '.';
  const slashed = withSlashes(trimmed);
  if (slashed.startsWith('/') || /^[a-zA-Z]:/.test(slashed)) return null;
  const normalized = posix.normalize(slashed);
  if (normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return null;
  }
  if (normalized === '.' || normalized === './') return '.';
  return normalized.replace(/\/+$/, '') || '.';
}

function matchesPluginAllowedPaths(
  norm: string,
  allowedPaths: readonly string[],
): boolean {
  return allowedPaths.some((rawAllowed) => {
    // A manifest may be written on Windows and used elsewhere.
    const allowed = normalizePluginRelativePath(rawAllowed.replaceAll('\\', '/'));
    if (allowed === null) return false;
    if (allowed === '.') return true;
    return norm === allowed || norm.startsWith(`${allowed}/`);
  });
}

function resolveCanonicalRelativeInWorkspace(
  workspaceRoot: string,
  relPath: string,
  rejectSymlinks: boolean,
): { readonly ok: true; readonly canonicalRel: string } | { readonly ok: false; readonly reason: 'symlink' | 'escape' } {
  let rootReal: string;
  try {
    rootReal = realpathSync(resolve(workspaceRoot));
  } catch {
    return { ok: false, reason: 'escape' };
  }
  const rawParts = withSlashes(relPath).split('/').filter((seg) => seg.length > 0);
  let cur = rootReal;
  let seenMissing = false;
  for (const part of rawParts) {
    if (part === '.') continue;
    if (part === '..') {
      if (seenMissing) return { ok: false, reason: 'escape' };
      const parent = dirname(cur);
      const back = relative(rootReal, parent);
      if (back === '..' || back.startsWith(`..${sep}`) || back.startsWith('../') || isAbsolute(back)) {
        return { ok: false, reason: 'escape' };
      }
      cur = parent;
      continue;
    }
    cur = join(cur, part);
    if (seenMissing) continue;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        seenMissing = true;
        continue;
      }
      return { ok: false, reason: 'escape' };
    }
    if (st.isSymbolicLink()) {
      if (rejectSymlinks) {
        return { ok: false, reason: 'symlink' };
      }
      try {
        cur = realPath(cur);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return { ok: false, reason: 'symlink' };
        }
        return { ok: false, reason: 'escape' };
      }
      const checkRel = relative(rootReal, cur);
      if (checkRel === '..' || checkRel.startsWith(`..${sep}`) || checkRel.startsWith('../') || isAbsolute(checkRel)) {
        return { ok: false, reason: 'escape' };
      }
    }
  }
  const finalRel = withSlashes(relative(rootReal, cur));
  if (finalRel === '..' || finalRel.startsWith('../') || isAbsolute(finalRel)) {
    return { ok: false, reason: 'escape' };
  }
  return { ok: true, canonicalRel: finalRel === '' ? '.' : finalRel };
}

export function assertPluginAllowedPath(
  pluginId: string,
  relPath: string,
  allowedPaths: readonly string[] | undefined,
  trustTier: PluginTrustTier,
  capability: 'filesystem.read' | 'filesystem.write' = 'filesystem.read',
  workspaceRoot?: string,
): string {
  const norm = normalizePluginRelativePath(relPath);
  if (norm === null) {
    throw new PluginTierRefusalError(
      `Plugin "${pluginId}" is not allowed to access path "${relPath}" (invalid or escaping relative path).`,
      capability,
      trustTier,
    );
  }
  const hasAllowlist = Boolean(allowedPaths && allowedPaths.length > 0);
  if (hasAllowlist && !matchesPluginAllowedPaths(norm, allowedPaths!)) {
    throw new PluginTierRefusalError(
      `Plugin "${pluginId}" is not allowed to access path "${relPath}" (outside allowedPaths).`,
      capability,
      trustTier,
    );
  }
  if (workspaceRoot) {
    const resolved = resolveCanonicalRelativeInWorkspace(
      workspaceRoot,
      relPath,
      capability === 'filesystem.write',
    );
    if (!resolved.ok) {
      throw new PluginTierRefusalError(
        resolved.reason === 'symlink'
          ? `Plugin "${pluginId}" refused symlink traversal on path "${relPath}".`
          : `Plugin "${pluginId}" is not allowed to access path "${relPath}" (escapes workspace).`,
        capability,
        trustTier,
      );
    }
    if (hasAllowlist && !matchesPluginAllowedPaths(resolved.canonicalRel, allowedPaths!)) {
      throw new PluginTierRefusalError(
        `Plugin "${pluginId}" is not allowed to access path "${relPath}" (resolved target "${resolved.canonicalRel}" outside allowedPaths).`,
        capability,
        trustTier,
      );
    }
    return resolved.canonicalRel;
  }
  return norm;
}

export function isPluginDomainAllowed(hostname: string, allowedDomains: readonly string[]): boolean {
  const normHost = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!normHost) return false;
  return allowedDomains.some((rawDomain) => {
    const d = rawDomain.trim().toLowerCase().replace(/\.+$/, '');
    if (!d) return false;
    if (d.startsWith('*.')) {
      const base = d.slice(2);
      return Boolean(base) && (normHost === base || normHost.endsWith(`.${base}`));
    }
    return normHost === d;
  });
}

export function assertPluginAllowedDomain(
  pluginId: string,
  rawUrl: string,
  allowedDomains: readonly string[] | undefined,
): void {
  if (!allowedDomains || allowedDomains.length === 0) return;
  let hostname: string;
  try {
    hostname = new URL(rawUrl.trim()).hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    throw new Error(`Invalid fetch URL: "${rawUrl}"`);
  }
  if (!isPluginDomainAllowed(hostname, allowedDomains)) {
    throw new PluginTierRefusalError(
      `Plugin "${pluginId}" is not permitted to fetch domain "${hostname}" (outside allowedDomains).`,
      'network.outbound',
      'trusted',
    );
  }
}
