/**
 * T3-parity Claude Code CLI authentication and multi-account profile isolation.
 *
 * Exact T3 Code (`ClaudeAuth.ts` + `ClaudeHome.ts`) invariants:
 * - Runs the unmodified user-installed `claude auth login --<claudeai|console|sso>`,
 *   `claude auth status --json`, and `claude auth logout`.
 * - NEVER reads, copies, stores, or transmits `~/.claude/.credentials.json` or
 *   macOS Keychain tokens.
 * - Supports multiple isolated Claude accounts via hashed `CLAUDE_CONFIG_DIR`
 *   directories under `<stateDir>/providers/claude/<sha256(profileId)>` (mode 0700),
 *   while leaving `CLAUDE_CONFIG_DIR` unset for the `'default'` profile so macOS
 *   Keychain lookup matches the user's Terminal sign-in.
 * - On POSIX, intercepts the OAuth link via a temporary `BROWSER` helper script
 *   so headless daemons never auto-launch a browser on the host; Desktop/WebUI
 *   opens the validated `https://claude.ai/...` URL and can paste back the
 *   one-time code for remote/code-paste flows.
 */
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { stopAcpChild } from '../acp/protocol.js';
import { spawnContained, type ContainedProcess } from '../runtime/sandbox/contained-spawn.js';
import { summarizeError } from '../utils/error-display.js';
import { sanitizeClaudeHostEnvironment } from './env.js';
import type {
  HarnessAuthFlowPhase,
  HarnessAuthFlowSnapshot,
  HarnessAuthMethodSpec,
} from './types.js';

export const CLAUDE_AUTH_METHODS: readonly HarnessAuthMethodSpec[] = [
  {
    id: 'claudeai',
    name: 'Claude subscription',
    description: 'Use a Claude Pro, Max, Team, or Enterprise plan.',
  },
  {
    id: 'console',
    name: 'Anthropic Console',
    description: 'Use API usage billing from an Anthropic Console account.',
  },
  {
    id: 'sso',
    name: 'Single sign-on',
    description: "Use your organization's SSO.",
  },
] as const;

const CLAUDE_AUTH_METHOD_IDS = new Set(CLAUDE_AUTH_METHODS.map((m) => m.id));
const CLAUDE_SIGN_IN_HOSTS = /(?:^|\.)(?:claude\.ai|claude\.com|anthropic\.com)$/u;
const MAX_URL_LENGTH = 16_384;
const MAX_CODE_LENGTH = 4_096;
const AUTH_FLOW_TTL_MS = 300_000;
const STATUS_TIMEOUT_MS = 30_000;

/** Validate an OAuth sign-in URL emitted or opened by `claude auth login`. */
export function claudeSignInUrl(value: string): string | undefined {
  const text = value.trim();
  if (!text || text.length > MAX_URL_LENGTH || /\s/u.test(text)) return undefined;
  try {
    const url = new URL(text);
    if (
      url.protocol === 'https:'
      && url.username === ''
      && url.password === ''
      && CLAUDE_SIGN_IN_HOSTS.test(url.hostname)
    ) {
      return text;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Resolve an isolated `CLAUDE_CONFIG_DIR` for a named profile ID.
 * Returns `undefined` for `'default'` so `CLAUDE_CONFIG_DIR` stays unset and
 * macOS Keychain lookup matches the user's Terminal `~/.claude` login.
 */
export function resolveClaudeProfileDir(
  stateDir: string,
  profileId: string | undefined,
): string | undefined {
  const normalized = profileId?.trim();
  if (!normalized || normalized === 'default') return undefined;
  const hash = createHash('sha256').update(normalized).digest('hex');
  return join(stateDir, 'providers', 'claude', hash);
}

/** Ensure an isolated Claude profile directory exists with owner-only permissions. */
export function ensureClaudeProfileDir(profileDir: string, platform: NodeJS.Platform = process.platform): string {
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  if (platform !== 'win32') {
    chmodSync(profileDir, 0o700);
  }
  return profileDir;
}

function quoteShellArg(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export interface ClaudeAuthCommandRunner {
  run(input: {
    readonly argv: readonly string[];
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly timeoutMs: number;
  }): Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }>;
  spawn(input: {
    readonly argv: readonly string[];
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
  }): ContainedProcess | Bun.Subprocess;
}

async function drainStreamBounded(
  stream: ReadableStream<Uint8Array> | number | null | undefined,
  maxBytes: number,
  onReader?: (reader: ReadableStreamDefaultReader<Uint8Array>) => void,
): Promise<string> {
  if (!stream || typeof stream === 'number') return '';
  const reader = (stream as unknown as ReadableStream<Uint8Array>).getReader();
  onReader?.(reader);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total < maxBytes) {
        const take = Math.min(value.byteLength, maxBytes - total);
        chunks.push(take === value.byteLength ? value : value.subarray(0, take));
        total += take;
      }
    }
  } catch {
    // Closed on cancellation or termination.
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

const defaultClaudeAuthRunner: ClaudeAuthCommandRunner = {
  async run(input) {
    // Must run with sandboxPolicy: 'host' so macOS Keychain, Linux D-Bus/keyrings,
    // ~/.claude, and isolated <stateDir>/providers/claude/<hash> remain readable.
    const child = spawnContained({
      argv: input.argv,
      cwd: input.cwd,
      env: input.env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      origin: 'project',
      sandboxPolicy: 'host',
      containment: {
        boundary: 'host-allowed',
        network: 'on',
        writable: [input.cwd],
        reason: 'Official Claude Code CLI auth status/logout command',
      },
    });
    const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
    let timedOut = false;
    let resolveTimeout!: () => void;
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      resolveTimeout = () => resolve('timeout');
    });
    const timer = setTimeout(() => {
      timedOut = true;
      for (const r of readers) {
        void r.cancel().catch(() => {});
      }
      resolveTimeout();
    }, input.timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    try {
      const work = Promise.all([
        drainStreamBounded(child.stdout, 64 * 1024, (r) => readers.push(r)),
        drainStreamBounded(child.stderr, 64 * 1024, (r) => readers.push(r)),
        child.exited,
      ]);
      const outcome = await Promise.race([work, timeoutPromise]);
      if (outcome === 'timeout' || timedOut) {
        await stopAcpChild(child).catch(() => {});
        throw new Error(`Claude CLI command timed out after ${input.timeoutMs}ms`);
      }
      const [stdout, stderr, exitCode] = outcome;
      return { exitCode: typeof exitCode === 'number' ? exitCode : null, stdout, stderr };
    } finally {
      clearTimeout(timer);
      if (timedOut) {
        await stopAcpChild(child).catch(() => {});
      }
    }
  },
  spawn(input) {
    return spawnContained({
      argv: input.argv,
      cwd: input.cwd,
      env: input.env,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      origin: 'project',
      sandboxPolicy: 'host',
      containment: {
        boundary: 'host-allowed',
        network: 'on',
        writable: [input.cwd],
        reason: 'Official Claude Code CLI OAuth login flow',
      },
    });
  },
};

export interface ClaudeAuthStatusCheckResult {
  readonly loggedIn: boolean;
  readonly rawError?: string | undefined;
}

/** Run `claude auth status --json` using the profile's sanitized environment. */
export async function checkClaudeAuthStatus(input: {
  readonly binaryPath: string;
  readonly claudeConfigDir?: string | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly runner?: ClaudeAuthCommandRunner | undefined;
  readonly homeDir?: string | undefined;
}): Promise<ClaudeAuthStatusCheckResult> {
  const runner = input.runner ?? defaultClaudeAuthRunner;
  const env = sanitizeClaudeHostEnvironment(input.baseEnv ?? process.env, {
    ...(input.claudeConfigDir !== undefined ? { claudeConfigDir: input.claudeConfigDir } : {}),
  });
  try {
    const result = await runner.run({
      argv: [input.binaryPath, 'auth', 'status', '--json'],
      cwd: input.homeDir ?? homedir(),
      env,
      timeoutMs: STATUS_TIMEOUT_MS,
    });
    if (result.exitCode !== 0) {
      return { loggedIn: false };
    }
    const parsed = JSON.parse(result.stdout.trim()) as { readonly loggedIn?: unknown };
    return { loggedIn: parsed.loggedIn === true };
  } catch (error) {
    return { loggedIn: false, rawError: summarizeError(error) };
  }
}

/** Run `claude auth logout` for the target profile. */
export async function logoutClaudeAuth(input: {
  readonly binaryPath: string;
  readonly claudeConfigDir?: string | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly runner?: ClaudeAuthCommandRunner | undefined;
  readonly homeDir?: string | undefined;
}): Promise<{ readonly ok: boolean; readonly message: string }> {
  const runner = input.runner ?? defaultClaudeAuthRunner;
  const env = sanitizeClaudeHostEnvironment(input.baseEnv ?? process.env, {
    ...(input.claudeConfigDir !== undefined ? { claudeConfigDir: input.claudeConfigDir } : {}),
  });
  try {
    const result = await runner.run({
      argv: [input.binaryPath, 'auth', 'logout'],
      cwd: input.homeDir ?? homedir(),
      env,
      timeoutMs: STATUS_TIMEOUT_MS,
    });
    if (result.exitCode !== 0) {
      return { ok: false, message: result.stderr.trim() || 'Could not sign out of Claude Code.' };
    }
    return { ok: true, message: 'Signed out of Claude Code.' };
  } catch (error) {
    return { ok: false, message: summarizeError(error) };
  }
}

interface ActiveClaudeAuthFlow {
  readonly flowId: string;
  readonly profileId: string;
  readonly methodId: string;
  readonly binaryPath: string;
  readonly claudeConfigDir?: string | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  phase: HarnessAuthFlowPhase;
  authorizationUrl?: string | undefined;
  readonly acceptsCode: boolean;
  message?: string | undefined;
  readonly expiresAt: string;
  codeSubmitted: boolean;
  child: ContainedProcess | Bun.Subprocess | null;
  watcher: FSWatcher | null;
  tempDir: string | null;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
  readers: ReadableStreamDefaultReader<Uint8Array>[];
  rejectPendingUrls: ((error: Error) => void) | null;
  spawned: boolean;
}

export interface ClaudeAuthFlowManagerDeps {
  readonly runner?: ClaudeAuthCommandRunner | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly now?: (() => number) | undefined;
  readonly onChanged?: ((profileId: string) => void) | undefined;
}

export class ClaudeAuthFlowManager {
  private readonly flowsById = new Map<string, ActiveClaudeAuthFlow>();
  private readonly latestFlowByProfile = new Map<string, string>();
  private readonly runner: ClaudeAuthCommandRunner;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;

  constructor(private readonly deps: ClaudeAuthFlowManagerDeps = {}) {
    this.runner = deps.runner ?? defaultClaudeAuthRunner;
    this.platform = deps.platform ?? process.platform;
    this.now = deps.now ?? Date.now;
  }

  private toSnapshot(flow: ActiveClaudeAuthFlow): HarnessAuthFlowSnapshot {
    return {
      flowId: flow.flowId,
      harnessId: 'claude-code',
      profileId: flow.profileId,
      methodId: flow.methodId,
      phase: flow.phase,
      ...(flow.authorizationUrl !== undefined ? { authorizationUrl: flow.authorizationUrl } : {}),
      acceptsCode: flow.acceptsCode,
      ...(flow.message !== undefined ? { message: flow.message } : {}),
      expiresAt: flow.expiresAt,
    };
  }

  getFlow(flowId: string): HarnessAuthFlowSnapshot | null {
    const flow = this.flowsById.get(flowId);
    return flow ? this.toSnapshot(flow) : null;
  }

  getActiveFlowForProfile(profileId = 'default'): HarnessAuthFlowSnapshot | null {
    const id = this.latestFlowByProfile.get(profileId);
    if (!id) return null;
    return this.getFlow(id);
  }

  async startLogin(input: {
    readonly binaryPath: string;
    readonly methodId?: string | undefined;
    readonly profileId?: string | undefined;
    readonly claudeConfigDir?: string | undefined;
    readonly sameMachine?: boolean | undefined;
    readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  }): Promise<HarnessAuthFlowSnapshot> {
    const methodId = (input.methodId?.trim().toLowerCase() || 'claudeai');
    if (!CLAUDE_AUTH_METHOD_IDS.has(methodId)) {
      throw new Error(`Unsupported Claude auth method "${methodId}". Choose one of: claudeai, console, sso.`);
    }
    const profileId = input.profileId?.trim() || 'default';
    // Loop while any flow for this profile is active so concurrent startLogin()
    // calls cannot slip in during `await this.cancel(...)` and get orphaned.
    for (;;) {
      const existingId = this.latestFlowByProfile.get(profileId);
      if (!existingId) break;
      const existing = this.flowsById.get(existingId);
      if (!existing || (existing.phase !== 'starting' && existing.phase !== 'waiting' && existing.phase !== 'verifying')) {
        break;
      }
      await this.cancel(existingId);
    }

    if (input.claudeConfigDir) {
      ensureClaudeProfileDir(input.claudeConfigDir, this.platform);
    }

    const tempDir = mkdtempSync(join(tmpdir(), 'gv-claude-login-'));
    const env = sanitizeClaudeHostEnvironment(input.baseEnv ?? process.env, {
      ...(input.claudeConfigDir !== undefined ? { claudeConfigDir: input.claudeConfigDir } : {}),
    });

    const sameMachine = input.sameMachine !== false;
    const capturesBrowser = this.platform !== 'win32';
    const capturedPath = join(tempDir, 'url');
    const partialPath = join(tempDir, 'url.partial');

    // Keep browser-opened URL (localhost callback for sameMachine) and
    // stdout-printed URL (one-time code paste for remote/Windows) strictly separate
    // to match T3 Code's ClaudeAuth.ts and avoid racing the wrong flow mode.
    let resolveOpenedUrl!: (url: string) => void;
    let rejectOpenedUrl!: (error: Error) => void;
    const openedUrlPromise = new Promise<string>((resolve, reject) => {
      resolveOpenedUrl = resolve;
      rejectOpenedUrl = reject;
    });
    let resolvePrintedUrl!: (url: string) => void;
    let rejectPrintedUrl!: (error: Error) => void;
    const printedUrlPromise = new Promise<string>((resolve, reject) => {
      resolvePrintedUrl = resolve;
      rejectPrintedUrl = reject;
    });
    // Prevent unhandled rejections on whichever promise is not awaited.
    void openedUrlPromise.catch(() => {});
    void printedUrlPromise.catch(() => {});

    let openedResolved = false;
    let printedResolved = false;
    const deliverOpenedUrl = (candidate: string): void => {
      if (openedResolved) return;
      const valid = claudeSignInUrl(candidate);
      if (!valid) return;
      openedResolved = true;
      resolveOpenedUrl(valid);
    };
    const deliverPrintedUrl = (candidate: string): void => {
      if (printedResolved) return;
      const valid = claudeSignInUrl(candidate);
      if (!valid) return;
      printedResolved = true;
      resolvePrintedUrl(valid);
    };
    const rejectPendingUrls = (error: Error): void => {
      if (!openedResolved) {
        openedResolved = true;
        rejectOpenedUrl(error);
      }
      if (!printedResolved) {
        printedResolved = true;
        rejectPrintedUrl(error);
      }
    };

    let watcher: FSWatcher | null = null;
    let capturing = capturesBrowser;
    if (capturing) {
      const helperPath = join(tempDir, 'browser');
      writeFileSync(
        helperPath,
        `#!/bin/sh\nprintf '%s\\n' "$1" > ${quoteShellArg(partialPath)} && mv ${quoteShellArg(partialPath)} ${quoteShellArg(capturedPath)}\n`,
        { mode: 0o700 },
      );
      try {
        watcher = watch(tempDir, () => {
          try {
            const raw = readFileSync(capturedPath, 'utf8');
            deliverOpenedUrl(raw);
          } catch {
            // File not ready yet.
          }
        });
        watcher.on('error', () => {
          // Swallow FSWatcher errors (EMFILE/ENOSPC/dir removal) so daemon never crashes.
          if (watcher) {
            try { watcher.close(); } catch { /* ignore */ }
            watcher = null;
          }
        });
        env['BROWSER'] = helperPath;
      } catch {
        capturing = false;
        env['BROWSER'] = 'true';
      }
    } else {
      env['BROWSER'] = 'true';
    }

    const useOpenedUrl = sameMachine && capturing;
    const targetUrlPromise = useOpenedUrl ? openedUrlPromise : printedUrlPromise;

    const flowId = `claude-auth-${randomUUID().slice(0, 10)}`;
    const flow: ActiveClaudeAuthFlow = {
      flowId,
      profileId,
      methodId,
      binaryPath: input.binaryPath,
      ...(input.claudeConfigDir !== undefined ? { claudeConfigDir: input.claudeConfigDir } : {}),
      ...(input.baseEnv !== undefined ? { baseEnv: input.baseEnv } : {}),
      phase: 'starting',
      acceptsCode: !useOpenedUrl,
      message: 'Starting Claude Code sign-in...',
      expiresAt: new Date(this.now() + AUTH_FLOW_TTL_MS).toISOString(),
      codeSubmitted: false,
      child: null,
      watcher,
      tempDir,
      timeoutTimer: null,
      readers: [],
      rejectPendingUrls,
      spawned: false,
    };
    this.flowsById.set(flowId, flow);
    this.latestFlowByProfile.set(profileId, flowId);

    const cleanupResources = (): void => {
      if (flow.timeoutTimer) {
        clearTimeout(flow.timeoutTimer);
        flow.timeoutTimer = null;
      }
      if (flow.watcher) {
        try { flow.watcher.close(); } catch { /* ignore */ }
        flow.watcher = null;
      }
      for (const reader of flow.readers.splice(0)) {
        void reader.cancel().catch(() => {});
      }
      if (flow.tempDir) {
        try { rmSync(flow.tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
        flow.tempDir = null;
      }
    };

    flow.timeoutTimer = setTimeout(() => {
      if (flow.phase === 'starting' || flow.phase === 'waiting' || flow.phase === 'verifying') {
        flow.phase = 'failed';
        flow.message = 'Claude Code sign-in timed out. Start sign-in again.';
        const timedOutChild = flow.child;
        flow.child = null;
        if (timedOutChild) {
          void stopAcpChild(timedOutChild).catch(() => {});
        }
        rejectPendingUrls(new Error(flow.message));
        cleanupResources();
      }
    }, AUTH_FLOW_TTL_MS);
    (flow.timeoutTimer as unknown as { unref?: () => void }).unref?.();

    let child: ContainedProcess | Bun.Subprocess;
    try {
      child = this.runner.spawn({
        argv: [input.binaryPath, 'auth', 'login', `--${methodId}`],
        cwd: tempDir,
        env,
      });
    } catch (spawnError) {
      flow.phase = 'failed';
      flow.message = `Could not start Claude Code sign-in: ${summarizeError(spawnError)}`;
      rejectPendingUrls(new Error(flow.message));
      cleanupResources();
      return this.toSnapshot(flow);
    }
    flow.child = child;
    flow.spawned = true;

    // Drain stdout and watch for printed https:// sign-in URLs.
    const rawStdout = child.stdout as ReadableStream<Uint8Array> | null | undefined;
    if (rawStdout) {
      void (async () => {
        const reader = rawStdout.getReader();
        flow.readers.push(reader);
        const decoder = new TextDecoder();
        let buf = '';
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            buf += decoder.decode(value, { stream: true });
            const lines = buf.split('\n');
            buf = lines.pop() ?? '';
            for (const line of lines) {
              const trimmed = line.trim();
              if (trimmed.startsWith('https://')) deliverPrintedUrl(trimmed);
            }
          }
          const rest = (buf + decoder.decode()).trim();
          if (rest.startsWith('https://')) deliverPrintedUrl(rest);
        } catch {
          // Stream closed.
        } finally {
          try { reader.releaseLock(); } catch { /* ignore */ }
        }
      })();
    }

    // Drain stderr silently so pipe never backpressures.
    const rawStderr = child.stderr as ReadableStream<Uint8Array> | null | undefined;
    if (rawStderr) {
      void (async () => {
        const reader = rawStderr.getReader();
        flow.readers.push(reader);
        try {
          for (;;) {
            const { done } = await reader.read();
            if (done) break;
          }
        } catch {
          // Closed.
        } finally {
          try { reader.releaseLock(); } catch { /* ignore */ }
        }
      })();
    }

    void child.exited.then(async (code) => {
      flow.child = null;
      cleanupResources();
      if (flow.phase === 'cancelled' || flow.phase === 'failed') {
        rejectPendingUrls(new Error(flow.message ?? 'Claude Code sign-in cancelled.'));
        try { this.deps.onChanged?.(flow.profileId); } catch { /* isolate callback */ }
        return;
      }
      rejectPendingUrls(new Error('Claude Code stopped before it showed a sign-in link.'));
      flow.phase = 'verifying';
      if (code !== 0) {
        flow.phase = 'failed';
        flow.message = 'Claude Code could not finish sign-in. Start sign-in again.';
        try { this.deps.onChanged?.(flow.profileId); } catch { /* isolate callback */ }
        return;
      }
      const status = await checkClaudeAuthStatus({
        binaryPath: flow.binaryPath,
        ...(flow.claudeConfigDir !== undefined ? { claudeConfigDir: flow.claudeConfigDir } : {}),
        ...(flow.baseEnv !== undefined ? { baseEnv: flow.baseEnv } : {}),
        runner: this.runner,
      });
      const currentPhase = flow.phase as HarnessAuthFlowPhase;
      if (currentPhase === 'cancelled' || currentPhase === 'failed') {
        return;
      }
      if (status.loggedIn) {
        flow.phase = 'succeeded';
        flow.authorizationUrl = undefined;
        flow.message = 'Signed in to Claude Code.';
      } else {
        flow.phase = 'failed';
        flow.message = 'Claude Code did not report a signed-in account. Start sign-in again.';
      }
      try { this.deps.onChanged?.(flow.profileId); } catch { /* isolate callback */ }
    }).catch((err: unknown) => {
      flow.child = null;
      cleanupResources();
      if (flow.phase !== 'cancelled') {
        flow.phase = 'failed';
        flow.message = `Claude Code sign-in failed unexpectedly: ${summarizeError(err)}`;
      }
      rejectPendingUrls(new Error(flow.message ?? 'Claude Code sign-in failed.'));
    });

    try {
      const authUrl = await targetUrlPromise;
      if (flow.phase === 'starting') {
        flow.phase = 'waiting';
        flow.authorizationUrl = authUrl;
        flow.message = flow.acceptsCode
          ? 'Open the Claude sign-in link, then paste the one-time code here.'
          : 'Open the Claude sign-in link in your browser to finish signing in.';
      }
      return this.toSnapshot(flow);
    } catch (error) {
      if (flow.phase !== 'cancelled') {
        flow.phase = 'failed';
        flow.message = summarizeError(error);
      }
      const failedChild = flow.child;
      flow.child = null;
      if (failedChild) {
        await stopAcpChild(failedChild).catch(() => {});
      }
      cleanupResources();
      return this.toSnapshot(flow);
    }
  }

  async submitCode(flowId: string, rawCode: string): Promise<HarnessAuthFlowSnapshot> {
    const flow = this.flowsById.get(flowId);
    if (!flow) {
      throw new Error(`Claude auth flow "${flowId}" was not found.`);
    }
    if (!flow.acceptsCode) {
      throw new Error('This Claude Code sign-in completes in your browser and does not accept a pasted code.');
    }
    if (flow.phase !== 'waiting') {
      throw new Error(`Claude auth flow "${flowId}" is not waiting for a code (phase: ${flow.phase}).`);
    }
    if (flow.codeSubmitted) {
      throw new Error('A code was already sent. Start sign-in again to retry.');
    }
    const code = rawCode.trim();
    if (!code || code.length > MAX_CODE_LENGTH || /\s/u.test(code)) {
      throw new Error('Paste the one-time code that claude.ai shows, then try again.');
    }
    const stdinSink = flow.child?.stdin as import('bun').FileSink | null | undefined;
    if (!stdinSink) {
      throw new Error('Claude sign-in process is no longer accepting input. Start sign-in again.');
    }
    // Claim submission synchronously before awaiting I/O so concurrent calls cannot double-write.
    flow.codeSubmitted = true;
    try {
      await Promise.resolve(stdinSink.write(`${code}\n`));
      if (typeof stdinSink.flush === 'function') {
        await Promise.resolve(stdinSink.flush());
      }
    } catch (err) {
      if ((flow.phase as HarnessAuthFlowPhase) === 'waiting') {
        flow.codeSubmitted = false;
      }
      throw err;
    }
    if ((flow.phase as HarnessAuthFlowPhase) === 'waiting') {
      flow.phase = 'verifying';
      flow.message = 'Verifying sign-in code with Claude Code...';
    }
    return this.toSnapshot(flow);
  }

  async cancel(flowId: string): Promise<boolean> {
    const flow = this.flowsById.get(flowId);
    if (!flow) return false;
    flow.phase = 'cancelled';
    flow.authorizationUrl = undefined;
    flow.message = 'Claude Code sign-in cancelled.';
    flow.rejectPendingUrls?.(new Error(flow.message));
    flow.rejectPendingUrls = null;
    const child = flow.child;
    flow.child = null;
    if (child) {
      await stopAcpChild(child).catch(() => {});
    }
    for (const reader of flow.readers.splice(0)) {
      void reader.cancel().catch(() => {});
    }
    if (flow.timeoutTimer) {
      clearTimeout(flow.timeoutTimer);
      flow.timeoutTimer = null;
    }
    if (flow.watcher) {
      try { flow.watcher.close(); } catch { /* ignore */ }
      flow.watcher = null;
    }
    if (flow.tempDir) {
      try { rmSync(flow.tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
      flow.tempDir = null;
    }
    if (flow.spawned) {
      try { this.deps.onChanged?.(flow.profileId); } catch { /* isolate callback */ }
    }
    return true;
  }

  async dispose(): Promise<void> {
    const ids = [...this.flowsById.keys()];
    await Promise.allSettled(ids.map((id) => this.cancel(id)));
    this.flowsById.clear();
    this.latestFlowByProfile.clear();
  }
}
