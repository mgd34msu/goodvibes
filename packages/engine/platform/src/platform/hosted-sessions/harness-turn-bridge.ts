/**
 * harness-turn-bridge.ts
 *
 * Bridges a daemon-hosted session's turns to a selected ToS-safe hosted CLI
 * harness (`claude-code`, `codex`, `antigravity`, `opencode`, `acp`) via
 * `HostedHarnessManager`.
 *
 * - Routes tool/action approval callbacks through the daemon's real approval
 *   broker (`requestApproval`) and permission manager (`checkDetailed` / Jev),
 *   honoring the session's active permission mode (`ask-me`, `jev-decides`,
 *   `yolo`, `plan`, `just-vibes`).
 * - Streams incremental text deltas, tool activity, and turn lifecycle events
 *   back onto the daemon's `RuntimeEventBus` so WebUI/TUI/Agent subscribers
 *   render hosted CLI harness turns identically to native turns.
 * - Appends user and assistant turns cleanly to the hosted session's
 *   `ConversationManager` transcript for durability and history reads.
 */
import { randomUUID } from 'node:crypto';
import { MODEL_NEVER_CAPABILITY_IDS } from '../control-plane/method-risk.js';
import type { ConversationManager } from '../core/conversation.js';
import { callShellTexts, neverRunMatchIn, parseNeverRunPattern, type NeverRunPattern } from '../gate/never-run.js';
import type { GatePresetName } from '../gate/presets.js';
import {
  createHostedHarnessApprovalHandler,
  type HostedHarnessApprovalHandler,
  type HostedHarnessApprovalRequest,
  type HostedHarnessEvent,
  type HostedHarnessId,
  type HostedHarnessManager,
  type HostedHarnessPermissionMode,
  type HostedHarnessSelectionId,
  type HostedHarnessSession,
} from '../harnesses/index.js';
import type {
  PermissionCategory,
  PermissionManager,
  PermissionPromptRequest,
} from '../permissions/index.js';
import {
  emitStreamDelta,
  emitStreamEnd,
  emitStreamStart,
  emitToolExecuting,
  emitToolFailed,
  emitToolReceived,
  emitToolSucceeded,
  emitTurnCancel,
  emitTurnCompleted,
  emitTurnError,
  emitTurnSubmitted,
  toToolResultSummary,
  type EmitterContext,
} from '../runtime/emitters/index.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import type { ApprovalRaiser, UserPermissionRuleAccess } from '../runtime/permissions/permission-composition.js';
import { summarizeError } from '../utils/error-display.js';

function mapApprovalCategory(request: HostedHarnessApprovalRequest): PermissionCategory {
  switch (request.kind) {
    case 'command':
      return 'execute';
    case 'file-change':
      return 'write';
    case 'permissions':
      return 'execute';
    case 'tool':
    default:
      return 'write';
  }
}

/**
 * Normalize approval input arguments so shell command fields (`pattern`, `cmd`,
 * `summary`) are always populated under `command` for `kind === 'command'`
 * before policy checks (`neverRunMatchIn`, `permissionManager.checkDetailed`).
 */
export function normalizeHarnessApprovalArgs(
  request: HostedHarnessApprovalRequest,
): Record<string, unknown> {
  const args: Record<string, unknown> = {
    ...request.input,
    harnessId: request.harnessId,
    summary: request.summary,
  };
  if (request.kind === 'command') {
    const existing = typeof args['command'] === 'string' && args['command'].trim().length > 0
      ? args['command']
      : undefined;
    if (!existing) {
      const candidate = [
        request.input['cmd'],
        request.input['pattern'],
        request.summary,
      ].find((value): value is string => typeof value === 'string' && value.trim().length > 0);
      if (candidate !== undefined) {
        args['command'] = candidate;
      }
    }
  }
  return args;
}

function findModelNeverMatch(request: HostedHarnessApprovalRequest): string | undefined {
  const strippedTool = request.toolName.includes(':')
    ? request.toolName.slice(request.toolName.indexOf(':') + 1)
    : request.toolName;
  const candidates = [
    request.toolName,
    strippedTool,
    request.input['capabilityId'],
    request.input['capability'],
    request.input['id'],
    request.input['method'],
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (trimmed && MODEL_NEVER_CAPABILITY_IDS.has(trimmed)) {
      return trimmed;
    }
  }
  return undefined;
}

function collectNeverRunPatterns(
  deps: Pick<HostedSessionHarnessApprovalDeps, 'userRuleStore' | 'neverRunPatterns'>,
  directory: string | undefined,
): readonly NeverRunPattern[] {
  const raw: string[] = [];
  if (deps.userRuleStore) {
    for (const rule of deps.userRuleStore.rules(directory)) {
      if (rule.type === 'never-run' && rule.effect === 'deny') {
        for (const cmd of rule.commands) raw.push(cmd);
      }
    }
  }
  if (deps.neverRunPatterns) {
    const configured = typeof deps.neverRunPatterns === 'function'
      ? deps.neverRunPatterns()
      : deps.neverRunPatterns;
    for (const cmd of configured) raw.push(cmd);
  }
  if (raw.length === 0) return [];
  const patterns: NeverRunPattern[] = [];
  for (const text of raw) {
    const parsed = parseNeverRunPattern(text);
    if (parsed) patterns.push(parsed);
  }
  return patterns;
}

function combineAbortSignals(adapterSignal: AbortSignal, turnSignal: AbortSignal | undefined): AbortSignal {
  if (!turnSignal || adapterSignal === turnSignal) return adapterSignal;
  return AbortSignal.any([adapterSignal, turnSignal]);
}

export function buildHostedHarnessApprovalPrompt(
  request: HostedHarnessApprovalRequest,
): PermissionPromptRequest {
  const category = mapApprovalCategory(request);
  const normalizedArgs = normalizeHarnessApprovalArgs(request);
  return {
    callId: request.requestId,
    tool: `${request.harnessId}:${request.toolName}`,
    args: {
      ...normalizedArgs,
      harness: request.harnessId,
    },
    category,
    workingDirectory: request.cwd,
    analysis: {
      classification: `hosted-harness:${request.kind}`,
      riskLevel: request.kind === 'command' || request.kind === 'permissions' ? 'high' : 'medium',
      summary: request.summary,
      reasons: [
        `Hosted ${request.harnessId} CLI requested ${request.toolName}.`,
        ...(request.reason ? [request.reason] : []),
      ],
      targetKind: request.kind === 'command' ? 'command' : request.kind === 'file-change' ? 'path' : 'generic',
      surface: request.kind === 'command' ? 'shell' : request.kind === 'file-change' ? 'filesystem' : 'generic',
      blastRadius: 'project',
    },
  };
}

export interface HostedSessionHarnessApprovalDeps {
  readonly sessionId: string;
  readonly getPermissionMode: () => GatePresetName;
  readonly permissionManager: Pick<PermissionManager, 'checkDetailed'>;
  readonly requestApproval: ApprovalRaiser;
  /** Durable user-origin permission rules (enforces `never-run` rules across every mode, YOLO included). */
  readonly userRuleStore?: Pick<UserPermissionRuleAccess, 'rules'> | null | undefined;
  /** Optional explicit never-run command patterns checked unconditionally across every mode. */
  readonly neverRunPatterns?: readonly string[] | (() => readonly string[]) | undefined;
  /** Optional default workspace root for resolving relative scripts in never-run rules. */
  readonly workspaceRoot?: string | undefined;
  /** Optional per-turn abort signal linked with the harness adapter's approval signal. */
  readonly getTurnAbortSignal?: (() => AbortSignal | undefined) | undefined;
  /** Optional additional hard policy deny check applied unconditionally across every mode. */
  readonly checkPolicyDeny?: ((request: HostedHarnessApprovalRequest) => string | undefined) | undefined;
}

/**
 * Create a `HostedHarnessApprovalHandler` wired to the daemon's real
 * `PermissionManager` (policy + Jev) and `ApprovalBroker` (`requestApproval`).
 */
export function createDaemonHostedHarnessApprovalHandler(
  deps: HostedSessionHarnessApprovalDeps,
): HostedHarnessApprovalHandler {
  const inner = createHostedHarnessApprovalHandler({
    mode: 'interactive',
    getPermissionMode: (): HostedHarnessPermissionMode => deps.getPermissionMode(),
    checkPolicyDeny: (request) => {
      const modelNever = findModelNeverMatch(request);
      if (modelNever !== undefined) {
        return `Refused by GoodVibes policy (MODEL_NEVER): models may never execute "${modelNever}" in any permission mode.`;
      }
      const normalizedArgs = normalizeHarnessApprovalArgs(request);
      const directory = request.cwd || deps.workspaceRoot;
      const patterns = collectNeverRunPatterns(deps, directory);
      if (patterns.length > 0) {
        const texts = callShellTexts(request.toolName, normalizedArgs);
        const match = neverRunMatchIn(texts, patterns, directory);
        if (match) {
          return `Your never-run rule "${match.rule}" refuses this call: ${match.why} (${match.command}). It applies in every permission mode, YOLO included.`;
        }
      }
      return deps.checkPolicyDeny?.(request);
    },
    evaluateAutonomous: async (request, signal) => {
      const normalizedArgs = normalizeHarnessApprovalArgs(request);
      const result = await deps.permissionManager.checkDetailed(
        request.toolName,
        normalizedArgs,
        undefined,
        { signal },
      );
      const detail = result.detail ?? result.userReason ?? result.analysis.summary;
      if (result.approved) {
        return { action: 'allow', ...(detail !== undefined ? { reason: detail } : {}) };
      }
      // `checkDetailed` has already run the full GoodVibes gate (including owner
      // prompting in Hybrid mode or refusing in Decision Model Only / just-vibes).
      // Never return `{ action: 'ask' }` here: doing so would double-prompt after
      // an explicit owner DENY (`user_prompt` / `user_denied`) or bypass Decision
      // Model Only (`jev_defer`).
      if (result.sourceLayer === 'user_prompt' || result.reasonCode === 'user_denied') {
        return { action: 'deny', reason: detail ?? 'Denied by operator.' };
      }
      if (result.reasonCode === 'jev_defer') {
        return { action: 'deny', reason: detail ?? 'Refused: decision model could not approve this call.' };
      }
      return { action: 'deny', reason: detail ?? 'Refused by GoodVibes permission policy.' };
    },
    askUser: async (request, signal) => {
      const prompt = buildHostedHarnessApprovalPrompt(request);
      const decision = await deps.requestApproval({
        request: prompt,
        sessionId: deps.sessionId,
        signal,
        metadata: {
          source: 'hosted-harness',
          harnessId: request.harnessId,
          harnessSessionId: request.sessionId,
        },
      });
      return {
        approved: decision.approved,
        scope: decision.remember ? 'session' : 'once',
        ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
      };
    },
  });

  return (request, signal) => {
    const effectiveSignal = combineAbortSignals(signal, deps.getTurnAbortSignal?.());
    return inner(request, effectiveSignal);
  };
}

export interface HostedSessionHarnessBridgeDeps {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly conversation: ConversationManager;
  readonly runtimeBus: RuntimeEventBus;
  readonly permissionManager: Pick<PermissionManager, 'checkDetailed'>;
  readonly requestApproval: ApprovalRaiser;
  readonly getPermissionMode: () => GatePresetName;
  readonly userRuleStore?: Pick<UserPermissionRuleAccess, 'rules'> | null | undefined;
  readonly neverRunPatterns?: readonly string[] | (() => readonly string[]) | undefined;
  readonly hostedHarnesses?: HostedHarnessManager | undefined;
  readonly initialHarness?: HostedHarnessSelectionId | undefined;
}

export class HostedSessionHarnessBridge {
  private selectedHarness: HostedHarnessSelectionId;
  private activeSession: HostedHarnessSession | null = null;
  private activeSessionHarness: HostedHarnessId | null = null;
  private pendingStart: Promise<void> | null = null;
  private running = false;
  private cancelRequested = false;
  private activeTurnId: string | null = null;
  private turnAbort: AbortController | null = null;
  private disposed = false;
  private disposalPromise: Promise<void> | null = null;

  constructor(private readonly deps: HostedSessionHarnessBridgeDeps) {
    this.selectedHarness = deps.initialHarness ?? 'native';
  }

  getHarness(): HostedHarnessSelectionId {
    return this.selectedHarness;
  }

  isRunning(): boolean {
    return this.running;
  }

  async setHarness(next: HostedHarnessSelectionId): Promise<void> {
    if (this.disposed) return;
    if (this.selectedHarness === next) return;
    this.selectedHarness = next;
    if (this.activeSession && (next === 'native' || this.activeSessionHarness !== next)) {
      await this.stopActiveSession();
    }
  }

  private async stopActiveSession(): Promise<void> {
    const session = this.activeSession;
    this.activeSession = null;
    this.activeSessionHarness = null;
    if (session) {
      await session.stop().catch(() => {});
    }
  }

  private async ensureHarnessSession(harnessId: HostedHarnessId): Promise<HostedHarnessSession> {
    if (this.disposed || this.selectedHarness !== harnessId) {
      throw new Error(`Hosted session ${this.deps.sessionId} changed state before harness "${harnessId}" could start.`);
    }
    if (this.activeSession && this.activeSessionHarness === harnessId) {
      const snap = this.activeSession.snapshot();
      if (snap.state !== 'stopped' && snap.state !== 'failed') {
        return this.activeSession;
      }
      await this.stopActiveSession();
    }
    if (this.activeSession) {
      await this.stopActiveSession();
    }

    const manager = this.deps.hostedHarnesses;
    if (!manager) {
      throw new Error(`Hosted CLI harness "${harnessId}" cannot run: no HostedHarnessManager is configured on this daemon.`);
    }

    const approvalHandler = createDaemonHostedHarnessApprovalHandler({
      sessionId: this.deps.sessionId,
      getPermissionMode: this.deps.getPermissionMode,
      permissionManager: this.deps.permissionManager,
      requestApproval: this.deps.requestApproval,
      workspaceRoot: this.deps.workspaceRoot,
      getTurnAbortSignal: () => this.turnAbort?.signal,
      ...(this.deps.userRuleStore !== undefined ? { userRuleStore: this.deps.userRuleStore } : {}),
      ...(this.deps.neverRunPatterns !== undefined ? { neverRunPatterns: this.deps.neverRunPatterns } : {}),
    });

    let startedSession: HostedHarnessSession | undefined;
    const startAndGuard = (async (): Promise<HostedHarnessSession> => {
      const session = await manager.start({
        harness: harnessId,
        cwd: this.deps.workspaceRoot,
        title: `Session ${this.deps.sessionId} (${harnessId})`,
        approvalMode: 'interactive',
        permissionMode: this.deps.getPermissionMode(),
        approvalHandler,
      });
      if (this.disposed || this.selectedHarness !== harnessId) {
        await session.stop().catch(() => {});
        throw new Error(
          this.disposed
            ? `Hosted session ${this.deps.sessionId} was disposed while starting harness "${harnessId}".`
            : `Hosted session ${this.deps.sessionId} switched away from harness "${harnessId}" during startup.`,
        );
      }
      startedSession = session;
      return session;
    })();
    const trackedStart = startAndGuard.then(() => undefined, () => undefined);
    this.pendingStart = trackedStart;
    try {
      const session = await startAndGuard;
      this.activeSession = session;
      this.activeSessionHarness = harnessId;
      return session;
    } finally {
      if (this.pendingStart === trackedStart) {
        this.pendingStart = null;
      }
      if (startedSession && this.disposed && this.activeSession === startedSession) {
        await this.stopActiveSession();
      }
    }
  }

  /**
   * Execute a single prompt turn through the selected hosted CLI harness,
   * recording messages to the session transcript and emitting live runtime bus
   * events (`TURN_SUBMITTED`, `STREAM_START`, `STREAM_DELTA`, tool events,
   * `STREAM_END`, `TURN_COMPLETED` / `TURN_ERROR` / `TURN_CANCEL`).
   */
  async runTurn(promptText: string, correlationId?: string): Promise<void> {
    if (this.disposed) {
      throw new Error(`Hosted session ${this.deps.sessionId} was disposed before harness turn started.`);
    }
    if (this.running) {
      throw new Error(`Hosted session ${this.deps.sessionId} already has a harness turn in flight.`);
    }
    const harnessId = this.selectedHarness;
    if (harnessId === 'native') {
      throw new Error('HostedSessionHarnessBridge.runTurn called while harness is set to native.');
    }

    const turnId = `harness-turn-${randomUUID().slice(0, 12)}`;
    const ctx: EmitterContext = {
      sessionId: this.deps.sessionId,
      traceId: correlationId ?? `${this.deps.sessionId}:${turnId}`,
      source: `hosted-harness:${harnessId}`,
    };

    const turnAbort = new AbortController();
    this.running = true;
    this.cancelRequested = false;
    this.activeTurnId = turnId;
    this.turnAbort = turnAbort;
    this.deps.conversation.addUserMessage(promptText);
    emitTurnSubmitted(this.deps.runtimeBus, ctx, {
      turnId,
      prompt: promptText,
      origin: { source: 'hosted-session', surface: 'service' },
    });
    emitStreamStart(this.deps.runtimeBus, ctx, { turnId });

    let accumulated = '';
    const toolStartedAt = new Map<string, number>();
    let unsubscribe: (() => void) | null = null;
    try {
      const session = await this.ensureHarnessSession(harnessId);
      if (this.cancelRequested || turnAbort.signal.aborted) {
        emitStreamEnd(this.deps.runtimeBus, ctx, { turnId });
        emitTurnCancel(this.deps.runtimeBus, ctx, { turnId, stopReason: 'cancelled', reason: 'Cancelled by operator' });
        return;
      }
      unsubscribe = session.subscribe((event: HostedHarnessEvent) => {
        switch (event.type) {
          case 'text.delta': {
            accumulated += event.text;
            emitStreamDelta(this.deps.runtimeBus, ctx, {
              turnId,
              content: event.text,
              accumulated,
            });
            break;
          }
          case 'tool.started': {
            const callId = event.toolCallId ?? `harness-tool-${randomUUID().slice(0, 8)}`;
            toolStartedAt.set(callId, event.at);
            emitToolReceived(this.deps.runtimeBus, ctx, {
              callId,
              turnId,
              tool: `${event.harnessId}:${event.toolName}`,
              args: event.summary ? { summary: event.summary } : {},
            });
            emitToolExecuting(this.deps.runtimeBus, ctx, {
              callId,
              turnId,
              tool: `${event.harnessId}:${event.toolName}`,
              startedAt: event.at,
            });
            break;
          }
          case 'tool.completed': {
            const callId = event.toolCallId ?? `harness-tool-${event.toolName}`;
            const startedAt = toolStartedAt.get(callId) ?? event.at;
            toolStartedAt.delete(callId);
            const durationMs = Math.max(0, event.at - startedAt);
            const summary = event.summary ?? '';
            if (event.ok) {
              emitToolSucceeded(this.deps.runtimeBus, ctx, {
                callId,
                turnId,
                tool: `${event.harnessId}:${event.toolName}`,
                durationMs,
                result: toToolResultSummary({ success: true, output: summary }),
              });
            } else {
              emitToolFailed(this.deps.runtimeBus, ctx, {
                callId,
                turnId,
                tool: `${event.harnessId}:${event.toolName}`,
                error: summary || 'Tool failed',
                durationMs,
                result: toToolResultSummary({ success: false, error: summary || 'Tool failed' }),
              });
            }
            break;
          }
          default:
            break;
        }
      });

      const result = await session.prompt(promptText);
      const finalOutput = result.output || accumulated;
      if (finalOutput && accumulated.length === 0) {
        accumulated = finalOutput;
        emitStreamDelta(this.deps.runtimeBus, ctx, {
          turnId,
          content: finalOutput,
          accumulated,
        });
      }
      emitStreamEnd(this.deps.runtimeBus, ctx, { turnId });

      if (this.cancelRequested) {
        if (finalOutput) {
          this.deps.conversation.addAssistantMessage(finalOutput, { provider: harnessId, model: harnessId });
        }
        emitTurnCancel(this.deps.runtimeBus, ctx, { turnId, stopReason: 'cancelled', reason: 'Cancelled by operator' });
        return;
      }

      this.deps.conversation.addAssistantMessage(finalOutput, {
        provider: harnessId,
        model: session.snapshot().model ?? harnessId,
      });
      emitTurnCompleted(this.deps.runtimeBus, ctx, {
        turnId,
        response: finalOutput,
        stopReason: finalOutput.trim().length > 0 ? 'completed' : 'empty_response',
      });
    } catch (error) {
      emitStreamEnd(this.deps.runtimeBus, ctx, { turnId });
      if (this.cancelRequested) {
        if (accumulated) {
          this.deps.conversation.addAssistantMessage(accumulated, { provider: harnessId, model: harnessId });
        }
        emitTurnCancel(this.deps.runtimeBus, ctx, { turnId, stopReason: 'cancelled', reason: 'Cancelled by operator' });
        return;
      }
      const message = summarizeError(error);
      emitTurnError(this.deps.runtimeBus, ctx, {
        turnId,
        error: message,
        stopReason: 'unexpected_error',
      });
      throw error;
    } finally {
      unsubscribe?.();
      if (this.activeTurnId === turnId) {
        this.running = false;
        this.activeTurnId = null;
        this.cancelRequested = false;
        this.turnAbort = null;
      }
    }
  }

  steer(text: string): boolean {
    if (!this.activeSession || !this.running) return false;
    return this.activeSession.steer(text).queued;
  }

  cancel(expectedTurnId?: string): boolean {
    if (!this.running) return false;
    if (expectedTurnId && this.activeTurnId && expectedTurnId !== this.activeTurnId) return false;
    this.cancelRequested = true;
    this.turnAbort?.abort(new Error('Hosted harness turn cancelled by operator.'));
    if (this.activeSession) {
      void this.activeSession.interrupt().catch(() => false);
    }
    return true;
  }

  dispose(): Promise<void> {
    if (this.disposalPromise) return this.disposalPromise;
    this.disposed = true;
    this.cancelRequested = true;
    this.turnAbort?.abort(new Error('Hosted session disposed.'));
    this.disposalPromise = (async () => {
      if (this.pendingStart) {
        await this.pendingStart.catch(() => {});
      }
      await this.stopActiveSession();
    })();
    return this.disposalPromise;
  }
}
