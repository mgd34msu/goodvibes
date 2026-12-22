import {
  buildMuseHarnessEnv,
  drainStream,
  inferProviderFamily,
  NdjsonLineBuffer,
  redactLocalText,
  resolveHarnessBinary,
  resolveHarnessSandboxBinds,
  resolveSafeProbeCwd,
  type DriverModelInfo,
  type DriverUsageLimits,
  type DriverUsageWindow,
} from '@goodvibes/driver-core';
import {
  runContained,
  spawnContainedProcess,
  stopChildGracefully,
  type ContainedProcessHandle,
  type ContainedRunResult,
  type SpawnSandboxPolicy,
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
  const str = raw instanceof Error ? raw.message : String(raw ?? '');
  const redacted = redactLocalText(str).trim();
  return redacted.length <= MAX_MUSE_PROBE_ERROR_CHARS ? redacted : `${redacted.slice(0, MAX_MUSE_PROBE_ERROR_CHARS - 3)}...`;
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

/** Run `muse --version` (8s timeout, 16 KiB capture, sanitized env, OS-contained) distinguishing incomplete binary installs. */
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
      replaceEnv: true,
      timeoutMs: opts.timeoutMs,
      maxOutputBytes: opts.maxOutputBytes,
      useBubblewrap: true,
      boundary: requireOsContainment ? 'required' : 'host-allowed',
      isolateNetwork: true,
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

/**
 * Spawn a short-lived read-only MSP host (`muse serve --disable-shell --disable-write --no-session-log`),
 * send `initialize` + `model/list`, strictly filter `providerId === 'meta'`, extract `effortLevels`,
 * and shut down unconditionally.
 */
export async function probeMuseModels(options?: {
  readonly binaryPath?: string | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly sandboxPolicy?: SpawnSandboxPolicy | undefined;
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  readonly spawnImpl?: MuseProbeSpawnFn | undefined;
  readonly spawnContainedImpl?: typeof spawnContainedProcess | undefined;
}): Promise<DriverModelInfo[]> {
  const bin = options?.binaryPath ?? resolveHarnessBinary('muse', { env: options?.env });
  if (!bin && !options?.spawnImpl) return [];
  const cwd = resolveSafeProbeCwd(options?.cwd);
  const env = buildMuseHarnessEnv(options?.env ?? process.env);
  const timeoutMs = Math.max(500, options?.timeoutMs ?? 12_000);
  const args = ['serve', '--disable-shell', '--disable-write', '--no-session-log'];
  const binds = resolveHarnessSandboxBinds('muse', { env });
  const requireOsContainment =
    typeof options?.requireOsContainment === 'function'
      ? options.requireOsContainment()
      : options?.requireOsContainment === true;
  const requestedSandboxPolicy = options?.sandboxPolicy ?? 'contain';
  const effectiveSandboxPolicy: SpawnSandboxPolicy =
    requireOsContainment && requestedSandboxPolicy === 'host' ? 'contain' : requestedSandboxPolicy;
  const spawnContained = options?.spawnContainedImpl ?? spawnContainedProcess;
  let proc: Pick<ContainedProcessHandle, 'stdin' | 'stdout' | 'stderr' | 'exited' | 'kill'>;
  try {
    proc = options?.spawnImpl
      ? options.spawnImpl([bin ?? 'muse', ...args], { cwd, env })
      : spawnContained([bin!, ...args], {
          cwd,
          env,
          sandboxPolicy: effectiveSandboxPolicy,
          boundary: requireOsContainment ? 'required' : 'host-allowed',
          isolateNetwork: false,
          extraRoBinds: binds.extraRoBinds,
          extraRwBinds: binds.extraRwBinds,
        });
  } catch {
    return [];
  }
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
    if (!proc.stdout || !proc.stdin) return [];
    readOutPromise = readOut();
    await request('initialize', {
      clientInfo: { name: 'goodvibes', title: 'GoodVibes', version: '4.2.3' },
      capabilities: { requestedCapabilities: [] },
    });
    const rawResult = asRecord(await request('model/list', {}));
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
      // Strict Meta-only provider filter (anti-ban / subscription isolation invariant)
      const providerId = typeof r['providerId'] === 'string' ? r['providerId'].trim().toLowerCase() : topProviderId;
      if (providerId !== 'meta') continue;
      const rawId = typeof r['modelId'] === 'string' && r['modelId'].trim()
        ? r['modelId'].trim()
        : typeof r['id'] === 'string'
          ? r['id'].trim()
          : '';
      if (!rawId) continue;
      let id: string;
      if (rawId.includes('/')) {
        const slashIdx = rawId.indexOf('/');
        const prefix = rawId.slice(0, slashIdx).trim().toLowerCase();
        const rest = rawId.slice(slashIdx + 1).trim();
        if (prefix !== 'meta' || !rest || rest.includes('/')) continue;
        if (rest.includes(':')) {
          const colonIdx = rest.indexOf(':');
          const colonPrefix = rest.slice(0, colonIdx).trim().toLowerCase();
          const colonRest = rest.slice(colonIdx + 1).trim();
          if (colonPrefix === 'meta' && colonRest && !colonRest.includes(':')) {
            id = `meta/${colonRest}`;
          } else {
            if (inferProviderFamily(rest) !== 'meta') continue;
            id = `meta/${rest}`;
          }
        } else {
          id = `meta/${rest}`;
        }
      } else if (/^[a-z0-9][a-z0-9._-]{1,31}:/i.test(rawId)) {
        const colonIdx = rawId.indexOf(':');
        const prefix = rawId.slice(0, colonIdx).trim().toLowerCase();
        const rest = rawId.slice(colonIdx + 1).trim();
        if (prefix === 'meta' && rest) {
          id = `meta/${rest}`;
        } else {
          // Reject foreign colon-prefixed providers (e.g. `openai:gpt-5`, `OpenAI:gpt-5`, `anthropic:claude-4`)
          if (inferProviderFamily(rawId) !== 'meta') continue;
          id = `meta/${rawId}`;
        }
      } else if (rawId.includes(':')) {
        if (inferProviderFamily(rawId) !== 'meta') continue;
        id = `meta/${rawId}`;
      } else {
        id = `meta/${rawId}`;
      }
      if (inferProviderFamily(id) !== 'meta') continue;
      const displayName = typeof r['displayLabel'] === 'string' && r['displayLabel'].trim()
        ? r['displayLabel']
        : typeof r['name'] === 'string' && r['name'].trim()
          ? r['name']
          : typeof r['displayName'] === 'string' && r['displayName'].trim()
            ? r['displayName']
            : id;
      const variants = Array.isArray(r['variants']) ? r['variants'] : [];
      const effortLevels = variants
        .map((v) => (typeof v === 'string' ? v.toLowerCase() : typeof asRecord(v)?.['reasoningEffort'] === 'string' ? String(asRecord(v)!['reasoningEffort']).toLowerCase() : ''))
        .filter((e) => MUSE_EFFORT_LEVELS.has(e));
      const defaultEffort = typeof r['defaultReasoningEffort'] === 'string' && MUSE_EFFORT_LEVELS.has(r['defaultReasoningEffort'].toLowerCase())
        ? r['defaultReasoningEffort'].toLowerCase()
        : undefined;
      out.push({
        id,
        displayName,
        providerId: 'meta',
        ...(effortLevels.length > 0 ? { effortLevels: [...new Set(effortLevels)] } : {}),
        ...(defaultEffort ? { defaultEffort } : {}),
      });
    }
    return out;
  } catch {
    return [];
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
