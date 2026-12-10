/**
 * Unified lifecycle manager for ToS-safe hosted CLI harnesses.
 *
 * Bridges read-only discovery, session start/prompt/steer/interrupt/stop,
 * interactive vs. autonomous approval routing, and live event streaming for
 * TUI, Agent, WebUI, and Fleet rows.
 */
import { existsSync } from 'node:fs';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { AcpBridgeHarnessSession, type AcpBridgeAdapterDeps } from './acp-bridge-adapter.js';
import { buildAntigravityProfilePaths, prepareAntigravityProfile } from './antigravity-profile.js';
import { createHostedHarnessApprovalHandler, type HostedHarnessApprovalRouterOptions } from './approval-router.js';
import { ClaudeHarnessSession, type ClaudeAdapterDeps } from './claude-adapter.js';
import { CodexAppServerSession, type CodexAdapterDeps } from './codex-adapter.js';
import { discoverHostedHarnesses, resolveHostedHarness } from './discovery.js';
import { MuseHarnessSession, type MuseAdapterDeps } from './muse-adapter.js';
import { HostedHarnessProviderService } from './provider-service.js';
import {
  HostedHarnessPausedError,
  assertProviderCompatibleWithHarness,
  isAntigravityBinaryPath,
  isHarnessPaused,
} from './routing.js';
import {
  createOpenCodeHarnessAdapter,
  type OpenCodeAdapterDeps,
  type OpenCodeHarnessSession,
} from './opencode-adapter.js';
import type {
  DiscoveredHostedHarness,
  HostedDiscoveryIo,
  HostedHarnessEvent,
  HostedHarnessSession,
  HostedHarnessSessionSnapshot,
  HostedHarnessStartOptions,
  HostedHarnessTurnResult,
} from './types.js';

export interface HostedHarnessManagerDeps {
  readonly discoveryIo?: HostedDiscoveryIo | undefined;
  readonly claude?: ClaudeAdapterDeps | undefined;
  readonly codex?: CodexAdapterDeps | undefined;
  readonly muse?: MuseAdapterDeps | undefined;
  readonly opencode?: OpenCodeAdapterDeps | undefined;
  readonly acp?: AcpBridgeAdapterDeps | undefined;
  readonly providerService?: HostedHarnessProviderService | undefined;
  readonly defaultApprovalRouter?: Omit<HostedHarnessApprovalRouterOptions, 'mode'> | undefined;
  readonly admitSession?: (() => string | undefined) | undefined;
  readonly onSlotReleased?: (() => void) | undefined;
  readonly now?: (() => number) | undefined;
}

export class HostedHarnessNotFoundError extends Error {
  override readonly name = 'HostedHarnessNotFoundError';
}

export class HostedHarnessCapacityError extends Error {
  override readonly name = 'HostedHarnessCapacityError';
}

interface ManagedSessionEntry {
  readonly session: HostedHarnessSession;
  readonly unsubscribe: () => void;
  readonly skipFleetAdmission: boolean;
  readonly ownerAgentId?: string | undefined;
}

export class HostedHarnessManager {
  private readonly sessions = new Map<string, ManagedSessionEntry>();
  private readonly listeners = new Set<(event: HostedHarnessEvent) => void>();
  readonly providerService: HostedHarnessProviderService;
  private readonly ownsProviderService: boolean;

  constructor(private readonly deps: HostedHarnessManagerDeps = {}) {
    this.ownsProviderService = deps.providerService === undefined;
    this.providerService = deps.providerService ?? new HostedHarnessProviderService({
      ...(deps.discoveryIo !== undefined ? { discoveryIo: deps.discoveryIo } : {}),
      ...(deps.now !== undefined ? { now: deps.now } : {}),
    });
  }

  /** Read-only discovery of installed CLI harnesses (`claude`, `codex`, `agy`, `opencode`, etc.). */
  discover(io: HostedDiscoveryIo | undefined = this.deps.discoveryIo): DiscoveredHostedHarness[] {
    return discoverHostedHarnesses(io);
  }

  /** Subscribe to normalized events from every hosted harness session managed here. */
  subscribe(listener: (event: HostedHarnessEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: HostedHarnessEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  /** Start and initialize a hosted CLI harness session. */
  async start(options: HostedHarnessStartOptions): Promise<HostedHarnessSession> {
    const requestedId = typeof options.harness === 'string' ? options.harness : options.harness.id;
    const requestedBinary = options.binaryPath
      ?? (typeof options.harness !== 'string' ? options.harness.binaryPath : undefined);
    if (isHarnessPaused(requestedId) || isAntigravityBinaryPath(requestedBinary)) {
      throw new HostedHarnessPausedError('antigravity');
    }

    const discovered = resolveHostedHarness(
      options.harness,
      options.binaryPath,
      this.deps.discoveryIo,
    );
    if (!discovered) {
      const requested = typeof options.harness === 'string' ? options.harness : options.harness.id;
      throw new HostedHarnessNotFoundError(
        `Hosted CLI harness "${requested}" was not found in PATH or known install directories.`,
      );
    }

    // Defense-in-depth cross-provider check before admitting a slot or spawning any vendor CLI.
    assertProviderCompatibleWithHarness(discovered.id, undefined, options.model);

    const skipFleetAdmission = options.skipFleetAdmission === true || options.ownerAgentId !== undefined;
    if (!skipFleetAdmission) {
      const capacityRefusal = this.deps.admitSession?.();
      if (capacityRefusal !== undefined) {
        throw new HostedHarnessCapacityError(capacityRefusal);
      }
    }

    let slotReleased = skipFleetAdmission;
    const releaseSlotOnce = (sessionId = 'uninitialized'): void => {
      if (slotReleased) return;
      slotReleased = true;
      try {
        this.deps.onSlotReleased?.();
      } catch (error) {
        logger.warn('HostedHarnessManager: slot release listener failed', {
          id: sessionId,
          error: summarizeError(error),
        });
      }
    };

    let session:
      | ClaudeHarnessSession
      | CodexAppServerSession
      | MuseHarnessSession
      | OpenCodeHarnessSession
      | AcpBridgeHarnessSession;
    try {
      const approvalMode = options.approvalMode ?? 'interactive';
      const defaultPolicyDeny = this.deps.defaultApprovalRouter?.checkPolicyDeny;
      const extraPolicyDeny = options.checkPolicyDeny;
      const combinedPolicyDeny = defaultPolicyDeny && extraPolicyDeny
        ? (request: import('./types.js').HostedHarnessApprovalRequest) => extraPolicyDeny(request) ?? defaultPolicyDeny(request)
        : extraPolicyDeny ?? defaultPolicyDeny;
      const approvalHandler = options.approvalHandler ?? createHostedHarnessApprovalHandler({
        mode: approvalMode,
        ...(options.permissionMode !== undefined
          ? { getPermissionMode: () => options.permissionMode! }
          : this.deps.defaultApprovalRouter?.getPermissionMode !== undefined
            ? { getPermissionMode: this.deps.defaultApprovalRouter.getPermissionMode }
            : {}),
        ...(this.deps.defaultApprovalRouter?.askUser !== undefined
          ? { askUser: this.deps.defaultApprovalRouter.askUser }
          : {}),
        ...(this.deps.defaultApprovalRouter?.evaluateAutonomous !== undefined
          ? { evaluateAutonomous: this.deps.defaultApprovalRouter.evaluateAutonomous }
          : {}),
        ...(combinedPolicyDeny !== undefined
          ? { checkPolicyDeny: combinedPolicyDeny }
          : {}),
      });

      let resolvedClaudeConfigDir = options.claudeConfigDir;
      let resolvedGeminiDir = options.geminiDir;
      if (discovered.id === 'claude-code' && !resolvedClaudeConfigDir && options.profileId) {
        resolvedClaudeConfigDir = this.providerService.resolveProfileDir('claude-code', options.profileId);
      } else if (discovered.id === 'antigravity' && !resolvedGeminiDir) {
        const candidateDir = this.providerService.resolveProfileDir('antigravity', options.profileId);
        if (candidateDir) {
          const explicitNonDefault = Boolean(options.profileId?.trim() && options.profileId.trim() !== 'default');
          const paths = buildAntigravityProfilePaths(candidateDir, options.profileId);
          if (explicitNonDefault || existsSync(paths.tokenPath) || existsSync(paths.legacyTokenPath)) {
            await prepareAntigravityProfile({
              profileDir: candidateDir,
              profileId: options.profileId,
            });
            resolvedGeminiDir = candidateDir;
          }
        }
      }

      const providerService = this.providerService;
      const callerUsageCb = options.onUsageLimitsUpdate;
      const combinedUsageCb = discovered.id === 'claude-code'
        ? (limits: import('./types.js').HarnessUsageLimits) => {
            providerService.recordClaudeRateLimit(limits, options.profileId);
            callerUsageCb?.(limits);
          }
        : discovered.id === 'muse'
          ? (limits: import('./types.js').HarnessUsageLimits) => {
              providerService.recordMuseUsageLimits(limits, options.profileId);
              callerUsageCb?.(limits);
            }
          : callerUsageCb;

      const effectiveOptions: HostedHarnessStartOptions = {
        ...options,
        ...(resolvedClaudeConfigDir !== undefined ? { claudeConfigDir: resolvedClaudeConfigDir } : {}),
        ...(resolvedGeminiDir !== undefined ? { geminiDir: resolvedGeminiDir } : {}),
        ...(combinedUsageCb !== undefined ? { onUsageLimitsUpdate: combinedUsageCb } : {}),
        approvalMode,
        approvalHandler,
      };

      session = this.createSession(discovered, effectiveOptions);
    } catch (setupError) {
      releaseSlotOnce();
      throw setupError;
    }

    let cleanedUp = false;
    let unsubscribe: () => void = () => {};
    const cleanupSession = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      this.sessions.delete(session.id);
      unsubscribe();
      releaseSlotOnce(session.id);
    };
    unsubscribe = session.subscribe((event) => {
      this.emit(event);
      if (event.type === 'session.stopped' || event.type === 'session.error') {
        const snap = session.snapshot();
        if (snap.state === 'stopped' || snap.state === 'failed') {
          cleanupSession();
        }
      }
    });

    this.sessions.set(session.id, {
      session,
      unsubscribe: cleanupSession,
      skipFleetAdmission,
      ...(options.ownerAgentId !== undefined ? { ownerAgentId: options.ownerAgentId } : {}),
    });
    try {
      await session.initialize();
    } catch (error) {
      cleanupSession();
      logger.warn('HostedHarnessManager: harness initialization failed', {
        id: session.id,
        harnessId: discovered.id,
        error: summarizeError(error),
      });
      throw error;
    }

    if (options.prompt && options.prompt.trim().length > 0) {
      const queued = session.steer(options.prompt);
      if (!queued.queued) {
        logger.warn('HostedHarnessManager: initial prompt was not queued', {
          id: session.id,
          reason: queued.reason,
        });
      }
    }

    return session;
  }

  private createSession(
    discovered: DiscoveredHostedHarness,
    options: HostedHarnessStartOptions,
  ):
    | ClaudeHarnessSession
    | CodexAppServerSession
    | MuseHarnessSession
    | OpenCodeHarnessSession
    | AcpBridgeHarnessSession {
    const now = this.deps.now;
    if (discovered.id === 'opencode' || discovered.transport === 'opencode-http') {
      return createOpenCodeHarnessAdapter(discovered, options, {
        ...(this.deps.opencode ?? {}),
        ...(this.deps.acp !== undefined && this.deps.opencode?.acpDeps === undefined
          ? { acpDeps: this.deps.acp }
          : {}),
        ...(now !== undefined && this.deps.opencode?.now === undefined ? { now } : {}),
      });
    }
    switch (discovered.transport) {
      case 'claude-agent-sdk':
      case 'claude-cli':
        return new ClaudeHarnessSession(discovered, options, {
          ...(this.deps.claude ?? {}),
          ...(now !== undefined && this.deps.claude?.now === undefined ? { now } : {}),
        });
      case 'codex-app-server':
        return new CodexAppServerSession(discovered, options, {
          ...(this.deps.codex ?? {}),
          ...(now !== undefined && this.deps.codex?.now === undefined ? { now } : {}),
        });
      case 'muse-msp':
        return new MuseHarnessSession(discovered, options, {
          ...(this.deps.muse ?? {}),
          ...(now !== undefined && this.deps.muse?.now === undefined ? { now } : {}),
        });
      case 'acp':
        return new AcpBridgeHarnessSession(discovered, options, {
          ...(this.deps.acp ?? {}),
          ...(now !== undefined && this.deps.acp?.now === undefined ? { now } : {}),
        });
    }
  }

  list(): HostedHarnessSessionSnapshot[] {
    return [...this.sessions.values()].map((entry) => {
      const snap = entry.session.snapshot();
      return entry.ownerAgentId !== undefined ? { ...snap, ownerAgentId: entry.ownerAgentId } : snap;
    });
  }

  get(id: string): HostedHarnessSession | null {
    return this.sessions.get(id)?.session ?? null;
  }

  getSnapshot(id: string): HostedHarnessSessionSnapshot | null {
    const entry = this.sessions.get(id);
    if (!entry) return null;
    const snap = entry.session.snapshot();
    return entry.ownerAgentId !== undefined ? { ...snap, ownerAgentId: entry.ownerAgentId } : snap;
  }

  fleetOwnership(): { readonly id: string; readonly active: boolean }[] {
    return [...this.sessions.values()]
      .filter((entry) => !entry.skipFleetAdmission)
      .map((entry) => {
        const snap = entry.session.snapshot();
        const active = snap.state !== 'stopped' && snap.state !== 'failed';
        return { id: `harness:${snap.id}`, active };
      });
  }

  async prompt(id: string, text: string): Promise<HostedHarnessTurnResult> {
    const entry = this.sessions.get(id);
    if (!entry) {
      throw new HostedHarnessNotFoundError(`No hosted harness session with id "${id}".`);
    }
    return entry.session.prompt(text);
  }

  steer(id: string, text: string): { readonly queued: true } | { readonly queued: false; readonly reason: string } {
    const entry = this.sessions.get(id);
    if (!entry) {
      return { queued: false, reason: `No hosted harness session with id "${id}".` };
    }
    return entry.session.steer(text);
  }

  async interrupt(id: string): Promise<boolean> {
    const entry = this.sessions.get(id);
    if (!entry) return false;
    return entry.session.interrupt();
  }

  async stop(id: string): Promise<boolean> {
    const entry = this.sessions.get(id);
    if (!entry) return false;
    const before = entry.session.snapshot().state;
    try {
      await entry.session.stop();
    } finally {
      entry.unsubscribe();
      this.sessions.delete(id);
    }
    return before !== 'stopped' && before !== 'failed';
  }

  async stopAll(): Promise<void> {
    const entries = [...this.sessions.values()];
    await Promise.allSettled([
      ...entries.map((entry) => entry.session.stop()),
      ...(this.ownsProviderService ? [this.providerService.dispose()] : []),
    ]);
    for (const entry of entries) {
      entry.unsubscribe();
    }
  }
}
