import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import {
  buildMuseHarnessEnv,
  drainStream,
  NdjsonLineBuffer,
  resolveHarnessBinary,
  resolveSafeProbeCwd,
  spawnExternalProgram,
  thinkingOption,
  type DriverModelInfo,
  type DriverUsageLimits,
  type DriverUsageWindow,
  type ModelOption,
} from '@goodvibes/driver-core';
import {
  runContained,
  stopChildGracefully,
  type spawnContainedProcess,
  type ContainedProcessHandle,
  type ContainedRunResult,
} from '@goodvibes/sandbox';
import { unrefTimer } from '@goodvibes/contracts';

/**
 * Meta Muse Code CLI version check, read-only MSP model discovery, usage normalization,
 * and 429 quota reset tracking lifted from `main@0793f5bee:harnesses/muse-capabilities.ts`.
 */

export const MUSE_LATEST_DATE_MS = 8.64e15;
const MUSE_VERSION_RE = /\b(\d+\.\d+\.\d+(?:-R\d+(?:\.\d+)?)?)\b/;
const MUSE_EFFORT_LEVELS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const MUSE_QUOTA_FAILURE_RE = /\b(?:429|usage\s+limit|rate\s+limit|quota\s+exceeded|too\s+many\s+requests)\b/i;
const MAX_MUSE_PROBE_ERROR_CHARS = 512;

function sanitizeDriverErrorText(raw: unknown): string {
  const str = (raw instanceof Error ? raw.message : String(raw ?? '')).trim();
  return str.length <= MAX_MUSE_PROBE_ERROR_CHARS ? str : `${str.slice(0, MAX_MUSE_PROBE_ERROR_CHARS - 3)}...`;
}

export type MuseCommandRunner = (
  argv: readonly string[],
  opts: { readonly cwd: string; readonly env: Record<string, string>; readonly timeoutMs: number; readonly maxOutputBytes: number },
) => Promise<Pick<ContainedRunResult, 'exitCode' | 'stdout' | 'stderr' | 'timedOut'>>;

export type MuseProbeSpawnFn = (
  cmd: readonly string[],
  opts: { readonly cwd: string; readonly env: Record<string, string> },
) => Pick<ContainedProcessHandle, 'stdin' | 'stdout' | 'stderr' | 'exited' | 'kill'>;

export function parseMuseVersion(raw: string): string | null {
  const match = MUSE_VERSION_RE.exec(raw);
  return match?.[1] ?? null;
}

export interface MuseStatusCheck {
  readonly installed: boolean;
  readonly incompleteInstall: boolean;
  readonly binaryPath?: string | undefined;
  readonly version?: string | undefined;
  readonly detail?: string | undefined;
}

/** Run `muse --version` (8s timeout, 16 KiB capture, the session's environment) distinguishing incomplete binary installs. */
export async function checkMuseStatus(options?: {
  readonly binaryPath?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  readonly runImpl?: MuseCommandRunner | undefined;
}): Promise<MuseStatusCheck> {
  const found = options?.binaryPath ?? resolveHarnessBinary('muse', { env: options?.env });
  if (!found) {
    return { installed: false, incompleteInstall: false };
  }
  const env = buildMuseHarnessEnv(options?.env ?? process.env);
  const requireOsContainment =
    typeof options?.requireOsContainment === 'function'
      ? options.requireOsContainment()
      : options?.requireOsContainment === true;
  const runner: MuseCommandRunner = options?.runImpl ?? (async (argv, opts) =>
    runContained(argv, {
      cwd: opts.cwd,
      env: opts.env,
      exactEnv: true,
      timeoutMs: opts.timeoutMs,
      maxOutputBytes: opts.maxOutputBytes,
      ...(requireOsContainment
        ? { useBubblewrap: true, boundary: 'required' as const, isolateNetwork: true }
        : {}),
    })
  );
  try {
    const res = await runner([found, '--version'], {
      cwd: resolveSafeProbeCwd(),
      env,
      timeoutMs: 8_000,
      maxOutputBytes: 16 * 1024,
    });
    const combined = `${res.stdout}\n${res.stderr}`.trim();
    if (/installed binary is missing/i.test(combined)) {
      return {
        installed: false,
        incompleteInstall: true,
        binaryPath: found,
        detail: sanitizeDriverErrorText(combined),
      };
    }
    const version = parseMuseVersion(combined);
    return {
      installed: res.exitCode === 0 && !res.timedOut,
      incompleteInstall: false,
      binaryPath: found,
      ...(version ? { version } : {}),
      ...(res.exitCode !== 0
        ? { detail: sanitizeDriverErrorText(combined) || `muse --version exited ${res.exitCode}` }
        : {}),
    };
  } catch (err) {
    return {
      installed: false,
      incompleteInstall: false,
      binaryPath: found,
      detail: sanitizeDriverErrorText(err),
    };
  }
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** Meta's own models of a `model/list` answer, with the thinking levels each takes. */
export function museModels(answer: unknown): DriverModelInfo[] {
  const rawResult = asRecord(answer);
  const list = Array.isArray(rawResult?.['models'])
    ? rawResult['models']
    : Array.isArray(rawResult?.['data'])
      ? rawResult['data']
      : [];
  const topProviderId = typeof rawResult?.['providerId'] === 'string' ? rawResult['providerId'].trim().toLowerCase() : '';
  const out: DriverModelInfo[] = [];
  for (const item of list) {
    const r = asRecord(item);
    if (!r) continue;
    const providerId = typeof r['providerId'] === 'string' ? r['providerId'].trim().toLowerCase() : topProviderId;
    if (providerId !== 'meta') continue;
    const id = typeof r['modelId'] === 'string' && r['modelId'].trim()
      ? r['modelId'].trim()
      : typeof r['id'] === 'string'
        ? r['id'].trim()
        : '';
    if (!id || out.some((m) => m.id === id)) continue;
    const displayName = typeof r['displayLabel'] === 'string' && r['displayLabel'].trim()
      ? r['displayLabel']
      : typeof r['name'] === 'string' && r['name'].trim()
        ? r['name']
        : typeof r['displayName'] === 'string' && r['displayName'].trim()
          ? r['displayName']
          : id;
    out.push({ id, displayName, options: museThinking(r) });
  }
  return out;
}

const level = (value: unknown): string => (typeof value === 'string' ? value.toLowerCase() : '');

/** Muse's words for the thinking levels are its variants. It can say that it does not know a model's. */
function museThinking(model: Record<string, unknown>): readonly ModelOption[] {
  const variants = model['variants'];
  const levels = Array.isArray(variants)
    ? variants.map((variant: unknown) => level(asRecord(variant)?.['reasoningEffort'] ?? variant)).filter((name) => MUSE_EFFORT_LEVELS.has(name))
    : ['low', 'medium', 'high', 'xhigh', 'max'];
  const described = Array.isArray(model['reasoningEffortVariants']) ? model['reasoningEffortVariants'] : [];
  return thinkingOption(levels, {
    default: level(model['defaultReasoningEffort']) || (Array.isArray(variants) ? undefined : 'high'),
    descriptions: new Map(described.map((entry: unknown) => {
      const { tier, description } = asRecord(entry) ?? {};
      return [level(tier), typeof description === 'string' ? description : ''];
    })),
  });
}

/**
 * Spawn a short-lived read-only MSP host (`muse serve --disable-shell --disable-write --no-session-log`),
 * send `initialize` + `model/list`, strictly filter `providerId === 'meta'`, extract the thinking levels,
 * and shut down unconditionally. Throws when Muse does not start or answer.
 */
export async function probeMuseModels(options?: {
  readonly binaryPath?: string | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly apiKey?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  readonly stateDir?: string | undefined;
  readonly spawnImpl?: MuseProbeSpawnFn | undefined;
  readonly spawnContainedImpl?: typeof spawnContainedProcess | undefined;
}): Promise<DriverModelInfo[]> {
  const bin = options?.binaryPath ?? resolveHarnessBinary('muse', { env: options?.env }) ?? 'muse';
  const cwd = resolveSafeProbeCwd(options?.cwd);
  const env = buildMuseHarnessEnv(options?.env ?? process.env, undefined, options?.apiKey);
  const timeoutMs = Math.max(500, options?.timeoutMs ?? 20_000);
  const args = ['serve', '--disable-shell', '--disable-write', '--no-session-log'];
  const proc: Pick<ContainedProcessHandle, 'stdin' | 'stdout' | 'stderr' | 'exited' | 'kill'> = options?.spawnImpl
    ? options.spawnImpl([bin, ...args], { cwd, env })
    : spawnExternalProgram([bin, ...args], {
        cwd,
        env,
        driverId: 'muse',
        requireOsContainment: options?.requireOsContainment,
        stateDir: options?.stateDir,
        spawnContainedImpl: options?.spawnContainedImpl,
      });
  const probeAbort = new AbortController();
  void drainStream(proc.stderr, undefined, probeAbort.signal);

  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  let nextId = 1;
  let closed = false;
  let disconnected = false;

  const request = (method: string, params: Record<string, unknown>): Promise<unknown> => {
    if (closed || disconnected) return Promise.reject(new Error('Muse probe is closed'));
    const stdin = proc.stdin;
    if (!stdin) return Promise.reject(new Error('Muse probe stdin is unavailable'));
    const id = nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) reject(new Error(`Muse probe "${method}" timed out`));
      }, timeoutMs);
      unrefTimer(timer);
      pending.set(id, { resolve, reject, timer });
      try {
        stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (err) {
        if (pending.delete(id)) {
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
  };

  const readerState: { current: ReadableStreamDefaultReader<Uint8Array> | null } = { current: null };
  let readerCancelPromise: Promise<void> | null = null;
  const cancelProbeReaderOnce = (): Promise<void> => {
    if (readerState.current && !readerCancelPromise) {
      readerCancelPromise = readerState.current.cancel().catch(() => {});
    }
    return readerCancelPromise ?? Promise.resolve();
  };
  const readOut = async (): Promise<void> => {
    if (!proc.stdout) {
      disconnected = true;
      return;
    }
    const reader = proc.stdout.getReader();
    readerState.current = reader;
    const decoder = new TextDecoder();
    const lineBuf = new NdjsonLineBuffer(4 * 1024 * 1024);
    const processProbeLine = (line: string): void => {
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { return; }
      const msg = asRecord(parsed);
      if (!msg) return;
      const id = msg['id'];
      if (typeof id === 'number') {
        const p = pending.get(id);
        if (p) {
          pending.delete(id);
          clearTimeout(p.timer);
          const err = asRecord(msg['error']);
          if (err) p.reject(new Error(sanitizeDriverErrorText(err['message'] ?? 'Muse probe error')));
          else p.resolve(msg['result']);
        }
      }
    };
    try {
      while (!closed) {
        const { value, done } = await reader.read();
        if (done) {
          const tail = decoder.decode();
          if (tail) {
            for (const line of lineBuf.push(tail)) processProbeLine(line);
          }
          for (const line of lineBuf.flush()) processProbeLine(line);
          break;
        }
        if (!value) continue;
        for (const line of lineBuf.push(decoder.decode(value, { stream: true }))) {
          processProbeLine(line);
        }
      }
    } catch {
      // stream closed or errored during probe
    } finally {
      disconnected = true;
      await (readerCancelPromise ?? reader.cancel().catch(() => {}));
      if (readerState.current === reader) readerState.current = null;
      reader.releaseLock();
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('Muse probe disconnected'));
      }
      pending.clear();
    }
  };

  let readOutPromise: Promise<void> = Promise.resolve();
  try {
    if (!proc.stdout || !proc.stdin) throw new Error('Muse failed to open stdio pipes');
    readOutPromise = readOut();
    const initResult = asRecord(await request('initialize', {
      clientInfo: { name: 'goodvibes', title: 'GoodVibes', version: GOODVIBES_VERSION },
      capabilities: { requestedCapabilities: [] },
    }));
    const schemaVersion = asRecord(initResult?.['schema'])?.['version'];
    if (schemaVersion !== undefined && schemaVersion !== 1) {
      throw new Error(`Muse speaks version ${String(schemaVersion)} of its protocol; GoodVibes knows version 1.`);
    }
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized' })}\n`);
    return museModels(await request('model/list', {}));
  } finally {
    closed = true;
    probeAbort.abort();
    await cancelProbeReaderOnce();
    await readOutPromise.catch(() => {});
    await stopChildGracefully(proc, { graceMs: 250, forcedExitMs: 2_000 });
  }
}

function formatResetTimestamp(val: unknown): string | undefined {
  if (typeof val === 'string' && val.trim()) return val.trim();
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    const ms = val < 1e12 ? val * 1000 : val;
    const clamped = Math.min(ms, MUSE_LATEST_DATE_MS);
    try { return new Date(clamped).toISOString(); } catch { return undefined; }
  }
  return undefined;
}

/** Normalize MSP `usage/changed` payloads (`tier`, `window`, `session`, `weekly`) into `DriverUsageLimits`. */
export function museUsageToLimits(params: Record<string, unknown>): DriverUsageLimits {
  const windows: DriverUsageWindow[] = [];
  const push = (label: string, obj: unknown): void => {
    const w = asRecord(obj);
    if (!w) return;
    const rawPct = typeof w['usedPercent'] === 'number'
      ? w['usedPercent']
      : typeof w['usedPct'] === 'number'
        ? w['usedPct']
        : null;
    if (rawPct === null || !Number.isFinite(rawPct)) return;
    const resetsAt = formatResetTimestamp(w['resetsAtMs'] ?? w['resetsAt']);
    const dur = typeof w['windowDurationMins'] === 'number' ? w['windowDurationMins'] : undefined;
    windows.push({
      label,
      usedPct: Math.max(0, Math.min(100, Math.round(rawPct))),
      ...(dur !== undefined ? { durationMinutes: dur } : {}),
      ...(resetsAt ? { resetsAt } : {}),
    });
  };
  push('session', params['window'] ?? params['session']);
  push('weekly', params['weekly']);
  const tier = typeof params['tier'] === 'string' ? params['tier'] : undefined;
  return {
    driverId: 'muse',
    available: windows.length > 0,
    ...(tier ? { tier } : {}),
    summary: windows.length > 0 ? windows.map((w) => `${w.label}: ${w.usedPct}%`).join(' · ') : 'Quota updates arrive from Muse session events',
    windows,
  };
}

export function isMuseUsageLimitFailure(errorOrMessage: unknown): boolean {
  const text = errorOrMessage instanceof Error ? errorOrMessage.message : String(errorOrMessage ?? '');
  return MUSE_QUOTA_FAILURE_RE.test(text);
}

/** Return the latest future quota reset instant (epoch ms, clamped to `MUSE_LATEST_DATE_MS`), or `null`. */
export function museUsageLimitResetAt(limits: DriverUsageLimits, nowMs = Date.now()): number | null {
  let latest: number | null = null;
  for (const w of limits.windows) {
    if (!w.resetsAt) continue;
    const parsed = Date.parse(w.resetsAt);
    if (!Number.isFinite(parsed) || parsed <= nowMs) continue;
    const clamped = Math.min(parsed, MUSE_LATEST_DATE_MS);
    if (latest === null || clamped > latest) latest = clamped;
  }
  return latest;
}
