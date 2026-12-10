/**
 * T3-parity Claude Code capability, dynamic model, and live subscription quota probe.
 *
 * Exact T3 Code (`ClaudeProvider.ts:probeClaudeCapabilities` + `claudeUsageLimits.ts`) pattern:
 * - Spawns the user's installed `claude` binary through `@anthropic-ai/claude-agent-sdk`
 *   `query({ prompt: neverYielding, options: { pathToClaudeCodeExecutable, spawnClaudeCodeProcess } })`.
 * - A never-yielding async generator prompt runs local initialization IPC
 *   (`initializationResult()` + `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET`)
 *   without sending any Anthropic inference request.
 * - Extracts account metadata (`email`, `subscriptionType`, `tokenSource`, `apiKeySource`),
 *   dynamic models (`ModelInfo[]` with `supportedEffortLevels`), slash commands, and
 *   5-hour / 7-day / per-model / spend quota windows directly from the user's local Claude CLI.
 */
import {
  query as claudeSdkQuery,
  type ModelInfo as ClaudeModelInfo,
  type Options as ClaudeSdkOptions,
  type Query as ClaudeSdkQuery,
  type SDKControlGetUsageResponse,
  type SDKRateLimitInfo,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { summarizeError } from '../utils/error-display.js';
import { createClaudeContainedSpawnBridge, type ClaudeContainedSpawnBridgeOptions } from './claude-spawn-bridge.js';
import { sanitizeClaudeHostEnvironment } from './env.js';
import type {
  HarnessAuthAccountInfo,
  HarnessDiscoveredModel,
  HarnessUsageLimits,
  HarnessUsageWindow,
} from './types.js';

const PROBE_TIMEOUT_MS = 30_000;
const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;

export type ClaudeSdkQueryFactory = (params: {
  readonly prompt: AsyncIterable<SDKUserMessage>;
  readonly options: ClaudeSdkOptions;
}) => ClaudeSdkQuery;

export interface ClaudeCapabilitiesProbeResult {
  readonly account?: HarnessAuthAccountInfo | undefined;
  readonly models: readonly HarnessDiscoveredModel[];
  readonly slashCommands: readonly string[];
  readonly usage: HarnessUsageLimits;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function scopeToken(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function formatPlanLabel(subscriptionType: string | undefined): string | undefined {
  if (!subscriptionType) return undefined;
  const trimmed = subscriptionType.trim();
  if (!trimmed) return undefined;
  return `Claude ${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}`;
}

function parseWindow(
  id: string,
  kind: HarnessUsageWindow['kind'],
  label: string,
  windowDurationMins: number | undefined,
  raw: { readonly utilization?: number | null; readonly utilization_precise?: number | null; readonly resets_at?: string | null } | null | undefined,
): HarnessUsageWindow | null {
  if (!raw) return null;
  const percent = typeof raw.utilization_precise === 'number' && Number.isFinite(raw.utilization_precise)
    ? raw.utilization_precise
    : (typeof raw.utilization === 'number' && Number.isFinite(raw.utilization) ? raw.utilization : null);
  if (percent === null) return null;
  const resetsAt = typeof raw.resets_at === 'string' && raw.resets_at.trim().length > 0
    ? raw.resets_at.trim()
    : undefined;
  return {
    id,
    kind,
    label,
    usedPercent: clampPercent(percent),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
  };
}

/** Normalize T3's `SDKControlGetUsageResponse` into unified `HarnessUsageLimits`. */
export function normalizeClaudeUsageResponse(
  response: SDKControlGetUsageResponse | null | undefined,
  profileId: string,
  checkedAt: string,
): HarnessUsageLimits {
  if (!response) {
    return {
      harnessId: 'claude-code',
      profileId,
      checkedAt,
      windows: [],
      unavailableReason: 'probeFailed',
      message: 'Could not read Claude Code usage limits.',
    };
  }
  if (!response.rate_limits_available || !response.rate_limits) {
    const isTransient = response.rate_limits_available === true;
    return {
      harnessId: 'claude-code',
      profileId,
      checkedAt,
      windows: [],
      unavailableReason: isTransient ? 'probeFailed' : 'unsupported',
      message: isTransient
        ? 'Could not read Claude Code rate limits right now. Retry in a moment.'
        : 'Plan rate limits are only available for Claude subscription sign-ins.',
    };
  }

  const rl = response.rate_limits;
  const windows: HarnessUsageWindow[] = [];
  const fiveHour = parseWindow('five_hour', 'session', '5-hour session', SESSION_MINS, rl.five_hour);
  if (fiveHour) windows.push(fiveHour);
  const sevenDay = parseWindow('seven_day', 'weekly', 'Weekly (all models)', WEEK_MINS, rl.seven_day);
  if (sevenDay) windows.push(sevenDay);
  const opus = parseWindow('seven_day_opus', 'weekly', 'Weekly · Opus', WEEK_MINS, rl.seven_day_opus);
  if (opus) windows.push(opus);
  const sonnet = parseWindow('seven_day_sonnet', 'weekly', 'Weekly · Sonnet', WEEK_MINS, rl.seven_day_sonnet);
  if (sonnet) windows.push(sonnet);
  const oauthApps = parseWindow('seven_day_oauth_apps', 'weekly', 'Weekly · OAuth apps', WEEK_MINS, rl.seven_day_oauth_apps);
  if (oauthApps) windows.push(oauthApps);

  if (Array.isArray(rl.model_scoped)) {
    const seen = new Set(windows.map((w) => w.id));
    for (const bucket of rl.model_scoped) {
      const displayName = typeof bucket.display_name === 'string' ? bucket.display_name.trim() : '';
      if (!displayName) continue;
      const id = `seven_day_${scopeToken(displayName)}`;
      if (seen.has(id)) continue;
      const parsed = parseWindow(id, 'weekly', `Weekly · ${displayName}`, WEEK_MINS, bucket);
      if (parsed) {
        seen.add(id);
        windows.push(parsed);
      }
    }
  }

  // Optional extra spend budget (present on Team/Enterprise/Extra Usage accounts).
  // Supports both `spend` (minor-unit used/limit) and typed `extra_usage` (`is_enabled`, `utilization` or `used_credits`/`monthly_limit`).
  let spendAdded = false;
  const spendObj = (rl as { readonly spend?: unknown }).spend;
  if (spendObj && typeof spendObj === 'object' && !Array.isArray(spendObj)) {
    const rec = spendObj as {
      readonly enabled?: unknown;
      readonly used?: { readonly amount_minor?: unknown; readonly currency?: unknown; readonly exponent?: unknown };
      readonly limit?: { readonly amount_minor?: unknown; readonly currency?: unknown; readonly exponent?: unknown };
    };
    if (
      rec.enabled === true
      && typeof rec.used?.amount_minor === 'number'
      && typeof rec.limit?.amount_minor === 'number'
      && rec.limit.amount_minor > 0
      && rec.used.currency === rec.limit.currency
      && rec.used.exponent === rec.limit.exponent
    ) {
      windows.push({
        id: 'spend',
        kind: 'spend',
        label: 'Extra usage spend',
        usedPercent: clampPercent((rec.used.amount_minor / rec.limit.amount_minor) * 100),
      });
      spendAdded = true;
    }
  }
  if (!spendAdded && rl.extra_usage && rl.extra_usage.is_enabled === true) {
    const extra = rl.extra_usage;
    let pct: number | null = null;
    if (typeof extra.utilization === 'number' && Number.isFinite(extra.utilization)) {
      pct = extra.utilization;
    } else if (
      typeof extra.used_credits === 'number'
      && Number.isFinite(extra.used_credits)
      && typeof extra.monthly_limit === 'number'
      && Number.isFinite(extra.monthly_limit)
      && extra.monthly_limit > 0
    ) {
      pct = (extra.used_credits / extra.monthly_limit) * 100;
    }
    if (pct !== null) {
      windows.push({
        id: 'spend',
        kind: 'spend',
        label: 'Extra usage spend',
        usedPercent: clampPercent(pct),
      });
    }
  }

  return {
    harnessId: 'claude-code',
    profileId,
    checkedAt,
    windows,
    ...(windows.length === 0 ? { unavailableReason: 'unsupported' as const, message: 'No active subscription quota windows reported.' } : {}),
  };
}

/** Normalize a live streamed `SDKRateLimitInfo` frame into a partial `HarnessUsageLimits`. */
export function normalizeClaudeStreamedRateLimit(
  info: SDKRateLimitInfo,
  profileId: string,
  checkedAt: string,
): HarnessUsageLimits | null {
  if (typeof info.utilization !== 'number' || !Number.isFinite(info.utilization)) return null;
  const rawType = info.rateLimitType ?? 'five_hour';
  const kind: HarnessUsageWindow['kind'] = rawType === 'five_hour' ? 'session' : rawType === 'overage' ? 'spend' : 'weekly';
  const label = rawType === 'five_hour'
    ? '5-hour session'
    : rawType === 'seven_day'
      ? 'Weekly (all models)'
      : rawType === 'seven_day_opus'
        ? 'Weekly · Opus'
        : rawType === 'seven_day_sonnet'
          ? 'Weekly · Sonnet'
          : rawType === 'overage'
            ? 'Extra usage'
            : `Weekly · ${rawType}`;
  const resetsAt = typeof info.resetsAt === 'number' && Number.isFinite(info.resetsAt) && info.resetsAt > 0
    ? new Date(info.resetsAt >= 1e12 ? info.resetsAt : info.resetsAt * 1000).toISOString()
    : undefined;
  // Streamed SDKRateLimitInfo.utilization is always a 0..1+ fraction (T3 claudeUsageLimits.ts).
  const pct = info.utilization * 100;
  return {
    harnessId: 'claude-code',
    profileId,
    checkedAt,
    windows: [{
      id: rawType === 'overage' ? 'spend' : rawType,
      kind,
      label,
      usedPercent: clampPercent(pct),
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      ...(kind === 'session' ? { windowDurationMins: SESSION_MINS } : kind === 'weekly' ? { windowDurationMins: WEEK_MINS } : {}),
    }],
  };
}

function mapClaudeModelInfo(models: readonly ClaudeModelInfo[] | undefined): HarnessDiscoveredModel[] {
  if (!Array.isArray(models)) return [];
  const seen = new Set<string>();
  const out: HarnessDiscoveredModel[] = [];
  for (let i = 0; i < models.length; i += 1) {
    const entry = models[i];
    if (!entry) continue;
    const id = entry.value?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const resolvedModel = entry.resolvedModel?.trim() || undefined;
    const name = entry.displayName?.trim() || id;
    const description = entry.description?.trim() || undefined;
    const effortLevels = Array.isArray(entry.supportedEffortLevels) && entry.supportedEffortLevels.length > 0
      ? [...entry.supportedEffortLevels]
      : undefined;
    out.push({
      id,
      ...(resolvedModel !== undefined ? { resolvedModel } : {}),
      name,
      ...(description !== undefined ? { description } : {}),
      ...(i === 0 ? { isDefault: true } : {}),
      ...(effortLevels !== undefined ? { effortLevels } : {}),
    });
  }
  return out;
}

function waitForAbortSignal(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}

export function hasManagedClaudeMcpConfig(platform: NodeJS.Platform = process.platform): boolean {
  const candidates = platform === 'darwin'
    ? ['/Library/Application Support/ClaudeCode/managed-mcp.json']
    : platform === 'win32'
      ? ['C:\\Program Files\\ClaudeCode\\managed-mcp.json']
      : ['/etc/claude-code/managed-mcp.json'];
  return candidates.some((candidate) => {
    try {
      return existsSync(candidate);
    } catch {
      return false;
    }
  });
}

/**
 * Probe Claude Code's live account info, dynamic model catalog, slash commands,
 * and subscription quota windows using T3's never-yielding prompt IPC pattern
 * (zero Anthropic inference request).
 */
export async function probeClaudeCapabilities(input: {
  readonly binaryPath: string;
  readonly profileId?: string | undefined;
  readonly claudeConfigDir?: string | undefined;
  readonly cwd?: string | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly includeUsage?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly queryFactory?: ClaudeSdkQueryFactory | undefined;
  readonly spawnImpl?: ClaudeContainedSpawnBridgeOptions['spawnImpl'];
  readonly now?: (() => number) | undefined;
}): Promise<ClaudeCapabilitiesProbeResult> {
  const profileId = input.profileId?.trim() || 'default';
  const cwd = input.cwd ?? homedir();
  const timeoutMs = input.timeoutMs ?? PROBE_TIMEOUT_MS;
  const now = input.now ?? Date.now;
  const checkedAt = new Date(now()).toISOString();
  const env = sanitizeClaudeHostEnvironment(input.baseEnv ?? process.env, {
    ...(input.claudeConfigDir !== undefined ? { claudeConfigDir: input.claudeConfigDir } : {}),
  });

  const abortController = new AbortController();
  const neverYieldingPrompt: AsyncGenerator<SDKUserMessage, void, unknown> = (async function* () {
    await waitForAbortSignal(abortController.signal);
  })();

  const spawnClaudeCodeProcess = createClaudeContainedSpawnBridge({
    cwd,
    ...(input.spawnImpl !== undefined ? { spawnImpl: input.spawnImpl } : {}),
  });
  const factory: ClaudeSdkQueryFactory = input.queryFactory ?? ((params) => claudeSdkQuery(params));

  let activeQuery: ClaudeSdkQuery | null = null;
  try {
    activeQuery = factory({
      prompt: neverYieldingPrompt,
      options: {
        pathToClaudeCodeExecutable: input.binaryPath,
        spawnClaudeCodeProcess,
        abortController,
        cwd,
        env,
        persistSession: false,
        allowedTools: [],
        settings: { disableAllHooks: true },
        settingSources: ['user', 'project', 'local'],
        ...(!hasManagedClaudeMcpConfig() ? { strictMcpConfig: true } : {}),
        mcpServers: {},
      },
    });

    let init: Awaited<ReturnType<ClaudeSdkQuery['initializationResult']>>;
    try {
      init = await withTimeout(
        activeQuery.initializationResult(),
        timeoutMs,
        'Claude Code capabilities initialize',
      );
    } catch (initErr) {
      return {
        models: [],
        slashCommands: [],
        usage: {
          harnessId: 'claude-code',
          profileId,
          checkedAt: new Date(now()).toISOString(),
          windows: [],
          unavailableReason: 'probeFailed',
          message: `Could not initialize Claude Code probe: ${summarizeError(initErr)}`,
        },
      };
    }

    const rawAccount = init.account as {
      readonly email?: string | undefined;
      readonly subscriptionType?: string | undefined;
      readonly tokenSource?: string | undefined;
      readonly apiKeySource?: string | undefined;
    } | undefined;
    const planLabel = formatPlanLabel(rawAccount?.subscriptionType);
    const account: HarnessAuthAccountInfo | undefined = rawAccount
      ? {
          ...(rawAccount.email ? { email: rawAccount.email } : {}),
          ...(rawAccount.subscriptionType ? { subscriptionType: rawAccount.subscriptionType } : {}),
          ...(planLabel ? { planLabel } : {}),
          ...(rawAccount.tokenSource ? { tokenSource: rawAccount.tokenSource } : {}),
          ...(rawAccount.apiKeySource ? { apiKeySource: rawAccount.apiKeySource } : {}),
        }
      : undefined;

    const models = mapClaudeModelInfo(init.models);
    const slashCommands = Array.isArray(init.commands)
      ? init.commands
          .map((c) => (typeof c.name === 'string' ? c.name.trim() : ''))
          .filter((name) => name.length > 0)
      : [];

    let usage: HarnessUsageLimits;
    if (input.includeUsage !== false && typeof activeQuery.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET === 'function') {
      try {
        const usageRes = await withTimeout(
          activeQuery.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
          timeoutMs,
          'Claude Code usage probe',
        );
        usage = normalizeClaudeUsageResponse(usageRes, profileId, new Date(now()).toISOString());
      } catch (err) {
        usage = {
          harnessId: 'claude-code',
          profileId,
          checkedAt: new Date(now()).toISOString(),
          windows: [],
          unavailableReason: 'probeFailed',
          message: `Could not read Claude Code usage limits: ${summarizeError(err)}`,
        };
      }
    } else {
      usage = {
        harnessId: 'claude-code',
        profileId,
        checkedAt,
        windows: [],
        unavailableReason: 'unsupported',
      };
    }

    return {
      ...(account !== undefined ? { account } : {}),
      models,
      slashCommands,
      usage,
    };
  } finally {
    if (!abortController.signal.aborted) {
      abortController.abort();
    }
    try {
      activeQuery?.close();
    } catch {
      // Ignore teardown errors on aborted probe.
    }
  }
}
