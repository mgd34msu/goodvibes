import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  buildClaudeHarnessEnv,
  redactLocalText,
  resolveHarnessBinary,
  resolvePathPreservingSymlinksBeforeDotDot,
  resolveSafeProbeCwd,
  type DriverAuthFlowSnapshot,
  type DriverAuthStatus,
} from '@goodvibes/driver-core';
import {
  listGoodVibesProductHomes,
  runContained,
  spawnContainedProcess,
  stopChildGracefully,
  type ContainedProcessHandle,
  type ContainedRunResult,
} from '@goodvibes/sandbox';
import { unrefTimer } from '@goodvibes/contracts';

/**
 * Claude Code CLI Authentication, Profile Isolation & In-App OAuth Login Manager
 * lifted from `main@0793f5bee:harnesses/claude-auth.ts`:
 * - `resolveClaudeProfileDir`: returns `undefined` for `'default'` (preserving macOS Keychain `~/.claude` lookup),
 *   else `<stateDir>/providers/claude/<sha256(profileId)>` (mode `0o700`).
 * - `claudeSignInUrl`: strictly validates `https://` URLs with no credentials, hostname ending in
 *   `claude.ai | claude.com | anthropic.com`, max 16,384 chars.
 * - `checkClaudeAuthStatus`: runs `claude auth status --json` (30s timeout, 64 KiB cap, sanitized env).
 * - `logoutClaudeAuth`: runs `claude auth logout` (30s timeout, sanitized env).
 * - `ClaudeAuthFlowManager`: POSIX `BROWSER` helper script + `fs.watch` (same-machine) OR `BROWSER=true`
 *   printed URL + `submitCode` (remote/Windows), single-submission guard, 300s TTL, graceful stop.
 */

export const CLAUDE_AUTH_METHODS = ['claudeai', 'console', 'sso'] as const;
export type ClaudeAuthMethod = (typeof CLAUDE_AUTH_METHODS)[number];

const AUTH_CMD_TIMEOUT_MS = 30_000;
const AUTH_CMD_MAX_BYTES = 64 * 1024;
const AUTH_FLOW_TTL_MS = 300_000;
const FINISHED_FLOW_TTL_MS = 300_000;
const MAX_AUTH_CODE_CHARS = 4_096;
const MAX_SIGNIN_URL_CHARS = 16_384;
const MAX_AUTH_ERROR_CHARS = 512;

function sanitizeDriverErrorText(raw: unknown): string {
  const str = raw instanceof Error ? raw.message : String(raw ?? '');
  const redacted = redactLocalText(str).trim();
  return redacted.length <= MAX_AUTH_ERROR_CHARS ? redacted : `${redacted.slice(0, MAX_AUTH_ERROR_CHARS - 3)}...`;
}
const ALLOWED_CLAUDE_AUTH_HOST_RE = /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/i;
const URL_EXTRACT_RE = /https:\/\/[^\s"'<>\x00-\x1f\x7f]+/gi;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const OSC8_HYPERLINK_RE = /\x1b\]8;[^;\x07\x1b]*;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_ESC_RE = /\x1b[@-Z\\-_]/g;

function stripTerminalEscapesForUrlScan(text: string): string {
  return text
    .replace(OSC8_HYPERLINK_RE, (_m, url: string) => (url ? ` ${url} ` : ' '))
    .replace(ANSI_OSC_RE, ' ')
    .replace(ANSI_CSI_RE, ' ')
    .replace(ANSI_ESC_RE, ' ');
}

export type ClaudeCommandRunner = (
  argv: readonly string[],
  opts: { readonly cwd: string; readonly env: Record<string, string>; readonly timeoutMs: number; readonly maxOutputBytes: number },
) => Promise<Pick<ContainedRunResult, 'exitCode' | 'stdout' | 'stderr' | 'timedOut'>>;

export type ClaudeAuthSpawnFn = (
  argv: readonly string[],
  opts: { readonly cwd: string; readonly env: Record<string, string> },
) => Pick<ContainedProcessHandle, 'stdin' | 'stdout' | 'stderr' | 'exited' | 'kill'>;

/**
 * Resolve isolated Claude config dir for a named profile.
 * Returns `undefined` for `'default'` so `CLAUDE_CONFIG_DIR` is omitted and macOS Keychain
 * lookup for default `~/.claude` continues working seamlessly.
 * When `stateDir` resolves inside `~/.goodvibes`, places the isolated profile directory under
 * `<homedir>/.cache/goodvibes-harness-profiles/claude/<sha256>` (mode `0o700`) so OS sandboxes
 * (`bwrap`/Seatbelt) can bind ONLY that profile dir without ever exposing `~/.goodvibes`.
 */
export function resolveClaudeProfileDir(
  stateDir: string | undefined,
  profileId?: string,
  options?: { readonly create?: boolean | undefined },
): string | undefined {
  const clean = profileId?.trim();
  if (!clean || clean === 'default' || !stateDir?.trim()) {
    return undefined;
  }
  const digest = createHash('sha256').update(clean).digest('hex').slice(0, 32);
  const resolvedState = resolvePathPreservingSymlinksBeforeDotDot(stateDir.trim());
  const home = homedir();
  const gvHomes = listGoodVibesProductHomes(home).map((h) => resolvePathPreservingSymlinksBeforeDotDot(h));
  const insideGoodVibes = gvHomes.some((gvRoot) => {
    const relToGv = relative(gvRoot, resolvedState);
    return relToGv === '' || (relToGv !== '..' && !relToGv.startsWith(`..${sep}`) && !isAbsolute(relToGv));
  });
  const dir = insideGoodVibes && home
    ? resolve(join(home, '.cache', 'goodvibes-harness-profiles', 'claude', digest))
    : resolve(join(resolvedState, 'providers', 'claude', digest));
  if (options?.create !== false) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

/** Validate a Claude OAuth sign-in URL (`https:` only, no userinfo/control chars, allowed Anthropic/Claude host, <=16 KiB). */
export function claudeSignInUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SIGNIN_URL_CHARS) return null;
  if (CONTROL_CHAR_RE.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_CLAUDE_AUTH_HOST_RE.test(host)) return null;
  return parsed.toString();
}

export async function checkClaudeAuthStatus(options?: {
  readonly binaryPath?: string | undefined;
  readonly claudeConfigDir?: string | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly runImpl?: ClaudeCommandRunner | undefined;
}): Promise<DriverAuthStatus> {
  const bin = options?.binaryPath ?? resolveHarnessBinary('claude', { env: options?.env }) ?? 'claude';
  const env = buildClaudeHarnessEnv(options?.env ?? process.env, { claudeConfigDir: options?.claudeConfigDir });
  const cwd = resolveSafeProbeCwd(options?.cwd);
  const runner: ClaudeCommandRunner = options?.runImpl ?? (async (argv, opts) =>
    runContained(argv, {
      cwd: opts.cwd,
      env: opts.env,
      replaceEnv: true,
      timeoutMs: opts.timeoutMs,
      maxOutputBytes: opts.maxOutputBytes,
      useBubblewrap: false,
    })
  );
  try {
    const res = await runner([bin, 'auth', 'status', '--json'], {
      cwd,
      env,
      timeoutMs: AUTH_CMD_TIMEOUT_MS,
      maxOutputBytes: AUTH_CMD_MAX_BYTES,
    });
    if (res.timedOut) {
      return { driverId: 'claude-code', loggedIn: false, supported: true, detail: 'claude auth status timed out' };
    }
    const rawOut = res.stdout.trim();
    if (rawOut) {
      try {
        const rawParsed: unknown = JSON.parse(rawOut);
        if (rawParsed && typeof rawParsed === 'object' && !Array.isArray(rawParsed)) {
          const parsed = rawParsed as Record<string, unknown>;
          const loggedIn = parsed['loggedIn'] === true;
          return {
            driverId: 'claude-code',
            loggedIn,
            supported: true,
            ...(typeof parsed['email'] === 'string' ? { email: parsed['email'] } : {}),
            ...(typeof parsed['subscriptionType'] === 'string' ? { subscriptionType: parsed['subscriptionType'] } : {}),
            ...(typeof parsed['planLabel'] === 'string' ? { planLabel: parsed['planLabel'] } : {}),
            ...(typeof parsed['authMethod'] === 'string' && !loggedIn ? { detail: `authMethod=${parsed['authMethod']}` } : {}),
          };
        }
      } catch {
        // Fall through to exit-code reporting
      }
    }
    const errDetail = res.stderr.trim()
      ? sanitizeDriverErrorText(res.stderr)
      : `claude auth status exited ${res.exitCode}`;
    return {
      driverId: 'claude-code',
      loggedIn: false,
      supported: true,
      detail: errDetail,
    };
  } catch (err) {
    return {
      driverId: 'claude-code',
      loggedIn: false,
      supported: true,
      detail: sanitizeDriverErrorText(err),
    };
  }
}

export async function logoutClaudeAuth(options?: {
  readonly binaryPath?: string | undefined;
  readonly claudeConfigDir?: string | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly runImpl?: ClaudeCommandRunner | undefined;
}): Promise<{ readonly ok: boolean; readonly detail?: string | undefined }> {
  const bin = options?.binaryPath ?? resolveHarnessBinary('claude', { env: options?.env }) ?? 'claude';
  const env = buildClaudeHarnessEnv(options?.env ?? process.env, { claudeConfigDir: options?.claudeConfigDir });
  const cwd = resolveSafeProbeCwd(options?.cwd);
  const runner: ClaudeCommandRunner = options?.runImpl ?? (async (argv, opts) =>
    runContained(argv, {
      cwd: opts.cwd,
      env: opts.env,
      replaceEnv: true,
      timeoutMs: opts.timeoutMs,
      maxOutputBytes: opts.maxOutputBytes,
      useBubblewrap: false,
    })
  );
  try {
    const res = await runner([bin, 'auth', 'logout'], {
      cwd,
      env,
      timeoutMs: AUTH_CMD_TIMEOUT_MS,
      maxOutputBytes: AUTH_CMD_MAX_BYTES,
    });
    const rawDetail = res.stdout.trim() || res.stderr.trim();
    return {
      ok: res.exitCode === 0 && !res.timedOut,
      detail: rawDetail ? sanitizeDriverErrorText(rawDetail) : undefined,
    };
  } catch (err) {
    return { ok: false, detail: sanitizeDriverErrorText(err) };
  }
}

interface ActiveAuthFlow {
  snapshot: DriverAuthFlowSnapshot;
  readonly profileKey: string;
  readonly proc: Pick<ContainedProcessHandle, 'stdin' | 'stdout' | 'stderr' | 'exited' | 'kill'>;
  readonly streamAbort: AbortController;
  readonly tempDir?: string | undefined;
  watcher?: FSWatcher | undefined;
  readonly ttlTimer: ReturnType<typeof setTimeout>;
  teardownPromise?: Promise<void> | undefined;
  finishedAt?: number | undefined;
  codeSubmitted: boolean;
  cleanedUp: boolean;
}

export class ClaudeAuthFlowManager {
  private readonly flows = new Map<string, ActiveAuthFlow>();
  private readonly profileLocks = new Map<string, Promise<void>>();
  private disposed = false;

  constructor(private readonly options?: {
    readonly binaryPath?: string | undefined;
    readonly stateDir?: string | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly runImpl?: ClaudeCommandRunner | undefined;
    readonly spawnImpl?: ClaudeAuthSpawnFn | undefined;
    readonly onChanged?: ((profileId?: string) => void) | undefined;
  }) {}

  private pruneFinishedFlows(): void {
    const now = Date.now();
    for (const [id, flow] of this.flows.entries()) {
      if (flow.finishedAt !== undefined && now - flow.finishedAt > FINISHED_FLOW_TTL_MS) {
        this.flows.delete(id);
      }
    }
  }

  getFlow(flowId: string): DriverAuthFlowSnapshot | undefined {
    this.pruneFinishedFlows();
    return this.flows.get(flowId)?.snapshot;
  }

  private cleanupFlow(flow: ActiveAuthFlow): void {
    if (flow.cleanedUp) return;
    flow.cleanedUp = true;
    clearTimeout(flow.ttlTimer);
    flow.streamAbort.abort();
    try { flow.watcher?.close(); } catch { /* ignore */ }
    if (flow.tempDir) {
      try { rmSync(flow.tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  private async withProfileLock<T>(profileKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.profileLocks.get(profileKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const chained = prev.then(() => gate);
    this.profileLocks.set(profileKey, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.profileLocks.get(profileKey) === chained) {
        this.profileLocks.delete(profileKey);
      }
    }
  }

  async startLogin(input?: {
    readonly method?: string | undefined;
    readonly profileId?: string | undefined;
    readonly claudeConfigDir?: string | undefined;
    readonly remote?: boolean | undefined;
    readonly cwd?: string | undefined;
  }): Promise<DriverAuthFlowSnapshot> {
    if (this.disposed) {
      throw new Error('Claude auth flow manager is disposed');
    }
    const profileKey = input?.profileId?.trim() || 'default';
    return this.withProfileLock(profileKey, async () => {
      if (this.disposed) {
        throw new Error('Claude auth flow manager is disposed');
      }
      this.pruneFinishedFlows();
      // Cancel any existing active login flow for the same profile and wait for any in-flight
      // teardown to complete BEFORE spawning a new `claude auth login` against the same config dir.
      for (const [existingId, existingFlow] of [...this.flows.entries()]) {
        if (existingFlow.profileKey !== profileKey) continue;
        if (
          existingFlow.snapshot.status !== 'succeeded'
          && existingFlow.snapshot.status !== 'failed'
          && existingFlow.snapshot.status !== 'cancelled'
        ) {
          await this.cancel(existingId);
        } else if (existingFlow.teardownPromise) {
          await existingFlow.teardownPromise;
        }
      }
      if (this.disposed) {
        throw new Error('Claude auth flow manager is disposed');
      }
      return this.spawnLoginFlow(profileKey, input);
    });
  }

  private spawnLoginFlow(
    profileKey: string,
    input?: {
      readonly method?: string | undefined;
      readonly profileId?: string | undefined;
      readonly claudeConfigDir?: string | undefined;
      readonly remote?: boolean | undefined;
      readonly cwd?: string | undefined;
    },
  ): DriverAuthFlowSnapshot {
    const rawMethod = (input?.method ?? 'claudeai').trim().toLowerCase();
    const method: ClaudeAuthMethod = (CLAUDE_AUTH_METHODS as readonly string[]).includes(rawMethod)
      ? (rawMethod as ClaudeAuthMethod)
      : 'claudeai';
    const flowId = `claude_auth_${randomUUID().slice(0, 12)}`;
    const configDir = input?.claudeConfigDir ?? resolveClaudeProfileDir(this.options?.stateDir, input?.profileId);
    const bin = this.options?.binaryPath ?? resolveHarnessBinary('claude', { env: this.options?.env }) ?? 'claude';
    const cwd = resolveSafeProbeCwd(input?.cwd);
    const useRemoteCodeMode = Boolean(input?.remote) || process.platform === 'win32';

    let tempDir: string | undefined;
    let urlFile: string | undefined;
    let watcher: FSWatcher | undefined;
    let browserEnv = 'true';
    let flowRef: ActiveAuthFlow | null = null;
    let earlyCapturedUrl: string | null = null;
    let browserUrlCaptured = false;

    const captureUrl = (rawUrl: string, source: 'browser' | 'stream'): void => {
      const valid = claudeSignInUrl(rawUrl);
      if (!valid) return;
      if (source === 'stream' && browserUrlCaptured) return;
      if (source === 'browser') {
        browserUrlCaptured = true;
      }
      if (!flowRef) {
        earlyCapturedUrl = valid;
        return;
      }
      const status = flowRef.snapshot.status;
      if (status === 'succeeded' || status === 'failed' || status === 'cancelled') return;
      if (source === 'browser' || status === 'awaiting_url' || !flowRef.snapshot.authUrl) {
        flowRef.snapshot = {
          ...flowRef.snapshot,
          authUrl: valid,
          status: useRemoteCodeMode ? 'awaiting_code' : 'pending',
        };
      }
    };

    const readUrlFileIfPresent = (): void => {
      if (!urlFile || !existsSync(urlFile)) return;
      try {
        captureUrl(readFileSync(urlFile, 'utf8'), 'browser');
      } catch {
        // ignore transient read race
      }
    };

    if (!useRemoteCodeMode) {
      tempDir = mkdtempSync(join(tmpdir(), 'gv-claude-auth-'));
      chmodSync(tempDir, 0o700);
      urlFile = join(tempDir, 'url');
      const partialFile = join(tempDir, 'url.partial');
      const helperScript = join(tempDir, 'browser-capture.sh');
      writeFileSync(
        helperScript,
        `#!/bin/sh\nprintf '%s' "$1" > '${partialFile.replace(/'/g, "'\\''")}' && mv '${partialFile.replace(/'/g, "'\\''")}' '${urlFile.replace(/'/g, "'\\''")}'\n`,
        { encoding: 'utf8', mode: 0o700 },
      );
      browserEnv = helperScript;
      // Attach fs.watch BEFORE spawning so a fast BROWSER helper cannot race past watcher registration
      try {
        watcher = watch(tempDir, () => {
          readUrlFileIfPresent();
        });
        watcher.on('error', () => {
          // Guard against unhandled EventEmitter 'error' crashing the daemon
        });
      } catch {
        // Fallback to stdout URL extraction below
      }
    }

    const env = buildClaudeHarnessEnv(this.options?.env ?? process.env, {
      claudeConfigDir: configDir,
      extraOverrides: { BROWSER: browserEnv },
    });

    const args = ['auth', 'login', ...(method === 'console' ? ['--console'] : method === 'sso' ? ['--sso'] : [])];
    let proc: Pick<ContainedProcessHandle, 'stdin' | 'stdout' | 'stderr' | 'exited' | 'kill'>;
    try {
      proc = this.options?.spawnImpl
        ? this.options.spawnImpl([bin, ...args], { cwd, env })
        : spawnContainedProcess([bin, ...args], {
            cwd,
            env,
            sandboxPolicy: 'host',
            stdin: 'pipe',
            stdout: 'pipe',
            stderr: 'pipe',
          });
    } catch (err) {
      try { watcher?.close(); } catch { /* ignore */ }
      if (tempDir) {
        try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      throw err;
    }

    const initial: DriverAuthFlowSnapshot = {
      flowId,
      driverId: 'claude-code',
      method,
      status: earlyCapturedUrl ? (useRemoteCodeMode ? 'awaiting_code' : 'pending') : 'awaiting_url',
      ...(earlyCapturedUrl ? { authUrl: earlyCapturedUrl } : {}),
      acceptsCode: useRemoteCodeMode,
      startedAt: Date.now(),
    };

    const ttlTimer = setTimeout(() => {
      void this.cancel(flowId);
    }, AUTH_FLOW_TTL_MS);
    unrefTimer(ttlTimer);

    const streamAbort = new AbortController();
    const flow: ActiveAuthFlow = {
      snapshot: initial,
      profileKey,
      proc,
      streamAbort,
      tempDir,
      watcher,
      ttlTimer,
      codeSubmitted: false,
      cleanedUp: false,
    };
    flowRef = flow;
    this.flows.set(flowId, flow);

    // Immediately check urlFile in case the helper wrote before flowRef was bound
    readUrlFileIfPresent();

    const scanStream = async (stream?: ReadableStream<Uint8Array>): Promise<void> => {
      if (!stream) return;
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let lineBuf = '';
      const onStreamAbort = (): void => {
        void reader.cancel().catch(() => {});
      };
      if (streamAbort.signal.aborted) {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
        return;
      }
      streamAbort.signal.addEventListener('abort', onStreamAbort, { once: true });
      const scanText = (text: string, allowTrailingMatch: boolean): void => {
        const cleaned = stripTerminalEscapesForUrlScan(text);
        for (const m of cleaned.matchAll(URL_EXTRACT_RE)) {
          if (!m[0]) continue;
          const endIdx = (m.index ?? 0) + m[0].length;
          // If this line has no terminating newline yet and the URL touches the very end of the
          // current chunk, wait for the next chunk/delimiter/EOF so we never capture a truncated URL.
          if (!allowTrailingMatch && endIdx >= cleaned.length) continue;
          captureUrl(m[0], 'stream');
        }
      };
      try {
        while (!streamAbort.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) {
            const rem = `${lineBuf}${decoder.decode()}`;
            if (rem.length > 0) scanText(rem, true);
            break;
          }
          if (!value) continue;
          lineBuf += decoder.decode(value, { stream: true });
          const lines = lineBuf.split('\n');
          lineBuf = (lines.pop() ?? '').slice(-32_768);
          for (const line of lines) {
            if (line.length > 0) scanText(line, true);
          }
          if (lineBuf.length > 0) {
            scanText(lineBuf, false);
          }
        }
      } catch {
        // stream closed
      } finally {
        streamAbort.signal.removeEventListener('abort', onStreamAbort);
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    };
    void scanStream(proc.stdout);
    void scanStream(proc.stderr);

    void proc.exited.then(async (code) => {
      this.cleanupFlow(flow);
      flow.finishedAt = Date.now();
      if (flow.snapshot.status === 'cancelled') return;
      if (code === 0) {
        const verified = await checkClaudeAuthStatus({
          binaryPath: bin,
          claudeConfigDir: configDir,
          cwd,
          env: this.options?.env,
          runImpl: this.options?.runImpl,
        });
        // Re-check cancellation AFTER async verification so cancel() is never overwritten
        if ((flow.snapshot as DriverAuthFlowSnapshot).status === 'cancelled') return;
        flow.snapshot = verified.loggedIn
          ? { ...flow.snapshot, status: 'succeeded' }
          : { ...flow.snapshot, status: 'failed', error: sanitizeDriverErrorText(verified.detail ?? 'Login process exited 0 but auth status remained logged out') };
        if (verified.loggedIn) {
          try { this.options?.onChanged?.(input?.profileId); } catch { /* ignore */ }
        }
      } else {
        flow.snapshot = { ...flow.snapshot, status: 'failed', error: `claude auth login exited with code ${code}` };
      }
    }).catch((err: unknown) => {
      this.cleanupFlow(flow);
      flow.finishedAt = Date.now();
      if (flow.snapshot.status !== 'cancelled') {
        flow.snapshot = { ...flow.snapshot, status: 'failed', error: sanitizeDriverErrorText(err) };
      }
    });

    return flow.snapshot;
  }

  async submitCode(flowId: string, code: string): Promise<DriverAuthFlowSnapshot> {
    if (this.disposed) {
      throw new Error('Claude auth flow manager is disposed');
    }
    const flow = this.flows.get(flowId);
    if (!flow) throw new Error(`Unknown Claude auth flow: ${flowId}`);
    if (
      flow.snapshot.status === 'succeeded'
      || flow.snapshot.status === 'failed'
      || flow.snapshot.status === 'cancelled'
    ) {
      throw new Error(`Claude auth flow "${flowId}" is already ${flow.snapshot.status}`);
    }
    if (!flow.snapshot.acceptsCode) {
      throw new Error(`Claude auth flow "${flowId}" does not accept pasted codes`);
    }
    if (flow.codeSubmitted) {
      throw new Error(`Code already submitted for Claude auth flow "${flowId}"`);
    }
    if (code.length > MAX_AUTH_CODE_CHARS) {
      throw new Error(`Authorization code exceeds maximum length (${MAX_AUTH_CODE_CHARS} chars)`);
    }
    const clean = code.replace(/[\r\n]+/g, '').trim();
    if (!clean) throw new Error('Authorization code cannot be empty');
    if (!flow.proc.stdin) {
      throw new Error(`Claude auth flow "${flowId}" stdin pipe is unavailable`);
    }
    flow.proc.stdin.write(`${clean}\n`);
    flow.codeSubmitted = true;
    flow.snapshot = { ...flow.snapshot, status: 'pending' };
    return flow.snapshot;
  }

  async cancel(flowId: string): Promise<boolean> {
    const flow = this.flows.get(flowId);
    if (!flow) return false;
    if (flow.teardownPromise) {
      await flow.teardownPromise;
      return false;
    }
    if (
      flow.snapshot.status === 'succeeded'
      || flow.snapshot.status === 'failed'
      || flow.snapshot.status === 'cancelled'
    ) {
      return false;
    }
    flow.snapshot = { ...flow.snapshot, status: 'cancelled' };
    flow.finishedAt = Date.now();
    this.cleanupFlow(flow);
    const teardown = stopChildGracefully(flow.proc, { graceMs: 250, forcedExitMs: 2_000 })
      .catch(() => {})
      .finally(() => {
        if (flow.teardownPromise === teardown) {
          flow.teardownPromise = undefined;
        }
      });
    flow.teardownPromise = teardown;
    await teardown;
    return true;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    while (true) {
      const ids = [...this.flows.keys()];
      if (ids.length > 0) {
        await Promise.all(ids.map((id) => this.cancel(id)));
      }
      const pendingLocks = [...this.profileLocks.values()];
      if (pendingLocks.length === 0) break;
      await Promise.allSettled(pendingLocks);
    }
    await Promise.all([...this.flows.keys()].map((id) => this.cancel(id)));
    this.flows.clear();
  }
}
