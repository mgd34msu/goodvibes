import { randomUUID } from 'node:crypto';
import {
  buildClaudeHarnessEnv,
  drainStream,
  NdjsonLineBuffer,
  resolveHarnessBinary,
  resolveHarnessSandboxBinds,
  resolveSafeProbeCwd,
  type DriverModelInfo,
  type DriverUsageLimits,
  type DriverUsageWindow,
} from '@goodvibes/driver-core';
import { spawnContainedProcess, stopChildGracefully, type ContainedProcessHandle, type SpawnSandboxPolicy } from '@goodvibes/sandbox';
import { unrefTimer } from '@goodvibes/contracts';

/**
 * Claude Code CLI live capabilities, models & usage probe lifted from
 * `main@0793f5bee:harnesses/claude-capabilities.ts`:
 * - Normalizes `five_hour` (300m `session`), `seven_day` (10080m `weekly`), per-model windows,
 *   and extra spend windows
 * - Probes `claude` via streaming stdio control IPC without sending any user prompt turn
 *   (extracting `account`, `models` with `effortLevels` & `defaultEffort`, `slashCommands`, and `usage`).
 */

export interface ClaudeAccountInfo {
  readonly email?: string | undefined;
  readonly subscriptionType?: string | undefined;
  readonly planLabel?: string | undefined;
  readonly tokenSource?: string | undefined;
  readonly apiKeySource?: string | undefined;
}

export interface ClaudeCapabilitiesSnapshot {
  readonly account?: ClaudeAccountInfo | undefined;
  readonly models: readonly DriverModelInfo[];
  readonly slashCommands: readonly string[];
  readonly usage: DriverUsageLimits;
}

export type ClaudeCapabilitiesSpawnFn = (
  cmd: readonly string[],
  opts: { readonly cwd: string; readonly env: Record<string, string> },
) => Pick<ContainedProcessHandle, 'stdin' | 'stdout' | 'stderr' | 'exited' | 'kill'>;

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/**
 * Convert a Claude SDK `rate_limit_event` `utilization` (always `0..1+` fraction where `1.0` = 100%)
 * to an integer percentage `0..100`.
 */
export function toClaudeFractionPct(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  if (raw <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round(raw * 100)));
}

/** Normalize Claude `rateLimitType` wire labels (`five_hour` -> `session`, `seven_day` -> `weekly`, etc.). */
export function normalizeClaudeRateLimitLabel(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return 'session';
  const lower = s.toLowerCase();
  if (lower === 'five_hour' || lower === 'fivehour' || lower === 'session') return 'session';
  if (lower === 'seven_day' || lower === 'sevenday' || lower === 'weekly') return 'weekly';
  if (lower === 'seven_day_sonnet' || lower === 'sevendaysonnet') return 'sonnet-weekly';
  if (lower === 'seven_day_opus' || lower === 'sevendayopus') return 'opus-weekly';
  if (lower === 'seven_day_oauth_apps' || lower === 'sevendayoauthapps') return 'oauth-apps-weekly';
  return s;
}

/** Normalize Claude `resetsAt` / `resets_at` (ISO string or numeric Unix epoch seconds/ms) to ISO string. */
export function normalizeClaudeResetsAt(raw: unknown): string | undefined {
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    if (ms <= 8.64e15) {
      try {
        return new Date(ms).toISOString();
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export function toClaudePct(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  // Claude CLI reports percentages on 0..100 scale (`1` = 1%, `42` = 42%).
  // Only strictly fractional values in (0, 1) are treated as 0..1 ratios.
  if (val > 0 && val < 1) return Math.round(val * 100);
  return Math.max(0, Math.min(100, Math.round(val)));
}

/** Normalize Claude usage payloads (`rate_limits`, `five_hour`, `seven_day`, per-model, oauth apps, extra spend) into `DriverUsageLimits`. */
export function normalizeClaudeUsageLimits(
  raw: unknown,
  options?: { readonly partial?: boolean | undefined; readonly account?: ClaudeAccountInfo | undefined },
): DriverUsageLimits {
  const outer = asRecord(raw);
  if (!outer) {
    return {
      driverId: 'claude-code',
      available: false,
      windows: [],
    };
  }
  // Unwrap real SDKControlGetUsageResponse `{ rate_limits_available: true, rate_limits: { ... } }`
  const rec = asRecord(outer['rate_limits']) ?? outer;
  const windows: DriverUsageWindow[] = [];
  const pushWindow = (label: string, obj: unknown, defaultDurationMinutes?: number): void => {
    const w = asRecord(obj);
    if (!w) return;
    let pct = toClaudePct(
      w['utilization_precise'] ?? w['utilization'] ?? w['usedPct'] ?? w['usedPercent'] ?? w['percentUsed'],
    );
    if (pct === null) {
      const usedObj = asRecord(w['used']);
      const limitObj = asRecord(w['limit']);
      const used = typeof w['used_credits'] === 'number'
        ? w['used_credits']
        : typeof w['used'] === 'number'
          ? w['used']
          : typeof usedObj?.['amount_minor'] === 'number'
            ? usedObj['amount_minor']
            : null;
      const limit = typeof w['monthly_limit'] === 'number'
        ? w['monthly_limit']
        : typeof w['limit'] === 'number'
          ? w['limit']
          : typeof limitObj?.['amount_minor'] === 'number'
            ? limitObj['amount_minor']
            : null;
      if (used !== null && limit !== null && limit > 0) {
        pct = Math.max(0, Math.min(100, Math.round((used / limit) * 100)));
      }
    }
    if (pct === null) return;
    const resetsAt = normalizeClaudeResetsAt(w['resets_at'] ?? w['resetsAt']);
    const dur = typeof w['durationMinutes'] === 'number' ? w['durationMinutes'] : defaultDurationMinutes;
    windows.push({
      label,
      usedPct: pct,
      ...(dur !== undefined ? { durationMinutes: dur } : {}),
      ...(resetsAt ? { resetsAt } : {}),
    });
  };

  pushWindow('session', rec['five_hour'] ?? rec['fiveHour'] ?? rec['session'], 300);
  pushWindow('weekly', rec['seven_day'] ?? rec['sevenDay'] ?? rec['weekly'], 10_080);
  pushWindow('sonnet-weekly', rec['seven_day_sonnet'] ?? rec['sevenDaySonnet'], 10_080);
  pushWindow('opus-weekly', rec['seven_day_opus'] ?? rec['sevenDayOpus'], 10_080);
  pushWindow('oauth-apps-weekly', rec['seven_day_oauth_apps'] ?? rec['sevenDayOauthApps'], 10_080);

  const isWindowEnabled = (w: Record<string, unknown>): boolean =>
    w['is_enabled'] !== false && w['enabled'] !== false;
  const extraUsageCandidates = [
    rec['extra_usage'],
    rec['extraUsage'],
    outer['extra_usage'],
    outer['extraUsage'],
    rec['spend'],
    outer['spend'],
  ];
  for (const cand of extraUsageCandidates) {
    const recCand = asRecord(cand);
    if (!recCand || !isWindowEnabled(recCand)) continue;
    const beforeLen = windows.length;
    pushWindow('extra-usage', recCand);
    if (windows.length > beforeLen) break;
  }

  const rawModelScoped = rec['model_scoped'] ?? outer['model_scoped'];
  if (Array.isArray(rawModelScoped)) {
    for (const item of rawModelScoped) {
      const m = asRecord(item);
      if (!m) continue;
      const name = typeof m['display_name'] === 'string' && m['display_name'].trim()
        ? m['display_name'].trim()
        : typeof m['model'] === 'string' && m['model'].trim()
          ? m['model'].trim()
          : typeof m['name'] === 'string' && m['name'].trim()
            ? m['name'].trim()
            : 'model';
      pushWindow(`model:${name}`, m);
    }
  } else {
    const modelScoped = asRecord(rawModelScoped);
    if (modelScoped) {
      for (const [modelKey, val] of Object.entries(modelScoped)) {
        pushWindow(`model:${modelKey}`, val);
      }
    }
  }

  // Also support array-shaped windows if present
  const arrWindows = Array.isArray(rec['windows']) ? rec['windows'] : Array.isArray(outer['windows']) ? outer['windows'] : [];
  for (const item of arrWindows) {
    const w = asRecord(item);
    if (!w) continue;
    const label = normalizeClaudeRateLimitLabel(w['label'] ?? w['rateLimitType'] ?? 'quota');
    pushWindow(label, w);
  }

  return {
    driverId: 'claude-code',
    available: windows.length > 0,
    ...(options?.partial ? { partial: true } : {}),
    ...(options?.account?.subscriptionType ? { tier: options.account.subscriptionType } : {}),
    ...(options?.account?.email ? { accountEmail: options.account.email } : {}),
    summary: windows.length > 0
      ? windows.map((w) => `${w.label}: ${w.usedPct}%`).join(' · ')
      : 'No Claude usage windows reported',
    windows,
  };
}

function parseClaudeModelsList(raw: unknown): DriverModelInfo[] {
  if (!Array.isArray(raw)) return [];
  const out: DriverModelInfo[] = [];
  for (const item of raw) {
    const r = asRecord(item);
    if (!r) continue;
    const rawId = typeof r['value'] === 'string'
      ? r['value']
      : typeof r['id'] === 'string'
        ? r['id']
        : typeof r['model'] === 'string'
          ? r['model']
          : '';
    if (!rawId.trim()) continue;
    const id = rawId.includes('/') ? rawId.trim() : `anthropic/${rawId.trim()}`;
    const displayName = typeof r['displayName'] === 'string' ? r['displayName'] : typeof r['label'] === 'string' ? r['label'] : id;
    const effortLevels = Array.isArray(r['effortLevels'])
      ? (r['effortLevels'] as unknown[]).filter((e): e is string => typeof e === 'string')
      : Array.isArray(r['supportedEffortLevels'])
        ? (r['supportedEffortLevels'] as unknown[]).filter((e): e is string => typeof e === 'string')
        : undefined;
    const defaultEffort = typeof r['defaultEffort'] === 'string' ? r['defaultEffort'] : undefined;
    out.push({
      id,
      displayName,
      providerId: 'anthropic',
      ...(effortLevels && effortLevels.length > 0 ? { effortLevels } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
    });
  }
  return out;
}

/**
 * Probe Claude Code capabilities, dynamic model catalog, account info, and quota windows
 * via streaming stdio control IPC without sending any user prompt turn.
 */
export async function probeClaudeCapabilities(options?: {
  readonly binaryPath?: string | undefined;
  readonly claudeConfigDir?: string | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly sandboxPolicy?: SpawnSandboxPolicy | undefined;
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  readonly spawnImpl?: ClaudeCapabilitiesSpawnFn | undefined;
  readonly spawnContainedImpl?: typeof spawnContainedProcess | undefined;
}): Promise<ClaudeCapabilitiesSnapshot> {
  const bin = options?.binaryPath ?? resolveHarnessBinary('claude', { env: options?.env }) ?? 'claude';
  const cwd = resolveSafeProbeCwd(options?.cwd);
  const env = buildClaudeHarnessEnv(options?.env ?? process.env, { claudeConfigDir: options?.claudeConfigDir });
  const timeoutMs = Math.max(500, options?.timeoutMs ?? 12_000);

  const args = [
    '--print',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--permission-prompt-tool', 'stdio',
    '--settings', JSON.stringify({ disableAllHooks: true, permissions: { allow: [] } }),
    '--setting-sources', 'user',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--allowedTools', '',
  ];

  const binds = resolveHarnessSandboxBinds('claude-code', { claudeConfigDir: options?.claudeConfigDir, env });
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
      ? options.spawnImpl([bin, ...args], { cwd, env })
      : spawnContained([bin, ...args], {
          cwd,
          env,
          sandboxPolicy: effectiveSandboxPolicy,
          boundary: requireOsContainment ? 'required' : 'host-allowed',
          isolateNetwork: false,
          extraRoBinds: binds.extraRoBinds,
          extraRwBinds: binds.extraRwBinds,
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
        });
  } catch {
    return {
      models: [],
      slashCommands: [],
      usage: normalizeClaudeUsageLimits(undefined),
    };
  }
  const probeAbort = new AbortController();
  void drainStream(proc.stderr, undefined, probeAbort.signal);

  const initReqId = `init_${randomUUID().slice(0, 8)}`;
  const usageReqId = `usage_${randomUUID().slice(0, 8)}`;

  let account: ClaudeAccountInfo | undefined;
  let models: DriverModelInfo[] = [];
  let slashCommands: string[] = [];
  let usageRaw: unknown;

  let finishProbe: () => void = () => {};
  let readOutPromise: Promise<void> = Promise.resolve();
  const donePromise = new Promise<void>((resolveDone) => {
    let resolved = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let cancelPromise: Promise<void> | null = null;
    const cancelReaderOnce = (): Promise<void> => {
      if (activeReader && !cancelPromise) {
        cancelPromise = activeReader.cancel().catch(() => {});
      }
      return cancelPromise ?? Promise.resolve();
    };
    const finish = (): void => {
      if (resolved) return;
      resolved = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      void cancelReaderOnce();
      resolveDone();
    };
    finishProbe = finish;
    if (!proc.stdout || !proc.stdin) {
      finish();
      return;
    }
    timer = setTimeout(finish, timeoutMs);
    unrefTimer(timer);

    const readOut = async (): Promise<void> => {
      if (!proc.stdout) { finish(); return; }
      const reader = proc.stdout.getReader();
      activeReader = reader;
      const decoder = new TextDecoder();
      const lineBuf = new NdjsonLineBuffer(4 * 1024 * 1024);
      let gotInit = false;
      let gotUsage = false;
      const handleProbeLine = (line: string): void => {
        let parsed: unknown;
        try { parsed = JSON.parse(line); } catch { return; }
        const msg = asRecord(parsed);
        if (!msg) return;
        const type = String(msg['type'] ?? '');
        if (type === 'system' && msg['subtype'] === 'init') {
          if (Array.isArray(msg['slash_commands'])) {
            slashCommands = (msg['slash_commands'] as unknown[]).filter((s): s is string => typeof s === 'string');
          }
          if (Array.isArray(msg['models'])) {
            models = parseClaudeModelsList(msg['models']);
          }
        } else if (type === 'control_response') {
          const resp = asRecord(msg['response']);
          const reqId = typeof resp?.['request_id'] === 'string' ? resp['request_id'] : '';
          const inner = asRecord(resp?.['response']) ?? resp;
          if (reqId === initReqId && inner) {
            gotInit = true;
            const acc = asRecord(inner['account']);
            if (acc) {
              account = {
                ...(typeof acc['email'] === 'string' ? { email: acc['email'] } : {}),
                ...(typeof acc['subscriptionType'] === 'string' ? { subscriptionType: acc['subscriptionType'] } : {}),
                ...(typeof acc['planLabel'] === 'string' ? { planLabel: acc['planLabel'] } : {}),
                ...(typeof acc['tokenSource'] === 'string' ? { tokenSource: acc['tokenSource'] } : {}),
                ...(typeof acc['apiKeySource'] === 'string' ? { apiKeySource: acc['apiKeySource'] } : {}),
              };
            }
            const parsedModels = parseClaudeModelsList(inner['models']);
            if (parsedModels.length > 0) models = parsedModels;
            if (Array.isArray(inner['commands'])) {
              slashCommands = (inner['commands'] as unknown[])
                .map((c) => (typeof c === 'string' ? c : typeof asRecord(c)?.['name'] === 'string' ? String(asRecord(c)!['name']) : ''))
                .filter(Boolean);
            }
            if (inner['usage'] || inner['rate_limits'] || inner['five_hour'] || inner['seven_day']) {
              usageRaw = inner['usage'] ?? inner;
              gotUsage = true;
            }
          } else if (reqId === usageReqId && inner) {
            gotUsage = true;
            usageRaw = inner['usage'] ?? inner;
          }
          if (gotInit && gotUsage) {
            finish();
          }
        }
      };
      try {
        while (!resolved) {
          const { value, done } = await reader.read();
          if (done) {
            const tail = decoder.decode();
            if (tail) {
              for (const line of lineBuf.push(tail)) handleProbeLine(line);
            }
            for (const line of lineBuf.flush()) handleProbeLine(line);
            break;
          }
          if (!value) continue;
          for (const line of lineBuf.push(decoder.decode(value, { stream: true }))) {
            handleProbeLine(line);
            if (resolved) break;
          }
        }
      } catch {
        // stream closed
      } finally {
        await (cancelPromise ?? reader.cancel().catch(() => {}));
        if (activeReader === reader) activeReader = null;
        reader.releaseLock();
        finish();
      }
    };
    readOutPromise = readOut();
  });

  try {
    if (proc.stdout && proc.stdin) {
      try {
        proc.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: initReqId, request: { subtype: 'initialize' } })}\n`);
        proc.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: usageReqId, request: { subtype: 'get_usage' } })}\n`);
      } catch {
        // Child exited or stdin errored before control requests could be written
        finishProbe();
      }
    } else {
      finishProbe();
    }
    await donePromise;
  } finally {
    probeAbort.abort();
    finishProbe();
    await readOutPromise.catch(() => {});
    await stopChildGracefully(proc, { graceMs: 250, forcedExitMs: 2_000 });
  }

  return {
    ...(account ? { account } : {}),
    models,
    slashCommands,
    usage: normalizeClaudeUsageLimits(usageRaw, { account }),
  };
}
