import { existsSync, lstatSync, mkdtempSync, readlinkSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

export {
  assertSafePublicHttpUrl,
  assertSafePublicHttpUrlResolved,
  assertSafeServiceBaseUrl,
  assertSafeServiceBaseUrlResolved,
  fetchSafePublicText,
  isCloudMetadataHost,
  isRestrictedHost,
  readBoundedBytesStrict,
  readBoundedJsonStrict,
  readBoundedTextStream,
  readBoundedTextStrict,
  type DnsLookupFn,
} from './ssrf.ts';
export {
  DEFAULT_LOCAL_OPENAI_RUNTIMES,
  discoverLocalOpenAiRuntimes,
  discoverOpenAiModels,
  LOCAL_OPENAI_RUNTIMES,
  type CustomLocalEndpointInput,
  type DiscoveredLocalRuntime,
  type DiscoverOpenAiModelsOptions,
  type LocalRuntimeDescriptor,
} from './local-discovery.ts';
export {
  compileSafeRegex,
  SafeRegex,
} from './safe-regex.ts';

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
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'BASH_ENV',
  'ENV',
  'NODE_OPTIONS',
]);

/** Strip dynamic-linker and shell-startup injection variables case-insensitively. */
export function stripDynamicLinkerEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (DANGEROUS_INJECTION_ENV_KEYS.has(upper) || upper.startsWith('DYLD_')) continue;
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
  '/System',
  '/Library',
  '/Applications',
  '/private',
  '/private/etc',
  '/private/var',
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
  '/System/',
  '/Library/',
  '/Applications/',
  '/private/etc/',
];

/**
 * Resolve `rawPath` through symlinks and reject system root directories or system subtrees
 * (handling usr-merged Linux distros where `/bin -> /usr/bin`, `/lib -> /usr/lib`, etc.).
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
  }
  return realNorm;
}

/** Ensure `targetPath` resolves cleanly inside `workspaceRoot` (prevents `..`, live symlink, and dangling symlink escapes). */
export function assertWithinWorkspace(workspaceRoot: string, targetPath: string): string {
  const root = resolveRealOrParent(workspaceRoot);
  const lexicalFull = resolve(root, targetPath);
  const lexRel = relative(root, lexicalFull);
  if (escapesRelative(lexRel)) {
    throw new Error(`Path "${targetPath}" escapes workspace root "${root}"`);
  }
  const realFull = resolveRealOrParent(lexicalFull);
  const realRel = relative(root, realFull);
  if (escapesRelative(realRel)) {
    throw new Error(`Path "${targetPath}" escapes workspace root "${root}" via symlink`);
  }
  return realFull;
}

/** Build a sanitized environment for child processes, stripping ambient secret keys by default. */
export function buildSanitizedEnv(
  baseEnv: Record<string, string | undefined>,
  overrides?: Record<string, string | undefined>,
  allowSecretEnvKeys: readonly string[] = [],
): Record<string, string> {
  const allow = new Set(allowSecretEnvKeys);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (DANGEROUS_INJECTION_ENV_KEYS.has(upper) || upper.startsWith('DYLD_')) continue;
    if (!allow.has(k) && SECRET_ENV_PATTERN.test(k)) continue;
    out[k] = v;
  }
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      if (v === undefined) delete out[k];
      else out[k] = v;
    }
  }
  return out;
}

let cachedBwrapPath: string | null | undefined;
let cachedSeatbeltPath: string | null | undefined;

export function detectBubblewrapPath(): string | null {
  if (cachedBwrapPath !== undefined) return cachedBwrapPath;
  if (process.platform !== 'linux') {
    cachedBwrapPath = null;
    return null;
  }
  const found = Bun.which('bwrap');
  if (!found || !existsSync(found)) {
    cachedBwrapPath = null;
    return null;
  }
  // Probe whether user namespaces AND --proc /proc + --unshare-pid/ipc/uts + --new-session are actually permitted on this Linux host
  try {
    const probe = Bun.spawnSync(
      [found, '--ro-bind', '/', '/', '--proc', '/proc', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--new-session', '--', 'true'],
      { stdout: 'ignore', stderr: 'ignore' },
    );
    cachedBwrapPath = probe.exitCode === 0 ? found : null;
  } catch {
    cachedBwrapPath = null;
  }
  return cachedBwrapPath;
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
  '.npmrc',
  '.netrc',
  '.git-credentials',
  '.pypirc',
  '.config/gh',
  '.config/gcloud',
  '.azure',
  '.config/op',
  '.goodvibes',
  'Library/Keychains',
  'Library/Cookies',
  'Library/Messages',
  'Library/Mail',
  'Library/Safari',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/Chromium',
  'Library/Application Support/BraveSoftware',
];

const SEATBELT_ALLOWED_HOME_TOOLCHAINS: readonly string[] = [
  '.bun',
  '.cargo',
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

function macPathVariants(pathStr: string): string[] {
  const variants = new Set<string>([pathStr]);
  if (pathStr.startsWith('/private/')) {
    variants.add(pathStr.slice('/private'.length));
  } else if (pathStr === '/tmp' || pathStr.startsWith('/tmp/') || pathStr === '/var' || pathStr.startsWith('/var/') || pathStr === '/etc' || pathStr.startsWith('/etc/')) {
    variants.add(`/private${pathStr}`);
  }
  return [...variants];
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
  extra?: { readonly extraRoBinds?: readonly string[] | undefined; readonly extraRwBinds?: readonly string[] | undefined },
): string {
  const lexicalCwd = resolve(cwd);
  const realCwd = resolveRealOrParent(cwd);
  const cwdVariants = [...new Set([...macPathVariants(lexicalCwd), ...macPathVariants(realCwd)])];
  const realHome = homeDir ? resolveRealOrParent(homeDir) : '';
  const tmpVariants = privateTmpDir
    ? [...new Set([...macPathVariants(resolve(privateTmpDir)), ...macPathVariants(resolveRealOrParent(privateTmpDir))])]
    : ['/tmp', '/private/tmp'];

  const deniedHomeTargets = realHome ? SEATBELT_DENIED_HOME_SUBPATHS.map((s) => join(realHome, s)) : [];
  const isForbiddenSystemTarget = (candidate: string): boolean => {
    const norm = candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate;
    return (
      norm === '/'
      || norm === '/tmp'
      || norm === '/private/tmp'
      || norm === '/opt'
      || norm.startsWith('/opt/')
      || norm === '/nix'
      || norm.startsWith('/nix/')
      || norm === '/Applications'
      || norm.startsWith('/Applications/')
      || FORBIDDEN_SYSTEM_ROOTS.has(norm)
      || FORBIDDEN_SYSTEM_PREFIXES.some((prefix) => norm.startsWith(prefix))
    );
  };
  const filterExtraBind = (rawPath: string, allowSystemRo: boolean): string[] => {
    const abs = resolve(rawPath);
    const real = resolveRealOrParent(abs);
    if (real === '/' || (realHome && (real === realHome || !escapesRelative(relative(real, realHome))))) return [];
    if (!allowSystemRo && (isForbiddenSystemTarget(abs) || isForbiddenSystemTarget(real))) return [];
    if (deniedHomeTargets.some((d) => !escapesRelative(relative(d, real)) || !escapesRelative(relative(real, d)))) {
      return [];
    }
    return [...new Set([...macPathVariants(abs), ...macPathVariants(real)])];
  };
  const extraRoVariants = (extra?.extraRoBinds ?? []).flatMap((p) => filterExtraBind(p, true));
  const extraRwVariants = (extra?.extraRwBinds ?? []).flatMap((p) => filterExtraBind(p, false));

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
  if (realHome) {
    for (const rel of SEATBELT_ALLOWED_HOME_TOOLCHAINS) {
      readAllowSubpaths.push(join(realHome, rel));
    }
  }

  const denyReadRules: string[] = [
    '(deny file-read* (literal "/etc/shadow") (literal "/etc/master.passwd") (literal "/private/etc/master.passwd"))',
  ];
  const denyWriteRules: string[] = [];
  if (realHome) {
    for (const rel of SEATBELT_DENIED_HOME_SUBPATHS) {
      const target = join(realHome, rel);
      const escaped = escapeSbplString(target);
      denyReadRules.push(`(deny file-read* (subpath "${escaped}") (literal "${escaped}"))`);
      const cwdRelToTarget = relative(target, realCwd);
      if (escapesRelative(cwdRelToTarget)) {
        denyWriteRules.push(`(deny file-write* (subpath "${escaped}") (literal "${escaped}"))`);
      }
    }
  }

  const readAllowExpr = readAllowSubpaths.map((p) => `(subpath "${escapeSbplString(p)}")`).join(' ');
  const writeAllowExpr = [
    ...cwdVariants.map((p) => `(subpath "${escapeSbplString(p)}")`),
    ...tmpVariants.map((p) => `(subpath "${escapeSbplString(p)}")`),
    ...extraRwVariants.map((p) => `(subpath "${escapeSbplString(p)}")`),
    '(literal "/dev/null")',
    '(literal "/dev/tty")',
  ].join(' ');

  return [
    '(version 1)',
    '(deny default)',
    '(allow process*)',
    '(allow sysctl-read)',
    '(allow mach-lookup)',
    '(allow ipc-posix-shm-read-data)',
    '(allow signal (target self))',
    '(allow file-read-metadata)',
    `(allow file-read* ${readAllowExpr})`,
    ...denyReadRules,
    `(allow file-write* ${writeAllowExpr})`,
    ...denyWriteRules,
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
  if (bwrap) {
    const realCwd = resolveRealOrParent(options.cwd);
    const rawHome = homedir();
    const realHome = rawHome ? resolveRealOrParent(rawHome) : '';
    const deniedHomeTargets = realHome ? SEATBELT_DENIED_HOME_SUBPATHS.map((s) => join(realHome, s)) : [];

    // Cover existing sensitive $HOME subpaths (including ~/.goodvibes, ~/.ssh, ~/.aws, etc.) whenever they fall under realCwd.
    // Also follows symlinks (e.g. Stow/chezmoi/home-manager dotfile symlinks) to cover the real target when accessible inside realCwd.
    const sensitiveCovers: string[] = [];
    const seenCovers = new Set<string>();
    const addCover = (targetPath: string, isDir: boolean): void => {
      if (seenCovers.has(targetPath)) return;
      seenCovers.add(targetPath);
      if (isDir) sensitiveCovers.push('--tmpfs', targetPath);
      else sensitiveCovers.push('--ro-bind', '/dev/null', targetPath);
    };
    for (const target of deniedHomeTargets) {
      if (!existsSync(target)) continue;
      if (
        (realCwd === realHome || !escapesRelative(relative(realCwd, target)))
        && escapesRelative(relative(target, realCwd))
      ) {
        try {
          const st = lstatSync(target);
          if (st.isDirectory()) {
            addCover(target, true);
          } else if (st.isFile()) {
            addCover(target, false);
          } else if (st.isSymbolicLink()) {
            const realTarget = resolveRealOrParent(target);
            const targetStat = statSync(realTarget);
            if (
              (targetStat.isDirectory() || targetStat.isFile())
              && (
                ((realCwd === realHome || !escapesRelative(relative(realCwd, realTarget))) && escapesRelative(relative(realTarget, realCwd)))
                || ['/etc', '/opt', '/nix/store'].some((p) => realTarget === p || realTarget.startsWith(`${p}/`))
              )
            ) {
              addCover(realTarget, targetStat.isDirectory());
            }
          }
        } catch {
          // Skip unreadable entry
        }
      }
    }

    // Read-only bind the directory (or safe tool-manager prefix) of argv[0] if it lives outside
    // standard system prefixes (e.g. ~/.bun, ~/.local/share/mise, ~/.nvm, ~/.volta, ~/.cargo)
    // while NEVER exposing `/`, `/tmp`, `/proc`, `/dev`, $HOME or any ancestor of $HOME or realCwd,
    // or any sensitive subpath or its ancestors.
    const extraRoBinds: string[] = [];
    const seenRoBinds = new Set<string>(['/usr', '/bin', '/lib', '/lib64', '/opt', '/nix/store', '/etc', '/tmp', '/proc', '/dev', realCwd]);
    const effectiveArgv = [...argv];
    const binArg = effectiveArgv[0];
    if (binArg === 'bun' && process.execPath && existsSync(process.execPath)) {
      effectiveArgv[0] = resolveRealOrParent(process.execPath);
    }
    const effectiveBin = effectiveArgv[0];
    if (effectiveBin) {
      const resolvedBin = isAbsolute(effectiveBin) ? effectiveBin : Bun.which(effectiveBin);
      if (resolvedBin && existsSync(resolvedBin)) {
        const realBin = resolveRealOrParent(resolvedBin);
        // If the binary itself lives directly inside /tmp, bind only the single executable file (never host /tmp!)
        for (const p of new Set([resolvedBin, realBin])) {
          if (dirname(p) === '/tmp' && !seenRoBinds.has(p)) {
            seenRoBinds.add(p);
            extraRoBinds.push('--ro-bind', p, p);
          }
        }
        const candidates = new Set<string>([dirname(resolvedBin), dirname(realBin)]);
        for (const p of [resolvedBin, realBin]) {
          const mgrMatch = /^(\/[^/]+\/[^/]+\/(?:\.local\/share\/mise|\.asdf|\.nvm|\.fnm|\.volta|\.bun|\.cargo|\.rustup))(?:\/|$)/.exec(p);
          if (mgrMatch?.[1]) candidates.add(mgrMatch[1]);
        }
        for (const candidate of candidates) {
          if (seenRoBinds.has(candidate) || candidate === '/') continue;
          if (!escapesRelative(relative(realCwd, candidate)) || !escapesRelative(relative(candidate, realCwd))) continue;
          if (realHome && !escapesRelative(relative(candidate, realHome))) continue;
          if (deniedHomeTargets.some((d) => !escapesRelative(relative(d, candidate)) || !escapesRelative(relative(candidate, d)))) {
            continue;
          }
          if (['/usr', '/bin', '/lib', '/lib64', '/opt', '/nix/store', '/etc'].some((p) => candidate === p || candidate.startsWith(`${p}/`))) {
            continue;
          }
          seenRoBinds.add(candidate);
          extraRoBinds.push('--ro-bind', candidate, candidate);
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
            extraRoBinds.push('--ro-bind', realResolv, realResolv);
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
    const seenRwBinds = new Set<string>([realCwd]);
    const isSafeExtraBind = (candidate: string, isWritable: boolean): boolean => {
      const norm = candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate;
      if (norm === '/' || norm === '/tmp' || norm === '/private/tmp') return false;
      if (
        FORBIDDEN_SYSTEM_ROOTS.has(norm)
        || FORBIDDEN_SYSTEM_PREFIXES.some((prefix) => norm.startsWith(prefix))
      ) {
        return false;
      }
      if (realHome && (norm === realHome || !escapesRelative(relative(norm, realHome)))) return false;
      if (deniedHomeTargets.some((d) => !escapesRelative(relative(d, norm)) || !escapesRelative(relative(norm, d)))) {
        return false;
      }
      if (isWritable && (norm === '/opt' || norm.startsWith('/opt/') || norm === '/nix' || norm.startsWith('/nix/'))) {
        return false;
      }
      return true;
    };
    for (const rawRo of options.extraRoBinds ?? []) {
      if (!rawRo || !existsSync(rawRo)) continue;
      const realRo = resolveRealOrParent(rawRo);
      if (seenRoBinds.has(realRo) || !isSafeExtraBind(realRo, false)) continue;
      seenRoBinds.add(realRo);
      extraRoBinds.push('--ro-bind', realRo, realRo);
    }
    for (const rawRw of options.extraRwBinds ?? []) {
      if (!rawRw || !existsSync(rawRw)) continue;
      const realRw = resolveRealOrParent(rawRw);
      if (seenRwBinds.has(realRw) || !isSafeExtraBind(realRw, true)) continue;
      seenRwBinds.add(realRw);
      extraRwBindsArgs.push('--bind', realRw, realRw);
    }

    return {
      cmd: [
        bwrap,
        '--ro-bind', '/usr', '/usr',
        '--ro-bind', '/bin', '/bin',
        '--ro-bind', '/lib', '/lib',
        ...(existsSync('/lib64') ? ['--ro-bind', '/lib64', '/lib64'] : []),
        ...(existsSync('/opt') ? ['--ro-bind', '/opt', '/opt'] : []),
        ...(existsSync('/nix/store') ? ['--ro-bind', '/nix/store', '/nix/store'] : []),
        '--ro-bind', '/etc', '/etc',
        '--proc', '/proc',
        '--dev', '/dev',
        '--tmpfs', '/tmp',
        ...extraRoBinds,
        ...extraRwBindsArgs,
        '--bind', realCwd, realCwd,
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
    const realCwd = resolveRealOrParent(options.cwd);
    return {
      cmd: [
        seatbelt,
        '-p',
        buildSeatbeltProfile(realCwd, Boolean(options.isolateNetwork), homedir(), options.privateTmpDir, {
          extraRoBinds: options.extraRoBinds,
          extraRwBinds: options.extraRwBinds,
        }),
        '--',
        ...argv,
      ],
      sandboxedWithBwrap: false,
      sandboxBackend: 'seatbelt',
    };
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

    const proc = Bun.spawn(cmd, {
      cwd,
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    });

    const readerKillController = new AbortController();
    const terminateProcess = (): void => {
      try { proc.kill('SIGTERM'); } catch { /* already exited */ }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch { /* already exited */ }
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

    const proc = Bun.spawn(wrapped.cmd, {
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

  try { child.kill('SIGTERM'); } catch { /* ignore */ }
  if (await waitWithTimer(graceMs)) return;

  try { child.kill('SIGKILL'); } catch { /* ignore */ }
  await waitWithTimer(forcedExitMs);
}
