import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';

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
  // Probe whether user namespaces AND --proc /proc + --unshare-pid/ipc/uts are actually permitted on this Linux host
  try {
    const probe = Bun.spawnSync(
      [found, '--ro-bind', '/', '/', '--proc', '/proc', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--', 'true'],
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

function buildSeatbeltProfile(cwd: string, isolateNetwork: boolean): string {
  const escapedCwd = cwd.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    `(allow file-write* (subpath "${escapedCwd}") (subpath "/tmp") (subpath "/private/tmp") (literal "/dev/null"))`,
    ...(isolateNetwork ? ['(deny network*)'] : []),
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
    return {
      cmd: [
        bwrap,
        '--ro-bind', '/usr', '/usr',
        '--ro-bind', '/bin', '/bin',
        '--ro-bind', '/lib', '/lib',
        ...(existsSync('/lib64') ? ['--ro-bind', '/lib64', '/lib64'] : []),
        '--ro-bind', '/etc', '/etc',
        '--proc', '/proc',
        '--dev', '/dev',
        '--tmpfs', '/tmp',
        '--bind', options.cwd, options.cwd,
        '--chdir', options.cwd,
        '--unshare-pid',
        '--unshare-ipc',
        '--unshare-uts',
        '--die-with-parent',
        ...(options.isolateNetwork ? ['--unshare-net'] : []),
        '--',
        ...argv,
      ],
      sandboxedWithBwrap: true,
      sandboxBackend: 'bwrap',
    };
  }
  if (seatbelt) {
    return {
      cmd: [seatbelt, '-p', buildSeatbeltProfile(options.cwd, Boolean(options.isolateNetwork)), '--', ...argv],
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
    : resolve(options.cwd);
  const env = buildSanitizedEnv(process.env, options.env, options.allowSecretEnvKeys);
  const maxBytes = options.maxOutputBytes ?? 256 * 1024;
  const startedAt = Date.now();

  const { cmd, sandboxedWithBwrap, sandboxBackend } = wrapContainedCommand(argv, {
    cwd,
    useBubblewrap: options.useBubblewrap,
    boundary: options.boundary,
    isolateNetwork: options.isolateNetwork,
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
  let killTimer: ReturnType<typeof setTimeout> | undefined;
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

  const onAbort = (): void => {
    aborted = true;
    terminateProcess();
  };
  if (options.signal) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener('abort', onAbort, { once: true });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  if (options.timeoutMs && options.timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      terminateProcess();
    }, options.timeoutMs);
  }

  try {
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
    options.signal?.removeEventListener('abort', onAbort);
  }
}
