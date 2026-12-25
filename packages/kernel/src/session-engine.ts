import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import {
  acpModel,
  APPROVAL_SCOPES,
  boundToolOutput,
  describeToolOutput,
  endRunsInCopy,
  MAX_SESSION_NOTE_CHARS,
  modelSettingKey,
  movePartsForCleaning,
  permissionModeToAutonomyLevel,
  type ApprovalAnswer,
  type ApprovalDetailKind,
  type ApprovalQuestion,
  type ApprovalRecord,
  type ApprovalScope,
  type AttachmentRecord,
  type AutonomyLevel,
  type CheckpointRecord,
  type DriverId,
  type FleetNodeRecord,
  type MessageRecord,
  type PermissionMode,
  type ProjectRecord,
  type QueuedMessageRecord,
  type RiskClass,
  type SessionNote,
  type SessionRecord,
  type ToolActivitySummary,
  type ToolOutput,
  type TurnUsage,
  unrefTimer,
  answerProblem,
} from '@goodvibes/contracts';
import {
  checkOwnerApproval,
  extractCommandCandidatesFromRawInput,
  extractOutgoingTaintSpecForTool,
  extractRawInputPaths,
  grantOwnerApproval,
  hasMalformedRawInputCommands,
  isSafeRememberedCommandPrefix,
  PolicyGate,
  resolveAutonomousAction,
  SHELL_METACHAR_RE,
  type AutonomyResolutionOptions,
  type OwnerApproval,
  type TurnInputParty,
} from '@goodvibes/policy';
import { redactLocalText, redactTextPreservingLines, StreamingSecretScrubber } from '@goodvibes/redaction';
import {
  assertNotGoodVibesProductHome,
  FORBIDDEN_SYSTEM_PREFIXES,
  FORBIDDEN_SYSTEM_ROOTS,
  resolvePathThroughSymlinks,
} from '@goodvibes/sandbox';
import { readTurnContinuation, type EventSink, type OutboxReplayClass, type OutboxRow, type TurnContinuation } from './event-sink.ts';
import { cleanMessageParts } from './transcript-projection.ts';

/**
 * Clean module-load AsyncLocalStorage snapshot used to detach global outbox draining
 * (`drainOutbox` -> `runEffectRow`) from whatever caller ALS context triggered `sendMessage`
 * (e.g. a workflow step's `workflowCallStack` or an HTTP/WS request's `requestPrincipalStorage`).
 */
const runDetachedFromAsyncContext = AsyncLocalStorage.snapshot();

const UNSAFE_REMEMBERED_PATH_CHARS_RE = /[*?\[$`\0\r\n]/;

function escapesRelativePath(rel: string): boolean {
  return rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel);
}

function normalizeDirPath(p: string): string {
  return p.length > 1 ? p.replace(/[\\/]+$/, '') : p;
}

const MAX_CARD_DETAIL_CHARS = 100_000;

/** A card keeps the start of a very long detail and says that the rest was cut. */
function cutCardDetail(detail: string): string {
  if (detail.length <= MAX_CARD_DETAIL_CHARS) return detail;
  return `${detail.slice(0, MAX_CARD_DETAIL_CHARS)}\n[cut: ${detail.length - MAX_CARD_DETAIL_CHARS} more characters]`;
}

/**
 * The answers as the program gets them: only choices the question offers, one unless it takes
 * several, and typed text where it is allowed. A required question without either fails.
 */
function answeredQuestions(
  questions: readonly ApprovalQuestion[],
  answers: readonly ApprovalAnswer[],
): ApprovalAnswer[] {
  return questions.map((question, index) => {
    const answer = answers[index];
    const chosen = [...new Set(answer?.options ?? [])].filter((option) => option < question.options.length);
    const options = question.multiSelect ? chosen : chosen.slice(0, 1);
    const typed = question.allowText || question.options.length === 0 ? answer?.text?.trim() : undefined;
    const taken = { options, ...(typed ? { text: typed } : {}) };
    const problem = answerProblem(question, taken);
    if (problem) throw new Error(problem);
    return taken;
  });
}

/**
 * The answers that take effect for a card GoodVibes judges. A lasting answer needs a rule that
 * stays inside what was asked: actions that reach GoodVibes itself or carry text read outside are
 * never remembered, nor are network and admin tools; a command needs one safe command prefix, and
 * a write one path inside the workspace.
 */
function allowedApprovalScopes(pending: PendingApprovalFields): ApprovalScope[] {
  const risk: string = pending.riskClass;
  if (pending.reachesProduct || pending.hasTaintFindings || risk === 'network' || risk === 'admin') {
    return ['once'];
  }
  if (
    (risk === 'exec' || pending.hasCommands)
    && (pending.hasRawCommandUnverifiable || !pending.commandPrefix || !isSafeRememberedCommandPrefix(pending.commandPrefix))
  ) {
    return ['once'];
  }
  if (
    (risk === 'write' || risk === 'delete')
    && !normalizeRememberedPathPrefix(pending.pathPrefix, pending.workspaceRoot)
  ) {
    return ['once'];
  }
  return [...APPROVAL_SCOPES];
}

/**
 * Resolve a candidate remembered `pathPrefix` to a canonical, workspace-contained absolute path.
 * Refuses overbroad or uncontained prefixes (`/`, `$HOME` or its ancestors, system roots/prefixes,
 * GoodVibes product homes, the workspace root itself such as `.`, paths escaping `workspaceRoot`,
 * and glob/expansion patterns) by returning `undefined` so `resolveApproval` clamps to `'once'`.
 */
function normalizeRememberedPathPrefix(rawPath: string | undefined, workspaceRoot: string): string | undefined {
  const trimmed = rawPath?.trim() ?? '';
  const trimmedWorkspace = workspaceRoot.trim();
  if (!trimmed || !trimmedWorkspace || UNSAFE_REMEMBERED_PATH_CHARS_RE.test(trimmed)) {
    return undefined;
  }

  let expanded = trimmed;
  if (expanded === '~' || expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    const home = homedir();
    if (!home) return undefined;
    expanded = expanded === '~' ? home : join(home, expanded.slice(2));
  }

  let realWorkspaceRoot: string;
  let lexicalWorkspaceRoot: string;
  try {
    lexicalWorkspaceRoot = normalizeDirPath(resolve(trimmedWorkspace));
    realWorkspaceRoot = normalizeDirPath(resolvePathThroughSymlinks(trimmedWorkspace));
  } catch {
    return undefined;
  }

  const rawFull = isAbsolute(expanded)
    ? expanded
    : (realWorkspaceRoot.endsWith('/') ? `${realWorkspaceRoot}${expanded}` : `${realWorkspaceRoot}/${expanded}`);
  const lexicalFull = normalizeDirPath(isAbsolute(expanded) ? resolve(expanded) : resolve(realWorkspaceRoot, expanded));

  let realTarget: string;
  try {
    realTarget = normalizeDirPath(resolvePathThroughSymlinks(rawFull));
  } catch {
    return undefined;
  }

  // Also check lexical-workspace-root traversal when workspaceRoot itself traverses a symlink.
  let realLexTarget = realTarget;
  if (!isAbsolute(expanded) && lexicalWorkspaceRoot !== realWorkspaceRoot) {
    const rawLexFull = lexicalWorkspaceRoot.endsWith('/')
      ? `${lexicalWorkspaceRoot}${expanded}`
      : `${lexicalWorkspaceRoot}/${expanded}`;
    try {
      realLexTarget = normalizeDirPath(resolvePathThroughSymlinks(rawLexFull));
    } catch {
      return undefined;
    }
  }

  const homeRaw = homedir();
  const homeCandidates: string[] = [];
  if (homeRaw) {
    homeCandidates.push(normalizeDirPath(resolve(homeRaw)));
    try {
      homeCandidates.push(normalizeDirPath(resolvePathThroughSymlinks(homeRaw)));
    } catch {
      // ignore
    }
  }

  for (const candidate of new Set([lexicalFull, realTarget, realLexTarget])) {
    if (
      candidate === '/'
      || FORBIDDEN_SYSTEM_ROOTS.has(candidate)
      || FORBIDDEN_SYSTEM_PREFIXES.some((prefix) => candidate.startsWith(prefix))
    ) {
      return undefined;
    }
    for (const homePath of homeCandidates) {
      if (candidate === homePath || !escapesRelativePath(relative(candidate, homePath))) {
        return undefined;
      }
    }
    try {
      assertNotGoodVibesProductHome(candidate, 'remembered approval pathPrefix');
    } catch {
      return undefined;
    }
  }

  // Must sit STRICTLY inside `realWorkspaceRoot` (never workspace root `.` itself, never outside workspace).
  for (const candidate of [realTarget, realLexTarget]) {
    const rel = relative(realWorkspaceRoot, candidate);
    if (!rel || escapesRelativePath(rel)) {
      return undefined;
    }
  }
  const lexRelReal = relative(realWorkspaceRoot, lexicalFull);
  const lexRelLex = relative(lexicalWorkspaceRoot, lexicalFull);
  if (
    (!lexRelReal || escapesRelativePath(lexRelReal))
    && (!lexRelLex || escapesRelativePath(lexRelLex))
  ) {
    return undefined;
  }

  return realTarget;
}

export interface TurnExecutionContext {
  readonly session: SessionRecord;
  readonly turnId: string;
  readonly userMessageId: string;
  readonly assistantMessageId: string;
  readonly prompt: string;
  readonly attachments?: readonly AttachmentRecord[] | undefined;
  /** True ONLY when initiated directly by a fresh owner prompt on an idle session (not pre-queued or delegated). */
  readonly explicitOwnerTurn: boolean;
  /** Set when GoodVibes itself asks to go on with work that was cut off. */
  readonly continuation?: TurnContinuation | undefined;
  readonly signal: AbortSignal;
}

export interface PreHookOutcome {
  readonly allow: boolean;
  readonly decision?: 'allow' | 'ask' | 'deny' | undefined;
  readonly reason?: string | undefined;
  readonly updatedInput?: Readonly<Record<string, unknown>> | undefined;
  readonly additionalContext?: string | undefined;
}

export interface PostHookOutcome {
  readonly additionalContext?: string | undefined;
}

export interface SessionLifecycleHooks {
  readonly onPreTurn?: ((ctx: { readonly sessionId: string; readonly turnId: string; readonly prompt: string; readonly cwd: string }) => Promise<PreHookOutcome> | PreHookOutcome) | undefined;
  readonly onPostTurn?: ((ctx: { readonly sessionId: string; readonly turnId: string; readonly status: 'completed' | 'cancelled' | 'failed'; readonly content: string }) => Promise<void> | void) | undefined;
  readonly onPreTool?: ((ctx: { readonly sessionId: string; readonly turnId: string; readonly toolName: string; readonly riskClass?: RiskClass | undefined; readonly summary: string; readonly workspaceRoot: string; readonly rawInput?: Readonly<Record<string, unknown>> | undefined }) => Promise<PreHookOutcome> | PreHookOutcome) | undefined;
  readonly onPostTool?: ((ctx: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly callId: string;
    readonly toolName: string;
    readonly riskClass?: RiskClass | undefined;
    readonly status: 'done' | 'error' | 'cancelled';
    readonly detail?: string;
    readonly error?: string;
    readonly callDetail?: string;
    readonly rawCommand?: string;
    readonly toolCwd?: string;
    readonly startedAt?: number;
  }) => Promise<PostHookOutcome | void> | PostHookOutcome | void) | undefined;
}

export type TurnExecutor = (ctx: TurnExecutionContext) => Promise<void>;

export type OutboxEffectHandler = (row: OutboxRow) => Promise<void> | void;

export interface OutboxHandlerOptions {
  readonly replayClass?: OutboxReplayClass | undefined;
}

export interface EnqueueOutboxEffectOptions {
  readonly sessionId?: string | undefined;
  readonly replayClass?: OutboxReplayClass | undefined;
  readonly maxAttempts?: number | undefined;
  readonly eventSeq?: number | undefined;
}

export interface SessionEngineOptions {
  readonly isSessionPaused?: ((sessionId: string) => boolean) | undefined;
  readonly isSessionTerminated?: ((sessionId: string) => boolean) | undefined;
  /**
   * Hold outbox draining during startup until `startOutboxDrain()` is called (default `false`).
   * Prevents pending turns and custom outbox effects from executing before hooks, opt-in modules,
   * plugins, and MCP servers finish initializing.
   */
  readonly deferOutboxDrain?: boolean | undefined;
  /**
   * When `true`, skip claiming or dead-lettering pending outbox rows whose `kind` currently has no
   * registered handler (defaults to `options?.deferOutboxDrain ?? false`). Prevents disabled opt-in
   * modules' queued effects from burning retry attempts into the dead-letter queue.
   */
  readonly skipUnregisteredOutboxKinds?: boolean | undefined;
}

/** An output can hold only some lines of a secret that has several, so each line of it that is no plain wording counts too. */
const withSecretLines = (secrets: readonly string[]): readonly string[] => secrets.flatMap((secret) => (
  secret.includes('\n')
    ? [secret, ...secret.split('\n').map((line) => line.trim()).filter((line) => line.length >= 16 && !/\s/.test(line))]
    : [secret]
));

/** A full line of a private key's text, and one that can be its last. */
const KEY_LINE_RE = /^[A-Za-z0-9+/]{60,76}={0,2}$/;
const KEY_LAST_LINE_RE = /^[A-Za-z0-9+/]{1,76}={0,2}$/;
const KEY_HEADER_RE = /^(?:Proc-Type|DEK-Info|Version|Comment):/;
const KEY_EDGE_RE =/-----(BEGIN|END) [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
const KEY_MARK = '[REDACTED_PRIVATE_KEY]';

/**
 * Take the secrets out of one hunk's lines. Their marks are set aside so a secret spread over them is still found.
 * `isInKey` says that a private key began in an earlier hunk of the file and was not seen to end.
 */
function redactHunk(lines: readonly string[], secrets: readonly string[], isInKey: boolean): { readonly lines: string[]; readonly isInKey: boolean } {
  const texts = lines.map((line) => line.slice(1));
  const edges = [...texts.join('\n').matchAll(KEY_EDGE_RE)];
  // The middle of a private key has neither its first nor its last line to tell it by.
  const filled = texts.map((text) => text.trim()).filter(Boolean);
  const isKeyText = (from: readonly string[]): boolean =>
    from.length > 0 && from.every((text, i) => (i > 0 && i === from.length - 1 ? KEY_LAST_LINE_RE : KEY_LINE_RE).test(text));
  if (isKeyText(filled)) return { lines: lines.map((line) => line.slice(0, 1) + KEY_MARK), isInKey };
  // A key that goes on from an earlier hunk reaches as far as the lines still look like one.
  const isKeyPart = (text: string): boolean => text === '' || KEY_LAST_LINE_RE.test(text) || KEY_HEADER_RE.test(text);
  let carried = 0;
  if (isInKey) while (carried < texts.length && isKeyPart(texts[carried]!.trim())) carried += 1;
  const clean = redactTextPreservingLines(texts.map((text, i) => (i < carried ? KEY_MARK : text)).join('\n'), secrets).split('\n');
  return {
    lines: lines.map((line, i) => line.slice(0, 1) + (clean[i] ?? '')),
    isInKey: edges.length > 0 ? edges.at(-1)![1] === 'BEGIN' : isInKey && carried === texts.length,
  };
}

/** Take secrets out of a tool's output, line for line. */
function redactToolOutput(output: ToolOutput, secretValues: readonly string[] | undefined): ToolOutput {
  const secrets = withSecretLines(secretValues ?? []);
  if (output.kind !== 'diff') return { ...output, text: redactTextPreservingLines(output.text, secrets) };
  const out: string[] = [];
  let hunk: string[] = [];
  let isInKey = false;
  const endHunk = (): void => {
    if (hunk.length === 0) return;
    const clean = redactHunk(hunk, secrets, isInKey);
    out.push(...clean.lines);
    isInKey = clean.isInKey;
    hunk = [];
  };
  for (const line of output.text.split('\n')) {
    if (line.startsWith('@@ ') || line.startsWith('+++ b/')) {
      endHunk();
      if (line.startsWith('+++ b/')) isInKey = false;
      out.push(redactLocalText(line, secrets));
    } else {
      hunk.push(line);
    }
  }
  endHunk();
  return { ...output, text: out.join('\n') };
}

/** What takes the secrets out of a reply while it is written. */
interface StreamScrubbers {
  readonly sessionId: string;
  readonly turnId: string;
  readonly assistantMessageId: string;
  readonly content: StreamingSecretScrubber;
  readonly thinking: StreamingSecretScrubber;
}

/** A request an external program makes of the user. */
export interface AskOwnerInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly toolName: string;
  readonly riskClass: RiskClass;
  readonly summary: string;
  readonly detail?: string | undefined;
  readonly detailKind?: ApprovalDetailKind | undefined;
  readonly folder?: string | undefined;
  readonly reason?: string | undefined;
  readonly askedBy: string;
  readonly scopes: readonly ApprovalScope[];
  readonly questions?: readonly ApprovalQuestion[] | undefined;
  readonly outlivesTurn?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface AskOwnerResult {
  readonly allowed: boolean;
  readonly scope: ApprovalScope;
  readonly reason?: string | undefined;
  readonly answers?: readonly ApprovalAnswer[] | undefined;
}

/** What the answer to a card hands back to whoever waits for it. */
interface OwnerOutcome {
  readonly approved: boolean;
  readonly scope: ApprovalScope;
  readonly ownerApproval?: OwnerApproval | undefined;
  readonly allowNetworkOnce?: boolean | undefined;
  readonly answers?: readonly ApprovalAnswer[] | undefined;
}

/** What answering an open card needs to know about it. */
interface PendingApprovalFields {
  readonly sessionId: string;
  readonly turnId: string;
  readonly toolName: string;
  readonly riskClass: RiskClass;
  readonly workspaceRoot: string;
  readonly commandPrefix?: string | undefined;
  readonly pathPrefix?: string | undefined;
  readonly hasCommands: boolean;
  readonly hasRawCommandUnverifiable: boolean;
  readonly reachesProduct: boolean;
  readonly decisionId?: string | undefined;
  readonly hasTaintFindings?: boolean | undefined;
  readonly outgoingFields?: Readonly<Record<string, string>> | undefined;
  /** An external program's request: the answer goes back as given and no rule is made of it. */
  readonly external?: boolean | undefined;
  readonly scopes?: readonly ApprovalScope[] | undefined;
  /** The program still waits after its reply: the card stays when the turn completes. */
  readonly outlivesTurn?: boolean | undefined;
}

interface PendingApproval extends PendingApprovalFields {
  readonly resolve: (outcome: OwnerOutcome) => void;
  readonly detachAbort: () => void;
}

/** The title of a session nobody has named. */
export const UNNAMED_SESSION = 'New chat';

export class SessionEngine {
  readonly sink: EventSink;
  readonly policy: PolicyGate;
  private readonly activeAbortControllers = new Map<string, { readonly turnId: string; readonly controller: AbortController }>();
  private readonly stops = new Map<string, number>();
  private readonly activeStreamScrubbers = new Map<string, StreamScrubbers>();
  private readonly outboxHandlers = new Map<
    string,
    {
      readonly handler: OutboxEffectHandler;
      readonly replayClass: OutboxReplayClass;
    }
  >();
  private readonly activeToolMeta = new Map<
    string,
    {
      readonly toolName: string;
      readonly riskClass?: RiskClass | undefined;
      readonly callDetail?: string | undefined;
      readonly rawCommand?: string | undefined;
      readonly toolCwd?: string | undefined;
      readonly startedAt: number;
    }
  >();
  private readonly turnsWithExecutedTools = new Set<string>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private turnExecutor?: TurnExecutor | undefined;
  private lifecycleHooks?: SessionLifecycleHooks | undefined;
  private isSessionPaused?: ((sessionId: string) => boolean) | undefined;
  private isSessionTerminated?: ((sessionId: string) => boolean) | undefined;
  private secretValuesProvider?: (() => readonly string[]) | undefined;
  private judgmentPortProvider?: (() => AutonomyResolutionOptions['port']) | undefined;
  private driftTightenedProvider?: (() => boolean) | undefined;
  private approvalTruthCallback?: ((info: {
    readonly decisionId?: string | undefined;
    readonly approved: boolean;
    readonly toolName: string;
    readonly sessionId: string;
  }) => void) | undefined;
  private readonly sessionOverrides = new Map<string, {
    readonly permissionMode?: PermissionMode | undefined;
    readonly autonomyLevel?: AutonomyLevel | undefined;
    readonly reasoningEffort?: string | undefined;
    readonly systemPrompt?: string | undefined;
    readonly turnInputParty?: TurnInputParty | undefined;
    readonly acpAgentId?: string | undefined;
  }>();
  private drainingOutbox = false;
  private readonly activeEffectIds = new Set<number>();
  private readonly activeTurnEffectIds = new Map<string, number>();
  private readonly approvalWaitingEffectIds = new Set<number>();
  private readonly approvalWaitCountsByEffectId = new Map<number, number>();
  private readonly interactiveOwnerSessions = new Set<string>();
  private maxConcurrentEffects = 8;
  private outboxRetryBaseMs = 250;
  private outboxRetryMaxMs = 15_000;
  private outboxRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private bootDrainDeferred: boolean;
  private readonly skipUnregisteredOutboxKinds: boolean;
  private disposed = false;

  constructor(sink: EventSink, policy?: PolicyGate, options?: SessionEngineOptions) {
    this.sink = sink;
    this.policy = policy ?? new PolicyGate();
    this.isSessionPaused = options?.isSessionPaused;
    this.isSessionTerminated = options?.isSessionTerminated;
    this.bootDrainDeferred = options?.deferOutboxDrain === true;
    this.skipUnregisteredOutboxKinds = options?.skipUnregisteredOutboxKinds ?? this.bootDrainDeferred;
  }

  /** Dynamically wire or clear the predicate indicating whether a session is paused (e.g. via `fleet.pause`). */
  setSessionPausedPredicate(fn: ((sessionId: string) => boolean) | undefined): void {
    this.isSessionPaused = fn;
  }

  /** Dynamically wire or clear the predicate indicating whether a session is terminated (e.g. via `fleet.kill` / `fleet.interrupt` / `fleet.stop`). */
  setSessionTerminatedPredicate(fn: ((sessionId: string) => boolean) | undefined): void {
    this.isSessionTerminated = fn;
  }

  /**
   * Grant and register a single-use, payload-bound `OwnerApproval` on the engine's `PolicyGate`
   * so a subsequent tainted tool call matching `(sessionId, action, fields)` passes step 2b once.
   */
  grantOwnerApproval(input: {
    readonly action: string;
    readonly sessionId: string;
    readonly fields: Readonly<Record<string, string>>;
    readonly ttlMs?: number | undefined;
    readonly nowMs?: number | undefined;
  }): OwnerApproval {
    return this.policy.grantOwnerApproval(input);
  }

  configureOutboxWorker(options: {
    readonly maxConcurrentEffects?: number | undefined;
    readonly retryBaseMs?: number | undefined;
    readonly retryMaxMs?: number | undefined;
  }): void {
    if (options.maxConcurrentEffects !== undefined) {
      this.maxConcurrentEffects = Math.max(1, Math.min(64, Math.floor(options.maxConcurrentEffects)));
    }
    if (options.retryBaseMs !== undefined) {
      this.outboxRetryBaseMs = Math.max(0, Math.floor(options.retryBaseMs));
    }
    if (options.retryMaxMs !== undefined) {
      this.outboxRetryMaxMs = Math.max(this.outboxRetryBaseMs, Math.floor(options.retryMaxMs));
    }
  }

  getOutboxWorkerStats(): {
    readonly activeEffects: number;
    readonly runningEffects: number;
    readonly waitingApprovalEffects: number;
    readonly maxConcurrentEffects: number;
  } {
    return {
      activeEffects: this.activeEffectIds.size,
      runningEffects: this.activeRunningSlotCount(),
      waitingApprovalEffects: this.approvalWaitingEffectIds.size,
      maxConcurrentEffects: this.maxConcurrentEffects,
    };
  }

  /**
   * Mark or clear whether a session (such as an interactively invoked workflow or subagent)
   * has an interactive owner present to answer `approval.requested` prompts rather than
   * failing closed as an unattended background trigger.
   */
  setSessionInteractiveOwner(sessionId: string, interactive: boolean): void {
    if (interactive) {
      this.interactiveOwnerSessions.add(sessionId);
    } else {
      this.interactiveOwnerSessions.delete(sessionId);
    }
  }

  /** True when the session was explicitly marked as having an interactive owner present. */
  isSessionInteractiveOwner(sessionId: string): boolean {
    return this.interactiveOwnerSessions.has(sessionId);
  }

  private activeRunningSlotCount(): number {
    let running = 0;
    for (const id of this.activeEffectIds) {
      if (!this.approvalWaitingEffectIds.has(id)) running += 1;
    }
    return running;
  }

  private releaseConcurrencySlotForApprovalWait(sessionId: string, turnId: string): number | undefined {
    const effectId = this.activeTurnEffectIds.get(SessionEngine.turnKey(sessionId, turnId));
    if (effectId === undefined || !this.activeEffectIds.has(effectId)) return undefined;
    const prev = this.approvalWaitCountsByEffectId.get(effectId) ?? 0;
    this.approvalWaitCountsByEffectId.set(effectId, prev + 1);
    if (prev === 0) {
      this.approvalWaitingEffectIds.add(effectId);
      if (!this.disposed && !this.sink.isClosed()) {
        void this.drainOutbox();
      }
    }
    return effectId;
  }

  private restoreConcurrencySlotAfterApprovalWait(effectId: number | undefined): void {
    if (effectId === undefined) return;
    const prev = this.approvalWaitCountsByEffectId.get(effectId) ?? 0;
    if (prev <= 1) {
      this.approvalWaitCountsByEffectId.delete(effectId);
      this.approvalWaitingEffectIds.delete(effectId);
    } else {
      this.approvalWaitCountsByEffectId.set(effectId, prev - 1);
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.outboxRetryTimer) {
      clearTimeout(this.outboxRetryTimer);
      this.outboxRetryTimer = null;
    }
    for (const pending of this.pendingApprovals.values()) {
      pending.detachAbort();
      try { pending.resolve({ approved: false, scope: 'once' }); } catch { /* ignore */ }
    }
    this.pendingApprovals.clear();
    for (const entry of this.activeAbortControllers.values()) {
      try { entry.controller.abort(); } catch { /* ignore */ }
    }
    this.activeAbortControllers.clear();
    this.activeTurnEffectIds.clear();
    this.approvalWaitingEffectIds.clear();
    this.approvalWaitCountsByEffectId.clear();
    this.interactiveOwnerSessions.clear();
    this.activeStreamScrubbers.clear();
    this.activeToolMeta.clear();
    this.turnsWithExecutedTools.clear();
  }

  setTurnExecutor(executor: TurnExecutor): void {
    this.turnExecutor = executor;
  }

  setLifecycleHooks(hooks: SessionLifecycleHooks | undefined): void {
    this.lifecycleHooks = hooks;
  }

  setSecretValuesProvider(provider: (() => readonly string[]) | undefined): void {
    this.secretValuesProvider = provider;
  }

  setJudgmentPortProvider(provider: (() => AutonomyResolutionOptions['port']) | undefined): void {
    this.judgmentPortProvider = provider;
  }

  setDriftTightenedProvider(provider: (() => boolean) | undefined): void {
    this.driftTightenedProvider = provider;
  }

  setApprovalTruthCallback(
    cb: ((info: {
      readonly decisionId?: string | undefined;
      readonly approved: boolean;
      readonly toolName: string;
      readonly sessionId: string;
    }) => void) | undefined,
  ): void {
    this.approvalTruthCallback = cb;
  }

  setSessionOverrides(
    sessionId: string,
    overrides: {
      readonly permissionMode?: PermissionMode | undefined;
      readonly autonomyLevel?: AutonomyLevel | undefined;
      readonly reasoningEffort?: string | undefined;
      readonly systemPrompt?: string | undefined;
      readonly turnInputParty?: TurnInputParty | undefined;
      readonly acpAgentId?: string | undefined;
    } | undefined,
  ): void {
    const key = `session.overrides.${sessionId}`;
    const existing = this.getSessionOverrides(sessionId);
    if (!overrides) {
      // Monotonic party pin: once a session is marked as 'other', never drop that pin on clear.
      if (existing?.turnInputParty?.party === 'other') {
        const pinned = { turnInputParty: existing.turnInputParty };
        this.sessionOverrides.set(sessionId, pinned);
        this.sink.setSetting(key, pinned);
      } else {
        this.sessionOverrides.delete(sessionId);
        this.sink.deleteSetting(key);
      }
      return;
    }
    const effectiveParty: TurnInputParty | undefined =
      existing?.turnInputParty?.party === 'other'
        ? existing.turnInputParty
        : overrides.turnInputParty ?? existing?.turnInputParty;
    const merged = {
      ...overrides,
      ...(effectiveParty ? { turnInputParty: effectiveParty } : {}),
    };
    this.sessionOverrides.set(sessionId, merged);
    this.sink.setSetting(key, merged);
  }

  getSessionOverrides(sessionId: string): {
    readonly permissionMode?: PermissionMode | undefined;
    readonly autonomyLevel?: AutonomyLevel | undefined;
    readonly reasoningEffort?: string | undefined;
    readonly systemPrompt?: string | undefined;
    readonly turnInputParty?: TurnInputParty | undefined;
    readonly acpAgentId?: string | undefined;
  } | undefined {
    const cached = this.sessionOverrides.get(sessionId);
    if (cached) return cached;
    const stored = this.sink.getSetting<{
      readonly permissionMode?: PermissionMode | undefined;
      readonly autonomyLevel?: AutonomyLevel | undefined;
      readonly reasoningEffort?: string | undefined;
      readonly systemPrompt?: string | undefined;
      readonly turnInputParty?: TurnInputParty | undefined;
      readonly acpAgentId?: string | undefined;
    } | null>(`session.overrides.${sessionId}`, null);
    if (stored) {
      this.sessionOverrides.set(sessionId, stored);
      return stored;
    }
    return undefined;
  }

  // -------------------------------------------------------------------------
  // Projects & Settings
  // -------------------------------------------------------------------------

  upsertProject(input: { readonly id?: string; readonly name: string; readonly path: string; readonly defaultBranch?: string }): ProjectRecord {
    const existing = this.sink.listProjects().find((p) => p.path === input.path || (input.id && p.id === input.id));
    const now = Date.now();
    const project: ProjectRecord = {
      id: existing?.id ?? input.id ?? randomUUID(),
      name: input.name,
      path: input.path,
      ...(input.defaultBranch ? { defaultBranch: input.defaultBranch } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.sink.commit([{ event: { type: 'project.upserted', project } }]);
    return project;
  }

  getAutonomyLevel(): AutonomyLevel {
    return this.sink.getAutonomyLevel();
  }

  /** The level one session runs at: its own, else the global one, within the managed policy. */
  effectiveAutonomyLevel(sessionId: string): AutonomyLevel {
    const overrides = this.getSessionOverrides(sessionId);
    return this.policy.clampAutonomyLevel(
      overrides?.autonomyLevel
        ?? (overrides?.permissionMode ? permissionModeToAutonomyLevel(overrides.permissionMode) : this.sink.getAutonomyLevel()),
    );
  }

  private emitSettingsUpdated(): void {
    this.sink.commit([{
      event: {
        type: 'settings.updated',
        permissionMode: this.sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
        autonomyLevel: this.getAutonomyLevel(),
        defaultDriver: this.sink.getSetting<DriverId>('drivers.default', 'native'),
        providerDrivers: this.sink.getSetting<Record<string, DriverId>>('drivers.providers', {}),
      },
    }]);
  }

  setPermissionMode(mode: PermissionMode, autonomyLevel?: AutonomyLevel): PermissionMode {
    this.sink.setSetting('permissions.mode', mode);
    this.sink.setSetting('autonomy.level', autonomyLevel ?? permissionModeToAutonomyLevel(mode));
    this.emitSettingsUpdated();
    return mode;
  }

  setDefaultDriver(driverId: DriverId): DriverId {
    this.sink.setSetting('drivers.default', driverId);
    this.emitSettingsUpdated();
    return driverId;
  }

  /** Keeps the model for `model.default`, or for a program under its own key; `null` and `auto` keep none. */
  setDefaultModel(model: string | null, key = 'model.default'): string | null {
    const cleaned = typeof model === 'string' ? model.trim() : '';
    if (!cleaned || cleaned.toLowerCase() === 'auto') {
      this.sink.deleteSetting(key);
      this.emitSettingsUpdated();
      return null;
    }
    this.sink.setSetting(key, cleaned);
    this.emitSettingsUpdated();
    return cleaned;
  }

  /** The model last picked for a program, or the default model of GoodVibes' own agent. */
  rememberedModel(driverId: DriverId, acpAgentId?: string): string | undefined {
    const raw = this.sink.getSetting<unknown>(modelSettingKey(driverId, acpAgentId), null);
    const model = typeof raw === 'string' && raw.trim().length > 0 && raw.trim().toLowerCase() !== 'auto'
      ? raw.trim()
      : undefined;
    return driverId === 'acp' && acpAgentId ? acpModel(acpAgentId, model) : model;
  }

  setProviderDriver(provider: string, driverId: DriverId): Record<string, DriverId> {
    const raw = provider.trim().toLowerCase();
    if (!raw || raw === '__proto__' || raw === 'prototype' || raw === 'constructor' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(raw)) {
      throw new Error(`Invalid provider key "${provider}"`);
    }
    const canonical = raw === 'openai-codex' ? 'openai' : raw;
    if (
      (driverId === 'claude-code' && canonical !== 'anthropic')
      || (driverId === 'codex' && canonical !== 'openai')
      || (driverId === 'muse' && canonical !== 'meta')
      || (driverId === 'antigravity' && canonical !== 'google' && canonical !== 'gemini')
    ) {
      throw new Error(`Driver "${driverId}" is incompatible with provider "${canonical}"`);
    }
    const current = this.sink.getSetting<Record<string, DriverId>>('drivers.providers', {});
    const updated: Record<string, DriverId> = {};
    for (const [k, v] of Object.entries(current)) {
      if (k === '__proto__' || k === 'prototype' || k === 'constructor') continue;
      updated[k] = v;
    }
    updated[canonical] = driverId;
    this.sink.setSetting('drivers.providers', updated);
    this.emitSettingsUpdated();
    return updated;
  }

  // -------------------------------------------------------------------------
  // Sessions
  // -------------------------------------------------------------------------

  createSession(input: {
    readonly projectId: string;
    readonly parentSessionId?: string | undefined;
    readonly title?: string | undefined;
    readonly driverId?: DriverId | undefined;
    readonly model?: string | undefined;
    readonly worktreePath?: string | undefined;
    readonly branchName?: string | undefined;
    readonly acpAgentId?: string | undefined;
    /** A reply of the parent session starts it, as an agent. */
    readonly agent?: boolean | undefined;
  }): SessionRecord {
    const now = Date.now();
    const driverId = input.driverId ?? this.sink.getSetting<DriverId>('drivers.default', 'native');
    const resolvedModel = input.model?.trim() || this.rememberedModel(driverId, input.acpAgentId);
    const session: SessionRecord = {
      id: randomUUID(),
      projectId: input.projectId,
      ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
      title: input.title?.trim() || UNNAMED_SESSION,
      driverId,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
      ...(input.branchName ? { branchName: input.branchName } : {}),
      status: 'idle',
      activeTurnId: null,
      createdAt: now,
      updatedAt: now,
    };
    this.sink.commit([{ event: { type: 'session.created', session, ...(input.agent ? { agent: true } : {}) }, sessionId: session.id }]);
    return session;
  }

  updateSession(
    sessionId: string,
    patch: {
      readonly title?: string | undefined;
      readonly driverId?: DriverId | undefined;
      readonly model?: string | null | undefined;
      readonly worktreePath?: string | undefined;
      readonly branchName?: string | undefined;
    },
  ): SessionRecord {
    const existing = this.sink.getSession(sessionId);
    if (!existing) throw new Error(`Session not found: ${sessionId}`);
    if (existing.status === 'closed') throw new Error(`Session "${sessionId}" is closed`);
    const base: SessionRecord = {
      ...existing,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.driverId !== undefined ? { driverId: patch.driverId } : {}),
      ...(patch.worktreePath !== undefined ? { worktreePath: patch.worktreePath } : {}),
      ...(patch.branchName !== undefined ? { branchName: patch.branchName } : {}),
      updatedAt: Date.now(),
    };
    const updated: SessionRecord = (() => {
      if (patch.model === null) {
        const { model: _dropped, ...rest } = base;
        return rest;
      }
      if (patch.model !== undefined) {
        return { ...base, model: patch.model };
      }
      return base;
    })();
    this.sink.commit([{ event: { type: 'session.updated', session: updated }, sessionId }]);
    return updated;
  }

  deleteSession(sessionId: string): void {
    this.activeAbortControllers.get(sessionId)?.controller.abort();
    this.activeAbortControllers.delete(sessionId);
    this.stops.delete(sessionId);
    for (const [approvalId, pending] of [...this.pendingApprovals.entries()]) {
      if (pending.sessionId === sessionId) {
        this.pendingApprovals.delete(approvalId);
        pending.detachAbort();
        try { pending.resolve({ approved: false, scope: 'once' }); } catch { /* ignore */ }
      }
    }
    this.clearToolMetaForSession(sessionId);
    this.interactiveOwnerSessions.delete(sessionId);
    this.sessionOverrides.delete(sessionId);
    this.sink.deleteSetting(`session.overrides.${sessionId}`);
    this.policy.exposure.clear(sessionId);
    this.policy.taintLedger.clear(sessionId);
    this.policy.clearOwnerApprovals(sessionId);
    for (const rule of this.policy.listRules()) {
      if (rule.scope === 'session' && rule.sessionId === sessionId && rule.id) {
        this.policy.revokeRule(rule.id);
      }
    }
    this.clearStreamScrubbersForSession(sessionId);
    this.sink.flushStreamingDeltas();
    for (const m of this.sink.listStreamingMessages(sessionId)) {
      this.scrubPersistedStreamArtifacts(sessionId, m.turnId ?? '', m.id, false);
    }
    this.sink.commit([{ event: { type: 'session.deleted', sessionId }, sessionId }]);
  }

  // -------------------------------------------------------------------------
  // Sending, Queuing & Steering (Server-Owned Turn Settlement)
  // -------------------------------------------------------------------------

  sendMessage(
    sessionId: string,
    content: string,
    options?: {
      readonly explicitOwnerTurn?: boolean | undefined;
      readonly attachments?: readonly AttachmentRecord[] | undefined;
    },
  ): {
    readonly queued: boolean;
    readonly messageId: string;
    readonly turnId?: string;
  } {
    const session = this.sink.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    if (session.status === 'closed') throw new Error(`Session "${sessionId}" is closed`);
    const trimmed = content.trim();
    if (!trimmed) throw new Error('Message content cannot be empty');

    // If a turn is running, suspended, or the session is paused, atomically enqueue — visible to EVERY client immediately.
    if (session.status === 'running' || session.status === 'waiting_approval' || session.status === 'suspended' || this.isSessionPaused?.(sessionId)) {
      const existingQueue = this.sink.listQueued(sessionId);
      const item: QueuedMessageRecord = {
        id: randomUUID(),
        sessionId,
        content: trimmed,
        ...(options?.attachments && options.attachments.length > 0 ? { attachments: [...options.attachments] } : {}),
        position: existingQueue.length > 0 ? existingQueue.at(-1)!.position + 1 : 0,
        createdAt: Date.now(),
      };
      this.sink.enqueueQueuedMessage(item, options?.attachments);
      return { queued: true, messageId: item.id };
    }

    const { userMessageId, turnId } = this.startTurnInternal(
      session,
      trimmed,
      undefined,
      options?.explicitOwnerTurn ?? true,
      options?.attachments,
    );
    return { queued: false, messageId: userMessageId, turnId };
  }

  /** Starts a turn that goes on with work that was cut off; false when the session cannot take one now. */
  continueWork(sessionId: string, content: string, explicitOwnerTurn: boolean, continuation: TurnContinuation): boolean {
    const session = this.sink.getSession(sessionId);
    if (session?.status !== 'idle' || session.activeTurnId || this.isSessionPaused?.(sessionId)) return false;
    this.startTurnInternal(session, content, undefined, explicitOwnerTurn, undefined, continuation);
    return true;
  }

  steerMessage(
    sessionId: string,
    content: string,
    attachments?: readonly AttachmentRecord[] | undefined,
    options?: { readonly explicitOwnerTurn?: boolean | undefined } | undefined,
  ): { readonly messageId: string; readonly steered: boolean } {
    const session = this.sink.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    if (session.status === 'closed') throw new Error(`Session "${sessionId}" is closed`);
    const trimmed = content.trim();
    if (!trimmed) throw new Error('Steer content cannot be empty');

    if (session.status === 'idle' && !this.isSessionPaused?.(sessionId)) {
      const explicitOwnerTurn = options?.explicitOwnerTurn ?? true;
      const { userMessageId } = this.startTurnInternal(session, trimmed, undefined, explicitOwnerTurn, attachments);
      return { messageId: userMessageId, steered: false };
    }

    const item: QueuedMessageRecord = {
      id: randomUUID(),
      sessionId,
      content: trimmed,
      ...(attachments && attachments.length > 0 ? { attachments: [...attachments] } : {}),
      position: 0,
      createdAt: Date.now(),
    };
    // Event-sourced steer: queue.enqueued at position 0 shifts existing queued items atomically in EventSink
    this.sink.enqueueQueuedMessage(item, attachments);
    this.interruptTurn(sessionId);
    return { messageId: item.id, steered: true };
  }

  editQueuedMessage(sessionId: string, itemId: string, content: string): boolean {
    const session = this.sink.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    if (session.status === 'closed') throw new Error(`Session "${sessionId}" is closed`);
    const trimmed = content.trim();
    if (!trimmed) throw new Error('Queued message content cannot be empty');
    const exists = this.sink.listQueued(sessionId).some((q) => q.id === itemId);
    if (!exists) return false;
    this.sink.commit([{ event: { type: 'queue.edited', sessionId, itemId, content: trimmed }, sessionId }]);
    return true;
  }

  deleteQueuedMessage(sessionId: string, itemId: string): boolean {
    if (this.sink.getSession(sessionId)?.status === 'closed') throw new Error(`Session "${sessionId}" is closed`);
    if (!this.sink.listQueued(sessionId).some((q) => q.id === itemId)) return false;
    this.sink.commit([{ event: { type: 'queue.deleted', sessionId, itemId }, sessionId }]);
    return true;
  }

  /** Stop the running turn. */
  cancelTurn(sessionId: string): boolean {
    const stopped = this.interruptTurn(sessionId);
    if (stopped) this.stops.set(sessionId, this.stopCount(sessionId) + 1);
    return stopped;
  }

  /** How often a turn of this session was stopped: a steer given before a Stop never starts work after it. */
  stopCount(sessionId: string): number {
    return this.stops.get(sessionId) ?? 0;
  }

  private interruptTurn(sessionId: string): boolean {
    const session = this.sink.getSession(sessionId);
    if (!session || session.status === 'closed') return false;
    if (session.status === 'suspended') {
      const activeSusp = this.sink.getActiveSuspension(sessionId);
      const active = this.activeAbortControllers.get(sessionId);
      const targetTurnId = active?.turnId ?? session.activeTurnId ?? activeSusp?.turnId;
      if (active) active.controller.abort();
      this.denyPendingApprovalsForTurn(sessionId, undefined, 'Turn cancelled before approval');
      this.sink.cancelActiveSuspensions(sessionId);
      this.flushSuspendedStreamScrubbersForSession(sessionId, true);
      for (const assistant of this.sink.listStreamingMessages(sessionId)) {
        if (assistant.role !== 'assistant') continue;
        const msgTurnId = assistant.turnId ?? targetTurnId ?? sessionId;
        const streamRedacted = this.flushStreamScrubbers(sessionId, msgTurnId, assistant.id, true);
        this.scrubPersistedStreamArtifacts(sessionId, msgTurnId, assistant.id, false, streamRedacted);
        const partialContent = redactLocalText(this.sink.getMessage(assistant.id)?.content ?? assistant.content, this.secretValuesProvider?.());
        this.sink.commit([{ event: { type: 'turn.cancelled', sessionId, turnId: msgTurnId, assistantMessageId: assistant.id, partialContent }, sessionId }]);
      }
      const fleetUpdate = this.buildSessionFleetUpsertEvent(sessionId, 'idle', false);
      this.sink.commit([fleetUpdate.entry]);
      if (!fleetUpdate.isTerminated) this.drainNextQueuedTurn(sessionId);
      return true;
    }
    if (!session.activeTurnId) return false;
    const active = this.activeAbortControllers.get(sessionId);
    if (active) { active.controller.abort(); this.denyPendingApprovalsForTurn(sessionId, active.turnId, 'Turn cancelled before approval'); return true; }
    // If no live controller exists (e.g. recovered orphan turn), settle immediately across all branches.
    const assistant = this.sink.listStreamingMessages(sessionId).findLast((m) => m.turnId === session.activeTurnId && m.role === 'assistant');
    if (assistant) this.flushStreamScrubbers(sessionId, session.activeTurnId, assistant.id, true);
    const refreshed = assistant ? this.sink.getMessage(assistant.id) : undefined;
    this.settleTurnCancelled(sessionId, session.activeTurnId, assistant?.id ?? randomUUID(), refreshed?.content ?? assistant?.content ?? '');
    return true;
  }

  private startTurnInternal(
    session: SessionRecord, content: string, dequeuedItemId?: string,
    explicitOwnerTurn = dequeuedItemId === undefined, attachments?: readonly AttachmentRecord[],
    continuation?: TurnContinuation,
  ): { readonly userMessageId: string; readonly assistantMessageId: string; readonly turnId: string } {
    const now = Date.now();
    const turnId = randomUUID();
    const userMessageId = dequeuedItemId ?? randomUUID();
    const assistantMessageId = randomUUID();
    const resolvedAttachments = attachments ?? (dequeuedItemId ? this.sink.getQueuedAttachments(dequeuedItemId) : undefined);
    const activeLeaf = session.activeLeafId ? this.sink.getMessage(session.activeLeafId) : undefined;
    const parentMessage = (activeLeaf && activeLeaf.sessionId === session.id ? activeLeaf : undefined) ?? this.sink.listMessages(session.id).at(-1);
    const activeBranchId = parentMessage?.branchId;
    const userMessage: MessageRecord = {
      id: userMessageId, sessionId: session.id, turnId,
      ...(parentMessage ? { parentId: parentMessage.id } : {}),
      ...(activeBranchId ? { branchId: activeBranchId } : {}),
      role: 'user', content, driverId: session.driverId, deliveryState: 'sent',
      ...(resolvedAttachments && resolvedAttachments.length > 0 ? { attachments: [...resolvedAttachments] } : {}),
      createdAt: now, updatedAt: now,
    };
    const events: Array<{ readonly event: Parameters<EventSink['commit']>[0][number]['event']; readonly sessionId: string }> = [];
    if (dequeuedItemId) {
      events.push({ event: { type: 'queue.dequeued', sessionId: session.id, itemId: dequeuedItemId, turnId }, sessionId: session.id });
    }
    events.push(
      { event: { type: 'message.upserted', message: userMessage }, sessionId: session.id },
      {
        event: {
          type: 'turn.started',
          sessionId: session.id,
          turnId,
          userMessageId,
          assistantMessageId,
          driverId: session.driverId,
          ...(activeBranchId ? { branchId: activeBranchId } : {}),
        },
        sessionId: session.id,
      },
      {
        event: {
          type: 'fleet.upserted',
          node: {
            id: `session:${session.id}`,
            sessionId: session.id,
            kind: 'session',
            driverId: session.driverId,
            label: session.title,
            status: 'running',
            isBackgroundService: false,
            updatedAt: now,
          },
        },
        sessionId: session.id,
      },
    );

    this.sink.commit(events, [
      {
        kind: 'run_turn',
        sessionId: session.id,
        replayClass: 'process_bound',
        payload: {
          sessionId: session.id,
          turnId,
          userMessageId,
          assistantMessageId,
          prompt: content,
          explicitOwnerTurn,
          ...(resolvedAttachments && resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
          ...(continuation ? { continuation } : {}),
        },
      },
    ]);
    void this.drainOutbox();
    return { userMessageId, assistantMessageId, turnId };
  }

  // -------------------------------------------------------------------------
  // Live Turn Telemetry & Settlement
  // -------------------------------------------------------------------------

  private streamScrubberKey(sessionId: string, turnId: string, assistantMessageId: string): string {
    return `${sessionId}:${turnId}:${assistantMessageId}`;
  }

  private getOrCreateStreamScrubber(
    sessionId: string,
    turnId: string,
    assistantMessageId: string,
  ): StreamScrubbers {
    const key = this.streamScrubberKey(sessionId, turnId, assistantMessageId);
    const existing = this.activeStreamScrubbers.get(key);
    if (existing) return existing;
    const getSecretValues = (): readonly string[] => this.secretValuesProvider?.() ?? [];
    const entry = {
      sessionId,
      turnId,
      assistantMessageId,
      content: new StreamingSecretScrubber({ getSecretValues }),
      thinking: new StreamingSecretScrubber({ getSecretValues }),
    };
    this.activeStreamScrubbers.set(key, entry);
    return entry;
  }

  private drainStreamScrubber(
    sessionId: string,
    turnId: string,
    assistantMessageId: string,
  ): { readonly found: boolean; readonly redacted: boolean; readonly contentTail: string; readonly thinkingTail: string } {
    const key = this.streamScrubberKey(sessionId, turnId, assistantMessageId);
    const entry = this.activeStreamScrubbers.get(key);
    if (!entry) return { found: false, redacted: false, contentTail: '', thinkingTail: '' };
    this.activeStreamScrubbers.delete(key);
    const contentTail = entry.content.flush();
    const thinkingTail = entry.thinking.flush();
    return { found: true, redacted: entry.content.hasRedacted || entry.thinking.hasRedacted, contentTail, thinkingTail };
  }

  private flushStreamScrubbers(sessionId: string, turnId: string, assistantMessageId: string, emit = true): boolean {
    const { found, redacted, contentTail, thinkingTail } = this.drainStreamScrubber(sessionId, turnId, assistantMessageId);
    if (!found || !emit || this.disposed || this.sink.isClosed()) return redacted;
    if (thinkingTail) {
      this.sink.emitStreamingDelta({ type: 'turn.thinking_delta', sessionId, turnId, assistantMessageId, delta: thinkingTail }, sessionId);
    }
    if (contentTail) {
      this.sink.emitStreamingDelta({ type: 'turn.delta', sessionId, turnId, assistantMessageId, delta: contentTail }, sessionId);
    }
    return redacted;
  }

  private flushSuspendedStreamScrubbersForSession(sessionId: string, cancelIfStreaming = false): void {
    for (const entry of [...this.activeStreamScrubbers.values()]) {
      if (entry.sessionId === sessionId) {
        this.settleSuspendedTurnMessage(entry.sessionId, entry.turnId, entry.assistantMessageId, cancelIfStreaming);
      }
    }
  }

  private settleSuspendedTurnMessage(sessionId: string, turnId: string, assistantMessageId: string, cancelIfStreaming = false): void {
    const { redacted, contentTail, thinkingTail } = this.drainStreamScrubber(sessionId, turnId, assistantMessageId);
    if (this.disposed || this.sink.isClosed()) return;
    const msg = this.sink.getMessage(assistantMessageId);
    if (!msg) return;
    const extraSecrets = this.secretValuesProvider?.();
    if (msg.deliveryState === 'streaming') {
      if (thinkingTail) this.sink.emitStreamingDelta({ type: 'turn.thinking_delta', sessionId, turnId, assistantMessageId, delta: thinkingTail }, sessionId);
      if (contentTail) this.sink.emitStreamingDelta({ type: 'turn.delta', sessionId, turnId, assistantMessageId, delta: contentTail }, sessionId);
      this.scrubPersistedStreamArtifacts(sessionId, turnId, assistantMessageId, false, redacted);
      const cur = this.sink.getMessage(assistantMessageId) ?? msg;
      const safeContent = redactLocalText(cur.content, extraSecrets);
      const safeThinking = cur.thinking !== undefined ? redactLocalText(cur.thinking, extraSecrets) : undefined;
      if (cancelIfStreaming) {
        this.sink.commit([{ event: { type: 'turn.cancelled', sessionId, turnId, assistantMessageId, partialContent: safeContent }, sessionId }]);
      } else {
        this.sink.commit([{ event: { type: 'message.upserted', message: { ...cur, content: safeContent, ...(safeThinking !== undefined ? { thinking: safeThinking } : {}), deliveryState: 'sent', updatedAt: Date.now() } }, sessionId }]);
      }
      return;
    }
    if (!contentTail && !thinkingTail && !redacted) return;
    const mergedContent = redactLocalText(`${msg.content}${contentTail}`, extraSecrets);
    const mergedThinking = msg.thinking !== undefined || thinkingTail
      ? redactLocalText(`${msg.thinking ?? ''}${thinkingTail}`, extraSecrets)
      : undefined;
    this.scrubPersistedStreamArtifacts(sessionId, turnId, assistantMessageId, false, redacted);
    const cur = this.sink.getMessage(assistantMessageId) ?? msg;
    this.sink.commit([{
      event: {
        type: 'message.upserted',
        message: { ...cur, content: mergedContent, ...(mergedThinking !== undefined ? { thinking: mergedThinking } : {}), updatedAt: Date.now() },
      },
      sessionId,
    }]);
  }

  private clearStreamScrubbersForTurn(sessionId: string, turnId: string): void {
    for (const [key, entry] of [...this.activeStreamScrubbers.entries()]) {
      if (entry.sessionId === sessionId && entry.turnId === turnId) {
        this.activeStreamScrubbers.delete(key);
      }
    }
  }

  private clearStreamScrubbersForSession(sessionId: string): void {
    for (const [key, entry] of [...this.activeStreamScrubbers.entries()]) {
      if (entry.sessionId === sessionId) {
        this.activeStreamScrubbers.delete(key);
      }
    }
  }

  /** Send on the text still held back to look for secrets, before whatever comes after it. */
  private releaseHeldText(entry: StreamScrubbers, kind: 'content' | 'thinking'): void {
    const delta = entry[kind].release();
    if (!delta) return;
    const { sessionId, turnId, assistantMessageId } = entry;
    this.sink.emitStreamingDelta(
      { type: kind === 'content' ? 'turn.delta' : 'turn.thinking_delta', sessionId, turnId, assistantMessageId, delta },
      sessionId,
    );
  }

  emitDelta(sessionId: string, turnId: string, assistantMessageId: string, delta: string): void {
    if (!delta) return;
    if (this.isSupersededTurn(sessionId, turnId)) return;
    const entry = this.getOrCreateStreamScrubber(sessionId, turnId, assistantMessageId);
    this.releaseHeldText(entry, 'thinking');
    const safeDelta = entry.content.push(delta);
    if (!safeDelta) return;
    this.sink.emitStreamingDelta(
      { type: 'turn.delta', sessionId, turnId, assistantMessageId, delta: safeDelta },
      sessionId,
    );
  }

  emitThinkingDelta(sessionId: string, turnId: string, assistantMessageId: string, delta: string): void {
    if (!delta) return;
    if (this.isSupersededTurn(sessionId, turnId)) return;
    const entry = this.getOrCreateStreamScrubber(sessionId, turnId, assistantMessageId);
    this.releaseHeldText(entry, 'content');
    const safeDelta = entry.thinking.push(delta);
    if (!safeDelta) return;
    this.sink.emitStreamingDelta(
      { type: 'turn.thinking_delta', sessionId, turnId, assistantMessageId, delta: safeDelta },
      sessionId,
    );
  }

  emitUsage(sessionId: string, turnId: string, usage: TurnUsage): void {
    this.sink.commit([
      { event: { type: 'turn.usage', sessionId, turnId, usage }, sessionId },
    ]);
  }

  private static turnKey(sessionId: string, turnId: string): string {
    return `${sessionId}\0${turnId}`;
  }

  private markTurnExecutedTool(sessionId: string, turnId: string): void {
    if (!sessionId || !turnId) return;
    this.turnsWithExecutedTools.add(SessionEngine.turnKey(sessionId, turnId));
    if (this.turnsWithExecutedTools.size > 1_000) {
      const oldest = this.turnsWithExecutedTools.values().next().value;
      if (oldest !== undefined) this.turnsWithExecutedTools.delete(oldest);
    }
  }

  private static toolMetaKey(sessionId: string, turnId: string, callId: string): string {
    return `${sessionId}\0${turnId}\0${callId}`;
  }

  private clearToolMetaForSession(sessionId: string): void {
    const prefix = `${sessionId}\0`;
    for (const key of [...this.activeToolMeta.keys()]) {
      if (key.startsWith(prefix)) this.activeToolMeta.delete(key);
    }
    for (const key of [...this.turnsWithExecutedTools]) {
      if (key.startsWith(prefix)) this.turnsWithExecutedTools.delete(key);
    }
  }

  private clearToolMetaForTurn(sessionId: string, turnId: string): void {
    const prefix = `${sessionId}\0${turnId}\0`;
    for (const key of [...this.activeToolMeta.keys()]) {
      if (key.startsWith(prefix)) this.activeToolMeta.delete(key);
    }
    this.turnsWithExecutedTools.delete(SessionEngine.turnKey(sessionId, turnId));
  }

  emitToolCall(sessionId: string, turnId: string, tool: ToolActivitySummary): void {
    this.markTurnExecutedTool(sessionId, turnId);
    const metaKey = SessionEngine.toolMetaKey(sessionId, turnId, tool.callId);
    const prev = this.activeToolMeta.get(metaKey);
    this.activeToolMeta.set(metaKey, {
      toolName: tool.toolName,
      ...(prev?.riskClass !== undefined ? { riskClass: prev.riskClass } : {}),
      callDetail: tool.detail ?? prev?.callDetail,
      ...(prev?.rawCommand !== undefined ? { rawCommand: prev.rawCommand } : {}),
      ...(prev?.toolCwd !== undefined ? { toolCwd: prev.toolCwd } : {}),
      startedAt: tool.startedAt ?? prev?.startedAt ?? Date.now(),
    });
    if (this.activeToolMeta.size > 1_000) {
      const oldest = this.activeToolMeta.keys().next().value;
      if (oldest !== undefined) this.activeToolMeta.delete(oldest);
    }
    const extraSecrets = this.secretValuesProvider?.();
    const safeTool: ToolActivitySummary = {
      ...tool,
      label: redactLocalText(tool.label, extraSecrets),
      ...(tool.detail !== undefined ? { detail: redactLocalText(tool.detail, extraSecrets) } : {}),
      ...(tool.error !== undefined ? { error: redactLocalText(tool.error, extraSecrets) } : {}),
    };
    for (const entry of this.activeStreamScrubbers.values()) {
      if (entry.sessionId !== sessionId || entry.turnId !== turnId) continue;
      this.releaseHeldText(entry, 'thinking');
      this.releaseHeldText(entry, 'content');
    }
    this.sink.commit([{ event: { type: 'turn.tool_call', sessionId, turnId, tool: safeTool }, sessionId }]);
  }

  emitToolResult(
    sessionId: string,
    turnId: string,
    callId: string,
    status: 'done' | 'error' | 'cancelled',
    detail?: string,
    error?: string,
    output?: ToolOutput,
  ): void {
    void this.emitToolResultWithHooks(sessionId, turnId, callId, status, detail, error, output).catch(() => {});
  }

  async emitToolResultWithHooks(
    sessionId: string,
    turnId: string,
    callId: string,
    status: 'done' | 'error' | 'cancelled',
    detail?: string,
    error?: string,
    output?: ToolOutput,
  ): Promise<string | undefined> {
    this.markTurnExecutedTool(sessionId, turnId);
    const metaKey = SessionEngine.toolMetaKey(sessionId, turnId, callId);
    const meta = this.activeToolMeta.get(metaKey);
    const toolName = meta?.toolName ?? 'unknown';
    this.activeToolMeta.delete(metaKey);
    const extraSecrets = this.secretValuesProvider?.();
    const safeDetail = detail !== undefined ? redactLocalText(detail, extraSecrets) : undefined;
    const safeError = error !== undefined ? redactLocalText(error, extraSecrets) : undefined;
    const safeCallDetail = meta?.callDetail !== undefined ? redactLocalText(meta.callDetail, extraSecrets) : undefined;
    const safeRawCommand = meta?.rawCommand !== undefined ? redactLocalText(meta.rawCommand, extraSecrets) : undefined;
    const kept = output?.text ? boundToolOutput(redactToolOutput(output, extraSecrets)) : undefined;
    this.sink.commit([
      {
        event: {
          type: 'turn.tool_result',
          sessionId,
          turnId,
          callId,
          status,
          ...(safeDetail !== undefined ? { detail: safeDetail } : {}),
          ...(safeError !== undefined ? { error: safeError } : {}),
          finishedAt: Date.now(),
          ...(kept ? { output: describeToolOutput(kept) } : {}),
        },
        sessionId,
        ...(kept ? { toolOutput: kept.text } : {}),
      },
    ]);
    // Without the call's record its hooks have already run: a later result only updates what is kept.
    if (!meta || !this.lifecycleHooks?.onPostTool) return undefined;
    try {
      const outcome = await this.lifecycleHooks.onPostTool({
        sessionId,
        turnId,
        callId,
        toolName,
        ...(meta?.riskClass !== undefined ? { riskClass: meta.riskClass } : {}),
        status,
        ...(safeDetail !== undefined ? { detail: safeDetail } : {}),
        ...(safeError !== undefined ? { error: safeError } : {}),
        ...(safeCallDetail !== undefined ? { callDetail: safeCallDetail } : {}),
        ...(safeRawCommand !== undefined ? { rawCommand: safeRawCommand } : {}),
        ...(meta?.toolCwd !== undefined ? { toolCwd: meta.toolCwd } : {}),
        ...(meta?.startedAt !== undefined ? { startedAt: meta.startedAt } : {}),
      });
      return outcome && typeof outcome === 'object' && typeof outcome.additionalContext === 'string' && outcome.additionalContext.trim()
        ? outcome.additionalContext
        : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Keep a call made without a model, such as a workflow's tool step, as a reply that holds only
   * that call. Returns how to say how it went.
   */
  /** A reply of its own for text a program hands over after the turn `turnId` has ended. */
  addLateReply(sessionId: string, turnId: string, text: string): void {
    if (this.disposed || this.sink.isClosed() || this.getSessionUnavailableReason(sessionId)) return;
    const at = Date.now();
    this.sink.commit([{
      event: {
        type: 'message.upserted',
        message: {
          id: randomUUID(), sessionId, turnId, role: 'assistant', content: redactLocalText(text, this.secretValuesProvider?.()),
          deliveryState: 'sent', createdAt: at, updatedAt: at,
        },
      },
      sessionId,
    }]);
  }

  startLoneToolCall(
    sessionId: string,
    turnId: string,
    call: Pick<ToolActivitySummary, 'callId' | 'toolName' | 'label' | 'detail'>,
  ): (status: 'done' | 'error' | 'cancelled', result: { readonly detail?: string | undefined; readonly error?: string | undefined; readonly output?: ToolOutput | undefined }) => void {
    const id = randomUUID();
    const clean = (text: string): string => redactLocalText(text, this.secretValuesProvider?.());
    const startedAt = Date.now();
    this.sink.commit([
      {
        event: {
          type: 'message.upserted',
          message: {
            id, sessionId, turnId, role: 'assistant', content: '', deliveryState: 'streaming', tools: [], parts: [], createdAt: startedAt, updatedAt: startedAt,
          },
        },
        sessionId,
      },
      {
        event: {
          type: 'turn.tool_call',
          sessionId,
          turnId,
          tool: {
            callId: call.callId,
            toolName: call.toolName,
            status: 'running',
            label: clean(call.label),
            ...(call.detail !== undefined ? { detail: clean(call.detail) } : {}),
            startedAt,
          },
        },
        sessionId,
      },
    ]);
    return (status, result) => {
      if (this.disposed || this.sink.isClosed()) return;
      const finishedAt = Date.now();
      const kept = result.output?.text ? boundToolOutput(redactToolOutput(result.output, this.secretValuesProvider?.())) : undefined;
      this.sink.commit([{
        event: {
          type: 'turn.tool_result',
          sessionId,
          turnId,
          callId: call.callId,
          status,
          ...(result.detail !== undefined ? { detail: clean(result.detail) } : {}),
          ...(result.error !== undefined ? { error: clean(result.error) } : {}),
          finishedAt,
          ...(kept ? { output: describeToolOutput(kept) } : {}),
        },
        sessionId,
        ...(kept ? { toolOutput: kept.text } : {}),
      }]);
      const message = this.sink.getMessage(id);
      if (!message) return;
      const deliveryState = status === 'done' ? 'sent' : status === 'error' ? 'failed' : 'cancelled';
      this.sink.commit([{ event: { type: 'message.upserted', message: { ...message, deliveryState, updatedAt: finishedAt } }, sessionId }]);
    };
  }

  private scrubPersistedStreamArtifacts(
    sessionId: string,
    turnId: string,
    assistantMessageId: string,
    emitUpsert = true,
    streamRedacted = false,
  ): void {
    this.sink.flushStreamingDeltas();
    const extraSecrets = this.secretValuesProvider?.();
    const row = this.sink.db.query<{ content: string; thinking: string | null }, [string]>(
      'SELECT content, thinking FROM messages WHERE id = ?',
    ).get(assistantMessageId);
    let contentScrubbed = false;
    let thinkingScrubbed = false;
    if (row) {
      const safeContent = redactLocalText(row.content, extraSecrets);
      const safeThinking = row.thinking ? redactLocalText(row.thinking, extraSecrets) : row.thinking;
      if (safeContent !== row.content || safeThinking !== row.thinking) {
        cleanMessageParts(this.sink.db, assistantMessageId, (text) => redactLocalText(text, extraSecrets));
      }
      if (safeContent !== row.content) {
        contentScrubbed = true;
        this.sink.db.query('UPDATE messages SET content = ? WHERE id = ?').run(safeContent, assistantMessageId);
      }
      if (row.thinking && safeThinking !== row.thinking) {
        thinkingScrubbed = true;
        this.sink.db.query('UPDATE messages SET thinking = ? WHERE id = ?').run(safeThinking, assistantMessageId);
      }
    }
    // If a secret spanned chunk boundaries, scrub persisted WAL delta rows too so replay never leaks it,
    // and push an updated message.upserted snapshot so live clients replace any unredacted thinking text.
    if (contentScrubbed || thinkingScrubbed) {
      const deltaRows = this.sink.db.query<{ seq: number; type: string; payload_json: string }, [string]>(
        "SELECT seq, type, payload_json FROM events WHERE session_id = ? AND type IN ('turn.delta', 'turn.thinking_delta')",
      ).all(sessionId);
      const updateEvent = this.sink.db.query('UPDATE events SET payload_json = ? WHERE seq = ?');
      for (const evRow of deltaRows) {
        try {
          const parsed = JSON.parse(evRow.payload_json) as { turnId?: string; assistantMessageId?: string; delta?: string };
          if (
            parsed.assistantMessageId === assistantMessageId
            && (!turnId || parsed.turnId === turnId)
            && typeof parsed.delta === 'string'
          ) {
            parsed.delta = '[REDACTED]';
            updateEvent.run(JSON.stringify(parsed), evRow.seq);
          }
        } catch {
          // ignore malformed row
        }
      }
    }
    if (emitUpsert && (contentScrubbed || thinkingScrubbed || streamRedacted)) {
      const refreshed = this.sink.getMessage(assistantMessageId);
      if (refreshed) this.sink.commit([{ event: { type: 'message.upserted', message: refreshed }, sessionId }]);
    }
  }

  private abortAndClearControllerForTurn(sessionId: string, turnId: string): void {
    const active = this.activeAbortControllers.get(sessionId);
    if (active && active.turnId === turnId) {
      this.activeAbortControllers.delete(sessionId);
      if (!active.controller.signal.aborted) {
        try {
          active.controller.abort();
        } catch {
          // ignore abort listener errors
        }
      }
    }
  }

  private denyPendingApprovalsForTurn(
    sessionId: string,
    turnId: string | undefined,
    reason: string,
    turnCompleted = false,
  ): void {
    const now = Date.now();
    for (const [approvalId, pending] of [...this.pendingApprovals.entries()]) {
      if (pending.sessionId !== sessionId || (turnId !== undefined && pending.turnId !== turnId)) continue;
      if (turnCompleted && pending.outlivesTurn) continue;
      this.pendingApprovals.delete(approvalId);
      pending.detachAbort();
      if (!this.disposed && !this.sink.isClosed()) {
        try {
          const existing = this.sink.getApproval(approvalId);
          if (existing && existing.status === 'pending') {
            this.sink.commit([{
              event: {
                type: 'approval.resolved',
                approval: {
                  ...existing,
                  status: 'denied',
                  decisionReason: reason,
                  resolvedAt: now,
                },
              },
              sessionId,
            }]);
          }
        } catch {
          // ignore commit errors during teardown
        }
      }
      try {
        pending.resolve({ approved: false, scope: 'once' });
      } catch {
        // ignore resolver errors
      }
    }
    if (!this.disposed && !this.sink.isClosed()) {
      try {
        for (const existing of this.sink.listApprovals(true)) {
          if (existing.sessionId !== sessionId || (turnId !== undefined && existing.turnId !== turnId)) continue;
          if (turnCompleted && this.pendingApprovals.get(existing.id)?.outlivesTurn) continue;
          this.sink.commit([{
            event: {
              type: 'approval.resolved',
              approval: {
                ...existing,
                status: 'denied',
                decisionReason: reason,
                resolvedAt: now,
              },
            },
            sessionId,
          }]);
        }
      } catch {
        // ignore commit errors during teardown
      }
    }
  }

  private buildSessionFleetUpsertEvent(
    sessionId: string,
    defaultStatus: FleetNodeRecord['status'],
    preserveWaitingWithoutApprovals = false,
  ): {
    readonly entry: { readonly event: Parameters<EventSink['commit']>[0][number]['event']; readonly sessionId: string };
    readonly isTerminated: boolean;
  } {
    const sess = this.sink.getSession(sessionId);
    const existingFleetNode = this.sink.listFleetNodes().find((n) => n.id === `session:${sessionId}`);
    const isTerminated = Boolean(this.isSessionTerminated?.(sessionId)) || existingFleetNode?.status === 'done';
    const preservePausedWaiting = !isTerminated && (
      Boolean(this.isSessionPaused?.(sessionId))
      || (preserveWaitingWithoutApprovals && existingFleetNode?.status === 'waiting' && this.sink.listApprovals(true).every((a) => a.sessionId !== sessionId))
    );
    const status: FleetNodeRecord['status'] = isTerminated ? 'done' : preservePausedWaiting ? 'waiting' : defaultStatus;
    return {
      isTerminated,
      entry: {
        event: {
          type: 'fleet.upserted',
          node: {
            id: `session:${sessionId}`,
            sessionId,
            kind: 'session',
            ...(sess?.driverId ? { driverId: sess.driverId } : {}),
            label: sess?.title ?? sessionId,
            status,
            isBackgroundService: false,
            updatedAt: Date.now(),
          },
        },
        sessionId,
      },
    };
  }

  private isSupersededTurn(sessionId: string, turnId: string): boolean {
    const sess = this.sink.getSession(sessionId);
    return !sess || sess.status === 'closed' || sess.status === 'suspended' || sess.activeTurnId !== turnId;
  }

  settleTurnCompleted(sessionId: string, turnId: string, assistantMessageId: string, content: string): void {
    this.abortAndClearControllerForTurn(sessionId, turnId);
    this.denyPendingApprovalsForTurn(sessionId, turnId, 'Turn completed before approval', true);
    this.clearToolMetaForTurn(sessionId, turnId);
    if (this.isSupersededTurn(sessionId, turnId)) { this.clearStreamScrubbersForTurn(sessionId, turnId); return; }
    const streamRedacted = this.flushStreamScrubbers(sessionId, turnId, assistantMessageId, true);
    this.scrubPersistedStreamArtifacts(sessionId, turnId, assistantMessageId, true, streamRedacted);
    const safeContent = redactLocalText(content, this.secretValuesProvider?.());
    const fleetUpdate = this.buildSessionFleetUpsertEvent(sessionId, 'idle');
    this.sink.commit([{ event: { type: 'turn.completed', sessionId, turnId, assistantMessageId, content: safeContent }, sessionId }, fleetUpdate.entry]);
    void Promise.resolve(this.lifecycleHooks?.onPostTurn?.({ sessionId, turnId, status: 'completed', content: safeContent })).catch(() => {});
    if (!fleetUpdate.isTerminated) this.drainNextQueuedTurn(sessionId);
  }

  settleTurnCancelled(sessionId: string, turnId: string, assistantMessageId: string, partialContent: string): void {
    this.abortAndClearControllerForTurn(sessionId, turnId);
    this.denyPendingApprovalsForTurn(sessionId, turnId, 'Turn cancelled before approval');
    this.clearToolMetaForTurn(sessionId, turnId);
    if (this.isSupersededTurn(sessionId, turnId)) { this.clearStreamScrubbersForTurn(sessionId, turnId); return; }
    const streamRedacted = this.flushStreamScrubbers(sessionId, turnId, assistantMessageId, true);
    this.scrubPersistedStreamArtifacts(sessionId, turnId, assistantMessageId, true, streamRedacted);
    const safePartial = redactLocalText(partialContent, this.secretValuesProvider?.());
    const fleetUpdate = this.buildSessionFleetUpsertEvent(sessionId, 'idle', true);
    this.sink.commit([{ event: { type: 'turn.cancelled', sessionId, turnId, assistantMessageId, partialContent: safePartial }, sessionId }, fleetUpdate.entry]);
    void Promise.resolve(this.lifecycleHooks?.onPostTurn?.({ sessionId, turnId, status: 'cancelled', content: safePartial })).catch(() => {});
    if (!fleetUpdate.isTerminated) this.drainNextQueuedTurn(sessionId);
  }

  settleTurnFailed(sessionId: string, turnId: string, assistantMessageId: string, error: string): void {
    this.abortAndClearControllerForTurn(sessionId, turnId);
    this.denyPendingApprovalsForTurn(sessionId, turnId, 'Turn failed before approval');
    this.clearToolMetaForTurn(sessionId, turnId);
    if (this.isSupersededTurn(sessionId, turnId)) { this.clearStreamScrubbersForTurn(sessionId, turnId); return; }
    const streamRedacted = this.flushStreamScrubbers(sessionId, turnId, assistantMessageId, true);
    this.scrubPersistedStreamArtifacts(sessionId, turnId, assistantMessageId, true, streamRedacted);
    const safeError = redactLocalText(error, this.secretValuesProvider?.());
    const fleetUpdate = this.buildSessionFleetUpsertEvent(sessionId, 'error');
    this.sink.commit([{ event: { type: 'turn.failed', sessionId, turnId, assistantMessageId, error: safeError }, sessionId }, fleetUpdate.entry]);
    void Promise.resolve(this.lifecycleHooks?.onPostTurn?.({ sessionId, turnId, status: 'failed', content: safeError })).catch(() => {});
    if (!fleetUpdate.isTerminated) this.drainNextQueuedTurn(sessionId);
  }

  /** Dequeue and start the next persisted queued message for an idle, non-paused, non-terminated session (e.g. after daemon restart or fleet.resume). */
  drainSessionQueue(sessionId: string): boolean {
    if (this.disposed || this.sink.isClosed()) return false;
    if (this.isSessionPaused?.(sessionId)) return false;
    if (this.isSessionTerminated?.(sessionId)) return false;
    const session = this.sink.getSession(sessionId);
    if (!session || session.status !== 'idle') return false;
    const next = this.sink.listQueued(sessionId)[0];
    if (!next) return false;
    this.startTurnInternal(session, next.content, next.id, false, next.attachments);
    return true;
  }

  private drainNextQueuedTurn(sessionId: string): void {
    this.drainSessionQueue(sessionId);
  }

  // -------------------------------------------------------------------------
  // Approvals & Policy
  // -------------------------------------------------------------------------

  private getSessionUnavailableReason(sessionId: string): string | undefined {
    const session = this.sink.getSession(sessionId);
    if (!session) return 'Session not found or deleted';
    if (session.status === 'closed') return 'Session is closed';
    if (session.status === 'suspended') return 'Session is suspended';
    return undefined;
  }

  async gateToolAction(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly callId: string;
    readonly workspaceRoot: string;
    readonly toolName: string;
    readonly riskClass: RiskClass;
    readonly summary: string;
    readonly command?: string | undefined;
    readonly targetPaths?: readonly string[] | undefined;
    readonly rawInput?: Readonly<Record<string, unknown>> | undefined;
    readonly rawCommandUnverifiable?: string | undefined;
    readonly turnInputParty?: TurnInputParty | undefined;
    readonly goodvibesHomes?: readonly string[] | undefined;
    readonly sandboxed?: boolean | undefined;
    readonly canIsolateNetwork?: boolean | undefined;
    readonly autonomous?: boolean | undefined;
    readonly interactiveOwnerPresent?: boolean | undefined;
    readonly outgoingFields?: Readonly<Record<string, string | undefined>> | undefined;
    readonly exactMatchFields?: readonly string[] | undefined;
    readonly replyToEnvelopeSenders?: readonly string[] | undefined;
    readonly stripQuotedFields?: readonly string[] | undefined;
    readonly ownerAddresses?: readonly string[] | undefined;
    readonly ownerApproval?: OwnerApproval | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<{
    readonly allowed: boolean;
    readonly scope: ApprovalScope;
    readonly reason: string;
    readonly updatedInput?: Readonly<Record<string, unknown>> | undefined;
    readonly additionalContext?: string | undefined;
    readonly isolateNetwork?: boolean | undefined;
    readonly allowNetworkOnce?: boolean | undefined;
    readonly ownerApproval?: OwnerApproval | undefined;
  }> {
    if (this.disposed || this.sink.isClosed()) {
      return { allowed: false, scope: 'once', reason: 'Session engine disposed' };
    }
    const unavailableInit = this.getSessionUnavailableReason(input.sessionId);
    if (unavailableInit) {
      return { allowed: false, scope: 'once', reason: unavailableInit };
    }
    if (input.signal?.aborted) {
      return { allowed: false, scope: 'once', reason: 'Approval request cancelled before evaluation' };
    }
    let hookRequestedAsk = false;
    let hookAskReason: string | undefined;
    let effectiveRawInput = input.rawInput;
    let effectiveCommand = input.command;
    let effectiveSummary = input.summary;
    let effectiveTargetPaths = input.targetPaths;
    let effectiveOutgoingFields = input.outgoingFields;
    let effectiveExactMatchFields = input.exactMatchFields;
    let effectiveStripQuotedFields = input.stripQuotedFields;
    let hookAdditionalContext: string | undefined;
    const metaKey = SessionEngine.toolMetaKey(input.sessionId, input.turnId, input.callId);
    const recordToolExecMeta = (): void => {
      const rawCmd = effectiveCommand ?? (typeof effectiveRawInput?.['command'] === 'string' ? effectiveRawInput['command'] : undefined);
      const rawCwd = typeof effectiveRawInput?.['cwd'] === 'string' && effectiveRawInput['cwd'].trim()
        ? effectiveRawInput['cwd'].trim()
        : typeof effectiveRawInput?.['working_dir'] === 'string' && effectiveRawInput['working_dir'].trim()
          ? effectiveRawInput['working_dir'].trim()
          : undefined;
      const prev = this.activeToolMeta.get(metaKey);
      this.activeToolMeta.set(metaKey, {
        toolName: prev?.toolName ?? input.toolName,
        riskClass: input.riskClass,
        ...(prev?.callDetail !== undefined ? { callDetail: prev.callDetail } : {}),
        ...(rawCmd !== undefined ? { rawCommand: rawCmd } : prev?.rawCommand !== undefined ? { rawCommand: prev.rawCommand } : {}),
        ...(rawCwd !== undefined ? { toolCwd: rawCwd } : prev?.toolCwd !== undefined ? { toolCwd: prev.toolCwd } : {}),
        startedAt: prev?.startedAt ?? Date.now(),
      });
      if (this.activeToolMeta.size > 1_000) {
        const oldest = this.activeToolMeta.keys().next().value;
        if (oldest !== undefined) this.activeToolMeta.delete(oldest);
      }
    };
    recordToolExecMeta();
    if (this.lifecycleHooks?.onPreTool) {
      try {
        const hookRes = await this.lifecycleHooks.onPreTool({
          sessionId: input.sessionId,
          turnId: input.turnId,
          toolName: input.toolName,
          riskClass: input.riskClass,
          summary: input.summary,
          workspaceRoot: input.workspaceRoot,
          ...(input.rawInput ? { rawInput: input.rawInput } : {}),
        });
        if (this.disposed || this.sink.isClosed()) {
          return { allowed: false, scope: 'once', reason: 'Session engine disposed' };
        }
        const unavailableAfterHook = this.getSessionUnavailableReason(input.sessionId);
        if (unavailableAfterHook) {
          return { allowed: false, scope: 'once', reason: unavailableAfterHook };
        }
        if (input.signal?.aborted) {
          return { allowed: false, scope: 'once', reason: 'Approval request cancelled during pre-tool hook' };
        }
        if (hookRes.updatedInput) {
          effectiveRawInput = { ...(effectiveRawInput ?? {}), ...hookRes.updatedInput };
          if (typeof hookRes.updatedInput['command'] === 'string') {
            effectiveCommand = hookRes.updatedInput['command'];
          }
          recordToolExecMeta();
          if (typeof hookRes.updatedInput['summary'] === 'string') {
            effectiveSummary = hookRes.updatedInput['summary'];
          }
          const rewrittenPaths: string[] = [];
          for (const k of ['path', 'filePath', 'file_path', 'targetPath', 'target_path', 'cwd'] as const) {
            const v = hookRes.updatedInput[k];
            if (typeof v === 'string' && v.trim()) rewrittenPaths.push(v.trim());
          }
          for (const k of ['paths', 'files', 'targetPaths'] as const) {
            const arr = hookRes.updatedInput[k];
            if (Array.isArray(arr)) {
              for (const item of arr) {
                if (typeof item === 'string' && item.trim()) rewrittenPaths.push(item.trim());
              }
            }
          }
          if (rewrittenPaths.length > 0) {
            effectiveTargetPaths = [...new Set([...(effectiveTargetPaths ?? []), ...rewrittenPaths])];
          }
          // Re-extract per-field outgoing taint spec from the post-hook mutated input so
          // a pre-tool hook rewriting outgoing recipients/URLs/bodies cannot bypass step 2b.
          const updatedTaintSpec = extractOutgoingTaintSpecForTool(input.toolName, effectiveRawInput);
          const hasUpdatedOutgoing = Object.keys(updatedTaintSpec.outgoingFields).length > 0;
          if (input.rawInput !== undefined) {
            effectiveOutgoingFields = hasUpdatedOutgoing ? updatedTaintSpec.outgoingFields : undefined;
            effectiveExactMatchFields = updatedTaintSpec.exactMatchFields.length > 0 ? updatedTaintSpec.exactMatchFields : undefined;
            effectiveStripQuotedFields = updatedTaintSpec.stripQuotedFields.length > 0 ? updatedTaintSpec.stripQuotedFields : undefined;
          } else if (hasUpdatedOutgoing) {
            effectiveOutgoingFields = { ...(effectiveOutgoingFields ?? {}), ...updatedTaintSpec.outgoingFields };
            effectiveExactMatchFields = [...new Set([...(effectiveExactMatchFields ?? []), ...updatedTaintSpec.exactMatchFields])];
            effectiveStripQuotedFields = [...new Set([...(effectiveStripQuotedFields ?? []), ...updatedTaintSpec.stripQuotedFields])];
          }
        }
        if (hookRes.additionalContext) {
          hookAdditionalContext = hookRes.additionalContext;
        }
        if (hookRes.decision === 'ask') {
          hookRequestedAsk = true;
          hookAskReason = hookRes.reason ?? 'Pre-tool hook requested owner confirmation';
        } else if (!hookRes.allow || hookRes.decision === 'deny') {
          return {
            allowed: false,
            scope: 'once',
            reason: hookRes.reason ?? 'Blocked by pre-tool hook',
            ...(hookAdditionalContext ? { additionalContext: hookAdditionalContext } : {}),
          };
        }
      } catch (err) {
        return { allowed: false, scope: 'once', reason: `Pre-tool hook failed: ${err instanceof Error ? err.message : String(err)}` };
      }
    }
    const overrides = this.getSessionOverrides(input.sessionId);
    const rawMode = overrides?.permissionMode
      ?? this.sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides');
    const mode = this.policy.clampPermissionMode(rawMode);
    const effectiveParty: TurnInputParty | undefined =
      overrides?.turnInputParty?.party === 'other'
        ? overrides.turnInputParty
        : input.turnInputParty ?? overrides?.turnInputParty;
    const effectiveAutonomy = this.effectiveAutonomyLevel(input.sessionId);
    const useAutonomousHigh = mode === 'jev-decides' && effectiveAutonomy === 'high';
    // Runs nobody watches (schedules, workflows, incoming events) follow the chosen level like any session.
    const forOwner = (effectiveParty?.party ?? 'owner') === 'owner';
    const selfDriving = forOwner && (mode === 'just-vibes' || useAutonomousHigh);
    // `high`, `max` and `yolo` approve network use, so having read outside content never takes it away.
    const keepsNetwork = selfDriving || (forOwner && mode === 'yolo');
    const networkFor = (isolateNetwork: boolean | undefined) =>
      keepsNetwork
        ? { isolateNetwork: false, allowNetworkOnce: true }
        : isolateNetwork !== undefined ? { isolateNetwork } : {};
    const policyReq = {
      sessionId: input.sessionId,
      ...(selfDriving ? { selfDriving: true } : {}),
      workspaceRoot: input.workspaceRoot,
      toolName: input.toolName,
      riskClass: input.riskClass,
      summary: effectiveSummary,
      command: effectiveCommand,
      targetPaths: effectiveTargetPaths,
      rawInput: effectiveRawInput,
      rawCommandUnverifiable: input.rawCommandUnverifiable,
      turnInputParty: effectiveParty,
      goodvibesHomes: input.goodvibesHomes,
      ...(input.sandboxed !== undefined ? { sandboxed: input.sandboxed } : {}),
      mode,
      ...(effectiveOutgoingFields ? { outgoingFields: effectiveOutgoingFields } : {}),
      ...(effectiveExactMatchFields ? { exactMatchFields: effectiveExactMatchFields } : {}),
      ...(input.replyToEnvelopeSenders ? { replyToEnvelopeSenders: input.replyToEnvelopeSenders } : {}),
      ...(effectiveStripQuotedFields ? { stripQuotedFields: effectiveStripQuotedFields } : {}),
      ...(input.ownerAddresses ? { ownerAddresses: input.ownerAddresses } : {}),
      ...(input.ownerApproval ? { ownerApproval: input.ownerApproval } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    };
    const hookExtras = {
      ...(effectiveRawInput !== input.rawInput && effectiveRawInput ? { updatedInput: effectiveRawInput } : {}),
      ...(hookAdditionalContext ? { additionalContext: hookAdditionalContext } : {}),
    };
    let decision = await this.policy.evaluate(policyReq);
    if (this.disposed || this.sink.isClosed()) {
      return { allowed: false, scope: 'once', reason: 'Session engine disposed' };
    }
    const unavailableAfterEval = this.getSessionUnavailableReason(input.sessionId);
    if (unavailableAfterEval) {
      return { allowed: false, scope: 'once', reason: unavailableAfterEval };
    }
    if (input.signal?.aborted) {
      return { allowed: false, scope: 'once', reason: 'Approval request cancelled during policy evaluation' };
    }
    if (decision.action === 'deny') return { allowed: false, scope: 'once', reason: decision.reason, ...hookExtras };
    if (hookRequestedAsk) {
      const mergedReason = decision.action === 'allow'
        ? (hookAskReason ?? 'Pre-tool hook requested owner confirmation')
        : (hookAskReason ? `${decision.reason}; ${hookAskReason}` : decision.reason);
      decision = {
        ...decision,
        action: 'ask',
        reason: mergedReason,
        decidedBy: decision.action === 'allow' ? 'rule' : decision.decidedBy,
        hardBoundary: true,
      };
    }
    if (decision.action === 'allow') {
      this.markTurnExecutedTool(input.sessionId, input.turnId);
      return {
        allowed: true,
        scope: 'once',
        reason: decision.reason,
        ...hookExtras,
        ...networkFor(decision.isolateNetwork),
      };
    }

    // When Autonomy Slider is on `high` (self-driving, ONLY while active effective mode is `jev-decides` —
    // never overriding `ask` mode or a per-session `permissionMode: 'ask'` override) or session is autonomous/unattended,
    // consult `resolveAutonomousAction` (respecting hard boundaries, credential withholding, and drift).
    let effectiveDecisionId = decision.decisionId;
    if (input.autonomous || useAutonomousHigh) {
      const profile = input.autonomous ? 'unattended-strict' : 'autonomous';
      let judgmentPort: AutonomyResolutionOptions['port'];
      let driftTightened = false;
      if (profile === 'autonomous') {
        try {
          judgmentPort = this.judgmentPortProvider?.();
        } catch {
          judgmentPort = undefined;
        }
        try {
          driftTightened = this.driftTightenedProvider?.() ?? false;
        } catch {
          driftTightened = true;
        }
      }
      const resolved = await resolveAutonomousAction(policyReq, decision, {
        profile,
        port: judgmentPort,
        secretValuesProvider: this.secretValuesProvider,
        driftTightened,
        managedPolicy: this.policy.getManagedPolicy(),
        ...(input.signal ? { signal: input.signal } : {}),
      });
      if (this.disposed || this.sink.isClosed()) {
        return { allowed: false, scope: 'once', reason: 'Session engine disposed' };
      }
      const unavailableAfterAuto = this.getSessionUnavailableReason(input.sessionId);
      if (unavailableAfterAuto) {
        return { allowed: false, scope: 'once', reason: unavailableAfterAuto };
      }
      if (resolved.decisionId !== undefined) {
        effectiveDecisionId = resolved.decisionId;
      }
      if (input.signal?.aborted) {
        return { allowed: false, scope: 'once', reason: 'Approval request cancelled during autonomous resolution' };
      }
      if (resolved.kind === 'act') {
        this.markTurnExecutedTool(input.sessionId, input.turnId);
        return {
          allowed: true,
          scope: 'once',
          reason: resolved.reason,
          ...hookExtras,
          ...networkFor(resolved.isolateNetwork ?? decision.isolateNetwork),
        };
      }
      if (resolved.kind === 'revise') {
        return { allowed: false, scope: 'once', reason: `${resolved.reason} Revise guidance: ${resolved.guidance}`, ...hookExtras };
      }
      if (resolved.kind === 'reject') {
        return { allowed: false, scope: 'once', reason: resolved.reason, ...hookExtras };
      }
      if (input.autonomous && !input.interactiveOwnerPresent) {
        return {
          allowed: false,
          scope: 'once',
          reason: `Autonomous session deferred to owner approval (fail-closed): ${resolved.reason}`,
          ...hookExtras,
        };
      }
      // For interactive `autonomy.level === 'high'` (or interactive subagent/workflow sessions with an owner present),
      // `defer` / `ask` falls through to the owner approval prompt below.
    }

    if (this.disposed || this.sink.isClosed()) {
      return { allowed: false, scope: 'once', reason: 'Session engine disposed' };
    }
    const unavailableBeforePrompt = this.getSessionUnavailableReason(input.sessionId);
    if (unavailableBeforePrompt) {
      return { allowed: false, scope: 'once', reason: unavailableBeforePrompt };
    }
    if (input.signal?.aborted) {
      return { allowed: false, scope: 'once', reason: 'Approval request cancelled before prompting owner' };
    }
    const extraSecrets = this.secretValuesProvider?.();
    const needsNetworkReview =
      !keepsNetwork
      && (input.riskClass === 'exec' || input.riskClass === 'network' || Boolean(effectiveCommand))
      && (decision.isolateNetwork === true || decision.networkIsolatedByExposure === true || this.policy.exposure.isExposed(input.sessionId));
    const sess = this.sink.getSession(input.sessionId);
    const canIsolate = input.canIsolateNetwork ?? (sess?.driverId === 'native' && input.sandboxed === true);
    const isNetworkIsolatedCommand = needsNetworkReview && canIsolate;
    const isNetworkIsolationUnavailable = needsNetworkReview && !canIsolate;
    const redactedDestinations = decision.detectedDestinations && decision.detectedDestinations.length > 0
      ? decision.detectedDestinations.map((d) => redactLocalText(d, extraSecrets))
      : undefined;
    const reachesProduct = Boolean(decision.reachesProduct);
    const hasTaintFindings = Boolean(decision.taintFindings && decision.taintFindings.length > 0);
    const concreteOutgoingFields = (() => {
      if (!effectiveOutgoingFields) return undefined;
      const out: Record<string, string> = {};
      let count = 0;
      for (const [k, v] of Object.entries(effectiveOutgoingFields)) {
        if (typeof v === 'string') {
          out[k] = v;
          count += 1;
        }
      }
      return count > 0 ? out : undefined;
    })();
    // Never synthesize broad 2-token prefixes for shell interpreters, wrappers, flags, or destructive commands (`bash -c`, `rm -rf`, `nice -n`, `git -C`, `git push`, etc.)
    const rawExtractedCmds = extractCommandCandidatesFromRawInput(effectiveRawInput, effectiveCommand);
    const uniqueCmds = [...new Set([
      ...(effectiveCommand?.trim() ? [effectiveCommand.trim()] : []),
      ...rawExtractedCmds.map((c) => c.trim()).filter(Boolean),
    ])];
    const hasRawCommandUnverifiable =
      Boolean(input.rawCommandUnverifiable) || hasMalformedRawInputCommands(effectiveRawInput);
    const singleCmd = !hasRawCommandUnverifiable && uniqueCmds.length === 1 ? uniqueCmds[0] : undefined;
    const hasShellMetachars = singleCmd !== undefined && SHELL_METACHAR_RE.test(singleCmd);
    const cmdParts = singleCmd ? singleCmd.split(/\s+/) : [];
    const hasLeadingEnvAssignment =
      cmdParts[0] !== undefined && /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/.test(cmdParts[0]);
    const candidatePrefix = cmdParts.slice(0, 2).join(' ');
    const commandPrefix = singleCmd
      ? (!hasShellMetachars && !hasLeadingEnvAssignment && cmdParts.length >= 2 && !cmdParts[1]?.startsWith('-') && isSafeRememberedCommandPrefix(candidatePrefix)
        ? candidatePrefix
        : singleCmd)
      : undefined;
    const rawExtractedPaths = extractRawInputPaths(effectiveRawInput);
    const rawPaths = [...new Set([
      ...(effectiveTargetPaths ?? []),
      ...rawExtractedPaths.paths,
      ...rawExtractedPaths.directoryGrantPaths,
    ].map((p) => p.trim()).filter(Boolean))];
    let pathPrefix: string | undefined;
    if (rawPaths.length > 0) {
      const canonicalPaths = new Set<string>();
      let allSafe = true;
      for (const candidate of rawPaths) {
        const normalized = normalizeRememberedPathPrefix(candidate, input.workspaceRoot);
        if (!normalized) {
          allSafe = false;
          break;
        }
        canonicalPaths.add(normalized);
      }
      if (allSafe && canonicalPaths.size === 1) {
        pathPrefix = [...canonicalPaths][0];
      }
    }
    const fields: PendingApprovalFields = {
      sessionId: input.sessionId,
      turnId: input.turnId,
      toolName: input.toolName,
      riskClass: input.riskClass,
      workspaceRoot: input.workspaceRoot,
      ...(commandPrefix ? { commandPrefix } : {}),
      ...(pathPrefix ? { pathPrefix } : {}),
      hasCommands: uniqueCmds.length > 0 || hasRawCommandUnverifiable,
      hasRawCommandUnverifiable,
      reachesProduct,
      decisionId: effectiveDecisionId,
      ...(hasTaintFindings ? { hasTaintFindings: true } : {}),
      ...(concreteOutgoingFields ? { outgoingFields: concreteOutgoingFields } : {}),
    };
    const approval: ApprovalRecord = {
      id: randomUUID(),
      sessionId: input.sessionId,
      turnId: input.turnId,
      callId: input.callId,
      toolName: input.toolName,
      riskClass: input.riskClass,
      summary: redactLocalText(effectiveSummary, extraSecrets),
      ...(effectiveCommand ? { detail: redactLocalText(effectiveCommand, extraSecrets) } : {}),
      ...(isNetworkIsolatedCommand ? { networkIsolated: true } : {}),
      ...(isNetworkIsolationUnavailable ? { networkIsolationUnavailable: true } : {}),
      ...(redactedDestinations ? { detectedDestinations: redactedDestinations } : {}),
      scopes: allowedApprovalScopes(fields),
      status: 'pending',
      createdAt: Date.now(),
    };
    const outcome = await this.waitForOwner(approval, fields, input.signal);

    if (this.disposed || this.sink.isClosed()) {
      return { allowed: false, scope: 'once', reason: 'Session engine disposed' };
    }
    const unavailableAfterOutcome = this.getSessionUnavailableReason(input.sessionId);
    if (unavailableAfterOutcome) {
      return { allowed: false, scope: 'once', reason: unavailableAfterOutcome };
    }

    if (outcome.approved) {
      this.markTurnExecutedTool(input.sessionId, input.turnId);
    }

    const grantedNetworkOnce = outcome.approved && outcome.allowNetworkOnce === true;
    return {
      allowed: outcome.approved,
      scope: reachesProduct || hasTaintFindings || grantedNetworkOnce ? 'once' : outcome.scope,
      reason: outcome.approved
        ? (grantedNetworkOnce ? 'Approved once with network by owner.' : 'Approved by owner.')
        : 'Denied by owner.',
      ...hookExtras,
      ...(grantedNetworkOnce
        ? { isolateNetwork: false, allowNetworkOnce: true }
        : outcome.approved
          ? networkFor(decision.isolateNetwork)
          : {}),
      ...(outcome.ownerApproval !== undefined ? { ownerApproval: outcome.ownerApproval } : {}),
    };
  }

  /**
   * Put a request of an external program in front of the user and wait for the answer. The program
   * decides what needs asking, so no hook, rule or decision model answers here.
   */
  async askOwner(input: AskOwnerInput): Promise<AskOwnerResult> {
    if (this.disposed || this.sink.isClosed()) {
      return { allowed: false, scope: 'once', reason: 'Session engine disposed' };
    }
    const unavailable = this.getSessionUnavailableReason(input.sessionId);
    if (unavailable) {
      return { allowed: false, scope: 'once', reason: unavailable };
    }
    if (input.signal?.aborted) {
      return { allowed: false, scope: 'once', reason: 'Approval request cancelled before evaluation' };
    }
    const extraSecrets = this.secretValuesProvider?.();
    const redact = (text: string): string => redactLocalText(text, extraSecrets);
    // Result hooks read what the call was, so it is kept the same way as for a gated call.
    const metaKey = SessionEngine.toolMetaKey(input.sessionId, input.turnId, input.callId);
    const prev = this.activeToolMeta.get(metaKey);
    const rawCommand = input.detailKind === 'command' ? input.detail : prev?.rawCommand;
    const toolCwd = input.folder ?? prev?.toolCwd;
    this.activeToolMeta.set(metaKey, {
      toolName: prev?.toolName ?? input.toolName,
      riskClass: input.riskClass,
      ...(prev?.callDetail !== undefined ? { callDetail: prev.callDetail } : {}),
      ...(rawCommand !== undefined ? { rawCommand } : {}),
      ...(toolCwd !== undefined ? { toolCwd } : {}),
      startedAt: prev?.startedAt ?? Date.now(),
    });
    if (this.activeToolMeta.size > 1_000) {
      const oldest = this.activeToolMeta.keys().next().value;
      if (oldest !== undefined) this.activeToolMeta.delete(oldest);
    }
    const questions = input.questions?.map((q): ApprovalQuestion => ({
      ...q,
      ...(q.header !== undefined ? { header: redact(q.header) } : {}),
      question: redact(q.question),
      options: q.options.map((o) => ({
        label: redact(o.label),
        ...(o.description !== undefined ? { description: redact(o.description) } : {}),
      })),
    }));
    const approval: ApprovalRecord = {
      id: randomUUID(),
      sessionId: input.sessionId,
      turnId: input.turnId,
      callId: input.callId,
      toolName: input.toolName,
      riskClass: input.riskClass,
      summary: redact(input.summary),
      ...(input.detail ? { detail: cutCardDetail(redact(input.detail)) } : {}),
      ...(input.detailKind ? { detailKind: input.detailKind } : {}),
      ...(input.folder ? { folder: redact(input.folder) } : {}),
      ...(input.reason ? { reason: redact(input.reason) } : {}),
      askedBy: redact(input.askedBy),
      scopes: [...input.scopes],
      ...(questions ? { questions } : {}),
      status: 'pending',
      createdAt: Date.now(),
    };
    const outcome = await this.waitForOwner(
      approval,
      {
        sessionId: input.sessionId,
        turnId: input.turnId,
        toolName: input.toolName,
        riskClass: input.riskClass,
        workspaceRoot: input.folder ?? '',
        hasCommands: false,
        hasRawCommandUnverifiable: false,
        reachesProduct: false,
        external: true,
        scopes: input.scopes,
        outlivesTurn: input.outlivesTurn,
      },
      input.signal,
    );
    if (this.disposed || this.sink.isClosed()) {
      return { allowed: false, scope: 'once', reason: 'Session engine disposed' };
    }
    const unavailableAfter = this.getSessionUnavailableReason(input.sessionId);
    if (unavailableAfter) {
      return { allowed: false, scope: 'once', reason: unavailableAfter };
    }
    if (outcome.approved) {
      this.markTurnExecutedTool(input.sessionId, input.turnId);
    }
    return {
      allowed: outcome.approved,
      scope: outcome.scope,
      reason: outcome.approved ? 'Approved by owner.' : 'Denied by owner.',
      ...(outcome.answers !== undefined ? { answers: outcome.answers } : {}),
    };
  }

  /** Show an open card and wait for its answer, or for the turn that made it to end. */
  private async waitForOwner(
    approval: ApprovalRecord,
    fields: PendingApprovalFields,
    signal: AbortSignal | undefined,
  ): Promise<OwnerOutcome> {
    let parkedEffectId: number | undefined;
    try {
      return await new Promise<OwnerOutcome>((resolve) => {
        const onAbort = (): void => {
          if (!this.pendingApprovals.has(approval.id)) return;
          this.pendingApprovals.delete(approval.id);
          try {
            if (!this.disposed && !this.sink.isClosed() && this.sink.getApproval(approval.id)?.status === 'pending') {
              this.sink.commit([{
                event: {
                  type: 'approval.resolved',
                  approval: {
                    ...approval,
                    status: 'denied',
                    decisionReason: 'Turn cancelled before approval',
                    resolvedAt: Date.now(),
                  },
                },
                sessionId: approval.sessionId,
              }]);
            }
          } catch {
            // Ignore teardown/closed-sink commit errors so the waiting call always settles.
          } finally {
            resolve({ approved: false, scope: 'once' });
          }
        };
        // Register pending approval BEFORE emitting `approval.requested` so synchronous EventSink subscribers
        // can resolve immediately without racing the promise listener.
        this.pendingApprovals.set(approval.id, {
          ...fields,
          resolve: (val) => {
            signal?.removeEventListener('abort', onAbort);
            resolve(val);
          },
          detachAbort: () => {
            signal?.removeEventListener('abort', onAbort);
          },
        });
        try {
          this.sink.commit([{ event: { type: 'approval.requested', approval }, sessionId: approval.sessionId }]);
        } catch {
          this.pendingApprovals.delete(approval.id);
          signal?.removeEventListener('abort', onAbort);
          resolve({ approved: false, scope: 'once' });
          return;
        }
        if (!this.pendingApprovals.has(approval.id)) {
          return;
        }
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        // Release this turn's outbox concurrency slot while suspended waiting for human approval
        // so other sessions are never stalled behind turns awaiting owner input.
        parkedEffectId = this.releaseConcurrencySlotForApprovalWait(approval.sessionId, approval.turnId);
      });
    } finally {
      this.restoreConcurrencySlotAfterApprovalWait(parkedEffectId);
    }
  }

  resolveApproval(
    approvalId: string,
    approved: boolean,
    options?: {
      readonly scope?: ApprovalScope | undefined;
      readonly reason?: string | undefined;
      readonly allowNetworkOnce?: boolean | undefined;
      /** One per question of the card, in order. Handed to the program that asked and never stored. */
      readonly answers?: readonly ApprovalAnswer[] | undefined;
    },
  ): ApprovalRecord | undefined {
    const existing = this.sink.getApproval(approvalId);
    if (!existing || existing.status !== 'pending') return undefined;
    const pending = this.pendingApprovals.get(approvalId);
    const sessionUnavailableReason = this.getSessionUnavailableReason(existing.sessionId);
    const sessionClosed = sessionUnavailableReason !== undefined;
    const effectiveApproved = approved && !sessionClosed;
    const external = pending?.external === true;
    const allowNetworkOnce = effectiveApproved && !external && options?.allowNetworkOnce === true;
    const requestedScope: ApprovalScope = sessionClosed || allowNetworkOnce ? 'once' : (options?.scope ?? 'once');
    // An external program keeps its own memory of an answer: it gets the scope its card offers.
    const offered: readonly ApprovalScope[] = !pending
      ? []
      : external
        ? (pending.scopes ?? ['once'])
        : allowedApprovalScopes(pending);
    // A yes is never turned into a wider one than was asked for; the card stays open.
    if (effectiveApproved && external && !offered.includes(requestedScope) && !offered.includes('once')) {
      throw new Error('This agent offers only a lasting approval.');
    }
    const answers = effectiveApproved && existing.questions
      ? answeredQuestions(existing.questions, options?.answers ?? [])
      : undefined;
    // Detach abort listener and remove from pendingApprovals BEFORE persisting policy rules or
    // committing `approval.resolved` so a synchronous subscriber cancelling/deleting the session
    // cannot re-entrantly fire `onAbort` and overwrite the resolved approval record.
    if (pending) {
      this.pendingApprovals.delete(approvalId);
      pending.detachAbort();
    }
    // A no to a tool GoodVibes runs is remembered as asked, except where nothing is ever remembered.
    const narrowed = external || effectiveApproved
      ? !offered.includes(requestedScope)
      : Boolean(pending?.reachesProduct || pending?.hasTaintFindings);
    const effectiveScope: ApprovalScope = !pending || sessionClosed || allowNetworkOnce || narrowed
      ? 'once'
      : requestedScope;
    const safePathPrefix = pending
      ? normalizeRememberedPathPrefix(pending.pathPrefix, pending.workspaceRoot)
      : undefined;
    if (pending && !external && !sessionClosed && effectiveScope !== 'once' && !pending.reachesProduct && !pending.hasTaintFindings) {
      this.policy.remember({
        scope: effectiveScope,
        sessionId: pending.sessionId,
        workspaceRoot: pending.workspaceRoot,
        toolName: pending.toolName,
        ...(pending.commandPrefix ? { commandPrefix: pending.commandPrefix } : {}),
        ...(safePathPrefix ? { pathPrefix: safePathPrefix } : {}),
        action: effectiveApproved ? 'allow' : 'deny',
      });
    }
    let ownerApproval: OwnerApproval | undefined;
    if (pending && effectiveApproved && pending.hasTaintFindings && pending.outgoingFields) {
      ownerApproval = grantOwnerApproval({
        action: pending.toolName,
        sessionId: pending.sessionId,
        fields: pending.outgoingFields,
      });
      checkOwnerApproval(ownerApproval, {
        action: pending.toolName,
        sessionId: pending.sessionId,
        fields: pending.outgoingFields,
        consume: true,
      });
    }
    const decisionReason = sessionClosed ? (options?.reason ?? sessionUnavailableReason) : options?.reason;
    const resolved: ApprovalRecord = {
      ...existing,
      status: effectiveApproved ? 'approved' : 'denied',
      scope: effectiveScope,
      ...(decisionReason ? { decisionReason } : {}),
      resolvedAt: Date.now(),
    };
    this.sink.commit([{ event: { type: 'approval.resolved', approval: resolved }, sessionId: existing.sessionId }]);
    if (pending && !external) {
      try {
        this.approvalTruthCallback?.({
          decisionId: pending.decisionId,
          approved: effectiveApproved,
          toolName: pending.toolName,
          sessionId: pending.sessionId,
        });
      } catch { /* never let decision-log telemetry fail approval resolution */ }
    }
    pending?.resolve({
      approved: effectiveApproved,
      scope: effectiveScope,
      ...(ownerApproval !== undefined ? { ownerApproval } : {}),
      ...(allowNetworkOnce ? { allowNetworkOnce: true } : {}),
      ...(answers ? { answers } : {}),
    });
    return resolved;
  }

  /** Fork an existing session (copying messages up to an optional anchor message ID) into a true child branch session. */
  forkSession(
    sourceSessionId: string,
    options?: {
      readonly title?: string | undefined;
      readonly upToMessageId?: string | undefined;
      readonly worktreePath?: string | undefined;
      readonly branchName?: string | undefined;
    },
  ): SessionRecord {
    const src = this.sink.getSession(sourceSessionId);
    if (!src) throw new Error(`Session not found: ${sourceSessionId}`);
    this.sink.flushStreamingDeltas();
    const srcMessages = this.sink.listMessages(sourceSessionId);
    let anchorIdx = srcMessages.length - 1;
    if (options?.upToMessageId !== undefined) {
      anchorIdx = srcMessages.findIndex((m) => m.id === options.upToMessageId);
      if (anchorIdx === -1) throw new Error(`Anchor message not found in session ${sourceSessionId}: ${options.upToMessageId}`);
    }
    const resolvedWorktreePath = options?.worktreePath !== undefined ? options.worktreePath.trim() : src.worktreePath;
    const resolvedBranchName = options?.branchName !== undefined ? options.branchName.trim() : src.branchName;
    const forked = this.createSession({
      projectId: src.projectId,
      parentSessionId: src.id,
      title: options?.title?.trim() || `${src.title} (fork)`,
      driverId: src.driverId,
      ...(src.model !== undefined ? { model: src.model } : {}),
      ...(resolvedWorktreePath ? { worktreePath: resolvedWorktreePath } : {}),
      ...(resolvedBranchName ? { branchName: resolvedBranchName } : {}),
    });
    const extraSecrets = this.secretValuesProvider?.();
    const idMap = new Map<string, string>();
    const copied: MessageRecord[] = [];
    for (let i = 0; i <= anchorIdx; i += 1) {
      const m = srcMessages[i]!;
      const newId = randomUUID();
      idMap.set(m.id, newId);
      const remappedParentId = (m.parentId ? idMap.get(m.parentId) : undefined) ?? (i > 0 ? copied[i - 1]!.id : undefined);
      const { parentId: _oldParent, ...rest } = m;
      copied.push({
        ...rest,
        id: newId,
        sessionId: forked.id,
        ...(remappedParentId ? { parentId: remappedParentId } : {}),
        content: redactLocalText(m.content, extraSecrets),
        ...(m.thinking !== undefined ? { thinking: redactLocalText(m.thinking, extraSecrets) } : {}),
        ...(m.parts ? {
          parts: [...endRunsInCopy(
            movePartsForCleaning(m.parts, m.content, m.thinking ?? '', (text) => redactLocalText(text, extraSecrets)),
            forked.createdAt,
          )],
        } : {}),
        deliveryState: m.deliveryState === 'streaming' ? 'cancelled' : m.deliveryState,
      });
    }
    const forkedResult: SessionRecord = src.activeLeafId && copied.length > 0
      ? { ...forked, activeLeafId: copied[copied.length - 1]!.id }
      : forked;
    if (copied.length > 0) {
      const forkEvents: Array<{ readonly event: Parameters<EventSink['commit']>[0][number]['event']; readonly sessionId: string }> =
        copied.map((message) => ({ event: { type: 'message.upserted' as const, message }, sessionId: forked.id }));
      if (forkedResult.activeLeafId) forkEvents.push({ event: { type: 'session.updated', session: forkedResult }, sessionId: forked.id });
      this.sink.commit(forkEvents);
      this.sink.copyToolOutputs(sourceSessionId, forked.id);
      this.sink.copyNotes(sourceSessionId, forked.id, idMap);
    }
    // Propagate untrusted-content exposure, retained taint ledger, AND security sessionOverrides (including monotonic turnInputParty pin & permissionMode)
    const srcOverrides = this.getSessionOverrides(sourceSessionId);
    if (srcOverrides && Object.keys(srcOverrides).length > 0) this.setSessionOverrides(forked.id, srcOverrides);
    this.policy.exposure.inherit(sourceSessionId, forked.id);
    this.policy.taintLedger.inherit(sourceSessionId, forked.id);
    return forkedResult;
  }

  /** Keep text the app showed in a session, without the secrets in it. */
  addNote(note: { readonly sessionId: string; readonly id: string; readonly text: string; readonly tone: SessionNote['tone'] }): void {
    const text = redactTextPreservingLines(note.text, this.secretValuesProvider?.());
    const left = text.length - MAX_SESSION_NOTE_CHARS;
    this.sink.addNote({
      sessionId: note.sessionId,
      id: note.id,
      tone: note.tone,
      text: left > 0 ? `${text.slice(0, MAX_SESSION_NOTE_CHARS)}\n… ${left.toLocaleString('en-US')} characters not kept …` : text,
    });
  }

  recordCheckpoint(checkpoint: CheckpointRecord): void {
    this.sink.commit([{ event: { type: 'checkpoint.created', checkpoint }, sessionId: checkpoint.sessionId }]);
  }

  upsertFleetNode(node: FleetNodeRecord): void {
    this.sink.commit([{ event: { type: 'fleet.upserted', node }, sessionId: node.sessionId }]);
  }

  removeFleetNode(nodeId: string): void {
    this.sink.commit([{ event: { type: 'fleet.removed', nodeId } }]);
  }

  // -------------------------------------------------------------------------
  // Outbox EffectWorker (extensible handlers + bounded concurrency + backoff + DLQ)
  // -------------------------------------------------------------------------

  /** Register a custom outbox effect handler for a non-built-in `kind`. */
  registerOutboxHandler(
    kind: string,
    handler: OutboxEffectHandler,
    opts?: OutboxHandlerOptions,
  ): () => void {
    const normalized = kind.trim();
    if (!normalized) {
      throw new Error('Outbox handler kind must be non-empty');
    }
    if (normalized === 'run_turn') {
      throw new Error('Cannot override built-in "run_turn" outbox handler');
    }
    const entry = {
      handler,
      replayClass: opts?.replayClass ?? ('process_bound' as const),
    };
    this.outboxHandlers.set(normalized, entry);
    if (!this.bootDrainDeferred) {
      void this.drainOutbox();
    }
    return () => {
      if (this.outboxHandlers.get(normalized) === entry) {
        this.outboxHandlers.delete(normalized);
      }
    };
  }

  /** Unregister a previously registered custom outbox effect handler. */
  unregisterOutboxHandler(kind: string): boolean {
    return this.outboxHandlers.delete(kind.trim());
  }

  /** Return true when a handler (or built-in `turnExecutor` for `run_turn`) is currently registered for `kind`. */
  hasOutboxHandler(kind: string): boolean {
    const normalized = kind.trim();
    if (!normalized) return false;
    if (normalized === 'run_turn') return Boolean(this.turnExecutor);
    return this.outboxHandlers.has(normalized);
  }

  /** Return true while startup outbox draining is still held by `deferOutboxDrain`. */
  isOutboxDrainDeferred(): boolean {
    return this.bootDrainDeferred;
  }

  /**
   * Lift the startup outbox drain hold (when constructed with `deferOutboxDrain: true`)
   * and trigger an immediate drain of claimable pending outbox rows.
   */
  startOutboxDrain(): Promise<void> {
    this.bootDrainDeferred = false;
    return this.drainOutbox();
  }

  /** Enqueue a durable outbox side effect and wake the EffectWorker. */
  enqueueOutboxEffect(
    kind: string,
    payload: Record<string, unknown>,
    opts?: EnqueueOutboxEffectOptions,
  ): number {
    const normalized = kind.trim();
    if (!normalized) {
      throw new Error('Outbox effect kind must be non-empty');
    }
    const replayClass: OutboxReplayClass =
      opts?.replayClass
      ?? this.outboxHandlers.get(normalized)?.replayClass
      ?? 'process_bound';
    const id = this.sink.enqueueOutboxEffect(
      {
        kind: normalized,
        payload,
        ...(opts?.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
        replayClass,
        ...(opts?.maxAttempts !== undefined ? { maxAttempts: opts.maxAttempts } : {}),
      },
      opts?.eventSeq,
    );
    void this.drainOutbox();
    return id;
  }

  /** List dead-letter outbox rows with dynamic vault secret redaction applied. */
  listDeadLetterOutbox(limit = 50): OutboxRow[] {
    return this.sink.listDeadLetterOutbox(limit, this.secretValuesProvider?.());
  }

  /** List `process_bound` outbox rows in `'unknown'` status after an unclean daemon restart. */
  listUnknownOutboxRows(limit = 50): OutboxRow[] {
    return this.sink.listUnknownOutboxRows(limit, this.secretValuesProvider?.());
  }

  /** Resolve an `'unknown'` outbox row by re-queuing (and draining) or abandoning it. */
  resolveUnknownOutboxRow(id: number, resolution: 'requeue' | 'abandon'): boolean {
    const ok = this.sink.resolveUnknownOutboxRow(id, resolution);
    if (ok && resolution === 'requeue') {
      void this.drainOutbox();
    }
    return ok;
  }

  private computeOutboxExcludeKinds(): readonly string[] | undefined {
    if (!this.skipUnregisteredOutboxKinds) {
      return this.turnExecutor ? undefined : ['run_turn'];
    }
    const excluded = new Set<string>();
    if (!this.turnExecutor) {
      excluded.add('run_turn');
    }
    try {
      const pendingKinds = this.sink.db
        .query<{ kind: string }, []>("SELECT DISTINCT kind FROM outbox WHERE status = 'pending'")
        .all();
      for (const { kind } of pendingKinds) {
        if (!this.hasOutboxHandler(kind)) {
          excluded.add(kind);
        }
      }
    } catch {
      // Ignore if DB is closing; fall back to turnExecutor check above
    }
    return excluded.size > 0 ? [...excluded] : undefined;
  }

  private scheduleNextOutboxWakeup(): void {
    if (this.disposed || this.bootDrainDeferred || this.sink.isClosed()) return;
    // Never spin-poll when all concurrency slots are occupied; `.finally()` triggers drainOutbox() on completion
    if (this.activeRunningSlotCount() >= this.maxConcurrentEffects) return;
    const excludeKinds = this.computeOutboxExcludeKinds();
    const delayMs = this.sink.getNextOutboxDelayMs(
      Date.now(),
      excludeKinds ? { excludeKinds } : undefined,
    );
    if (delayMs === null) return;
    if (this.outboxRetryTimer) {
      clearTimeout(this.outboxRetryTimer);
      this.outboxRetryTimer = null;
    }
    this.outboxRetryTimer = setTimeout(() => {
      this.outboxRetryTimer = null;
      void this.drainOutbox();
    }, Math.max(1, delayMs));
    unrefTimer(this.outboxRetryTimer);
  }

  private computeOutboxBackoffMs(attempts: number): number {
    if (this.outboxRetryBaseMs === 0) return 0;
    const raw = this.outboxRetryBaseMs * (2 ** Math.max(0, attempts - 1));
    return Math.min(this.outboxRetryMaxMs, raw);
  }

  async drainOutbox(): Promise<void> {
    if (this.bootDrainDeferred) return;
    return runDetachedFromAsyncContext(() => this.drainOutboxDetached());
  }

  private async drainOutboxDetached(): Promise<void> {
    if (this.disposed || this.bootDrainDeferred || this.sink.isClosed() || this.drainingOutbox) return;
    this.drainingOutbox = true;
    try {
      while (!this.disposed && !this.bootDrainDeferred && !this.sink.isClosed()) {
        const capacity = this.maxConcurrentEffects - this.activeRunningSlotCount();
        if (capacity <= 0) break;
        const excludeKinds = this.computeOutboxExcludeKinds();
        const claimOpts = excludeKinds ? { excludeKinds } : undefined;
        const rows = this.sink.claimPendingOutbox(capacity, Date.now(), claimOpts);
        if (rows.length === 0) break;
        for (const row of rows) {
          this.activeEffectIds.add(row.id);
          void runDetachedFromAsyncContext(() => this.runEffectRow(row)).finally(() => {
            this.activeEffectIds.delete(row.id);
            this.approvalWaitingEffectIds.delete(row.id);
            this.approvalWaitCountsByEffectId.delete(row.id);
            if (!this.disposed && !this.bootDrainDeferred && !this.sink.isClosed()) {
              void this.drainOutbox();
            }
          });
        }
      }
      this.scheduleNextOutboxWakeup();
    } finally {
      this.drainingOutbox = false;
    }
  }

  private async runCustomEffectRow(row: OutboxRow): Promise<void> {
    const registered = this.outboxHandlers.get(row.kind);
    if (!registered) {
      if (this.skipUnregisteredOutboxKinds) {
        // Handler was unregistered concurrently (e.g. opt-in module disabled); release claim without burning attempts or dead-lettering.
        try {
          this.sink.db
            .query("UPDATE outbox SET status = 'pending', attempts = MAX(0, attempts - 1), owner_epoch = NULL WHERE id = ? AND status = 'running'")
            .run(row.id);
        } catch {
          // Ignore if DB is closing
        }
        return;
      }
      const errMsg = `No outbox handler registered for kind "${row.kind}"`;
      const outcome = this.sink.retryOrDeadLetterOutbox(
        row.id,
        errMsg,
        this.computeOutboxBackoffMs(row.attempts),
      );
      if (outcome.status === 'pending') {
        this.scheduleNextOutboxWakeup();
      }
      return;
    }
    try {
      await registered.handler(row);
      if (this.disposed || this.sink.isClosed()) return;
      this.sink.markOutboxDone(row.id);
    } catch (error) {
      if (this.disposed || this.sink.isClosed()) return;
      const rawErrMsg = error instanceof Error ? error.message : String(error);
      const errMsg = redactLocalText(rawErrMsg, this.secretValuesProvider?.() ?? []);
      if (isTransientEffectError(error)) {
        const outcome = this.sink.retryOrDeadLetterOutbox(
          row.id,
          errMsg,
          this.computeOutboxBackoffMs(row.attempts),
        );
        if (outcome.status === 'pending') {
          this.scheduleNextOutboxWakeup();
        }
      } else {
        this.sink.deadLetterOutbox(row.id, errMsg);
      }
    }
  }

  private async runEffectRow(row: OutboxRow): Promise<void> {
    if (row.kind !== 'run_turn') {
      await this.runCustomEffectRow(row);
      return;
    }
    if (!this.turnExecutor) {
      this.sink.markOutboxDone(row.id);
      return;
    }
    const sessionId = String(row.payload['sessionId'] ?? '');
    const turnId = String(row.payload['turnId'] ?? '');
    const userMessageId = String(row.payload['userMessageId'] ?? '');
    const assistantMessageId = String(row.payload['assistantMessageId'] ?? '');
    const prompt = String(row.payload['prompt'] ?? '');
    const explicitOwnerTurn = row.payload['explicitOwnerTurn'] === true;
    const rawAtts = row.payload['attachments'];
    const attachments = Array.isArray(rawAtts) ? (rawAtts as AttachmentRecord[]) : undefined;
    const continuation = readTurnContinuation(row.payload['continuation']);
    const session = this.sink.getSession(sessionId);
    if (!session || session.status === 'closed' || session.status === 'suspended' || session.activeTurnId !== turnId) {
      this.sink.markOutboxDone(row.id);
      return;
    }
    // Register AbortController BEFORE awaiting async onPreTurn so cancelTurn/deleteSession always signals cleanly
    const controller = new AbortController();
    const turnKey = SessionEngine.turnKey(sessionId, turnId);
    this.activeAbortControllers.set(sessionId, { turnId, controller });
    this.activeTurnEffectIds.set(turnKey, row.id);
    try {
      let effectivePrompt = prompt;
      if (this.lifecycleHooks?.onPreTurn) {
        try {
          const project = this.sink.listProjects().find((p) => p.id === session.projectId);
          const hookRes = await this.lifecycleHooks.onPreTurn({
            sessionId,
            turnId,
            prompt,
            cwd: session.worktreePath ?? project?.path ?? '',
          });
          if (this.disposed || this.sink.isClosed()) return;
          const liveAfterHook = this.sink.getSession(sessionId);
          if (controller.signal.aborted || !liveAfterHook || liveAfterHook.status === 'closed' || liveAfterHook.status === 'suspended' || liveAfterHook.activeTurnId !== turnId) {
            if (liveAfterHook?.status === 'suspended') {
              this.settleSuspendedTurnMessage(sessionId, turnId, assistantMessageId, false);
            } else if (liveAfterHook && liveAfterHook.status !== 'closed' && liveAfterHook.activeTurnId === turnId) {
              this.settleTurnCancelled(sessionId, turnId, assistantMessageId, '');
            }
            this.sink.markOutboxDone(row.id);
            return;
          }
          if (!hookRes.allow || hookRes.decision === 'deny') {
            this.settleTurnFailed(sessionId, turnId, assistantMessageId, hookRes.reason ?? 'Blocked by pre-turn hook');
            this.sink.markOutboxDone(row.id);
            return;
          }
          if (hookRes.updatedInput && typeof hookRes.updatedInput['prompt'] === 'string' && hookRes.updatedInput['prompt'].trim()) {
            effectivePrompt = hookRes.updatedInput['prompt'];
          }
          if (hookRes.additionalContext?.trim()) {
            effectivePrompt = `[Pre-Turn Hook Context]\n${hookRes.additionalContext.trim()}\n\n${effectivePrompt}`;
          }
        } catch (err) {
          if (this.disposed || this.sink.isClosed()) return;
          const liveAfterErr = this.sink.getSession(sessionId);
          if (liveAfterErr?.status === 'suspended') {
            this.settleSuspendedTurnMessage(sessionId, turnId, assistantMessageId, false);
          } else if (liveAfterErr && liveAfterErr.status !== 'closed' && liveAfterErr.activeTurnId === turnId) {
            if (controller.signal.aborted) {
              this.settleTurnCancelled(sessionId, turnId, assistantMessageId, '');
            } else {
              this.settleTurnFailed(sessionId, turnId, assistantMessageId, `Pre-turn hook error: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
          this.sink.markOutboxDone(row.id);
          return;
        }
      }
      await this.turnExecutor({
        session,
        turnId,
        userMessageId,
        assistantMessageId,
        prompt: effectivePrompt,
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
        explicitOwnerTurn,
        ...(continuation ? { continuation } : {}),
        signal: controller.signal,
      });
      if (this.disposed || this.sink.isClosed()) return;
      const afterExec = this.sink.getSession(sessionId);
      if (afterExec?.status === 'suspended') {
        this.settleSuspendedTurnMessage(sessionId, turnId, assistantMessageId, false);
        const existingFleet = this.sink.listFleetNodes().find((n) => n.id === `session:${sessionId}`);
        if (existingFleet?.status === 'running') {
          this.sink.commit([this.buildSessionFleetUpsertEvent(sessionId, 'waiting').entry]);
        }
      } else if (afterExec && afterExec.status !== 'closed' && afterExec.activeTurnId === turnId) {
        this.flushStreamScrubbers(sessionId, turnId, assistantMessageId, true);
        const accumulated = this.sink.getMessage(assistantMessageId)?.content ?? '';
        if (controller.signal.aborted) this.settleTurnCancelled(sessionId, turnId, assistantMessageId, accumulated);
        else this.settleTurnCompleted(sessionId, turnId, assistantMessageId, accumulated);
      }
      this.sink.markOutboxDone(row.id);
    } catch (error) {
      if (this.disposed || this.sink.isClosed()) return;
      const rawErrMsg = error instanceof Error ? error.message : String(error);
      const errMsg = redactLocalText(rawErrMsg, this.secretValuesProvider?.() ?? []);
      const current = this.sink.getSession(sessionId);
      // Aborted, closed, or superseded turns must NEVER be re-queued as pending
      if (controller.signal.aborted || !current || current.status === 'closed' || current.status === 'suspended' || current.activeTurnId !== turnId) {
        if (current?.status === 'suspended') {
          this.settleSuspendedTurnMessage(sessionId, turnId, assistantMessageId, false);
          const existingFleet = this.sink.listFleetNodes().find((n) => n.id === `session:${sessionId}`);
          if (existingFleet?.status === 'running') {
            this.sink.commit([this.buildSessionFleetUpsertEvent(sessionId, 'waiting').entry]);
          }
        } else if (controller.signal.aborted && current && current.status !== 'closed' && current.activeTurnId === turnId) {
          this.flushStreamScrubbers(sessionId, turnId, assistantMessageId, true);
          const partial = this.sink.getMessage(assistantMessageId)?.content ?? '';
          this.settleTurnCancelled(sessionId, turnId, assistantMessageId, partial);
        }
        this.sink.markOutboxDone(row.id);
        return;
      }
      // Never automatically rerun an entire turn after any tool has already been gated/emitted/executed,
      // because repeating the turn would duplicate non-idempotent tool side effects.
      const hasExecutedTools =
        this.turnsWithExecutedTools.has(SessionEngine.turnKey(sessionId, turnId))
        || ((this.sink.getMessage(assistantMessageId)?.tools?.length ?? 0) > 0);
      const isRetryable = isTransientEffectError(error) && !hasExecutedTools;
      if (isRetryable) {
        const outcome = this.sink.retryOrDeadLetterOutbox(
          row.id,
          errMsg,
          this.computeOutboxBackoffMs(row.attempts),
        );
        if (outcome.status === 'pending') {
          this.denyPendingApprovalsForTurn(sessionId, turnId, 'Turn attempt failed and will retry');
          this.clearStreamScrubbersForTurn(sessionId, turnId);
          this.scrubPersistedStreamArtifacts(sessionId, turnId, assistantMessageId, false);
          this.sink.resetAssistantMessageForRetry(sessionId, turnId, userMessageId, assistantMessageId, current.driverId);
          this.scheduleNextOutboxWakeup();
          return;
        }
      } else {
        this.sink.deadLetterOutbox(row.id, errMsg);
      }
      const after = this.sink.getSession(sessionId);
      if (after?.activeTurnId === turnId) {
        this.settleTurnFailed(sessionId, turnId, assistantMessageId, errMsg);
      }
    } finally {
      if (this.activeTurnEffectIds.get(turnKey) === row.id) {
        this.activeTurnEffectIds.delete(turnKey);
      }
      this.approvalWaitingEffectIds.delete(row.id);
      this.approvalWaitCountsByEffectId.delete(row.id);
      this.clearStreamScrubbersForTurn(sessionId, turnId);
      this.clearToolMetaForTurn(sessionId, turnId);
      if (this.activeAbortControllers.get(sessionId)?.controller === controller) this.activeAbortControllers.delete(sessionId);
      if (!controller.signal.aborted) {
        try { controller.abort(); } catch { /* ignore abort listener errors */ }
      }
    }
  }
}

function isTransientEffectError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if ('retryable' in error && (error as { retryable?: unknown }).retryable === true) return true;
  const code = 'code' in error && typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : '';
  return code === 'SQLITE_BUSY' || code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'EAGAIN';
}
