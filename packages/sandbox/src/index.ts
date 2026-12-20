import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, type Stats } from 'node:fs';
import { homedir, release, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';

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
  /**
   * Explicit dangerous-env allowlist for trusted internal callers (e.g. `@goodvibes/vcs-git`
   * setting `GIT_INDEX_FILE` to an isolated temporary checkpoint index). Matched case-insensitively
   * ONLY against explicit `options.env` values — never re-opens ambient `process.env` injection.
   */
  readonly allowDangerousEnvKeys?: readonly string[] | undefined;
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

export type SandboxBackend = 'bwrap' | 'seatbelt' | 'landlock' | 'none';

export interface ContainedRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly truncated: boolean;
  readonly durationMs: number;
  readonly sandboxedWithBwrap: boolean;
  readonly sandboxBackend?: SandboxBackend | undefined;
  readonly containmentStatus?: 'active' | 'unavailable' | 'host' | undefined;
  readonly containmentWarning?: string | undefined;
}

const SECRET_ENV_PATTERN = /^(?:PGPASSWORD|MYSQL_PWD)$|(?:^|_)(?:API_?KEYS?|SECRETS?|TOKENS?|PASSWORDS?|PASSWD|PRIVATE_?KEYS?|ACCESS_?KEYS?|CREDENTIALS?|AUTH)(?:$|_)/i;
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
  'BASHOPTS',
  'ENV',
  'FPATH',
  'NODE_OPTIONS',
  'NODE_PATH',
  'BUN_OPTIONS',
  'BUN_BE_BUN',
  'HOSTALIASES',
  'CARGO_BUILD_RUSTC_WRAPPER',
  'CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER',
  'CARGO_BUILD_RUSTC',
  'CARGO_BUILD_RUSTDOC',
  'CARGO_ENCODED_RUSTFLAGS',
  'CARGO_ENCODED_RUSTDOCFLAGS',
  'CARGO_HOME',
  'RUSTC',
  'RUSTC_WRAPPER',
  'RUSTC_WORKSPACE_WRAPPER',
  'RUSTDOC',
  'RUSTFLAGS',
  'RUSTDOCFLAGS',
  'GOFLAGS',
  'GOENV',
  'GOCACHEPROG',
  'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
  'JDK_JAVA_OPTIONS',
  'DOTNET_STARTUP_HOOKS',
  'COMPLUS_STARTUP_HOOKS',
  'CORECLR_ENABLE_PROFILING',
  'CORECLR_PROFILER',
  'CORECLR_PROFILER_PATH',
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
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_DIR',
  'GIT_COMMON_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONINSPECT',
  'PYTHONUSERBASE',
  'PYTHONBREAKPOINT',
  'PYTHONPLATLIBDIR',
  'PERL5OPT',
  'PERL5LIB',
  'PERLLIB',
  'PERL5DB',
  'PERL5DB_CMD',
  'RUBYOPT',
  'RUBYLIB',
  'LUA_INIT',
  'ZDOTDIR',
  'SHELLOPTS',
  'PS4',
  'PROMPT_COMMAND',
  'IFS',
  'GCONV_PATH',
  'RIPGREP_CONFIG_PATH',
  'RSYNC_RSH',
  'RSYNC_CONNECT_PROG',
  'NPM_CONFIG_SCRIPT_SHELL',
  'NPM_CONFIG_ONLOAD_SCRIPT',
  'NPM_CONFIG_USERCONFIG',
  'LESSOPEN',
  'LESSCLOSE',
  'TAR_OPTIONS',
  'MAKEFLAGS',
  'GNUMAKEFLAGS',
  'SSH_ASKPASS',
  'SUDO_ASKPASS',
  'OPENSSL_CONF',
  'OPENSSL_ENGINES',
  'OPENSSL_MODULES',
  'PHPRC',
  'PHP_INI_SCAN_DIR',
  'AWKPATH',
  'AWKLIBPATH',
  'GEM_PATH',
  'GEM_HOME',
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'R_PROFILE',
  'R_PROFILE_USER',
]);

/**
 * TLS CA override variables stripped from sandboxed child process environments in
 * `buildSanitizedEnv` unless explicitly permitted via `allowDangerousEnvKeys`.
 * Kept separate from `DANGEROUS_INJECTION_ENV_KEYS` so external CLI harness sanitizers
 * that explicitly forward enterprise Linux CA bundles via `stripDynamicLinkerEnv` are
 * not silently broken.
 */
const SANDBOX_TLS_OVERRIDE_ENV_KEYS: ReadonlySet<string> = new Set([
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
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
    || upper.startsWith('CORECLR_PROFILER')
    || upper.startsWith('LUA_INIT_')
    || (upper.startsWith('CARGO_TARGET_') && (
      upper.endsWith('_LINKER')
      || upper.endsWith('_RUNNER')
      || upper.endsWith('_RUSTFLAGS')
    ))
  );
}

/** Strip dynamic-linker and shell-startup injection variables case-insensitively. */
export function stripDynamicLinkerEnv(
  env: Readonly<Record<string, string | undefined>>,
  allowDangerousEnvKeys: readonly string[] = [],
): Record<string, string> {
  const allowDangerous = new Set(allowDangerousEnvKeys.map((k) => k.trim().toUpperCase()).filter(Boolean));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (isDangerousEnvKey(k) && !allowDangerous.has(k.toUpperCase())) continue;
    out[k] = v;
  }
  return out;
}

function joinRawPath(base: string, tail: string): string {
  if (!tail) return base;
  if (isAbsolute(tail)) return tail;
  if (base.endsWith('/') || (process.platform === 'win32' && base.endsWith('\\'))) {
    return `${base}${tail}`;
  }
  return `${base}/${tail}`;
}

function splitPathForWalk(rawAbs: string): { readonly root: string; readonly segments: string[] } {
  if (process.platform === 'win32') {
    const driveMatch = /^([A-Za-z]:[\\/])(.*)$/.exec(rawAbs);
    if (driveMatch?.[1]) {
      return { root: driveMatch[1], segments: (driveMatch[2] ?? '').split(/[\\/]+/).filter(Boolean) };
    }
    const uncMatch = /^(\\\\[^\\/]+[\\/][^\\/]+)(?:[\\/](.*))?$/.exec(rawAbs);
    if (uncMatch?.[1]) {
      return { root: uncMatch[1], segments: (uncMatch[2] ?? '').split(/[\\/]+/).filter(Boolean) };
    }
  }
  const rest = rawAbs.startsWith('/') ? rawAbs.slice(1) : rawAbs;
  return { root: '/', segments: rest.split('/').filter(Boolean) };
}

function resolveRealOrParent(p: string, hops = 0): string {
  if (hops > 32) {
    throw new Error(`Too many symlink hops while resolving "${p}"`);
  }
  // Prepare raw absolute path WITHOUT lexically collapsing `..` before OS symlink resolution.
  let rawAbs: string;
  if (isAbsolute(p)) {
    rawAbs = p;
  } else {
    let baseCwd: string;
    try {
      baseCwd = realpathSync(process.cwd());
    } catch {
      baseCwd = process.cwd();
    }
    rawAbs = joinRawPath(baseCwd, p);
  }

  // Only use the `realpathSync` fast path when the path contains NO `..` segments:
  // Bun 1.3.14 on Linux lexically collapses `<symlink>/..` before calling OS `realpath`
  // when the lexically-collapsed path exists, diverging from POSIX kernel resolution.
  if (!/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rawAbs)) {
    try {
      return realpathSync(rawAbs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw err;
      }
    }
  }

  // Component-by-component resolution so every live or dangling symlink is expanded BEFORE `..` collapses it.
  const initial = splitPathForWalk(rawAbs);
  let current = initial.root;
  const remaining = [...initial.segments];
  let hopCount = hops;
  let head = 0;

  while (head < remaining.length) {
    const seg = remaining[head]!;
    head += 1;
    if (seg === '' || seg === '.') {
      continue;
    }
    if (seg === '..') {
      current = dirname(current);
      continue;
    }
    const nextCandidate = join(current, seg);
    let st: Stats | null = null;
    try {
      st = lstatSync(nextCandidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw err;
      }
    }
    if (st && st.isSymbolicLink()) {
      hopCount += 1;
      if (hopCount > 32) {
        throw new Error(`Too many symlink hops while resolving "${p}"`);
      }
      const linkTarget = readlinkSync(nextCandidate);
      const tail = remaining.slice(head);
      if (isAbsolute(linkTarget)) {
        const parsedTarget = splitPathForWalk(linkTarget);
        current = parsedTarget.root;
        remaining.length = 0;
        remaining.push(...parsedTarget.segments, ...tail);
        head = 0;
      } else {
        const targetSegs = process.platform === 'win32'
          ? linkTarget.split(/[\\/]+/).filter(Boolean)
          : linkTarget.split('/').filter(Boolean);
        remaining.length = 0;
        remaining.push(...targetSegs, ...tail);
        head = 0;
      }
      continue;
    }
    current = nextCandidate;
  }

  // Canonicalize the deepest existing prefix via `realpathSync` so OS-level canonical casing
  // (e.g. macOS APFS `/ETC` -> `/private/etc`, `/Users/alice/.GoodVibes` -> `/Users/alice/.goodvibes`)
  // and firmlink/mount targets are applied even after `..` traversal or when trailing segments do not exist yet.
  const missingTail: string[] = [];
  let probe = current;
  while (true) {
    try {
      const canonicalPrefix = realpathSync(probe);
      return missingTail.length > 0 ? join(canonicalPrefix, ...missingTail) : canonicalPrefix;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return current;
      }
    }
    const parent = dirname(probe);
    if (parent === probe) {
      return current;
    }
    const base = probe.slice(parent.endsWith('/') || parent.endsWith('\\') ? parent.length : parent.length + 1);
    if (base) missingTail.unshift(base);
    probe = parent;
  }
}

function isCaseInsensitivePlatform(): boolean {
  return process.platform === 'darwin' || process.platform === 'win32';
}

function normalizePathForCompare(p: string, caseInsensitive = isCaseInsensitivePlatform()): string {
  const norm = p.length > 1 ? p.replace(/[\\/]+$/, '') : p;
  return caseInsensitive ? norm.toLowerCase() : norm;
}

function isPathEqual(a: string, b: string, caseInsensitive = isCaseInsensitivePlatform()): boolean {
  return normalizePathForCompare(a, caseInsensitive) === normalizePathForCompare(b, caseInsensitive);
}

function isPathAtOrInside(candidate: string, ancestor: string, caseInsensitive = isCaseInsensitivePlatform()): boolean {
  const candNorm = normalizePathForCompare(candidate, caseInsensitive);
  const ancNorm = normalizePathForCompare(ancestor, caseInsensitive);
  if (candNorm === ancNorm) return true;
  return !escapesRelative(relative(ancNorm, candNorm));
}

function isPathStrictlyInside(candidate: string, ancestor: string, caseInsensitive = isCaseInsensitivePlatform()): boolean {
  const candNorm = normalizePathForCompare(candidate, caseInsensitive);
  const ancNorm = normalizePathForCompare(ancestor, caseInsensitive);
  if (candNorm === ancNorm) return false;
  const rel = relative(ancNorm, candNorm);
  return rel !== '' && !escapesRelative(rel);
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
  '/dev/shm',
  '/boot',
  '/root',
  '/home',
  '/Users',
  '/tmp',
  '/private/tmp',
  '/var/tmp',
  '/private/var/tmp',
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

const FORBIDDEN_SYSTEM_ROOTS_LOWER: ReadonlySet<string> = new Set(
  [...FORBIDDEN_SYSTEM_ROOTS].map((p) => p.toLowerCase()),
);

const FORBIDDEN_SYSTEM_PREFIXES_LOWER: readonly string[] = FORBIDDEN_SYSTEM_PREFIXES.map((p) => p.toLowerCase());

function matchesForbiddenSystemPath(candidate: string, caseInsensitive = isCaseInsensitivePlatform()): boolean {
  const norm = normalizePathForCompare(candidate, caseInsensitive);
  const roots = caseInsensitive ? FORBIDDEN_SYSTEM_ROOTS_LOWER : FORBIDDEN_SYSTEM_ROOTS;
  const prefixes = caseInsensitive ? FORBIDDEN_SYSTEM_PREFIXES_LOWER : FORBIDDEN_SYSTEM_PREFIXES;
  return roots.has(norm) || prefixes.some((prefix) => norm.startsWith(prefix));
}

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
      try { set.add(resolveRealOrParent(raw)); } catch { /* ignore */ }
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
  const isEqualOrInside = (candidate: string, ancestor: string): boolean =>
    isPathAtOrInside(candidate, ancestor);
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
    try { real = resolveRealOrParent(raw); } catch { /* ignore */ }
    if (isDisallowedV3Location(abs) || isDisallowedV3Location(real)) continue;
    roots.add(join(abs, 'worktrees'));
    roots.add(join(real, 'worktrees'));
  }
  return [...roots];
}

function isV4GoodVibesWorktreePathImpl(
  rawPath: string,
  homeDir: string | undefined,
  env: NodeJS.ProcessEnv,
  caseInsensitive: boolean,
): boolean {
  const abs = resolve(rawPath);
  const absNorm = abs.length > 1 ? abs.replace(/\/+$/, '') : abs;
  const real = resolveRealOrParent(rawPath);
  const realNorm = real.length > 1 ? real.replace(/\/+$/, '') : real;
  const wtRoots = listV4GoodVibesWorktreeRoots(homeDir, env).flatMap((r) => macPathVariants(r));
  const insideAnyRoot = (candidate: string): boolean =>
    wtRoots.some((wtRoot) => isPathStrictlyInside(candidate, wtRoot, caseInsensitive));
  return insideAnyRoot(absNorm) && insideAnyRoot(realNorm);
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
  return isV4GoodVibesWorktreePathImpl(rawPath, homeDir, env, isCaseInsensitivePlatform());
}

/**
 * Refuse any path targeting GoodVibes's own product homes (`~/.goodvibes`, `~/.goodvibes/v4`),
 * while carving out legitimate v4 worktrees under `~/.goodvibes/v4/worktrees/<id>`.
 * v3 `~/.goodvibes/worktrees/*` remains strictly refused.
 */
export function assertNotGoodVibesProductHome(resolvedPath: string, label = 'path'): void {
  const realPath = resolveRealOrParent(resolvedPath);
  if (isV4GoodVibesWorktreePath(resolvedPath) && isV4GoodVibesWorktreePath(realPath)) {
    return;
  }
  const candidates = new Set<string>([
    resolvedPath.length > 1 ? resolvedPath.replace(/\/+$/, '') : resolvedPath,
    realPath.length > 1 ? realPath.replace(/\/+$/, '') : realPath,
  ]);
  for (const prodHome of listGoodVibesProductHomes()) {
    const pNorm = prodHome.length > 1 ? prodHome.replace(/\/+$/, '') : prodHome;
    for (const norm of candidates) {
      if (isPathAtOrInside(norm, pNorm)) {
        throw new Error(`Refused access to GoodVibes product home "${pNorm}" via ${label}`);
      }
    }
  }
}

/**
 * Resolve `rawPath` through symlinks and reject system root directories, system subtrees,
 * and shared world-writable temp roots (`/tmp`, `/private/tmp`, `/var/tmp`, `/private/var/tmp`, `/dev/shm`)
 * so no sandbox backend can overmount host system or shared temp paths.
 */
function assertNotForbiddenSystemCwd(
  rawPath: string,
  label = 'working directory',
  caseInsensitive = isCaseInsensitivePlatform(),
): string {
  const abs = resolve(rawPath);
  const absNorm = abs.length > 1 ? abs.replace(/\/+$/, '') : abs;
  const real = resolveRealOrParent(rawPath);
  const realNorm = real.length > 1 ? real.replace(/\/+$/, '') : real;
  for (const candidate of [absNorm, realNorm]) {
    if (matchesForbiddenSystemPath(candidate, caseInsensitive)) {
      throw new Error(`Refused to use system root "${candidate}" as ${label}`);
    }
  }
  return realNorm;
}

/**
 * Resolve `rawPath` through symlinks and reject system root directories, system subtrees,
 * or GoodVibes's own product homes (`~/.goodvibes`, `~/.goodvibes/v4`).
 * Single canonical home used by daemon, PTY, and policy layers.
 */
export function assertSafeWorkspaceDir(rawPath: string, label = 'workspace path'): string {
  const abs = resolve(rawPath);
  const absNorm = abs.length > 1 ? abs.replace(/\/+$/, '') : abs;
  const realNorm = assertNotForbiddenSystemCwd(rawPath, label);
  for (const candidate of [absNorm, realNorm]) {
    assertNotGoodVibesProductHome(candidate, label);
  }
  return realNorm;
}

/** Ensure `targetPath` resolves cleanly inside `workspaceRoot` AND never targets GoodVibes's own product home. */
export function assertWithinWorkspace(workspaceRoot: string, targetPath: string): string {
  const lexicalRoot = resolve(workspaceRoot);
  const root = resolveRealOrParent(workspaceRoot);
  const lexicalFull = isAbsolute(targetPath) ? resolve(targetPath) : resolve(root, targetPath);
  const lexEscapesReal = !isPathAtOrInside(lexicalFull, root);
  const lexEscapesLex = !isPathAtOrInside(lexicalFull, lexicalRoot);
  // On macOS, `/var`, `/tmp`, and `/etc` are OS symlinks to `/private/{var,tmp,etc}`.
  // When `workspaceRoot` is already canonical (`/private/var/...`) and an absolute `targetPath`
  // arrives via its lexical alias (`/var/...`), allow the macOS OS-alias variant through lexical
  // screening — the realpath component check below still enforces strict workspace containment.
  const lexMatchesMacAlias =
    process.platform === 'darwin'
    && isAbsolute(targetPath)
    && macPathVariants(lexicalFull).some((v) => isPathAtOrInside(v, root) || isPathAtOrInside(v, lexicalRoot));
  if (lexEscapesReal && lexEscapesLex && !lexMatchesMacAlias) {
    throw new Error(`Path "${targetPath}" escapes workspace root "${root}"`);
  }
  // Resolve symlinks component-by-component BEFORE `..` collapses them!
  const rawFull = isAbsolute(targetPath) ? targetPath : joinRawPath(root, targetPath);
  const realFull = resolveRealOrParent(rawFull);
  if (!isPathAtOrInside(realFull, root)) {
    throw new Error(`Path "${targetPath}" escapes workspace root "${root}" via symlink`);
  }
  if (!isPathEqual(lexicalRoot, root) && !isAbsolute(targetPath)) {
    const rawLexFull = joinRawPath(lexicalRoot, targetPath);
    const realLexFull = resolveRealOrParent(rawLexFull);
    if (!isPathAtOrInside(realLexFull, root)) {
      throw new Error(`Path "${targetPath}" escapes workspace root "${root}" via symlink`);
    }
    assertNotGoodVibesProductHome(realLexFull, `target "${targetPath}"`);
  }
  assertNotGoodVibesProductHome(lexicalFull, `target "${targetPath}"`);
  assertNotGoodVibesProductHome(realFull, `target "${targetPath}"`);
  return realFull;
}

const SAFE_TMP_CWD_PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const privateSafeTmpCwdCache = new Map<string, string>();
const fallbackPrivateTmpDirs = new Set<string>();
let fallbackCleanupRegistered = false;

function registerFallbackPrivateTmpCleanup(dirPath: string): void {
  fallbackPrivateTmpDirs.add(dirPath);
  if (fallbackCleanupRegistered) return;
  fallbackCleanupRegistered = true;
  process.once('exit', () => {
    for (const d of fallbackPrivateTmpDirs) {
      try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });
}

function tryVerifyPrivateSafeTmpDir(candidate: string): string | null {
  let st: Stats;
  try {
    st = lstatSync(candidate);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return null;
  }
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    const uid = process.getuid();
    if (st.uid !== uid) {
      return null;
    }
    if ((st.mode & 0o077) !== 0) {
      try {
        chmodSync(candidate, 0o700);
      } catch {
        return null;
      }
      let after: Stats;
      try {
        after = lstatSync(candidate);
      } catch {
        return null;
      }
      if (after.isSymbolicLink() || !after.isDirectory() || after.uid !== uid || (after.mode & 0o077) !== 0) {
        return null;
      }
    }
  }
  try {
    return assertSafeWorkspaceDir(candidate, 'private safe temporary working directory');
  } catch {
    return null;
  }
}

/**
 * Provision and verify a dedicated, private (`0o700`), per-UID subdirectory under `os.tmpdir()`
 * suitable as a safe working directory for `runContained` / `spawnContainedProcess` (never `/`,
 * `/tmp`, another user's directory, a symlink, or GoodVibes's product home).
 *
 * Resilient to local multi-user squatting in shared `/tmp`: if the predictable per-UID path is
 * pre-created by another UID, is a symlink/non-directory, or cannot be tightened to `0o700`,
 * falls back cleanly to a cryptographically randomized `mkdtempSync` private directory.
 */
export function ensurePrivateSafeTmpCwd(prefix: string): string {
  const cleanPrefix = prefix.trim();
  if (!SAFE_TMP_CWD_PREFIX_RE.test(cleanPrefix) || cleanPrefix.includes('..')) {
    throw new Error(`Invalid private safe temp cwd prefix "${prefix}"`);
  }
  const baseTmp = tmpdir();
  const cacheKey = `${baseTmp}\0${cleanPrefix}`;
  const cached = privateSafeTmpCwdCache.get(cacheKey);
  if (cached) {
    const verifiedCached = tryVerifyPrivateSafeTmpDir(cached);
    if (verifiedCached !== null) return verifiedCached;
    privateSafeTmpCwdCache.delete(cacheKey);
  }

  const uidTag = typeof process.getuid === 'function' ? String(process.getuid()) : String(process.pid);
  const candidate = join(baseTmp, `${cleanPrefix}-${uidTag}`);
  try {
    let st: Stats | undefined;
    try {
      st = lstatSync(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') st = undefined;
    }
    if (!st) {
      mkdirSync(candidate, { recursive: true, mode: 0o700 });
    }
  } catch {
    // Predictable path could not be created (e.g. squatted by another UID); fall back to mkdtempSync below.
  }

  const verifiedPredictable = tryVerifyPrivateSafeTmpDir(candidate);
  if (verifiedPredictable !== null) {
    privateSafeTmpCwdCache.set(cacheKey, verifiedPredictable);
    return verifiedPredictable;
  }

  // Predictable path is squatted or unusable: allocate an exclusive O_CREAT|O_EXCL 0o700 directory.
  const fallbackDir = mkdtempSync(join(baseTmp, `${cleanPrefix}-${uidTag}-`));
  try { chmodSync(fallbackDir, 0o700); } catch { /* verified below */ }
  const verifiedFallback = tryVerifyPrivateSafeTmpDir(fallbackDir);
  if (verifiedFallback === null) {
    try { rmSync(fallbackDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw new Error(`Refused private temp cwd "${fallbackDir}": failed ownership/0700 verification`);
  }
  registerFallbackPrivateTmpCleanup(verifiedFallback);
  privateSafeTmpCwdCache.set(cacheKey, verifiedFallback);
  return verifiedFallback;
}

/**
 * Build a sanitized environment for child processes, stripping ambient secret keys and injection vars.
 * `allowDangerousEnvKeys` is honored ONLY for explicit `overrides` (case-insensitively), never for ambient `baseEnv`.
 */
export function buildSanitizedEnv(
  baseEnv: Record<string, string | undefined>,
  overrides?: Record<string, string | undefined>,
  allowSecretEnvKeys: readonly string[] = [],
  allowDangerousEnvKeys: readonly string[] = [],
): Record<string, string> {
  const allow = new Set(allowSecretEnvKeys);
  const allowDangerous = new Set(allowDangerousEnvKeys.map((k) => k.trim().toUpperCase()).filter(Boolean));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (isDangerousEnvKey(k) || SANDBOX_TLS_OVERRIDE_ENV_KEYS.has(upper)) continue;
    if (!allow.has(k) && SECRET_ENV_PATTERN.test(k)) continue;
    out[k] = v;
  }
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      const upper = k.toUpperCase();
      if ((isDangerousEnvKey(k) || SANDBOX_TLS_OVERRIDE_ENV_KEYS.has(upper)) && !allowDangerous.has(upper)) continue;
      if (v === undefined) delete out[k];
      else out[k] = v;
    }
  }
  return out;
}

let cachedBwrapPath: string | null | undefined;
let cachedBwrapNetIsolated: boolean | undefined;
let cachedSeatbeltPath: string | null | undefined;
let cachedLandlockBackend: LandlockBackendInfo | null | undefined;

export interface LandlockBackendInfo {
  readonly python3Path: string;
  readonly abiVersion: number;
}

const LANDLOCK_ABI_PROBE_PY = [
  'import ctypes, sys',
  'libc = ctypes.CDLL(None, use_errno=True)',
  'libc.syscall.restype = ctypes.c_long',
  'ver = libc.syscall(ctypes.c_long(444), ctypes.c_void_p(0), ctypes.c_size_t(0), ctypes.c_uint32(1))',
  'if ver < 1: sys.exit(1)',
  'print(int(ver))',
].join('\n');

const LANDLOCK_PYTHON_LAUNCHER = [
  'import ctypes, json, os, stat, struct, sys',
  'cfg = json.loads(sys.argv[1])',
  'cmd = sys.argv[3:] if len(sys.argv) > 3 and sys.argv[2] == "--" else sys.argv[2:]',
  'if not cmd:',
  '    sys.stderr.write("landlock-launcher: missing command\\n")',
  '    sys.exit(126)',
  'libc = ctypes.CDLL(None, use_errno=True)',
  'libc.syscall.restype = ctypes.c_long',
  'libc.prctl.restype = ctypes.c_int',
  'abi = int(cfg.get("abi", 1))',
  'fs_all = (1 << 13) - 1',
  'if abi >= 2: fs_all |= (1 << 13)',
  'if abi >= 3: fs_all |= (1 << 14)',
  'class RulesetAttrV1(ctypes.Structure):',
  '    _fields_ = [("handled_access_fs", ctypes.c_uint64)]',
  'attr = RulesetAttrV1(fs_all)',
  'rfd = libc.syscall(ctypes.c_long(444), ctypes.byref(attr), ctypes.c_size_t(ctypes.sizeof(attr)), ctypes.c_uint32(0))',
  'if rfd < 0:',
  '    sys.stderr.write(f"landlock-launcher: landlock_create_ruleset failed errno={ctypes.get_errno()}\\n")',
  '    sys.exit(126)',
  'O_PATH = getattr(os, "O_PATH", 0o10000000) | getattr(os, "O_CLOEXEC", 0o2000000)',
  'RO_DIR = ((1 << 0) | (1 << 2) | (1 << 3)) & fs_all',
  'RO_FILE = ((1 << 0) | (1 << 2)) & fs_all',
  'RW_DIR = fs_all',
  'RW_FILE = ((1 << 0) | (1 << 1) | (1 << 2) | (1 << 14)) & fs_all',
  'def add_paths(paths, is_rw):',
  '    for p in paths:',
  '        try:',
  '            fd = os.open(p, O_PATH)',
  '        except OSError:',
  '            continue',
  '        try:',
  '            st = os.fstat(fd)',
  '            is_dir = stat.S_ISDIR(st.st_mode)',
  '            rights = (RW_DIR if is_dir else RW_FILE) if is_rw else (RO_DIR if is_dir else RO_FILE)',
  '            pa = (ctypes.c_char * 12).from_buffer_copy(struct.pack("=Qi", rights, fd))',
  '            if libc.syscall(ctypes.c_long(445), ctypes.c_int(rfd), ctypes.c_uint32(1), ctypes.byref(pa), ctypes.c_uint32(0)) < 0:',
  '                sys.stderr.write(f"landlock-launcher: landlock_add_rule failed for {p} errno={ctypes.get_errno()}\\n")',
  '                sys.exit(126)',
  '        finally:',
  '            os.close(fd)',
  'add_paths(cfg.get("ro", []), False)',
  'add_paths(cfg.get("rw", []), True)',
  'if libc.prctl(ctypes.c_int(38), ctypes.c_ulong(1), ctypes.c_ulong(0), ctypes.c_ulong(0), ctypes.c_ulong(0)) != 0:',
  '    os.close(rfd)',
  '    sys.stderr.write(f"landlock-launcher: prctl(PR_SET_NO_NEW_PRIVS) failed errno={ctypes.get_errno()}\\n")',
  '    sys.exit(126)',
  'if libc.syscall(ctypes.c_long(446), ctypes.c_int(rfd), ctypes.c_uint32(0)) != 0:',
  '    os.close(rfd)',
  '    sys.stderr.write(f"landlock-launcher: landlock_restrict_self failed errno={ctypes.get_errno()}\\n")',
  '    sys.exit(126)',
  'os.close(rfd)',
  'tmpdir = cfg.get("tmpdir")',
  'if tmpdir:',
  '    for k in ("TMPDIR", "TEMP", "TMP"):',
  '        cur = os.environ.get(k, "")',
  '        if not cur or cur in ("/tmp", "/private/tmp", "/var/tmp"):',
  '            os.environ[k] = tmpdir',
  'os.execvp(cmd[0], cmd)',
].join('\n');

export function detectLandlockBackend(): LandlockBackendInfo | null {
  if (cachedLandlockBackend !== undefined) return cachedLandlockBackend;
  if (process.platform !== 'linux') {
    cachedLandlockBackend = null;
    return null;
  }
  const py = Bun.which('python3');
  if (!py || !existsSync(py)) {
    cachedLandlockBackend = null;
    return null;
  }
  const lsmList = readTextFileSafe('/sys/kernel/security/lsm');
  const lsmHasLandlock = lsmList !== null
    ? lsmList.split(',').map((s) => s.trim().toLowerCase()).includes('landlock')
    : (() => {
        const ver = parseLinuxKernelMinor(release());
        return ver !== null && (ver.major > 5 || (ver.major === 5 && ver.minor >= 13));
      })();
  if (!lsmHasLandlock) {
    cachedLandlockBackend = null;
    return null;
  }
  try {
    const probe = Bun.spawnSync([py, '-I', '-c', LANDLOCK_ABI_PROBE_PY], {
      stdout: 'pipe',
      stderr: 'ignore',
    });
    if (probe.exitCode === 0) {
      const abi = Number.parseInt(new TextDecoder().decode(probe.stdout).trim(), 10);
      if (Number.isFinite(abi) && abi >= 1) {
        cachedLandlockBackend = { python3Path: py, abiVersion: abi };
        return cachedLandlockBackend;
      }
    }
  } catch {
    // Landlock probe failed
  }
  cachedLandlockBackend = null;
  return null;
}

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
  // Probe whether user namespaces AND --proc /proc + --unshare-pid/ipc/uts + --new-session + --cap-drop ALL are actually permitted on this Linux host
  try {
    const probeNet = Bun.spawnSync(
      [found, '--ro-bind', '/', '/', '--proc', '/proc', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net', '--new-session', '--cap-drop', 'ALL', '--', 'true'],
      { stdout: 'ignore', stderr: 'ignore' },
    );
    if (probeNet.exitCode === 0) {
      cachedBwrapPath = found;
      cachedBwrapNetIsolated = true;
      return cachedBwrapPath;
    }
    const probe = Bun.spawnSync(
      [found, '--ro-bind', '/', '/', '--proc', '/proc', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--new-session', '--cap-drop', 'ALL', '--', 'true'],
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

export interface ContainmentCapabilities {
  readonly platform: NodeJS.Platform;
  readonly bubblewrapPath: string | null;
  readonly seatbeltPath: string | null;
  readonly landlockSupported: boolean;
  readonly available: boolean;
  readonly preferredBackend: SandboxBackend;
  readonly unavailableReason?: string | undefined;
}

export interface DetectContainmentCapabilitiesOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly readFile?: ((path: string) => string | null) | undefined;
  readonly fileExists?: ((path: string) => boolean) | undefined;
  readonly which?: ((bin: string) => string | null) | undefined;
  readonly kernelRelease?: string | undefined;
}

function readTextFileSafe(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function parseLinuxKernelMinor(rel: string): { readonly major: number; readonly minor: number } | null {
  const m = /^(\d+)\.(\d+)/.exec(rel.trim());
  if (!m?.[1] || !m[2]) return null;
  const major = Number.parseInt(m[1], 10);
  const minor = Number.parseInt(m[2], 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return null;
  return { major, minor };
}

/**
 * Inspect host OS containment capabilities (`bwrap`, macOS Seatbelt, Linux Landlock ABI)
 * safely without spawning any child processes.
 */
export function detectContainmentCapabilities(
  options?: DetectContainmentCapabilitiesOptions,
): ContainmentCapabilities {
  const platform = options?.platform ?? process.platform;
  const hasCustomProbes = Boolean(
    options?.platform !== undefined
    || options?.readFile !== undefined
    || options?.fileExists !== undefined
    || options?.which !== undefined
    || options?.kernelRelease !== undefined,
  );
  const readFile = options?.readFile ?? readTextFileSafe;
  const fileExists = options?.fileExists ?? existsSync;
  const which = options?.which ?? ((bin: string) => Bun.which(bin));

  let bubblewrapPath: string | null = null;
  let seatbeltPath: string | null = null;
  let landlockSupported = false;
  let landlockLauncherAvailable = false;
  let unavailableReason: string | undefined;

  if (platform === 'linux') {
    // Check Landlock via kernel LSM list first; fall back to /proc/self/status + kernel ABI >= 5.13
    const lsmList = readFile('/sys/kernel/security/lsm');
    if (lsmList !== null) {
      landlockSupported = lsmList
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .includes('landlock');
    } else {
      const procStatus = readFile('/proc/self/status');
      const ver = parseLinuxKernelMinor(options?.kernelRelease ?? release());
      landlockSupported =
        procStatus !== null
        && ver !== null
        && (ver.major > 5 || (ver.major === 5 && ver.minor >= 13));
    }

    if (!hasCustomProbes && cachedBwrapPath !== undefined) {
      bubblewrapPath = cachedBwrapPath;
      if (!bubblewrapPath) {
        unavailableReason = 'bwrap is missing or unprivileged user namespaces are unavailable on this Linux host';
      }
    } else {
      const found = which('bwrap');
      const usernsClone = readFile('/proc/sys/kernel/unprivileged_userns_clone')?.trim();
      const usernsDisabled = usernsClone === '0';
      if (usernsDisabled) {
        bubblewrapPath = null;
        unavailableReason = 'unprivileged user namespaces are disabled (/proc/sys/kernel/unprivileged_userns_clone=0)';
      } else if (found && fileExists(found)) {
        bubblewrapPath = found;
      } else {
        bubblewrapPath = null;
        unavailableReason = 'bwrap executable not found in PATH';
      }
    }

    if (!bubblewrapPath && landlockSupported) {
      if (!hasCustomProbes && cachedLandlockBackend !== undefined) {
        landlockLauncherAvailable = cachedLandlockBackend !== null;
      } else {
        const py3 = which('python3');
        landlockLauncherAvailable = Boolean(py3 && fileExists(py3));
      }
    }
  } else if (platform === 'darwin') {
    const sb = '/usr/bin/sandbox-exec';
    if (fileExists(sb)) {
      seatbeltPath = sb;
    } else {
      unavailableReason = '/usr/bin/sandbox-exec not found on macOS host';
    }
  } else {
    unavailableReason = `no OS containment backend (bwrap/seatbelt/landlock) is available on platform "${platform}"`;
  }

  const preferredBackend: SandboxBackend = bubblewrapPath
    ? 'bwrap'
    : seatbeltPath
      ? 'seatbelt'
      : landlockLauncherAvailable
        ? 'landlock'
        : 'none';
  const available = preferredBackend !== 'none';

  return {
    platform,
    bubblewrapPath,
    seatbeltPath,
    landlockSupported,
    available,
    preferredBackend,
    ...(!available && unavailableReason !== undefined ? { unavailableReason } : {}),
  };
}

/**
 * Return true when any OS containment backend (`bwrap`, macOS Seatbelt, or
 * Linux Landlock) is verified available on this host.
 */
export function hasOsContainmentBackend(): boolean {
  return Boolean(detectBubblewrapPath() || detectSeatbeltPath() || detectLandlockBackend());
}

/**
 * Return true when an OS containment backend capable of full network isolation
 * (`bwrap --unshare-net` or macOS Seatbelt `(deny network*)`) is available.
 * Linux Landlock ABI v4 restricts TCP bind/connect only (leaving UDP/DNS/QUIC
 * and abstract AF_UNIX sockets open) and therefore does NOT qualify.
 */
export function hasNetworkIsolationBackend(): boolean {
  return Boolean(
    detectBubblewrapNetworkIsolation()
    || detectSeatbeltPath() !== null,
  );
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
  '.config/git/config',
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

/**
 * Home subpaths that toolchains legitimately need read/exec access to (e.g. Cargo config,
 * `$HOME` toolchain & `$PATH` bin directories) but MUST be write-denied across Seatbelt,
 * bwrap, and Landlock so a command running with `cwd = $HOME` cannot plant persistent
 * host code-execution hooks (`rustc-wrapper`, `target.*.runner`, `~/.bun/bin/*`, `~/bin/*`, etc.).
 */
const SEATBELT_WRITE_ONLY_DENIED_HOME_ENTRIES: ReadonlyArray<{ readonly sub: string; readonly kind: 'file' | 'dir' }> = [
  { sub: '.cargo/config.toml', kind: 'file' },
  { sub: '.cargo/config', kind: 'file' },
  { sub: '.bun', kind: 'dir' },
  { sub: '.cargo/bin', kind: 'dir' },
  { sub: '.rustup', kind: 'dir' },
  { sub: '.nvm', kind: 'dir' },
  { sub: '.fnm', kind: 'dir' },
  { sub: '.volta', kind: 'dir' },
  { sub: '.asdf', kind: 'dir' },
  { sub: '.local/share/mise', kind: 'dir' },
  { sub: '.local/bin', kind: 'dir' },
  { sub: '.pyenv', kind: 'dir' },
  { sub: '.rbenv', kind: 'dir' },
  { sub: 'bin', kind: 'dir' },
];

const SEATBELT_WRITE_ONLY_DENIED_HOME_SUBPATHS: readonly string[] = SEATBELT_WRITE_ONLY_DENIED_HOME_ENTRIES.map((e) => e.sub);

function escapeSbplString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

const PROTECTED_COVER_ROOTS: ReadonlySet<string> = new Set([
  '/',
  '/dev',
  '/dev/null',
  '/dev/tty',
  '/dev/shm',
  '/proc',
  '/sys',
  '/run',
  '/var/run',
  '/tmp',
  '/private/tmp',
  '/var/tmp',
  '/private/var/tmp',
  '/boot',
  '/root',
  '/home',
  '/Users',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/System',
  '/Library',
  '/etc',
  '/private',
  '/private/etc',
  '/var',
  '/private/var',
]);

const PROTECTED_COVER_ROOTS_LOWER: ReadonlySet<string> = new Set(
  [...PROTECTED_COVER_ROOTS].map((p) => p.toLowerCase()),
);

function isProtectedCoverRoot(candidate: string, caseInsensitive = isCaseInsensitivePlatform()): boolean {
  const norm = normalizePathForCompare(candidate, caseInsensitive);
  return (caseInsensitive ? PROTECTED_COVER_ROOTS_LOWER : PROTECTED_COVER_ROOTS).has(norm);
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
  if (/^\/private\//i.test(pathStr)) {
    variants.add(pathStr.slice('/private'.length));
  } else if (/^\/(?:tmp|var|etc)(?:\/|$)/i.test(pathStr)) {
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
  { sub: 'git/config', kind: 'file' },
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
  for (const fileVar of ['AWS_SHARED_CREDENTIALS_FILE', 'AWS_CONFIG_FILE', 'NPM_CONFIG_USERCONFIG', 'HISTFILE', 'GIT_CONFIG_GLOBAL'] as const) {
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
 * Collect relocated execution-persistence config and executable toolchain paths (e.g.
 * `$CARGO_HOME/config.toml`, `$CARGO_HOME/config`, `$CARGO_HOME/bin`, `$RUSTUP_HOME`,
 * `$BUN_INSTALL`, `$GOBIN`, `$NVM_DIR`, `$VOLTA_HOME`, `$PYENV_ROOT`, `$RBENV_ROOT`)
 * that remain readable by toolchains but must be write-denied across Seatbelt, `bwrap`, and Landlock.
 */
function collectRelocatedWriteDeniedEnvPaths(
  homeDir: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): RelocatedSensitiveEntry[] {
  const realHome = homeDir ? resolveRealOrParent(homeDir) : '';
  const lexHome = homeDir ? resolve(homeDir) : '';
  const isHomeOrAncestor = (candidate: string): boolean => {
    for (const h of [lexHome, realHome]) {
      if (!h) continue;
      if (isPathAtOrInside(h, candidate)) return true;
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

  const cargoHome = resolveEnvTarget(env['CARGO_HOME']);
  if (cargoHome) {
    add(join(cargoHome, 'config.toml'), 'file');
    add(join(cargoHome, 'config'), 'file');
    add(join(cargoHome, 'bin'), 'dir');
  }
  for (const dirVar of [
    'RUSTUP_HOME',
    'BUN_INSTALL',
    'GOBIN',
    'NVM_DIR',
    'FNM_DIR',
    'VOLTA_HOME',
    'ASDF_DATA_DIR',
    'MISE_DATA_DIR',
    'PYENV_ROOT',
    'RBENV_ROOT',
  ] as const) {
    add(resolveEnvTarget(env[dirVar]), 'dir');
  }
  return [...map.entries()].map(([path, kind]) => ({ path, kind }));
}

/**
 * Build a strict `(deny default)` macOS Seatbelt SBPL allowlist profile that:
 * - denies reading `$HOME` broadly (only allowing explicit toolchain subpaths + `cwd`)
 * - restricts writes strictly to `cwd` (lexical + canonical `/private/*`), a dedicated
 *   private per-UID temp dir (`privateTmpDir` or auto-provisioned private subdir — never shared host `/tmp`), and `/dev/null`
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
  const realCwd = assertNotForbiddenSystemCwd(cwd, 'Seatbelt working directory', true);
  const lexicalCwd = resolve(cwd);
  const cwdVariants = [...new Set([...macPathVariants(lexicalCwd), ...macPathVariants(realCwd)])];
  const lexicalHome = homeDir ? resolve(homeDir) : '';
  const realHome = homeDir ? resolveRealOrParent(homeDir) : '';
  const homeRoots = [...new Set([lexicalHome, realHome].filter(Boolean))];
  const effectivePrivateTmpDir = privateTmpDir?.trim()
    ? privateTmpDir.trim()
    : ensurePrivateSafeTmpCwd('goodvibes-sandbox-tmp');
  const safePrivateTmpReal = assertNotForbiddenSystemCwd(effectivePrivateTmpDir, 'Seatbelt private temp directory', true);
  const tmpVariants = [...new Set([
    ...macPathVariants(resolve(effectivePrivateTmpDir)),
    ...macPathVariants(safePrivateTmpReal),
  ])];

  const productHomeTargets = [
    ...homeRoots.map((h) => join(h, '.goodvibes')),
    ...listGoodVibesProductHomes(homeDir),
  ];
  const relocatedEnvTargets = collectRelocatedSensitiveEnvPaths(realHome || homeDir).map((e) => e.path);
  const relocatedWriteDeniedTargets = collectRelocatedWriteDeniedEnvPaths(realHome || homeDir).map((e) => e.path);
  const nonProductDeniedTargets = [
    ...homeRoots.flatMap((h) => SEATBELT_DENIED_HOME_SUBPATHS.filter((s) => s !== '.goodvibes').map((s) => join(h, s))),
    ...relocatedEnvTargets,
  ];
  const writeOnlyDeniedTargets = [
    ...homeRoots.flatMap((h) => SEATBELT_WRITE_ONLY_DENIED_HOME_SUBPATHS.map((s) => join(h, s))),
    ...relocatedWriteDeniedTargets,
  ];
  const deniedHomeTargets = [
    ...productHomeTargets,
    ...nonProductDeniedTargets,
  ];
  // macOS APFS/HFS+ is case-insensitive by default; enforce case-insensitive path checks in Seatbelt.
  const isSystemRoAllowable = (candidate: string): boolean => {
    const norm = normalizePathForCompare(candidate, true);
    return (
      norm === '/opt'
      || norm.startsWith('/opt/')
      || norm === '/nix'
      || norm.startsWith('/nix/')
      || norm === '/applications'
      || norm.startsWith('/applications/')
    );
  };
  const isOtherUserHome = (candidate: string): boolean => {
    const norm = normalizePathForCompare(candidate, true);
    if (norm.startsWith('/home/') || norm.startsWith('/users/')) {
      return !realHome || !isPathAtOrInside(candidate, realHome, true);
    }
    return false;
  };
  const isForbiddenSystemTarget = (candidate: string, allowSystemRo: boolean): boolean => {
    const norm = normalizePathForCompare(candidate, true);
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
    return matchesForbiddenSystemPath(candidate, true);
  };
  const filterExtraBind = (rawPath: string, allowSystemRo: boolean): string[] => {
    const abs = resolve(rawPath);
    const real = resolveRealOrParent(rawPath);
    if (real === '/' || (realHome && isPathAtOrInside(realHome, real, true))) return [];
    if (isForbiddenSystemTarget(abs, allowSystemRo) || isForbiddenSystemTarget(real, allowSystemRo)) return [];
    const expandedDeniedTargets = (allowSystemRo ? deniedHomeTargets : [...deniedHomeTargets, ...writeOnlyDeniedTargets]).flatMap((d) => {
      const list = [d];
      try {
        const resolved = resolveRealOrParent(d);
        if (resolved !== d) list.push(resolved);
      } catch {
        // ignore
      }
      return list;
    });
    if (
      expandedDeniedTargets.some((d) =>
        isPathAtOrInside(real, d, true)
        || isPathAtOrInside(d, real, true)
        || isPathAtOrInside(abs, d, true)
        || isPathAtOrInside(d, abs, true),
      )
    ) {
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
        const real = resolveRealOrParent(rawPath);
        const isOwnRuntime = Boolean(ownExecPath && (isPathEqual(abs, ownExecPath, true) || isPathEqual(real, ownExecReal, true)));
        if (!isOwnRuntime && (isForbiddenSystemTarget(abs, true) || isForbiddenSystemTarget(real, true))) {
          return [];
        }
        if (
          expandedDeniedForFiles.some((d) =>
            isPathAtOrInside(abs, d, true)
            || isPathAtOrInside(d, abs, true)
            || isPathAtOrInside(real, d, true)
            || isPathAtOrInside(d, real, true),
          )
        ) {
          return [];
        }
        return [...macPathVariants(abs), ...macPathVariants(real)];
      }),
    ),
  ];

  const filterOwnExecDir = (rawDir: string): string[] => {
    const abs = resolve(rawDir);
    const real = resolveRealOrParent(rawDir);
    if (real === '/' || abs === '/') return [];
    if (
      expandedDeniedForFiles.some((d) =>
        isPathAtOrInside(abs, d, true)
        || isPathAtOrInside(d, abs, true)
        || isPathAtOrInside(real, d, true)
        || isPathAtOrInside(d, real, true),
      )
    ) {
      return [];
    }
    return [...new Set([...macPathVariants(abs), ...macPathVariants(real)])];
  };
  const ownExecDirVariants = ownExecPath
    ? [...new Set([...filterOwnExecDir(dirname(ownExecPath)), ...(ownExecReal ? filterOwnExecDir(dirname(ownExecReal)) : [])])]
    : [];

  const readAllowSubpaths = [
    ...new Set([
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
      '/var/select',
      '/private/var/select',
      '/private/preboot',
      '/Applications/Xcode.app',
      ...ownExecDirVariants,
      ...cwdVariants,
      ...tmpVariants,
      ...extraRoVariants,
      ...extraRwVariants,
    ]),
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
    homeVariants.some((hv) => isPathAtOrInside(hv, candidate, true));
  const isGoodVibesWorktree = isV4GoodVibesWorktreePathImpl(cwd, homeDir, process.env, true);

  const expandDenyTargets = (rawTargets: readonly string[]): string[] => {
    const out: string[] = [];
    for (const rawTarget of rawTargets) {
      const lexicalVariants = macPathVariants(rawTarget);
      let resolvedVariants: string[] = [];
      try {
        resolvedVariants = macPathVariants(resolveRealOrParent(rawTarget)).filter(
          (t) => !isProtectedCoverRoot(t, true) && !isHomeAncestor(t),
        );
      } catch {
        // Keep lexical variants only
      }
      for (const target of new Set([...lexicalVariants, ...resolvedVariants])) {
        if (isProtectedCoverRoot(target, true) || isHomeAncestor(target)) continue;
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
    '(deny file-read* (literal "/etc/sudoers") (literal "/private/etc/sudoers") (literal "/etc/sudoers.d") (subpath "/etc/sudoers.d") (literal "/private/etc/sudoers.d") (subpath "/private/etc/sudoers.d"))',
    '(deny file-read* (subpath "/var/root") (literal "/var/root") (subpath "/private/var/root") (literal "/private/var/root"))',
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
  const emittedWriteOnlyTargets = new Set<string>();
  for (const target of expandDenyTargets(writeOnlyDeniedTargets)) {
    if (emittedProductTargets.has(target) || emittedOtherTargets.has(target) || emittedWriteOnlyTargets.has(target)) continue;
    emittedWriteOnlyTargets.add(target);
    const escaped = escapeSbplString(target);
    otherDenyWriteRules.push(`(deny file-write* (subpath "${escaped}") (literal "${escaped}"))`);
  }

  const readAllowExpr = [
    '(literal "/")',
    ...readAllowSubpaths.map((p) => `(subpath "${escapeSbplString(p)}")`),
    ...extraRoFileLiterals.map((p) => `(literal "${escapeSbplString(p)}")`),
  ].join(' ');
  const writeAllowExpr = [
    ...cwdVariants.map((p) => `(subpath "${escapeSbplString(p)}")`),
    ...tmpVariants.map((p) => `(subpath "${escapeSbplString(p)}")`),
    ...extraRwVariants.map((p) => `(subpath "${escapeSbplString(p)}")`),
    '(literal "/dev/null")',
    '(literal "/dev/zero")',
    '(literal "/dev/dtracehelper")',
    '(literal "/dev/tty")',
  ].join(' ');
  const worktreeAllowExpr = cwdVariants.map((p) => `(subpath "${escapeSbplString(p)}")`).join(' ');
  const worktreeReadCarveOut = isGoodVibesWorktree ? [`(allow file-read* ${worktreeAllowExpr})`] : [];
  const worktreeWriteCarveOut = isGoodVibesWorktree ? [`(allow file-write* ${worktreeAllowExpr})`] : [];

  // Prevent parent-directory rename bypasses (e.g. `mv ~/.config ~/.config.moved` or `mv ~/Library ~/Library.moved`):
  // macOS Sandbox.kext checks `file-write-unlink` only on the renamed directory itself, not on denied descendants.
  // Deny `file-write-unlink` on every intermediate ancestor strictly inside any writable allow root leading to
  // any denied target (including resolved symlink/relocated targets and `/var`/`/private/var` aliases).
  const writableAllowRoots = [...new Set([...cwdVariants, ...tmpVariants, ...extraRwVariants])];
  const isStrictlyInsideWritableAllowRoot = (candidate: string): boolean =>
    writableAllowRoots.some((root) => isPathStrictlyInside(candidate, root, true));
  const ancestorUnlinkDenyRules: string[] = [];
  const emittedAncestorUnlinkTargets = new Set<string>();
  const allDeniedWriteTargets = [...emittedProductTargets, ...emittedOtherTargets, ...emittedWriteOnlyTargets];
  for (const deniedTarget of allDeniedWriteTargets) {
    if (!isStrictlyInsideWritableAllowRoot(deniedTarget)) continue;
    let cur = dirname(deniedTarget);
    while (cur && !isProtectedCoverRoot(cur, true) && isStrictlyInsideWritableAllowRoot(cur)) {
      for (const variant of macPathVariants(cur)) {
        if (isProtectedCoverRoot(variant, true) || emittedAncestorUnlinkTargets.has(variant)) continue;
        emittedAncestorUnlinkTargets.add(variant);
        ancestorUnlinkDenyRules.push(`(deny file-write-unlink (literal "${escapeSbplString(variant)}"))`);
      }
      const next = dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }

  const cwdIsAtOrAboveHome = homeVariants.length > 0 && cwdVariants.some((cv) =>
    homeVariants.some((hv) => isPathAtOrInside(hv, cv, true)),
  );
  const homeMaskReadDenyRules = !cwdIsAtOrAboveHome && homeVariants.length > 0
    ? homeVariants
      .filter((hv) => !isProtectedCoverRoot(hv, true))
      .map((hv) => `(deny file-read* (subpath "${escapeSbplString(hv)}"))`)
    : [];

  const machLookupAllowNames = [
    'com.apple.system.logger',
    'com.apple.system.notification_center',
    'com.apple.system.opendirectoryd.libinfo',
    'com.apple.system.DirectoryService.libinfo_v1',
    'com.apple.system.syslogd',
    'com.apple.bsd.dirhelper',
    'com.apple.diagnosticd',
    'com.apple.logd',
    'com.apple.cfprefsd.daemon',
    'com.apple.cfprefsd.agent',
    'com.apple.dyld.closured',
    'com.apple.trustd.agent',
    'com.apple.SecurityServer',
    'com.apple.CoreServices.coreservicesd',
    ...(!isolateNetwork
      ? [
          'com.apple.SystemConfiguration.configd',
          'com.apple.SystemConfiguration.DNSConfiguration',
          'com.apple.dnssd.service',
          'com.apple.mDNSResponder',
        ]
      : []),
  ];
  const machLookupExpr = machLookupAllowNames.map((n) => `(global-name "${n}")`).join(' ');

  return [
    '(version 1)',
    ';; Fail-closed Seatbelt profile: deny all operations unless explicitly allowlisted below.',
    ';; Apple SBPL evaluates last-matching-rule-wins; sensitive deny rules are emitted last.',
    '(deny default)',
    '(import "system.sb")',
    '(deny file-write*)',
    '(allow process-exec)',
    '(allow process-fork)',
    '(allow process-info* (target same-sandbox))',
    '(allow sysctl-read)',
    `(allow mach-lookup ${machLookupExpr})`,
    '(allow ipc-posix-shm*)',
    '(allow ipc-posix-sem*)',
    '(allow pseudo-tty)',
    '(allow system-fsctl)',
    '(allow system-sched)',
    '(allow signal (target same-sandbox))',
    '(allow file-ioctl)',
    '(allow file-map-executable)',
    '(allow user-preference-read)',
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
    ...ancestorUnlinkDenyRules,
    isolateNetwork ? '(deny network*)' : '(allow network*)',
  ].join('\n');
}

/**
 * Build a Linux Landlock confinement launcher argv invoking `SYS_landlock_create_ruleset`,
 * `SYS_landlock_add_rule`, `prctl(PR_SET_NO_NEW_PRIVS, 1)`, `SYS_landlock_restrict_self`,
 * and `os.execvp` via an isolated `python3 -I -c` wrapper.
 */
export function buildLandlockWrappedCommand(
  argv: readonly string[],
  options: {
    readonly python3Path: string;
    readonly abiVersion: number;
    readonly cwd: string;
    readonly isolateNetwork?: boolean | undefined;
    readonly privateTmpDir?: string | undefined;
    readonly extraRoBinds?: readonly string[] | undefined;
    readonly extraRwBinds?: readonly string[] | undefined;
    readonly homeDir?: string | undefined;
  },
): string[] {
  if (options.isolateNetwork) {
    throw new ContainmentUnavailableError(
      `Refused to run with isolateNetwork=true under Linux Landlock (ABI v${options.abiVersion}): Landlock restricts TCP bind/connect only and cannot block UDP/DNS/QUIC egress (requires bwrap --unshare-net or macOS Seatbelt).`,
    );
  }
  const realCwd = assertNotForbiddenSystemCwd(options.cwd, 'Landlock working directory');
  const rawHome = options.homeDir ?? (process.env['HOME']?.trim() || homedir());
  const realHome = rawHome ? resolveRealOrParent(rawHome) : '';
  const productHomes = listGoodVibesProductHomes(realHome);
  const relocatedEnvEntries = collectRelocatedSensitiveEnvPaths(realHome || rawHome);
  const relocatedWriteDeniedEntries = collectRelocatedWriteDeniedEnvPaths(realHome || rawHome);
  const isRealCwdGoodVibesWorktree = isV4GoodVibesWorktreePath(realCwd, realHome);
  const deniedTargets = [
    ...(realHome ? SEATBELT_DENIED_HOME_SUBPATHS.map((s) => join(realHome, s)) : []),
    ...productHomes,
    ...relocatedEnvEntries.map((e) => e.path),
  ];
  const writeOnlyDeniedTargets = [
    ...(realHome ? SEATBELT_WRITE_ONLY_DENIED_HOME_SUBPATHS.map((s) => join(realHome, s)) : []),
    ...relocatedWriteDeniedEntries.map((e) => e.path),
  ];
  const expandLandlockTargets = (targets: readonly string[]): string[] =>
    targets.flatMap((d) => {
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
  const expandedDenied = expandLandlockTargets(deniedTargets);
  const expandedWriteDenied = [...expandedDenied, ...expandLandlockTargets(writeOnlyDeniedTargets)];
  if (
    !isRealCwdGoodVibesWorktree
    && expandedDenied.some((d) => !escapesRelative(relative(d, realCwd)))
  ) {
    throw new Error(`Refused to sandbox command with working directory inside sensitive path (${realCwd}).`);
  }

  const overlapsDenied = (candidate: string): boolean =>
    expandedDenied.some((d) => !escapesRelative(relative(d, candidate)) || !escapesRelative(relative(candidate, d)));
  const overlapsWriteDenied = (candidate: string): boolean =>
    expandedWriteDenied.some((d) => !escapesRelative(relative(d, candidate)) || !escapesRelative(relative(candidate, d)));

  const isSafeLandlockExtra = (candidate: string, isWritable: boolean): boolean => {
    const norm = candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate;
    if (
      norm === '/'
      || norm === '/tmp'
      || norm === '/private/tmp'
      || norm === '/var/tmp'
      || norm.startsWith('/var/tmp/')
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
    if (isWritable ? overlapsWriteDenied(norm) : overlapsDenied(norm)) return false;
    if (isWritable && (norm === '/opt' || norm.startsWith('/opt/') || norm === '/nix' || norm.startsWith('/nix/'))) {
      return false;
    }
    return true;
  };

  const roSet = new Set<string>();
  const addRoIfExists = (p: string): void => {
    if (p && existsSync(p)) roSet.add(p);
  };
  // NEVER grant `/proc` root under Landlock (host PID namespace would expose `/proc/<daemon-pid>/environ`)
  // and NEVER grant `/dev` root (Landlock traverses mountpoints, which would grant read/list access to
  // `/dev/shm`, `/dev/mqueue`, and `/dev/pts`). Grant only `/proc/self` (which also backs `/dev/fd` and
  // `/dev/stdin`/`stdout`/`stderr` symlinks) plus explicit safe character device nodes.
  for (const sysRo of [
    '/usr',
    '/lib',
    '/lib64',
    '/bin',
    '/sbin',
    '/etc',
    '/proc/self',
    '/dev/null',
    '/dev/zero',
    '/dev/full',
    '/dev/random',
    '/dev/urandom',
    '/dev/tty',
    '/opt',
    '/nix/store',
  ]) {
    addRoIfExists(sysRo);
  }
  if (!options.isolateNetwork && existsSync('/etc/resolv.conf')) {
    try {
      const resolvSt = lstatSync('/etc/resolv.conf');
      if (resolvSt.isSymbolicLink()) {
        const realResolv = resolveRealOrParent('/etc/resolv.conf');
        if (realResolv.startsWith('/run/') && existsSync(realResolv)) {
          roSet.add(realResolv);
        }
      }
    } catch {
      // Best-effort resolv.conf target allow
    }
  }

  const effectiveArgv = [...argv];
  if (effectiveArgv[0] === 'bun' && process.execPath && existsSync(process.execPath)) {
    effectiveArgv[0] = resolveRealOrParent(process.execPath);
  }
  const effectiveBin = effectiveArgv[0];
  if (effectiveBin) {
    const resolvedBin = isAbsolute(effectiveBin) ? effectiveBin : Bun.which(effectiveBin);
    if (resolvedBin && existsSync(resolvedBin)) {
      const realBin = resolveRealOrParent(resolvedBin);
      for (const candidateBin of new Set([resolvedBin, realBin])) {
        if (!overlapsDenied(candidateBin)) {
          roSet.add(candidateBin);
        }
        const parentDir = dirname(candidateBin);
        if (isSafeLandlockExtra(parentDir, false)) {
          roSet.add(parentDir);
        }
      }
      if (realHome) {
        const SAFE_HOME_TOOL_MGR_PREFIXES = ['.local/share/mise', '.asdf', '.nvm', '.fnm', '.volta', '.bun', '.cargo/bin', '.rustup'];
        for (const p of [resolvedBin, realBin]) {
          for (const relMgr of SAFE_HOME_TOOL_MGR_PREFIXES) {
            const mgrPath = join(realHome, relMgr);
            if ((p === mgrPath || p.startsWith(`${mgrPath}/`)) && existsSync(mgrPath) && !overlapsDenied(mgrPath)) {
              roSet.add(mgrPath);
            }
          }
        }
      }
    }
  }
  for (const rawRo of options.extraRoBinds ?? []) {
    if (!rawRo || !existsSync(rawRo)) continue;
    const absRo = resolve(rawRo);
    const realRo = resolveRealOrParent(rawRo);
    if (isSafeLandlockExtra(absRo, false) && isSafeLandlockExtra(realRo, false)) {
      roSet.add(realRo);
    }
  }
  // Keep existing write-only-denied toolchain/config paths readable in Landlock while strictly excluded from rwSet
  // and refusing forbidden system roots (`/proc`, `/sys`, `/run`, `/dev/shm`, `/tmp`, `/var/tmp`, foreign homes).
  for (const roToolchain of writeOnlyDeniedTargets) {
    if (!existsSync(roToolchain)) continue;
    try {
      const realRoToolchain = resolveRealOrParent(roToolchain);
      if (isSafeLandlockExtra(roToolchain, false) && isSafeLandlockExtra(realRoToolchain, false)) {
        roSet.add(realRoToolchain);
      }
    } catch {
      // Ignore unreadable/cyclic symlink targets
    }
  }

  const rwSet = new Set<string>();
  const deniedInsideCwd = !isRealCwdGoodVibesWorktree
    && expandedWriteDenied.some((d) => {
      const rel = relative(realCwd, d);
      return rel !== '' && !escapesRelative(rel);
    });
  if (deniedInsideCwd) {
    // Landlock is strictly allowlist-only: if cwd is an ancestor of ~/.goodvibes or sensitive dotfiles
    // (such as $HOME), grant RW only to immediate non-sensitive children strictly inside `realCwd`.
    let entries: string[] = [];
    try {
      entries = readdirSync(realCwd);
    } catch {
      // Fail closed if directory cannot be enumerated
    }
    for (const entry of entries) {
      const child = join(realCwd, entry);
      let childReal: string;
      try {
        childReal = resolveRealOrParent(child);
      } catch {
        // Skip cyclic (ELOOP) or unreadable (EACCES) symlinks without aborting remaining children
        continue;
      }
      const relToCwd = relative(realCwd, childReal);
      if (!relToCwd || escapesRelative(relToCwd)) {
        // Never grant RW to symlink targets outside `realCwd` or pointing back to `realCwd` itself
        continue;
      }
      if (!overlapsWriteDenied(child) && !overlapsWriteDenied(childReal)) {
        rwSet.add(childReal);
      }
    }
  } else {
    rwSet.add(realCwd);
  }
  const effectiveTmp = options.privateTmpDir?.trim()
    ? options.privateTmpDir.trim()
    : ensurePrivateSafeTmpCwd('goodvibes-sandbox-tmp');
  const tmpTarget = assertNotForbiddenSystemCwd(effectiveTmp, 'Landlock private temp directory');
  if (existsSync(tmpTarget) && !overlapsDenied(tmpTarget)) {
    rwSet.add(tmpTarget);
  }
  if (existsSync('/dev/null')) rwSet.add('/dev/null');
  if (existsSync('/dev/tty')) rwSet.add('/dev/tty');
  for (const rawRw of options.extraRwBinds ?? []) {
    if (!rawRw || !existsSync(rawRw)) continue;
    const absRw = resolve(rawRw);
    const realRw = resolveRealOrParent(rawRw);
    if (isSafeLandlockExtra(absRw, true) && isSafeLandlockExtra(realRw, true)) {
      rwSet.add(realRw);
    }
  }

  const configJson = JSON.stringify({
    ro: [...roSet],
    rw: [...rwSet],
    abi: options.abiVersion,
    tmpdir: tmpTarget,
  });
  return [options.python3Path, '-I', '-c', LANDLOCK_PYTHON_LAUNCHER, configJson, '--', ...effectiveArgv];
}

/**
 * Wrap an argv array with the available OS containment backend (Linux `bwrap`,
 * macOS Seatbelt `sandbox-exec`, or Linux Landlock fallback). Shared by `runContained`
 * and long-running background commands.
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
): {
  readonly cmd: string[];
  readonly sandboxedWithBwrap: boolean;
  readonly sandboxBackend: SandboxBackend;
  readonly containmentStatus: 'active' | 'unavailable' | 'host';
  readonly containmentWarning?: string | undefined;
} {
  const needsBoundary = options.boundary === 'required' || options.isolateNetwork === true;
  const wantSandbox = Boolean(options.useBubblewrap || needsBoundary);
  if (wantSandbox) {
    assertNotForbiddenSystemCwd(options.cwd, 'sandbox working directory');
  }
  const bwrap = wantSandbox ? detectBubblewrapPath() : null;
  const seatbelt = !bwrap && wantSandbox ? detectSeatbeltPath() : null;
  const landlock = !bwrap && !seatbelt && wantSandbox ? detectLandlockBackend() : null;
  if (needsBoundary && !bwrap && !seatbelt && !landlock) {
    throw new ContainmentUnavailableError(
      options.isolateNetwork
        ? 'Refused to run with isolateNetwork=true without full OS network isolation (requires bwrap --unshare-net or macOS Seatbelt).'
        : 'Refused to run with boundary="required" because no OS sandbox backend (bwrap, seatbelt, or Landlock) is available.',
    );
  }
  if (options.isolateNetwork && bwrap && !detectBubblewrapNetworkIsolation()) {
    throw new ContainmentUnavailableError(
      'Refused to run with isolateNetwork=true because bwrap on this host does not support --unshare-net.',
    );
  }
  if (options.isolateNetwork && !bwrap && !seatbelt && landlock) {
    throw new ContainmentUnavailableError(
      `Refused to run with isolateNetwork=true because bwrap --unshare-net is unavailable and Linux Landlock (ABI v${landlock.abiVersion}) cannot block UDP/DNS/QUIC egress.`,
    );
  }
  if (bwrap || seatbelt || landlock) {
    const realCwd = assertNotForbiddenSystemCwd(options.cwd, 'sandbox working directory');
    const rawHome = process.env['HOME']?.trim() || homedir();
    const realHome = rawHome ? resolveRealOrParent(rawHome) : '';
    const productHomes = listGoodVibesProductHomes(realHome);
    const relocatedEnvEntries = collectRelocatedSensitiveEnvPaths(realHome || rawHome);
    const relocatedWriteDeniedEntries = collectRelocatedWriteDeniedEnvPaths(realHome || rawHome);
    const isRealCwdGoodVibesWorktree = isV4GoodVibesWorktreePath(realCwd, realHome);
    const deniedHomeTargets = [
      ...(realHome ? SEATBELT_DENIED_HOME_SUBPATHS.map((s) => join(realHome, s)) : []),
      ...productHomes,
      ...relocatedEnvEntries.map((e) => e.path),
    ];
    const writeOnlyDeniedTargets = [
      ...(realHome ? SEATBELT_WRITE_ONLY_DENIED_HOME_SUBPATHS.map((s) => join(realHome, s)) : []),
      ...relocatedWriteDeniedEntries.map((e) => e.path),
    ];
    const expandBwrapTargets = (targets: readonly string[]): string[] =>
      targets.flatMap((d) => {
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
    const expandedDeniedTargets = expandBwrapTargets(deniedHomeTargets);
    const expandedWriteDeniedTargets = [...expandedDeniedTargets, ...expandBwrapTargets(writeOnlyDeniedTargets)];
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
        const blockedTargets = isWritable ? expandedWriteDeniedTargets : expandedDeniedTargets;
        if (blockedTargets.some((d) => !escapesRelative(relative(d, norm)) || !escapesRelative(relative(norm, d)))) {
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
        const realRo = resolveRealOrParent(rawRo);
        if (seenRoBinds.has(realRo) || !isSafeExtraBind(absRo, false) || !isSafeExtraBind(realRo, false)) continue;
        seenRoBinds.add(realRo);
        addedRoBinds.push(realRo);
      }
      for (const rawRw of options.extraRwBinds ?? []) {
        if (!rawRw || !existsSync(rawRw)) continue;
        const absRw = resolve(rawRw);
        const realRw = resolveRealOrParent(rawRw);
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
        '.local/share/keyrings',
        'Library/LaunchAgents',
      ]);
      const ALWAYS_COVER_HOME_FILES = new Set([
        '.bashrc', '.zshrc', '.profile', '.bash_profile', '.zprofile',
        '.zshenv', '.zlogin', '.zlogout', '.bash_login', '.bash_logout', '.bash_aliases',
        '.envrc', '.direnvrc',
        '.gitconfig', '.npmrc', '.netrc', '.git-credentials', '.pypirc',
        '.yarnrc', '.yarnrc.yml',
        '.gem/credentials',
        '.cargo/credentials', '.cargo/credentials.toml',
        '.config/git/config', '.config/git/credentials', '.config/hub',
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
      const addCover = (targetPath: string, isDir: boolean, roBindSource?: string): void => {
        if (isProtectedCoverRoot(targetPath) || targetPath === realCwd) return;
        if (seenCovers.has(targetPath)) return;
        seenCovers.add(targetPath);
        if (roBindSource !== undefined) sensitiveCovers.push('--ro-bind', roBindSource, targetPath);
        else if (isDir) sensitiveCovers.push('--tmpfs', targetPath);
        else sensitiveCovers.push('--ro-bind', '/dev/null', targetPath);
      };

      const isRealTargetProtectedOrHomeAncestor = (candidate: string): boolean =>
        isProtectedCoverRoot(candidate)
        || (realHome !== '' && (candidate === realHome || !escapesRelative(relative(candidate, realHome))));

      // Unified sensitive entry list: $HOME subpaths + relocated env-var credential/state paths + GoodVibes product homes.
      // Expand each spec with its symlink-resolved target (via `resolveRealOrParent`) so credentials/dotfiles
      // symlinked into `cwd` or extra binds (e.g. `~/.bashrc -> ~/dotfiles/bashrc`, `~/.ssh -> ~/dotfiles/ssh`,
      // `~/.config -> ~/dotfiles/config`, `KUBECONFIG=~/link -> ~/project/kube.yaml`) are covered and their
      // parent directories are overlaid even when the lexical path lies outside `hostBoundRoots`.
      interface BwrapSensitiveSpec {
        readonly target: string;
        readonly alwaysCoverDir: boolean;
        readonly alwaysCoverFile: boolean;
        /** When true (e.g. ~/.cargo/config.toml), existing files are bound read-only instead of hidden with /dev/null. */
        readonly readOnlyCover?: boolean | undefined;
      }
      const sensitiveSpecMap = new Map<string, BwrapSensitiveSpec>();
      const upsertSpec = (entry: BwrapSensitiveSpec): void => {
        const prev = sensitiveSpecMap.get(entry.target);
        if (!prev) {
          sensitiveSpecMap.set(entry.target, entry);
        } else {
          // A full read+write deny always dominates a read-only cover on the same path.
          const readOnlyCover = Boolean(prev.readOnlyCover && entry.readOnlyCover);
          sensitiveSpecMap.set(entry.target, {
            target: entry.target,
            alwaysCoverDir: prev.alwaysCoverDir || entry.alwaysCoverDir,
            alwaysCoverFile: prev.alwaysCoverFile || entry.alwaysCoverFile,
            ...(readOnlyCover ? { readOnlyCover: true } : {}),
          });
        }
      };
      const addSpec = (spec: BwrapSensitiveSpec): void => {
        upsertSpec(spec);
        try {
          const resolved = resolveRealOrParent(spec.target);
          if (resolved !== spec.target && !isRealTargetProtectedOrHomeAncestor(resolved)) {
            const origSt = pathEntryLstat(spec.target);
            const resolvedSt = pathEntryLstat(resolved);
            const danglingSymlink = Boolean(origSt?.isSymbolicLink() && !resolvedSt);
            upsertSpec({
              target: resolved,
              alwaysCoverDir: spec.alwaysCoverDir,
              alwaysCoverFile: spec.alwaysCoverFile || (danglingSymlink && !spec.alwaysCoverDir),
              ...(spec.readOnlyCover ? { readOnlyCover: true } : {}),
            });
          }
        } catch {
          // Ignore cyclic/unreadable symlink target during sensitive spec expansion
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
        for (const entry of SEATBELT_WRITE_ONLY_DENIED_HOME_ENTRIES) {
          addSpec({
            target: join(realHome, entry.sub),
            alwaysCoverDir: entry.kind === 'dir',
            alwaysCoverFile: entry.kind === 'file',
            readOnlyCover: true,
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
      for (const envEntry of relocatedWriteDeniedEntries) {
        addSpec({
          target: envEntry.path,
          alwaysCoverDir: envEntry.kind === 'dir',
          alwaysCoverFile: envEntry.kind === 'file',
          readOnlyCover: true,
        });
      }
      for (const prodHome of productHomes) {
        addSpec({
          target: prodHome,
          alwaysCoverDir: true,
          alwaysCoverFile: false,
        });
      }
      // Sort shallower targets first so deeper full-deny covers always mount on top of shallower read-only covers.
      const sensitiveSpecs = [...sensitiveSpecMap.values()].sort(
        (a, b) => a.target.split('/').length - b.target.split('/').length || a.target.localeCompare(b.target),
      );
      const sensitiveTargetSet = new Set(sensitiveSpecs.map((s) => s.target));

      // Linux VFS/bwrap hardening:
      // 1. VFS `rename()` allows renaming a parent directory containing submounts unless the parent
      //    itself is a mountpoint (returns `EBUSY`). Every intermediate ancestor directory strictly
      //    inside `writableBoundRoots` leading to ANY multi-segment sensitive cover or symlinked
      //    dotfile target MUST be overlaid as a `--tmpfs` mountpoint (binding only its non-sensitive
      //    children), preventing `mv ~/.config ~/.config.moved && mkdir -p ~/.config/autostart` and
      //    `mv ~/dotfiles ~/dotfiles.moved` escapes!
      // 2. When a sensitive target (or an intermediate ancestor) does NOT exist on host or is a
      //    symlink, its parent directory (even if it is a `writableBoundRoot` such as `$HOME`) is
      //    also overlaid with `--tmpfs` so `bwrap` neither fails on symlink mount destinations nor
      //    creates and leaves behind empty mountpoint files/directories on host `$HOME`.
      // 3. Never overlay a sensitive directory itself (e.g. `~/.goodvibes`, `~/.ssh`) with host children.
      const isAtOrInsideAnyRoot = (targetPath: string, roots: readonly string[]): boolean =>
        roots.some((root) => isPathAtOrInside(targetPath, root));

      // Identify non-symlink sensitive directory targets so we never overlay a sensitive directory with host children.
      const sensitiveDirCoverSet = new Set<string>();
      for (const spec of sensitiveSpecs) {
        if (!isStrictlyInsideAnyRoot(spec.target, writableBoundRoots)) continue;
        const st = pathEntryLstat(spec.target);
        if ((st && st.isDirectory()) || (!st && spec.alwaysCoverDir)) {
          sensitiveDirCoverSet.add(spec.target);
        }
      }
      const isInsideSensitiveDirCover = (candidate: string): boolean => {
        for (const dirTarget of sensitiveDirCoverSet) {
          if (isPathAtOrInside(candidate, dirTarget)) return true;
        }
        return false;
      };

      const overlayDirs = new Map<string, string | null>();
      const coveredSensitiveTargets = new Set<string>(sensitiveTargetSet);
      const isSensitivePathOrTarget = (candidate: string): boolean => {
        if (coveredSensitiveTargets.has(candidate)) return true;
        return sensitiveSpecs.some((s) => isPathAtOrInside(candidate, s.target));
      };
      const isForbiddenOverlaySourceDir = (realDir: string, lexicalCandidate: string): boolean => {
        const norm = realDir.length > 1 ? realDir.replace(/\/+$/, '') : realDir;
        if (isProtectedCoverRoot(norm) || matchesForbiddenSystemPath(norm)) return true;
        if (
          norm === '/var/tmp'
          || norm.startsWith('/var/tmp/')
          || norm === '/private/var/tmp'
          || norm.startsWith('/private/var/tmp/')
          || norm === '/dev/shm'
          || norm.startsWith('/dev/shm/')
        ) {
          return true;
        }
        if (norm.startsWith('/home/') || norm.startsWith('/Users/')) {
          if (!realHome || !isPathAtOrInside(norm, realHome)) return true;
        }
        if (!isAtOrInsideAnyRoot(norm, writableBoundRoots)) return true;
        if (!isPathEqual(norm, lexicalCandidate) && isPathAtOrInside(lexicalCandidate, norm)) return true;
        if (isInsideSensitiveDirCover(norm) || isSensitivePathOrTarget(norm)) return true;
        return false;
      };
      const resolveOverlaySourceDir = (candidate: string): string | null => {
        try {
          const realDir = resolveRealOrParent(candidate);
          const dirSt = statSync(realDir);
          if (!dirSt.isDirectory() || isForbiddenOverlaySourceDir(realDir, candidate)) return null;
          return realDir;
        } catch {
          return null;
        }
      };

      const registerOverlayAncestorsForTarget = (targetPath: string, targetSt: ReturnType<typeof pathEntryLstat>): void => {
        if (!isStrictlyInsideAnyRoot(targetPath, writableBoundRoots)) return;
        // If a non-symlink ancestor is already a sensitive directory cover (e.g. ~/.goodvibes covers ~/.goodvibes/v4),
        // that entire subtree is already hidden under an empty --tmpfs; do not overlay inside it.
        const parentOfTarget = dirname(targetPath);
        if (isInsideSensitiveDirCover(parentOfTarget)) return;

        // Check whether any intermediate ancestor on host is a regular non-dir file (cannot hold children).
        const ancestors: string[] = [];
        let cur = parentOfTarget;
        while (isStrictlyInsideAnyRoot(cur, writableBoundRoots) && !isProtectedCoverRoot(cur)) {
          if (isInsideSensitiveDirCover(cur)) {
            return;
          }
          const curSt = pathEntryLstat(cur);
          if (curSt && !curSt.isDirectory() && !curSt.isSymbolicLink()) {
            return;
          }
          ancestors.push(cur);
          const next = dirname(cur);
          if (next === cur) break;
          cur = next;
        }

        let hasMissingOrSymlinkInChain = !targetSt || targetSt.isSymbolicLink();
        let highestSymlink: string | null = null;
        for (const anc of ancestors) {
          const ancSt = pathEntryLstat(anc);
          if (!ancSt || ancSt.isSymbolicLink()) {
            hasMissingOrSymlinkInChain = true;
            if (ancSt?.isSymbolicLink()) highestSymlink = anc;
          }
          // Every intermediate ancestor strictly inside writableBoundRoots becomes a --tmpfs mountpoint
          // so Linux VFS blocks `mv <ancestor> <ancestor>.moved` with EBUSY!
          if (!overlayDirs.has(anc)) {
            overlayDirs.set(anc, !ancSt ? null : resolveOverlaySourceDir(anc));
          }
        }

        if (highestSymlink !== null) {
          const realParentOfChain = dirname(highestSymlink);
          if (
            !isProtectedCoverRoot(realParentOfChain)
            && !isInsideSensitiveDirCover(realParentOfChain)
            && isAtOrInsideAnyRoot(realParentOfChain, writableBoundRoots)
            && !overlayDirs.has(realParentOfChain)
          ) {
            overlayDirs.set(realParentOfChain, resolveOverlaySourceDir(realParentOfChain));
          }
        }

        // If the target or any intermediate ancestor is absent on host or a symlink, overlay the
        // enclosing parent directory (including the writable root such as `$HOME`) so `bwrap`
        // mounts onto tmpfs and NEVER leaves empty host mountpoint dirs/files behind!
        if (hasMissingOrSymlinkInChain) {
          const topParent = ancestors.length > 0 ? dirname(ancestors[ancestors.length - 1]!) : parentOfTarget;
          if (
            !isProtectedCoverRoot(topParent)
            && !isInsideSensitiveDirCover(topParent)
            && isAtOrInsideAnyRoot(topParent, writableBoundRoots)
            && !overlayDirs.has(topParent)
          ) {
            overlayDirs.set(topParent, resolveOverlaySourceDir(topParent));
          }
        }
      };

      for (const spec of sensitiveSpecs) {
        if (!isStrictlyInsideAnyRoot(spec.target, writableBoundRoots)) continue;
        const st = pathEntryLstat(spec.target);
        const needsCover = st !== null || spec.alwaysCoverDir || spec.alwaysCoverFile;
        if (!needsCover) continue;

        registerOverlayAncestorsForTarget(spec.target, st);

        // Also register overlay ancestors for symlink-resolved targets inside writableBoundRoots
        // (e.g. `~/.bashrc -> ~/dotfiles/bashrc` overlays `~/dotfiles` so `mv ~/dotfiles ...` returns EBUSY!).
        try {
          const realTarget = resolveRealOrParent(spec.target);
          if (
            realTarget !== spec.target
            && !isRealTargetProtectedOrHomeAncestor(realTarget)
            && isStrictlyInsideAnyRoot(realTarget, writableBoundRoots)
          ) {
            coveredSensitiveTargets.add(realTarget);
            const realSt = pathEntryLstat(realTarget);
            registerOverlayAncestorsForTarget(realTarget, realSt);
          }
        } catch {
          // Ignore cyclic/unreadable symlink target during overlay discovery
        }
      }
      const sortedParentOverlays = [...overlayDirs.keys()].sort(
        (a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b),
      );
      const isDirectChildOfOverlay = (targetPath: string): boolean => overlayDirs.has(dirname(targetPath));
      const isInsideAnyOverlay = (targetPath: string): boolean =>
        sortedParentOverlays.some((overlayDir) => isPathStrictlyInside(targetPath, overlayDir));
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
      const overlayMounts: string[] = [];
      for (const overlayDir of sortedParentOverlays) {
        overlayMounts.push('--tmpfs', overlayDir);
        const sourceDir = overlayDirs.get(overlayDir) ?? null;
        if (!sourceDir) continue;
        // Re-validate sourceDir against the finalized sensitive target set (including symlink-resolved targets).
        if (isForbiddenOverlaySourceDir(sourceDir, overlayDir)) continue;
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
          if (isSensitivePathOrTarget(childMountPath) || isSensitivePathOrTarget(childHostPath)) continue;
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
        const { target, alwaysCoverDir, alwaysCoverFile, readOnlyCover } = spec;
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
            const roSrc = readOnlyCover && (st.isFile() || st.isDirectory()) ? target : undefined;
            if (!hasUncoveredSymlinkAncestor(target)) {
              addCover(target, st.isDirectory(), roSrc);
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
              addCover(realTarget, st.isDirectory(), readOnlyCover && (st.isFile() || st.isDirectory()) ? realTarget : undefined);
            }
          } else if (st.isSymbolicLink()) {
            // If parent directory was overlaid with `--tmpfs`, cover the symlink path itself on tmpfs so
            // neither writes nor `rm -f <dotfile> && echo evil > <dotfile>` can succeed or persist!
            let coverDirOnOverlay = alwaysCoverDir;
            let overlayRoSrc: string | undefined;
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
                if (readOnlyCover && (targetStat.isFile() || targetStat.isDirectory())) {
                  overlayRoSrc = realTarget;
                }
                const realLstat = pathEntryLstat(realTarget);
                if (
                  (targetStat.isDirectory() || targetStat.isFile())
                  && (realInsideBound || realInRoSystem)
                  && (!realLstat?.isSymbolicLink() || isInsideAnyOverlay(realTarget))
                ) {
                  addCover(realTarget, targetStat.isDirectory(), readOnlyCover && (targetStat.isFile() || targetStat.isDirectory()) ? realTarget : undefined);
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
              addCover(target, coverDirOnOverlay, overlayRoSrc);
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
          '--cap-drop', 'ALL',
          ...(options.isolateNetwork ? ['--unshare-net'] : []),
          '--',
          ...effectiveArgv,
        ],
        sandboxedWithBwrap: true,
        sandboxBackend: 'bwrap',
        containmentStatus: 'active',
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
      const effectivePrivateTmpDir = options.privateTmpDir?.trim()
        ? options.privateTmpDir.trim()
        : ensurePrivateSafeTmpCwd('goodvibes-sandbox-tmp');
      return {
        cmd: [
          seatbelt,
          '-p',
          buildSeatbeltProfile(realCwd, Boolean(options.isolateNetwork), rawHome, effectivePrivateTmpDir, {
            extraRoBinds: options.extraRoBinds,
            extraRwBinds: options.extraRwBinds,
            extraRoFiles: seatbeltRoFiles,
          }),
          '--',
          ...argv,
        ],
        sandboxedWithBwrap: false,
        sandboxBackend: 'seatbelt',
        containmentStatus: 'active',
      };
    }
    if (landlock) {
      const effectivePrivateTmpDir = options.privateTmpDir?.trim()
        ? options.privateTmpDir.trim()
        : ensurePrivateSafeTmpCwd('goodvibes-sandbox-tmp');
      return {
        cmd: buildLandlockWrappedCommand(argv, {
          python3Path: landlock.python3Path,
          abiVersion: landlock.abiVersion,
          cwd: realCwd,
          isolateNetwork: options.isolateNetwork,
          privateTmpDir: effectivePrivateTmpDir,
          extraRoBinds: options.extraRoBinds,
          extraRwBinds: options.extraRwBinds,
          homeDir: rawHome,
        }),
        sandboxedWithBwrap: false,
        sandboxBackend: 'landlock',
        containmentStatus: 'active',
      };
    }
  }
  if (wantSandbox) {
    const caps = detectContainmentCapabilities();
    const detail = caps.unavailableReason ? ` (${caps.unavailableReason})` : '';
    return {
      cmd: [...argv],
      sandboxedWithBwrap: false,
      sandboxBackend: 'none',
      containmentStatus: 'unavailable',
      containmentWarning: `OS containment was requested but is unavailable on ${caps.platform}${detail}; running on host with sanitized environment.`,
    };
  }
  return { cmd: [...argv], sandboxedWithBwrap: false, sandboxBackend: 'none', containmentStatus: 'host' };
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
    ? assertWithinWorkspace(assertSafeWorkspaceDir(options.workspaceRoot, 'workspace root'), options.cwd)
    : assertSafeWorkspaceDir(options.cwd, 'command working directory');
  const maxBytes = options.maxOutputBytes ?? 256 * 1024;
  const startedAt = Date.now();

  const wantsSandbox = Boolean(options.useBubblewrap || options.boundary === 'required' || options.isolateNetwork);
  const needsPrivateTmp =
    wantsSandbox
    && (
      (process.platform === 'darwin' && detectSeatbeltPath() !== null)
      || (process.platform === 'linux' && detectBubblewrapPath() === null && detectLandlockBackend() !== null)
    );
  const privateTmpDir = needsPrivateTmp ? mkdtempSync(join(tmpdir(), 'gv-sb-')) : undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  try {
    const privateTmpOverrides = privateTmpDir
      ? { TMPDIR: privateTmpDir, TEMP: privateTmpDir, TMP: privateTmpDir }
      : undefined;
    const env = options.replaceEnv
      ? stripDynamicLinkerEnv(
          privateTmpOverrides ? { ...(options.env ?? {}), ...privateTmpOverrides } : (options.env ?? {}),
          options.allowDangerousEnvKeys,
        )
      : buildSanitizedEnv(
          process.env,
          privateTmpOverrides ? { ...options.env, ...privateTmpOverrides } : options.env,
          options.allowSecretEnvKeys,
          options.allowDangerousEnvKeys,
        );

    const { cmd, sandboxedWithBwrap, sandboxBackend, containmentStatus, containmentWarning } = wrapContainedCommand(argv, {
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

    let procExited = false;
    const procExitedPromise = proc.exited.finally(() => {
      procExited = true;
    });

    const readerKillController = new AbortController();
    const signalTree = (sig: NodeJS.Signals): void => {
      if (procExited || proc.exitCode !== null || proc.signalCode !== null) return;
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
      procExitedPromise,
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
      containmentStatus,
      ...(containmentWarning !== undefined ? { containmentWarning } : {}),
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
  /** Ambient secret env keys explicitly permitted through `buildSanitizedEnv` (default: none). */
  readonly allowSecretEnvKeys?: readonly string[] | undefined;
  /** Explicit dangerous-env allowlist honored ONLY when `options.env` is supplied (never from ambient `process.env`). */
  readonly allowDangerousEnvKeys?: readonly string[] | undefined;
  readonly stdin?: 'pipe' | 'ignore' | undefined;
  readonly stdout?: 'pipe' | 'ignore' | undefined;
  readonly stderr?: 'pipe' | 'ignore' | undefined;
  /** `'contain'` (default) wraps with OS `bwrap`/Seatbelt via `wrapContainedCommand`; `'host'` runs directly with sanitized env. */
  readonly sandboxPolicy?: SpawnSandboxPolicy | undefined;
  readonly boundary?: 'host-allowed' | 'required' | undefined;
  readonly isolateNetwork?: boolean | undefined;
  readonly extraRoBinds?: readonly string[] | undefined;
  readonly extraRwBinds?: readonly string[] | undefined;
  /** Optional observer invoked when `sandboxPolicy: 'contain'` cannot activate OS containment and falls back under `boundary: 'host-allowed'`. */
  readonly onContainmentFallback?: ((warning: string) => void) | undefined;
}

export interface ContainedProcessHandle {
  readonly pid: number;
  readonly stdin?: { write(data: string | Uint8Array): unknown; flush?: () => unknown; end?: () => unknown } | undefined;
  readonly stdout?: ReadableStream<Uint8Array> | undefined;
  readonly stderr?: ReadableStream<Uint8Array> | undefined;
  readonly exited: Promise<number>;
  readonly sandboxBackend: SandboxBackend;
  readonly sandboxedWithBwrap: boolean;
  readonly wrappedCmd: readonly string[];
  /** Explicit containment posture: `'active'` (bwrap/seatbelt), `'unavailable'` (`sandboxPolicy: 'contain'` fell back to host), or `'host'`. */
  readonly containmentStatus: 'active' | 'unavailable' | 'host';
  /** Populated whenever `containmentStatus === 'unavailable'`. */
  readonly containmentWarning?: string | undefined;
  kill(signal?: number | NodeJS.Signals): void;
}

/**
 * Single canonical long-running subprocess launcher used by ALL external CLI harnesses
 * (`claude-code`, `codex`, `opencode`, `muse`, `acp`) and local plugins:
 * - enforces `assertSafeWorkspaceDir(cwd)`
 * - strips ambient secret env vars (`*_API_KEY`, `*_TOKEN`, `*_SECRET`, etc.) and dynamic-linker / injection vars via `buildSanitizedEnv` unless explicitly allowlisted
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

  const needsPrivateTmp =
    useSandbox
    && (
      (process.platform === 'darwin' && detectSeatbeltPath() !== null)
      || (process.platform === 'linux' && detectBubblewrapPath() === null && detectLandlockBackend() !== null)
    );
  const privateTmpDir = needsPrivateTmp ? mkdtempSync(join(tmpdir(), 'gv-sb-proc-')) : undefined;

  try {
    let explicitDangerousOverrides: Record<string, string | undefined> | undefined;
    if (options.env && options.allowDangerousEnvKeys && options.allowDangerousEnvKeys.length > 0) {
      const allowSecret = new Set(options.allowSecretEnvKeys ?? []);
      const allowDangerous = new Set(options.allowDangerousEnvKeys.map((k) => k.trim().toUpperCase()).filter(Boolean));
      for (const [k, v] of Object.entries(options.env)) {
        if (v === undefined) continue;
        const upper = k.toUpperCase();
        if (!(isDangerousEnvKey(k) || SANDBOX_TLS_OVERRIDE_ENV_KEYS.has(upper)) || !allowDangerous.has(upper)) continue;
        if (!allowSecret.has(k) && SECRET_ENV_PATTERN.test(k)) continue;
        explicitDangerousOverrides ??= {};
        explicitDangerousOverrides[k] = v;
      }
    }
    const cleanEnv = buildSanitizedEnv(
      options.env ? { ...options.env } : process.env,
      explicitDangerousOverrides,
      options.allowSecretEnvKeys,
      explicitDangerousOverrides ? options.allowDangerousEnvKeys : undefined,
    );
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
      : {
          cmd: [...argv],
          sandboxedWithBwrap: false,
          sandboxBackend: 'none' as const,
          containmentStatus: 'host' as const,
          containmentWarning: undefined,
        };
    if (wrapped.containmentStatus === 'unavailable' && wrapped.containmentWarning) {
      options.onContainmentFallback?.(wrapped.containmentWarning);
    }

    const setsidBin = !wrapped.sandboxedWithBwrap && process.platform === 'linux' ? Bun.which('setsid') : null;
    const spawnCmd = setsidBin ? [setsidBin, '--', ...wrapped.cmd] : wrapped.cmd;
    const proc = Bun.spawn(spawnCmd, {
      cwd: safeCwd,
      env: cleanEnv,
      stdin: options.stdin ?? 'pipe',
      stdout: options.stdout ?? 'pipe',
      stderr: options.stderr ?? 'pipe',
    });

    let procExited = false;
    const isProcExited = (): boolean => procExited || proc.exitCode !== null || proc.signalCode !== null;
    let handle!: ContainedProcessHandle;
    const exited = proc.exited.finally(() => {
      procExited = true;
      exitedContainedProcesses.add(handle);
      if (privateTmpDir) {
        try { rmSync(privateTmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    });

    handle = {
      pid: proc.pid,
      stdin: options.stdin === 'ignore' ? undefined : proc.stdin,
      stdout: options.stdout === 'ignore' ? undefined : proc.stdout,
      stderr: options.stderr === 'ignore' ? undefined : proc.stderr,
      exited,
      sandboxBackend: wrapped.sandboxBackend,
      sandboxedWithBwrap: wrapped.sandboxedWithBwrap,
      wrappedCmd: wrapped.cmd,
      containmentStatus: wrapped.containmentStatus,
      ...(wrapped.containmentWarning !== undefined ? { containmentWarning: wrapped.containmentWarning } : {}),
      kill: (sig?: number | NodeJS.Signals) => {
        if (isProcExited()) return;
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
    liveContainedProcessCheck.set(handle, isProcExited);
    return handle;
  } catch (err) {
    if (privateTmpDir) {
      try { rmSync(privateTmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    throw err;
  }
}

const exitedContainedProcesses = new WeakSet<object>();
const liveContainedProcessCheck = new WeakMap<object, () => boolean>();

function hasSyncChildExitStatus(child: object): boolean {
  const rec = child as { readonly exitCode?: unknown; readonly signalCode?: unknown };
  return (
    typeof rec.exitCode === 'number'
    || (typeof rec.signalCode === 'string' && rec.signalCode.length > 0)
    || typeof rec.signalCode === 'number'
  );
}

export interface StopChildOptions {
  readonly cancel?: (() => Promise<void> | void) | undefined;
  readonly graceMs?: number | undefined;
  readonly forcedExitMs?: number | undefined;
}

/**
 * Deterministic graceful child teardown matching `main`'s `stopAcpChild`:
 * 1. Observe any already-settled `child.exited` (never signaling a reaped / PID-reusable child)
 * 2. Optional protocol cancel (bounded by `graceMs`)
 * 3. Close stdin + send `SIGTERM` + wait up to `graceMs` (default 250ms)
 * 4. Escalate to `SIGKILL` + wait up to `forcedExitMs` (default 5000ms)
 */
export async function stopChildGracefully(
  child: Pick<ContainedProcessHandle, 'exited' | 'kill'> & { readonly pid?: number | undefined; readonly stdin?: ContainedProcessHandle['stdin'] | undefined },
  options?: StopChildOptions,
): Promise<void> {
  const graceMs = Math.max(10, options?.graceMs ?? 250);
  const forcedExitMs = Math.max(50, options?.forcedExitMs ?? 5_000);

  const checkSyncExited = liveContainedProcessCheck.get(child);
  let exited = exitedContainedProcesses.has(child) || (checkSyncExited?.() ?? false) || hasSyncChildExitStatus(child);
  const markExited = (): void => {
    exited = true;
    exitedContainedProcesses.add(child);
  };
  const exitDone = child.exited.then(markExited, markExited);
  const isExited = (): boolean => (
    exited
    || exitedContainedProcesses.has(child)
    || (checkSyncExited?.() ?? false)
    || hasSyncChildExitStatus(child)
  );

  // Flush queued microtasks before sending any OS signal so an already-resolved
  // `child.exited` promise is observed before `process.kill(-pid, ...)` can fire
  // against an already-reaped (and potentially OS-recycled) PID.
  if (!isExited()) {
    await Promise.race([
      exitDone,
      Promise.resolve().then(() => undefined),
    ]);
  }
  if (isExited()) {
    try { child.stdin?.end?.(); } catch { /* ignore */ }
    return;
  }

  const waitWithTimer = async (ms: number): Promise<boolean> => {
    if (isExited()) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        exitDone,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
          (timer as unknown as { unref?: () => void }).unref?.();
        }),
      ]);
      return isExited();
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  if (options?.cancel && !isExited()) {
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
  if (isExited()) return;

  const signalChild = (sig: NodeJS.Signals): void => {
    if (isExited()) return;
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

// ---------------------------------------------------------------------------
// Production OS Keychain Runner (structurally matches AsyncKeychainCommandRunner)
// ---------------------------------------------------------------------------

export const KEYCHAIN_ALLOWED_EXECUTABLES: ReadonlySet<string> = new Set([
  'security',
  'secret-tool',
  'powershell',
  'powershell.exe',
  'pwsh',
]);

export interface ContainedKeychainCommandOptions {
  readonly stdin?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ContainedKeychainCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type ContainedKeychainCommandRunner = (
  argv: readonly string[],
  options?: ContainedKeychainCommandOptions,
) => Promise<ContainedKeychainCommandResult>;

export interface CreateContainedKeychainRunnerOptions {
  readonly cwd?: string | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly defaultTimeoutMs?: number | undefined;
  /** Optional process spawner for deterministic testing (defaults to `spawnContainedProcess`). */
  readonly spawnImpl?: typeof spawnContainedProcess | undefined;
}

/**
 * Create a production-ready async OS keychain command runner matching `@goodvibes/secrets`'s
 * `AsyncKeychainCommandRunner` contract:
 * - enforces a strict executable allowlist (`security`, `secret-tool`, `powershell`, `powershell.exe`, `pwsh`)
 * - spawns via `spawnContainedProcess` with `sandboxPolicy: 'host'`, `boundary: 'host-allowed'`,
 *   sanitized env (dynamic-linker & ambient secret stripping), and piped stdio
 * - writes secrets over `stdin` only (zeroing the UTF-8 buffer afterward) so key material never enters `argv`
 * - bounds stdout/stderr capture and enforces a per-call timeout with graceful teardown.
 */
export function createContainedKeychainRunner(
  runnerConfig?: CreateContainedKeychainRunnerOptions,
): ContainedKeychainCommandRunner {
  const cwd = runnerConfig?.cwd ?? ensurePrivateSafeTmpCwd('goodvibes-keychain');
  const rawMaxOutput = runnerConfig?.maxOutputBytes ?? 64 * 1024;
  const maxOutputBytes = Math.max(4 * 1024, Math.min(1024 * 1024, Number.isFinite(rawMaxOutput) ? rawMaxOutput : 64 * 1024));
  const rawDefaultTimeout = runnerConfig?.defaultTimeoutMs ?? 10_000;
  const defaultTimeoutMs = Math.max(100, Math.min(60_000, Number.isFinite(rawDefaultTimeout) ? rawDefaultTimeout : 10_000));
  const spawnFn = runnerConfig?.spawnImpl ?? spawnContainedProcess;

  return async (argv, options): Promise<ContainedKeychainCommandResult> => {
    if (argv.length === 0) {
      throw new Error('Keychain command runner requires a non-empty argv');
    }
    const executable = argv[0] ?? '';
    if (
      !executable
      || executable.includes('/')
      || executable.includes('\\')
      || !KEYCHAIN_ALLOWED_EXECUTABLES.has(executable.toLowerCase())
    ) {
      throw new Error(`Refused disallowed keychain executable "${executable.slice(0, 64)}"`);
    }

    const rawTimeout = options?.timeoutMs ?? defaultTimeoutMs;
    const timeoutMs = Math.max(100, Math.min(60_000, Number.isFinite(rawTimeout) ? rawTimeout : defaultTimeoutMs));

    let proc: ContainedProcessHandle;
    try {
      proc = spawnFn(argv, {
        cwd,
        env: options?.env,
        sandboxPolicy: 'host',
        boundary: 'host-allowed',
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const msg = err instanceof Error ? err.message : String(err);
      if (code === 'ENOENT' || /enoent|not found|no such file|executable not found/i.test(msg)) {
        return { exitCode: 127, stdout: '', stderr: msg };
      }
      throw err;
    }

    const readerKillController = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    try {
      // Pipe secret payload via stdin only, zeroing the intermediate UTF-8 buffer immediately.
      if (proc.stdin) {
        if (options?.stdin !== undefined && options.stdin.length > 0) {
          const stdinBuf = Buffer.from(options.stdin, 'utf8');
          try {
            proc.stdin.write(stdinBuf);
            proc.stdin.flush?.();
          } finally {
            stdinBuf.fill(0);
          }
        }
        try {
          proc.stdin.end?.();
        } catch {
          // Child may have exited before stdin closed
        }
      }

      timer = setTimeout(() => {
        timedOut = true;
        try { proc.kill('SIGTERM'); } catch { /* already exited */ }
        killTimer = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch { /* already exited */ }
          readerKillController.abort();
        }, 1_000);
        (killTimer as unknown as { unref?: () => void }).unref?.();
      }, timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();

      const [stdoutRes, stderrRes, exitCode] = await Promise.all([
        readStreamBounded(proc.stdout, maxOutputBytes, readerKillController.signal),
        readStreamBounded(proc.stderr, maxOutputBytes, readerKillController.signal),
        proc.exited,
      ]);

      if (timedOut) {
        const stderr = stderrRes.text.trim();
        return {
          exitCode: 124,
          stdout: stdoutRes.text,
          stderr: stderr ? `${stderr}\nKeychain command timed out after ${timeoutMs}ms` : `Keychain command timed out after ${timeoutMs}ms`,
        };
      }
      return {
        exitCode,
        stdout: stdoutRes.text,
        stderr: stderrRes.text,
      };
    } finally {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    }
  };
}
