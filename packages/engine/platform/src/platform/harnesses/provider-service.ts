/**
 * Unified T3-parity Provider Service for hosted CLI subscription harnesses
 * (`claude-code` and `antigravity`).
 *
 * Coordinates:
 * - Multi-account profile directories (`resolveClaudeProfileDir` / `resolveAntigravityProfileDir`)
 * - In-app OAuth sign-in / code submission / cancel / sign-out flows
 * - Live subscription quota polling & caching (with generation guards against stale-account
 *   resurrection, in-flight probe coalescing, no negative caching of transient errors, and
 *   streamed Claude `SDKRateLimitEvent` ingestion)
 * - Dynamic model & effort/thinking-level discovery & caching
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  ANTIGRAVITY_AUTH_METHODS,
  AntigravityAuthFlowManager,
  checkAntigravityAuthStatus,
  logoutAntigravityAuth,
  type AntigravityAuthSpawnFn,
} from './antigravity-auth.js';
import {
  buildAntigravityProfilePaths,
  resolveAntigravityProfileDir,
} from './antigravity-profile.js';
import {
  probeAntigravityModels,
  probeAntigravityUsageLimits,
  type AntigravityProbeSpawnFn,
} from './antigravity-usage.js';
import {
  CLAUDE_AUTH_METHODS,
  ClaudeAuthFlowManager,
  checkClaudeAuthStatus,
  logoutClaudeAuth,
  resolveClaudeProfileDir,
  type ClaudeAuthCommandRunner,
} from './claude-auth.js';
import {
  probeClaudeCapabilities,
  type ClaudeCapabilitiesProbeResult,
  type ClaudeSdkQueryFactory,
} from './claude-capabilities.js';
import { resolveHostedHarness } from './discovery.js';
import {
  ANTIGRAVITY_PAUSED_MESSAGE,
  HostedHarnessPausedError,
  isHarnessPaused,
} from './routing.js';
import {
  checkMuseStatus,
  probeMuseModels,
  type MuseHostLike,
  type MuseMspSpawnFn,
  type MuseVersionRunner,
} from './muse-capabilities.js';
import type {
  DiscoveredHostedHarness,
  HarnessAuthAccountInfo,
  HarnessAuthFlowSnapshot,
  HarnessAuthStatus,
  HarnessDiscoveredModel,
  HarnessUsageLimits,
  HostedDiscoveryIo,
  HostedHarnessId,
} from './types.js';

export type ManagedAuthHarnessId = 'claude-code' | 'antigravity';

export interface HostedHarnessProviderServiceDeps {
  /** Base state directory for isolated per-profile directories (`<stateDir>/providers/...`). */
  readonly stateDir?: string | undefined;
  /** Default workspace cwd used for short-lived model/capability probes. */
  readonly defaultCwd?: string | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly discoveryIo?: HostedDiscoveryIo | undefined;
  readonly now?: (() => number) | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly userHome?: string | undefined;
  readonly claudeAuthRunner?: ClaudeAuthCommandRunner | undefined;
  readonly claudeQueryFactory?: ClaudeSdkQueryFactory | undefined;
  readonly antigravityAuthSpawn?: AntigravityAuthSpawnFn | undefined;
  readonly antigravityProbeSpawn?: AntigravityProbeSpawnFn | undefined;
  readonly museVersionRunner?: MuseVersionRunner | undefined;
  readonly museCreateHost?: ((opts: Parameters<typeof import('./muse-capabilities.js').createMuseSdkHost>[0]) => Promise<MuseHostLike>) | undefined;
  readonly museSpawnMsp?: MuseMspSpawnFn | undefined;
  readonly usageCacheTtlMs?: number | undefined;
  readonly modelsCacheTtlMs?: number | undefined;
}

const DEFAULT_USAGE_CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_MODELS_CACHE_TTL_MS = 10 * 60_000;

interface CachedEntry<T> {
  readonly value: T;
  readonly cachedAt: number;
  readonly partial?: boolean | undefined;
}

export function isManagedAuthHarnessId(harnessId: string): harnessId is ManagedAuthHarnessId {
  if (isHarnessPaused(harnessId)) return false;
  return harnessId === 'claude-code' || harnessId === 'antigravity';
}

export class HostedHarnessProviderService {
  private readonly stateDir: string;
  private readonly defaultCwd: string;
  private readonly now: () => number;
  private readonly usageCacheTtlMs: number;
  private readonly modelsCacheTtlMs: number;

  private readonly claudeFlowManager: ClaudeAuthFlowManager;
  private readonly antigravityFlows = new Map<string, AntigravityAuthFlowManager>();
  private readonly usageCache = new Map<string, CachedEntry<HarnessUsageLimits>>();
  private readonly modelsCache = new Map<string, CachedEntry<readonly HarnessDiscoveredModel[]>>();
  private readonly accountCache = new Map<string, CachedEntry<HarnessAuthAccountInfo>>();
  private readonly cacheGeneration = new Map<string, number>();
  private readonly inFlightClaudeProbes = new Map<string, Promise<ClaudeCapabilitiesProbeResult>>();
  private readonly inFlightAgyUsageProbes = new Map<string, Promise<HarnessUsageLimits>>();
  private readonly inFlightAgyModelProbes = new Map<string, Promise<readonly HarnessDiscoveredModel[]>>();
  private readonly inFlightMuseModelProbes = new Map<string, Promise<readonly HarnessDiscoveredModel[]>>();

  constructor(private readonly deps: HostedHarnessProviderServiceDeps = {}) {
    const home = deps.userHome ?? homedir();
    this.stateDir = deps.stateDir ?? join(home, '.goodvibes');
    this.defaultCwd = deps.defaultCwd ?? process.cwd();
    this.now = deps.now ?? Date.now;
    this.usageCacheTtlMs = deps.usageCacheTtlMs ?? DEFAULT_USAGE_CACHE_TTL_MS;
    this.modelsCacheTtlMs = deps.modelsCacheTtlMs ?? DEFAULT_MODELS_CACHE_TTL_MS;
    this.claudeFlowManager = new ClaudeAuthFlowManager({
      ...(deps.claudeAuthRunner !== undefined ? { runner: deps.claudeAuthRunner } : {}),
      ...(deps.platform !== undefined ? { platform: deps.platform } : {}),
      now: this.now,
      onChanged: (profileId) => {
        this.invalidateCaches('claude-code', profileId);
      },
    });
  }

  private normalizeProfileId(profileId?: string): string {
    const trimmed = profileId?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : 'default';
  }

  private cacheKey(harnessId: HostedHarnessId, profileId: string): string {
    return `${harnessId}:${profileId}`;
  }

  private generationOf(key: string): number {
    return this.cacheGeneration.get(key) ?? 0;
  }

  private bumpGeneration(key: string): void {
    this.cacheGeneration.set(key, this.generationOf(key) + 1);
  }

  private resolveBinary(harnessId: HostedHarnessId): DiscoveredHostedHarness | null {
    return resolveHostedHarness(harnessId, undefined, this.deps.discoveryIo);
  }

  /**
   * Resolve the isolated config/profile directory for a `(harnessId, profileId)`
   * pair. For Claude `'default'`, returns `undefined` so `CLAUDE_CONFIG_DIR`
   * stays unset and macOS Keychain / `~/.claude` Terminal login works.
   */
  resolveProfileDir(harnessId: ManagedAuthHarnessId, profileId?: string): string | undefined {
    const normalized = this.normalizeProfileId(profileId);
    if (harnessId === 'claude-code') {
      return resolveClaudeProfileDir(this.stateDir, normalized);
    }
    return resolveAntigravityProfileDir(this.stateDir, normalized);
  }

  private getOrCreateAntigravityFlowManager(profileId: string): AntigravityAuthFlowManager {
    let manager = this.antigravityFlows.get(profileId);
    if (!manager) {
      manager = new AntigravityAuthFlowManager({
        ...(this.deps.antigravityAuthSpawn !== undefined ? { spawn: this.deps.antigravityAuthSpawn } : {}),
        now: this.now,
      });
      this.antigravityFlows.set(profileId, manager);
    }
    return manager;
  }

  private invalidateCaches(harnessId: ManagedAuthHarnessId, profileId: string): void {
    const key = this.cacheKey(harnessId, profileId);
    this.bumpGeneration(key);
    this.usageCache.delete(key);
    this.modelsCache.delete(key);
    this.accountCache.delete(key);
    this.inFlightClaudeProbes.delete(key);
    this.inFlightAgyUsageProbes.delete(key);
    this.inFlightAgyModelProbes.delete(key);
  }

  async getAuthStatus(
    harnessId: HostedHarnessId,
    options: { readonly profileId?: string | undefined } = {},
  ): Promise<HarnessAuthStatus> {
    const profileId = this.normalizeProfileId(options.profileId);
    const resolved = this.resolveBinary(harnessId);

    if (harnessId === 'claude-code') {
      const activeFlow = this.claudeFlowManager.getActiveFlowForProfile(profileId) ?? undefined;
      if (!resolved || !resolved.available) {
        return {
          harnessId: 'claude-code',
          profileId,
          loggedIn: false,
          available: false,
          authMethods: CLAUDE_AUTH_METHODS,
          ...(activeFlow !== undefined ? { activeFlow } : {}),
          message: 'Claude Code CLI (claude) is not installed on this machine.',
        };
      }
      const configDir = this.resolveProfileDir('claude-code', profileId);
      const checked = await checkClaudeAuthStatus({
        binaryPath: resolved.binaryPath,
        ...(configDir !== undefined ? { claudeConfigDir: configDir } : {}),
        ...(this.deps.baseEnv !== undefined ? { baseEnv: this.deps.baseEnv } : {}),
        ...(this.deps.claudeAuthRunner !== undefined ? { runner: this.deps.claudeAuthRunner } : {}),
        ...(this.deps.userHome !== undefined ? { homeDir: this.deps.userHome } : {}),
      });
      const cachedAccount = checked.loggedIn
        ? this.accountCache.get(this.cacheKey('claude-code', profileId))?.value
        : undefined;
      return {
        harnessId: 'claude-code',
        profileId,
        loggedIn: checked.loggedIn,
        available: true,
        binaryPath: resolved.binaryPath,
        authMethods: CLAUDE_AUTH_METHODS,
        ...(cachedAccount !== undefined ? { account: cachedAccount } : {}),
        ...(activeFlow !== undefined ? { activeFlow } : {}),
        message: checked.loggedIn
          ? 'Signed in to Claude Code.'
          : (checked.rawError ?? 'Sign in to Claude Code to use your Claude subscription.'),
      };
    }

    if (harnessId === 'antigravity') {
      if (isHarnessPaused('antigravity')) {
        return {
          harnessId: 'antigravity',
          profileId,
          loggedIn: false,
          available: false,
          authMethods: [],
          message: ANTIGRAVITY_PAUSED_MESSAGE,
        };
      }
      // Read-only lookup: never allocate a new AntigravityAuthFlowManager entry on read.
      const activeFlow = this.antigravityFlows.get(profileId)?.getSnapshot() ?? undefined;
      const profileDir = this.resolveProfileDir('antigravity', profileId);
      let status = await checkAntigravityAuthStatus({
        ...(resolved && resolved.available ? { binaryPath: resolved.binaryPath } : {}),
        ...(profileDir !== undefined ? { profileDir } : {}),
        profileId,
        ...(this.deps.userHome !== undefined ? { userHome: this.deps.userHome } : {}),
        now: this.now,
      });
      // For the default profile, if no GoodVibes-managed token exists yet, fall back to
      // checking the user's global `~/.gemini` sign-in (matching HostedHarnessManager.start).
      if (profileId === 'default' && resolved?.available && !status.loggedIn) {
        const globalStatus = await checkAntigravityAuthStatus({
          binaryPath: resolved.binaryPath,
          profileId,
          ...(this.deps.userHome !== undefined ? { userHome: this.deps.userHome } : {}),
          now: this.now,
        });
        if (globalStatus.loggedIn) {
          status = globalStatus;
        }
      }
      return {
        ...status,
        ...(activeFlow !== undefined ? { activeFlow } : {}),
      };
    }

    if (harnessId === 'muse') {
      if (!resolved || !resolved.available) {
        return {
          harnessId: 'muse',
          profileId,
          loggedIn: false,
          available: false,
          authMethods: [],
          message: 'Muse Code CLI (muse) is not installed on this machine. Install Muse Code and run `muse login`.',
        };
      }
      const checked = await checkMuseStatus({
        binaryPath: resolved.binaryPath,
        cwd: this.defaultCwd,
        ...(this.deps.baseEnv !== undefined ? { baseEnv: this.deps.baseEnv } : {}),
        ...(this.deps.museVersionRunner !== undefined ? { runner: this.deps.museVersionRunner } : {}),
      });
      const cachedAccount = this.accountCache.get(this.cacheKey('muse', profileId))?.value;
      return {
        harnessId: 'muse',
        profileId,
        loggedIn: checked.runnable,
        available: checked.runnable,
        binaryPath: resolved.binaryPath,
        authMethods: [],
        ...(cachedAccount !== undefined ? { account: cachedAccount } : {}),
        message: checked.message,
      };
    }

    return {
      harnessId,
      profileId,
      loggedIn: Boolean(resolved?.available),
      available: Boolean(resolved?.available),
      ...(resolved?.available ? { binaryPath: resolved.binaryPath } : {}),
      authMethods: [],
      message: resolved?.available
        ? `${resolved.title} manages sign-in through its own CLI.`
        : `${harnessId} CLI is not installed on this machine.`,
    };
  }

  async startAuth(
    harnessId: HostedHarnessId,
    options: {
      readonly methodId?: string | undefined;
      readonly profileId?: string | undefined;
      readonly sameMachine?: boolean | undefined;
      readonly timeoutMs?: number | undefined;
    } = {},
  ): Promise<HarnessAuthFlowSnapshot> {
    if (isHarnessPaused(harnessId)) {
      throw new HostedHarnessPausedError('antigravity');
    }
    if (!isManagedAuthHarnessId(harnessId)) {
      throw new Error(`In-app sign-in is only supported for Claude Code (got "${harnessId}").`);
    }
    const profileId = this.normalizeProfileId(options.profileId);
    const resolved = this.resolveBinary(harnessId);
    if (!resolved || !resolved.available) {
      throw new Error(`${harnessId} CLI is not installed on this machine.`);
    }

    if (harnessId === 'claude-code') {
      const configDir = this.resolveProfileDir('claude-code', profileId);
      return this.claudeFlowManager.startLogin({
        binaryPath: resolved.binaryPath,
        profileId,
        ...(options.methodId !== undefined ? { methodId: options.methodId } : {}),
        ...(configDir !== undefined ? { claudeConfigDir: configDir } : {}),
        ...(options.sameMachine !== undefined ? { sameMachine: options.sameMachine } : {}),
        ...(this.deps.baseEnv !== undefined ? { baseEnv: this.deps.baseEnv } : {}),
      });
    }

    const profileDir = this.resolveProfileDir('antigravity', profileId)!;
    const manager = this.getOrCreateAntigravityFlowManager(profileId);
    return manager.start({
      binaryPath: resolved.binaryPath,
      profileDir,
      profileId,
      ...(options.methodId !== undefined ? { methodId: options.methodId } : {}),
      ...(this.deps.baseEnv !== undefined ? { baseEnv: this.deps.baseEnv } : {}),
      ...(this.deps.userHome !== undefined ? { userHome: this.deps.userHome } : {}),
      ...(this.deps.platform !== undefined ? { platform: this.deps.platform } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      onAuthenticated: () => {
        this.invalidateCaches('antigravity', profileId);
      },
    });
  }

  async submitAuthCode(
    harnessId: HostedHarnessId,
    flowId: string,
    code: string,
    options: { readonly profileId?: string | undefined } = {},
  ): Promise<HarnessAuthFlowSnapshot> {
    if (isHarnessPaused(harnessId)) {
      throw new HostedHarnessPausedError('antigravity');
    }
    if (!isManagedAuthHarnessId(harnessId)) {
      throw new Error(`In-app sign-in is only supported for Claude Code (got "${harnessId}").`);
    }
    const profileId = this.normalizeProfileId(options.profileId);
    if (harnessId === 'claude-code') {
      return this.claudeFlowManager.submitCode(flowId, code);
    }
    const manager = this.antigravityFlows.get(profileId);
    if (!manager) {
      throw new Error('No active Antigravity sign-in flow for this profile.');
    }
    return manager.submitCode(flowId, code);
  }

  async cancelAuth(
    harnessId: HostedHarnessId,
    options: { readonly flowId?: string | undefined; readonly profileId?: string | undefined } = {},
  ): Promise<{ readonly cancelled: boolean }> {
    if (!isManagedAuthHarnessId(harnessId)) {
      return { cancelled: false };
    }
    const profileId = this.normalizeProfileId(options.profileId);
    if (harnessId === 'claude-code') {
      const targetFlowId = options.flowId ?? this.claudeFlowManager.getActiveFlowForProfile(profileId)?.flowId;
      if (!targetFlowId) return { cancelled: false };
      return { cancelled: await this.claudeFlowManager.cancel(targetFlowId) };
    }
    const manager = this.antigravityFlows.get(profileId);
    if (!manager) return { cancelled: false };
    return { cancelled: await manager.cancel(options.flowId) };
  }

  async logout(
    harnessId: HostedHarnessId,
    options: { readonly profileId?: string | undefined } = {},
  ): Promise<{ readonly ok: boolean; readonly message: string }> {
    if (isHarnessPaused(harnessId)) {
      throw new HostedHarnessPausedError('antigravity');
    }
    if (!isManagedAuthHarnessId(harnessId)) {
      throw new Error(`In-app sign-out is only supported for Claude Code (got "${harnessId}").`);
    }
    const profileId = this.normalizeProfileId(options.profileId);
    await this.cancelAuth(harnessId, { profileId });
    this.invalidateCaches(harnessId, profileId);

    if (harnessId === 'claude-code') {
      const resolved = this.resolveBinary('claude-code');
      if (!resolved || !resolved.available) {
        return { ok: true, message: 'Claude Code CLI is not installed.' };
      }
      const configDir = this.resolveProfileDir('claude-code', profileId);
      return logoutClaudeAuth({
        binaryPath: resolved.binaryPath,
        ...(configDir !== undefined ? { claudeConfigDir: configDir } : {}),
        ...(this.deps.baseEnv !== undefined ? { baseEnv: this.deps.baseEnv } : {}),
        ...(this.deps.claudeAuthRunner !== undefined ? { runner: this.deps.claudeAuthRunner } : {}),
        ...(this.deps.userHome !== undefined ? { homeDir: this.deps.userHome } : {}),
      });
    }

    const profileDir = this.resolveProfileDir('antigravity', profileId)!;
    await logoutAntigravityAuth({ profileDir, profileId });
    return { ok: true, message: 'Signed out of Antigravity.' };
  }

  /**
   * Ingest a live streamed `SDKRateLimitEvent` quota update from an active
   * `ClaudeHarnessSession` into the usage cache without suppressing a full
   * multi-window probe when the cache does not yet hold a full probe result.
   */
  recordClaudeRateLimit(limits: HarnessUsageLimits, profileId?: string): void {
    const normalized = this.normalizeProfileId(profileId ?? limits.profileId);
    const key = this.cacheKey('claude-code', normalized);
    const existingEntry = this.usageCache.get(key);
    const nowMs = this.now();
    if (
      existingEntry !== undefined
      && (nowMs - existingEntry.cachedAt) < this.usageCacheTtlMs
      && existingEntry.value.windows.length > 0
      && limits.windows.length > 0
    ) {
      const merged = new Map(existingEntry.value.windows.map((w) => [w.id, w]));
      for (const next of limits.windows) {
        merged.set(next.id, next);
      }
      this.usageCache.set(key, {
        value: {
          harnessId: 'claude-code',
          profileId: normalized,
          windows: [...merged.values()],
          checkedAt: limits.checkedAt,
        },
        // Preserve full-probe cachedAt so non-streamed windows (e.g. seven_day/spend) still expire on schedule.
        cachedAt: existingEntry.partial === true ? nowMs : existingEntry.cachedAt,
        partial: existingEntry.partial === true,
      });
      return;
    }
    this.usageCache.set(key, {
      value: { ...limits, profileId: normalized },
      cachedAt: nowMs,
      partial: true,
    });
  }

  /**
   * Ingest a live streamed MSP `usage/changed` subscription quota report from
   * an active `MuseHarnessSession` into the usage cache (matching T3 `MuseAdapterV2`).
   */
  recordMuseUsageLimits(limits: HarnessUsageLimits, profileId?: string): void {
    const normalized = this.normalizeProfileId(profileId ?? limits.profileId);
    const key = this.cacheKey('muse', normalized);
    this.usageCache.set(key, {
      value: { ...limits, harnessId: 'muse', profileId: normalized },
      cachedAt: this.now(),
      partial: false,
    });
    const tierMatch = limits.message?.match(/^Muse plan:\s*(.+)$/);
    if (tierMatch?.[1]) {
      this.accountCache.set(key, {
        value: { planLabel: tierMatch[1].trim() },
        cachedAt: this.now(),
      });
    }
  }

  private async runClaudeProbe(
    profileId: string,
    cwd: string,
  ): Promise<ClaudeCapabilitiesProbeResult> {
    const key = this.cacheKey('claude-code', profileId);
    const existing = this.inFlightClaudeProbes.get(key);
    if (existing) return existing;

    const resolved = this.resolveBinary('claude-code');
    if (!resolved || !resolved.available) {
      return {
        models: [],
        slashCommands: [],
        usage: {
          harnessId: 'claude-code',
          profileId,
          unavailableReason: 'unsupported',
          message: 'Claude Code CLI (claude) is not installed on this machine.',
          windows: [],
          checkedAt: new Date(this.now()).toISOString(),
        },
      };
    }

    const gen = this.generationOf(key);
    const configDir = this.resolveProfileDir('claude-code', profileId);
    let promise!: Promise<ClaudeCapabilitiesProbeResult>;
    promise = (async (): Promise<ClaudeCapabilitiesProbeResult> => {
      try {
        const probe = await probeClaudeCapabilities({
          binaryPath: resolved.binaryPath,
          cwd,
          profileId,
          ...(configDir !== undefined ? { claudeConfigDir: configDir } : {}),
          ...(this.deps.baseEnv !== undefined ? { baseEnv: this.deps.baseEnv } : {}),
          ...(this.deps.claudeQueryFactory !== undefined ? { queryFactory: this.deps.claudeQueryFactory } : {}),
          now: this.now,
        });
        // Guard against stale-account resurrection if logout/auth-change invalidated mid-probe.
        if (this.generationOf(key) === gen) {
          const ts = this.now();
          // Only cache definitive results (never cache transient probeFailed/unauthenticated for 5m).
          if (probe.usage.unavailableReason !== 'probeFailed' && probe.usage.unavailableReason !== 'unauthenticated') {
            this.usageCache.set(key, { value: probe.usage, cachedAt: ts, partial: false });
          }
          if (probe.models.length > 0) {
            this.modelsCache.set(key, { value: probe.models, cachedAt: ts });
          }
          if (probe.account) {
            this.accountCache.set(key, { value: probe.account, cachedAt: ts });
          }
        }
        return probe;
      } finally {
        if (this.inFlightClaudeProbes.get(key) === promise) {
          this.inFlightClaudeProbes.delete(key);
        }
      }
    })();

    this.inFlightClaudeProbes.set(key, promise);
    return promise;
  }

  async getUsageLimits(
    harnessId: HostedHarnessId,
    options: {
      readonly profileId?: string | undefined;
      readonly cwd?: string | undefined;
      readonly forceRefresh?: boolean | undefined;
    } = {},
  ): Promise<HarnessUsageLimits> {
    const profileId = this.normalizeProfileId(options.profileId);
    const key = this.cacheKey(harnessId, profileId);
    const cached = this.usageCache.get(key);
    if (
      !options.forceRefresh
      && cached
      && cached.partial !== true
      && this.now() - cached.cachedAt < this.usageCacheTtlMs
    ) {
      return cached.value;
    }

    if (harnessId === 'claude-code') {
      const probe = await this.runClaudeProbe(profileId, options.cwd ?? this.defaultCwd);
      return probe.usage;
    }

    if (harnessId === 'antigravity') {
      if (isHarnessPaused('antigravity')) {
        return {
          harnessId: 'antigravity',
          profileId,
          unavailableReason: 'unsupported',
          message: ANTIGRAVITY_PAUSED_MESSAGE,
          windows: [],
          checkedAt: new Date(this.now()).toISOString(),
        };
      }
      const existing = this.inFlightAgyUsageProbes.get(key);
      if (existing) return existing;

      const resolved = this.resolveBinary('antigravity');
      if (!resolved || !resolved.available) {
        return {
          harnessId: 'antigravity',
          profileId,
          unavailableReason: 'unsupported',
          message: 'Antigravity CLI (agy) is not installed on this machine.',
          windows: [],
          checkedAt: new Date(this.now()).toISOString(),
        };
      }
      const gen = this.generationOf(key);
      const profileDir = this.resolveProfileDir('antigravity', profileId)!;
      let promise!: Promise<HarnessUsageLimits>;
      promise = (async (): Promise<HarnessUsageLimits> => {
        try {
          const limits = await probeAntigravityUsageLimits({
            binaryPath: resolved.binaryPath,
            profileDir,
            profileId,
            ...(this.deps.userHome !== undefined ? { userHome: this.deps.userHome } : {}),
            ...(this.deps.baseEnv !== undefined ? { baseEnv: this.deps.baseEnv } : {}),
            ...(this.deps.platform !== undefined ? { platform: this.deps.platform } : {}),
            ...(this.deps.antigravityProbeSpawn !== undefined ? { spawn: this.deps.antigravityProbeSpawn } : {}),
            now: this.now,
          });
          if (
            this.generationOf(key) === gen
            && limits.unavailableReason !== 'probeFailed'
            && limits.unavailableReason !== 'unauthenticated'
          ) {
            this.usageCache.set(key, { value: limits, cachedAt: this.now(), partial: false });
          }
          return limits;
        } finally {
          if (this.inFlightAgyUsageProbes.get(key) === promise) {
            this.inFlightAgyUsageProbes.delete(key);
          }
        }
      })();
      this.inFlightAgyUsageProbes.set(key, promise);
      return promise;
    }

    if (harnessId === 'muse') {
      const resolved = this.resolveBinary('muse');
      if (!resolved || !resolved.available) {
        return {
          harnessId: 'muse',
          profileId,
          unavailableReason: 'unsupported',
          message: 'Muse Code CLI (muse) is not installed on this machine.',
          windows: [],
          checkedAt: new Date(this.now()).toISOString(),
        };
      }
      if (cached && cached.value.windows.length > 0 && (this.now() - cached.cachedAt) < this.usageCacheTtlMs) {
        return cached.value;
      }
      return {
        harnessId: 'muse',
        profileId,
        unavailableReason: 'unsupported',
        message: 'Muse Code reports live session & weekly subscription quota during active turns.',
        windows: [],
        checkedAt: new Date(this.now()).toISOString(),
      };
    }

    return {
      harnessId,
      profileId,
      unavailableReason: 'unsupported',
      message: `Live subscription quota polling is not available for ${harnessId}.`,
      windows: [],
      checkedAt: new Date(this.now()).toISOString(),
    };
  }

  async listModels(
    harnessId: HostedHarnessId,
    options: {
      readonly profileId?: string | undefined;
      readonly cwd?: string | undefined;
      readonly forceRefresh?: boolean | undefined;
    } = {},
  ): Promise<readonly HarnessDiscoveredModel[]> {
    const profileId = this.normalizeProfileId(options.profileId);
    const key = this.cacheKey(harnessId, profileId);
    const cached = this.modelsCache.get(key);
    if (!options.forceRefresh && cached && this.now() - cached.cachedAt < this.modelsCacheTtlMs) {
      return cached.value;
    }

    if (harnessId === 'claude-code') {
      const probe = await this.runClaudeProbe(profileId, options.cwd ?? this.defaultCwd);
      return probe.models;
    }

    if (harnessId === 'antigravity') {
      if (isHarnessPaused('antigravity')) {
        return [];
      }
      const existing = this.inFlightAgyModelProbes.get(key);
      if (existing) return existing;

      const resolved = this.resolveBinary('antigravity');
      if (!resolved || !resolved.available) return [];
      const gen = this.generationOf(key);
      // Only pass a managed profileDir when it has an existing token so read-only
      // listModels calls never create directories or symlinks on disk for arbitrary profileIds.
      const candidateDir = this.resolveProfileDir('antigravity', profileId);
      let effectiveProfileDir: string | undefined;
      if (candidateDir) {
        const paths = buildAntigravityProfilePaths(candidateDir, profileId);
        if (existsSync(paths.tokenPath) || existsSync(paths.legacyTokenPath)) {
          effectiveProfileDir = candidateDir;
        } else if (profileId !== 'default') {
          return [];
        }
      }
      let promise!: Promise<readonly HarnessDiscoveredModel[]>;
      promise = (async (): Promise<readonly HarnessDiscoveredModel[]> => {
        try {
          const models = await probeAntigravityModels({
            binaryPath: resolved.binaryPath,
            cwd: options.cwd ?? this.defaultCwd,
            ...(effectiveProfileDir !== undefined ? { profileDir: effectiveProfileDir } : {}),
            profileId,
            ...(this.deps.baseEnv !== undefined ? { baseEnv: this.deps.baseEnv } : {}),
            ...(this.deps.platform !== undefined ? { platform: this.deps.platform } : {}),
            ...(this.deps.userHome !== undefined ? { userHome: this.deps.userHome } : {}),
            ...(this.deps.antigravityProbeSpawn !== undefined ? { spawn: this.deps.antigravityProbeSpawn } : {}),
          });
          if (this.generationOf(key) === gen && models.length > 0) {
            this.modelsCache.set(key, { value: models, cachedAt: this.now() });
          }
          return models;
        } finally {
          if (this.inFlightAgyModelProbes.get(key) === promise) {
            this.inFlightAgyModelProbes.delete(key);
          }
        }
      })();
      this.inFlightAgyModelProbes.set(key, promise);
      return promise;
    }

    if (harnessId === 'muse') {
      const existing = this.inFlightMuseModelProbes.get(key);
      if (existing) return existing;

      const resolved = this.resolveBinary('muse');
      if (!resolved || !resolved.available) return [];
      const gen = this.generationOf(key);
      let promise!: Promise<readonly HarnessDiscoveredModel[]>;
      promise = (async (): Promise<readonly HarnessDiscoveredModel[]> => {
        try {
          const models = await probeMuseModels({
            binaryPath: resolved.binaryPath,
            cwd: options.cwd ?? this.defaultCwd,
            ...(this.deps.baseEnv !== undefined ? { baseEnv: this.deps.baseEnv } : {}),
            ...(this.deps.museCreateHost !== undefined ? { createHost: this.deps.museCreateHost } : {}),
            ...(this.deps.museSpawnMsp !== undefined ? { spawnMsp: this.deps.museSpawnMsp } : {}),
          });
          if (this.generationOf(key) === gen && models.length > 0) {
            this.modelsCache.set(key, { value: models, cachedAt: this.now() });
          }
          return models;
        } finally {
          if (this.inFlightMuseModelProbes.get(key) === promise) {
            this.inFlightMuseModelProbes.delete(key);
          }
        }
      })();
      this.inFlightMuseModelProbes.set(key, promise);
      return promise;
    }

    return [];
  }

  async dispose(): Promise<void> {
    for (const key of [
      ...this.usageCache.keys(),
      ...this.modelsCache.keys(),
      ...this.accountCache.keys(),
      ...this.inFlightClaudeProbes.keys(),
      ...this.inFlightAgyUsageProbes.keys(),
      ...this.inFlightAgyModelProbes.keys(),
      ...this.inFlightMuseModelProbes.keys(),
    ]) {
      this.bumpGeneration(key);
    }
    await Promise.all([
      this.claudeFlowManager.dispose(),
      ...[...this.antigravityFlows.values()].map((m) => m.dispose()),
    ]);
    this.antigravityFlows.clear();
    this.usageCache.clear();
    this.modelsCache.clear();
    this.accountCache.clear();
    this.inFlightClaudeProbes.clear();
    this.inFlightAgyUsageProbes.clear();
    this.inFlightAgyModelProbes.clear();
    this.inFlightMuseModelProbes.clear();
  }
}
