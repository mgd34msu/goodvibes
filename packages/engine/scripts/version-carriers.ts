/**
 * Every file that carries the release version, in one place: the sync script
 * writes them and the consistency check reads them, so the two cannot drift
 * apart. Paths are relative to the repository root.
 */

/** Compiled fallbacks: `let <declaration> = '<version>';` in a source file. */
export const VERSION_FALLBACKS = [
  { path: 'packages/engine/platform/src/platform/version.ts', declaration: 'version' },
  { path: 'products/daemon/src/version.ts', declaration: '_version' },
  { path: 'products/tui/src/version.ts', declaration: '_version' },
  { path: 'products/agent/src/version.ts', declaration: '_version' },
] as const;

/** Workspace manifests that share the root version. */
export const VERSIONED_WORKSPACES = [
  'packages/engine', 'packages/judgment', 'products/daemon', 'products/tui', 'products/agent', 'products/webui',
] as const;

/** Rust desktop workspace manifest + lockfile workspace crates sharing the root version. */
export const DESKTOP_CARGO_CARRIER = {
  manifestPath: 'products/desktop/Cargo.toml',
  lockPath: 'products/desktop/Cargo.lock',
  workspaceCrates: [
    'gv-theme',
    'gv-protocol',
    'gv-auth',
    'gv-client',
    'gv-markdown',
    'gv-diff',
    'gv-pty',
    'gv-state',
    'gv-app',
  ],
} as const;

export function fallbackPattern(declaration: string): RegExp {
  return new RegExp(`^let ${declaration} = ['"][^'"\\r\\n]*['"];+$`, 'gm');
}

/** The version a compiled fallback declares, or undefined unless there is exactly one declaration. */
export function readFallbackVersion(source: string, declaration: string): string | undefined {
  const matches = [...source.matchAll(fallbackPattern(declaration))];
  if (matches.length !== 1) return undefined;
  return /['"]([^'"\r\n]*)['"]/.exec(matches[0]![0])?.[1];
}

const CARGO_WORKSPACE_VERSION_RE = /(\[workspace\.package\][\s\S]*?^version\s*=\s*")([^"\r\n]+)(")/m;

/** Read `[workspace.package] version = "..."` from a Cargo.toml file. */
export function readCargoWorkspaceVersion(source: string): string | undefined {
  return CARGO_WORKSPACE_VERSION_RE.exec(source)?.[2];
}

/** Rewrite `[workspace.package] version = "..."` in a Cargo.toml file. */
export function writeCargoWorkspaceVersion(source: string, version: string): string {
  if (!CARGO_WORKSPACE_VERSION_RE.test(source)) {
    throw new Error('Expected [workspace.package] version = "..." in Cargo.toml');
  }
  return source.replace(CARGO_WORKSPACE_VERSION_RE, `$1${version}$3`);
}

function cargoLockPackagePattern(crateName: string): RegExp {
  const escaped = crateName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(\\[\\[package\\]\\]\\r?\\nname = "${escaped}"\\r?\\nversion = ")([^"\\r\\n]+)(")`, 'g');
}

/** Read the pinned version of one local workspace crate in Cargo.lock. */
export function readCargoLockCrateVersion(lockSource: string, crateName: string): string | undefined {
  const matches = [...lockSource.matchAll(cargoLockPackagePattern(crateName))];
  if (matches.length !== 1) return undefined;
  return matches[0]![2];
}

/** Rewrite the pinned version of all local workspace crates in Cargo.lock. */
export function writeCargoLockWorkspaceVersions(
  lockSource: string,
  crateNames: readonly string[],
  version: string,
): string {
  let next = lockSource;
  for (const crateName of crateNames) {
    const pattern = cargoLockPackagePattern(crateName);
    const matches = [...next.matchAll(pattern)];
    if (matches.length !== 1) {
      throw new Error(`Expected exactly one [[package]] entry for "${crateName}" in Cargo.lock`);
    }
    next = next.replace(pattern, `$1${version}$3`);
  }
  return next;
}
