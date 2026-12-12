import { randomUUID } from 'node:crypto';
import {
  buildClaudeHarnessEnv,
  drainStream,
  NdjsonLineBuffer,
  resolveHarnessBinary,
  type DriverModelInfo,
  type DriverUsageLimits,
  type DriverUsageWindow,
} from '@goodvibes/driver-core';
import { spawnContainedProcess, stopChildGracefully, type ContainedProcessHandle } from '@goodvibes/sandbox';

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

function toPct(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  // Normalize either 0..1 fraction or 0..100 percentage
  if (val >= 0 && val <= 1) return Math.round(val * 100);
  return Math.max(0, Math.min(100, Math.round(val)));
}

/** Normalize Claude usage payloads (`five_hour`, `seven_day`, per-model, extra spend) into `DriverUsageLimits`. */
export function normalizeClaudeUsageLimits(
  raw: unknown,
  options?: { readonly partial?: boolean | undefined; readonly account?: ClaudeAccountInfo | undefined },
): DriverUsageLimits {
  const rec = asRecord(raw);
  if (!rec) {
    return {
      driverId: 'claude-code',
      available: false,
      windows: [],
    };
  }
  const windows: DriverUsageWindow[] = [];
  const pushWindow = (label: string, obj: unknown, defaultDurationMinutes?: number): void => {
    const w = asRecord(obj);
    if (!w) return;
    const pct = toPct(w['utilization'] ?? w['usedPct'] ?? w['usedPercent'] ?? w['percentUsed']);
    if (pct === null) return;
    const resetsAt = typeof w['resets_at'] === 'string'
      ? w['resets_at']
      : typeof w['resetsAt'] === 'string'
        ? w['resetsAt']
        : undefined;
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
  pushWindow('extra-usage', rec['extra_usage'] ?? rec['extraUsage']);

  // Also support array-shaped windows if present
  if (Array.isArray(rec['windows'])) {
    for (const item of rec['windows']) {
      const w = asRecord(item);
      if (!w) continue;
      const label = typeof w['label'] === 'string' ? w['label'] : typeof w['rateLimitType'] === 'string' ? w['rateLimitType'] : 'quota';
      pushWindow(label, w);
    }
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
  readonly spawnImpl?: ClaudeCapabilitiesSpawnFn | undefined;
}): Promise<ClaudeCapabilitiesSnapshot> {
  const bin = options?.binaryPath ?? resolveHarnessBinary('claude', { env: options?.env }) ?? 'claude';
  const cwd = options?.cwd ?? process.cwd();
  const env = buildClaudeHarnessEnv(options?.env ?? process.env, { claudeConfigDir: options?.claudeConfigDir });
  const timeoutMs = Math.max(500, options?.timeoutMs ?? 12_000);

  const args = [
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--permission-prompt-tool', 'stdio',
  ];

  const proc = options?.spawnImpl
    ? options.spawnImpl([bin, ...args], { cwd, env })
    : spawnContainedProcess([bin, ...args], {
        cwd,
        env,
        sandboxPolicy: 'host',
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      });
  void drainStream(proc.stderr);

  const initReqId = `init_${randomUUID().slice(0, 8)}`;
  const usageReqId = `usage_${randomUUID().slice(0, 8)}`;

  let account: ClaudeAccountInfo | undefined;
  let models: DriverModelInfo[] = [];
  let slashCommands: string[] = [];
  let usageRaw: unknown;

  const donePromise = new Promise<void>((resolveDone) => {
    let resolved = false;
    const finish = (): void => {
      if (resolved) return;
      resolved = true;
      resolveDone();
    };
    const timer = setTimeout(finish, timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();

    const readOut = async (): Promise<void> => {
      if (!proc.stdout) { finish(); return; }
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      const lineBuf = new NdjsonLineBuffer(4 * 1024 * 1024);
      let gotInit = false;
      let gotUsage = false;
      try {
        while (!resolved) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value) continue;
          for (const line of lineBuf.push(decoder.decode(value, { stream: true }))) {
            let msg: Record<string, unknown>;
            try { msg = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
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
                if (inner['usage'] || inner['five_hour'] || inner['seven_day']) {
                  usageRaw = inner['usage'] ?? inner;
                  gotUsage = true;
                }
              } else if (reqId === usageReqId && inner) {
                gotUsage = true;
                usageRaw = inner['usage'] ?? inner;
              }
              if (gotInit && gotUsage) {
                clearTimeout(timer);
                finish();
                break;
              }
            }
          }
        }
      } catch {
        // stream closed
      } finally {
        clearTimeout(timer);
        reader.releaseLock();
        finish();
      }
    };
    void readOut();
  });

  try {
    proc.stdin?.write(`${JSON.stringify({ type: 'control_request', request_id: initReqId, request: { subtype: 'initialize' } })}\n`);
    proc.stdin?.write(`${JSON.stringify({ type: 'control_request', request_id: usageReqId, request: { subtype: 'get_usage' } })}\n`);
    await donePromise;
  } finally {
    await stopChildGracefully(proc, { graceMs: 250, forcedExitMs: 2_000 });
  }

  return {
    ...(account ? { account } : {}),
    models,
    slashCommands,
    usage: normalizeClaudeUsageLimits(usageRaw, { account }),
  };
}
