import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import {
  buildClaudeHarnessEnv,
  resolveHarnessBinary,
  type DriverAuthFlowSnapshot,
  type DriverAuthStatus,
} from '@goodvibes/driver-core';
import { runContained, spawnContainedProcess, stopChildGracefully, type ContainedProcessHandle, type ContainedRunResult } from '@goodvibes/sandbox';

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
const ALLOWED_CLAUDE_AUTH_HOST_RE = /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/i;
const URL_EXTRACT_RE = /https:\/\/[^\s"'<>]+/gi;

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
export function resolveClaudeProfileDir(stateDir: string | undefined, profileId?: string): string | undefined {
  const clean = profileId?.trim();
  if (!clean || clean === 'default' || !stateDir?.trim()) {
    return undefined;
  }
  const digest = createHash('sha256').update(clean).digest('hex').slice(0, 32);
  const resolvedState = resolve(stateDir);
  const home = homedir();
  const gvRoot = home ? resolve(home, '.goodvibes') : '';
  const relToGv = gvRoot ? relative(gvRoot, resolvedState) : '..';
  const insideGoodVibes = Boolean(gvRoot && (relToGv === '' || (!relToGv.startsWith('..') && !isAbsolute(relToGv))));
  const dir = insideGoodVibes
    ? resolve(join(home, '.cache', 'goodvibes-harness-profiles', 'claude', digest))
    : resolve(join(resolvedState, 'providers', 'claude', digest));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Validate a Claude OAuth sign-in URL (`https:` only, no userinfo, allowed Anthropic/Claude host, <=16 KiB). */
export function claudeSignInUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SIGNIN_URL_CHARS) return null;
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
  const cwd = options?.cwd ?? process.cwd();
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
        const parsed = JSON.parse(rawOut) as Record<string, unknown>;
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
      } catch {
        // Fall through to exit-code reporting
      }
    }
    return {
      driverId: 'claude-code',
      loggedIn: false,
      supported: true,
      detail: res.stderr.trim() || `claude auth status exited ${res.exitCode}`,
    };
  } catch (err) {
    return {
      driverId: 'claude-code',
      loggedIn: false,
      supported: true,
      detail: err instanceof Error ? err.message : String(err),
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
  const cwd = options?.cwd ?? process.cwd();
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
    return {
      ok: res.exitCode === 0 && !res.timedOut,
      detail: (res.stdout.trim() || res.stderr.trim()) || undefined,
    };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

interface ActiveAuthFlow {
  snapshot: DriverAuthFlowSnapshot;
  readonly proc: Pick<ContainedProcessHandle, 'stdin' | 'stdout' | 'stderr' | 'exited' | 'kill'>;
  readonly tempDir?: string | undefined;
  watcher?: FSWatcher | undefined;
  readonly ttlTimer: ReturnType<typeof setTimeout>;
  finishedAt?: number | undefined;
  codeSubmitted: boolean;
  cleanedUp: boolean;
}

export class ClaudeAuthFlowManager {
  private readonly flows = new Map<string, ActiveAuthFlow>();

  constructor(private readonly options?: {
    readonly binaryPath?: string | undefined;
    readonly stateDir?: string | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly runImpl?: ClaudeCommandRunner | undefined;
    readonly spawnImpl?: ClaudeAuthSpawnFn | undefined;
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
    try { flow.watcher?.close(); } catch { /* ignore */ }
    if (flow.tempDir) {
      try { rmSync(flow.tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  async startLogin(input?: {
    readonly method?: string | undefined;
    readonly profileId?: string | undefined;
    readonly claudeConfigDir?: string | undefined;
    readonly remote?: boolean | undefined;
    readonly cwd?: string | undefined;
  }): Promise<DriverAuthFlowSnapshot> {
    this.pruneFinishedFlows();
    const rawMethod = (input?.method ?? 'claudeai').trim().toLowerCase();
    const method: ClaudeAuthMethod = (CLAUDE_AUTH_METHODS as readonly string[]).includes(rawMethod)
      ? (rawMethod as ClaudeAuthMethod)
      : 'claudeai';
    const flowId = `claude_auth_${randomUUID().slice(0, 12)}`;
    const configDir = input?.claudeConfigDir ?? resolveClaudeProfileDir(this.options?.stateDir, input?.profileId);
    const bin = this.options?.binaryPath ?? resolveHarnessBinary('claude', { env: this.options?.env }) ?? 'claude';
    const cwd = input?.cwd ?? process.cwd();
    const useRemoteCodeMode = Boolean(input?.remote) || process.platform === 'win32';

    let tempDir: string | undefined;
    let urlFile: string | undefined;
    let watcher: FSWatcher | undefined;
    let browserEnv = 'true';
    let flowRef: ActiveAuthFlow | null = null;
    let earlyCapturedUrl: string | null = null;

    const captureUrl = (rawUrl: string): void => {
      const valid = claudeSignInUrl(rawUrl);
      if (!valid) return;
      if (!flowRef) {
        earlyCapturedUrl = valid;
        return;
      }
      if (flowRef.snapshot.status === 'awaiting_url' || flowRef.snapshot.status === 'pending') {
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
        captureUrl(readFileSync(urlFile, 'utf8'));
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
    (ttlTimer as unknown as { unref?: () => void }).unref?.();

    const flow: ActiveAuthFlow = {
      snapshot: initial,
      proc,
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
      let tail = '';
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value) continue;
          tail = `${tail}${decoder.decode(value, { stream: true })}`.slice(-32_768);
          for (const m of tail.matchAll(URL_EXTRACT_RE)) {
            if (m[0]) captureUrl(m[0]);
          }
        }
      } catch {
        // stream closed
      } finally {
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
        flow.snapshot = verified.loggedIn
          ? { ...flow.snapshot, status: 'succeeded' }
          : { ...flow.snapshot, status: 'failed', error: verified.detail ?? 'Login process exited 0 but auth status remained logged out' };
      } else {
        flow.snapshot = { ...flow.snapshot, status: 'failed', error: `claude auth login exited with code ${code}` };
      }
    }).catch((err: unknown) => {
      this.cleanupFlow(flow);
      flow.finishedAt = Date.now();
      if (flow.snapshot.status !== 'cancelled') {
        flow.snapshot = { ...flow.snapshot, status: 'failed', error: err instanceof Error ? err.message : String(err) };
      }
    });

    return flow.snapshot;
  }

  async submitCode(flowId: string, code: string): Promise<DriverAuthFlowSnapshot> {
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
    flow.codeSubmitted = true;
    flow.snapshot = { ...flow.snapshot, status: 'pending' };
    flow.proc.stdin?.write(`${clean}\n`);
    return flow.snapshot;
  }

  async cancel(flowId: string): Promise<boolean> {
    const flow = this.flows.get(flowId);
    if (!flow) return false;
    flow.snapshot = { ...flow.snapshot, status: 'cancelled' };
    flow.finishedAt = Date.now();
    this.cleanupFlow(flow);
    await stopChildGracefully(flow.proc, { graceMs: 250, forcedExitMs: 2_000 });
    return true;
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.flows.keys()].map((id) => this.cancel(id)));
    this.flows.clear();
  }
}
