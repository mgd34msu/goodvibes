import { existsSync, lstatSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';

export {
  assertSafePublicHttpUrl,
  assertSafePublicHttpUrlResolved,
  assertSafePublicHttpsUrl,
  assertSafePublicHttpsUrlResolved,
  assertSafeServiceBaseUrl,
  assertSafeServiceBaseUrlResolved,
  fetchSafePublicText,
  isCloudMetadataHost,
  isRestrictedHost,
  pinnedHttpRequest,
  pinnedHttpRequestAnyAddress,
  readBoundedBytesStrict,
  readBoundedJsonStrict,
  readBoundedTextStream,
  readBoundedTextStrict,
  resolveSafePublicDestination,
  resolveSafeServiceDestination,
  type DnsLookupFn,
  type ResolvedDestination,
} from './ssrf.ts';
export {
  chmodPrivateFile,
  ensurePrivateDir,
  syncDirectoryBestEffort,
  verifyHomeCustody,
  writeAllSync,
  writeFileAtomic,
} from './fs-safety.ts';
export {
  DEFAULT_LOCAL_OPENAI_RUNTIMES,
  discoverLocalOpenAiRuntimes,
  discoverOpenAiModels,
  type CustomLocalEndpointInput,
  type DiscoveredLocalRuntime,
  type DiscoverOpenAiModelsOptions,
  type LocalRuntimeDescriptor,
} from './local-discovery.ts';
export {
  compileSafeRegex,
  SafeRegex,
} from './safe-regex.ts';
export {
  bundledPublicSuffixRules,
  isPublicSuffix,
  registrableDomain,
  sameRegistrableDomain,
  type BundledPublicSuffixRules,
  type BundledPublicSuffixSnapshot,
} from './public-suffix.ts';

export interface ContainedRunOptions {
  readonly cwd: string;
  readonly workspaceRoot?: string | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
  /** When true, use `options.env` as the complete environment (after dynamic-linker stripping) instead of merging over `process.env`. */
  readonly replaceEnv?: boolean | undefined;
  readonly allowSecretEnvKeys?: readonly string[] | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly boundary?: 'required' | 'host-allowed' | undefined;
  readonly isolateNetwork?: boolean | undefined;
  readonly useBubblewrap?: boolean | undefined;
}

export class ContainmentUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContainmentUnavailableError';
  }
}

export interface ContainedRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly truncated: boolean;
  readonly durationMs: number;
  readonly sandboxedWithBwrap: boolean;
  readonly sandboxBackend?: 'bwrap' | 'seatbelt' | 'none' | undefined;
}

const SECRET_ENV_PATTERN = /(?:^|_)(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|CREDENTIAL|AUTH)(?:$|_)/i;
export const DANGEROUS_INJECTION_ENV_KEYS: ReadonlySet<string> = new Set([
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'LD_DEBUG_OUTPUT',
  'LD_DYNAMIC_WEAK',
  'GLIBC_TUNABLES',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'BASH_ENV',
  'ENV',
  'NODE_OPTIONS',
  'NODE_PATH',
  'BUN_OPTIONS',
  'BUN_BE_BUN',
  'HOSTALIASES',
  'CARGO_BUILD_RUSTC_WRAPPER',
  'RUSTC_WRAPPER',
  'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
  'GIT_PAGER',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
  'GIT_ASKPASS',
  'GIT_PROXY_COMMAND',
  'GIT_EXTERNAL_DIFF',
  'GIT_TEMPLATE_DIR',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONINSPECT',
  'PYTHONUSERBASE',
  'PERL5OPT',
  'PERL5LIB',
  'RUBYOPT',
  'RUBYLIB',
  'ZDOTDIR',
  'SHELLOPTS',
  'PS4',
  'PROMPT_COMMAND',
  'IFS',
  'GCONV_PATH',
  'RIPGREP_CONFIG_PATH',
  'RSYNC_RSH',
  'RSYNC_CONNECT_PROG',
]);

function isDangerousEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    DANGEROUS_INJECTION_ENV_KEYS.has(upper)
    || upper.startsWith('LD_')
    || upper.startsWith('DYLD_')
    || upper.startsWith('BASH_FUNC_')
    || upper.startsWith('BUN_INSPECT')
    || upper.startsWith('BUN_JSC_')
    || upper.startsWith('JSC_')
    || upper.startsWith('NODE_INSPECT')
    || upper.startsWith('GIT_CONFIG_KEY_')
    || upper.startsWith('GIT_CONFIG_VALUE_')
  );
}

/** Strip dynamic-linker and shell-startup injection variables case-insensitively. */
export function stripDynamicLinkerEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (isDangerousEnvKey(k)) continue;
    out[k] = v;
  }
  return out;
}

function resolveRealOrParent(p: string, hops = 0): string {
  if (hops > 32) {
    throw new Error(`Too many symlink hops while resolving "${p}"`);
  }
  const abs = resolve(p);
  // First let the OS resolve live paths (including live symlinks with `..` across symlinked dirs)
  try {
    return realpathSync(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw err;
    }
  }

  let st: ReturnType<typeof lstatSync> | null = null;
  try {
    st = lstatSync(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw err;
    }
  }

  if (st && st.isSymbolicLink()) {
    const linkTarget = readlinkSync(abs);
    const realDir = realpathSync(dirname(abs));
    const next = isAbsolute(linkTarget) ? linkTarget : resolve(realDir, linkTarget);
    return resolveRealOrParent(next, hops + 1);
  }

  const parent = dirname(abs);
  if (parent === abs) return abs;
  const realParent = resolveRealOrParent(parent, hops);
  return resolve(realParent, basename(abs));
}

function escapesRelative(rel: string): boolean {
  return rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel);
}

/** Resolve a path through live and dangling symlinks up to 32 hops. */
export function resolvePathThroughSymlinks(p: string): string {
  return resolveRealOrParent(p);
}

/** Canonical set of system root directories forbidden as workspace or PTY roots. */
export const FORBIDDEN_SYSTEM_ROOTS: ReadonlySet<string> = new Set([
  '/',
  '/etc',
  '/var',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/root',
  '/home',
  '/Users',
  '/run',
  '/var/run',
  '/var/log',
  '/var/lib',
  '/var/spool',
  '/var/db',
  '/System',
  '/Library',
  '/Applications',
  '/private',
  '/private/etc',
  '/private/var',
  '/private/var/run',
  '/private/var/log',
  '/private/var/db',
  '/private/var/root',
]);

export const FORBIDDEN_SYSTEM_PREFIXES: readonly string[] = [
  '/etc/',
  '/usr/',
  '/bin/',
  '/sbin/',
  '/lib/',
  '/lib64/',
  '/proc/',
  '/sys/',
  '/dev/',
  '/boot/',
  '/root/',
  '/run/',
  '/var/run/',
  '/var/log/',
  '/var/lib/',
  '/var/spool/',
  '/var/db/',
  '/System/',
  '/Library/',
  '/Applications/',
  '/private/etc/',
  '/private/var/run/',
  '/private/var/log/',
  '/private/var/db/',
  '/private/var/root/',
];

/** Return canonical GoodVibes product home roots (`~/.goodvibes`, `~/.goodvibes/v3`, `~/.goodvibes/v4`, `~/.goodvibes/next`, and custom `GOODVIBES_HOME`/`GOODVIBES_DAEMON_HOME`) resolved through symlinks. */
export function listGoodVibesProductHomes(
  homeDir?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  const effectiveHome = homeDir ?? (env['HOME']?.trim() || homedir());
  const set = new Set<string>();
  if (effectiveHome) {
    const lexicalHome = resolve(effectiveHome);
    const realHome = resolveRealOrParent(effectiveHome);
    for (const baseHome of new Set([lexicalHome, realHome])) {
      const root = join(baseHome, '.goodvibes');
      const v3 = join(root, 'v3');
      const v4 = join(root, 'v4');
      const next = join(root, 'next');
      for (const p of [root, v3, v4, next]) {
        set.add(p);
        try { set.add(resolveRealOrParent(p)); } catch { /* ignore */ }
      }
    }
  }
  for (const envKey of ['GOODVIBES_HOME', 'GOODVIBES_DAEMON_HOME'] as const) {
    const raw = env[envKey]?.trim();
    if (raw) {
      const abs = resolve(raw);
      set.add(abs);
      try { set.add(resolveRealOrParent(abs)); } catch { /* ignore */ }
    }
  }
  return [...set];
}

/**
 * List canonical v4-only GoodVibes worktree root directories (`~/.goodvibes/v4/worktrees`
 * plus custom `GOODVIBES_HOME`/`GOODVIBES_DAEMON_HOME` worktrees when NOT resolving to v3 `~/.goodvibes` or `~/.goodvibes/v3`).
 * NEVER includes v3 `~/.goodvibes/worktrees` or `~/.goodvibes/v3/worktrees`.
 */
export function listV4GoodVibesWorktreeRoots(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const home = homeDir ?? env['HOME'] ?? homedir();
  const normalizeDir = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, '') : p);
  const isEqualOrInside = (candidate: string, ancestor: string): boolean => {
    const rel = relative(normalizeDir(ancestor), normalizeDir(candidate));
    return rel === '' || !escapesRelative(rel);
  };
  const v3Bases = new Set<string>();
  const v4Bases = new Set<string>();
  const roots = new Set<string>();
  if (home) {
    const v3 = resolve(join(home, '.goodvibes'));
    const v4 = resolve(join(home, '.goodvibes', 'v4'));
    for (const variant of macPathVariants(v3)) v3Bases.add(variant);
    try {
      for (const variant of macPathVariants(resolveRealOrParent(v3))) v3Bases.add(variant);
    } catch { /* ignore */ }
    for (const variant of macPathVariants(v4)) v4Bases.add(variant);
    try {
      for (const variant of macPathVariants(resolveRealOrParent(v4))) v4Bases.add(variant);
    } catch { /* ignore */ }
    roots.add(join(v4, 'worktrees'));
    try { roots.add(join(resolveRealOrParent(v4), 'worktrees')); } catch { /* ignore */ }
  }
  const isDisallowedV3Location = (candidate: string): boolean => {
    const variants = macPathVariants(candidate);
    const insideV3 = variants.some((c) => [...v3Bases].some((v3b) => isEqualOrInside(c, v3b)));
    if (!insideV3) return false;
    const insideV4 = variants.some((c) => [...v4Bases].some((v4b) => isEqualOrInside(c, v4b)));
    return !insideV4;
  };
  for (const envKey of ['GOODVIBES_HOME', 'GOODVIBES_DAEMON_HOME'] as const) {
    const raw = env[envKey]?.trim();
    if (!raw) continue;
    const abs = resolve(raw);
    let real = abs;
    try { real = resolveRealOrParent(abs); } catch { /* ignore */ }
    if (isDisallowedV3Location(abs) || isDisallowedV3Location(real)) continue;
    roots.add(join(abs, 'worktrees'));
    roots.add(join(real, 'worktrees'));
  }
  return [...roots];
}

/**
 * Return true ONLY when both the lexical and symlink-resolved forms of `rawPath`
 * sit strictly inside a v4 GoodVibes worktree root (`~/.goodvibes/v4/worktrees/<id>`).
 * Never matches v3 `~/.goodvibes/worktrees/*` or the `worktrees` parent directory itself.
 */
export function isV4GoodVibesWorktreePath(
  rawPath: string,
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const abs = resolve(rawPath);
  const absNorm = abs.length > 1 ? abs.replace(/\/+$/, '') : abs;
  const real = resolveRealOrParent(abs);
  const realNorm = real.length > 1 ? real.replace(/\/+$/, '') : real;
  const wtRoots = listV4GoodVibesWorktreeRoots(homeDir, env).flatMap((r) => macPathVariants(r));
  const insideAnyRoot = (candidate: string): boolean =>
    wtRoots.some((wtRoot) => {
      const wNorm = wtRoot.length > 1 ? wtRoot.replace(/\/+$/, '') : wtRoot;
      const rel = relative(wNorm, candidate);
      return rel !== '' && !escapesRelative(rel);
    });
  return insideAnyRoot(absNorm) && insideAnyRoot(realNorm);
}

/**
 * Refuse any path targeting GoodVibes's own product homes (`~/.goodvibes`, `~/.goodvibes/v4`),
 * while carving out legitimate v4 worktrees under `~/.goodvibes/v4/worktrees/<id>`.
 * v3 `~/.goodvibes/worktrees/*` remains strictly refused.
 */
export function assertNotGoodVibesProductHome(resolvedPath: string, label = 'path'): void {
  if (isV4GoodVibesWorktreePath(resolvedPath)) {
    return;
  }
  const norm = resolvedPath.length > 1 ? resolvedPath.replace(/\/+$/, '') : resolvedPath;
  for (const prodHome of listGoodVibesProductHomes()) {
    const pNorm = prodHome.length > 1 ? prodHome.replace(/\/+$/, '') : prodHome;
    if (norm === pNorm || !escapesRelative(relative(pNorm, norm))) {
      throw new Error(`Refused access to GoodVibes product home "${pNorm}" via ${label}`);
    }
  }
}

/**
 * Resolve `rawPath` through symlinks and reject system root directories, system subtrees,
 * or GoodVibes's own product homes (`~/.goodvibes`, `~/.goodvibes/v4`).
 * Single canonical home used by daemon, PTY, and policy layers.
 */
export function assertSafeWorkspaceDir(rawPath: string, label = 'workspace path'): string {
  const abs = resolve(rawPath);
  const absNorm = abs.length > 1 ? abs.replace(/\/+$/, '') : abs;
  const real = resolveRealOrParent(abs);
  const realNorm = real.length > 1 ? real.replace(/\/+$/, '') : real;
  for (const candidate of [absNorm, realNorm]) {
    if (
      FORBIDDEN_SYSTEM_ROOTS.has(candidate)
      || FORBIDDEN_SYSTEM_PREFIXES.some((prefix) => candidate.startsWith(prefix))
    ) {
      throw new Error(`Refused to use system root "${candidate}" as ${label}`);
    }
    assertNotGoodVibesProductHome(candidate, label);
  }
  return realNorm;
}

/** Ensure `targetPath` resolves cleanly inside `workspaceRoot` AND never targets GoodVibes's own product home. */
export function assertWithinWorkspace(workspaceRoot: string, targetPath: string): string {
  const lexicalRoot = resolve(workspaceRoot);
  const root = resolveRealOrParent(workspaceRoot);
  const lexicalFull = isAbsolute(targetPath) ? resolve(targetPath) : resolve(root, targetPath);
  const lexEscapesReal = escapesRelative(relative(root, lexicalFull));
  const lexEscapesLex = escapesRelative(relative(lexicalRoot, lexicalFull));
  if (lexEscapesReal && lexEscapesLex) {
    throw new Error(`Path "${targetPath}" escapes workspace root "${root}"`);
  }
  const realFull = resolveRealOrParent(lexicalFull);
  const realRel = relative(root, realFull);
  if (escapesRelative(realRel)) {
    throw new Error(`Path "${targetPath}" escapes workspace root "${root}" via symlink`);
  }
  assertNotGoodVibesProductHome(lexicalFull, `target "${targetPath}"`);
  assertNotGoodVibesProductHome(realFull, `target "${targetPath}"`);
  return realFull;
}

/** Build a sanitized environment for child processes, stripping ambient secret keys and injection vars (including from overrides). */
export function buildSanitizedEnv(
  baseEnv: Record<string, string | undefined>,
  overrides?: Record<string, string | undefined>,
  allowSecretEnvKeys: readonly string[] = [],
): Record<string, string> {
  const allow = new Set(allowSecretEnvKeys);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (isDangerousEnvKey(k)) continue;
    if (!allow.has(k) && SECRET_ENV_PATTERN.test(k)) continue;
    out[k] = v;
  }
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      if (isDangerousEnvKey(k)) continue;
      if (v === undefined) delete out[k];
      else out[k] = v;
    }
  }
  return out;
}

let cachedBwrapPath: string | null | undefined;
let cachedBwrapNetIsolated: boolean | undefined;
let cachedSeatbeltPath: string | null | undefined;

export function detectBubblewrapPath(): string | null {
  if (cachedBwrapPath !== undefined) return cachedBwrapPath;
  if (process.platform !== 'linux') {
    cachedBwrapPath = null;
    cachedBwrapNetIsolated = false;
    return null;
  }
  const found = Bun.which('bwrap');
  if (!found || !existsSync(found)) {
    cachedBwrapPath = null;
    cachedBwrapNetIsolated = false;
    return null;
  }
  // Probe whether user namespaces AND --proc /proc + --unshare-pid/ipc/uts + --new-session are actually permitted on this Linux host
  try {
    const probeNet = Bun.spawnSync(
      [found, '--ro-bind', '/', '/', '--proc', '/proc', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net', '--new-session', '--', 'true'],
      { stdout: 'ignore', stderr: 'ignore' },
    );
    if (probeNet.exitCode === 0) {
      cachedBwrapPath = found;
      cachedBwrapNetIsolated = true;
      return cachedBwrapPath;
    }
    const probe = Bun.spawnSync(
      [found, '--ro-bind', '/', '/', '--proc', '/proc', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--new-session', '--', 'true'],
      { stdout: 'ignore', stderr: 'ignore' },
    );
    cachedBwrapPath = probe.exitCode === 0 ? found : null;
    cachedBwrapNetIsolated = false;
  } catch {
    cachedBwrapPath = null;
    cachedBwrapNetIsolated = false;
  }
  return cachedBwrapPath;
}

export function detectBubblewrapNetworkIsolation(): boolean {
  detectBubblewrapPath();
  return cachedBwrapNetIsolated === true;
}

export function detectSeatbeltPath(): string | null {
  if (cachedSeatbeltPath !== undefined) return cachedSeatbeltPath;
  if (process.platform !== 'darwin') {
    cachedSeatbeltPath = null;
    return null;
  }
  const seatbelt = '/usr/bin/sandbox-exec';
  cachedSeatbeltPath = existsSync(seatbelt) ? seatbelt : null;
  return cachedSeatbeltPath;
}

const SEATBELT_DENIED_HOME_SUBPATHS: readonly string[] = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.goodvibes',
  '.bashrc',
  '.zshrc',
  '.profile',
  '.bash_profile',
  '.zprofile',
  '.zshenv',
  '.zlogin',
  '.zlogout',
  '.bash_login',
  '.bash_logout',
  '.bash_aliases',
  '.envrc',
  '.direnvrc',
  '.gitconfig',
  '.npmrc',
  '.netrc',
  '.git-credentials',
  '.pypirc',
  '.yarnrc',
  '.yarnrc.yml',
  '.gem/credentials',
  '.cargo/credentials',
  '.cargo/credentials.toml',
  '.config/gh',
  '.config/hub',
  '.config/git/credentials',
  '.config/gcloud',
  '.config/fish',
  '.config/direnv',
  '.config/autostart',
  '.config/systemd',
  '.config/environment.d',
  '.azure',
  '.config/op',
  '.password-store',
  '.local/share/keyrings',
  '.mozilla',
  '.cache/mozilla',
  '.config/google-chrome',
  '.config/chromium',
  '.config/BraveSoftware',
  '.config/microsoft-edge',
  '.cache/google-chrome',
  '.cache/chromium',
  '.cache/BraveSoftware',
  '.cache/microsoft-edge',
  '.bash_history',
  '.zsh_history',
  '.local/share/fish/fish_history',
  '.python_history',
  '.node_repl_history',
  '.psql_history',
  '.mysql_history',
  'Library/Keychains',
  'Library/Cookies',
  'Library/Messages',
  'Library/Mail',
  'Library/Safari',
  'Library/LaunchAgents',
  'Library/Application Support/Firefox',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/Chromium',
  'Library/Application Support/BraveSoftware',
];

const SEATBELT_ALLOWED_HOME_TOOLCHAINS: readonly string[] = [
  '.bun',
  '.cargo/bin',
  '.cargo/config.toml',
  '.cargo/config',
  '.rustup',
  '.nvm',
  '.fnm',
  '.volta',
  '.asdf',
  '.local/share/mise',
  '.local/bin',
  '.pyenv',
  '.rbenv',
];

function escapeSbplString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

const PROTECTED_COVER_ROOTS: ReadonlySet<string> = new Set([
  '/',
  '/dev',
  '/dev/null',
  '/dev/tty',
  '/tmp',
  '/private/tmp',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/System',
  '/Library',
  '/etc',
  '/private/etc',
  '/var',
  '/private/var',
]);

function isProtectedCoverRoot(candidate: string): boolean {
  const norm = candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate;
  return PROTECTED_COVER_ROOTS.has(norm);
}

function pathEntryLstat(p: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

function macPathVariants(pathStr: string): string[] {
  const variants = new Set<string>([pathStr]);
  if (pathStr.startsWith('/private/')) {
    variants.add(pathStr.slice('/private'.length));
  } else if (pathStr === '/tmp' || pathStr.startsWith('/tmp/') || pathStr === '/var' || pathStr.startsWith('/var/') || pathStr === '/etc' || pathStr.startsWith('/etc/')) {
    variants.add(`/private${pathStr}`);
  }
  return [...variants];
}

interface RelocatedSensitiveEntry {
  readonly path: string;
  readonly kind: 'file' | 'dir';
}

const XDG_CONFIG_SENSITIVE_SUBPATHS: ReadonlyArray<{ readonly sub: string; readonly kind: 'file' | 'dir' }> = [
  { sub: 'gcloud', kind: 'dir' },
  { sub: 'gh', kind: 'dir' },
  { sub: 'hub', kind: 'file' },
  { sub: 'op', kind: 'dir' },
  { sub: 'fish', kind: 'dir' },
  { sub: 'direnv', kind: 'dir' },
  { sub: 'autostart', kind: 'dir' },
  { sub: 'systemd', kind: 'dir' },
  { sub: 'environment.d', kind: 'dir' },
  { sub: 'google-chrome', kind: 'dir' },
  { sub: 'chromium', kind: 'dir' },
  { sub: 'BraveSoftware', kind: 'dir' },
  { sub: 'microsoft-edge', kind: 'dir' },
  { sub: 'git/credentials', kind: 'file' },
];

const XDG_DATA_SENSITIVE_SUBPATHS: ReadonlyArray<{ readonly sub: string; readonly kind: 'file' | 'dir' }> = [
  { sub: 'keyrings', kind: 'dir' },
  { sub: 'fish/fish_history', kind: 'file' },
];

const XDG_CACHE_SENSITIVE_SUBPATHS: ReadonlyArray<{ readonly sub: string; readonly kind: 'file' | 'dir' }> = [
  { sub: 'google-chrome', kind: 'dir' },
  { sub: 'chromium', kind: 'dir' },
  { sub: 'mozilla', kind: 'dir' },
  { sub: 'BraveSoftware', kind: 'dir' },
  { sub: 'microsoft-edge', kind: 'dir' },
];

const ZDOTDIR_SENSITIVE_FILES: readonly string[] = [
  '.zshrc',
  '.zprofile',
  '.zshenv',
  '.zlogin',
  '.zlogout',
];

/**
 * Collect relocated sensitive credential/state/dotfile paths configured via environment
 * variables (`GNUPGHOME`, `KUBECONFIG`, `DOCKER_CONFIG`, `AWS_SHARED_CREDENTIALS_FILE`,
 * `AWS_CONFIG_FILE`, `NPM_CONFIG_USERCONFIG`, `GH_CONFIG_DIR`, `CLOUDSDK_CONFIG`,
 * `AZURE_CONFIG_DIR`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `CARGO_HOME`,
 * `ZDOTDIR`, `HISTFILE`) so both Linux `bwrap` and macOS Seatbelt deny them.
 */
function collectRelocatedSensitiveEnvPaths(
  homeDir: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): RelocatedSensitiveEntry[] {
  const realHome = homeDir ? resolveRealOrParent(homeDir) : '';
  const lexHome = homeDir ? resolve(homeDir) : '';
  const isHomeOrAncestor = (candidate: string): boolean => {
    for (const h of [lexHome, realHome]) {
      if (!h) continue;
      if (candidate === h || !escapesRelative(relative(candidate, h))) return true;
    }
    return false;
  };
  const resolveEnvTarget = (raw: string | undefined): string | null => {
    const trimmed = raw?.trim();
    if (!trimmed) return null;
    let expanded = trimmed;
    if (trimmed === '~' && homeDir) {
      expanded = homeDir;
    } else if (trimmed.startsWith('~/') && homeDir) {
      expanded = join(homeDir, trimmed.slice(2));
    }
    if (!isAbsolute(expanded)) return null;
    const abs = resolve(expanded);
    const norm = abs.length > 1 ? abs.replace(/\/+$/, '') : abs;
    if (isProtectedCoverRoot(norm) || isHomeOrAncestor(norm)) return null;
    return norm;
  };

  const map = new Map<string, 'file' | 'dir'>();
  const add = (target: string | null, kind: 'file' | 'dir'): void => {
    if (!target) return;
    if (isProtectedCoverRoot(target) || isHomeOrAncestor(target)) return;
    const prev = map.get(target);
    if (!prev || (prev === 'file' && kind === 'dir')) {
      map.set(target, kind);
    }
  };

  for (const dirVar of ['GNUPGHOME', 'DOCKER_CONFIG', 'GH_CONFIG_DIR', 'CLOUDSDK_CONFIG', 'AZURE_CONFIG_DIR'] as const) {
    add(resolveEnvTarget(env[dirVar]), 'dir');
  }
  for (const fileVar of ['AWS_SHARED_CREDENTIALS_FILE', 'AWS_CONFIG_FILE', 'NPM_CONFIG_USERCONFIG', 'HISTFILE'] as const) {
    add(resolveEnvTarget(env[fileVar]), 'file');
  }
  const rawKube = env['KUBECONFIG']?.trim();
  if (rawKube) {
    for (const part of rawKube.split(delimiter)) {
      add(resolveEnvTarget(part), 'file');
    }
  }
  const xdgConfig = resolveEnvTarget(env['XDG_CONFIG_HOME']);
  if (xdgConfig) {
    for (const item of XDG_CONFIG_SENSITIVE_SUBPATHS) {
      add(join(xdgConfig, item.sub), item.kind);
    }
  }
  const xdgData = resolveEnvTarget(env['XDG_DATA_HOME']);
  if (xdgData) {
    for (const item of XDG_DATA_SENSITIVE_SUBPATHS) {
      add(join(xdgData, item.sub), item.kind);
    }
  }
  const xdgCache = resolveEnvTarget(env['XDG_CACHE_HOME']);
  if (xdgCache) {
    for (const item of XDG_CACHE_SENSITIVE_SUBPATHS) {
      add(join(xdgCache, item.sub), item.kind);
    }
  }
  const cargoHome = resolveEnvTarget(env['CARGO_HOME']);
  if (cargoHome) {
    add(join(cargoHome, 'credentials'), 'file');
    add(join(cargoHome, 'credentials.toml'), 'file');
  }
  const zdotdir = resolveEnvTarget(env['ZDOTDIR']);
  if (zdotdir) {
    for (const rcFile of ZDOTDIR_SENSITIVE_FILES) {
      add(join(zdotdir, rcFile), 'file');
    }
  }

  return [...map.entries()].map(([path, kind]) => ({ path, kind }));
}

/**
 * Build a strict `(deny default)` macOS Seatbelt SBPL allowlist profile that:
 * - denies reading `$HOME` broadly (only allowing explicit toolchain subpaths + `cwd`)
 * - restricts writes strictly to `cwd` (lexical + canonical `/private/*`), a per-command
 *   `privateTmpDir` (when provided, otherwise `/tmp`), and `/dev/null`
 * - explicitly denies reading or writing sensitive credential/keychain/browser/GoodVibes paths
 * - optionally denies all network access.
 */
export function buildSeatbeltProfile(
  cwd: string,
  isolateNetwork: boolean,
  homeDir: string = homedir(),
  privateTmpDir?: string | undefined,
  extra?: {
    readonly extraRoBinds?: readonly string[] | undefined;
    readonly extraRwBinds?: readonly string[] | undefined;
    readonly extraRoFiles?: readonly string[] | undefined;
  },
): string {
  const lexicalCwd = resolve(cwd);
  const realCwd = resolveRealOrParent(cwd);
  const cwdVariants = [...new Set([...macPathVariants(lexicalCwd), ...macPathVariants(realCwd)])];
  const lexicalHome = homeDir ? resolve(homeDir) : '';
  const realHome = homeDir ? resolveRealOrParent(homeDir) : '';
  const homeRoots = [...new Set([lexicalHome, realHome].filter(Boolean))];
  const tmpVariants = privateTmpDir
    ? [...new Set([...macPathVariants(resolve(privateTmpDir)), ...macPathVariants(resolveRealOrParent(privateTmpDir))])]
    : ['/tmp', '/private/tmp'];

  const productHomeTargets = [
    ...homeRoots.map((h) => join(h, '.goodvibes')),
    ...listGoodVibesProductHomes(homeDir),
  ];
  const relocatedEnvTargets = collectRelocatedSensitiveEnvPaths(realHome || homeDir).map((e) => e.path);
  const nonProductDeniedTargets = [
    ...homeRoots.flatMap((h) => SEATBELT_DENIED_HOME_SUBPATHS.filter((s) => s !== '.goodvibes').map((s) => join(h, s))),
    ...relocatedEnvTargets,
  ];
  const deniedHomeTargets = [
    ...productHomeTargets,
    ...nonProductDeniedTargets,
  ];
  const isSystemRoAllowable = (candidate: string): boolean => {
    const norm = candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate;
    return (
      norm === '/opt'
      || norm.startsWith('/opt/')
      || norm === '/nix'
      || norm.startsWith('/nix/')
      || norm === '/Applications'
      || norm.startsWith('/Applications/')
    );
  };
  const isOtherUserHome = (candidate: string): boolean => {
    const norm = candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate;
    if (norm.startsWith('/home/') || norm.startsWith('/Users/')) {
      return !realHome || escapesRelative(relative(realHome, norm));
    }
    return false;
  };
  const isForbiddenSystemTarget = (candidate: string, allowSystemRo: boolean): boolean => {
    const norm = candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate;
    if (
      norm === '/'
      || norm === '/tmp'
      || norm === '/private/tmp'
      || norm === '/var/tmp'
      || norm.startsWith('/var/tmp/')
      || norm === '/private/var/tmp'
      || norm.startsWith('/private/var/tmp/')
      || norm === '/dev/shm'
      || norm.startsWith('/dev/shm/')
      || isOtherUserHome(norm)
    ) {
      return true;
    }
    if (isSystemRoAllowable(norm)) {
      return !allowSystemRo;
    }
    return (
      FORBIDDEN_SYSTEM_ROOTS.has(norm)
      || FORBIDDEN_SYSTEM_PREFIXES.some((prefix) => norm.startsWith(prefix))
    );
  };
  const filterExtraBind = (rawPath: string, allowSystemRo: boolean): string[] => {
    const abs = resolve(rawPath);
    const real = resolveRealOrParent(abs);
    if (real === '/' || (realHome && (real === realHome || !escapesRelative(relative(real, realHome))))) return [];
    if (isForbiddenSystemTarget(abs, allowSystemRo) || isForbiddenSystemTarget(real, allowSystemRo)) return [];
    const expandedDeniedTargets = deniedHomeTargets.flatMap((d) => {
      const list = [d];
      try {
        const resolved = resolveRealOrParent(d);
        if (resolved !== d) list.push(resolved);
      } catch {
        // ignore
      }
      return list;
    });
    if (expandedDeniedTargets.some((d) => !escapesRelative(relative(d, real)) || !escapesRelative(relative(real, d)))) {
      return [];
    }
    return [...new Set([...macPathVariants(abs), ...macPathVariants(real)])];
  };
  const extraRoVariants = (extra?.extraRoBinds ?? []).flatMap((p) => filterExtraBind(p, true));
  const extraRwVariants = (extra?.extraRwBinds ?? []).flatMap((p) => filterExtraBind(p, false));
  const ownExecPath = process.execPath ? resolve(process.execPath) : '';
  const ownExecReal = ownExecPath ? resolveRealOrParent(ownExecPath) : '';
  const expandedDeniedForFiles = deniedHomeTargets.flatMap((d) => {
    const list = [d];
    try {
      const resolved = resolveRealOrParent(d);
      if (resolved !== d) list.push(resolved);
    } catch {
      // ignore
    }
    return list;
  });
  const extraRoFileLiterals = [
    ...new Set(
      (extra?.extraRoFiles ?? []).flatMap((rawPath) => {
        const abs = resolve(rawPath);
        const real = resolveRealOrParent(abs);
        const isOwnRuntime = Boolean(ownExecPath && (abs === ownExecPath || real === ownExecReal));
        if (!isOwnRuntime && (isForbiddenSystemTarget(abs, true) || isForbiddenSystemTarget(real, true))) {
          return [];
        }
        if (
          expandedDeniedForFiles.some((d) =>
            !escapesRelative(relative(d, abs))
            || !escapesRelative(relative(abs, d))
            || !escapesRelative(relative(d, real))
            || !escapesRelative(relative(real, d)),
          )
        ) {
          return [];
        }
        return [...macPathVariants(abs), ...macPathVariants(real)];
      }),
    ),
  ];

  const readAllowSubpaths = [
    '/usr',
    '/bin',
    '/sbin',
    '/lib',
    '/System',
    '/Library',
    '/opt',
    '/nix',
    '/etc',
    '/private/etc',
    '/dev',
    '/var/run',
    '/private/var/run',
    '/var/db',
    '/private/var/db',
    '/Applications/Xcode.app',
    ...cwdVariants,
    ...tmpVariants,
    ...extraRoVariants,
    ...extraRwVariants,
  ];
  if (homeRoots.length > 0) {
    const toolchainSeen = new Set<string>(readAllowSubpaths);
    for (const h of homeRoots) {
      for (const rel of SEATBELT_ALLOWED_HOME_TOOLCHAINS) {
        for (const variant of macPathVariants(join(h, rel))) {
          if (!toolchainSeen.has(variant)) {
            toolchainSeen.add(variant);
            readAllowSubpaths.push(variant);
          }
        }
      }
    }
  }

  const homeVariants = realHome
    ? [...new Set([...macPathVariants(resolve(homeDir)), ...macPathVariants(realHome)])]
    : [];
  const isHomeAncestor = (candidate: string): boolean =>
    homeVariants.some((hv) => candidate === hv || !escapesRelative(relative(candidate, hv)));
  const isGoodVibesWorktree = isV4GoodVibesWorktreePath(cwd, homeDir);

  const expandDenyTargets = (rawTargets: readonly string[]): string[] => {
    const out: string[] = [];
    for (const rawTarget of rawTargets) {
      const lexicalVariants = macPathVariants(rawTarget);
      let resolvedVariants: string[] = [];
      try {
        resolvedVariants = macPathVariants(resolveRealOrParent(rawTarget)).filter(
          (t) => !isProtectedCoverRoot(t) && !isHomeAncestor(t),
        );
      } catch {
        // Keep lexical variants only
      }
      for (const target of new Set([...lexicalVariants, ...resolvedVariants])) {
        if (isProtectedCoverRoot(target) || isHomeAncestor(target)) continue;
        out.push(target);
      }
    }
    return out;
  };

  // Apple SBPL is last-matching-rule-wins:
  // 1) Deny GoodVibes product homes (`~/.goodvibes`, `~/.goodvibes/v4`, `GOODVIBES_HOME`, `GOODVIBES_DAEMON_HOME`)
  // 2) Carve out ONLY legitimate v4 worktrees (`~/.goodvibes/v4/worktrees/<id>`, NEVER v3 `~/.goodvibes/worktrees/*`)
  // 3) Deny all non-product-home credentials/state/dotfiles/relocated env-var paths LAST so they ALWAYS win.
  const productHomeDenyReadRules: string[] = [];
  const productHomeDenyWriteRules: string[] = [];
  const emittedProductTargets = new Set<string>();
  for (const target of expandDenyTargets(productHomeTargets)) {
    if (emittedProductTargets.has(target)) continue;
    emittedProductTargets.add(target);
    const escaped = escapeSbplString(target);
    productHomeDenyReadRules.push(`(deny file-read* (subpath "${escaped}") (literal "${escaped}"))`);
    productHomeDenyWriteRules.push(`(deny file-write* (subpath "${escaped}") (literal "${escaped}"))`);
  }

  const otherDenyReadRules: string[] = [
    '(deny file-read* (literal "/etc/shadow") (literal "/etc/master.passwd") (literal "/private/etc/master.passwd"))',
  ];
  const otherDenyWriteRules: string[] = [];
  const emittedOtherTargets = new Set<string>();
  for (const target of expandDenyTargets(nonProductDeniedTargets)) {
    if (emittedProductTargets.has(target) || emittedOtherTargets.has(target)) continue;
    emittedOtherTargets.add(target);
    const escaped = escapeSbplString(target);
    otherDenyReadRules.push(`(deny file-read* (subpath "${escaped}") (literal "${escaped}"))`);
    otherDenyWriteRules.push(`(deny file-write* (subpath "${escaped}") (literal "${escaped}"))`);
  }

  const readAllowExpr = [
    ...readAllowSubpaths.map((p) => `(subpath "${escapeSbplString(p)}")`),
    ...extraRoFileLiterals.map((p) => `(literal "${escapeSbplString(p)}")`),
  ].join(' ');
  const writeAllowExpr = [
    ...cwdVariants.map((p) => `(subpath "${escapeSbplString(p)}")`),
    ...tmpVariants.map((p) => `(subpath "${escapeSbplString(p)}")`),
    ...extraRwVariants.map((p) => `(subpath "${escapeSbplString(p)}")`),
    '(literal "/dev/null")',
    '(literal "/dev/tty")',
  ].join(' ');
  const worktreeAllowExpr = cwdVariants.map((p) => `(subpath "${escapeSbplString(p)}")`).join(' ');
  const worktreeReadCarveOut = isGoodVibesWorktree ? [`(allow file-read* ${worktreeAllowExpr})`] : [];
  const worktreeWriteCarveOut = isGoodVibesWorktree ? [`(allow file-write* ${worktreeAllowExpr})`] : [];

  const cwdIsAtOrAboveHome = homeVariants.length > 0 && cwdVariants.some((cv) =>
    homeVariants.some((hv) => cv === hv || !escapesRelative(relative(cv, hv))),
  );
  const homeMaskReadDenyRules = !cwdIsAtOrAboveHome && homeVariants.length > 0
    ? homeVariants
      .filter((hv) => !isProtectedCoverRoot(hv))
      .map((hv) => `(deny file-read* (subpath "${escapeSbplString(hv)}"))`)
    : [];

  return [
    '(version 1)',
    '(deny default)',
    '(allow process*)',
    '(allow sysctl-read)',
    '(allow mach-lookup)',
    '(allow ipc-posix-shm*)',
    '(allow signal)',
    '(allow file-ioctl)',
    '(allow file-map-executable)',
    '(allow user-preference-read)',
    '(allow file-read*)',
    ...homeMaskReadDenyRules,
    '(allow file-read-metadata)',
    `(allow file-read* ${readAllowExpr})`,
    ...productHomeDenyReadRules,
    ...worktreeReadCarveOut,
    ...otherDenyReadRules,
    `(allow file-write* ${writeAllowExpr})`,
    ...productHomeDenyWriteRules,
    ...worktreeWriteCarveOut,
    ...otherDenyWriteRules,
    isolateNetwork ? '(deny network*)' : '(allow network*)',
  ].join('\n');
}

/**
 * Wrap an argv array with the available OS containment backend (Linux `bwrap` or
 * macOS Seatbelt `sandbox-exec`). Shared by `runContained` and long-running background commands.
 */
export function wrapContainedCommand(
  argv: readonly string[],
  options: {
    readonly cwd: string;
    readonly useBubblewrap?: boolean | undefined;
    readonly boundary?: 'host-allowed' | 'required' | undefined;
    readonly isolateNetwork?: boolean | undefined;
    readonly privateTmpDir?: string | undefined;
    readonly extraRoBinds?: readonly string[] | undefined;
    readonly extraRwBinds?: readonly string[] | undefined;
  },
): { readonly cmd: string[]; readonly sandboxedWithBwrap: boolean; readonly sandboxBackend: 'bwrap' | 'seatbelt' | 'none' } {
  const needsBoundary = options.boundary === 'required' || options.isolateNetwork === true;
  const wantSandbox = Boolean(options.useBubblewrap || needsBoundary);
  const bwrap = wantSandbox ? detectBubblewrapPath() : null;
  const seatbelt = !bwrap && wantSandbox ? detectSeatbeltPath() : null;
  if (needsBoundary && !bwrap && !seatbelt) {
    throw new ContainmentUnavailableError(
      options.isolateNetwork
        ? 'Refused to run with isolateNetwork=true without OS sandbox containment (bwrap or seatbelt).'
        : 'Refused to run with boundary="required" because no OS sandbox backend (bwrap or seatbelt) is available.',
    );
  }
  if (options.isolateNetwork && bwrap && !detectBubblewrapNetworkIsolation()) {
    throw new ContainmentUnavailableError(
      'Refused to run with isolateNetwork=true because bwrap on this host does not support --unshare-net.',
    );
  }
  if (bwrap || seatbelt) {
    const realCwd = resolveRealOrParent(options.cwd);
    const rawHome = process.env['HOME']?.trim() || homedir();
    const realHome = rawHome ? resolveRealOrParent(rawHome) : '';
    const productHomes = listGoodVibesProductHomes(realHome);
    const relocatedEnvEntries = collectRelocatedSensitiveEnvPaths(realHome || rawHome);
    const isRealCwdGoodVibesWorktree = isV4GoodVibesWorktreePath(realCwd, realHome);
    const deniedHomeTargets = [
      ...(realHome ? SEATBELT_DENIED_HOME_SUBPATHS.map((s) => join(realHome, s)) : []),
      ...productHomes,
      ...relocatedEnvEntries.map((e) => e.path),
    ];
    const expandedDeniedTargets = deniedHomeTargets.flatMap((d) => {
      const list = [d];
      try {
        const resolved = resolveRealOrParent(d);
        if (
          resolved !== d
          && !isProtectedCoverRoot(resolved)
          && !(realHome && (resolved === realHome || !escapesRelative(relative(resolved, realHome))))
        ) {
          list.push(resolved);
        }
      } catch {
        // ignore
      }
      return list;
    });
    if (
      !isRealCwdGoodVibesWorktree
      && expandedDeniedTargets.some((d) => !escapesRelative(relative(d, realCwd)))
    ) {
      throw new Error(`Refused to sandbox command with working directory inside sensitive path (${realCwd}).`);
    }

    if (bwrap) {
      // Read-only bind the directory (or safe tool-manager prefix) of argv[0] if it lives outside
      // standard system prefixes (e.g. ~/.bun, ~/.local/share/mise, ~/.nvm, ~/.volta, ~/.cargo/bin)
      // while NEVER exposing `/`, `/tmp`, `/run`, `/var/*`, `/dev/shm`, `/sys`, `/root`, `/home`, `/Users`,
      // $HOME, another user's home, or any sensitive subpath or its ancestors (parity with main:sandbox/backend.ts).
      const BLOCKED_AUTO_BIND_SUBTREES = ['/tmp', '/private/tmp', '/private/var/tmp', '/run', '/var/run', '/var/log', '/var/lib', '/var/tmp', '/dev/shm', '/sys', '/root', '/home', '/Users'];
      const HOME_HOSTING_ROOTS = new Set(['/home', '/Users', '/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp']);
      const isBlockedAutoBindDir = (dir: string): boolean => {
        for (const blocked of BLOCKED_AUTO_BIND_SUBTREES) {
          if (dir === blocked) return true;
          // Allow user-owned tool-manager subdirs strictly INSIDE `realHome` (checked below),
          // even when an isolated/ephemeral `$HOME` lives under `/tmp`, but NEVER sibling dirs or other users' homes.
          if (!HOME_HOSTING_ROOTS.has(blocked) && dir.startsWith(`${blocked}/`)) {
            return true;
          }
          if (HOME_HOSTING_ROOTS.has(blocked) && dir.startsWith(`${blocked}/`)) {
            if (!realHome || dir === realHome || escapesRelative(relative(realHome, dir))) {
              return true;
            }
          }
        }
        return false;
      };
      const addedRoBinds: string[] = [];
      const seenRoBinds = new Set<string>(['/usr', '/bin', '/sbin', '/lib', '/lib64', '/opt', '/nix/store', '/etc', '/tmp', '/proc', '/dev', realCwd]);
      const effectiveArgv = [...argv];
      const binArg = effectiveArgv[0];
      if (binArg === 'bun' && process.execPath && existsSync(process.execPath)) {
        effectiveArgv[0] = resolveRealOrParent(process.execPath);
      }
      const ownExecPath = process.execPath && existsSync(process.execPath) ? process.execPath : '';
      const ownExecReal = ownExecPath ? resolveRealOrParent(ownExecPath) : '';
      const isBlockedSingleFileAutoBind = (candidate: string): boolean => {
        const norm = candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate;
        if (
          norm === '/'
          || norm === '/root' || norm.startsWith('/root/')
          || norm === '/var/root' || norm.startsWith('/var/root/')
          || norm === '/private/var/root' || norm.startsWith('/private/var/root/')
          || norm === '/run' || norm.startsWith('/run/')
          || norm === '/var/run' || norm.startsWith('/var/run/')
          || norm === '/private/var/run' || norm.startsWith('/private/var/run/')
          || norm === '/dev/shm' || norm.startsWith('/dev/shm/')
          || FORBIDDEN_SYSTEM_ROOTS.has(norm)
          || FORBIDDEN_SYSTEM_PREFIXES.some((prefix) => norm.startsWith(prefix))
        ) {
          return true;
        }
        if (norm.startsWith('/home/') || norm.startsWith('/Users/')) {
          const isOwnRuntimeBinary = Boolean(ownExecPath && (norm === ownExecPath || norm === ownExecReal));
          if (!isOwnRuntimeBinary && (!realHome || escapesRelative(relative(realHome, norm)))) {
            return true;
          }
        }
        if (expandedDeniedTargets.some((d) => !escapesRelative(relative(d, norm)) || !escapesRelative(relative(norm, d)))) {
          return true;
        }
        return false;
      };
      const effectiveBin = effectiveArgv[0];
      if (effectiveBin) {
        const resolvedBin = isAbsolute(effectiveBin) ? effectiveBin : Bun.which(effectiveBin);
        if (resolvedBin && existsSync(resolvedBin)) {
          const realBin = resolveRealOrParent(resolvedBin);
          // If the binary itself lives directly inside /tmp or a blocked subtree, bind only the single executable file (never host dir!),
          // and NEVER auto-bind if EITHER resolvedBin or realBin lies inside a denied, sensitive, or forbidden subtree.
          if (!isBlockedSingleFileAutoBind(resolvedBin) && !isBlockedSingleFileAutoBind(realBin)) {
            for (const p of new Set([resolvedBin, realBin])) {
              const parentDir = dirname(p);
              if ((parentDir === '/tmp' || isBlockedAutoBindDir(parentDir)) && !seenRoBinds.has(p)) {
                seenRoBinds.add(p);
                addedRoBinds.push(p);
              }
            }
          }
          const candidates = new Set<string>([dirname(resolvedBin), dirname(realBin)]);
          const SAFE_HOME_TOOL_MGR_PREFIXES = ['.local/share/mise', '.asdf', '.nvm', '.fnm', '.volta', '.bun', '.cargo/bin', '.rustup'];
          for (const p of [resolvedBin, realBin]) {
            if (realHome) {
              for (const relMgr of SAFE_HOME_TOOL_MGR_PREFIXES) {
                const mgrPath = join(realHome, relMgr);
                if (p === mgrPath || p.startsWith(`${mgrPath}/`)) {
                  candidates.add(mgrPath);
                  if (relMgr === '.cargo/bin') {
                    const cargoRoot = join(realHome, '.cargo');
                    for (const cfg of ['config.toml', 'config']) {
                      const cfgPath = join(cargoRoot, cfg);
                      if (existsSync(cfgPath)) candidates.add(cfgPath);
                    }
                  }
                }
              }
            }
          }
          for (const candidate of candidates) {
            if (seenRoBinds.has(candidate) || candidate === '/') continue;
            const realCandidate = resolveRealOrParent(candidate);
            if (isBlockedAutoBindDir(candidate) || isBlockedAutoBindDir(realCandidate)) continue;
            if (!escapesRelative(relative(realCwd, candidate)) || !escapesRelative(relative(candidate, realCwd))) continue;
            if (realHome && (!escapesRelative(relative(candidate, realHome)) || !escapesRelative(relative(realCandidate, realHome)))) continue;
            if (
              expandedDeniedTargets.some((d) =>
                !escapesRelative(relative(d, candidate))
                || !escapesRelative(relative(candidate, d))
                || !escapesRelative(relative(d, realCandidate))
                || !escapesRelative(relative(realCandidate, d)),
              )
            ) {
              continue;
            }
            if (['/usr', '/bin', '/sbin', '/lib', '/lib64', '/opt', '/nix/store', '/etc'].some((p) => candidate === p || candidate.startsWith(`${p}/`))) {
              continue;
            }
            seenRoBinds.add(candidate);
            addedRoBinds.push(candidate);
          }
        }
      }

      // If /etc/resolv.conf is a symlink into /run (e.g. systemd-resolved), bind ONLY that resolved file
      // when network is not isolated so DNS lookups succeed inside bwrap without exposing /run.
      if (!options.isolateNetwork && existsSync('/etc/resolv.conf')) {
        try {
          const resolvSt = lstatSync('/etc/resolv.conf');
          if (resolvSt.isSymbolicLink()) {
            const realResolv = resolveRealOrParent('/etc/resolv.conf');
            if (realResolv.startsWith('/run/') && existsSync(realResolv) && !seenRoBinds.has(realResolv)) {
              seenRoBinds.add(realResolv);
              addedRoBinds.push(realResolv);
            }
          }
        } catch {
          // Best-effort resolv.conf target bind
        }
      }

      // Explicit caller-supplied extra read-only & read-write binds (e.g. vendor CLI config/cache dirs)
      // Strictly refuses ALL FORBIDDEN_SYSTEM_ROOTS / FORBIDDEN_SYSTEM_PREFIXES, `/tmp`, `$HOME` root/ancestors,
      // and any sensitive credential/GoodVibes subpath.
      const extraRwBindsArgs: string[] = [];
      const addedRwBinds: string[] = [];
      const seenRwBinds = new Set<string>([realCwd]);
      const isSafeExtraBind = (candidate: string, isWritable: boolean): boolean => {
        const norm = candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate;
        if (
          norm === '/'
          || norm === '/tmp'
          || norm === '/private/tmp'
          || norm === '/var/tmp'
          || norm.startsWith('/var/tmp/')
          || norm === '/private/var/tmp'
          || norm.startsWith('/private/var/tmp/')
          || norm === '/dev/shm'
          || norm.startsWith('/dev/shm/')
        ) {
          return false;
        }
        if (norm.startsWith('/home/') || norm.startsWith('/Users/')) {
          if (!realHome || escapesRelative(relative(realHome, norm))) return false;
        }
        if (
          FORBIDDEN_SYSTEM_ROOTS.has(norm)
          || FORBIDDEN_SYSTEM_PREFIXES.some((prefix) => norm.startsWith(prefix))
        ) {
          return false;
        }
        if (realHome && (norm === realHome || !escapesRelative(relative(norm, realHome)))) return false;
        if (expandedDeniedTargets.some((d) => !escapesRelative(relative(d, norm)) || !escapesRelative(relative(norm, d)))) {
          return false;
        }
        if (isWritable && (norm === '/opt' || norm.startsWith('/opt/') || norm === '/nix' || norm.startsWith('/nix/'))) {
          return false;
        }
        return true;
      };
      for (const rawRo of options.extraRoBinds ?? []) {
        if (!rawRo || !existsSync(rawRo)) continue;
        const absRo = resolve(rawRo);
        const realRo = resolveRealOrParent(absRo);
        if (seenRoBinds.has(realRo) || !isSafeExtraBind(absRo, false) || !isSafeExtraBind(realRo, false)) continue;
        seenRoBinds.add(realRo);
        addedRoBinds.push(realRo);
      }
      for (const rawRw of options.extraRwBinds ?? []) {
        if (!rawRw || !existsSync(rawRw)) continue;
        const absRw = resolve(rawRw);
        const realRw = resolveRealOrParent(absRw);
        if (seenRwBinds.has(realRw) || !isSafeExtraBind(absRw, true) || !isSafeExtraBind(realRw, true)) continue;
        seenRwBinds.add(realRw);
        addedRwBinds.push(realRw);
        extraRwBindsArgs.push('--bind', realRw, realRw);
      }

      // Cover sensitive $HOME subpaths (including ~/.goodvibes, ~/.ssh, ~/.aws, ~/.cargo/credentials*,
      // browser profiles/caches, shell history, shell rc files, etc.) across ALL bound roots (realCwd,
      // auto-bound RO dirs, extraRoBinds, extraRwBinds), emitted LAST after all binds.
      // For high-risk credential directories AND persistence/credential dotfiles under writable bound roots,
      // cover even when absent on host (and cover dangling symlink targets via lstat) so a process launched
      // in $HOME cannot plant ~/.ssh/authorized_keys, ~/.bash_profile, ~/.gitconfig, or follow a dangling symlink!
      const ALWAYS_COVER_HOME_DIRS = new Set([
        '.ssh', '.aws', '.gnupg', '.goodvibes', '.kube', '.docker',
        '.azure', '.config/gh', '.config/gcloud', '.config/op', '.password-store',
        '.config/fish', '.config/direnv', '.config/autostart', '.config/systemd', '.config/environment.d',
        'Library/LaunchAgents',
      ]);
      const ALWAYS_COVER_HOME_FILES = new Set([
        '.bashrc', '.zshrc', '.profile', '.bash_profile', '.zprofile',
        '.zshenv', '.zlogin', '.zlogout', '.bash_login', '.bash_logout', '.bash_aliases',
        '.envrc', '.direnvrc',
        '.gitconfig', '.npmrc', '.netrc', '.git-credentials', '.pypirc',
      ]);
      const hostBoundRoots = [...new Set([realCwd, ...addedRoBinds, ...addedRwBinds])];
      const writableBoundRoots = [...new Set([realCwd, ...addedRwBinds])];
      const isStrictlyInsideAnyRoot = (targetPath: string, roots: readonly string[]): boolean =>
        roots.some((root) => {
          const rel = relative(root, targetPath);
          return rel !== '' && !escapesRelative(rel);
        });
      // Partition read-only binds so any RO bind strictly inside realCwd (or extraRwBinds) is emitted
      // AFTER `--bind realCwd realCwd` / `extraRwBindsArgs` (and overlay mounts) and BEFORE `sensitiveCovers`,
      // preventing the writable root bind from silently overmounting workspace-internal RO binds.
      const preRwRoBinds: string[] = [];
      const postRwRoBindPaths: string[] = [];
      for (const roPath of addedRoBinds) {
        if (isStrictlyInsideAnyRoot(roPath, writableBoundRoots)) {
          postRwRoBindPaths.push(roPath);
        } else {
          preRwRoBinds.push('--ro-bind', roPath, roPath);
        }
      }
      postRwRoBindPaths.sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
      const postRwRoBinds: string[] = [];
      for (const roPath of postRwRoBindPaths) {
        postRwRoBinds.push('--ro-bind', roPath, roPath);
      }
      const sensitiveCovers: string[] = [];
      const seenCovers = new Set<string>();
      const addCover = (targetPath: string, isDir: boolean): void => {
        if (isProtectedCoverRoot(targetPath) || targetPath === realCwd) return;
        if (seenCovers.has(targetPath)) return;
        seenCovers.add(targetPath);
        if (isDir) sensitiveCovers.push('--tmpfs', targetPath);
        else sensitiveCovers.push('--ro-bind', '/dev/null', targetPath);
      };

      // Unified sensitive entry list: $HOME subpaths + relocated env-var credential/state paths + GoodVibes product homes.
      interface BwrapSensitiveSpec {
        readonly target: string;
        readonly alwaysCoverDir: boolean;
        readonly alwaysCoverFile: boolean;
      }
      const sensitiveSpecMap = new Map<string, BwrapSensitiveSpec>();
      const addSpec = (spec: BwrapSensitiveSpec): void => {
        const prev = sensitiveSpecMap.get(spec.target);
        if (!prev) {
          sensitiveSpecMap.set(spec.target, spec);
        } else {
          sensitiveSpecMap.set(spec.target, {
            target: spec.target,
            alwaysCoverDir: prev.alwaysCoverDir || spec.alwaysCoverDir,
            alwaysCoverFile: prev.alwaysCoverFile || spec.alwaysCoverFile,
          });
        }
      };
      if (realHome) {
        for (const subpath of SEATBELT_DENIED_HOME_SUBPATHS) {
          addSpec({
            target: join(realHome, subpath),
            alwaysCoverDir: ALWAYS_COVER_HOME_DIRS.has(subpath),
            alwaysCoverFile: ALWAYS_COVER_HOME_FILES.has(subpath),
          });
        }
      }
      for (const envEntry of relocatedEnvEntries) {
        addSpec({
          target: envEntry.path,
          alwaysCoverDir: envEntry.kind === 'dir',
          alwaysCoverFile: envEntry.kind === 'file',
        });
      }
      for (const prodHome of productHomes) {
        addSpec({
          target: prodHome,
          alwaysCoverDir: true,
          alwaysCoverFile: false,
        });
      }
      const sensitiveSpecs = [...sensitiveSpecMap.values()];
      const sensitiveTargetSet = new Set(sensitiveSpecs.map((s) => s.target));

      // Linux VFS/bwrap cannot mount directly on top of a symlink dentry (`Can't mount on symlink destination`).
      // When a sensitive entry (or any ancestor directory strictly inside a writable bound root, such as
      // `~/.config -> ~/dotfiles/.config`) is a symlink, walk upward to the highest symlink ancestor inside
      // `writableBoundRoots` so we overlay its real (non-symlink) parent directory with `--tmpfs`, replace the
      // symlinked ancestor with a tmpfs directory mirroring only its non-sensitive children, and then mount
      // read-only `/dev/null` or `--tmpfs` directly on the sensitive paths without ever targeting a symlink!
      const isAtOrInsideAnyRoot = (targetPath: string, roots: readonly string[]): boolean =>
        roots.some((root) => {
          const rel = relative(root, targetPath);
          return !escapesRelative(rel);
        });
      const overlayDirs = new Map<string, string | null>();
      const resolveOverlaySourceDir = (candidate: string): string | null => {
        try {
          const realDir = resolveRealOrParent(candidate);
          const dirSt = statSync(realDir);
          if (!dirSt.isDirectory() || isProtectedCoverRoot(realDir)) return null;
          return realDir;
        } catch {
          return null;
        }
      };
      for (const spec of sensitiveSpecs) {
        if (!isStrictlyInsideAnyRoot(spec.target, writableBoundRoots)) continue;
        const st = pathEntryLstat(spec.target);
        const needsCover = st !== null || spec.alwaysCoverDir || spec.alwaysCoverFile;
        if (!needsCover) continue;

        let highestSymlink: string | null = null;
        const ancestorSymlinks: string[] = [];
        let cur = dirname(spec.target);
        while (isStrictlyInsideAnyRoot(cur, writableBoundRoots) && !isProtectedCoverRoot(cur)) {
          const curSt = pathEntryLstat(cur);
          if (curSt?.isSymbolicLink()) {
            highestSymlink = cur;
            ancestorSymlinks.push(cur);
          }
          const next = dirname(cur);
          if (next === cur) break;
          cur = next;
        }
        if (highestSymlink !== null) {
          const realParentOfChain = dirname(highestSymlink);
          if (!isProtectedCoverRoot(realParentOfChain) && isAtOrInsideAnyRoot(realParentOfChain, writableBoundRoots)) {
            if (!overlayDirs.has(realParentOfChain)) {
              overlayDirs.set(realParentOfChain, realParentOfChain);
            }
            for (const symAncestor of ancestorSymlinks) {
              if (!overlayDirs.has(symAncestor)) {
                overlayDirs.set(symAncestor, resolveOverlaySourceDir(symAncestor));
              }
            }
          }
        }
        if (st?.isSymbolicLink()) {
          const parentDir = dirname(spec.target);
          if (!isProtectedCoverRoot(parentDir) && isAtOrInsideAnyRoot(parentDir, writableBoundRoots)) {
            if (!overlayDirs.has(parentDir)) {
              overlayDirs.set(parentDir, resolveOverlaySourceDir(parentDir));
            }
          }
        }
      }
      const sortedParentOverlays = [...overlayDirs.keys()].sort(
        (a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b),
      );
      const isDirectChildOfOverlay = (targetPath: string): boolean => overlayDirs.has(dirname(targetPath));
      const isInsideAnyOverlay = (targetPath: string): boolean =>
        sortedParentOverlays.some((overlayDir) => {
          const rel = relative(overlayDir, targetPath);
          return rel !== '' && !escapesRelative(rel);
        });
      const hasUncoveredSymlinkAncestor = (targetPath: string): boolean => {
        let cur = dirname(targetPath);
        while (isStrictlyInsideAnyRoot(cur, writableBoundRoots) && !isProtectedCoverRoot(cur)) {
          const curSt = pathEntryLstat(cur);
          if (curSt?.isSymbolicLink() && !overlayDirs.has(cur)) return true;
          const next = dirname(cur);
          if (next === cur) break;
          cur = next;
        }
        return false;
      };
      const isSensitivePathOrTarget = (candidate: string): boolean => {
        if (sensitiveTargetSet.has(candidate)) return true;
        return sensitiveSpecs.some((s) => !escapesRelative(relative(s.target, candidate)));
      };
      const overlayMounts: string[] = [];
      for (const overlayDir of sortedParentOverlays) {
        overlayMounts.push('--tmpfs', overlayDir);
        const sourceDir = overlayDirs.get(overlayDir) ?? null;
        if (!sourceDir) continue;
        let children: string[] = [];
        try {
          children = readdirSync(sourceDir);
        } catch {
          children = [];
        }
        for (const name of children) {
          const childMountPath = join(overlayDir, name);
          const childHostPath = join(sourceDir, name);
          if (overlayDirs.has(childMountPath)) continue;
          if (sensitiveTargetSet.has(childMountPath)) continue;
          const childSt = pathEntryLstat(childHostPath);
          if (!childSt) continue;
          if (childSt.isDirectory() || childSt.isFile()) {
            overlayMounts.push('--bind', childHostPath, childMountPath);
          } else if (childSt.isSymbolicLink()) {
            let safeLink = false;
            try {
              const resolvedChild = resolveRealOrParent(childHostPath);
              if (!isSensitivePathOrTarget(resolvedChild)) {
                safeLink = true;
              }
            } catch {
              safeLink = false;
            }
            if (safeLink) {
              try {
                const rawLink = readlinkSync(childHostPath);
                const linkTarget = sourceDir === overlayDir || isAbsolute(rawLink)
                  ? rawLink
                  : resolve(sourceDir, rawLink);
                overlayMounts.push('--symlink', linkTarget, childMountPath);
              } catch {
                // Skip unreadable symlink
              }
            }
          }
        }
      }

      for (const spec of sensitiveSpecs) {
        const { target, alwaysCoverDir, alwaysCoverFile } = spec;
        if (!isStrictlyInsideAnyRoot(target, hostBoundRoots)) continue;
        const st = pathEntryLstat(target);
        if (!st) {
          if (!isStrictlyInsideAnyRoot(target, writableBoundRoots)) continue;
          if (hasUncoveredSymlinkAncestor(target)) continue;
          const parentSt = pathEntryLstat(dirname(target));
          const parentCanHoldChild =
            !parentSt
            || parentSt.isDirectory()
            || (parentSt.isSymbolicLink() && overlayDirs.has(dirname(target)));
          if (parentCanHoldChild && (alwaysCoverDir || alwaysCoverFile)) {
            addCover(target, alwaysCoverDir);
            const realTarget = resolveRealOrParent(target);
            const realTargetIsProtectedOrHomeAncestor =
              isProtectedCoverRoot(realTarget)
              || (realHome !== '' && (realTarget === realHome || !escapesRelative(relative(realTarget, realHome))));
            if (
              realTarget !== target
              && !realTargetIsProtectedOrHomeAncestor
              && isStrictlyInsideAnyRoot(realTarget, writableBoundRoots)
              && !pathEntryLstat(realTarget)?.isSymbolicLink()
            ) {
              const realParentSt = pathEntryLstat(dirname(realTarget));
              if (!realParentSt || realParentSt.isDirectory()) {
                addCover(realTarget, alwaysCoverDir);
              }
            }
          }
          continue;
        }
        try {
          if (st.isDirectory() || st.isFile()) {
            if (!hasUncoveredSymlinkAncestor(target)) {
              addCover(target, st.isDirectory());
            }
            const realTarget = resolveRealOrParent(target);
            const realTargetIsProtectedOrHomeAncestor =
              isProtectedCoverRoot(realTarget)
              || (realHome !== '' && (realTarget === realHome || !escapesRelative(relative(realTarget, realHome))));
            if (
              realTarget !== target
              && !realTargetIsProtectedOrHomeAncestor
              && isStrictlyInsideAnyRoot(realTarget, hostBoundRoots)
              && (!pathEntryLstat(realTarget)?.isSymbolicLink() || isInsideAnyOverlay(realTarget))
            ) {
              addCover(realTarget, st.isDirectory());
            }
          } else if (st.isSymbolicLink()) {
            // If parent directory was overlaid with `--tmpfs`, cover the symlink path itself on tmpfs so
            // neither writes nor `rm -f <dotfile> && echo evil > <dotfile>` can succeed or persist!
            let coverDirOnOverlay = alwaysCoverDir;
            const realTarget = resolveRealOrParent(target);
            const targetIsProtectedOrHomeAncestor =
              isProtectedCoverRoot(realTarget)
              || (realHome !== '' && (realTarget === realHome || !escapesRelative(relative(realTarget, realHome))));
            if (!targetIsProtectedOrHomeAncestor) {
              const realInsideBound = isStrictlyInsideAnyRoot(realTarget, hostBoundRoots);
              const realInRoSystem = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/opt', '/nix/store'].some((p) => realTarget === p || realTarget.startsWith(`${p}/`));
              try {
                const targetStat = statSync(realTarget);
                coverDirOnOverlay = targetStat.isDirectory();
                const realLstat = pathEntryLstat(realTarget);
                if (
                  (targetStat.isDirectory() || targetStat.isFile())
                  && (realInsideBound || realInRoSystem)
                  && (!realLstat?.isSymbolicLink() || isInsideAnyOverlay(realTarget))
                ) {
                  addCover(realTarget, targetStat.isDirectory());
                }
              } catch {
                // Dangling symlink pointing inside a writable bound root: cover resolved target so writes fail closed
                if (isStrictlyInsideAnyRoot(realTarget, writableBoundRoots)) {
                  const realLstat = pathEntryLstat(realTarget);
                  if (!realLstat?.isSymbolicLink() || isInsideAnyOverlay(realTarget)) {
                    addCover(realTarget, alwaysCoverDir);
                  }
                }
              }
            }
            if (isDirectChildOfOverlay(target)) {
              addCover(target, coverDirOnOverlay);
            }
          }
        } catch {
          // Skip unreadable entry
        }
      }

      return {
        cmd: [
          bwrap,
          '--ro-bind', '/usr', '/usr',
          '--ro-bind', '/bin', '/bin',
          '--ro-bind-try', '/sbin', '/sbin',
          '--ro-bind', '/lib', '/lib',
          ...(existsSync('/lib64') ? ['--ro-bind', '/lib64', '/lib64'] : []),
          ...(existsSync('/opt') ? ['--ro-bind', '/opt', '/opt'] : []),
          ...(existsSync('/nix/store') ? ['--ro-bind', '/nix/store', '/nix/store'] : []),
          '--ro-bind', '/etc', '/etc',
          '--proc', '/proc',
          '--dev', '/dev',
          '--tmpfs', '/tmp',
          ...preRwRoBinds,
          ...extraRwBindsArgs,
          '--bind', realCwd, realCwd,
          ...overlayMounts,
          ...postRwRoBinds,
          ...sensitiveCovers,
          '--chdir', realCwd,
          '--unshare-pid',
          '--unshare-ipc',
          '--unshare-uts',
          '--new-session',
          '--die-with-parent',
          ...(options.isolateNetwork ? ['--unshare-net'] : []),
          '--',
          ...effectiveArgv,
        ],
        sandboxedWithBwrap: true,
        sandboxBackend: 'bwrap',
      };
    }
    if (seatbelt) {
      const seatbeltRoFiles: string[] = [];
      const firstArg = argv[0];
      if (firstArg) {
        const resolvedBin = isAbsolute(firstArg) ? firstArg : Bun.which(firstArg);
        if (resolvedBin && existsSync(resolvedBin)) {
          seatbeltRoFiles.push(resolvedBin);
          const realBin = resolveRealOrParent(resolvedBin);
          if (realBin !== resolvedBin) seatbeltRoFiles.push(realBin);
        }
      }
      return {
        cmd: [
          seatbelt,
          '-p',
          buildSeatbeltProfile(realCwd, Boolean(options.isolateNetwork), rawHome, options.privateTmpDir, {
            extraRoBinds: options.extraRoBinds,
            extraRwBinds: options.extraRwBinds,
            extraRoFiles: seatbeltRoFiles,
          }),
          '--',
          ...argv,
        ],
        sandboxedWithBwrap: false,
        sandboxBackend: 'seatbelt',
      };
    }
  }
  return { cmd: [...argv], sandboxedWithBwrap: false, sandboxBackend: 'none' };
}

async function readStreamBounded(
  stream: ReadableStream<Uint8Array> | null | undefined,
  maxBytes: number,
  killSignal?: AbortSignal,
): Promise<{ text: string; truncated: boolean }> {
  if (!stream) return { text: '', truncated: false };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  const onKill = (): void => {
    void reader.cancel().catch(() => {});
  };
  killSignal?.addEventListener('abort', onKill, { once: true });
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength <= maxBytes) {
        chunks.push(value);
        total += value.byteLength;
      } else {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
      }
    }
  } catch {
    // Stream cancelled during forced termination
  } finally {
    killSignal?.removeEventListener('abort', onKill);
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(combined), truncated };
}

/**
 * Run a subprocess through GoodVibes's contained execution layer:
 * - enforces workspace root containment when provided
 * - strips ambient secret environment variables unless explicitly allowlisted
 * - wraps with Linux `bwrap` or macOS Seatbelt (`sandbox-exec`) when requested and available
 * - enforces bounded output capture, timeout, and clean AbortSignal termination
 */
export async function runContained(
  argv: readonly string[],
  options: ContainedRunOptions,
): Promise<ContainedRunResult> {
  if (argv.length === 0) throw new Error('runContained requires a non-empty argv');
  const cwd = options.workspaceRoot
    ? assertWithinWorkspace(options.workspaceRoot, options.cwd)
    : resolveRealOrParent(options.cwd);
  const maxBytes = options.maxOutputBytes ?? 256 * 1024;
  const startedAt = Date.now();

  const needsSeatbeltTmp =
    process.platform === 'darwin'
    && Boolean(options.useBubblewrap || options.boundary === 'required' || options.isolateNetwork)
    && detectSeatbeltPath() !== null;
  const privateTmpDir = needsSeatbeltTmp ? mkdtempSync(join(tmpdir(), 'gv-sb-')) : undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  try {
    const env = options.replaceEnv
      ? stripDynamicLinkerEnv(
          privateTmpDir ? { ...(options.env ?? {}), TMPDIR: privateTmpDir } : (options.env ?? {}),
        )
      : buildSanitizedEnv(
          process.env,
          privateTmpDir ? { ...options.env, TMPDIR: privateTmpDir } : options.env,
          options.allowSecretEnvKeys,
        );

    const { cmd, sandboxedWithBwrap, sandboxBackend } = wrapContainedCommand(argv, {
      cwd,
      useBubblewrap: options.useBubblewrap,
      boundary: options.boundary,
      isolateNetwork: options.isolateNetwork,
      privateTmpDir,
    });

    let timedOut = false;
    let aborted = false;

    const setsidBin = !sandboxedWithBwrap && process.platform === 'linux' ? Bun.which('setsid') : null;
    const spawnCmd = setsidBin ? [setsidBin, '--', ...cmd] : cmd;
    const proc = Bun.spawn(spawnCmd, {
      cwd,
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    });

    const readerKillController = new AbortController();
    const signalTree = (sig: NodeJS.Signals): void => {
      if (process.platform !== 'win32' && proc.pid > 0) {
        try { process.kill(-proc.pid, sig); } catch { /* not a process group leader; fall back below */ }
      }
      try { proc.kill(sig); } catch { /* already exited */ }
    };
    const terminateProcess = (): void => {
      signalTree('SIGTERM');
      if (!killTimer) {
        killTimer = setTimeout(() => {
          signalTree('SIGKILL');
          readerKillController.abort();
        }, 1_500);
        (killTimer as unknown as { unref?: () => void }).unref?.();
      }
    };

    onAbort = (): void => {
      aborted = true;
      terminateProcess();
    };
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        terminateProcess();
      }, options.timeoutMs);
    }

    const [stdoutRes, stderrRes, exitCode] = await Promise.all([
      readStreamBounded(proc.stdout, maxBytes, readerKillController.signal),
      readStreamBounded(proc.stderr, maxBytes, readerKillController.signal),
      proc.exited,
    ]);
    return {
      exitCode,
      stdout: stdoutRes.text,
      stderr: stderrRes.text,
      timedOut,
      aborted,
      truncated: stdoutRes.truncated || stderrRes.truncated,
      durationMs: Date.now() - startedAt,
      sandboxedWithBwrap,
      sandboxBackend,
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
    if (onAbort) options.signal?.removeEventListener('abort', onAbort);
    if (privateTmpDir) {
      try { rmSync(privateTmpDir, { recursive: true, force: true }); } catch { /* ignore cleanup errors */ }
    }
  }
}

/**
 * Run an interactive owner-initiated TTY command (such as `$EDITOR` or `xdg-open`)
 * with inherited stdio and no shell interpolation.
 */
export function runInteractiveTtyCommand(
  cmd: readonly string[],
  options?: { readonly cwd?: string | undefined; readonly env?: Readonly<Record<string, string | undefined>> | undefined },
): number {
  if (cmd.length === 0 || !cmd[0]?.trim()) {
    throw new Error('Interactive command argv must not be empty');
  }
  const proc = Bun.spawnSync([...cmd], {
    cwd: options?.cwd ?? process.cwd(),
    env: options?.env ? buildSanitizedEnv(options.env) : buildSanitizedEnv(process.env),
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  return proc.exitCode ?? 1;
}

/**
 * Launch a detached owner-initiated desktop helper (such as `xdg-open` / `open` for `--open`)
 * with ignored stdio and `unref()` so it never blocks or gets killed after a short timeout.
 */
export function launchDetachedCommand(
  cmd: readonly string[],
  options?: { readonly cwd?: string | undefined; readonly env?: Readonly<Record<string, string | undefined>> | undefined },
): void {
  if (cmd.length === 0 || !cmd[0]?.trim()) return;
  const proc = Bun.spawn([...cmd], {
    cwd: options?.cwd ?? process.cwd(),
    env: options?.env ? buildSanitizedEnv(options.env) : buildSanitizedEnv(process.env),
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
  });
  proc.unref();
}

// ---------------------------------------------------------------------------
// Long-Running Contained Process Spawning & Graceful Teardown (CLI Harnesses / ACP)
// ---------------------------------------------------------------------------

export type SpawnSandboxPolicy = 'contain' | 'host';

export interface ContainedProcessOptions {
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly stdin?: 'pipe' | 'ignore' | undefined;
  readonly stdout?: 'pipe' | 'ignore' | undefined;
  readonly stderr?: 'pipe' | 'ignore' | undefined;
  /** `'contain'` (default) wraps with OS `bwrap`/Seatbelt via `wrapContainedCommand`; `'host'` runs directly with scrubbed dynamic-linker env. */
  readonly sandboxPolicy?: SpawnSandboxPolicy | undefined;
  readonly boundary?: 'host-allowed' | 'required' | undefined;
  readonly isolateNetwork?: boolean | undefined;
  readonly extraRoBinds?: readonly string[] | undefined;
  readonly extraRwBinds?: readonly string[] | undefined;
}

export interface ContainedProcessHandle {
  readonly pid: number;
  readonly stdin?: { write(data: string | Uint8Array): unknown; flush?: () => unknown; end?: () => unknown } | undefined;
  readonly stdout?: ReadableStream<Uint8Array> | undefined;
  readonly stderr?: ReadableStream<Uint8Array> | undefined;
  readonly exited: Promise<number>;
  readonly sandboxBackend: 'bwrap' | 'seatbelt' | 'none';
  readonly sandboxedWithBwrap: boolean;
  readonly wrappedCmd: readonly string[];
  kill(signal?: number | NodeJS.Signals): void;
}

/**
 * Single canonical long-running subprocess launcher used by ALL external CLI harnesses
 * (`claude-code`, `codex`, `opencode`, `muse`, `acp`) and local plugins:
 * - enforces `assertSafeWorkspaceDir(cwd)`
 * - strips dynamic-linker / injection env vars case-insensitively
 * - wraps via `wrapContainedCommand` (`bwrap` / Seatbelt) whenever `sandboxPolicy !== 'host'`
 * - allocates and cleans up a private Seatbelt `TMPDIR` on macOS.
 */
export function spawnContainedProcess(
  argv: readonly string[],
  options: ContainedProcessOptions,
): ContainedProcessHandle {
  if (argv.length === 0 || !argv[0]?.trim()) {
    throw new Error('spawnContainedProcess requires a non-empty argv');
  }
  const safeCwd = assertSafeWorkspaceDir(options.cwd, 'harness working directory');
  const policy: SpawnSandboxPolicy = options.sandboxPolicy ?? 'contain';
  const useSandbox = policy === 'contain';
  if (!useSandbox && (options.boundary === 'required' || options.isolateNetwork === true)) {
    throw new ContainmentUnavailableError(
      'Cannot satisfy boundary="required" or isolateNetwork=true when sandboxPolicy="host".',
    );
  }

  const needsSeatbeltTmp = useSandbox && process.platform === 'darwin' && detectSeatbeltPath() !== null;
  const privateTmpDir = needsSeatbeltTmp ? mkdtempSync(join(tmpdir(), 'gv-sb-proc-')) : undefined;

  try {
    const cleanEnv = stripDynamicLinkerEnv(options.env ?? process.env);
    if (privateTmpDir) {
      cleanEnv['TMPDIR'] = privateTmpDir;
      cleanEnv['TEMP'] = privateTmpDir;
      cleanEnv['TMP'] = privateTmpDir;
    }

    const wrapped = useSandbox
      ? wrapContainedCommand(argv, {
          cwd: safeCwd,
          useBubblewrap: true,
          boundary: options.boundary ?? 'host-allowed',
          isolateNetwork: options.isolateNetwork ?? false,
          privateTmpDir,
          extraRoBinds: options.extraRoBinds,
          extraRwBinds: options.extraRwBinds,
        })
      : { cmd: [...argv], sandboxedWithBwrap: false, sandboxBackend: 'none' as const };

    const setsidBin = !wrapped.sandboxedWithBwrap && process.platform === 'linux' ? Bun.which('setsid') : null;
    const spawnCmd = setsidBin ? [setsidBin, '--', ...wrapped.cmd] : wrapped.cmd;
    const proc = Bun.spawn(spawnCmd, {
      cwd: safeCwd,
      env: cleanEnv,
      stdin: options.stdin ?? 'pipe',
      stdout: options.stdout ?? 'pipe',
      stderr: options.stderr ?? 'pipe',
    });

    const exited = proc.exited.finally(() => {
      if (privateTmpDir) {
        try { rmSync(privateTmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    });

    return {
      pid: proc.pid,
      stdin: options.stdin === 'ignore' ? undefined : proc.stdin,
      stdout: options.stdout === 'ignore' ? undefined : proc.stdout,
      stderr: options.stderr === 'ignore' ? undefined : proc.stderr,
      exited,
      sandboxBackend: wrapped.sandboxBackend,
      sandboxedWithBwrap: wrapped.sandboxedWithBwrap,
      wrappedCmd: wrapped.cmd,
      kill: (sig?: number | NodeJS.Signals) => {
        if (setsidBin && process.platform !== 'win32' && proc.pid > 0) {
          try {
            process.kill(-proc.pid, sig ?? 'SIGTERM');
          } catch {
            // Process group already exited or not a pgid leader
          }
        }
        try {
          if (sig !== undefined) proc.kill(sig);
          else proc.kill();
        } catch {
          // Process already exited
        }
      },
    };
  } catch (err) {
    if (privateTmpDir) {
      try { rmSync(privateTmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    throw err;
  }
}

export interface StopChildOptions {
  readonly cancel?: (() => Promise<void> | void) | undefined;
  readonly graceMs?: number | undefined;
  readonly forcedExitMs?: number | undefined;
}

/**
 * Deterministic graceful child teardown matching `main`'s `stopAcpChild`:
 * 1. Optional protocol cancel (bounded by `graceMs`)
 * 2. Close stdin + send `SIGTERM` + wait up to `graceMs` (default 250ms)
 * 3. Escalate to `SIGKILL` + wait up to `forcedExitMs` (default 5000ms)
 */
export async function stopChildGracefully(
  child: Pick<ContainedProcessHandle, 'exited' | 'kill'> & { readonly pid?: number | undefined; readonly stdin?: ContainedProcessHandle['stdin'] | undefined },
  options?: StopChildOptions,
): Promise<void> {
  const graceMs = Math.max(10, options?.graceMs ?? 250);
  const forcedExitMs = Math.max(50, options?.forcedExitMs ?? 5_000);

  let exited = false;
  const exitDone = child.exited.then(
    () => { exited = true; },
    () => { exited = true; },
  );

  const waitWithTimer = async (ms: number): Promise<boolean> => {
    if (exited) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        exitDone,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
          (timer as unknown as { unref?: () => void }).unref?.();
        }),
      ]);
      return exited;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  if (options?.cancel && !exited) {
    try {
      let cancelTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.resolve(options.cancel()).catch(() => {}),
        new Promise<void>((resolve) => {
          cancelTimer = setTimeout(resolve, graceMs);
          (cancelTimer as unknown as { unref?: () => void }).unref?.();
        }),
      ]).finally(() => {
        if (cancelTimer) clearTimeout(cancelTimer);
      });
    } catch {
      // Ignore cancel errors during teardown
    }
  }

  try { child.stdin?.end?.(); } catch { /* ignore */ }
  if (exited) return;

  const signalChild = (sig: NodeJS.Signals): void => {
    if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
      try { process.kill(-child.pid, sig); } catch { /* ignore if not pgid leader */ }
    }
    try { child.kill(sig); } catch { /* ignore */ }
  };

  signalChild('SIGTERM');
  if (await waitWithTimer(graceMs)) return;

  signalChild('SIGKILL');
  await waitWithTimer(forcedExitMs);
}
