import { existsSync, statSync } from 'node:fs';
import type { TurnInputParty } from '@goodvibes/policy';
import {
  isPathWithinAnyBindRoot,
  partitionWorkspaceBinds,
  sanitizeDriverErrorText,
  type DriverSession,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnResult,
} from '@goodvibes/driver-core';
import { acpChildEnvironment, acpConnectionParty } from './connection-party.ts';
import type { AcpRunnerCeilingTask } from './runner-ceiling.ts';
import { AcpAgentDriver, type AcpDriverOptions } from './index.ts';

/**
 * ACP Subagent Manager (`AcpManager`) & Long-Lived Hosted ACP Service (`AcpHostService`)
 * lifted from `main@0793f5bee:platform/acp/manager.ts` & `platform/acp/host.ts`:
 * - `parseAcpAgentCommandEnv`: JSON array -> existing file path -> whitespace split
 * - `registerSelfAcpAgentCommand` / `getDefaultAcpAgentCommand`
 * - `HOSTED_ACP_STATES` & `ACP_HOST_ERROR_STAGES` structured error stages
 * - `AcpManager`: spawns bounded ACP subagent tasks enforcing `runnerCeilingRefusal`, `AcpPermissionWire`,
 *   `acpChildEnvironment` party propagation, and clean teardown
 * - `AcpHostService`: manages long-lived third-party ACP sessions with explicit state transitions.
 */

export const HOSTED_ACP_STATES = ['starting', 'idle', 'prompting', 'failed', 'stopped'] as const;
export type HostedAcpState = (typeof HOSTED_ACP_STATES)[number];

export const ACP_HOST_ERROR_STAGES = ['spawn', 'initialize', 'session', 'prompt'] as const;
export type AcpHostErrorStage = (typeof ACP_HOST_ERROR_STAGES)[number];

export class AcpHostError extends Error {
  constructor(
    readonly stage: AcpHostErrorStage,
    message: string,
    readonly causeError?: unknown,
  ) {
    super(`[acp:${stage}] ${message}`);
    this.name = 'AcpHostError';
  }
}

let registeredSelfCommand: readonly string[] | undefined;

export function registerSelfAcpAgentCommand(cmd: readonly string[]): void {
  registeredSelfCommand = cmd.length > 0 ? [...cmd] : undefined;
}

/**
 * Parse `ACP_AGENT_CMD` using `main`'s 3-step precedence:
 * 1. JSON string array (e.g. `["/path/with spaces/agent","acp"]`)
 * 2. Exact existing executable file path on disk
 * 3. Whitespace split fallback
 */
export function parseAcpAgentCommandEnv(raw: string | undefined): string[] | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((s): s is string => typeof s === 'string' && s.trim().length > 0)) {
        return parsed.map((s) => s.trim());
      }
    } catch {
      // Fall through to path / whitespace parsing
    }
  }
  try {
    if (existsSync(trimmed) && statSync(trimmed).isFile()) {
      return [trimmed];
    }
  } catch { /* fall through */ }
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  return tokens.length > 0 ? tokens : undefined;
}

export function getDefaultAcpAgentCommand(
  env: Readonly<Record<string, string | undefined>> = process.env,
): readonly string[] {
  const fromEnv =
    parseAcpAgentCommandEnv(env['ACP_AGENT_CMD'])
    ?? parseAcpAgentCommandEnv(env['GOODVIBES_ACP_COMMAND']);
  if (fromEnv) return fromEnv;
  if (registeredSelfCommand && registeredSelfCommand.length > 0) return registeredSelfCommand;
  return ['goodvibes', 'acp'];
}

export interface AcpSubagentTaskRequest {
  readonly sessionId: string;
  readonly prompt: string;
  readonly cwd: string;
  readonly additionalWorkspaceRoots?: readonly string[] | undefined;
  readonly readOnlyWorkspaceRoots?: readonly string[] | undefined;
  readonly command?: readonly string[] | undefined;
  readonly model?: string | undefined;
  readonly tools?: readonly string[] | undefined;
  readonly writeScope?: readonly string[] | undefined;
  readonly turnInputParty?: TurnInputParty | undefined;
  readonly requireOsContainment?: boolean | undefined;
  readonly callbacks: DriverTurnCallbacks;
  readonly signal: AbortSignal;
}

export class AcpManager {
  private readonly activeSessions = new Map<string, DriverSession>();
  private readonly startingPromises = new Map<string, Promise<void>>();
  /** Ends the agents that are starting. */
  private startsStop = new AbortController();
  private stopGeneration = 0;

  constructor(private readonly driverDefaults?: Omit<AcpDriverOptions, 'command' | 'runnerCeiling'>) {}

  async runTask(req: AcpSubagentTaskRequest): Promise<DriverTurnResult> {
    if (req.signal.aborted) {
      return { content: '', cancelled: true };
    }
    if (this.activeSessions.has(req.sessionId) || this.startingPromises.has(req.sessionId)) {
      throw new AcpHostError('session', `ACP task session "${req.sessionId}" is already active`);
    }
    let settleStart!: () => void;
    const startDone = new Promise<void>((r) => {
      settleStart = r;
    });
    this.startingPromises.set(req.sessionId, startDone);
    const startSignal = AbortSignal.any([req.signal, this.startsStop.signal]);
    let session: DriverSession | undefined;
    try {
      const gen = this.stopGeneration;
      const cmd = req.command && req.command.length > 0 ? req.command : getDefaultAcpAgentCommand();
      const inheritedParty = acpConnectionParty(process.env);
      const defaultsEnvParty = this.driverDefaults?.extraEnv
        ? acpConnectionParty(this.driverDefaults.extraEnv)
        : { party: 'owner' as const };
      const effectiveTurnInputParty: TurnInputParty | undefined =
        req.turnInputParty?.party === 'other'
          ? req.turnInputParty
          : inheritedParty.party === 'other'
            ? inheritedParty
            : defaultsEnvParty.party === 'other'
              ? defaultsEnvParty
              : req.turnInputParty;
      const partyEnv = effectiveTurnInputParty
        ? acpChildEnvironment(effectiveTurnInputParty, this.driverDefaults?.extraEnv ?? {})
        : (this.driverDefaults?.extraEnv ?? {});

      const workspaceBinds = partitionWorkspaceBinds(
        req.cwd,
        req.additionalWorkspaceRoots,
        req.readOnlyWorkspaceRoots,
        effectiveTurnInputParty?.party === 'other',
      );
      const roGuardRoots = [...(req.readOnlyWorkspaceRoots ?? []), ...workspaceBinds.roRoots];
      const filteredWriteScope = req.writeScope !== undefined
        ? req.writeScope.filter((entry) => !isPathWithinAnyBindRoot(entry, req.readOnlyWorkspaceRoots, req.cwd))
        : undefined;
      const defaultRwBinds: string[] = [];
      const movedDefaultRoBinds: string[] = [];
      for (const rwEntry of this.driverDefaults?.extraRwBinds ?? []) {
        if (roGuardRoots.length > 0 && isPathWithinAnyBindRoot(rwEntry, roGuardRoots, req.cwd)) {
          movedDefaultRoBinds.push(rwEntry);
        } else {
          defaultRwBinds.push(rwEntry);
        }
      }
      const mergedRoBinds = [
        ...new Set([
          ...(this.driverDefaults?.extraRoBinds ?? []),
          ...workspaceBinds.roRoots,
          ...movedDefaultRoBinds,
        ]),
      ];

      const ceiling: AcpRunnerCeilingTask = {
        workingDirectory: req.cwd,
        ...(workspaceBinds.allAdditionalRoots.length > 0
          ? { workingDirectories: [req.cwd, ...workspaceBinds.allAdditionalRoots] }
          : {}),
        ...(req.tools ? { tools: req.tools } : {}),
        ...(filteredWriteScope !== undefined ? { writeScope: filteredWriteScope } : {}),
        ...(req.readOnlyWorkspaceRoots && req.readOnlyWorkspaceRoots.length > 0
          ? { readOnlyWorkspaceRoots: req.readOnlyWorkspaceRoots }
          : {}),
        ...(mergedRoBinds.length > 0 ? { extraRoBinds: mergedRoBinds } : {}),
      };

      // Containment monotonicity: a per-task `requireOsContainment: false` MUST NEVER downgrade
      // a manager-level / ManagedPolicy `requireOsContainment: true` (or `() => true`).
      const parentReq = this.driverDefaults?.requireOsContainment;
      const effectiveRequireOsContainment: boolean | (() => boolean) | undefined =
        typeof parentReq === 'function'
          ? () => parentReq() || req.requireOsContainment === true
          : parentReq === true
            ? true
            : req.requireOsContainment;

      const driver = new AcpAgentDriver({
        ...this.driverDefaults,
        ...(effectiveRequireOsContainment !== undefined ? { requireOsContainment: effectiveRequireOsContainment } : {}),
        command: cmd,
        extraEnv: partyEnv,
        ...(defaultRwBinds.length > 0 ? { extraRwBinds: defaultRwBinds } : { extraRwBinds: undefined }),
        ...(mergedRoBinds.length > 0 ? { extraRoBinds: mergedRoBinds } : {}),
        runnerCeiling: ceiling,
      });

      session = await driver.startSession({
        sessionId: req.sessionId,
        cwd: req.cwd,
        ...(req.additionalWorkspaceRoots && req.additionalWorkspaceRoots.length > 0
          ? { additionalWorkspaceRoots: req.additionalWorkspaceRoots }
          : {}),
        ...(req.readOnlyWorkspaceRoots && req.readOnlyWorkspaceRoots.length > 0
          ? { readOnlyWorkspaceRoots: req.readOnlyWorkspaceRoots }
          : {}),
        model: req.model,
        turnInputParty: effectiveTurnInputParty,
        startSignal,
      });
      if (req.signal.aborted || this.stopGeneration !== gen) {
        await session.stop().catch(() => {});
        return { content: '', cancelled: true };
      }
      this.activeSessions.set(req.sessionId, session);
    } catch (err) {
      if (startSignal.aborted) return { content: '', cancelled: true };
      throw err;
    } finally {
      if (this.startingPromises.get(req.sessionId) === startDone) {
        this.startingPromises.delete(req.sessionId);
      }
      settleStart();
    }
    try {
      return await session.sendTurn(req.prompt, req.callbacks, req.signal);
    } finally {
      if (this.activeSessions.get(req.sessionId) === session) {
        this.activeSessions.delete(req.sessionId);
      }
      await session.stop().catch(() => {});
    }
  }

  async stopAll(): Promise<void> {
    this.stopGeneration += 1;
    while (this.activeSessions.size > 0 || this.startingPromises.size > 0) {
      const sessions = [...this.activeSessions.values()];
      this.activeSessions.clear();
      const inflightStarts = [...this.startingPromises.values()];
      this.startsStop.abort();
      this.startsStop = new AbortController();
      await Promise.all([
        ...sessions.map((s) => s.stop().catch(() => {})),
        ...inflightStarts.map((p) => p.catch(() => {})),
      ]);
    }
  }
}

export interface HostedAcpSessionEntry {
  readonly id: string;
  state: HostedAcpState;
  readonly session: DriverSession;
  lastError?: string | undefined;
}

/** Long-lived hosted third-party ACP session coordinator with explicit lifecycle state tracking. */
export class AcpHostService {
  private readonly sessions = new Map<string, HostedAcpSessionEntry>();
  private readonly startingPromises = new Map<string, Promise<void>>();
  private readonly startStops = new Map<string, AbortController>();
  private readonly stoppingPromises = new Map<string, Promise<void>>();
  private stopGeneration = 0;
  private readonly sessionStopGenerations = new Map<string, number>();

  constructor(private readonly driverFactory: (opts?: AcpDriverOptions) => AcpAgentDriver = (o) => new AcpAgentDriver(o)) {}

  getState(sessionId: string): HostedAcpState | undefined {
    if (this.startingPromises.has(sessionId)) return 'starting';
    return this.sessions.get(sessionId)?.state;
  }

  private async stopExistingSessionEntry(sessionId: string): Promise<void> {
    const existingStop = this.stoppingPromises.get(sessionId);
    if (existingStop) {
      await existingStop;
    }
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    entry.state = 'stopped';
    this.sessions.delete(sessionId);
    const stopP = entry.session
      .stop()
      .catch(() => {})
      .finally(() => {
        if (this.stoppingPromises.get(sessionId) === stopP) {
          this.stoppingPromises.delete(sessionId);
        }
      });
    this.stoppingPromises.set(sessionId, stopP);
    await stopP;
  }

  async startHostedSession(
    sessionOpts: DriverSessionOptions,
    driverOpts?: AcpDriverOptions,
  ): Promise<HostedAcpSessionEntry> {
    if (this.startingPromises.has(sessionOpts.sessionId)) {
      throw new AcpHostError('session', `Hosted ACP session "${sessionOpts.sessionId}" is already starting`);
    }
    // Claim startingPromises SYNCHRONOUSLY before awaiting any teardown so concurrent restarts
    // for the same sessionId cannot race past while the prior child is stopping, and so stopAll()
    // / stopSession() await full teardown of in-flight startups before returning.
    const startGen = this.stopGeneration;
    const startSessGen = this.sessionStopGenerations.get(sessionOpts.sessionId) ?? 0;
    let settleStart!: () => void;
    const startDone = new Promise<void>((r) => {
      settleStart = r;
    });
    this.startingPromises.set(sessionOpts.sessionId, startDone);
    const stop = new AbortController();
    this.startStops.set(sessionOpts.sessionId, stop);
    const cancelled = (): AcpHostError => new AcpHostError(
      'session',
      `Hosted ACP session "${sessionOpts.sessionId}" cancelled ${this.stopGeneration !== startGen ? 'by stopAll() ' : ''}during startup`,
    );
    const isStopped = (): boolean =>
      this.stopGeneration !== startGen || (this.sessionStopGenerations.get(sessionOpts.sessionId) ?? 0) !== startSessGen;
    try {
      await this.stopExistingSessionEntry(sessionOpts.sessionId);
      if (isStopped()) throw cancelled();
      const inheritedParty = acpConnectionParty(process.env);
      const effectiveSessionOpts: DriverSessionOptions = {
        ...sessionOpts,
        ...(sessionOpts.turnInputParty?.party === 'other' || inheritedParty.party !== 'other' ? {} : { turnInputParty: inheritedParty }),
        startSignal: sessionOpts.startSignal ? AbortSignal.any([sessionOpts.startSignal, stop.signal]) : stop.signal,
      };
      const driver = this.driverFactory(driverOpts);
      const session = await driver.startSession(effectiveSessionOpts).catch((err: unknown) => {
        throw stop.signal.aborted ? cancelled() : err;
      });
      if (isStopped() || this.sessions.has(sessionOpts.sessionId)) {
        await session.stop().catch(() => {});
        throw cancelled();
      }
      const entry: HostedAcpSessionEntry = {
        id: sessionOpts.sessionId,
        state: 'idle',
        session,
      };
      this.sessions.set(sessionOpts.sessionId, entry);
      return entry;
    } finally {
      if (this.startingPromises.get(sessionOpts.sessionId) === startDone) {
        this.startingPromises.delete(sessionOpts.sessionId);
      }
      if (this.startStops.get(sessionOpts.sessionId) === stop) this.startStops.delete(sessionOpts.sessionId);
      this.sessionStopGenerations.delete(sessionOpts.sessionId);
      settleStart();
    }
  }

  async prompt(
    sessionId: string,
    prompt: string,
    callbacks: DriverTurnCallbacks,
    signal: AbortSignal,
  ): Promise<DriverTurnResult> {
    const entry = this.sessions.get(sessionId);
    if (!entry) throw new AcpHostError('session', `Hosted ACP session not found: ${sessionId}`);
    if (entry.state === 'stopped') throw new AcpHostError('session', `Hosted ACP session "${sessionId}" is stopped`);
    if (entry.state === 'prompting') throw new AcpHostError('prompt', `Hosted ACP session "${sessionId}" is already prompting`);
    entry.state = 'prompting';
    try {
      const res = await entry.session.sendTurn(prompt, callbacks, signal);
      if (entry.state === 'prompting') entry.state = 'idle';
      return res;
    } catch (err) {
      if ((entry.state as HostedAcpState) !== 'stopped') entry.state = 'failed';
      entry.lastError = sanitizeDriverErrorText(err) || 'ACP prompt failed';
      throw err instanceof AcpHostError ? err : new AcpHostError('prompt', entry.lastError, err);
    }
  }

  async stopSession(sessionId: string): Promise<void> {
    const inflightStart = this.startingPromises.get(sessionId);
    if (inflightStart) {
      this.sessionStopGenerations.set(sessionId, (this.sessionStopGenerations.get(sessionId) ?? 0) + 1);
      this.startStops.get(sessionId)?.abort();
    }
    await this.stopExistingSessionEntry(sessionId);
    if (inflightStart) {
      await inflightStart.catch(() => {});
      await this.stopExistingSessionEntry(sessionId);
    }
  }

  async stopAll(): Promise<void> {
    this.stopGeneration += 1;
    while (this.sessions.size > 0 || this.stoppingPromises.size > 0 || this.startingPromises.size > 0) {
      const ids = new Set([
        ...this.sessions.keys(),
        ...this.stoppingPromises.keys(),
        ...this.startingPromises.keys(),
      ]);
      await Promise.all([...ids].map((id) => this.stopSession(id)));
    }
  }
}
