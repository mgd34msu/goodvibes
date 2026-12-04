/**
 * sandbox-home.ts, what a sandbox boundary shows of the home directory.
 *
 * Every bubblewrap boundary the product builds (the exec tool's per-command
 * boundary, sandbox sessions, and `runContained` for programs a project, model
 * or plugin chose, contract gates among them) masks $HOME with a private tmpfs
 * (exec/sandbox.ts `buildBwrapArgv`). This is the one policy for what comes
 * back through that mask, applied by `buildBwrapArgv` itself so no caller has
 * a second copy. It is one table, {@link HOME_BINDS}: a toolchain's install
 * and shims are shown read-only, its caches writable (a build outside the
 * sandbox writes them anyway, and they hold nothing secret). A new toolchain
 * is a new row.
 *
 * The owner's secrets are never shown (the GoodVibes state directory, ssh and
 * gpg keys, cloud and registry credentials, browser profiles and caches, shell
 * history): a row that is one of them, lies inside one, or contains home itself
 * is left out, and a secret inside a shown folder is covered again.
 *
 * A folder a row names that does not exist is skipped; the mask is a writable
 * tmpfs, so a cache a build creates there works for that run and is discarded.
 *
 * Cost: a few stat calls per boundary built.
 */
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { resolveGoodVibesDaemonHome, resolveGoodVibesHome } from '../../config/goodvibes-home.js';

/** Paths under home the boundary never shows, relative to home. */
const HOME_SECRETS: readonly string[] = [
  '.goodvibes', '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.password-store',
  '.config/gcloud', '.config/gh', '.config/hub', '.config/op', '.config/git/credentials', '.local/share/keyrings',
  '.netrc', '.git-credentials', '.npmrc', '.pypirc', '.yarnrc', '.yarnrc.yml', '.gem/credentials',
  '.cargo/credentials', '.cargo/credentials.toml',
  '.mozilla', '.config/google-chrome', '.config/chromium', '.config/BraveSoftware', '.config/microsoft-edge',
  '.cache/google-chrome', '.cache/chromium', '.cache/mozilla', '.cache/BraveSoftware', '.cache/microsoft-edge',
  '.bash_history', '.zsh_history', '.local/share/fish/fish_history', '.python_history', '.node_repl_history', '.psql_history', '.mysql_history',
];

/** Paths the boundary already binds read-only from the host. */
const SYSTEM_ROOTS: readonly string[] = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc'];

/** The setting that adds a writable path to every sandbox boundary the exec tool and contract gates run in. */
export const SANDBOX_EXTRA_PATH_SETTING = 'sandbox.workspaceWritable';

/** Where the table's rows resolve from: home, the environment, and the XDG folders with their defaults. */
interface HomeContext {
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly cache: string;
  readonly config: string;
  readonly data: string;
  readonly gopath: readonly string[];
  readonly cargo: string;
  readonly bun: string;
}

interface HomeBindRow {
  readonly paths: (context: HomeContext) => readonly (string | undefined)[];
  readonly access: 'read' | 'write';
  /** Why the row exists, in one line. */
  readonly why: string;
}

/** An absolute path from a variable, else undefined. */
function envPath(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  return value !== undefined && isAbsolute(value) ? resolve(value) : undefined;
}

/** What comes back through the home mask. Each row resolves its variable with its documented default. */
const HOME_BINDS: readonly HomeBindRow[] = [
  // Installs and shims: read-only.
  { access: 'read', paths: (c) => [envPath(c.env, 'RUSTUP_HOME') ?? join(c.home, '.rustup')], why: 'rustup toolchains the cargo and rustc shims run' },
  { access: 'read', paths: (c) => [join(c.cargo, 'bin'), join(c.cargo, 'config.toml'), join(c.cargo, 'config')], why: 'cargo shims and installed binaries, and cargo configuration' },
  { access: 'read', paths: (c) => [envPath(c.env, 'NVM_DIR') ?? join(c.home, '.nvm')], why: 'node versions nvm installed' },
  { access: 'read', paths: (c) => [envPath(c.env, 'PYENV_ROOT') ?? join(c.home, '.pyenv')], why: 'python versions and shims pyenv installed' },
  { access: 'read', paths: (c) => [envPath(c.env, 'ASDF_DATA_DIR') ?? join(c.home, '.asdf')], why: 'tool versions and shims asdf installed' },
  { access: 'read', paths: (c) => [envPath(c.env, 'MISE_DATA_DIR') ?? join(c.data, 'mise')], why: 'tool versions and shims mise installed' },
  { access: 'read', paths: (c) => [join(c.bun, 'bin')], why: 'the bun binary and globally installed bun tools' },
  { access: 'read', paths: (c) => [join(c.home, '.local', 'bin'), join(c.data, 'uv'), join(c.home, '.local', 'pipx')], why: 'user-installed CLI shims and Python uv/pipx toolchains (for uvx/pipx MCP servers)' },
  { access: 'read', paths: (c) => c.gopath.map((entry) => join(entry, 'bin')), why: 'go tools installed with go install' },
  { access: 'read', paths: (c) => [join(c.home, '.gitconfig'), join(c.config, 'git')], why: 'the user-level git configuration builds and tools read' },
  { access: 'read', paths: (c) => (c.env.PATH ?? '').split(delimiter).filter((entry) => isAbsolute(entry)).map((entry) => resolve(entry)).filter((entry) => within(entry, c.home)), why: 'programs on PATH installed inside home' },
  // Caches: writable.
  { access: 'write', paths: (c) => [envPath(c.env, 'GOCACHE') ?? join(c.cache, 'go-build')], why: 'go build cache' },
  { access: 'write', paths: (c) => [envPath(c.env, 'GOMODCACHE') ?? join(c.gopath[0]!, 'pkg', 'mod'), ...c.gopath.map((entry) => join(entry, 'pkg'))], why: 'go module download cache' },
  { access: 'write', paths: (c) => [join(c.cargo, 'registry'), join(c.cargo, 'git')], why: 'cargo registry index, crate downloads and git checkouts' },
  { access: 'write', paths: (c) => [envPath(c.env, 'BUN_INSTALL_CACHE_DIR') ?? join(c.bun, 'install', 'cache')], why: 'bun install package cache' },
  { access: 'write', paths: (c) => [envPath(c.env, 'npm_config_cache') ?? envPath(c.env, 'NPM_CONFIG_CACHE') ?? join(c.home, '.npm')], why: 'npm package cache' },
  { access: 'write', paths: (c) => [envPath(c.env, 'PNPM_STORE_DIR') ?? join(c.data, 'pnpm', 'store')], why: 'pnpm content-addressed store' },
  { access: 'write', paths: (c) => [envPath(c.env, 'YARN_CACHE_FOLDER') ?? join(c.cache, 'yarn'), join(c.home, '.yarn', 'berry', 'cache')], why: 'yarn package cache' },
  { access: 'write', paths: (c) => [envPath(c.env, 'PIP_CACHE_DIR') ?? join(c.cache, 'pip'), envPath(c.env, 'UV_CACHE_DIR') ?? join(c.cache, 'uv'), join(c.cache, 'npx')], why: 'pip, uv, and npx package caches' },
  {
    access: 'write',
    paths: (c) => process.platform === 'darwin'
      ? [
          join(c.home, 'Library', 'Caches', 'pip'),
          join(c.home, 'Library', 'Caches', 'uv'),
          join(c.home, 'Library', 'Caches', 'pnpm'),
          join(c.home, 'Library', 'Caches', 'Yarn'),
        ]
      : [],
    why: 'macOS package-manager caches used by npx, uvx, pip, pnpm, and yarn MCP servers',
  },
  { access: 'write', paths: (c) => [c.cache], why: 'the XDG cache folder other tools fill (its browser caches stay hidden)' },
];

export interface SandboxHomeBind {
  readonly path: string;
  readonly access: 'read' | 'write';
}

export interface SandboxHomeView {
  /** Shown after the mask, shallowest first, so a deeper bind of other access wins inside its parent. */
  readonly binds: readonly SandboxHomeBind[];
  /** Secrets inside a shown folder, covered again after everything is shown. */
  readonly hidden: readonly { readonly path: string; readonly kind: 'file' | 'dir' }[];
}

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

function contextOf(home: string, env: NodeJS.ProcessEnv): HomeContext {
  const gopath = (env.GOPATH ?? '').split(delimiter).filter((entry) => isAbsolute(entry)).map((entry) => resolve(entry));
  return {
    home,
    env,
    cache: envPath(env, 'XDG_CACHE_HOME') ?? join(home, '.cache'),
    config: envPath(env, 'XDG_CONFIG_HOME') ?? join(home, '.config'),
    data: envPath(env, 'XDG_DATA_HOME') ?? join(home, '.local', 'share'),
    gopath: gopath.length > 0 ? gopath : [join(home, 'go')],
    cargo: envPath(env, 'CARGO_HOME') ?? join(home, '.cargo'),
    bun: envPath(env, 'BUN_INSTALL') ?? join(home, '.bun'),
  };
}

const BROWSER_CACHE_SUBDIRS = [
  'google-chrome',
  'chromium',
  'mozilla',
  'BraveSoftware',
  'microsoft-edge',
] as const;

const PREFIX_PROTECTED_ROOTS = [
  ...SYSTEM_ROOTS,
  '/private/etc',
  '/dev',
  '/proc',
  '/run',
  '/var/run',
  '/private/var/run',
] as const;

const EXACT_PROTECTED_ROOTS = new Set([
  '/',
  '/private',
  '/var',
  '/private/var',
  '/tmp',
  '/private/tmp',
  '/var/tmp',
  '/private/var/tmp',
  '/System',
  '/Volumes',
  '/Users',
  '/home',
  '/var/home',
]);

export function isProtectedCoverRoot(rawPath: string): boolean {
  const canonical = canonicalizePath(rawPath);
  if (EXACT_PROTECTED_ROOTS.has(rawPath) || EXACT_PROTECTED_ROOTS.has(canonical)) return true;
  for (const root of PREFIX_PROTECTED_ROOTS) {
    const canonicalRoot = canonicalizePath(root);
    if (
      within(rawPath, root) || within(root, rawPath)
      || within(canonical, root) || within(root, canonical)
      || within(canonical, canonicalRoot) || within(canonicalRoot, canonical)
    ) {
      return true;
    }
  }
  return false;
}

function projectSubpath(target: string, fromRoot: string, toRoot: string): string {
  if (target === fromRoot) return toRoot;
  const rel = fromRoot === sep ? target.slice(1) : target.slice(fromRoot.length + 1);
  return join(toRoot, rel);
}

const XDG_CONFIG_SECRETS = [
  'gcloud',
  'gh',
  'hub',
  'op',
  'google-chrome',
  'chromium',
  'BraveSoftware',
  'microsoft-edge',
  join('git', 'credentials'),
] as const;

const XDG_DATA_SECRETS = [
  'keyrings',
  join('fish', 'fish_history'),
] as const;

/** All home-directory secrets (including relocated CARGO_HOME, XDG_CONFIG_HOME, XDG_DATA_HOME, and XDG_CACHE_HOME). */
export function buildHomeSecretsList(home: string, env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const context = contextOf(resolve(home), env);
  const root = context.home;
  const canonicalRoot = canonicalizePath(root);
  const rootVariants = canonicalRoot !== root ? [root, canonicalRoot] : [root];
  const variantPair = (rawPath: string): readonly string[] => {
    const can = canonicalizePath(rawPath);
    return can !== rawPath ? [rawPath, can] : [rawPath];
  };
  return [...new Set([
    ...rootVariants.flatMap((base) => HOME_SECRETS.map((relative) => join(base, relative))),
    // Cargo keeps registry tokens in its home, wherever CARGO_HOME puts it.
    ...variantPair(context.cargo).flatMap((base) => [join(base, 'credentials'), join(base, 'credentials.toml')]),
    // XDG config secrets stay hidden wherever XDG_CONFIG_HOME puts the config folder.
    ...variantPair(context.config).flatMap((base) => XDG_CONFIG_SECRETS.map((sub) => join(base, sub))),
    // XDG data secrets stay hidden wherever XDG_DATA_HOME puts the data folder.
    ...variantPair(context.data).flatMap((base) => XDG_DATA_SECRETS.map((sub) => join(base, sub))),
    // Browser caches stay hidden wherever XDG_CACHE_HOME puts the cache folder.
    ...variantPair(context.cache).flatMap((base) => BROWSER_CACHE_SUBDIRS.map((sub) => join(base, sub))),
  ])];
}

function isTopLevelBindMountpoint(path: string, binds: readonly SandboxHomeBind[]): boolean {
  return binds.some((b) => b.path === path) && !binds.some((b) => b.path !== path && within(path, b.path));
}

function collectHiddenSecretsForBinds(
  secrets: readonly string[],
  binds: readonly SandboxHomeBind[],
): { path: string; kind: 'file' | 'dir' }[] {
  const bindsWithCanonical = binds.map((shown) => ({ ...shown, canonicalPath: canonicalizePath(shown.path) }));
  const hidden: { path: string; kind: 'file' | 'dir' }[] = [];
  const seenHidden = new Set<string>();
  const pushHidden = (targetPath: string, kind: 'file' | 'dir'): void => {
    if (seenHidden.has(targetPath)) return;
    seenHidden.add(targetPath);
    hidden.push({ path: targetPath, kind });
  };
  for (const secret of secrets) {
    let lst: ReturnType<typeof lstatSync>;
    try { lst = lstatSync(secret); } catch { continue; }
    const real = canonicalizePath(secret);
    let targetKind: 'file' | 'dir';
    try { targetKind = statSync(real).isDirectory() ? 'dir' : 'file'; } catch { continue; }
    const secretInShownBind = bindsWithCanonical.some((shown) => within(secret, shown.path));
    const matchingRealBinds = bindsWithCanonical.filter((shown) => within(real, shown.canonicalPath));
    // Inverse case: a bind targets a strict subpath inside a directory secret (e.g. ~/.ssh/id_rsa,
    // ~/.gnupg/private-keys-v1.d, or a symlink `/tmp/key -> ~/.ssh/id_rsa`).
    const bindsInsideSecret = targetKind === 'dir'
      ? bindsWithCanonical.filter((shown) =>
          (shown.canonicalPath !== real && within(shown.canonicalPath, real))
          || (shown.path !== secret && within(shown.path, secret)),
        )
      : [];
    if (!secretInShownBind && matchingRealBinds.length === 0 && bindsInsideSecret.length === 0) continue;
    for (const shown of matchingRealBinds) {
      const projected = projectSubpath(real, shown.canonicalPath, shown.path);
      if ((!isLeafSymlink(projected) || isTopLevelBindMountpoint(projected, binds)) && !isProtectedCoverRoot(projected)) {
        pushHidden(projected, targetKind);
      }
      if (real !== projected && !isProtectedCoverRoot(real) && (!isLeafSymlink(real) || isTopLevelBindMountpoint(real, binds))) {
        pushHidden(real, targetKind);
      }
    }
    for (const shown of bindsInsideSecret) {
      let shownKind: 'file' | 'dir';
      try { shownKind = statSync(shown.canonicalPath).isDirectory() ? 'dir' : 'file'; } catch { continue; }
      if ((!isLeafSymlink(shown.path) || isTopLevelBindMountpoint(shown.path, binds)) && !isProtectedCoverRoot(shown.path)) {
        pushHidden(shown.path, shownKind);
      }
      if (
        shown.canonicalPath !== shown.path
        && !isProtectedCoverRoot(shown.canonicalPath)
        && (!isLeafSymlink(shown.canonicalPath) || isTopLevelBindMountpoint(shown.canonicalPath, binds))
      ) {
        pushHidden(shown.canonicalPath, shownKind);
      }
    }
    if (secretInShownBind) {
      if (!lst.isSymbolicLink() && !isProtectedCoverRoot(secret)) pushHidden(secret, lst.isDirectory() ? 'dir' : 'file');
      if (matchingRealBinds.length === 0 && !isProtectedCoverRoot(real) && !isLeafSymlink(real)) {
        // Symlink inside a shown folder whose target lies outside `binds` (e.g. macOS Seatbelt):
        // record the canonical target so Seatbelt denies it while bwrap filters external mounts.
        pushHidden(real, targetKind);
      }
    }
  }
  return hidden;
}

/** What the boundary shows of `home`: the table's paths that exist, outside the system roots and the secrets. */
export function sandboxHomeView(home: string, env: NodeJS.ProcessEnv = process.env): SandboxHomeView {
  const context = contextOf(resolve(home), env);
  const root = context.home;
  const canonicalRoot = canonicalizePath(root);
  const rootVariants = canonicalRoot !== root ? [root, canonicalRoot] : [root];
  const stateRoots = goodVibesStateRoots(env, root, { includeAbsent: true });
  const secrets = buildHomeSecretsList(home, env);
  const excludedSecretRoots = [...new Set([...secrets, ...stateRoots])];
  const canonicalExcludedSecretRoots = [...new Set(excludedSecretRoots.map((secret) => canonicalizePath(secret)))];
  const candidates: SandboxHomeBind[] = [];
  for (const row of HOME_BINDS) {
    for (const path of row.paths(context)) {
      if (path === undefined || path === '/') continue;
      const canonicalPath = canonicalizePath(path);
      if (rootVariants.some((r) => within(r, path)) || within(canonicalRoot, canonicalPath)) continue; // home itself, or above it
      if (isProtectedCoverRoot(path)) continue;
      if (
        excludedSecretRoots.some((secret) => within(path, secret))
        || canonicalExcludedSecretRoots.some((secret) => within(canonicalPath, secret))
        || !existsSync(path)
      ) continue;
      candidates.push({ path, access: row.access });
    }
  }
  // Shallowest first; a path whose nearest shown ancestor has the same access needs no bind of its own.
  const depth = (path: string): number => path.split(sep).length;
  candidates.sort((a, b) => depth(a.path) - depth(b.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const binds: SandboxHomeBind[] = [];
  for (const candidate of candidates) {
    const parent = [...binds].reverse().find((shown) => within(candidate.path, shown.path));
    if (parent !== undefined && (parent.access === candidate.access || parent.path === candidate.path)) continue;
    binds.push(candidate);
  }
  const gvStateRootSet = new Set(stateRoots.flatMap((p) => [p, canonicalizePath(p)]));
  const nonStateSecrets = secrets.filter(
    (secret) => !gvStateRootSet.has(secret) && !gvStateRootSet.has(canonicalizePath(secret))
      && !stateRoots.some((sr) => within(secret, sr) || within(canonicalizePath(secret), canonicalizePath(sr))),
  );
  const hidden = collectHiddenSecretsForBinds(nonStateSecrets, binds);
  return { binds, hidden };
}

/** The bubblewrap arguments that show the view's folders through the home mask, in order. */
export function sandboxHomeBindArgs(view: SandboxHomeView): string[] {
  return view.binds.flatMap((bind) => [bind.access === 'write' ? '--bind-try' : '--ro-bind-try', bind.path, bind.path]);
}

function isLeafSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Resolve `targetPath` segment-by-segment in bwrap's mount namespace (resolving
 * symlinks BEFORE handling `..`, respecting earlier `--tmpfs` masks, and verifying
 * that the VFS-resolved leaf exists on disk with matching kind and is mountable).
 * Returns the VFS-resolved target path when mountable, or `null` when unmountable.
 */
function resolveMountableBwrapTarget(
  targetPath: string,
  expectedKind: 'file' | 'dir',
  binds: readonly SandboxHomeBind[],
  maskedDirPrefixes: readonly string[] = [],
): string | null {
  const MAX_SYMLINK_HOPS = 40;
  const deepestBindOf = (path: string): SandboxHomeBind | undefined =>
    [...binds].reverse().find((shown) => within(path, shown.path));
  const isAncestorOfAnyBind = (path: string): boolean =>
    binds.some((shown) => within(shown.path, path));
  const isUnderMaskedTmpfs = (path: string): boolean =>
    maskedDirPrefixes.some((masked) => path !== masked && within(path, masked));

  const startBind = deepestBindOf(targetPath);
  if (!startBind) return null;
  if (isUnderMaskedTmpfs(targetPath)) return null;

  let resolvedLeaf: string;
  if (targetPath === startBind.path) {
    resolvedLeaf = targetPath;
  } else {
    let hops = 0;
    const resolveVfsSegments = (
      baseDir: string,
      rawPath: string,
      allowAncestorResult: boolean,
    ): string | null => {
      let cursor = isAbsolute(rawPath) ? '/' : baseDir;
      const segments = rawPath.split(sep);
      for (const seg of segments) {
        if (!seg || seg === '.') continue;
        if (seg === '..') {
          cursor = dirname(cursor);
          if (!deepestBindOf(cursor) && !isAncestorOfAnyBind(cursor)) return null;
          continue;
        }
        cursor = cursor === '/' ? `/${seg}` : `${cursor}${sep}${seg}`;
        if (isUnderMaskedTmpfs(cursor)) return null;
        const inBind = deepestBindOf(cursor);
        if (!inBind) {
          if (!isAncestorOfAnyBind(cursor)) return null;
          continue;
        }
        if (isLeafSymlink(cursor) && !isTopLevelBindMountpoint(cursor, binds)) {
          hops += 1;
          if (hops > MAX_SYMLINK_HOPS) return null;
          let rawLink: string;
          try {
            rawLink = readlinkSync(cursor);
          } catch {
            return null;
          }
          const resolvedNext = resolveVfsSegments(dirname(cursor), rawLink, true);
          if (resolvedNext === null) return null;
          cursor = resolvedNext;
        }
      }
      if (isUnderMaskedTmpfs(cursor)) return null;
      if (deepestBindOf(cursor)) return cursor;
      return allowAncestorResult && isAncestorOfAnyBind(cursor) ? cursor : null;
    };

    const parentDir = dirname(targetPath);
    let resolvedParent: string;
    if (parentDir === startBind.path) {
      resolvedParent = startBind.path;
    } else {
      const relParent = startBind.path === sep ? parentDir.slice(1) : parentDir.slice(startBind.path.length + 1);
      const walked = resolveVfsSegments(startBind.path, relParent, false);
      if (walked === null) return null;
      resolvedParent = walked;
    }
    resolvedLeaf = join(resolvedParent, basename(targetPath));
    if (!deepestBindOf(resolvedLeaf) || isUnderMaskedTmpfs(resolvedLeaf)) return null;
  }

  // Verify the VFS-resolved leaf itself exists with matching kind and is not a
  // non-top-level symlink (which would abort bwrap with ENOENT/EROFS/symlink error).
  const isTopLevelLeaf = isTopLevelBindMountpoint(resolvedLeaf, binds);
  try {
    const lst = lstatSync(resolvedLeaf);
    if (lst.isSymbolicLink() && !isTopLevelLeaf) return null;
    const actualSt = lst.isSymbolicLink() ? statSync(resolvedLeaf) : lst;
    const actualKind = actualSt.isDirectory() ? 'dir' : 'file';
    if (actualKind !== expectedKind) return null;
  } catch {
    return null;
  }
  return resolvedLeaf;
}

/**
 * Compute the effective bwrap bind table in actual mount order: each mounted
 * overlay (`readOnlyExtras`, then `workspaceDir`, then `writableExtras`) shadows
 * and replaces any *earlier* bind whose path lies inside that overlay.
 */
function effectiveBwrapBinds(
  baseBinds: readonly SandboxHomeBind[],
  overlayPaths: readonly string[],
): readonly SandboxHomeBind[] {
  const depth = (path: string): number => path.split(sep).length;
  let active: SandboxHomeBind[] = [...baseBinds];
  for (const rawOverlay of overlayPaths) {
    const overlay = resolve(rawOverlay);
    if (!existsSync(overlay)) continue;
    active = active.filter((bind) => !within(bind.path, overlay));
    active.push({ path: overlay, access: 'write' as const });
  }
  return active.sort((a, b) => depth(a.path) - depth(b.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function recordMaskedDir(maskedDirs: string[], lexicalPath: string, resolvedPath: string): void {
  if (!maskedDirs.includes(lexicalPath)) maskedDirs.push(lexicalPath);
  if (resolvedPath !== lexicalPath && !maskedDirs.includes(resolvedPath)) maskedDirs.push(resolvedPath);
}

/** The bubblewrap arguments that cover the secrets inside the shown folders again; emitted after every other bind. */
export function sandboxHomeCoverArgs(
  view: SandboxHomeView,
  overlayPaths: readonly string[] = [],
  maskedDirs: string[] = [],
): string[] {
  const binds = overlayPaths.length > 0 ? effectiveBwrapBinds(view.binds, overlayPaths) : view.binds;
  const args: string[] = [];
  for (const secret of view.hidden) {
    const resolvedLeaf = resolveMountableBwrapTarget(secret.path, secret.kind, binds, maskedDirs);
    if (resolvedLeaf === null) continue;
    if (secret.kind === 'dir') {
      args.push('--tmpfs', secret.path);
      recordMaskedDir(maskedDirs, secret.path, resolvedLeaf);
    } else {
      args.push('--ro-bind', '/dev/null', secret.path);
    }
  }
  return args;
}

/**
 * Cover any existing `HOME_SECRETS` (other than `.goodvibes`, handled with worktree
 * carve-outs by `goodVibesStateCoverArgs`) that would otherwise be exposed because
 * `workspaceDir`, `readOnlyExtras`, or `writableExtras` binds `$HOME` or a parent dir.
 */
export function homeSecretsUnderBindsCoverArgs(
  home: string,
  extraBoundPaths: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  maskedDirs: string[] = [],
): string[] {
  const normalizedHome = resolve(home);
  const canonicalHome = canonicalizePath(normalizedHome);
  const gvRoots = [join(normalizedHome, '.goodvibes'), join(canonicalHome, '.goodvibes')];
  const secrets = buildHomeSecretsList(home, env).filter(
    (secret) => !gvRoots.some((gv) => within(secret, gv)),
  );
  const syntheticBinds = effectiveBwrapBinds([], extraBoundPaths);
  if (syntheticBinds.length === 0) return [];
  const effectiveWithHome = effectiveBwrapBinds(sandboxHomeView(home, env).binds, extraBoundPaths);
  const hidden = collectHiddenSecretsForBinds(secrets, syntheticBinds);
  const args: string[] = [];
  for (const secret of hidden) {
    const resolvedLeaf = resolveMountableBwrapTarget(secret.path, secret.kind, effectiveWithHome, maskedDirs);
    if (resolvedLeaf === null) continue;
    if (secret.kind === 'dir') {
      args.push('--tmpfs', secret.path);
      recordMaskedDir(maskedDirs, secret.path, resolvedLeaf);
    } else {
      args.push('--ro-bind', '/dev/null', secret.path);
    }
  }
  return args;
}

interface CoverAroundOptions {
  readonly visited: Set<string>;
  readonly protectedAncestors: readonly string[];
  readonly aliasPairs: readonly (readonly [string, string])[];
  readonly enclosingStateRoots?: readonly string[] | undefined;
  readonly canMountTarget?: ((targetPath: string) => boolean) | undefined;
}

/**
 * What to cover of `dir` so nothing in it shows, except the folders a boundary must keep (`keep`: the workspace, the
 * working directory, the writable extras), which may lie inside it (a worktree kept under the GoodVibes state): the
 * whole folder when none is inside it, else every entry not on the way to one, entry by entry.
 */
function coverAround(
  dir: string,
  keep: readonly string[],
  out: { path: string; kind: 'file' | 'dir' }[],
  options: CoverAroundOptions,
): void {
  const canMount = options.canMountTarget ?? ((targetPath: string): boolean => !isLeafSymlink(targetPath));
  const canonicalDir = canonicalizePath(dir);
  if (options.visited.has(canonicalDir)) return;
  const inside = keep.filter((path) => within(path, dir));
  if (inside.length === 0) {
    if (canMount(dir)) out.push({ path: dir, kind: 'dir' });
    return;
  }
  if (inside.some((path) => path === dir)) return;
  options.visited.add(canonicalDir);
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return; }
  for (const name of entries) {
    const child = join(dir, name);
    let lst: ReturnType<typeof lstatSync>;
    try { lst = lstatSync(child); } catch { continue; }
    if (lst.isDirectory()) {
      coverAround(child, keep, out, options);
    } else if (lst.isSymbolicLink()) {
      // Resolve the symlink target FIRST so protected system roots, protected ancestors,
      // and projected kept worktrees are checked consistently before any recursion.
      let real: string;
      let targetSt: ReturnType<typeof statSync>;
      try {
        real = realpathSync(child);
        targetSt = statSync(real);
      } catch {
        continue; // broken symlink leaks nothing
      }
      if (
        isProtectedCoverRoot(real)
        || options.protectedAncestors.some((ancestor) => within(ancestor, real))
      ) continue;
      const isAncestorOfStateRoot = (kept: string): boolean =>
        (options.enclosingStateRoots ?? []).some((rootDir) => within(rootDir, kept));
      const projectedKeep = projectKeptAcrossAlias(keep, child, real);
      if (projectedKeep.some((kept) => kept === child || kept === real)) continue;
      // Never cover a target strictly inside a non-ancestor kept worktree.
      if (projectedKeep.some((kept) => !isAncestorOfStateRoot(kept) && within(real, kept))) continue;

      const strictlyInsideTarget = targetSt.isDirectory() && projectedKeep.some(
        (kept) => (kept !== child && within(kept, child)) || (kept !== real && within(kept, real)),
      );
      if (strictlyInsideTarget) {
        const baseVisited = new Set(options.visited);
        // Only canonical roots belong in `enclosingStateRoots` so a lexical alias mounted
        // inside an external workspace never makes `isAncestorOfStateRoot(workspace)` true.
        const nextRoots = [...(options.enclosingStateRoots ?? []), real];
        coverAround(child, projectedKeep, out, {
          ...options,
          visited: new Set(baseVisited),
          enclosingStateRoots: nextRoots,
        });
        if (real !== child) {
          coverAround(real, projectedKeep, out, {
            ...options,
            visited: new Set(baseVisited),
            enclosingStateRoots: nextRoots,
          });
        }
        const strictlyNestedKept = projectedKeep.filter(
          (kept) => (kept !== real && within(kept, real)) || (kept !== child && within(kept, child)),
        );
        for (const [lexicalRoot, canonicalRoot] of options.aliasPairs) {
          if (lexicalRoot === canonicalRoot) continue;
          if (within(real, canonicalRoot)) {
            const mapped = projectSubpath(real, canonicalRoot, lexicalRoot);
            if (
              mapped === child
              || mapped === real
              || isProtectedCoverRoot(mapped)
              || options.protectedAncestors.some((ancestor) => within(ancestor, mapped))
            ) continue;
            coverAround(mapped, projectKeptAcrossAlias(projectedKeep, mapped, real), out, {
              ...options,
              visited: new Set(baseVisited),
              enclosingStateRoots: nextRoots,
            });
          } else if (within(canonicalRoot, real)) {
            if (
              lexicalRoot === child
              || lexicalRoot === real
              || isProtectedCoverRoot(lexicalRoot)
              || options.protectedAncestors.some((ancestor) => within(ancestor, lexicalRoot))
              || !canMount(lexicalRoot)
            ) continue;
            if (strictlyNestedKept.some((kept) => within(lexicalRoot, kept) || within(canonicalRoot, kept))) continue;
            let aliasSt: ReturnType<typeof statSync>;
            try { aliasSt = statSync(canonicalRoot); } catch { continue; }
            if (!aliasSt.isDirectory()) {
              out.push({ path: lexicalRoot, kind: 'file' });
            } else {
              // Preserve ALL kept paths (including external workspaces) during recursive walk.
              const aliasKeep = projectKeptAcrossAlias(projectedKeep, lexicalRoot, canonicalRoot);
              coverAround(lexicalRoot, aliasKeep, out, {
                ...options,
                visited: new Set(baseVisited),
                enclosingStateRoots: [...nextRoots, canonicalRoot],
              });
            }
          }
        }
      } else {
        // Cover the symlink's resolved target instead of mounting on the symlink leaf itself,
        // which causes bubblewrap to abort with "Can't mount on symlink destination".
        const emitTarget = (target: string, canonicalTarget: string): void => {
          if (!canMount(target)) return;
          if (targetSt.isDirectory()) {
            coverAround(target, projectedKeep, out, {
              ...options,
              visited: new Set(options.visited),
              enclosingStateRoots: [...(options.enclosingStateRoots ?? []), canonicalTarget],
            });
          } else {
            out.push({ path: target, kind: 'file' });
          }
        };
        emitTarget(real, real);
        for (const [lexicalRoot, canonicalRoot] of options.aliasPairs) {
          if (lexicalRoot === canonicalRoot) continue;
          if (within(real, canonicalRoot)) {
            const mapped = projectSubpath(real, canonicalRoot, lexicalRoot);
            if (isProtectedCoverRoot(mapped) || options.protectedAncestors.some((ancestor) => within(ancestor, mapped))) continue;
            emitTarget(mapped, real);
          } else if (targetSt.isDirectory() && within(canonicalRoot, real)) {
            if (
              isProtectedCoverRoot(lexicalRoot)
              || options.protectedAncestors.some((ancestor) => within(ancestor, lexicalRoot))
              || !canMount(lexicalRoot)
            ) continue;
            try {
              const aliasSt = statSync(canonicalRoot);
              out.push({ path: lexicalRoot, kind: aliasSt.isDirectory() ? 'dir' : 'file' });
            } catch { /* broken symlink */ }
          }
        }
      }
    } else {
      out.push({ path: child, kind: 'file' });
    }
  }
}

function canonicalizePath(rawPath: string): string {
  const lexical = resolve(rawPath);
  try {
    return realpathSync(lexical);
  } catch {
    const suffix: string[] = [];
    let cursor = lexical;
    while (true) {
      const parent = dirname(cursor);
      if (parent === cursor) return lexical;
      suffix.push(cursor.slice(parent === '/' ? 1 : parent.length + 1));
      cursor = parent;
      try {
        const realAncestor = realpathSync(cursor);
        const tail = suffix.reverse().join(sep);
        return realAncestor === '/' ? `/${tail}` : `${realAncestor}${sep}${tail}`;
      } catch {
        // Keep walking up until an existing ancestor resolves.
      }
    }
  }
}

/**
 * Project kept paths across a `(lexicalDir, canonicalDir)` alias pair so a
 * kept worktree passed through either symlinked ancestor is preserved on both.
 */
function projectKeptAcrossAlias(
  baseKept: readonly string[],
  lexicalDir: string,
  canonicalDir: string,
): readonly string[] {
  if (lexicalDir === canonicalDir) return baseKept;
  const projected = new Set<string>(baseKept);
  for (const kept of baseKept) {
    if (within(kept, lexicalDir)) {
      projected.add(projectSubpath(kept, lexicalDir, canonicalDir));
    }
    if (within(kept, canonicalDir)) {
      projected.add(projectSubpath(kept, canonicalDir, lexicalDir));
    }
  }
  return [...projected];
}

/**
 * The GoodVibes state roots (`.goodvibes`, `.goodvibes/daemon`, and `GOODVIBES_DAEMON_HOME`),
 * excluding any symlink target that resolves to a system/runtime root or `$HOME` ancestor.
 */
export function goodVibesStateRoots(
  env: NodeJS.ProcessEnv = process.env,
  maskHomeDir?: string,
  options?: { readonly includeAbsent?: boolean | undefined },
): readonly string[] {
  const root = resolveGoodVibesHome(env);
  const canonicalRoot = canonicalizePath(root);
  const canonicalMaskHome = maskHomeDir ? canonicalizePath(maskHomeDir) : undefined;
  const candidates = [
    join(root, '.goodvibes'),
    join(root, '.goodvibes', 'daemon'),
    ...(canonicalRoot !== resolve(root) ? [join(canonicalRoot, '.goodvibes'), join(canonicalRoot, '.goodvibes', 'daemon')] : []),
    resolveGoodVibesDaemonHome(root, env),
    ...(maskHomeDir ? [join(maskHomeDir, '.goodvibes'), join(maskHomeDir, '.goodvibes', 'daemon')] : []),
    ...(canonicalMaskHome && maskHomeDir && canonicalMaskHome !== resolve(maskHomeDir)
      ? [join(canonicalMaskHome, '.goodvibes'), join(canonicalMaskHome, '.goodvibes', 'daemon')]
      : []),
  ];
  const protectedAncestors = [...new Set([
    resolve(root),
    canonicalizePath(root),
    ...(maskHomeDir ? [resolve(maskHomeDir), canonicalizePath(maskHomeDir)] : []),
  ])];
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    const lexical = resolve(raw);
    const canonical = canonicalizePath(lexical);
    if (isProtectedCoverRoot(canonical)) continue;
    if (protectedAncestors.some((ancestor) => within(ancestor, canonical))) continue;
    if (options?.includeAbsent !== true && !existsSync(canonical)) continue;
    const parentDir = dirname(lexical);
    const canonicalParentLeaf = parentDir !== lexical
      ? join(canonicalizePath(parentDir), basename(lexical))
      : lexical;
    for (const variant of new Set([lexical, canonicalParentLeaf, canonical])) {
      if (isProtectedCoverRoot(variant)) continue;
      if (protectedAncestors.some((ancestor) => within(ancestor, variant))) continue;
      if (seen.has(variant)) continue;
      seen.add(variant);
      resolved.push(variant);
    }
  }
  return resolved;
}

export function goodVibesStateCovers(
  keep: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  maskHomeDir?: string,
  extraAliasPaths: readonly string[] = [],
): readonly { readonly path: string; readonly kind: 'file' | 'dir' }[] {
  const root = resolveGoodVibesHome(env);
  const candidateRoots = [
    join(root, '.goodvibes'),
    join(root, '.goodvibes', 'daemon'),
    resolveGoodVibesDaemonHome(root, env),
    ...(maskHomeDir ? [join(maskHomeDir, '.goodvibes'), join(maskHomeDir, '.goodvibes', 'daemon')] : []),
  ];
  const aliasPairs: (readonly [string, string])[] = [];
  const seenAliases = new Set<string>();
  const addAliasPair = (rawBase: string): void => {
    const lex = resolve(rawBase);
    const can = canonicalizePath(lex);
    if (lex === can) return;
    const key = `${lex}\u0000${can}`;
    if (seenAliases.has(key)) return;
    seenAliases.add(key);
    aliasPairs.push([lex, can]);
  };
  addAliasPair(root);
  const homeBinds = maskHomeDir ? sandboxHomeView(maskHomeDir, env).binds : [];
  if (maskHomeDir) {
    addAliasPair(maskHomeDir);
    for (const bind of homeBinds) {
      addAliasPair(bind.path);
    }
  }
  for (const kept of keep) {
    addAliasPair(kept);
  }
  for (const aliasPath of extraAliasPaths) {
    addAliasPair(aliasPath);
  }
  const bwrapTopLevelBinds: SandboxHomeBind[] = [
    ...homeBinds,
    ...[...keep, ...extraAliasPaths].map((p) => ({ path: resolve(p), access: 'write' as const })),
  ];
  const canMountInBwrap = (targetPath: string): boolean =>
    !isLeafSymlink(targetPath) || isTopLevelBindMountpoint(targetPath, bwrapTopLevelBinds);
  const protectedAncestors = [...new Set([
    resolve(root),
    canonicalizePath(root),
    ...(maskHomeDir ? [resolve(maskHomeDir), canonicalizePath(maskHomeDir)] : []),
  ])];
  const isProtected = (targetPath: string): boolean =>
    isProtectedCoverRoot(targetPath) || protectedAncestors.some((ancestor) => within(ancestor, targetPath));
  const allStateRootPaths = new Set(goodVibesStateRoots(env, maskHomeDir, { includeAbsent: true }));
  const isStateRootOrDir = (kept: string, dirPath: string): boolean =>
    kept === dirPath || allStateRootPaths.has(kept) || allStateRootPaths.has(canonicalizePath(kept));
  const baseKept = [...new Set(keep.flatMap((path) => {
    const lexical = resolve(path);
    const canonical = canonicalizePath(lexical);
    return lexical === canonical ? [lexical] : [lexical, canonical];
  }))];
  const out: { path: string; kind: 'file' | 'dir' }[] = [];
  const seenCanonical = new Set<string>();
  const seenPaths = new Set<string>();
  const pushUnique = (entries: readonly { path: string; kind: 'file' | 'dir' }[]): void => {
    for (const entry of entries) {
      if (seenPaths.has(entry.path)) continue;
      seenPaths.add(entry.path);
      out.push(entry);
    }
  };
  for (const rawRoot of candidateRoots) {
    const lexicalDir = resolve(rawRoot);
    const canonicalDir = canonicalizePath(lexicalDir);
    if (isProtected(canonicalDir)) continue;
    const lexicalProtected = isProtected(lexicalDir);
    let targetStat: ReturnType<typeof statSync>;
    try { targetStat = statSync(canonicalDir); } catch { continue; }

    // Non-directory state root (e.g. symlink to a regular file): emit a file cover, never --tmpfs.
    if (!targetStat.isDirectory()) {
      const fileEntries: { path: string; kind: 'file' | 'dir' }[] = [];
      if (canMountInBwrap(canonicalDir)) fileEntries.push({ path: canonicalDir, kind: 'file' });
      if (lexicalDir !== canonicalDir && !lexicalProtected && canMountInBwrap(lexicalDir)) {
        fileEntries.push({ path: lexicalDir, kind: 'file' });
      }
      for (const [lexicalRoot, canonicalRoot] of aliasPairs) {
        if (!within(canonicalDir, canonicalRoot)) continue;
        const mapped = projectSubpath(canonicalDir, canonicalRoot, lexicalRoot);
        if (!isProtected(mapped) && canMountInBwrap(mapped)) fileEntries.push({ path: mapped, kind: 'file' });
      }
      pushUnique(fileEntries);
      continue;
    }

    // Never allow a kept path whose lexical or canonical target equals any top-level GoodVibes
    // state root (e.g. ~/.goodvibes or ~/.goodvibes/daemon) to disable covering that state root;
    // only strictly nested non-root subpaths such as worktrees may be carved out.
    const effectiveKept = projectKeptAcrossAlias(baseKept, lexicalDir, canonicalDir)
      .filter((kept) => !isStateRootOrDir(kept, canonicalDir) && !isStateRootOrDir(kept, lexicalDir));
    const canonicalCovered = seenCanonical.has(canonicalDir)
      || out.some((covered) => covered.kind === 'dir' && within(canonicalDir, covered.path));
    // A leaf symlink (e.g. `.goodvibes -> /real/state`) must not be mounted over directly unless
    // it is itself a top-level bwrap bind mountpoint; covering its canonical target + any lexical
    // alias mounted inside bwrap hides it cleanly.
    const lexicalCovered = lexicalDir === canonicalDir
      || lexicalProtected
      || !canMountInBwrap(lexicalDir)
      || seenPaths.has(lexicalDir)
      || out.some((covered) => covered.kind === 'dir' && within(lexicalDir, covered.path));

    const chunk: { path: string; kind: 'file' | 'dir' }[] = [];
    const baseEnclosingRoots = [canonicalDir];
    if (!canonicalCovered) {
      seenCanonical.add(canonicalDir);
      coverAround(canonicalDir, effectiveKept, chunk, {
        visited: new Set<string>(),
        protectedAncestors,
        aliasPairs,
        enclosingStateRoots: baseEnclosingRoots,
        canMountTarget: canMountInBwrap,
      });
    }
    if (!lexicalCovered) {
      coverAround(lexicalDir, effectiveKept, chunk, {
        visited: new Set<string>(),
        protectedAncestors,
        aliasPairs,
        enclosingStateRoots: baseEnclosingRoots,
        canMountTarget: canMountInBwrap,
      });
    }
    // Project `canonicalDir` across `aliasPairs` so bwrap covers any mounted lexical alias
    // (including `/home/alice/.cache/gv-daemon`, symlinked `readOnlyExtras`, and aliases
    // targeting a strict subpath inside a GoodVibes state root).
    for (const [lexicalRoot, canonicalRoot] of aliasPairs) {
      if (within(canonicalDir, canonicalRoot)) {
        const mapped = projectSubpath(canonicalDir, canonicalRoot, lexicalRoot);
        if (mapped === canonicalDir || mapped === lexicalDir || isProtected(mapped) || !canMountInBwrap(mapped)) continue;
        if (seenPaths.has(mapped) || out.some((covered) => covered.kind === 'dir' && within(mapped, covered.path))) continue;
        const mappedKept = projectKeptAcrossAlias(effectiveKept, mapped, canonicalDir)
          .filter((kept) => !isStateRootOrDir(kept, mapped));
        if (mappedKept.filter((p) => within(p, mapped)).length === 0) {
          chunk.push({ path: mapped, kind: 'dir' });
        } else {
          coverAround(mapped, mappedKept, chunk, {
            visited: new Set<string>(),
            protectedAncestors,
            aliasPairs,
            enclosingStateRoots: baseEnclosingRoots,
            canMountTarget: canMountInBwrap,
          });
        }
      } else if (within(canonicalRoot, canonicalDir)) {
        // Alias pointing strictly inside this state root (e.g. `/tmp/alias -> /opt/gv/.goodvibes/daemon/secrets.enc`
        // or `/tmp/alias -> /opt/gv/.goodvibes/tui`). Skip ONLY if it lies inside a strictly nested
        // non-root kept worktree (never when a kept path is an ancestor like `$HOME`).
        if (lexicalRoot === canonicalDir || lexicalRoot === lexicalDir || isProtected(lexicalRoot) || !canMountInBwrap(lexicalRoot)) continue;
        const strictlyNestedKept = effectiveKept.filter(
          (kept) => (kept !== canonicalDir && within(kept, canonicalDir))
            || (kept !== lexicalDir && within(kept, lexicalDir)),
        );
        if (strictlyNestedKept.some((kept) => within(lexicalRoot, kept) || within(canonicalRoot, kept))) continue;
        if (seenPaths.has(lexicalRoot) || out.some((covered) => covered.kind === 'dir' && within(lexicalRoot, covered.path))) continue;
        let aliasStat: ReturnType<typeof statSync>;
        try { aliasStat = statSync(canonicalRoot); } catch { continue; }
        if (!aliasStat.isDirectory()) {
          chunk.push({ path: lexicalRoot, kind: 'file' });
        } else {
          // Preserve ALL kept paths (including external workspaces) during recursive walk.
          const nestedKept = projectKeptAcrossAlias(effectiveKept, lexicalRoot, canonicalRoot)
            .filter((kept) => !isStateRootOrDir(kept, lexicalRoot));
          coverAround(lexicalRoot, nestedKept, chunk, {
            visited: new Set<string>(),
            protectedAncestors,
            aliasPairs,
            enclosingStateRoots: [...baseEnclosingRoots, canonicalRoot],
            canMountTarget: canMountInBwrap,
          });
        }
      }
    }
    pushUnique(chunk);
  }
  return out;
}

/** The bubblewrap arguments of those covers; emitted after every other bind. */
export function goodVibesStateCoverArgs(
  keep: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  maskHomeDir?: string,
  extraAliasPaths: readonly string[] = [],
  maskedDirs: string[] = [],
): string[] {
  const homeBinds = maskHomeDir ? sandboxHomeView(maskHomeDir, env).binds : [];
  // Match buildBwrapArgv mount order: homeBinds, then readOnlyExtras (extraAliasPaths), then workspaceDir + writableExtras (keep).
  const effectiveBinds = effectiveBwrapBinds(homeBinds, [...extraAliasPaths, ...keep]);
  const args: string[] = [];
  for (const secret of goodVibesStateCovers(keep, env, maskHomeDir, extraAliasPaths)) {
    const insideEffectiveBind = effectiveBinds.some((b) => within(secret.path, b.path));
    if (insideEffectiveBind) {
      const resolvedLeaf = resolveMountableBwrapTarget(secret.path, secret.kind, effectiveBinds, maskedDirs);
      if (resolvedLeaf === null) continue;
      if (secret.kind === 'dir') {
        args.push('--tmpfs', secret.path);
        recordMaskedDir(maskedDirs, secret.path, resolvedLeaf);
      } else {
        args.push('--ro-bind', '/dev/null', secret.path);
      }
    } else {
      if (isLeafSymlink(secret.path)) continue;
      if (secret.kind === 'dir') {
        args.push('--tmpfs', secret.path);
        recordMaskedDir(maskedDirs, secret.path, secret.path);
      } else {
        args.push('--ro-bind', '/dev/null', secret.path);
      }
    }
  }
  return args;
}

const MISSING = /no such file|not found|cannot access|enoent|does not exist|could not (?:open|read|find)/i;
const REFUSED_WRITE = /read-only file system|erofs|permission denied|eacces|operation not permitted|eperm/i;

/** The first path under `root` a line names. */
function pathIn(line: string, root: string): string | undefined {
  const start = line.indexOf(`${root}${sep}`);
  return start < 0 ? undefined : line.slice(start).split(/[\s'"`:,;)\]]/)[0];
}

/**
 * One sentence for a contained command whose output names a path in the home
 * directory it could not reach: a missing path the boundary hides, or a write
 * refused in a folder it shows read-only. Undefined when the output names
 * neither. `settingApplies` is false for a caller that does not apply
 * sandbox.workspaceWritable, which then is not named.
 */
export function hiddenHomePathHint(output: string, home: string, view: SandboxHomeView, extraShown: readonly string[] = [], settingApplies = true): string | undefined {
  const root = resolve(home);
  const extra = extraShown.map((path) => resolve(path));
  const shownBy = (path: string): SandboxHomeBind | undefined => [...view.binds].reverse().find((bind) => within(path, bind.path));
  for (const line of output.split('\n')) {
    const path = pathIn(line, root);
    if (path === undefined || extra.some((shown) => within(path, shown))) continue;
    const bind = shownBy(path);
    if (REFUSED_WRITE.test(line) && bind?.access === 'read') {
      return settingApplies
        ? `${path} is in ${bind.path}, which the sandbox shows read-only (a toolchain install, not a cache); change it outside the sandbox, or add ${bind.path} to ${SANDBOX_EXTRA_PATH_SETTING} to make it writable.`
        : `${path} is in ${bind.path}, which the sandbox shows read-only (a toolchain install, not a cache); change it outside the sandbox.`;
    }
    if (MISSING.test(line) && bind === undefined) {
      return settingApplies
        ? `${path} is in the home directory, which the sandbox hides except its toolchain installs and caches; add it to ${SANDBOX_EXTRA_PATH_SETTING} to show it (it is then writable), or move what the command needs into the workspace.`
        : `${path} is in the home directory, which the sandbox hides except its toolchain installs and caches; move what the command needs into its working directory.`;
    }
  }
  return undefined;
}
