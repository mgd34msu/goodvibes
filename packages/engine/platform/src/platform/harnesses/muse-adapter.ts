/**
 * T3-parity Muse Code MSP Harness Adapter (`@muse-code/sdk`).
 *
 * Drives the user's locally installed `muse` CLI over the official Muse Session
 * Protocol (`muse serve --trust-workspace`) via `@muse-code/sdk` `spawnMspConnection`:
 * - Uses the user's own `muse login` subscription (strips `META_API_KEY` and
 *   sets `MUSE_NO_AUTO_UPDATE=1` via `sanitizeMuseHostEnvironment`).
 * - Never touches Meta API endpoints directly or reads vendor credential files.
 * - Maps GoodVibes approval/permission modes to Muse's `approvalMode`
 *   (`allowAll` / `promptUnmatched`) and `permissionProfile` (`:unrestricted`,
 *   `:auto-review`, `:ask-me`), routing every `approval/requested` through
 *   GoodVibes's `approvalHandler` (which enforces `checkPolicyDeny`, `never-run`,
 *   Jev, and user approval).
 * - Streams live `item/delta`, `item/*`, `session/tokenUsage`, and account-wide
 *   `usage/changed` subscription quota updates (`session` + `weekly` windows).
 * - Supports native mid-turn `turn/steer`, `session/setModel`, `turn/interrupt`,
 *   `session/resume` with clean fallback on `sessionNotFound`, and 429 quota
 *   detection (`rate.limited`).
 */
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { MspError } from '@muse-code/sdk';
import { summarizeError } from '../utils/error-display.js';
import {
  buildConciseHarnessAppendPrompt,
  isRateLimitOrQuotaError,
  sanitizeMuseHostEnvironment,
} from './env.js';
import {
  createMuseSdkHost,
  isMuseUsageLimitFailure,
  museUsageLimitResetAt,
  museUsageToLimits,
  normalizeMuseReasoningEffort,
  parseMuseSubscriptionUsage,
  type MuseHostLike,
  type MuseMspSpawnFn,
  type MuseSubscriptionUsagePayload,
} from './muse-capabilities.js';
import {
  assertProviderCompatibleWithHarness,
  normalizeMuseModelSlug,
} from './routing.js';
import {
  DEFAULT_AUTONOMOUS_MAX_TURNS,
  DEFAULT_INTERACTIVE_MAX_TURNS,
  type DiscoveredHostedHarness,
  type HostedHarnessApprovalDecision,
  type HostedHarnessApprovalKind,
  type HostedHarnessApprovalRequest,
  type HostedHarnessErrorStage,
  type HostedHarnessEvent,
  type HostedHarnessMcpServerSpec,
  type HostedHarnessPermissionMode,
  type HostedHarnessSession,
  type HostedHarnessSessionSnapshot,
  type HostedHarnessSessionState,
  type HostedHarnessStartOptions,
  type HostedHarnessTurnResult,
} from './types.js';

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 20_000;

export interface MuseAdapterDeps {
  readonly createHost?: ((opts: Parameters<typeof createMuseSdkHost>[0]) => Promise<MuseHostLike>) | undefined;
  readonly spawnMsp?: MuseMspSpawnFn | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly now?: (() => number) | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly startupTimeoutMs?: number | undefined;
}

interface MuseApprovalChoice {
  readonly choiceId: string;
  readonly label: string;
  readonly decision: string;
  readonly scope: string;
}

interface MuseApprovalPayload {
  readonly approvalId: string;
  readonly sessionId: string;
  readonly turnId?: string | undefined;
  readonly toolName?: string | undefined;
  readonly rawArgs?: string | undefined;
  readonly currentRequirementId: {
    readonly approvalId: string;
    readonly sourceIndex: number;
  };
  readonly availableChoices: readonly MuseApprovalChoice[];
  readonly subject: {
    readonly kind: string;
    readonly access?: string | undefined;
    readonly command?: string | undefined;
    readonly path?: string | undefined;
    readonly host?: string | undefined;
    readonly target?: string | undefined;
  };
}

interface TrackedMuseItem {
  readonly itemId: string;
  readonly kind: string;
  revision: number;
  status: string;
  text: string;
  emittedTextLen: number;
  toolName: string;
  toolStartedEmitted: boolean;
  toolCompletedEmitted: boolean;
  summary?: string | undefined;
}

interface ActiveMuseTurn {
  readonly turnId: string;
  readonly items: Map<string, TrackedMuseItem>;
  readonly outputChunks: string[];
  readonly resolve: (result: HostedHarnessTurnResult) => void;
  readonly reject: (error: Error) => void;
  settled: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Map GoodVibes approval/permission modes to Muse's `approvalMode`,
 * `permissionProfile`, and `--disable-sandbox` flag.
 *
 * Security invariant (matching Claude `permissionMode: 'default'` + `canUseTool`
 * and Codex `approvalPolicy: 'on-request'`): Muse MUST ALWAYS run with
 * `promptUnmatched` + `:ask-me` (never `allowAll` / `:unrestricted` /
 * `--disable-sandbox`) so every privileged shell command or file write routes
 * through GoodVibes's `approvalHandler`, ensuring `checkPolicyDeny`, `never-run`,
 * `MODEL_NEVER`, `reachesProductPastGate`, non-owner read-only, and `just-vibes`
 * Jev evaluation can never be bypassed.
 */
export function mapPermissionModeToMuse(
  _approvalMode: 'interactive' | 'autonomous',
  _permissionMode?: HostedHarnessPermissionMode,
): {
  readonly approvalMode: 'promptUnmatched';
  readonly permissionProfile: ':ask-me';
  readonly disableSandbox: false;
} {
  return {
    approvalMode: 'promptUnmatched',
    permissionProfile: ':ask-me',
    disableSandbox: false,
  };
}

function toMuseWorkspaceRoot(canonicalCwd: string): string {
  if (process.platform !== 'win32') return canonicalCwd;
  if (canonicalCwd.startsWith('\\\\?\\')) return canonicalCwd;
  const normalized = canonicalCwd.replaceAll('/', '\\');
  return normalized.startsWith('\\\\')
    ? `\\\\?\\UNC\\${normalized.slice(2)}`
    : `\\\\?\\${normalized}`;
}

function buildMuseMcpServersConfig(
  mcpServers: Readonly<Record<string, HostedHarnessMcpServerSpec>> | undefined,
): Record<string, Record<string, unknown>> | undefined {
  if (!mcpServers) return undefined;
  const out: Record<string, Record<string, unknown>> = {};
  for (const [name, spec] of Object.entries(mcpServers)) {
    const trimmedName = name.trim();
    if (!trimmedName) continue;
    if (spec.type === 'http' || spec.type === 'sse') {
      out[trimmedName] = {
        transport: 'streamableHttp',
        mode: 'optional',
        url: spec.url,
        ...(spec.headers !== undefined ? { headers: spec.headers } : {}),
      };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseMuseApproval(raw: unknown): MuseApprovalPayload | null {
  if (!isRecord(raw)) return null;
  const approvalId = typeof raw['approvalId'] === 'string' ? raw['approvalId'].trim() : '';
  const sessionId = typeof raw['sessionId'] === 'string' ? raw['sessionId'].trim() : '';
  const reqIdRaw = raw['currentRequirementId'];
  const subjectRaw = raw['subject'];
  const choicesRaw = raw['availableChoices'];
  if (!approvalId || !sessionId || !isRecord(reqIdRaw) || !isRecord(subjectRaw) || !Array.isArray(choicesRaw)) {
    return null;
  }
  const reqApprovalId = typeof reqIdRaw['approvalId'] === 'string' ? reqIdRaw['approvalId'] : '';
  const sourceIndex = typeof reqIdRaw['sourceIndex'] === 'number' ? reqIdRaw['sourceIndex'] : NaN;
  const subjectKind = typeof subjectRaw['kind'] === 'string' ? subjectRaw['kind'] : '';
  if (!reqApprovalId || !Number.isInteger(sourceIndex) || !subjectKind) {
    return null;
  }

  const availableChoices: MuseApprovalChoice[] = [];
  for (const item of choicesRaw) {
    if (!isRecord(item)) continue;
    const choiceId = typeof item['choiceId'] === 'string' ? item['choiceId'] : '';
    const label = typeof item['label'] === 'string' ? item['label'] : '';
    const decision = typeof item['decision'] === 'string' ? item['decision'] : '';
    const scope = typeof item['scope'] === 'string' ? item['scope'] : '';
    if (choiceId && decision) {
      availableChoices.push({ choiceId, label, decision, scope });
    }
  }

  return {
    approvalId,
    sessionId,
    ...(typeof raw['turnId'] === 'string' ? { turnId: raw['turnId'] } : {}),
    ...(typeof raw['toolName'] === 'string' ? { toolName: raw['toolName'] } : {}),
    ...(typeof raw['rawArgs'] === 'string' ? { rawArgs: raw['rawArgs'] } : {}),
    currentRequirementId: {
      approvalId: reqApprovalId,
      sourceIndex,
    },
    availableChoices,
    subject: {
      kind: subjectKind,
      ...(typeof subjectRaw['access'] === 'string' ? { access: subjectRaw['access'] } : {}),
      ...(typeof subjectRaw['command'] === 'string' ? { command: subjectRaw['command'] } : {}),
      ...(typeof subjectRaw['path'] === 'string' ? { path: subjectRaw['path'] } : {}),
      ...(typeof subjectRaw['host'] === 'string' ? { host: subjectRaw['host'] } : {}),
      ...(typeof subjectRaw['target'] === 'string' ? { target: subjectRaw['target'] } : {}),
    },
  };
}

type CanonicalMuseDecision = 'accept' | 'acceptForSession' | 'acceptAlways' | 'decline' | 'cancel';

function classifyMuseChoice(choice: Pick<MuseApprovalChoice, 'decision' | 'scope'>): CanonicalMuseDecision | undefined {
  switch (choice.decision) {
    case 'approved':
      return 'accept';
    case 'approvedForSession':
      return 'acceptForSession';
    case 'approvedPolicyAmendment':
      return choice.scope === 'session'
        ? 'acceptForSession'
        : choice.scope === 'localPersistent'
          ? 'acceptAlways'
          : undefined;
    case 'denied':
    case 'deniedPolicyAmendment':
      return 'decline';
    case 'abort':
      return 'cancel';
    default:
      return undefined;
  }
}

/**
 * Select the best MSP `choiceId` for a GoodVibes approval decision, matching
 * T3 Code's `museApprovalChoices` ranking and shell-approval abort fallback.
 */
export function selectMuseApprovalChoice(
  availableChoices: readonly MuseApprovalChoice[],
  decision: HostedHarnessApprovalDecision,
): MuseApprovalChoice | undefined {
  const byCanonical = new Map<CanonicalMuseDecision, MuseApprovalChoice>();
  const rank = (choice: MuseApprovalChoice): number =>
    (choice.scope === 'once' ? 0 : choice.scope === 'session' ? 2 : 4)
    + (choice.decision.endsWith('PolicyAmendment') ? 1 : 0);

  for (const choice of availableChoices) {
    const mapped = classifyMuseChoice(choice);
    if (!mapped) continue;
    const prev = byCanonical.get(mapped);
    if (!prev || rank(choice) < rank(prev)) {
      byCanonical.set(mapped, choice);
    }
  }
  const abort = byCanonical.get('cancel');
  if (!byCanonical.has('decline') && abort) {
    byCanonical.set('decline', abort);
  }

  if (decision.approved) {
    if (decision.scope === 'session') {
      return byCanonical.get('acceptForSession')
        ?? byCanonical.get('accept')
        ?? byCanonical.get('acceptAlways')
        ?? byCanonical.get('decline')
        ?? byCanonical.get('cancel');
    }
    return byCanonical.get('accept')
      ?? byCanonical.get('acceptForSession')
      ?? byCanonical.get('acceptAlways')
      ?? byCanonical.get('decline')
      ?? byCanonical.get('cancel');
  }
  return byCanonical.get('decline') ?? byCanonical.get('cancel');
}

function mapMuseApprovalKind(subject: MuseApprovalPayload['subject']): HostedHarnessApprovalKind {
  if (subject.kind === 'shell') return 'command';
  if (subject.kind === 'fileAccess') return 'file-change';
  return 'tool';
}

export class MuseHarnessSession implements HostedHarnessSession {
  readonly id: string;
  readonly harnessId = 'muse' as const;
  readonly transport = 'muse-msp' as const;

  private readonly now: () => number;
  private readonly requestTimeoutMs: number;
  private readonly startupTimeoutMs: number;
  private readonly approvalMode: 'interactive' | 'autonomous';
  private readonly maxTurns: number;
  private readonly listeners = new Set<(event: HostedHarnessEvent) => void>();

  private state: HostedHarnessSessionState = 'starting';
  private startedAt: number;
  private completedAt?: number | undefined;
  private progress?: string | undefined;
  private progressAt?: number | undefined;
  private turnCount = 0;
  private currentModel?: string | undefined;
  private nativeSessionId?: string | undefined;
  private canonicalCwd: string;
  private workspaceRoot: string;
  private pendingApproval?: HostedHarnessApprovalRequest | undefined;
  private lastError?: { readonly stage: HostedHarnessErrorStage; readonly message: string } | undefined;

  private host: MuseHostLike | null = null;
  private activeTurn: ActiveMuseTurn | null = null;
  private latestSubscriptionUsage?: MuseSubscriptionUsagePayload | undefined;
  private readonly pendingApprovals = new Map<
    string,
    {
      readonly request: HostedHarnessApprovalRequest;
      readonly controller: AbortController;
      readonly turnId?: string | undefined;
    }
  >();
  private readonly handledApprovals = new Set<string>();
  private stopped = false;
  private sentInitialContext = false;

  constructor(
    private readonly harness: DiscoveredHostedHarness,
    private readonly options: HostedHarnessStartOptions,
    private readonly deps: MuseAdapterDeps = {},
  ) {
    this.id = `muse-${randomUUID().slice(0, 12)}`;
    this.now = deps.now ?? Date.now;
    this.requestTimeoutMs = deps.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.startupTimeoutMs = deps.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.approvalMode = options.approvalMode ?? 'interactive';
    this.maxTurns = options.maxTurns
      ?? (this.approvalMode === 'autonomous' ? DEFAULT_AUTONOMOUS_MAX_TURNS : DEFAULT_INTERACTIVE_MAX_TURNS);
    this.startedAt = this.now();
    this.currentModel = normalizeMuseModelSlug(options.model);
    this.canonicalCwd = options.cwd;
    this.workspaceRoot = toMuseWorkspaceRoot(options.cwd);
    if (options.onEvent) {
      this.listeners.add(options.onEvent);
    }
  }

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

  private setProgress(text: string): void {
    this.progress = text;
    this.progressAt = this.now();
  }

  private isLive(): boolean {
    return !this.stopped && this.state !== 'stopped' && this.state !== 'failed';
  }

  snapshot(): HostedHarnessSessionSnapshot {
    return {
      id: this.id,
      harnessId: this.harnessId,
      transport: this.transport,
      title: this.options.title ?? this.harness.title,
      binaryPath: this.harness.binaryPath,
      cwd: this.options.cwd,
      state: this.state,
      approvalMode: this.approvalMode,
      startedAt: this.startedAt,
      ...(this.completedAt !== undefined ? { completedAt: this.completedAt } : {}),
      ...(this.progress !== undefined ? { progress: this.progress } : {}),
      ...(this.progressAt !== undefined ? { progressAt: this.progressAt } : {}),
      turnCount: this.turnCount,
      maxTurns: this.maxTurns,
      ...(this.currentModel !== undefined ? { model: this.currentModel } : {}),
      ...(this.nativeSessionId !== undefined ? { threadId: this.nativeSessionId } : {}),
      ...(this.options.ownerAgentId !== undefined ? { ownerAgentId: this.options.ownerAgentId } : {}),
      ...(this.pendingApproval !== undefined ? { pendingApproval: this.pendingApproval } : {}),
      ...(this.lastError !== undefined ? { error: this.lastError } : {}),
    };
  }

  private async mspCommand(
    method: string,
    params: Record<string, unknown>,
    commandId?: string,
  ): Promise<Record<string, unknown>> {
    const host = this.host;
    if (!host) {
      throw new Error('Muse MSP host is not running.');
    }
    const payload: Record<string, unknown> = {
      ...(this.nativeSessionId !== undefined ? { sessionId: this.nativeSessionId } : {}),
      ...params,
    };
    const promise = host.connection.command(method as string, payload, {
      ...(method === 'turn/start' ? {} : { maxAttempts: 1 }),
      ...(commandId !== undefined ? { commandId } : {}),
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Muse ${method} timed out after ${this.requestTimeoutMs}ms.`));
          }, this.requestTimeoutMs);
          if (typeof timer === 'object' && 'unref' in timer) {
            timer.unref();
          }
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async initialize(): Promise<void> {
    assertProviderCompatibleWithHarness('muse', undefined, this.options.model);

    try {
      this.canonicalCwd = await realpath(this.options.cwd);
    } catch {
      this.canonicalCwd = this.options.cwd;
    }
    this.workspaceRoot = toMuseWorkspaceRoot(this.canonicalCwd);

    const policy = mapPermissionModeToMuse(this.approvalMode, this.options.permissionMode);
    const mcpServersConfig = buildMuseMcpServersConfig(this.options.mcpServers);
    const env = sanitizeMuseHostEnvironment(this.deps.baseEnv ?? process.env, {
      extraEnv: this.options.env,
    });

    const hostFactory = this.deps.createHost ?? createMuseSdkHost;
    let created: MuseHostLike;
    try {
      created = await hostFactory({
        binaryPath: this.harness.binaryPath,
        cwd: this.canonicalCwd,
        env,
        readOnly: false,
        disableSandbox: policy.disableSandbox,
        requestSessionMcp: mcpServersConfig !== undefined,
        startupTimeoutMs: this.startupTimeoutMs,
        shutdownTimeoutMs: 10_000,
        ...(this.deps.spawnMsp !== undefined ? { spawnMsp: this.deps.spawnMsp } : {}),
      });
    } catch (error) {
      const message = summarizeError(error);
      this.failSession('spawn', `Failed to start Muse Code host: ${message}`);
      throw error;
    }

    if (this.stopped) {
      await created.close().catch(() => {});
      return;
    }

    this.host = created;

    created.connection.onServerRequest(async (req) => {
      if (req.method === 'approval/request' || req.method === 'userInput/request') {
        return {};
      }
      throw new Error(`Unsupported Muse server request: ${req.method}`);
    });

    created.connection.onNotification((notification) => {
      this.handleNotification(notification.method, notification.params);
    });

    created.connection.onProtocolError((err) => {
      if (this.isLive()) {
        this.failSession('session', `Muse protocol error: ${summarizeError(err)}`);
      }
    });

    void created.connection.closed.then(() => {
      if (this.isLive()) {
        this.failSession('session', 'Muse MSP connection closed unexpectedly.');
      }
    });

    void created.exited.then((exit) => {
      if (this.isLive()) {
        const stderrLine = created.stderrTail?.().findLast((line) => line.trim().length > 0)?.trim();
        const exitDesc = exit.code !== null ? `code ${exit.code}` : `signal ${exit.signal ?? 'unknown'}`;
        this.failSession(
          'session',
          `Muse exited unexpectedly (${exitDesc})${stderrLine ? `: ${stderrLine}` : ''}`,
        );
      }
    });

    const requestedResumeId = this.options.resumeSessionId?.trim() || undefined;
    const config = mcpServersConfig && created.initializeResult.grantedCapabilities.includes('sessionMcp')
      ? { mcpServers: mcpServersConfig }
      : undefined;

    try {
      let resumed = false;
      if (requestedResumeId) {
        this.nativeSessionId = requestedResumeId;
        try {
          const resumeResult = await this.mspCommand('session/resume', {
            excludeItems: true,
            ...(config !== undefined ? { config } : {}),
            permissionProfile: policy.permissionProfile,
          });
          this.applySessionResult(resumeResult, requestedResumeId);
          await this.mspCommand('session/setApprovalMode', {
            mode: policy.approvalMode,
          });
          resumed = true;
        } catch (resumeErr) {
          const isMissing = resumeErr instanceof MspError
            && (resumeErr.kind === 'sessionNotFound' || resumeErr.kind === 'notFound');
          if (!isMissing) {
            throw resumeErr;
          }
          this.nativeSessionId = undefined;
        }
      }

      if (!resumed) {
        const mintedId = created.connection.mintCommandId();
        this.nativeSessionId = mintedId;
        const startResult = await this.mspCommand('session/start', {
          workspaceRoot: this.canonicalCwd,
          providerId: 'meta',
          ...(this.currentModel !== undefined ? { modelId: this.currentModel } : {}),
          ...(config !== undefined ? { config } : {}),
          approvalMode: policy.approvalMode,
          permissionProfile: policy.permissionProfile,
        });
        this.applySessionResult(startResult, mintedId);
      }
    } catch (error) {
      const message = summarizeError(error);
      this.failSession('initialize', `Muse session initialization failed: ${message}`);
      throw error;
    }

    if (!this.isLive()) {
      return;
    }

    this.state = 'idle';
    this.setProgress('Muse Code ready');
    this.emit({
      type: 'session.started',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      ...(this.nativeSessionId !== undefined ? { threadId: this.nativeSessionId } : {}),
    });
  }

  private applySessionResult(result: Record<string, unknown>, expectedSessionId: string): void {
    const sessionObj = isRecord(result['session']) ? result['session'] : null;
    const returnedId = typeof sessionObj?.['sessionId'] === 'string' ? sessionObj['sessionId'] : '';
    if (!returnedId || returnedId !== expectedSessionId) {
      throw new Error('Muse returned an unexpected session identity.');
    }
    const historyObj = isRecord(result['history']) ? result['history'] : null;
    if (historyObj?.['noneReason'] === 'projectionUnavailable') {
      throw new Error('Muse cannot stream this session because its live view is unavailable.');
    }
    if (typeof sessionObj?.['modelId'] === 'string' && sessionObj['modelId'].trim().length > 0) {
      this.currentModel = sessionObj['modelId'].trim();
    }
  }

  private handleNotification(method: string, params: unknown): void {
    if (!isRecord(params)) return;

    // Account-wide subscription usage carries no sessionId (matching T3 `adapter.ts`).
    if (method === 'usage/changed') {
      const parsed = parseMuseSubscriptionUsage(params);
      if (parsed) {
        this.latestSubscriptionUsage = parsed;
        const limits = museUsageToLimits(parsed, this.options.profileId ?? 'default');
        try {
          this.options.onUsageLimitsUpdate?.(limits);
        } catch {
          // Isolate callback errors.
        }
      }
      return;
    }

    if (params['sessionId'] !== this.nativeSessionId) return;

    if (method === 'view/gap') {
      this.failSession('session', 'Muse delivery gap requires session recovery.');
      return;
    }

    if (method === 'approval/requested' || method === 'approval/updated') {
      const parsed = parseMuseApproval(params);
      if (parsed) {
        void this.handleApprovalRequest(parsed);
      }
      return;
    }

    if (method === 'approval/resolved') {
      const approvalId = typeof params['approvalId'] === 'string' ? params['approvalId'] : '';
      if (approvalId) {
        const entry = this.pendingApprovals.get(approvalId);
        if (entry) {
          this.pendingApprovals.delete(approvalId);
          entry.controller.abort();
        }
        this.syncPendingApprovalState();
      }
      return;
    }

    const turn = this.activeTurn;
    if (!turn) return;

    if (method === 'session/tokenUsage') {
      const usageRaw = isRecord(params['usage']) ? params['usage'] : null;
      if (usageRaw) {
        const inputTokens = typeof usageRaw['inputTokens'] === 'number' ? usageRaw['inputTokens'] : undefined;
        const outputTokens = typeof usageRaw['outputTokens'] === 'number' ? usageRaw['outputTokens'] : undefined;
        const cacheReadTokens = typeof usageRaw['cacheReadTokens'] === 'number'
          ? usageRaw['cacheReadTokens']
          : typeof usageRaw['cachedTokens'] === 'number'
            ? usageRaw['cachedTokens']
            : undefined;
        this.emit({
          type: 'usage.updated',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          ...(inputTokens !== undefined ? { inputTokens } : {}),
          ...(outputTokens !== undefined ? { outputTokens } : {}),
          ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        });
      }
      return;
    }

    if (method === 'item/started' || method === 'item/updated' || method === 'item/completed') {
      const itemRaw = isRecord(params['item']) ? params['item'] : null;
      if (!itemRaw) return;
      this.handleItemEvent(turn, itemRaw);
      return;
    }

    if (method === 'item/delta') {
      const itemId = typeof params['itemId'] === 'string' ? params['itemId'] : '';
      const delta = typeof params['delta'] === 'string' ? params['delta'] : '';
      const field = typeof params['field'] === 'string' ? params['field'] : 'text';
      if (!itemId || !delta) return;
      const item = turn.items.get(itemId);
      if (!item || item.status !== 'inProgress') return;
      if (field === 'text' && item.kind === 'agentMessage') {
        item.text += delta;
        item.emittedTextLen = item.text.length;
        turn.outputChunks.push(delta);
        this.emit({
          type: 'text.delta',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          text: delta,
        });
      }
      return;
    }

    if (method === 'turn/completed') {
      const turnId = typeof params['turnId'] === 'string' ? params['turnId'] : '';
      if (turnId && turnId !== turn.turnId) return;
      this.handleTurnCompleted(turn, params);
    }
  }

  private handleItemEvent(turn: ActiveMuseTurn, itemRaw: Record<string, unknown>): void {
    const itemId = typeof itemRaw['itemId'] === 'string' ? itemRaw['itemId'] : '';
    const kind = typeof itemRaw['kind'] === 'string' ? itemRaw['kind'] : '';
    const revision = typeof itemRaw['revision'] === 'number' ? itemRaw['revision'] : 0;
    const status = typeof itemRaw['status'] === 'string' ? itemRaw['status'] : 'inProgress';
    if (!itemId || !kind) return;
    if (kind === 'userMessage' || kind === 'reminderChild') return;

    const itemTurnId = typeof itemRaw['turnId'] === 'string' ? itemRaw['turnId'] : undefined;
    if (itemTurnId && itemTurnId !== turn.turnId) return;

    let tracked = turn.items.get(itemId);
    if (tracked && revision > 0 && revision < tracked.revision) {
      return;
    }
    const text = typeof itemRaw['text'] === 'string' ? itemRaw['text'] : (tracked?.text ?? '');
    const toolName = typeof itemRaw['tool'] === 'string'
      ? itemRaw['tool']
      : (kind === 'subagent' ? (typeof itemRaw['role'] === 'string' ? `subagent:${itemRaw['role']}` : 'subagent') : kind);
    const summary = typeof itemRaw['commandText'] === 'string'
      ? itemRaw['commandText']
      : typeof itemRaw['objective'] === 'string'
        ? itemRaw['objective']
        : typeof itemRaw['failureReason'] === 'string'
          ? itemRaw['failureReason']
          : tracked?.summary;

    if (!tracked) {
      tracked = {
        itemId,
        kind,
        revision,
        status,
        text,
        emittedTextLen: 0,
        toolName,
        toolStartedEmitted: false,
        toolCompletedEmitted: false,
        ...(summary !== undefined ? { summary } : {}),
      };
      turn.items.set(itemId, tracked);
    } else {
      tracked.revision = revision;
      tracked.status = status;
      if (typeof itemRaw['text'] === 'string') {
        tracked.text = itemRaw['text'];
      }
      if (summary !== undefined) {
        tracked.summary = summary;
      }
    }

    if (kind === 'agentMessage') {
      if (tracked.text.length > tracked.emittedTextLen) {
        const chunk = tracked.text.slice(tracked.emittedTextLen);
        tracked.emittedTextLen = tracked.text.length;
        turn.outputChunks.push(chunk);
        this.emit({
          type: 'text.delta',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          text: chunk,
        });
      }
      return;
    }

    if (kind === 'toolCall' || kind === 'commandExecution' || kind === 'subagent') {
      if (!tracked.toolStartedEmitted) {
        tracked.toolStartedEmitted = true;
        this.setProgress(`Running ${tracked.toolName}`);
        this.emit({
          type: 'tool.started',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          toolName: tracked.toolName,
          toolCallId: itemId,
          ...(tracked.summary !== undefined ? { summary: tracked.summary } : {}),
        });
      }
      if (status !== 'inProgress' && status !== 'pending' && !tracked.toolCompletedEmitted) {
        tracked.toolCompletedEmitted = true;
        const ok = status === 'completed';
        this.emit({
          type: 'tool.completed',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          toolName: tracked.toolName,
          toolCallId: itemId,
          ok,
          ...(tracked.summary !== undefined ? { summary: tracked.summary } : {}),
        });
      }
    }
  }

  private syncPendingApprovalState(): void {
    let latest: HostedHarnessApprovalRequest | undefined;
    for (const entry of this.pendingApprovals.values()) {
      latest = entry.request;
    }
    this.pendingApproval = latest;
    if (!this.isLive()) return;
    if (latest) {
      this.state = 'awaiting-approval';
    } else if (this.state === 'awaiting-approval') {
      this.state = this.activeTurn ? 'running' : 'idle';
    }
  }

  private abortAllPendingApprovals(turnIdOnly?: string): void {
    for (const [approvalId, entry] of [...this.pendingApprovals.entries()]) {
      if (turnIdOnly !== undefined && entry.turnId !== turnIdOnly) continue;
      this.pendingApprovals.delete(approvalId);
      entry.controller.abort();
    }
    this.syncPendingApprovalState();
  }

  private handleTurnCompleted(turn: ActiveMuseTurn, params: Record<string, unknown>): void {
    if (turn.settled) return;
    turn.settled = true;
    this.activeTurn = null;
    // Only one turn can be active at a time; abort all pending turn approvals unconditionally
    // (including any approval whose payload omitted turnId).
    this.abortAllPendingApprovals();

    const terminal = typeof params['terminal'] === 'string' ? params['terminal'] : 'completed';
    const reason = typeof params['reason'] === 'string' ? params['reason'] : undefined;
    const errorObj = isRecord(params['error']) ? params['error'] : null;
    const errorMessage = typeof errorObj?.['message'] === 'string' ? errorObj['message'] : reason;
    const quotaObj = isRecord(errorObj?.['quota']) ? errorObj['quota'] : null;
    const quotaResetsAtMs = typeof quotaObj?.['resetsAtMs'] === 'number' ? quotaObj['resetsAtMs'] : undefined;

    if (this.state === 'running' || this.state === 'awaiting-approval') {
      this.state = 'idle';
    }
    this.setProgress('Muse Code idle');

    const output = turn.outputChunks.join('');
    const usageRaw = isRecord(params['usage']) ? params['usage'] : null;
    if (usageRaw) {
      const inputTokens = typeof usageRaw['inputTokens'] === 'number' ? usageRaw['inputTokens'] : undefined;
      const outputTokens = typeof usageRaw['outputTokens'] === 'number' ? usageRaw['outputTokens'] : undefined;
      const cacheReadTokens = typeof usageRaw['cacheReadTokens'] === 'number'
        ? usageRaw['cacheReadTokens']
        : typeof usageRaw['cachedTokens'] === 'number'
          ? usageRaw['cachedTokens']
          : undefined;
      this.emit({
        type: 'usage.updated',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      });
    }

    if (terminal !== 'completed' && terminal !== 'cancelled') {
      const detail = errorMessage || `Muse turn failed (${terminal}).`;
      const isUsageLimited = quotaResetsAtMs !== undefined
        || isMuseUsageLimitFailure(detail)
        || isRateLimitOrQuotaError(detail);
      if (isUsageLimited) {
        const nowMs = this.now();
        const resetIso = museUsageLimitResetAt(
          this.latestSubscriptionUsage,
          nowMs,
          {
            ...(quotaResetsAtMs !== undefined ? { quota: { resetsAtMs: quotaResetsAtMs } } : {}),
            message: detail,
          },
        );
        const retryAfterMs = resetIso !== null ? Math.max(0, Date.parse(resetIso) - nowMs) : undefined;
        this.emit({
          type: 'rate.limited',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: nowMs,
          message: detail,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        });
      }
      this.emit({
        type: 'session.error',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        stage: 'turn',
        message: detail,
      });
      turn.reject(new Error(detail));
      return;
    }

    this.emit({
      type: 'turn.completed',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      turnId: turn.turnId,
      output,
      stopReason: terminal,
    });
    turn.resolve({
      output,
      stopReason: terminal,
      turnId: turn.turnId,
    });
  }

  private async handleApprovalRequest(approval: MuseApprovalPayload): Promise<void> {
    const reqKey = `${approval.approvalId}:${approval.currentRequirementId.sourceIndex}`;
    if (this.handledApprovals.has(reqKey)) return;
    this.handledApprovals.add(reqKey);

    const activeTurnAtRequest = this.activeTurn;
    const outOfTurn = !this.isLive()
      || !activeTurnAtRequest
      || (approval.turnId !== undefined && approval.turnId !== activeTurnAtRequest.turnId);
    if (outOfTurn) {
      const denyChoice = selectMuseApprovalChoice(approval.availableChoices, {
        approved: false,
        reason: 'Refused out-of-turn approval request.',
      });
      if (denyChoice && this.host) {
        try {
          await this.mspCommand('approval/decide', {
            approvalId: approval.approvalId,
            requirementId: approval.currentRequirementId,
            choiceId: denyChoice.choiceId,
          });
        } catch {
          // Best-effort fail-closed decline.
        }
      }
      return;
    }

    // Hoist subject.command / path / target / host to top-level input fields so
    // approval-router.ts and path-scope.ts enforce never-run and product-home guards.
    const hoistedInput: Record<string, unknown> = {
      subject: approval.subject,
      ...(approval.subject.command !== undefined ? { command: approval.subject.command } : {}),
      ...(approval.subject.path !== undefined ? { path: approval.subject.path } : {}),
      ...(approval.subject.target !== undefined ? { target: approval.subject.target } : {}),
      ...(approval.subject.host !== undefined ? { host: approval.subject.host } : {}),
      ...(approval.rawArgs !== undefined ? { rawArgs: approval.rawArgs } : {}),
    };

    const request: HostedHarnessApprovalRequest = {
      requestId: approval.approvalId,
      sessionId: this.id,
      harnessId: this.harnessId,
      kind: mapMuseApprovalKind(approval.subject),
      toolName: approval.toolName ?? approval.subject.kind,
      summary: approval.subject.command
        ?? approval.subject.path
        ?? approval.subject.host
        ?? approval.subject.target
        ?? approval.toolName
        ?? 'Muse requests permission',
      input: hoistedInput,
      cwd: this.options.cwd,
    };

    // Abort any prior in-flight approval entry for the same approvalId (e.g. approval/updated).
    const prior = this.pendingApprovals.get(approval.approvalId);
    if (prior) {
      this.pendingApprovals.delete(approval.approvalId);
      prior.controller.abort();
    }

    const controller = new AbortController();
    const entry = {
      request,
      controller,
      turnId: approval.turnId ?? activeTurnAtRequest.turnId,
    };
    this.pendingApprovals.set(approval.approvalId, entry);
    this.syncPendingApprovalState();

    this.emit({
      type: 'approval.requested',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      request,
    });

    let decision: HostedHarnessApprovalDecision;
    try {
      if (!this.isLive() || controller.signal.aborted || this.activeTurn !== activeTurnAtRequest) {
        decision = { approved: false, reason: 'Turn ended or session stopped before approval completed.' };
      } else if (this.options.approvalHandler) {
        decision = await this.options.approvalHandler(request, controller.signal);
      } else {
        decision = { approved: false, reason: 'No approval handler registered.' };
      }
      if (!this.isLive() || controller.signal.aborted || this.activeTurn !== activeTurnAtRequest) {
        decision = { approved: false, reason: 'Approval aborted or turn ended.' };
      }
    } catch (error) {
      decision = { approved: false, reason: summarizeError(error) };
    } finally {
      if (this.pendingApprovals.get(approval.approvalId) === entry) {
        this.pendingApprovals.delete(approval.approvalId);
      }
      this.syncPendingApprovalState();
    }

    this.emit({
      type: 'approval.resolved',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      requestId: approval.approvalId,
      decision,
    });

    if (!this.isLive() || !this.host || controller.signal.aborted || this.activeTurn !== activeTurnAtRequest) {
      return;
    }
    const choice = selectMuseApprovalChoice(approval.availableChoices, decision);
    if (!choice) return;

    try {
      await this.mspCommand('approval/decide', {
        approvalId: approval.approvalId,
        requirementId: approval.currentRequirementId,
        choiceId: choice.choiceId,
      });
    } catch {
      // Muse may have settled or cancelled the approval before our response arrived.
    }
  }

  private failSession(stage: HostedHarnessErrorStage, message: string): void {
    if (this.stopped || this.state === 'failed') return;
    this.state = 'failed';
    this.completedAt = this.now();
    this.lastError = { stage, message };
    this.setProgress(message);

    this.abortAllPendingApprovals();

    const turn = this.activeTurn;
    this.activeTurn = null;
    if (turn && !turn.settled) {
      turn.settled = true;
      turn.reject(new Error(message));
    }

    this.emit({
      type: 'session.error',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      stage,
      message,
    });

    const host = this.host;
    this.host = null;
    if (host) {
      void host.close().catch(() => {});
    }
  }

  async prompt(text: string): Promise<HostedHarnessTurnResult> {
    if (!this.isLive() || !this.host) {
      throw new Error(`Muse session "${this.id}" is not running (state: ${this.state}).`);
    }
    if (this.state === 'starting') {
      throw new Error('Muse session is still initializing.');
    }
    if (this.activeTurn) {
      throw new Error('Muse session already has an active turn.');
    }
    if (this.turnCount >= this.maxTurns) {
      throw new Error(`Muse session reached maxTurns limit (${this.maxTurns}).`);
    }

    const trimmed = text.trim();
    if (!trimmed) {
      throw new Error('Muse prompt must not be empty.');
    }

    this.turnCount += 1;
    const turnId = this.host.connection.mintCommandId();
    this.state = 'running';
    this.setProgress('Running Muse turn');

    const inputParts: { readonly type: 'text'; readonly text: string }[] = [];
    if (!this.sentInitialContext) {
      this.sentInitialContext = true;
      const appendContext = buildConciseHarnessAppendPrompt({
        cwd: this.canonicalCwd,
        mcpServerNames: this.options.mcpServers ? Object.keys(this.options.mcpServers) : undefined,
        extraAppend: this.options.systemPromptAppend,
      });
      if (appendContext) {
        inputParts.push({ type: 'text', text: appendContext });
      }
    }
    inputParts.push({ type: 'text', text: trimmed });

    const effort = normalizeMuseReasoningEffort(this.options.effort);

    let resolveTurn!: (result: HostedHarnessTurnResult) => void;
    let rejectTurn!: (error: Error) => void;
    const turnPromise = new Promise<HostedHarnessTurnResult>((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });
    // Prevent unhandled rejection if failSession()/stop()/turn/completed settles
    // turnPromise while `await this.mspCommand('turn/start', ...)` is still pending.
    void turnPromise.catch(() => {});

    const turn: ActiveMuseTurn = {
      turnId,
      items: new Map(),
      outputChunks: [],
      resolve: resolveTurn,
      reject: rejectTurn,
      settled: false,
    };
    this.activeTurn = turn;

    this.emit({
      type: 'turn.started',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      turnId,
      prompt: trimmed,
    });

    try {
      const ack = await this.mspCommand(
        'turn/start',
        {
          input: inputParts,
          displayText: trimmed,
          workspaceRoots: [this.workspaceRoot],
          ifBusy: 'queue',
          ...(effort !== undefined ? { reasoningEffort: effort } : {}),
        },
        turnId,
      );
      const admittedTurnId = typeof ack['turnId'] === 'string' ? ack['turnId'] : '';
      if (admittedTurnId && admittedTurnId !== turnId) {
        const mismatchMsg = 'Muse admitted turn under an unexpected turnId.';
        this.failSession('turn', mismatchMsg);
        throw new Error(mismatchMsg);
      }
    } catch (error) {
      const detail = summarizeError(error);
      if (!turn.settled) {
        turn.settled = true;
        this.activeTurn = null;
        this.abortAllPendingApprovals();
        if (this.state === 'running' || this.state === 'awaiting-approval') {
          this.state = 'idle';
        }
        if (isMuseUsageLimitFailure(detail) || isRateLimitOrQuotaError(detail)) {
          this.emit({
            type: 'rate.limited',
            sessionId: this.id,
            harnessId: this.harnessId,
            at: this.now(),
            message: detail,
          });
        }
        this.emit({
          type: 'session.error',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          stage: 'turn',
          message: detail,
        });
      }
      throw error;
    }

    return turnPromise;
  }

  steer(text: string): { readonly queued: true } | { readonly queued: false; readonly reason: string } {
    const trimmed = text.trim();
    if (!trimmed) {
      return { queued: false, reason: 'Steering message must not be empty.' };
    }
    if (!this.isLive() || !this.host) {
      return { queued: false, reason: `Muse session is not active (state: ${this.state}).` };
    }
    if (this.state === 'starting') {
      return { queued: false, reason: 'Muse session is still initializing.' };
    }
    const turn = this.activeTurn;
    if (turn) {
      void this.mspCommand('turn/steer', {
        expectedTurnId: turn.turnId,
        input: [{ type: 'text', text: trimmed }],
      }).catch(() => {
        // Turn may have settled concurrently while steering was in flight.
      });
      return { queued: true };
    }
    if (this.turnCount >= this.maxTurns) {
      return { queued: false, reason: `Muse session reached maxTurns limit (${this.maxTurns}).` };
    }
    void this.prompt(trimmed).catch(() => {
      // Background prompt errors are surfaced via session.error events.
    });
    return { queued: true };
  }

  async setModel(model: string): Promise<void> {
    if (!this.isLive() || this.state === 'starting' || !this.host) {
      throw new Error(`Muse session "${this.id}" is not active.`);
    }
    assertProviderCompatibleWithHarness('muse', undefined, model);
    const slug = normalizeMuseModelSlug(model);
    if (!slug) {
      throw new Error(`Invalid Muse model "${model}".`);
    }
    await this.mspCommand('session/setModel', {
      model: { modelId: slug, providerId: 'meta' },
    });
    this.currentModel = slug;
  }

  async interrupt(): Promise<boolean> {
    const turn = this.activeTurn;
    if (!turn || !this.host || !this.isLive()) return false;
    this.abortAllPendingApprovals();
    try {
      await this.mspCommand('turn/interrupt', { turnId: turn.turnId });
      return true;
    } catch {
      return false;
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.state = 'stopped';
    this.completedAt = this.now();

    this.abortAllPendingApprovals();

    const turn = this.activeTurn;
    this.activeTurn = null;
    if (turn && !turn.settled) {
      turn.settled = true;
      turn.reject(new Error('Muse session stopped.'));
    }

    const host = this.host;
    this.host = null;
    if (host) {
      await host.close().catch(() => {});
    }

    this.emit({
      type: 'session.stopped',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      reason: 'stopped',
    });
  }
}
