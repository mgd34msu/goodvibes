import { existsSync } from 'node:fs';
import type { TurnInputParty } from '@goodvibes/policy-jev';
import type { DriverSession, DriverSessionOptions, DriverTurnCallbacks, DriverTurnResult } from '@goodvibes/driver-core';
import { acpChildEnvironment } from './connection-party.ts';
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
  if (existsSync(trimmed)) {
    return [trimmed];
  }
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  return tokens.length > 0 ? tokens : undefined;
}

export function getDefaultAcpAgentCommand(
  env: Readonly<Record<string, string | undefined>> = process.env,
): readonly string[] {
  const fromEnv = parseAcpAgentCommandEnv(env['ACP_AGENT_CMD'] ?? env['GOODVIBES_ACP_COMMAND']);
  if (fromEnv) return fromEnv;
  if (registeredSelfCommand && registeredSelfCommand.length > 0) return registeredSelfCommand;
  return ['goodvibes', 'acp'];
}

export interface AcpSubagentTaskRequest {
  readonly sessionId: string;
  readonly prompt: string;
  readonly cwd: string;
  readonly command?: readonly string[] | undefined;
  readonly model?: string | undefined;
  readonly tools?: readonly string[] | undefined;
  readonly writeScope?: readonly string[] | undefined;
  readonly turnInputParty?: TurnInputParty | undefined;
  readonly callbacks: DriverTurnCallbacks;
  readonly signal: AbortSignal;
}

export class AcpManager {
  private readonly activeSessions = new Map<string, DriverSession>();

  constructor(private readonly driverDefaults?: Omit<AcpDriverOptions, 'command' | 'runnerCeiling'>) {}

  async runTask(req: AcpSubagentTaskRequest): Promise<DriverTurnResult> {
    const cmd = req.command && req.command.length > 0 ? req.command : getDefaultAcpAgentCommand();
    const ceiling: AcpRunnerCeilingTask = {
      workingDirectory: req.cwd,
      ...(req.tools ? { tools: req.tools } : {}),
      ...(req.writeScope ? { writeScope: req.writeScope } : {}),
    };
    const partyEnv = req.turnInputParty
      ? acpChildEnvironment(req.turnInputParty, this.driverDefaults?.extraEnv ?? {})
      : (this.driverDefaults?.extraEnv ?? {});

    const driver = new AcpAgentDriver({
      ...this.driverDefaults,
      command: cmd,
      extraEnv: partyEnv,
      runnerCeiling: ceiling,
    });

    const session = await driver.startSession({
      sessionId: req.sessionId,
      cwd: req.cwd,
      model: req.model,
      turnInputParty: req.turnInputParty,
    });
    this.activeSessions.set(req.sessionId, session);
    try {
      return await session.sendTurn(req.prompt, req.callbacks, req.signal);
    } finally {
      this.activeSessions.delete(req.sessionId);
      await session.stop().catch(() => {});
    }
  }

  async stopAll(): Promise<void> {
    const sessions = [...this.activeSessions.values()];
    this.activeSessions.clear();
    await Promise.all(sessions.map((s) => s.stop().catch(() => {})));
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

  constructor(private readonly driverFactory: (opts?: AcpDriverOptions) => AcpAgentDriver = (o) => new AcpAgentDriver(o)) {}

  getState(sessionId: string): HostedAcpState | undefined {
    return this.sessions.get(sessionId)?.state;
  }

  async startHostedSession(
    sessionOpts: DriverSessionOptions,
    driverOpts?: AcpDriverOptions,
  ): Promise<HostedAcpSessionEntry> {
    const driver = this.driverFactory(driverOpts);
    const session = await driver.startSession(sessionOpts);
    const entry: HostedAcpSessionEntry = {
      id: sessionOpts.sessionId,
      state: 'idle',
      session,
    };
    this.sessions.set(sessionOpts.sessionId, entry);
    return entry;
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
      entry.state = 'failed';
      entry.lastError = err instanceof Error ? err.message : String(err);
      throw err instanceof AcpHostError ? err : new AcpHostError('prompt', entry.lastError, err);
    }
  }

  async stopSession(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    entry.state = 'stopped';
    this.sessions.delete(sessionId);
    await entry.session.stop().catch(() => {});
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((id) => this.stopSession(id)));
  }
}
