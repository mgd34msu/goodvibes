import { accessSync, chmodSync, constants as fsConstants, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, type Stats } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  ContainmentUnavailableError,
  assertNotGoodVibesProductHome,
  assertSafeWorkspaceDir,
  buildSanitizedEnv,
  chmodPrivateFile,
  ensurePrivateDir,
  listGoodVibesProductHomes,
  removeTreeSync,
  resolvePathThroughSymlinks,
  spawnContainedProcess,
  stopChildGracefully,
  untilSandboxIsKnown,
  verifyHomeCustody,
  writeFileAtomic,
  type ContainedProcessHandle,
  type SpawnSandboxPolicy,
} from '@goodvibes/sandbox';
import { redactLocalText } from '@goodvibes/redaction';
import { cleanString } from './hostnames.ts';
import type { CloudflareTunnelConnectorState, CloudflareTunnelConnectorStatus } from './types.ts';
import { firstChars, unrefTimer } from '@goodvibes/contracts';

const CONNECTED_LINE_RE = /\bRegistered tunnel connection/i;
/** cloudflared has several connections, each with a number, and says so when it loses one. */
const LOST_LINE_RE = /\b(?:Unregistered tunnel connection|Connection terminated|Lost connection|Serve tunnel error|Retrying connection)\b/i;
const ERROR_LINE_RE = /\b(ERR|error|failed)\b/i;
/** Of the errors, those that keep it from connecting: others are only about what it would rather have. */
const CONNECTION_ERROR_RE = /\bERR\b|\bconnIndex=/;
/** The time and the level in front of what it says. */
const LINE_START_RE = /^\d{4}-\d\d-\d\dT\S+\s+(?:[A-Z]{3}\s+)?/;
const MAX_BACKOFF_MS = 60_000;
const MAX_STDERR_LINE_CHARS = 16 * 1024;
const INSTALL_URL = 'https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/';

export type TunnelTokenDeliveryMode = 'auto' | 'token-file' | 'env' | 'stdin';

export interface CloudflareTunnelConnectorOptions {
  /** Path to `cloudflared` executable; discovered on PATH via `Bun.which('cloudflared')` when omitted. */
  readonly binary?: string | undefined;
  /** Safe working directory for contained process execution (must not be a system root or product home). */
  readonly cwd?: string | undefined;
  /** Private directory where a `0600` tunnel token file is written when using `--token-file` delivery. */
  readonly tokenFileFolder?: string | undefined;
  /** How to pass the tunnel token (NEVER via CLI `argv`!). Default `'auto'` prefers `--token-file` when supported, else `TUNNEL_TOKEN` env. */
  readonly tokenDelivery?: TunnelTokenDeliveryMode | undefined;
  /** Override `--token-file` probe (mainly for tests). */
  readonly supportsTokenFile?: ((binary: string) => Promise<boolean> | boolean) | undefined;
  /** Override contained process spawn used by `--token-file` capability probe (mainly for tests). */
  readonly spawnProbeProcess?: typeof spawnContainedProcess | undefined;
  /** Override `cloudflared` discovery (mainly for tests). */
  readonly findBinary?: (() => string | null) | undefined;
  /** Base environment to sanitize via `buildSanitizedEnv` (defaults to `process.env`). */
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  /** Containment policy passed to `spawnContainedProcess` (default `'contain'`). */
  readonly sandboxPolicy?: SpawnSandboxPolicy | undefined;
  /** Whether to automatically restart on unexpected exit with exponential backoff (default `true`). */
  readonly autoRestart?: boolean | undefined;
  /** Graceful shutdown wait before SIGKILL (default `250`). */
  readonly stopGraceMs?: number | undefined;
  /** Extra read-only binds for bwrap/Seatbelt containment. */
  readonly extraRoBinds?: readonly string[] | undefined;
  /** Optional timer overrides for auto-restart scheduling (mainly for tests). */
  readonly timers?: {
    readonly setTimeout: typeof setTimeout;
    readonly clearTimeout: typeof clearTimeout;
  } | undefined;
  /** Hears each time the tunnel has got its connection to Cloudflare. */
  readonly onConnected?: (() => void) | undefined;
}

export interface TunnelConnectorStartInput {
  readonly tunnelId: string;
  readonly token: string;
}

function isPathAtOrInside(parent: string, candidate: string): boolean {
  const pNorm = parent.length > 1 ? parent.replace(/\/+$/, '') : parent;
  const cNorm = candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate;
  if (pNorm === cNorm) return true;
  const rel = relative(pNorm, cNorm);
  return rel !== '' && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel);
}

function isDisallowedSharedTempRoot(norm: string): boolean {
  return (
    norm === '/'
    || norm === '/tmp'
    || norm === '/private/tmp'
    || norm === '/var/tmp'
    || norm.startsWith('/var/tmp/')
    || norm === '/private/var/tmp'
    || norm.startsWith('/private/var/tmp/')
    || norm === '/dev/shm'
    || norm.startsWith('/dev/shm/')
  );
}

function verifyRealPrivateDir(dirPath: string): boolean {
  if (verifyHomeCustody(dirPath) !== null) return false;
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (process.platform !== 'win32' && typeof process.getuid === 'function') {
      if (st.uid !== process.getuid()) return false;
      if ((st.mode & 0o077) !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function collectHomeRoots(baseEnv: Readonly<Record<string, string | undefined>>): Set<string> {
  const roots = new Set<string>();
  for (const candidate of [cleanString(baseEnv['HOME']), homedir()]) {
    if (!candidate) continue;
    const abs = resolve(candidate);
    roots.add(abs.length > 1 ? abs.replace(/\/+$/, '') : abs);
    try {
      const real = resolvePathThroughSymlinks(abs);
      roots.add(real.length > 1 ? real.replace(/\/+$/, '') : real);
    } catch {
      // ignore
    }
  }
  return roots;
}

function collectTempRoots(): Set<string> {
  const roots = new Set<string>(['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp', '/dev/shm']);
  const tmpAbs = resolve(tmpdir());
  roots.add(tmpAbs.length > 1 ? tmpAbs.replace(/\/+$/, '') : tmpAbs);
  try {
    const tmpReal = resolvePathThroughSymlinks(tmpAbs);
    roots.add(tmpReal.length > 1 ? tmpReal.replace(/\/+$/, '') : tmpReal);
  } catch {
    // ignore
  }
  return roots;
}

function isSafeTokenFolder(
  candidate: string,
  baseEnv: Readonly<Record<string, string | undefined>>,
): boolean {
  const abs = resolve(candidate);
  const absNorm = abs.length > 1 ? abs.replace(/\/+$/, '') : abs;
  let realNorm: string;
  try {
    assertSafeWorkspaceDir(absNorm, 'cloudflared token directory');
    assertNotGoodVibesProductHome(absNorm, 'cloudflared token directory');
    const resolved = resolvePathThroughSymlinks(absNorm);
    realNorm = resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
    assertSafeWorkspaceDir(realNorm, 'cloudflared token directory');
    assertNotGoodVibesProductHome(realNorm, 'cloudflared token directory');
  } catch {
    return false;
  }

  if (verifyHomeCustody(absNorm) !== null) {
    return false;
  }
  try {
    const st = lstatSync(absNorm);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return false;
    }
    if (process.platform !== 'win32' && typeof process.getuid === 'function') {
      if (st.uid !== process.getuid()) return false;
      if ((st.mode & 0o022) !== 0) return false;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      return false;
    }
  }

  const homeRoots = collectHomeRoots(baseEnv);
  const tempRoots = collectTempRoots();
  const productHomes = [
    ...listGoodVibesProductHomes(undefined, baseEnv),
    ...listGoodVibesProductHomes(),
  ];

  for (const norm of new Set([absNorm, realNorm])) {
    // Reject shared/system temp roots and paths refused by bwrap/Seatbelt `extraRoBinds` filters
    if (isDisallowedSharedTempRoot(norm) || tempRoots.has(norm)) {
      return false;
    }
    for (const h of homeRoots) {
      if (isPathAtOrInside(norm, h)) return false;
    }
    for (const prodHome of productHomes) {
      if (isPathAtOrInside(prodHome, norm) || isPathAtOrInside(norm, prodHome)) {
        return false;
      }
    }
  }
  return true;
}

function validateExplicitWorkingDir(
  candidate: string,
  baseEnv: Readonly<Record<string, string | undefined>>,
): string | null {
  const abs = resolve(candidate);
  const absNorm = abs.length > 1 ? abs.replace(/\/+$/, '') : abs;
  let safe: string;
  let realNorm: string;
  try {
    safe = assertSafeWorkspaceDir(absNorm, 'cloudflared working directory');
    assertNotGoodVibesProductHome(absNorm, 'cloudflared working directory');
    const resolved = resolvePathThroughSymlinks(absNorm);
    realNorm = resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
    assertSafeWorkspaceDir(realNorm, 'cloudflared working directory');
    assertNotGoodVibesProductHome(realNorm, 'cloudflared working directory');
  } catch {
    return null;
  }

  if (verifyHomeCustody(absNorm) !== null) {
    return null;
  }
  try {
    const st = lstatSync(absNorm);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return null;
    }
    if (process.platform !== 'win32' && typeof process.getuid === 'function') {
      if (st.uid !== process.getuid()) return null;
      if ((st.mode & 0o022) !== 0) return null;
    }
  } catch {
    return null;
  }

  const homeRoots = collectHomeRoots(baseEnv);
  const tempRoots = collectTempRoots();
  const productHomes = [
    ...listGoodVibesProductHomes(undefined, baseEnv),
    ...listGoodVibesProductHomes(),
  ];

  for (const norm of new Set([absNorm, realNorm])) {
    if (isDisallowedSharedTempRoot(norm) || tempRoots.has(norm)) {
      return null;
    }
    for (const h of homeRoots) {
      if (isPathAtOrInside(norm, h)) return null;
    }
    for (const prodHome of productHomes) {
      if (isPathAtOrInside(prodHome, norm) || isPathAtOrInside(norm, prodHome)) {
        return null;
      }
    }
  }
  return safe;
}

const tokenFileSupportCache = new Map<string, boolean>();
const MAX_PROBE_OUTPUT_BYTES = 64 * 1024;

class TokenInCommandError extends Error {}

/** The administrators of a Mac, who own the folders of Homebrew there and may do everything anyway. */
const MAC_ADMINISTRATORS = 80;

/** Many systems give each account a group of its own, which has its name and nobody else in it. */
function isOwnGroup(gid: number, self: number): boolean {
  try {
    const entriesOf = (file: string): readonly string[][] => readFileSync(file, 'utf8').split('\n').map((line) => line.split(':'));
    const accounts = entriesOf('/etc/passwd');
    const own = accounts.find(([, , uid]) => uid === String(self))?.[0];
    const group = entriesOf('/etc/group').find(([, , id]) => id === String(gid));
    if (!own || group?.[0] !== own) return false;
    const added = (group[3] ?? '').split(',').map((name) => name.trim()).filter(Boolean);
    const withIt = accounts.filter(([, , , main]) => main === String(gid)).map(([name]) => name);
    return [...added, ...withIt].every((name) => name === own);
  } catch {
    return false;
  }
}

const isTrustedGroup = (gid: number, self: number): boolean =>
  gid === 0 || (process.platform === 'darwin' ? gid === MAC_ADMINISTRATORS : isOwnGroup(gid, self));

/** Why a program or its folder isn't safe from the other accounts of the computer. */
function whyUnsafe(path: string, { uid, gid, mode }: Pick<Stats, 'uid' | 'gid' | 'mode'>, self: number): string | undefined {
  if (uid !== 0 && uid !== self) return `${path} belongs to another account there. Install it under your own`;
  const who = (mode & 0o002) !== 0 ? 'every account' : (mode & 0o020) !== 0 && !isTrustedGroup(gid, self) ? 'a whole group of accounts' : undefined;
  return who && `${who} there may change ${path} (its rights are ${(mode & 0o777).toString(8)}). Take that right away, or install it in another folder`;
}

export interface FoundCloudflared {
  readonly file: string | null;
  /** Why one that is there isn't used, and what helps. */
  readonly whyNot?: string | undefined;
}

function lookAtProgram(candidate: string): FoundCloudflared {
  try {
    const abs = resolve(candidate);
    const realPath = realpathSync(abs);
    const st = statSync(realPath);
    if (!st.isFile()) return { file: null };
    accessSync(realPath, fsConstants.X_OK);
    if (process.platform !== 'win32' && typeof process.getuid === 'function') {
      const self = process.getuid();
      const lst = lstatSync(abs);
      const whyNot = whyUnsafe(realPath, st, self)
        // Everybody may have all rights to a link, which count for nothing: only its owner and its folder do.
        ?? (lst.isSymbolicLink() ? whyUnsafe(abs, { uid: lst.uid, gid: lst.gid, mode: 0 }, self) : undefined)
        ?? whyUnsafe(dirname(abs), statSync(dirname(abs)), self)
        ?? whyUnsafe(dirname(realPath), statSync(dirname(realPath)), self);
      if (whyNot) return { file: null, whyNot };
    }
    return { file: abs };
  } catch {
    return { file: null };
  }
}

export function findCloudflared(
  explicitPath?: string,
  baseEnv?: Readonly<Record<string, string | undefined>>,
): FoundCloudflared {
  const trimmed = cleanString(explicitPath);
  if (trimmed) return lookAtProgram(trimmed);
  const pathEnv = (baseEnv ?? process.env)['PATH'] ?? '';
  let whyNot: string | undefined;
  for (const rawEntry of pathEnv.split(delimiter)) {
    const dir = rawEntry.trim();
    if (!dir) continue;
    const found = lookAtProgram(join(resolve(dir), 'cloudflared'));
    if (found.file) return found;
    whyNot ??= found.whyNot;
  }
  return { file: null, whyNot };
}

function collectBinaryRoBinds(binary: string, extraRoBinds?: readonly string[] | undefined): string[] {
  const binds = new Set<string>(extraRoBinds ?? []);
  const addDir = (p: string): void => {
    const d = dirname(p);
    if (d !== '/' && d !== '/usr/bin' && d !== '/bin') {
      binds.add(d);
    }
  };
  const abs = resolve(binary);
  addDir(abs);
  try {
    const real = realpathSync(abs);
    if (real !== abs) addDir(real);
  } catch {
    // ignore
  }
  return [...binds];
}

async function readStreamCappedText(
  stream: ReadableStream<Uint8Array> | undefined,
  maxBytes: number,
): Promise<string> {
  if (!stream) return '';
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total < maxBytes) {
        const remaining = maxBytes - total;
        chunks.push(value.byteLength <= remaining ? value : value.subarray(0, remaining));
        total += Math.min(value.byteLength, remaining);
      }
    }
  } catch {
    // Stream closed on termination
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return '';
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/**
 * Managed `cloudflared` tunnel connector lifecycle built exclusively on `@goodvibes/sandbox`:
 * - Discovers and verifies executable `cloudflared` binary
 * - Spawns strictly via `spawnContainedProcess` + `buildSanitizedEnv` (strips all daemon ambient secrets & linker vars)
 * - NEVER passes the tunnel token on CLI `argv` (delivers via `0600` `--token-file`, sanitized `TUNNEL_TOKEN` env, or `stdin`)
 * - Streams stderr/stdout with bounded line buffers to detect `Registered tunnel connection`
 * - Gracefully terminates via `stopChildGracefully` and removes any private token file on `stop()` / `dispose()`
 */
export class CloudflareTunnelConnector {
  private current: CloudflareTunnelConnectorStatus = {
    state: 'not-configured',
    detail: 'The tunnel was not opened yet.',
    restarts: 0,
    since: Date.now(),
  };
  private running: TunnelConnectorStartInput | null = null;
  private child: ContainedProcessHandle | null = null;
  private probeChild: ContainedProcessHandle | null = null;
  private tokenFilePath: string | null = null;
  private ephemeralTokenDir: string | null = null;
  private ephemeralWorkDir: string | null = null;
  private lastWorkingDir: string | null = null;
  private tokenFileSeq = 0;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private stopping = false;
  private lifecycleGen = 0;
  private lastStopGen = 0;
  private failuresSinceConnected = 0;
  private readonly waiters = new Set<() => void>();
  private readonly activeTeardowns = new Set<Promise<void>>();
  private lastSpawnedArgv: readonly string[] = [];

  constructor(private readonly options: CloudflareTunnelConnectorOptions = {}) {}

  status(): CloudflareTunnelConnectorStatus {
    return this.current;
  }

  /** Inspection helper returning the exact argv passed to `cloudflared` (never contains the tunnel token). */
  getLastSpawnedArgv(): readonly string[] {
    return this.lastSpawnedArgv;
  }

  /** Inspection helper returning the working directory resolved for the most recent `cloudflared` launch. */
  getLastWorkingDir(): string | null {
    return this.lastWorkingDir;
  }

  resolveWorkingDir(): string {
    const baseEnv = this.options.baseEnv ?? process.env;
    const configured = cleanString(this.options.cwd);
    if (configured) {
      const safe = validateExplicitWorkingDir(configured, baseEnv);
      if (safe) {
        this.lastWorkingDir = safe;
        return safe;
      }
    }

    if (this.ephemeralWorkDir && verifyRealPrivateDir(this.ephemeralWorkDir)) {
      this.lastWorkingDir = this.ephemeralWorkDir;
      return this.ephemeralWorkDir;
    }

    this.removeEphemeralWorkDir();
    const dir = mkdtempSync(join(tmpdir(), 'gv-cf-cwd-'));
    try {
      chmodSync(dir, 0o700);
      const custodyRefusal = verifyHomeCustody(dir);
      if (custodyRefusal !== null || !verifyRealPrivateDir(dir)) {
        throw new Error(custodyRefusal ?? `Refused ephemeral cloudflared working directory "${dir}"`);
      }
      const safe = assertSafeWorkspaceDir(dir, 'cloudflared working directory');
      this.ephemeralWorkDir = safe;
      this.lastWorkingDir = safe;
      return safe;
    } catch (err) {
      try {
        removeTreeSync(dir);
      } catch {
        // best effort cleanup
      }
      throw err;
    }
  }

  private async probeTokenFileSupport(binary: string, expectedGen: number): Promise<boolean> {
    if (this.stopping || this.lifecycleGen !== expectedGen) {
      return false;
    }
    if (this.options.supportsTokenFile) {
      return Boolean(await this.options.supportsTokenFile(binary));
    }
    const sandboxPolicy: SpawnSandboxPolicy = this.options.sandboxPolicy ?? 'contain';
    let cacheKey = `${binary}\u0000${sandboxPolicy}`;
    try {
      const st = statSync(binary);
      cacheKey = `${binary}\u0000${st.mtimeMs}\u0000${st.size}\u0000${sandboxPolicy}`;
    } catch {
      // fall through
    }
    const cached = tokenFileSupportCache.get(cacheKey);
    if (cached !== undefined) return cached;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let proc: ContainedProcessHandle | null = null;
    try {
      await untilSandboxIsKnown();
      if (this.stopping || this.lifecycleGen !== expectedGen) {
        return false;
      }
      const cwd = this.resolveWorkingDir();
      const extraRoBinds = collectBinaryRoBinds(binary, this.options.extraRoBinds);
      const spawnProbe = this.options.spawnProbeProcess ?? spawnContainedProcess;
      const probeBaseOptions = {
        cwd,
        env: buildSanitizedEnv(this.options.baseEnv ?? process.env),
        stdin: 'ignore' as const,
        stdout: 'pipe' as const,
        stderr: 'pipe' as const,
        sandboxPolicy,
        boundary: 'host-allowed' as const,
        extraRoBinds,
      };
      try {
        proc = spawnProbe([binary, 'tunnel', 'run', '--help'], {
          ...probeBaseOptions,
          isolateNetwork: sandboxPolicy === 'contain',
        });
      } catch (err) {
        if (sandboxPolicy === 'contain' && err instanceof ContainmentUnavailableError) {
          proc = spawnProbe([binary, 'tunnel', 'run', '--help'], {
            ...probeBaseOptions,
            isolateNetwork: false,
          });
        } else {
          throw err;
        }
      }
      this.probeChild = proc;

      let timedOut = false;
      const spawned = proc;
      timer = setTimeout(() => {
        timedOut = true;
        void stopChildGracefully(spawned, { graceMs: 250 });
      }, 5_000);
      unrefTimer(timer);

      const [stdout, stderr, exitCode] = await Promise.all([
        readStreamCappedText(proc.stdout, MAX_PROBE_OUTPUT_BYTES),
        readStreamCappedText(proc.stderr, MAX_PROBE_OUTPUT_BYTES),
        proc.exited,
      ]);
      if (this.stopping || this.lifecycleGen !== expectedGen) {
        return false;
      }
      const supports = `${stdout}${stderr}`.includes('--token-file');
      // Only cache definitive results (positive support, or clean exit 0 without timeout)
      // so transient probe failures never permanently downgrade token delivery to TUNNEL_TOKEN env.
      if (supports || (exitCode === 0 && !timedOut)) {
        tokenFileSupportCache.set(cacheKey, supports);
      }
      return supports;
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
      if (proc && this.probeChild === proc) {
        this.probeChild = null;
      }
    }
  }

  private allocateEphemeralTokenDir(
    baseEnv: Readonly<Record<string, string | undefined>>,
  ): string | null {
    this.removeEphemeralTokenDir();
    let dir: string | null = null;
    try {
      dir = mkdtempSync(join(tmpdir(), 'gv-cf-tok-'));
      chmodSync(dir, 0o700);
      if (!verifyRealPrivateDir(dir)) {
        throw new Error('Ephemeral token directory failed custody verification');
      }
      if (!isSafeTokenFolder(dir, baseEnv)) {
        throw new Error('Ephemeral token directory failed safety verification');
      }
      this.ephemeralTokenDir = dir;
      return dir;
    } catch {
      if (dir) {
        try {
          removeTreeSync(dir);
        } catch {
          // best effort cleanup
        }
      }
      return null;
    }
  }

  private tryPrepareConfiguredTokenFolder(
    configured: string,
    baseEnv: Readonly<Record<string, string | undefined>>,
  ): string | null {
    if (!isSafeTokenFolder(configured, baseEnv)) {
      return null;
    }
    try {
      ensurePrivateDir(configured);
    } catch {
      return null;
    }
    if (!verifyRealPrivateDir(configured)) {
      return null;
    }
    return resolvePathThroughSymlinks(configured);
  }

  private writePrivateTokenFile(
    token: string,
    baseEnv: Readonly<Record<string, string | undefined>>,
  ): string | null {
    const configured = cleanString(this.options.tokenFileFolder);
    let canonicalFolder: string | null = null;
    if (configured) {
      canonicalFolder = this.tryPrepareConfiguredTokenFolder(configured, baseEnv);
    }
    if (!canonicalFolder) {
      const ephem = this.allocateEphemeralTokenDir(baseEnv);
      if (!ephem) return null;
      canonicalFolder = resolvePathThroughSymlinks(ephem);
      if (!verifyRealPrivateDir(canonicalFolder)) {
        this.removeEphemeralTokenDir();
        return null;
      }
    }
    let filePath: string | null = null;
    try {
      this.tokenFileSeq += 1;
      filePath = join(canonicalFolder, `cloudflared-token-${process.pid}-${Date.now()}-${this.tokenFileSeq}.tok`);
      writeFileAtomic(filePath, `${token}\n`, { mode: 0o600, ensurePrivateParent: true });
      chmodPrivateFile(filePath);
      this.tokenFilePath = filePath;
      return filePath;
    } catch {
      if (filePath) {
        try {
          if (existsSync(filePath)) rmSync(filePath, { force: true });
        } catch {
          // best effort cleanup
        }
      }
      this.removeEphemeralTokenDir();
      return null;
    }
  }

  private removeEphemeralTokenDir(): void {
    const dir = this.ephemeralTokenDir;
    this.ephemeralTokenDir = null;
    if (!dir) return;
    try {
      removeTreeSync(dir);
    } catch {
      // best effort cleanup
    }
  }

  private removeEphemeralWorkDir(): void {
    const dir = this.ephemeralWorkDir;
    this.ephemeralWorkDir = null;
    if (!dir) return;
    try {
      removeTreeSync(dir);
    } catch {
      // best effort cleanup
    }
  }

  private removeSnapshottedPaths(tokenFile: string | null, tokenDir: string | null, workDir: string | null): void {
    if (tokenFile) {
      try {
        if (existsSync(tokenFile)) rmSync(tokenFile, { force: true });
      } catch {
        // best effort cleanup
      }
    }
    if (tokenDir) {
      try {
        removeTreeSync(tokenDir);
      } catch {
        // best effort cleanup
      }
    }
    if (workDir) {
      try {
        removeTreeSync(workDir);
      } catch {
        // best effort cleanup
      }
    }
  }

  private removeTokenFile(): void {
    const path = this.tokenFilePath;
    this.tokenFilePath = null;
    if (path) {
      try {
        if (existsSync(path)) rmSync(path, { force: true });
      } catch {
        // best effort cleanup
      }
    }
    this.removeEphemeralTokenDir();
  }

  private setStatus(
    next: {
      readonly state: CloudflareTunnelConnectorState;
      readonly tunnelId?: string | undefined;
      readonly pid?: number | undefined;
      readonly detail: string;
      readonly isRetrying?: boolean | undefined;
      readonly restarts?: number | undefined;
      readonly next?: readonly string[] | undefined;
    },
  ): void {
    this.current = {
      state: next.state,
      ...(next.tunnelId ? { tunnelId: next.tunnelId } : {}),
      ...(next.pid !== undefined ? { pid: next.pid } : {}),
      detail: next.detail,
      ...(next.isRetrying ? { isRetrying: true } : {}),
      restarts: next.restarts ?? this.current.restarts,
      since: Date.now(),
      ...(next.next ? { next: next.next } : {}),
    };
    for (const waiter of [...this.waiters]) waiter();
  }

  async start(input: TunnelConnectorStartInput): Promise<CloudflareTunnelConnectorStatus> {
    const tunnelId = cleanString(input.tunnelId);
    const token = cleanString(input.token);
    if (!tunnelId || !token) {
      const stopGen = ++this.lifecycleGen;
      await this.stopInternal(false, stopGen);
      if (this.lifecycleGen !== stopGen) {
        return this.current;
      }
      this.setStatus({
        state: 'not-configured',
        detail: 'There is no tunnel yet, or its key is not saved here.',
        next: ['Set up Cloudflare first.'],
      });
      return this.current;
    }

    if (this.running && this.running.tunnelId === tunnelId && this.running.token === token && this.child) {
      return this.current;
    }

    const startGen = ++this.lifecycleGen;
    await this.stopInternal(false, startGen);
    if (this.lifecycleGen !== startGen) {
      return this.current;
    }
    this.stopping = false;
    this.failuresSinceConnected = 0;

    const { file: binary, whyNot }: FoundCloudflared = this.options.findBinary
      ? { file: this.options.findBinary() }
      : findCloudflared(this.options.binary, this.options.baseEnv);

    if (!binary) {
      this.setStatus({
        state: 'not-installed',
        tunnelId,
        detail: whyNot
          ? `The program cloudflared is there on the computer of GoodVibes, but it is not used, because ${whyNot}, and open the tunnel again.`
          : 'The program cloudflared is not installed on the computer of GoodVibes.',
        next: whyNot ? [] : [`Install cloudflared (${INSTALL_URL}) and open the tunnel again.`],
      });
      return this.current;
    }

    this.running = { tunnelId, token };
    try {
      await this.launch(binary, startGen);
    } catch (err) {
      const safeMsg = redactLocalText(err instanceof Error ? err.message : String(err), [token]);
      if (this.lifecycleGen === startGen) {
        this.running = null;
        this.removeTokenFile();
        this.removeEphemeralWorkDir();
        this.setStatus({
          state: 'failed',
          tunnelId,
          detail: `cloudflared could not be started: ${safeMsg}`,
          next: ['Check that cloudflared works on this computer and that the tunnel still exists at Cloudflare.'],
        });
      }
      throw new Error(safeMsg);
    }
    return this.current;
  }

  private async launch(binary: string, expectedGen: number): Promise<void> {
    const target = this.running;
    if (!target || this.stopping || this.lifecycleGen !== expectedGen) return;

    this.removeTokenFile();
    const deliveryMode = this.options.tokenDelivery ?? 'auto';
    let useTokenFile = false;
    let useStdin = false;

    if (deliveryMode === 'token-file') {
      useTokenFile = true;
    } else if (deliveryMode === 'stdin') {
      useStdin = true;
    } else if (deliveryMode === 'auto') {
      useTokenFile = await this.probeTokenFileSupport(binary, expectedGen);
    }

    await untilSandboxIsKnown();
    if (this.stopping || this.running !== target || this.lifecycleGen !== expectedGen) {
      if (this.lifecycleGen === expectedGen) {
        this.removeTokenFile();
        this.removeEphemeralWorkDir();
      }
      return;
    }

    const baseEnv = this.options.baseEnv ?? process.env;
    const sandboxPolicy: SpawnSandboxPolicy = this.options.sandboxPolicy ?? 'contain';
    let cwd: string;
    try {
      cwd = this.resolveWorkingDir();
    } catch (err) {
      this.removeTokenFile();
      this.removeEphemeralWorkDir();
      throw err;
    }

    let proc: ContainedProcessHandle;
    try {
      const tokenFile = useTokenFile ? this.writePrivateTokenFile(target.token, baseEnv) : null;
      if (useTokenFile && !tokenFile) {
        // Safe fallback when tokenFileFolder cannot be placed outside product-home/denied containment paths
        useStdin = true;
      }
      const argv: string[] = tokenFile
        ? [binary, 'tunnel', '--no-autoupdate', 'run', '--token-file', tokenFile]
        : useStdin
          ? [binary, 'tunnel', '--no-autoupdate', 'run', '--token-file', '/dev/stdin']
          : [binary, 'tunnel', '--no-autoupdate', 'run'];

      if (argv.some((arg) => arg.includes(target.token))) {
        throw new TokenInCommandError('The token of the tunnel would stand in the command cloudflared is started with, where every program on this computer can read it.');
      }

      const envOverrides: Record<string, string | undefined> = (!tokenFile && !useStdin)
        ? { TUNNEL_TOKEN: target.token }
        : {};
      const sanitizedEnv = buildSanitizedEnv(baseEnv, envOverrides);

      const extraRoBinds = new Set<string>(collectBinaryRoBinds(binary, this.options.extraRoBinds));
      if (tokenFile) {
        extraRoBinds.add(dirname(resolve(tokenFile)));
      }

      this.lastSpawnedArgv = [...argv];
      proc = spawnContainedProcess(argv, {
        cwd,
        env: sanitizedEnv,
        ...(!tokenFile && !useStdin ? { allowSecretEnvKeys: ['TUNNEL_TOKEN'] } : {}),
        stdin: useStdin ? 'pipe' : 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        sandboxPolicy,
        boundary: 'host-allowed',
        isolateNetwork: false,
        extraRoBinds: [...extraRoBinds],
      });
    } catch (err) {
      this.removeTokenFile();
      this.removeEphemeralWorkDir();
      if (err instanceof TokenInCommandError) throw err;
      const safeMsg = redactLocalText(err instanceof Error ? err.message : String(err), [target.token]);
      this.handleExit(binary, `could not start: ${safeMsg}`, expectedGen);
      return;
    }

    if (useStdin && proc.stdin) {
      try {
        proc.stdin.write(`${target.token}\n`);
        proc.stdin.flush?.();
        proc.stdin.end?.();
      } catch {
        // exit handler will capture startup failure
      }
    }

    this.child = proc;
    this.setStatus({
      state: 'starting',
      tunnelId: target.tunnelId,
      pid: proc.pid,
      detail: 'Starting cloudflared tunnel connector.',
    });

    let lastError = '';
    let lastLine = '';
    let wasConnected = false;
    const openConnections = new Set<string>();
    const tellRetrying = (): void => {
      const what = wasConnected ? 'The connection to Cloudflare is lost' : 'There is no connection to Cloudflare yet';
      const detail = `${what}, and cloudflared goes on trying.${lastError ? ` It says: ${lastError}` : ''}`;
      if (this.current.state === 'starting' && this.current.detail === detail) return;
      this.setStatus({ state: 'starting', tunnelId: target.tunnelId, pid: proc.pid, detail, isRetrying: true });
    };
    const processLine = (line: string): void => {
      if (proc !== this.child) return;
      const safeLine = redactLocalText(line, [target.token]);
      const said = firstChars(safeLine.replace(LINE_START_RE, ''), 300);
      lastLine = said;
      const connection = /\bconnIndex=(\d+)/.exec(safeLine)?.[1] ?? '';
      if (CONNECTED_LINE_RE.test(safeLine)) {
        this.failuresSinceConnected = 0;
        openConnections.add(connection);
        wasConnected = true;
        lastError = '';
        if (this.current.state !== 'connected') {
          this.setStatus({
            state: 'connected',
            tunnelId: target.tunnelId,
            pid: proc.pid,
            detail: 'cloudflared registered a tunnel connection.',
          });
          this.options.onConnected?.();
        }
        return;
      }
      const isError = ERROR_LINE_RE.test(safeLine);
      if (isError) lastError = said;
      if (LOST_LINE_RE.test(safeLine)) openConnections.delete(connection);
      if (openConnections.size === 0 && (wasConnected || (isError && CONNECTION_ERROR_RE.test(safeLine)))) tellRetrying();
    };

    const consumeStream = (stream: ReadableStream<Uint8Array> | undefined): void => {
      if (!stream) return;
      void (async () => {
        const reader = stream.getReader();
        const decoder = new TextDecoder();
        let buffered = '';
        let discarding = false;
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value) continue;
            const text = decoder.decode(value, { stream: true });
            if (discarding) {
              const nl = text.indexOf('\n');
              if (nl < 0) continue;
              discarding = false;
              buffered = text.slice(nl + 1);
            } else {
              buffered += text;
            }
            let nl = buffered.indexOf('\n');
            while (nl >= 0) {
              const line = buffered.slice(0, nl).trim();
              buffered = buffered.slice(nl + 1);
              nl = buffered.indexOf('\n');
              if (line) processLine(line);
            }
            if (buffered.length > MAX_STDERR_LINE_CHARS) {
              const prefix = firstChars(buffered, MAX_STDERR_LINE_CHARS).trim();
              buffered = '';
              discarding = true;
              if (prefix) processLine(prefix);
            }
          }
          const trailing = (buffered + decoder.decode()).trim();
          if (trailing) processLine(trailing);
        } catch {
          // Stream closed on termination
        } finally {
          reader.releaseLock();
        }
      })();
    };

    consumeStream(proc.stderr);
    consumeStream(proc.stdout);

    void proc.exited.then(
      (exitCode) => {
        if (proc !== this.child) return;
        this.child = null;
        this.removeTokenFile();
        this.removeEphemeralWorkDir();
        if (this.stopping || this.lifecycleGen !== expectedGen) return;
        // What it said last tells why, also where it isn't marked as an error.
        const why = lastError || lastLine;
        this.handleExit(binary, `exited (code ${exitCode})${why ? `: ${why}` : ''}`, expectedGen);
      },
      (err) => {
        if (proc !== this.child) return;
        this.child = null;
        this.removeTokenFile();
        this.removeEphemeralWorkDir();
        if (this.stopping || this.lifecycleGen !== expectedGen) return;
        const safeMsg = redactLocalText(err instanceof Error ? err.message : String(err), [target.token]);
        this.handleExit(binary, `failed: ${safeMsg}`, expectedGen);
      },
    );
  }

  private handleExit(binary: string, reason: string, expectedGen: number): void {
    const target = this.running;
    if (!target || this.stopping || this.lifecycleGen !== expectedGen) return;
    this.failuresSinceConnected += 1;
    const autoRestart = this.options.autoRestart !== false;
    const delayMs = Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(this.failuresSinceConnected - 1, 6));

    this.setStatus({
      state: 'failed',
      tunnelId: target.tunnelId,
      detail: autoRestart
        ? `cloudflared ${reason}. It is started again in ${Math.round(delayMs / 1000)} ${Math.round(delayMs / 1000) === 1 ? 'second' : 'seconds'}.`
        : `cloudflared ${reason}.`,
      restarts: this.current.restarts + 1,
      next: ['Check that the tunnel still exists at Cloudflare.'],
    });

    if (!autoRestart) return;
    const setTimer = this.options.timers?.setTimeout ?? setTimeout;
    this.restartTimer = setTimer(() => {
      this.restartTimer = null;
      if (this.running === target && !this.stopping && this.lifecycleGen === expectedGen) {
        void this.launch(binary, expectedGen).catch((err) => {
          if (this.lifecycleGen === expectedGen) {
            this.removeTokenFile();
            this.removeEphemeralWorkDir();
          }
          if (this.running !== target || this.stopping || this.lifecycleGen !== expectedGen) return;
          const safeMsg = redactLocalText(err instanceof Error ? err.message : String(err), [target.token]);
          this.setStatus({
            state: 'failed',
            tunnelId: target.tunnelId,
            detail: `cloudflared could not be started again: ${safeMsg}`,
            next: ['Check that cloudflared works on this computer and that the tunnel still exists at Cloudflare.'],
          });
        });
      }
    }, delayMs);
    unrefTimer(this.restartTimer);
  }

  /** Wait until connector leaves `starting` state (becomes `connected`, `failed`, `not-installed`, or `stopped`), or times out. */
  async waitUntilSettled(timeoutMs: number): Promise<CloudflareTunnelConnectorStatus> {
    if (this.current.state !== 'starting') return this.current;
    return new Promise<CloudflareTunnelConnectorStatus>((resolveWait) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        this.waiters.delete(onUpdate);
        resolveWait(this.current);
      };
      const onUpdate = (): void => {
        if (this.current.state !== 'starting') finish();
      };
      this.waiters.add(onUpdate);
      const safeTimeoutMs = Number.isFinite(timeoutMs) ? Math.max(10, timeoutMs) : 5_000;
      timer = setTimeout(finish, safeTimeoutMs);
      unrefTimer(timer);
      if (this.current.state !== 'starting') finish();
    });
  }

  async stop(): Promise<CloudflareTunnelConnectorStatus> {
    const stopGen = ++this.lifecycleGen;
    this.lastStopGen = stopGen;
    return this.stopInternal(true, stopGen);
  }

  private async stopInternal(updateStoppedStatus: boolean, expectedGen: number): Promise<CloudflareTunnelConnectorStatus> {
    this.stopping = true;
    this.running = null;
    if (this.restartTimer) {
      const clearTimer = this.options.timers?.clearTimeout ?? clearTimeout;
      clearTimer(this.restartTimer);
      this.restartTimer = null;
    }
    const active = this.child;
    this.child = null;
    const activeProbe = this.probeChild;
    this.probeChild = null;
    // Snapshot and clear per-generation paths BEFORE awaiting child exit so an overlapping
    // start() never has its live token file or ephemeral working dir deleted when this stop resumes.
    const tokenFileToRemove = this.tokenFilePath;
    this.tokenFilePath = null;
    const tokenDirToRemove = this.ephemeralTokenDir;
    this.ephemeralTokenDir = null;
    const workDirToRemove = this.ephemeralWorkDir;
    this.ephemeralWorkDir = null;
    if (active || activeProbe || tokenFileToRemove || tokenDirToRemove || workDirToRemove) {
      let teardown!: Promise<void>;
      teardown = (async () => {
        try {
          const graceMs =
            this.options.stopGraceMs !== undefined && Number.isFinite(this.options.stopGraceMs) && this.options.stopGraceMs >= 0
              ? this.options.stopGraceMs
              : 250;
          const stops: Promise<void>[] = [];
          if (active) {
            stops.push(stopChildGracefully(active, { graceMs }).then(() => undefined));
          }
          if (activeProbe) {
            stops.push(stopChildGracefully(activeProbe, { graceMs }).then(() => undefined));
          }
          if (stops.length > 0) {
            await Promise.allSettled(stops);
          }
        } finally {
          this.removeSnapshottedPaths(tokenFileToRemove, tokenDirToRemove, workDirToRemove);
        }
      })().finally(() => {
        this.activeTeardowns.delete(teardown);
      });
      this.activeTeardowns.add(teardown);
      await teardown;
    }
    while (this.activeTeardowns.size > 0) {
      await Promise.all([...this.activeTeardowns]);
    }
    if (
      updateStoppedStatus
      && this.stopping
      && this.lifecycleGen === this.lastStopGen
      && this.lastStopGen >= expectedGen
      && this.current.state !== 'not-configured'
      && this.current.state !== 'stopped'
    ) {
      this.setStatus({
        state: 'stopped',
        tunnelId: this.current.tunnelId,
        detail: 'cloudflared tunnel connector stopped.',
      });
    }
    return this.current;
  }

  async dispose(): Promise<void> {
    await this.stop();
  }
}
