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

export interface ContainedRunOptions {
  readonly cwd: string;
  readonly workspaceRoot?: string | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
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
const DANGEROUS_INJECTION_ENV_KEYS = new Set([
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
    if (DANGEROUS_INJECTION_ENV_KEYS.has(k.toUpperCase())) continue;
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
): string {
  const lexicalCwd = resolve(cwd);
  const realCwd = resolveRealOrParent(cwd);
  const cwdVariants = [...new Set([...macPathVariants(lexicalCwd), ...macPathVariants(realCwd)])];
  const realHome = homeDir ? resolveRealOrParent(homeDir) : '';
  const tmpVariants = privateTmpDir
    ? [...new Set([...macPathVariants(resolve(privateTmpDir)), ...macPathVariants(resolveRealOrParent(privateTmpDir))])]
    : ['/tmp', '/private/tmp'];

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
      cmd: [seatbelt, '-p', buildSeatbeltProfile(realCwd, Boolean(options.isolateNetwork), homedir(), options.privateTmpDir), '--', ...argv],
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
    const env = buildSanitizedEnv(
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
