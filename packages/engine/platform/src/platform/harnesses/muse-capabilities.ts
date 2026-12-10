/**
 * T3-parity Muse Code CLI capabilities, version check, model catalog probe,
 * and subscription quota normalization.
 *
 * Matches T3 Code's `@t3tools/provider-muse` (`status.ts`, `modelCatalog.ts`,
 * `usageLimits.ts`, `maintenance.ts`, `sdk.ts`):
 * - Checks installed `muse` CLI via `muse --version` with `MUSE_NO_AUTO_UPDATE=1`
 *   and `META_API_KEY` stripped (never mutating HOME, never sandboxing host keyring).
 * - Discovers live Meta AI / Muse models by launching a short-lived read-only
 *   MSP host (`muse serve --disable-shell --disable-write --no-session-log`)
 *   via `@muse-code/sdk` `spawnMspConnection`, calling `model/list`, validating
 *   `providerId === 'meta'`, and closing the host unconditionally.
 * - Normalizes streamed MSP `usage/changed` payloads into GoodVibes
 *   `HarnessUsageLimits` (`session` + `weekly` windows) and detects HTTP 429
 *   usage-limit refusals with accurate reset timestamps.
 */
import {
  spawnMspConnection,
  type Connection,
  type ProcessExit,
  type SpawnedMspConnection,
  type SpawnMspConnectionOptions,
} from '@muse-code/sdk';
import { stopAcpChild } from '../acp/protocol.js';
import { spawnContained } from '../runtime/sandbox/contained-spawn.js';
import { summarizeError } from '../utils/error-display.js';
import { sanitizeMuseHostEnvironment } from './env.js';
import type {
  HarnessDiscoveredModel,
  HarnessUsageLimits,
  HarnessUsageWindow,
} from './types.js';

/** The latest instant a JavaScript Date holds; formatting a later one throws. */
export const MUSE_LATEST_DATE_MS = 8.64e15;

export const MUSE_REASONING_EFFORTS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
] as const;

export type MuseReasoningEffort = (typeof MUSE_REASONING_EFFORTS)[number];

const MUSE_REASONING_EFFORT_SET: ReadonlySet<string> = new Set(MUSE_REASONING_EFFORTS);
const FALLBACK_MUSE_EFFORTS: readonly MuseReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const FALLBACK_MUSE_DEFAULT_EFFORT: MuseReasoningEffort = 'high';

const DEFAULT_VERSION_TIMEOUT_MS = 8_000;
const DEFAULT_MODEL_PROBE_TIMEOUT_MS = 12_000;
const MAX_VERSION_CAPTURE_BYTES = 16_384;

export interface MuseSubscriptionUsagePayload {
  readonly observedAtMs: number;
  readonly tier: string;
  readonly window: {
    readonly usedPercent: number;
    readonly windowDurationMins: number;
    readonly resetsAtMs: number;
  };
  readonly weekly: {
    readonly usedPercent: number;
    readonly resetsAtMs: number;
  };
}

export interface MuseHostLike {
  readonly connection: Pick<
    Connection,
    | 'command'
    | 'request'
    | 'mintCommandId'
    | 'onNotification'
    | 'onServerRequest'
    | 'onProtocolError'
    | 'closed'
  >;
  readonly initializeResult: Pick<SpawnedMspConnection['initializeResult'], 'grantedCapabilities' | 'schema'> &
    Partial<Pick<SpawnedMspConnection['initializeResult'], 'museHome'>>;
  readonly exited: Promise<ProcessExit>;
  readonly stderrTail?: (() => readonly string[]) | undefined;
  readonly close: () => Promise<void>;
}

export type MuseMspSpawnFn = (options: SpawnMspConnectionOptions) => {
  readonly child?: { readonly stderrTail?: readonly string[] } | undefined;
  initialize(params: {
    readonly clientInfo: { readonly name: string; readonly title: string; readonly version: string };
    readonly capabilities: { readonly requestedCapabilities: string[] };
  }): Promise<SpawnedMspConnection>;
  close(): Promise<unknown>;
};

export interface MuseVersionRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type MuseVersionRunner = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd?: string | undefined;
    readonly env: Record<string, string>;
    readonly timeoutMs: number;
  },
) => Promise<MuseVersionRunResult>;

export interface MuseStatusCheckResult {
  readonly installed: boolean;
  readonly runnable: boolean;
  readonly version?: string | undefined;
  readonly message: string;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function isValidDateMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MUSE_LATEST_DATE_MS;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parse Muse CLI version string (`1.4.24-R9131.1` or generic semver). */
export function parseMuseVersion(output: string): string | null {
  const revisionMatch = output.match(/\b\d+\.\d+\.\d+-R\d+(?:\.\d+)?\b/);
  if (revisionMatch) return revisionMatch[0];
  const semverMatch = output.match(/\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/);
  return semverMatch ? semverMatch[0] : null;
}

/** Normalize a GoodVibes effort string to a valid Muse MSP reasoningEffort tier. */
export function normalizeMuseReasoningEffort(effort: string | undefined): MuseReasoningEffort | undefined {
  const normalized = effort?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (MUSE_REASONING_EFFORT_SET.has(normalized)) {
    return normalized as MuseReasoningEffort;
  }
  return undefined;
}

/** Parse and validate an inbound MSP `usage/changed` payload. */
export function parseMuseSubscriptionUsage(raw: unknown): MuseSubscriptionUsagePayload | null {
  if (!isRecord(raw)) return null;
  const observedAtMs = raw['observedAtMs'];
  const tier = raw['tier'];
  const win = raw['window'];
  const weekly = raw['weekly'];
  if (!isValidDateMs(observedAtMs) || typeof tier !== 'string' || !isRecord(win) || !isRecord(weekly)) {
    return null;
  }
  const winUsed = win['usedPercent'];
  const winDuration = win['windowDurationMins'];
  const winResets = win['resetsAtMs'];
  const weekUsed = weekly['usedPercent'];
  const weekResets = weekly['resetsAtMs'];
  if (
    typeof winUsed !== 'number'
    || !Number.isFinite(winUsed)
    || winUsed < 0
    || typeof winDuration !== 'number'
    || !Number.isFinite(winDuration)
    || winDuration <= 0
    || !isValidDateMs(winResets)
    || typeof weekUsed !== 'number'
    || !Number.isFinite(weekUsed)
    || weekUsed < 0
    || !isValidDateMs(weekResets)
  ) {
    return null;
  }
  return {
    observedAtMs,
    tier,
    window: {
      usedPercent: winUsed,
      windowDurationMins: winDuration,
      resetsAtMs: winResets,
    },
    weekly: {
      usedPercent: weekUsed,
      resetsAtMs: weekResets,
    },
  };
}

/** Convert Muse's account-wide `usage/changed` payload into GoodVibes `HarnessUsageLimits`. */
export function museUsageToLimits(
  usage: MuseSubscriptionUsagePayload,
  profileId = 'default',
): HarnessUsageLimits {
  const tier = usage.tier.trim();
  const windows: HarnessUsageWindow[] = [
    {
      id: 'session',
      kind: 'session',
      label: 'Session',
      usedPercent: clampPercent(usage.window.usedPercent),
      resetsAt: new Date(usage.window.resetsAtMs).toISOString(),
      windowDurationMins: usage.window.windowDurationMins,
    },
    {
      id: 'weekly',
      kind: 'weekly',
      label: 'Weekly',
      usedPercent: clampPercent(usage.weekly.usedPercent),
      resetsAt: new Date(usage.weekly.resetsAtMs).toISOString(),
      windowDurationMins: 7 * 24 * 60,
    },
  ];
  return {
    harnessId: 'muse',
    profileId,
    checkedAt: new Date(usage.observedAtMs).toISOString(),
    windows,
    ...(tier ? { message: `Muse plan: ${tier}` } : {}),
  };
}

/** Detect HTTP 429 quota/usage-limit refusals from Muse Code (matching T3 `isMuseUsageLimitFailure`). */
export function isMuseUsageLimitFailure(message: string | undefined): boolean {
  return message !== undefined && /\b429\b/.test(message) && /quota|usage limit/i.test(message);
}

const NAMED_RESET_RE = /\bresets at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/i;

/**
 * Compute the latest future reset instant across exhausted subscription windows,
 * error.quota.resetsAtMs, and refusal text (matching T3 `museUsageLimitResetAt`).
 */
export function museUsageLimitResetAt(
  usage: MuseSubscriptionUsagePayload | undefined,
  nowMs: number,
  refusal?: {
    readonly quota?: { readonly resetsAtMs: number } | undefined;
    readonly message?: string | undefined;
  },
): string | null {
  const named = refusal?.message?.match(NAMED_RESET_RE)?.[1];
  const candidates = [
    usage && usage.window.usedPercent >= 100 ? usage.window.resetsAtMs : undefined,
    usage && usage.weekly.usedPercent >= 100 ? usage.weekly.resetsAtMs : undefined,
    refusal?.quota?.resetsAtMs,
    named === undefined ? undefined : Date.parse(named),
  ].filter(
    (ms): ms is number =>
      ms !== undefined && Number.isFinite(ms) && ms > nowMs && ms <= MUSE_LATEST_DATE_MS,
  );
  return candidates.length > 0 ? new Date(Math.max(...candidates)).toISOString() : null;
}

async function drainStreamBounded(
  stream: ReadableStream<Uint8Array> | number | null | undefined,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  if (!stream || typeof stream === 'number') return '';
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let captured = '';
  let capturedBytes = 0;
  const onAbort = (): void => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && capturedBytes < maxBytes) {
        const remaining = maxBytes - capturedBytes;
        const slice = value.byteLength <= remaining ? value : value.subarray(0, remaining);
        captured += decoder.decode(slice, { stream: true });
        capturedBytes += slice.byteLength;
      }
    }
    captured += decoder.decode();
    return captured;
  } catch {
    return captured;
  } finally {
    signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

const defaultMuseVersionRunner: MuseVersionRunner = async (command, args, options) => {
  const effectiveCwd = options.cwd ?? process.cwd();
  const launch = resolveMuseLaunchCommand(command, args, options.env);
  const proc = spawnContained({
    argv: [launch.command, ...launch.args],
    cwd: effectiveCwd,
    env: options.env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    origin: 'project',
    sandboxPolicy: 'host',
    containment: {
      boundary: 'host-allowed',
      network: 'on',
      writable: [effectiveCwd],
      reason: 'Official Muse Code CLI version check',
    },
  });
  const abort = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abort.abort();
    void stopAcpChild(proc).catch(() => {});
  }, options.timeoutMs);
  if (typeof timer === 'object' && 'unref' in timer) {
    timer.unref();
  }
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited.catch(() => 1),
      drainStreamBounded(proc.stdout, MAX_VERSION_CAPTURE_BYTES, abort.signal),
      drainStreamBounded(proc.stderr, MAX_VERSION_CAPTURE_BYTES, abort.signal),
    ]);
    if (timedOut) {
      throw new Error('Muse Code CLI version check timed out.');
    }
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Check `muse --version` using sanitized Muse environment (`MUSE_NO_AUTO_UPDATE=1`,
 * `META_API_KEY` stripped) on the host without sandboxing.
 */
export async function checkMuseStatus(options: {
  readonly binaryPath: string;
  readonly cwd?: string | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly runner?: MuseVersionRunner | undefined;
}): Promise<MuseStatusCheckResult> {
  const env = sanitizeMuseHostEnvironment(options.baseEnv ?? process.env);
  const runner = options.runner ?? defaultMuseVersionRunner;
  try {
    const result = await runner(options.binaryPath, ['--version'], {
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      env,
      timeoutMs: options.timeoutMs ?? DEFAULT_VERSION_TIMEOUT_MS,
    });
    const version = parseMuseVersion(`${result.stdout}\n${result.stderr}`) ?? undefined;
    if (result.exitCode !== 0) {
      const missingRuntime = result.stderr.includes('installed binary is missing');
      return {
        installed: true,
        runnable: false,
        ...(version !== undefined ? { version } : {}),
        message: missingRuntime
          ? 'Muse Code has not finished installing. Run `muse --version` in your terminal, then refresh.'
          : 'Muse Code CLI is installed but failed to run.',
      };
    }
    return {
      installed: true,
      runnable: true,
      ...(version !== undefined ? { version } : {}),
      message: version
        ? `Muse Code ${version} is installed. Run \`muse login\` in your terminal to sign in with your Meta AI / Muse subscription.`
        : 'Muse Code CLI is installed. Run `muse login` in your terminal to sign in with your Meta AI / Muse subscription.',
    };
  } catch (error) {
    const detail = summarizeError(error);
    const missing = /ENOENT|not found|No such file/i.test(detail);
    return {
      installed: !missing,
      runnable: false,
      message: missing
        ? 'Muse Code CLI (muse) is not installed on this machine. Install Muse Code and run `muse login`.'
        : `Muse Code CLI check failed: ${detail}`,
    };
  }
}

/**
 * Build `muse serve` launch arguments matching T3 Code's `museServeArgs`.
 */
export function buildMuseServeArgs(options: {
  readonly readOnly?: boolean | undefined;
  readonly disableSandbox?: boolean | undefined;
  readonly sessionLogging?: boolean | undefined;
}): string[] {
  const args = ['serve'];
  if (options.readOnly) {
    args.push('--disable-shell', '--disable-write');
    if (options.sessionLogging !== true) {
      args.push('--no-session-log');
    }
  } else {
    args.push('--trust-workspace');
    if (options.disableSandbox) {
      args.push('--disable-sandbox');
    }
  }
  return args;
}

function resolveMuseLaunchCommand(
  binaryPath: string,
  serveArgs: readonly string[],
  env: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
): { readonly command: string; readonly args: string[] } {
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(binaryPath)) {
    const getEnv = (name: string): string | undefined => {
      const upper = name.toUpperCase();
      for (const [key, val] of Object.entries(env)) {
        if (key.toUpperCase() === upper) return val;
      }
      return undefined;
    };
    const systemRoot = getEnv('SystemRoot');
    const comSpec = getEnv('ComSpec') ?? (systemRoot ? `${systemRoot}\\System32\\cmd.exe` : 'cmd.exe');
    const launcherArgs = /\s/.test(binaryPath)
      ? ['@', binaryPath]
      : [binaryPath.replace(/[()&<>@^|]/g, '^$&')];
    return {
      command: comSpec,
      args: ['/d', '/c', ...launcherArgs, ...serveArgs],
    };
  }
  return { command: binaryPath, args: [...serveArgs] };
}

/**
 * Spawn and initialize a Muse MSP host via `@muse-code/sdk` `spawnMspConnection`,
 * guaranteeing clean shutdown if initialization fails, times out, or aborts.
 */
export async function createMuseSdkHost(options: {
  readonly binaryPath: string;
  readonly cwd?: string | undefined;
  readonly env?: Record<string, string> | undefined;
  readonly readOnly?: boolean | undefined;
  readonly disableSandbox?: boolean | undefined;
  readonly sessionLogging?: boolean | undefined;
  readonly requestSessionMcp?: boolean | undefined;
  readonly startupTimeoutMs?: number | undefined;
  readonly shutdownTimeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly spawnMsp?: MuseMspSpawnFn | undefined;
}): Promise<MuseHostLike> {
  options.signal?.throwIfAborted();
  const spawnFn: MuseMspSpawnFn = options.spawnMsp ?? ((opts) => spawnMspConnection(opts));
  const startupTimeoutMs = options.startupTimeoutMs ?? 20_000;
  const effectiveEnv = options.env ?? sanitizeMuseHostEnvironment();
  const serveArgs = buildMuseServeArgs({
    readOnly: options.readOnly,
    disableSandbox: options.disableSandbox,
    sessionLogging: options.sessionLogging,
  });
  const launch = resolveMuseLaunchCommand(options.binaryPath, serveArgs, effectiveEnv);
  const handshake = spawnFn({
    command: launch.command,
    args: launch.args,
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    env: effectiveEnv,
    shutdownTimeoutMs: options.shutdownTimeoutMs ?? 10_000,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });

  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    options.signal?.removeEventListener('abort', onAbort);
    if (!closePromise) {
      closePromise = handshake.close().then(() => undefined, () => undefined);
    }
    return closePromise;
  };

  let rejectStartup: (reason: unknown) => void = () => {};
  const onAbort = (): void => {
    rejectStartup(options.signal?.reason ?? new Error('Muse SDK startup aborted.'));
    void close();
  };
  const interrupted = new Promise<never>((_resolve, reject) => {
    rejectStartup = reject;
  });
  options.signal?.addEventListener('abort', onAbort, { once: true });
  if (options.signal?.aborted) {
    onAbort();
  }
  const timer = setTimeout(() => {
    rejectStartup(new Error('Muse SDK initialization timed out.'));
  }, startupTimeoutMs);
  if (typeof timer === 'object' && 'unref' in timer) {
    timer.unref();
  }

  try {
    const requestedCapabilities: string[] = !options.readOnly && options.requestSessionMcp ? ['sessionMcp'] : [];
    const host = await Promise.race([
      handshake.initialize({
        clientInfo: { name: 'goodvibes', title: 'GoodVibes', version: '1' },
        capabilities: { requestedCapabilities },
      }),
      interrupted,
    ]);
    if (host.initializeResult.schema?.version !== 1) {
      throw new Error('Muse SDK returned an unsupported protocol envelope version.');
    }
    return {
      connection: host.connection,
      initializeResult: host.initializeResult,
      exited: host.exited,
      stderrTail: () => handshake.child?.stderrTail ?? [],
      close,
    };
  } catch (error) {
    await close();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Parse a `model/list` MSP response into GoodVibes `HarnessDiscoveredModel[]`,
 * enforcing `providerId === 'meta'` (matching T3 `discoverMuseModels`).
 */
export function parseMuseModelListResult(raw: unknown): readonly HarnessDiscoveredModel[] {
  if (!isRecord(raw)) return [];
  if (raw['providerId'] !== 'meta' || !Array.isArray(raw['models'])) return [];

  const seen = new Set<string>();
  const models: HarnessDiscoveredModel[] = [];

  for (const entry of raw['models']) {
    if (!isRecord(entry)) continue;
    const modelId = typeof entry['modelId'] === 'string' ? entry['modelId'].trim() : '';
    const providerId = typeof entry['providerId'] === 'string' ? entry['providerId'].trim() : '';
    if (!modelId || providerId !== 'meta' || seen.has(modelId)) continue;
    seen.add(modelId);

    const rawLabel = typeof entry['displayLabel'] === 'string' ? entry['displayLabel'].trim() : '';
    const label = rawLabel || modelId;
    const name = label === modelId && label.startsWith('muse-')
      ? label.replaceAll('-', ' ').replace(/\b[a-z]/g, (letter) => letter.toUpperCase())
      : label;

    const rawVariants = entry['variants'];
    const reported = Array.isArray(rawVariants);
    const efforts = (reported ? rawVariants : FALLBACK_MUSE_EFFORTS)
      .filter((tier): tier is MuseReasoningEffort => typeof tier === 'string' && MUSE_REASONING_EFFORT_SET.has(tier));
    const preferredDefault = reported
      ? (typeof entry['defaultReasoningEffort'] === 'string' ? entry['defaultReasoningEffort'] : undefined)
      : FALLBACK_MUSE_DEFAULT_EFFORT;
    const defaultEffort = efforts.find((tier) => tier === preferredDefault) ?? efforts[0];

    models.push({
      id: modelId,
      resolvedModel: `meta:${modelId}`,
      name,
      ...(entry['isDefault'] === true ? { isDefault: true } : {}),
      ...(efforts.length > 0 ? { effortLevels: efforts } : {}),
      ...(defaultEffort !== undefined ? { defaultEffort } : {}),
    });
  }

  return models;
}

export interface ProbeMuseModelsOptions {
  readonly binaryPath: string;
  readonly cwd?: string | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly createHost?: ((opts: Parameters<typeof createMuseSdkHost>[0]) => Promise<MuseHostLike>) | undefined;
  readonly spawnMsp?: MuseMspSpawnFn | undefined;
}

/**
 * Discover available Meta AI / Muse Code models using a short-lived read-only
 * MSP host (`muse serve --disable-shell --disable-write --no-session-log`).
 */
export async function probeMuseModels(
  options: ProbeMuseModelsOptions,
): Promise<readonly HarnessDiscoveredModel[]> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_MODEL_PROBE_TIMEOUT_MS;
  const abort = new AbortController();
  let host: MuseHostLike | null = null;
  const timer = setTimeout(() => {
    abort.abort(new Error('Muse model discovery timed out.'));
  }, timeoutMs);
  if (typeof timer === 'object' && 'unref' in timer) {
    timer.unref();
  }

  try {
    const env = sanitizeMuseHostEnvironment(options.baseEnv ?? process.env);
    const hostFactory = options.createHost ?? createMuseSdkHost;
    host = await hostFactory({
      binaryPath: options.binaryPath,
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      env,
      readOnly: true,
      startupTimeoutMs: Math.min(8_000, timeoutMs),
      shutdownTimeoutMs: 3_000,
      signal: abort.signal,
      ...(options.spawnMsp !== undefined ? { spawnMsp: options.spawnMsp } : {}),
    });
    const listPromise = host.connection.request('model/list', {});
    const result = await Promise.race([
      listPromise,
      new Promise<never>((_resolve, reject) => {
        if (abort.signal.aborted) {
          reject(abort.signal.reason ?? new Error('Muse model discovery aborted.'));
          return;
        }
        abort.signal.addEventListener(
          'abort',
          () => reject(abort.signal.reason ?? new Error('Muse model discovery timed out.')),
          { once: true },
        );
      }),
    ]);
    return parseMuseModelListResult(result);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    if (host) {
      await host.close().catch(() => {});
    }
  }
}
