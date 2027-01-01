import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  acpModel,
  acpSelection,
  APPROVAL_SCOPES,
  boundToolOutput,
  CHAT_IS_CLOSED,
  describeToolOutput,
  endedInCopy,
  goingOn,
  MAX_SESSION_NOTE_CHARS,
  modelSettingKey,
  noSuchChat,
  noSuchMessage,
  OptionValueSchema,
  permissionModeToAutonomyLevel,
  whyNotIdle,
  type ApprovalAnswer,
  type ApprovalChange,
  type ApprovalDetailKind,
  type ApprovalQuestion,
  type ApprovalRecord,
  type ApprovalScope,
  type AttachmentRecord,
  type AutonomyLevel,
  type CheckpointRecord,
  type Cost,
  type DescribeCall,
  type DriverId,
  type FleetNodeRecord,
  type LookAhead,
  type MessageRecord,
  type OptionValue,
  type OwnTurnReason,
  type PermissionMode,
  type ProjectRecord,
  type QueuedMessageRecord,
  type RiskClass,
  type SessionNote,
  type SessionRecord,
  type SessionWorkspaceRoot,
  type ToolActivitySummary,
  type ToolOutput,
  type TurnUsage,
  unrefTimer,
  answerProblem,
  firstChars,
  isWaitRow,
  PLACE_WAIT,
  RefusedError,
  ruleNoteId,
  waitRowId,
} from '@goodvibes/contracts';
import {
  checkOwnerApproval,
  extractOutgoingTaintSpecForTool,
  grantOwnerApproval,
  keptAnswerFor,
  modelFailureText,
  pastModelFailure,
  PolicyGate,
  runsOnAnotherMachine,
  type KeptAnswer,
  type OwnerApproval,
  type RequestContext,
  type RuleWarning,
  type TurnInputParty,
} from '@goodvibes/policy';
import { fitsPattern, isDiskFull, rest, withReason } from '@goodvibes/sandbox';
import { readTurnContinuation, type CommitEntry, type CutOffTurn, type EventSink, type OutboxLine, type OutboxReplayClass, type OutboxRow, type TurnContinuation } from './event-sink.ts';
import { branchLeftOf } from './orphaned-branches.ts';
import { copyContextEdits, copyTurns, keysOfTurns, withNewName, type Renamed } from './model-conversation.ts';
import { hasSameLevels, ownLevelsIn } from './session-level-overrides.ts';
import { readOwnTurn, storedOwnTurn, type OwnTurnOwner, type OwnTurnRequest } from './unprompted-turns.ts';
import { GO_ON_AFTER_PAUSE, PausedTurns } from './paused-turns.ts';
import { ReplyParts, type ReplyPart } from './reply-parts.ts';
import { BEFORE_FIRST_MESSAGE } from './session-tree-and-durable.ts';
import { withNothingHidden, withUnseenNamed } from './hidden-character-escape.ts';
import { VERY_LONG_CHARS } from './event-storage.ts';
import { copyToolMemory } from './tool-memory.ts';
import { HERE, type MessageForElsewhere, type PlaceOfTurn, type SentBy, type TurnsElsewhere } from './remote-turn-routing.ts';

/**
 * Clean module-load AsyncLocalStorage snapshot used to detach global outbox draining
 * (`drainOutbox` -> `runEffectRow`) from whatever caller ALS context triggered `sendMessage`
 * (e.g. a workflow step's `workflowCallStack` or an HTTP/WS request's `requestPrincipalStorage`).
 */
const runDetachedFromAsyncContext = AsyncLocalStorage.snapshot();

/** How much of the user's own messages the decision model gets at High, newest first. */
const MAX_REQUEST_CHARS = 4_000;

const MAX_CARD_DETAIL_CHARS = 100_000;

/** A card keeps the start of a very long detail and says that the rest was cut. */
function cutCardDetail(detail: string): string {
  if (detail.length <= MAX_CARD_DETAIL_CHARS) return detail;
  return `${firstChars(detail, MAX_CARD_DETAIL_CHARS)}\n[cut: ${detail.length - MAX_CARD_DETAIL_CHARS} more characters]`;
}

/** The same for what a call changes in files, with how many lines are missing. */
function changeOnCard(change: ToolOutput): ApprovalChange {
  const { text, path } = boundToolOutput(change, MAX_CARD_DETAIL_CHARS);
  const { lines, added = 0, removed = 0 } = describeToolOutput(change);
  const leftOut = text.length < change.text.length ? Math.max(1, lines - describeToolOutput({ ...change, text }).lines) : 0;
  return { text, ...(path ? { path } : {}), added, removed, ...(leftOut > 0 ? { leftOut } : {}) };
}

/**
 * The answers as the program gets them: only choices the question offers, one unless it takes
 * several, and typed text, as it was typed, where it is allowed. A required question without either fails.
 */
function answeredQuestions(
  questions: readonly ApprovalQuestion[],
  answers: readonly ApprovalAnswer[],
): ApprovalAnswer[] {
  return questions.map((question, index) => {
    const answer = answers[index];
    const chosen = [...new Set(answer?.options ?? [])].filter((option) => option < question.options.length);
    const options = question.multiSelect ? chosen : chosen.slice(0, 1);
    const text = question.allowText || question.options.length === 0 ? answer?.text : undefined;
    const taken = { options, ...(text?.trim() ? { text } : {}) };
    const problem = answerProblem(question, taken, fitsPattern);
    if (problem) throw new RefusedError('ANSWERS_WRONG', problem);
    return taken;
  });
}

/** More paths than this are not all named in one sentence. */
const MAX_PATHS_NAMED = 50;

/** What a call does, with the full path of what it deletes where the words leave it out. Of very many it names the number and the first ones. */
function withDeletedPaths(words: string, paths: readonly string[] = []): string {
  const missing = paths.filter((path) => !words.includes(path));
  if (missing.length === 0) return words;
  if (missing.length <= MAX_PATHS_NAMED) return `${words} (deletes ${missing.join(', ')})`;
  return `${words} (deletes ${paths.length} paths: ${paths.slice(0, MAX_PATHS_NAMED).join(', ')} and ${paths.length - MAX_PATHS_NAMED} more)`;
}

interface NewSession {
  /** Its id, where the same chat is to be on several machines. */
  readonly id?: string | undefined;
  readonly projectId: string;
  readonly parentSessionId?: string | undefined;
  readonly title?: string | undefined;
  readonly driverId?: DriverId | undefined;
  readonly model?: string | undefined;
  readonly options?: readonly OptionValue[] | undefined;
  readonly worktreePath?: string | undefined;
  readonly branchName?: string | undefined;
  /** The folders attached to it from the beginning. */
  readonly workspaceRoots?: readonly SessionWorkspaceRoot[] | undefined;
  readonly acpAgentId?: string | undefined;
  /** A reply of the parent session starts it, as an agent. */
  readonly agent?: boolean | undefined;
  /** That agent stands in no reply of the parent session. */
  readonly isAside?: boolean | undefined;
  /** It is the one chat of the assistant. */
  readonly assistant?: true | undefined;
}

type NewSessionOptions = (session: {
  readonly driverId: DriverId;
  readonly model: string | undefined;
  readonly acpAgentId: string | undefined;
}) => readonly OptionValue[];

/** A message that waits keeps the options it was written with. */
function writtenWith({ driverId, model, options }: SessionRecord): Pick<QueuedMessageRecord, 'writtenWith'> {
  return driverId === 'native' ? {} : { writtenWith: { driverId, ...(model ? { model } : {}), options: options ?? [] } };
}

const OUTBOX_LINES: readonly OutboxLine[] = ['person', 'work', 'effect'];

/** What a turn can wait for without working: an answer of the user, or work it started that has a place of its own. */
type EffectWait = 'answer' | 'work';

export interface TurnExecutionContext {
  readonly session: SessionRecord;
  readonly turnId: string;
  readonly userMessageId: string;
  readonly assistantMessageId: string;
  readonly prompt: string;
  readonly attachments?: readonly AttachmentRecord[] | undefined;
  /** What was set for the model when the message was written. */
  readonly options?: readonly OptionValue[] | undefined;
  /** True ONLY when initiated directly by a fresh owner prompt on an idle session (not pre-queued or delegated). */
  readonly explicitOwnerTurn: boolean;
  /** Set when GoodVibes itself asks to go on with work that was cut off. */
  readonly continuation?: TurnContinuation | undefined;
  /** Set when the outside program went on by itself. */
  readonly ownTurn?: OwnTurnReason | undefined;
  readonly signal: AbortSignal;
}

export interface PreHookOutcome {
  readonly allow: boolean;
  readonly decision?: 'allow' | 'ask' | 'deny' | undefined;
  readonly reason?: string | undefined;
  readonly updatedInput?: Readonly<Record<string, unknown>> | undefined;
  readonly additionalContext?: string | undefined;
  /** What the rules of hook packs say about a call that goes on. */
  readonly warnings?: readonly RuleWarning[] | undefined;
}

export interface PostHookOutcome {
  readonly additionalContext?: string | undefined;
}

/** Why a turn ended before its work was done: the session was paused, or a message was sent into it that comes next. */
export type CutOffFor = 'pause' | 'message';

export interface SessionLifecycleHooks {
  /** `signal` is aborted when the turn is stopped. */
  readonly onPreTurn?: ((ctx: { readonly sessionId: string; readonly turnId: string; readonly prompt: string; readonly cwd: string; readonly signal: AbortSignal }) => Promise<PreHookOutcome> | PreHookOutcome) | undefined;
  readonly onPostTurn?: ((ctx: { readonly sessionId: string; readonly turnId: string; readonly status: 'completed' | 'cancelled' | 'failed'; readonly content: string; readonly cutOffFor?: CutOffFor | undefined }) => Promise<void> | void) | undefined;
  /** What a pause had cut off does not go on any more. `onPostTurn` came at the pause. */
  readonly onPausedTurnDropped?: ((ctx: { readonly sessionId: string }) => void) | undefined;
  /** A reply goes on in a further message, below what was written to it. There is nothing in that one yet. */
  readonly onReplyGoesOn?: ((part: ReplyPart) => void) | undefined;
  readonly onPreTool?: ((ctx: { readonly sessionId: string; readonly turnId: string; readonly toolName: string; readonly riskClass?: RiskClass | undefined; readonly summary: string; readonly workspaceRoot: string; readonly rawInput?: Readonly<Record<string, unknown>> | undefined; readonly takesNoChange?: string | undefined }) => Promise<PreHookOutcome> | PreHookOutcome) | undefined;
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
    /** What the tool was called with, as far as it is known. */
    readonly rawInput?: Readonly<Record<string, unknown>> | undefined;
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
  /** Asked right before a turn would begin. Whoever says no holds the session with `whileNoTurnBegins` by then, and so lets it go on. */
  readonly mayBegin?: ((sessionId: string) => boolean) | undefined;
  /** The sessions that were paused when GoodVibes last ended. */
  readonly pausedSessions?: Iterable<string> | undefined;
  readonly isSessionTerminated?: ((sessionId: string) => boolean) | undefined;
  /** Whether the model could not be reached or takes nothing now, so that the error of a turn has nothing to do with what was asked. */
  readonly isUnanswered?: ((error: unknown) => boolean) | undefined;
  /**
   * Puts what is large of the files that a call brought beside its reply. A reply is written again with every file it
   * gets, together with those it has.
   */
  readonly keepFiles?: ((sessionId: string, files: readonly AttachmentRecord[]) => AttachmentRecord[]) | undefined;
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
  readonly change?: ToolOutput | undefined;
  readonly folder?: string | undefined;
  readonly reason?: string | undefined;
  readonly takesWhy?: ApprovalRecord['takesWhy'];
  readonly askedBy: string;
  readonly scopes: readonly ApprovalScope[];
  readonly questions?: readonly ApprovalQuestion[] | undefined;
  readonly outlivesTurn?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface AskOwnerResult {
  readonly allowed: boolean;
  /** The card was answered; it is missing when the card went away some other way, such as a stopped turn. */
  readonly answered?: true | undefined;
  readonly scope: ApprovalScope;
  readonly reason?: string | undefined;
  /** What the user said with the refusal. */
  readonly deniedWhy?: string | undefined;
  readonly answers?: readonly ApprovalAnswer[] | undefined;
}

/** What the answer to a card hands back to whoever waits for it. */
interface OwnerOutcome {
  readonly approved: boolean;
  readonly answered?: true | undefined;
  /** The answer was there before the card, so nobody has looked at this call. */
  readonly inAdvance?: boolean | undefined;
  /** Why a call was refused that nobody has looked at. */
  readonly whyRefused?: string | undefined;
  /** What the user said with the refusal. */
  readonly deniedWhy?: string | undefined;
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
  readonly workspaceRoot: string;
  /**
   * What an answer for longer than this one time covers. A request of an external program has none:
   * its answer goes back as given, and the program remembers it itself.
   */
  readonly keep?: KeptAnswer | undefined;
  readonly scopes: readonly ApprovalScope[];
  readonly decisionId?: string | undefined;
  readonly hasTaintFindings?: boolean | undefined;
  readonly outgoingFields?: Readonly<Record<string, string>> | undefined;
  /** The program still waits after its reply: the card stays when the turn completes. */
  readonly outlivesTurn?: boolean | undefined;
}

interface PendingApproval extends PendingApprovalFields {
  readonly resolve: (outcome: OwnerOutcome) => void;
  readonly detachAbort: () => void;
}

/** The end of a call whose reply goes on on another machine. */
export interface EndOfLeftCall {
  readonly call: ToolActivitySummary;
  readonly status: 'done' | 'error' | 'cancelled';
  readonly detail?: string | undefined;
  readonly error?: string | undefined;
  readonly output?: ToolOutput | undefined;
}

/** A reply that another machine has gone on with, as long as calls of it still run here. */
interface LeftReply {
  readonly sessionId: string;
  readonly controller: AbortController;
  readonly calls: Map<string, ToolActivitySummary>;
  readonly ended: (end: EndOfLeftCall) => void;
  readonly over: ReturnType<typeof Promise.withResolvers<void>>;
}

/** What comes to a session while no turn begins in it. */
interface HeldSession {
  /** Done as soon as turns may begin again, before its queue goes on. */
  readonly waiting: (() => void)[];
  /** The messages sent to it, by id. */
  readonly sent: string[];
  /** Its queue was to go on. */
  isQueueNext?: boolean;
}

/** The title of a session nobody has named. */
export const UNNAMED_SESSION = 'New chat';

const STOPPED_BEFORE_ANSWER = 'The agent was stopped before you answered';
/** The same for the agent. */
const OVER_BEFORE_ANSWER = 'It was over before the user answered.';

const GOES_ON_ELSEWHERE = 'This reply goes on on another computer.';

/** For a hook that says nothing itself. */
const REFUSED_BY_HOOK = 'A hook refused this without a reason.';
const ASKED_BY_HOOK = 'A hook wants you to confirm this.';

export class SessionEngine {
  readonly sink: EventSink;
  readonly policy: PolicyGate;
  private readonly activeAbortControllers = new Map<string, {
    readonly turnId: string;
    readonly controller: AbortController;
    readonly explicitOwnerTurn: boolean;
    readonly startedAt: number;
  }>();
  private readonly leftReplies = new Map<string, LeftReply>();
  private readonly stops = new Map<string, number>();
  /** The turns that are being stopped for messages, with the ids of these messages. */
  private readonly steeredTurns = new Map<string, readonly string[]>();
  /** The messages that were put before all others in the queue of a session, by their ids. */
  private readonly instructions = new Map<string, readonly string[]>();
  /** The sessions in which no turn begins now: `whileNoTurnBegins`. */
  private readonly held = new Map<string, HeldSession>();
  private readonly pausedTurns: PausedTurns;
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
      readonly rawInput?: Readonly<Record<string, unknown>> | undefined;
      readonly startedAt: number;
      /** When the user answered the card of it, which is when it began to work. */
      readonly answeredAt?: number | undefined;
      /** The call as last shown, and the full paths it deletes. */
      readonly shown?: ToolActivitySummary | undefined;
      readonly deletes?: readonly string[] | undefined;
    }
  >();
  private readonly turnsWithExecutedTools = new Set<string>();
  private readonly replyParts: ReplyParts;
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private turnExecutor?: TurnExecutor | undefined;
  private lifecycleHooks?: SessionLifecycleHooks | undefined;
  private newSessionOptions?: NewSessionOptions | undefined;
  private ownTurns?: OwnTurnOwner | undefined;
  private elsewhere?: TurnsElsewhere | undefined;
  private onBranchBegins?: ((sessionId: string) => void) | undefined;
  private isSessionPaused?: ((sessionId: string) => boolean) | undefined;
  private readonly mayBegin: SessionEngineOptions['mayBegin'];
  private isSessionTerminated?: ((sessionId: string) => boolean) | undefined;
  private readonly keepFiles: NonNullable<SessionEngineOptions['keepFiles']>;
  private readonly isUnanswered: SessionEngineOptions['isUnanswered'];
  private approvalTruthCallback?: ((info: {
    readonly decisionId?: string | undefined;
    readonly approved: boolean;
    readonly toolName: string;
    readonly sessionId: string;
  }) => void) | undefined;
  private readonly overridesListeners = new Set<(sessionId: string) => void>();
  private readonly lateReplyListeners = new Set<(reply: { readonly sessionId: string; readonly turnId: string; readonly text: string }) => void>();
  private readonly sessionOverrides = new Map<string, {
    readonly permissionMode?: PermissionMode | undefined;
    readonly autonomyLevel?: AutonomyLevel | undefined;
    readonly reasoningEffort?: string | undefined;
    readonly systemPrompt?: string | undefined;
    readonly turnInputParty?: TurnInputParty | undefined;
    readonly acpAgentId?: string | undefined;
  }>();
  private drainingOutbox = false;
  /** The rows of the outbox that are at work, with the line each comes from. */
  private readonly activeEffects = new Map<number, OutboxLine>();
  /** The rows whose chat says that they wait for a place. */
  private readonly saidToWait = new Set<number>();
  private readonly activeTurnEffectIds = new Map<string, number>();
  /** The end of a turn that could not be stored, for whoever stores it later. */
  private readonly unstoredEnds = new Map<string, () => void>();
  /** What turns did while nothing could be stored, each in its order, and why it couldn't. */
  private readonly unstoredSteps = new Map<string, { readonly sessionId: string; readonly steps: Array<() => CommitEntry[]>; why: unknown }>();
  /** Why turns take no further step: what they do can't be stored. */
  private readonly unstorable = new Map<string, string>();
  /** Of the rows at work, those that only wait, with how many answers of the user and how much other work each waits for. */
  private readonly waitingEffects = new Map<number, Readonly<Record<EffectWait, number>>>();
  /** The sessions that show the failure of the decision model that lasts now. */
  private readonly modelFailureShown = new Set<string>();
  /** The decision model that is set answers nothing any more. */
  private isModelSilent = false;
  /** Of the replies that began by themselves, and of what is no reply. A person waits for nothing. */
  private maxConcurrentEffects = 8;
  private outboxRetryBaseMs = 250;
  private outboxRetryMaxMs = 15_000;
  private outboxRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** How many times in a row the database could not say what waits. */
  private failedDrains = 0;
  private bootDrainDeferred: boolean;
  private readonly skipUnregisteredOutboxKinds: boolean;
  private disposed = false;

  constructor(sink: EventSink, policy?: PolicyGate, options?: SessionEngineOptions) {
    this.sink = sink;
    this.replyParts = new ReplyParts(sink, (part) => { this.lifecycleHooks?.onReplyGoesOn?.(part); });
    this.policy = policy ?? new PolicyGate();
    this.pausedTurns = new PausedTurns(sink, options?.pausedSessions);
    this.isSessionPaused = options?.isSessionPaused;
    this.mayBegin = options?.mayBegin;
    this.isSessionTerminated = options?.isSessionTerminated;
    this.keepFiles = options?.keepFiles ?? ((_sessionId, files) => [...files]);
    this.isUnanswered = options?.isUnanswered;
    this.bootDrainDeferred = options?.deferOutboxDrain === true;
    this.skipUnregisteredOutboxKinds = options?.skipUnregisteredOutboxKinds ?? this.bootDrainDeferred;
  }

  /** Dynamically wire or clear the predicate indicating whether a session is paused (e.g. via `fleet.pause`). */
  setSessionPausedPredicate(fn: ((sessionId: string) => boolean) | undefined): void {
    this.isSessionPaused = fn;
  }

  /** What a new session starts with for the model of its program, unless the one who makes it says so. */
  setNewSessionOptions(fn: NewSessionOptions): void {
    this.newSessionOptions = fn;
  }

  setOwnTurnOwner(owner: OwnTurnOwner): void {
    this.ownTurns = owner;
  }

  setTurnsElsewhere(elsewhere: TurnsElsewhere): void {
    this.elsewhere = elsewhere;
  }

  /** Called right before a turn on a new branch begins: what a program still has of the conversation is that of the old one. */
  setBranchListener(listener: (sessionId: string) => void): void {
    this.onBranchBegins = listener;
  }

  /** Whether the session's turn is being worked on; one that waits for a free place isn't yet. */
  isTurnRunning(sessionId: string): boolean {
    return this.activeAbortControllers.has(sessionId);
  }

  /** When the longest running turn began, by `performance.now()`; undefined while none runs. */
  runningSince(): number | undefined {
    const [longest] = this.activeAbortControllers.values();
    return longest?.startedAt;
  }

  /** The decision model stopped answering, or answers again. Every session at work shows it once, whatever it asked for. */
  noteModelAnswers(answers: boolean): void {
    this.isModelSilent = !answers;
    this.policy.noteModelAnswers(answers);
    if (answers) this.endModelFailure();
    else for (const sessionId of this.activeAbortControllers.keys()) this.showModelFailure(sessionId, 'targets-slow');
  }

  /** The decision model answered a question, whatever that was about. */
  noteModelAnswered(): void {
    if (!this.policy.isModelFailing()) return;
    this.policy.noteModelAnswered();
    this.endModelFailure();
  }

  /** What the chats say about a failure of the decision model is past, unless it lasts. */
  endModelFailure(): void {
    if (this.disposed || this.sink.isClosed() || this.policy.isModelFailing()) return;
    this.modelFailureShown.clear();
    this.sink.changeFailureNotes(pastModelFailure(this.policy.highWithoutModel()));
  }

  private showModelFailure(sessionId: string, reason: string): void {
    const shownIn = this.userSessionOf(sessionId);
    if (this.modelFailureShown.has(shownIn)) return;
    this.modelFailureShown.add(shownIn);
    this.sink.addFailureNote(shownIn, modelFailureText(reason, this.policy.highWithoutModel()));
  }

  /** Dynamically wire or clear the predicate indicating whether a session is terminated (e.g. via `fleet.kill` / `fleet.interrupt` / `fleet.stop`). */
  setSessionTerminatedPredicate(fn: ((sessionId: string) => boolean) | undefined): void {
    this.isSessionTerminated = fn;
  }

  /**
   * Grant and register a single-use, payload-bound `OwnerApproval` on the engine's `PolicyGate`
   * for one tool call matching `(sessionId, action, fields)`.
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
      activeEffects: this.activeEffects.size,
      runningEffects: this.runningOf('work'),
      waitingApprovalEffects: [...this.waitingEffects.values()].filter(({ answer }) => answer > 0).length,
      maxConcurrentEffects: this.maxConcurrentEffects,
    };
  }

  /** The mode a session's tool calls are judged by. */
  permissionModeOf(sessionId: string | undefined): PermissionMode {
    return this.policy.clampPermissionMode(
      (sessionId ? this.getSessionOverrides(sessionId)?.permissionMode : undefined)
      ?? this.sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
    );
  }

  /** How many of a line are at work, without those that only wait. */
  private runningOf(line: OutboxLine): number {
    let running = 0;
    for (const [id, from] of this.activeEffects) {
      if (from === line && !this.waitingEffects.has(id)) running += 1;
    }
    return running;
  }

  private freePlacesOf(line: OutboxLine): number {
    return line === 'person' ? Number.MAX_SAFE_INTEGER : this.maxConcurrentEffects - this.runningOf(line);
  }

  /** Says in the chats that have to wait for a place what they wait for. */
  private sayWhoWaits(): void {
    const label = `Waits for a free place: ${this.maxConcurrentEffects} others are at work by themselves`;
    for (const { id, sessionId, turnId } of this.sink.listWaitingWork()) {
      if (this.saidToWait.has(id) || this.sink.getSession(sessionId)?.activeTurnId !== turnId) continue;
      this.saidToWait.add(id);
      this.emitToolCall(sessionId, turnId, { callId: waitRowId(turnId, PLACE_WAIT), toolName: 'wait', label, status: 'running', startedAt: Date.now() });
    }
  }

  private endPlaceWait(sessionId: string, turnId: string, assistantMessageId: string, status: 'done' | 'cancelled'): void {
    const callId = waitRowId(turnId, PLACE_WAIT);
    const row = this.sink.getMessage(this.replyNow(sessionId, turnId, assistantMessageId))?.tools?.find((tool) => tool.callId === callId);
    if (row?.status === 'running') this.emitToolCall(sessionId, turnId, { ...row, status, finishedAt: Date.now() });
  }

  /** A turn that only waits has no place among those at work, so that the others go on. */
  private leavePlaceToWait(sessionId: string, turnId: string, wait: EffectWait): number | undefined {
    const effectId = this.activeTurnEffectIds.get(SessionEngine.turnKey(sessionId, turnId));
    if (effectId === undefined || !this.activeEffects.has(effectId)) return undefined;
    const before = this.waitingEffects.get(effectId);
    this.waitingEffects.set(effectId, { answer: 0, work: 0, ...before, [wait]: (before?.[wait] ?? 0) + 1 });
    if (!before && !this.disposed && !this.sink.isClosed()) void this.drainOutbox();
    return effectId;
  }

  private takePlaceAfterWait(effectId: number | undefined, wait: EffectWait): void {
    const before = effectId === undefined ? undefined : this.waitingEffects.get(effectId);
    if (effectId === undefined || !before) return;
    const left = { ...before, [wait]: before[wait] - 1 };
    if (left.answer + left.work > 0) this.waitingEffects.set(effectId, left);
    else this.waitingEffects.delete(effectId);
  }

  /** Whether the running turn of a session goes on only when the user has answered, or when what it started is done. */
  onlyWaits(sessionId: string): boolean {
    const turnId = this.sink.getSession(sessionId)?.activeTurnId;
    const effectId = turnId ? this.activeTurnEffectIds.get(SessionEngine.turnKey(sessionId, turnId)) : undefined;
    return effectId !== undefined && this.waitingEffects.has(effectId);
  }

  /**
   * For what the running turn of a session started and now waits for, such as an agent or a workflow: that needs places of
   * its own, and the turn has none until it is over.
   */
  async whileOthersWork<T>(sessionId: string, wait: () => Promise<T>): Promise<T> {
    const turnId = this.sink.getSession(sessionId)?.activeTurnId;
    const effectId = turnId ? this.leavePlaceToWait(sessionId, turnId, 'work') : undefined;
    try {
      return await wait();
    } finally {
      this.takePlaceAfterWait(effectId, 'work');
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
    this.endLeftReplies();
    this.activeTurnEffectIds.clear();
    this.waitingEffects.clear();
    this.activeToolMeta.clear();
    this.turnsWithExecutedTools.clear();
  }

  setTurnExecutor(executor: TurnExecutor): void {
    this.turnExecutor = executor;
  }

  setLifecycleHooks(hooks: SessionLifecycleHooks | undefined): void {
    this.lifecycleHooks = hooks;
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
      this.overridesChanged(sessionId, existing);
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
    this.overridesChanged(sessionId, existing);
  }

  /** Calls the listener with the session whose own settings, such as its level, were set or cleared. */
  onOverridesChanged(listener: (sessionId: string) => void): () => void {
    this.overridesListeners.add(listener);
    return () => { this.overridesListeners.delete(listener); };
  }

  private overridesChanged(sessionId: string, before: Parameters<typeof ownLevelsIn>[0]): void {
    for (const listener of this.overridesListeners) {
      try { listener(sessionId); } catch { /* a listener never breaks the change */ }
    }
    if (hasSameLevels(ownLevelsIn(before), ownLevelsIn(this.getSessionOverrides(sessionId)))) return;
    /** The apps show the levels a session has of its own. */
    const tell = (): void => {
      const session = this.sink.isClosed() ? undefined : this.sink.getSession(sessionId);
      if (session) this.sink.commit([{ event: { type: 'session.updated', session }, sessionId }]);
    };
    // A session that is just being added is told of once it is there.
    if (this.sink.db.inTransaction) queueMicrotask(tell);
    else tell();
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

  upsertProject(input: {
    readonly id?: string;
    readonly name: string;
    readonly path: string;
    readonly defaultBranch?: string;
    /** It is the folder of the assistant, which is in no list. */
    readonly assistant?: true | undefined;
  }): ProjectRecord {
    const existing = this.sink.allProjects().find((p) => p.path === input.path || (input.id && p.id === input.id));
    const now = Date.now();
    const project: ProjectRecord = {
      id: existing?.id ?? input.id ?? randomUUID(),
      name: input.name,
      path: input.path,
      ...(input.defaultBranch ? { defaultBranch: input.defaultBranch } : {}),
      ...(input.assistant ?? existing?.assistant ? { assistant: true } : {}),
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
  effectiveAutonomyLevel(sessionId: string | undefined): AutonomyLevel {
    const overrides = sessionId === undefined ? undefined : this.getSessionOverrides(sessionId);
    return this.policy.clampAutonomyLevel(
      overrides?.autonomyLevel
        ?? (overrides?.permissionMode ? permissionModeToAutonomyLevel(overrides.permissionMode) : this.sink.getAutonomyLevel()),
    );
  }

  /** Tells every open app the settings it shows on its pages, and that one has changed. */
  tellSettings(): void {
    this.sink.commit([{
      event: {
        type: 'settings.updated',
        permissionMode: this.permissionModeOf(undefined),
        autonomyLevel: this.policy.clampAutonomyLevel(this.getAutonomyLevel()),
        reasoningEffort: this.sink.getReasoningEffort(),
        defaultDriver: this.sink.getSetting<DriverId>('drivers.default', 'native'),
        providerDrivers: this.sink.getSetting<Record<string, DriverId>>('drivers.providers', {}),
      },
    }]);
  }

  setPermissionMode(mode: PermissionMode, autonomyLevel?: AutonomyLevel): PermissionMode {
    this.sink.setSetting('permissions.mode', mode);
    this.sink.setSetting('autonomy.level', autonomyLevel ?? permissionModeToAutonomyLevel(mode));
    this.tellSettings();
    return mode;
  }

  setDefaultDriver(driverId: DriverId): DriverId {
    this.sink.setSetting('drivers.default', driverId);
    this.tellSettings();
    return driverId;
  }

  /** Keeps the model for `model.default`, or for a program under its own key; `null` and `auto` keep none. */
  setDefaultModel(model: string | null, key = 'model.default'): string | null {
    const cleaned = typeof model === 'string' ? model.trim() : '';
    if (!cleaned || cleaned.toLowerCase() === 'auto') {
      this.sink.deleteSetting(key);
      this.tellSettings();
      return null;
    }
    this.sink.setSetting(key, cleaned);
    this.tellSettings();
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
    this.tellSettings();
    return updated;
  }

  // -------------------------------------------------------------------------
  // Sessions
  // -------------------------------------------------------------------------

  createSession(input: NewSession): SessionRecord {
    const session = this.newSession(input);
    this.sink.commit([{
      event: { type: 'session.created', session, ...(input.agent ? { agent: true } : {}), ...(input.isAside ? { isAside: true } : {}) },
      sessionId: session.id,
    }]);
    return session;
  }

  /** The record of a session that is not stored yet. */
  private newSession(input: NewSession): SessionRecord {
    const now = Date.now();
    const driverId = input.driverId ?? this.sink.getSetting<DriverId>('drivers.default', 'native');
    const acpAgentId = input.acpAgentId ?? (driverId === 'acp' ? acpSelection(input.model).acpAgentId : undefined);
    const resolvedModel = input.model?.trim() || this.rememberedModel(driverId, acpAgentId);
    const options = input.options ?? this.newSessionOptions?.({ driverId, model: resolvedModel, acpAgentId }) ?? [];
    const title = input.title?.trim() || UNNAMED_SESSION;
    // An app that has been open for long may name a conversation that was deleted.
    const parentSessionId = !input.parentSessionId || this.sink.getSession(input.parentSessionId) ? input.parentSessionId
      : input.agent ? undefined : branchLeftOf(this.sink.db, input.parentSessionId, input.projectId, title);
    return {
      id: input.id ?? randomUUID(),
      projectId: input.projectId,
      ...(parentSessionId ? { parentSessionId } : {}),
      title,
      ...(input.assistant ? { assistant: true } : {}),
      driverId,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(options.length > 0 ? { options: [...options] } : {}),
      ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
      ...(input.branchName ? { branchName: input.branchName } : {}),
      ...(input.workspaceRoots?.length ? { workspaceRoots: [...input.workspaceRoots] } : {}),
      status: 'idle',
      activeTurnId: null,
      createdAt: now,
      updatedAt: now,
    };
  }

  /** The session the user writes in: for an agent the one that started it, for any other session itself. */
  userSessionOf(sessionId: string): string {
    let id = sessionId;
    for (let depth = 0; depth < 16 && this.sink.isAgentSession(id); depth += 1) {
      const parent = this.sink.getSession(id)?.parentSessionId;
      if (!parent) break;
      id = parent;
    }
    return id;
  }

  /** What the user asked for, for the decision model at High. */
  private requestContext(sessionId: string): RequestContext {
    const userSession = this.userSessionOf(sessionId);
    const userRequest = this.sink.recentUserMessages(userSession, 8, MAX_REQUEST_CHARS);
    const [task] = userSession === sessionId ? [] : this.sink.recentUserMessages(sessionId, 1, MAX_REQUEST_CHARS);
    return { userRequest, ...(task !== undefined ? { task } : {}) };
  }

  updateSession(
    sessionId: string,
    patch: {
      readonly title?: string | undefined;
      readonly driverId?: DriverId | undefined;
      readonly model?: string | null | undefined;
      readonly options?: readonly OptionValue[] | undefined;
      readonly worktreePath?: string | undefined;
      readonly branchName?: string | undefined;
    },
  ): SessionRecord {
    const existing = this.sink.getSession(sessionId);
    if (!existing) throw noSuchChat();
    if (existing.status === 'closed') throw new Error(CHAT_IS_CLOSED);
    const base: SessionRecord = {
      ...existing,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.driverId !== undefined ? { driverId: patch.driverId } : {}),
      ...(patch.options !== undefined ? { options: [...patch.options] } : {}),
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

  /** Changes where a chat stands in the list, also of a closed one. That is no news of it, so its time stays. */
  placeSession(sessionId: string, place: { readonly pinned?: boolean | undefined; readonly archived?: boolean | undefined }): SessionRecord {
    const existing = this.sink.getSession(sessionId);
    if (!existing) throw noSuchChat();
    const { pinned = false, archived = false, ...rest } = existing;
    const isPinned = place.pinned ?? pinned;
    const isArchived = place.archived ?? archived;
    if (isPinned === pinned && isArchived === archived) return existing;
    const session: SessionRecord = { ...rest, ...(isPinned ? { pinned: true } : {}), ...(isArchived ? { archived: true } : {}) };
    this.sink.commit([{ event: { type: 'session.updated', session }, sessionId }]);
    return session;
  }

  /** Puts a chat into another project, whose folder it works in from then on. That is no news of it either. */
  moveSession(sessionId: string, projectId: string, { keepsWorktree = false }: { readonly keepsWorktree?: boolean } = {}): SessionRecord {
    const existing = this.sink.getSession(sessionId);
    if (!existing) throw noSuchChat();
    if (existing.projectId === projectId) return existing;
    const { worktreePath, branchName, ...rest } = existing;
    const session: SessionRecord = { ...(keepsWorktree ? existing : rest), projectId };
    this.sink.commit([{ event: { type: 'session.updated', session, leftProjectId: existing.projectId }, sessionId }]);
    return session;
  }

  deleteSession(sessionId: string): void {
    this.activeAbortControllers.get(sessionId)?.controller.abort();
    this.activeAbortControllers.delete(sessionId);
    this.endLeftReplies(sessionId);
    this.stops.delete(sessionId);
    this.pausedTurns.take(sessionId);
    for (const [approvalId, pending] of [...this.pendingApprovals.entries()]) {
      if (pending.sessionId === sessionId) {
        this.pendingApprovals.delete(approvalId);
        pending.detachAbort();
        try { pending.resolve({ approved: false, scope: 'once' }); } catch { /* ignore */ }
      }
    }
    this.clearToolMetaForSession(sessionId);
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
      /**
       * No person sends it, so its reply waits until fewer than 8 of its kind are at work. Unless it is said, that
       * is so for whatever is no `explicitOwnerTurn`.
       */
      readonly beganByItself?: boolean | undefined;
      readonly attachments?: readonly AttachmentRecord[] | undefined;
      /** Its id, where whoever sends it has to find it again. */
      readonly messageId?: string | undefined;
      /** Only in an idle session: the message it comes after, or null for none. All that was there since is taken out in the same step. */
      readonly after?: string | null | undefined;
      /** It takes the place of an earlier message, whose line stays as another branch of the chat. That can also wait. */
      readonly beginsBranch?: QueuedMessageRecord['beginsBranch'];
      /** It goes on with work that was cut off. Only kept when its turn begins at once. */
      readonly continuation?: TurnContinuation | undefined;
      /** No person wrote it: it tells the assistant what has happened. */
      readonly happened?: MessageRecord['happened'];
      /** The id of its turn, for whoever knows it before. Only kept when that begins at once. */
      readonly turnId?: string | undefined;
    },
  ): {
    readonly queued: boolean;
    readonly messageId: string;
    readonly turnId?: string;
  } {
    const session = this.sink.getSession(sessionId);
    if (!session) throw noSuchChat();
    if (session.status === 'closed') throw new Error(CHAT_IS_CLOSED);
    const trimmed = content.trim();
    if (!trimmed) throw new Error('Message content cannot be empty');
    const explicitOwnerTurn = options?.explicitOwnerTurn ?? true;
    const beganByItself = options?.beganByItself ?? !explicitOwnerTurn;
    const { after, beginsBranch } = options ?? {};
    if (after !== undefined && (session.status !== 'idle' || session.activeTurnId)) {
      throw new Error(`Cannot replace a message while the session is "${session.status}"`);
    }
    const isBusy = session.status === 'running' || session.status === 'waiting_approval' || session.status === 'suspended' || !this.mayTurnBegin(sessionId);
    const place = isBusy ? HERE : this.placeOf(sessionId, after === undefined ? beginsBranch && (beginsBranch.after ?? null) : after);
    if (place.at === 'nowhere') throw new Error(place.why);
    if (after !== undefined || beginsBranch) this.dropIfTakenBack(sessionId, after ?? beginsBranch?.after ?? null);
    // On a machine that has just come back, what has waited for it goes first.
    const isBehindOthers = place.at === 'there' && this.sink.listQueued(sessionId).length > 0;

    // If a turn is running, suspended, or none may begin now, atomically enqueue — visible to EVERY client immediately.
    if (isBusy || place.at === 'later' || isBehindOthers) {
      const item: QueuedMessageRecord = {
        id: options?.messageId ?? randomUUID(),
        sessionId,
        content: trimmed,
        ...(options?.attachments && options.attachments.length > 0 ? { attachments: [...options.attachments] } : {}),
        ...writtenWith(session),
        ...(options?.happened ? { happened: options.happened } : {}),
        ...(beginsBranch ? { beginsBranch } : {}),
        // The others were written to go on with the chat, and that goes on with this one.
        position: beginsBranch
          ? (this.sink.listQueued(sessionId).findLast((waiting) => waiting.beginsBranch)?.position ?? -1) + 1
          : this.sink.endOfQueue(sessionId),
        createdAt: Date.now(),
      };
      this.sink.enqueueQueuedMessage(item, options?.attachments, after === undefined ? [] : [this.sink.rewindEntry(sessionId, after)]);
      this.held.get(sessionId)?.sent.push(item.id);
      // A person who writes here waits only for this chat, so its turn no longer waits for others.
      if (!beganByItself && this.sink.takeOutOfWorkLine(sessionId)) void this.drainOutbox();
      if (place.at === 'later') this.elsewhere?.waits(sessionId);
      if (isBehindOthers) this.drainSessionQueue(sessionId);
      return { queued: true, messageId: item.id };
    }

    const { userMessageId, turnId } = this.startTurnInternal(
      session,
      trimmed,
      undefined,
      explicitOwnerTurn,
      options?.attachments,
      options?.continuation,
      undefined,
      options?.messageId,
      beganByItself,
      after,
      options?.happened,
      beginsBranch,
      place,
      options?.turnId,
    );
    return { queued: false, messageId: userMessageId, turnId };
  }

  private placeOf(sessionId: string, after?: string | null): PlaceOfTurn {
    return this.elsewhere?.placeOf(sessionId, after) ?? HERE;
  }

  /** Starts a turn that goes on with work that was cut off; false when the session cannot take one now. */
  continueWork(
    sessionId: string,
    content: string,
    { explicitOwnerTurn, beganByItself }: Pick<CutOffTurn, 'explicitOwnerTurn' | 'beganByItself'>,
    continuation: TurnContinuation,
    happened?: MessageRecord['happened'],
  ): boolean {
    const session = this.sink.getSession(sessionId);
    if (session?.status !== 'idle' || session.activeTurnId || !this.mayTurnBegin(sessionId) || this.isSessionTerminated?.(sessionId)) return false;
    this.startTurnInternal(session, content, undefined, explicitOwnerTurn, undefined, continuation, undefined, undefined, beganByItself, undefined, happened);
    return true;
  }

  private mayTurnBegin(sessionId: string): boolean {
    return !this.held.has(sessionId) && !this.isSessionPaused?.(sessionId) && this.mayBegin?.(sessionId) !== false;
  }

  /**
   * Does `work` with the session while no turn begins in it, by whatever that would be, also none that was stored before and
   * waits for its place or its next try. `last` ends it, with what `work` gave and without a wait. A message that is sent
   * meanwhile waits in the queue, and its turn begins after that.
   */
  async whileNoTurnBegins<T, R>(sessionId: string, work: () => Promise<T>, last: (done: T) => R): Promise<R> {
    while (this.held.has(sessionId)) await new Promise<void>((resolve) => { this.whenTurnsMayBegin(sessionId, resolve); });
    const held: HeldSession = { waiting: [], sent: [] };
    this.held.set(sessionId, held);
    try {
      const done = await work();
      this.held.delete(sessionId);
      return last(done);
    } finally {
      this.held.delete(sessionId);
      this.letTurnsBegin(sessionId, held);
    }
  }

  /** Whether `whileNoTurnBegins` goes on for this session. */
  isHeld(sessionId: string): boolean {
    return this.held.has(sessionId);
  }

  /** Does it at once, or as soon as `whileNoTurnBegins` is over for this session, before its queue goes on. */
  whenTurnsMayBegin(sessionId: string, goOn: () => void): void {
    const held = this.held.get(sessionId);
    if (held) held.waiting.push(AsyncResource.bind(goOn));
    else goOn();
  }

  private letTurnsBegin(sessionId: string, { waiting, sent, isQueueNext = false }: HeldSession): void {
    for (const goOn of waiting) {
      try { goOn(); } catch { /* it takes nothing from what was done before it, nor from the others */ }
    }
    // A turn that had not begun yet when this was held.
    void this.drainOutbox();
    // While GoodVibes starts, what a restart cut off is first, and then all queues go on.
    if ((sent.length === 0 && !isQueueNext) || this.bootDrainDeferred || this.disposed || this.sink.isClosed() || this.drainSessionQueue(sessionId)) return;
    // One that the user has stopped does not go on by itself, but takes what is sent to it.
    const session = this.sink.getSession(sessionId);
    if (session?.status !== 'idle' || !this.mayTurnBegin(sessionId)) return;
    const next = this.sink.listQueued(sessionId).find(({ id, ownTurn }) => !ownTurn && sent.includes(id));
    if (next) this.startQueued(session, next);
  }

  /** False when it waits further, for another machine. */
  private startQueued(session: SessionRecord, { id, content, attachments, happened, beginsBranch }: QueuedMessageRecord): boolean {
    const place = this.placeOf(session.id, beginsBranch && (beginsBranch.after ?? null));
    if (place.at === 'later') {
      this.elsewhere?.waits(session.id);
      return false;
    }
    this.startTurnInternal(session, content, id, false, attachments, undefined, undefined, undefined, false, undefined, happened, beginsBranch, place);
    // When nothing goes on with it anywhere, what comes after it is next.
    if (place.at !== 'here') this.drainSessionQueue(session.id);
    return true;
  }

  /**
   * Shows a turn the outside program began by itself, or lets it wait behind the one that runs. Without
   * `turnId` it waits; `undefined` when the session takes no turn any more.
   */
  startOwnTurn(sessionId: string, request: OwnTurnRequest): { readonly turnId?: string | undefined } | undefined {
    const session = this.sink.getSession(sessionId);
    if (!session || session.status === 'closed' || this.isSessionTerminated?.(sessionId)) return undefined;
    const { messageId, driverId, reason, content } = request;
    const known = this.sink.getMessage(messageId);
    if (known) return { turnId: known.turnId };
    const queued = this.sink.listQueued(sessionId);
    if (queued.some((item) => item.id === messageId)) return {};
    if (session.status === 'idle' && !session.activeTurnId && this.mayTurnBegin(sessionId)) {
      return this.startTurnInternal(session, content, undefined, false, undefined, undefined, request);
    }
    const last = queued.at(-1);
    this.sink.enqueueQueuedMessage({
      id: messageId,
      sessionId,
      content,
      writtenWith: { driverId, options: [] },
      ownTurn: storedOwnTurn(reason),
      position: last ? last.position + 1 : 0,
      createdAt: Date.now(),
    }, request.attachments);
    this.held.get(sessionId)?.sent.push(messageId);
    return {};
  }

  steerMessage(
    sessionId: string,
    content: string,
    attachments?: readonly AttachmentRecord[] | undefined,
    options?: { readonly explicitOwnerTurn?: boolean | undefined; readonly messageId?: string | undefined } | undefined,
  ): { readonly messageId: string; readonly steered: boolean } {
    const session = this.sink.getSession(sessionId);
    if (!session) throw noSuchChat();
    if (session.status === 'closed') throw new Error(CHAT_IS_CLOSED);
    const trimmed = content.trim();
    if (!trimmed) throw new Error('Steer content cannot be empty');

    if (session.status === 'idle' && this.mayTurnBegin(sessionId)) {
      const { messageId } = this.sendMessage(sessionId, trimmed, { attachments, beganByItself: false, ...options });
      return { messageId, steered: false };
    }

    const before = this.waitingInstructions(sessionId, this.sink.listQueued(sessionId));
    const item: QueuedMessageRecord = {
      id: options?.messageId ?? randomUUID(),
      sessionId,
      content: trimmed,
      ...(attachments && attachments.length > 0 ? { attachments: [...attachments] } : {}),
      ...writtenWith(session),
      position: (before.at(-1)?.position ?? -1) + 1,
      createdAt: Date.now(),
    };
    // The messages behind it move back in the same write.
    this.sink.enqueueQueuedMessage(item, attachments);
    this.instructions.set(sessionId, [...before.map(({ id }) => id), item.id]);
    this.held.get(sessionId)?.sent.push(item.id);
    const pausedTurn = this.pausedTurns.get(sessionId);
    if (pausedTurn) this.pausedTurns.set(sessionId, { ...pausedTurn, instructionId: before[0]?.id ?? item.id });
    const { activeTurnId } = session;
    if (activeTurnId) this.steeredTurns.set(activeTurnId, [...this.steeredTurns.get(activeTurnId) ?? [], item.id]);
    this.interruptTurn(sessionId);
    return { messageId: item.id, steered: true };
  }

  /** The instructions that still wait, in the order they were sent. */
  private waitingInstructions(sessionId: string, queued: readonly QueuedMessageRecord[]): readonly QueuedMessageRecord[] {
    const ids = [...this.instructions.get(sessionId) ?? [], this.pausedTurns.get(sessionId)?.instructionId];
    return queued.filter(({ id }) => ids.includes(id));
  }

  /** Without `attachments` it keeps those it has. */
  editQueuedMessage(sessionId: string, itemId: string, content: string, attachments?: readonly AttachmentRecord[] | undefined): boolean {
    const session = this.sink.getSession(sessionId);
    if (!session) throw noSuchChat();
    if (session.status === 'closed') throw new Error(CHAT_IS_CLOSED);
    const trimmed = content.trim();
    if (!trimmed) throw new Error('Queued message content cannot be empty');
    const item = this.sink.listQueued(sessionId).find((q) => q.id === itemId);
    if (!item) return false;
    if (item.ownTurn) throw new Error('The program goes on with this by itself. It is not a message that can be edited.');
    if (item.happened) throw new Error('This tells the assistant what has happened. It is not a message that can be edited.');
    const files = attachments ? { attachments: [...attachments] } : {};
    this.sink.commit([{ event: { type: 'queue.edited', sessionId, itemId, content: trimmed, ...files }, sessionId }]);
    return true;
  }

  deleteQueuedMessage(sessionId: string, itemId: string): boolean {
    if (this.sink.getSession(sessionId)?.status === 'closed') throw new Error(CHAT_IS_CLOSED);
    const item = this.sink.listQueued(sessionId).find((q) => q.id === itemId);
    if (!item) return false;
    this.sink.commit([{ event: { type: 'queue.deleted', sessionId, itemId }, sessionId }]);
    if (item.ownTurn) this.ownTurns?.dropped(itemId);
    return true;
  }

  /** Stop the running turn. What the program began by itself and still waits to be shown goes with it. */
  cancelTurn(sessionId: string): boolean {
    const session = this.sink.getSession(sessionId);
    if (session?.status !== 'closed') {
      for (const item of this.sink.listQueued(sessionId)) if (item.ownTurn?.isHeld) this.deleteQueuedMessage(sessionId, item.id);
    }
    const turnId = session?.activeTurnId ?? (session?.status === 'suspended' ? this.sink.getActiveSuspension(sessionId)?.turnId : undefined);
    if (turnId && this.isSessionPaused?.(sessionId) && !this.pausedTurns.has(sessionId, turnId)) {
      this.pausedTurns.set(sessionId, {
        turnId,
        explicitOwnerTurn: this.activeAbortControllers.get(sessionId)?.explicitOwnerTurn ?? false,
        beganByItself: this.sink.hasBegunByItself(sessionId),
      });
    } else if (this.dropPausedTurn(sessionId)) {
      return true;
    }
    const hadLeft = this.endLeftReplies(sessionId);
    const stopped = this.interruptTurn(sessionId);
    if (stopped) this.stops.set(sessionId, this.stopCount(sessionId) + 1);
    return stopped || hadLeft;
  }

  /**
   * Another machine has gone on with this reply, so it is over here and takes no further step. Nothing waits for an answer any
   * more, and the session is free. The calls that run go on to their end, and `ended` hears of each. Those that are
   * `isOnlyWaiting` end with the reply. Gives when the last call is over, and nothing when none runs.
   */
  leaveReply(sessionId: string, turnId: string, reason: string, { isOnlyWaiting, ended }: {
    readonly isOnlyWaiting: (call: ToolActivitySummary) => boolean;
    readonly ended: (end: EndOfLeftCall) => void;
  }): Promise<void> | undefined {
    const session = this.sink.getSession(sessionId);
    if (session?.status === 'suspended') {
      this.interruptTurn(sessionId);
      return undefined;
    }
    if (session?.activeTurnId !== turnId) {
      if (this.pausedTurns.has(sessionId, turnId)) this.dropPausedTurn(sessionId);
      return undefined;
    }
    const asking = new Set([...this.pendingApprovals.keys()].flatMap((id) => {
      const card = this.sink.getApproval(id);
      return card?.turnId === turnId ? [card.callId] : [];
    }));
    const calls = new Map<string, ToolActivitySummary>();
    for (const [key, { shown }] of this.activeToolMeta) {
      if (!key.startsWith(SessionEngine.toolMetaKey(sessionId, turnId, '')) || shown?.status !== 'running') continue;
      if (!asking.has(shown.callId) && !isOnlyWaiting(shown)) calls.set(shown.callId, shown);
    }
    const active = this.activeAbortControllers.get(sessionId);
    const over = Promise.withResolvers<void>();
    const goesOn = active?.turnId === turnId && calls.size > 0;
    if (goesOn) {
      this.activeAbortControllers.delete(sessionId);
      this.leftReplies.set(turnId, { sessionId, controller: active.controller, calls, ended, over });
    }
    // Before the cards are gone, as nothing follows from that any more.
    this.abortAndClearControllerForTurn(sessionId, turnId);
    this.denyPendingApprovalsForTurn(sessionId, turnId, reason);
    this.pausedTurns.take(sessionId);
    const reply = this.sink.lastMessage(sessionId, (message) => message.role === 'assistant' && message.turnId === turnId);
    const effectId = this.activeTurnEffectIds.get(SessionEngine.turnKey(sessionId, turnId));
    if (reply) this.storeCancelled(sessionId, turnId, reply.id, this.replyParts.restOf(sessionId, turnId, reply.content), true);
    if (effectId !== undefined) this.sink.markOutboxDone(effectId);
    return goesOn ? over.promise : undefined;
  }

  /** Whether another machine has gone on with this reply while calls of it still run here. */
  isLeft(turnId: string): boolean {
    return this.leftReplies.has(turnId);
  }

  /** For a step of a reply that takes none any more: it waits until the calls that still run are over, and the reply with them. */
  async untilLeftReplyIsOver(turnId: string): Promise<void> {
    await this.leftReplies.get(turnId)?.over.promise;
  }

  /** What a call has brought whose reply goes on on another machine. */
  endLeftCall(turnId: string, callId: string, end: Omit<EndOfLeftCall, 'call'>): void {
    const left = this.leftReplies.get(turnId);
    const call = left?.calls.get(callId);
    if (!left || !call) return;
    left.calls.delete(callId);
    // It takes no step after this one.
    if (left.calls.size === 0) this.endLeft(turnId, left);
    if (end.status === 'cancelled') return;
    this.emitLateToolResult(left.sessionId, callId, end.status, end, turnId);
    left.ended({ ...end, call });
  }

  private endLeft(turnId: string, { controller, over }: LeftReply): void {
    this.leftReplies.delete(turnId);
    controller.abort();
    over.resolve();
  }

  /** Ends the calls of replies that another machine has gone on with. Gives whether there were some. */
  endLeftReplies(sessionId?: string): boolean {
    const its = [...this.leftReplies].filter(([, left]) => sessionId === undefined || left.sessionId === sessionId);
    for (const [turnId, left] of its) this.endLeft(turnId, left);
    return its.length > 0;
  }

  /** The questions that something here still waits for, though another machine has ended them. */
  endedElsewhere(sessionId: string): ApprovalRecord[] {
    return [...this.pendingApprovals.keys()].flatMap((id) => {
      const card = this.sink.getApproval(id);
      return card?.sessionId === sessionId && card.status !== 'pending' ? [card] : [];
    });
  }

  /** What had asked these questions goes on on another machine, and asks them there. */
  withdrawApprovals(ids: ReadonlySet<string>, reason: string): void {
    this.endApprovals(({ id }) => ids.has(id), reason);
  }

  /** Whether a pause cut off a turn of the session, or just this one. It goes on when the session is resumed. */
  isCutOffByPause(sessionId: string, turnId?: string): boolean {
    const turn = this.pausedTurns.get(sessionId);
    return turn !== undefined && (turnId === undefined || turn.turnId === turnId);
  }

  /** Whether what the running turn of a session does is only interrupted: for a message, or by a pause. */
  isTurnInterrupted(sessionId: string): boolean {
    const turnId = this.sink.getSession(sessionId)?.activeTurnId;
    return turnId ? this.isStoppedForMessage(sessionId, turnId) || this.pausedTurns.has(sessionId, turnId) : false;
  }

  /** Whether the session goes on with a message that this turn is stopped for: until it is deleted, it waits in the queue. */
  private isStoppedForMessage(sessionId: string, turnId: string): boolean {
    const messages = this.steeredTurns.get(turnId);
    return messages !== undefined && this.sink.listQueued(sessionId).some(({ id }) => messages.includes(id));
  }

  /**
   * The session was stopped while it was paused: what the pause cut off does not go on, and whoever waits for it hears
   * that. False when there is nothing to say, or when the turn still ends and says it itself.
   */
  dropPausedTurn(sessionId: string): boolean {
    const turn = this.pausedTurns.take(sessionId);
    const session = this.sink.getSession(sessionId);
    if (!turn || !session || session.activeTurnId === turn.turnId) return false;
    const { turnId } = turn;
    const reply = this.sink.lastMessage(sessionId, (m) => m.turnId === turnId && m.role === 'assistant');
    if (!reply) return false;
    this.sink.commit([{
      event: { type: 'turn.cancelled', sessionId, turnId, assistantMessageId: reply.id, partialContent: reply.content },
      sessionId,
    }]);
    this.lifecycleHooks?.onPausedTurnDropped?.({ sessionId });
    return true;
  }

  /** Takes everything after a message out of an idle session, with null all of it, and says how many messages these were. */
  takeBackTo(sessionId: string, upToMessageId: string | null): number {
    this.dropIfTakenBack(sessionId, upToMessageId);
    return this.sink.rewindSessionMessages(sessionId, upToMessageId);
  }

  /** What a pause cut off does not go on when its reply is taken out of the session. */
  private dropIfTakenBack(sessionId: string, upToMessageId: string | null): void {
    const turnId = this.pausedTurns.get(sessionId)?.turnId;
    if (turnId === undefined) return;
    const messages = this.sink.listMessages(sessionId);
    const kept = messages.slice(0, messages.findIndex(({ id }) => id === upToMessageId) + 1);
    const reply = messages.findLast((message) => message.turnId === turnId && message.role === 'assistant');
    if (!reply || !kept.includes(reply)) this.dropPausedTurn(sessionId);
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
      if (session.activeTurnId) this.steeredTurns.delete(session.activeTurnId);
      if (active) active.controller.abort();
      this.denyPendingApprovalsForTurn(sessionId, undefined, STOPPED_BEFORE_ANSWER);
      this.sink.cancelActiveSuspensions(sessionId);
      for (const assistant of this.sink.listStreamingMessages(sessionId)) {
        if (assistant.role !== 'assistant') continue;
        const msgTurnId = assistant.turnId ?? targetTurnId ?? sessionId;
        const isPaused = this.pausedTurns.has(sessionId, msgTurnId);
        this.sink.commit([{
          event: {
            type: 'turn.cancelled', sessionId, turnId: msgTurnId, assistantMessageId: assistant.id, partialContent: assistant.content,
            ...(isPaused ? { isPaused } : {}),
          },
          sessionId,
        }]);
      }
      const fleetUpdate = this.buildSessionFleetUpsertEvent(sessionId, 'idle', false);
      this.sink.commit([fleetUpdate.entry]);
      if (!fleetUpdate.isTerminated) this.drainNextQueuedTurn(sessionId);
      return true;
    }
    if (!session.activeTurnId) return false;
    const active = this.activeAbortControllers.get(sessionId);
    if (active) { active.controller.abort(); this.denyPendingApprovalsForTurn(sessionId, active.turnId, STOPPED_BEFORE_ANSWER); return true; }
    // If no live controller exists (e.g. recovered orphan turn), settle immediately across all branches.
    const assistant = this.sink.listStreamingMessages(sessionId).findLast((m) => m.turnId === session.activeTurnId && m.role === 'assistant');
    if (assistant) this.endPlaceWait(sessionId, session.activeTurnId, assistant.id, 'cancelled');
    this.settleTurnCancelled(sessionId, session.activeTurnId, assistant?.id ?? randomUUID(), assistant?.content ?? '');
    return true;
  }

  private startTurnInternal(
    session: SessionRecord, content: string, dequeuedItemId?: string,
    explicitOwnerTurn = dequeuedItemId === undefined, attachments?: readonly AttachmentRecord[],
    continuation?: TurnContinuation, ownTurn?: Omit<OwnTurnRequest, 'content'>, messageId?: string, beganByItself = false,
    after?: string | null, happened?: MessageRecord['happened'], asBranch?: QueuedMessageRecord['beginsBranch'], place: PlaceOfTurn = HERE,
    turnId: string = randomUUID(),
  ): { readonly userMessageId: string; readonly assistantMessageId: string; readonly turnId: string } {
    const now = Date.now();
    const userMessageId = dequeuedItemId ?? ownTurn?.messageId ?? messageId ?? randomUUID();
    const driverId = ownTurn?.driverId ?? session.driverId;
    const assistantMessageId = randomUUID();
    const resolvedAttachments = attachments ?? ownTurn?.attachments ?? (dequeuedItemId ? this.sink.getQueuedAttachments(dequeuedItemId) : undefined);
    const written = dequeuedItemId ? this.sink.getQueuedChoice(dequeuedItemId) : undefined;
    const options = written && written.driverId === session.driverId && written.model === session.model ? written.options : session.options;
    const activeLeaf = session.activeLeafId ? this.sink.getMessage(session.activeLeafId) : undefined;
    const branchesAt = asBranch?.after === undefined ? undefined : this.sink.getMessage(asBranch.after);
    // When what it comes after was deleted while it waited, it goes on with the chat like any other.
    const beginsBranch = asBranch !== undefined && (asBranch.after === undefined || branchesAt?.sessionId === session.id);
    const parentMessage = beginsBranch ? branchesAt
      : after !== undefined
        ? (after === null ? undefined : this.sink.getMessage(after))
        : (activeLeaf && activeLeaf.sessionId === session.id ? activeLeaf : undefined) ?? this.sink.lastMessage(session.id);
    const takenBack = after === undefined ? undefined : this.sink.rewindEntry(session.id, after);
    const leafId = takenBack?.event.type === 'session.rewound' ? takenBack.event.activeLeafId : session.activeLeafId;
    // A second beginning of the chat has to say that nothing comes before it.
    const activeBranchId = parentMessage
      ? parentMessage.branchId
      : beginsBranch || leafId === BEFORE_FIRST_MESSAGE ? randomUUID() : undefined;
    // As with `asNewestMessage`: the clock can have been set back since the one above.
    const createdAt = Math.max(now, parentMessage?.createdAt ?? 0);
    const userMessage = {
      id: userMessageId, sessionId: session.id, turnId,
      ...(parentMessage ? { parentId: parentMessage.id } : {}),
      ...(activeBranchId ? { branchId: activeBranchId } : {}),
      role: 'user', content, driverId, deliveryState: 'sent',
      ...(resolvedAttachments && resolvedAttachments.length > 0 ? { attachments: [...resolvedAttachments] } : {}),
      ...(ownTurn && !ownTurn.isTyped ? { ownTurn: storedOwnTurn(ownTurn.reason) } : {}),
      ...(happened ? { happened } : {}),
      createdAt, updatedAt: createdAt,
    } satisfies MessageRecord;
    const events: CommitEntry[] = takenBack ? [takenBack] : [];
    const goesOnFrom = this.pausedTurns.take(session.id)?.turnId;
    if (dequeuedItemId) {
      events.push({ event: { type: 'queue.dequeued', sessionId: session.id, itemId: dequeuedItemId, turnId }, sessionId: session.id });
    }
    events.push(
      { event: { type: 'message.upserted', message: userMessage }, sessionId: session.id },
      ...(beginsBranch ? [{
        event: { type: 'session.updated' as const, session: { ...session, activeLeafId: userMessageId, updatedAt: now }, branchSwitched: true as const },
        sessionId: session.id,
      }] : []),
    );
    if (place.at !== 'here') {
      this.goOnElsewhere(session, userMessage, events, place, { explicitOwnerTurn, beganByItself }, beginsBranch);
      return { userMessageId, assistantMessageId, turnId };
    }
    if (place.note !== undefined) this.addNote({ sessionId: session.id, id: `here_${turnId}`, text: place.note, tone: 'plain' });
    events.push(
      {
        event: {
          type: 'turn.started',
          sessionId: session.id,
          turnId,
          userMessageId,
          assistantMessageId,
          driverId,
          ...(activeBranchId ? { branchId: activeBranchId } : {}),
          ...(goesOnFrom ? { goesOnFrom } : {}),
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
            driverId,
            label: session.title,
            status: 'running',
            isBackgroundService: false,
            updatedAt: now,
          },
        },
        sessionId: session.id,
      },
    );

    if (beginsBranch) this.onBranchBegins?.(session.id);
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
          // A very long one is read from its message
          ...(content.length > VERY_LONG_CHARS ? {} : { prompt: content }),
          explicitOwnerTurn,
          ...(beganByItself ? { beganByItself } : {}),
          ...(resolvedAttachments && resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
          ...(options && options.length > 0 ? { options } : {}),
          ...(continuation ? { continuation } : {}),
          ...(ownTurn ? { ownTurn: ownTurn.reason } : {}),
        },
      },
    ]);
    void this.drainOutbox();
    return { userMessageId, assistantMessageId, turnId };
  }

  /** No turn begins here for this message. Its reply is written on another machine, or says why nobody can go on with it. */
  private goOnElsewhere(
    session: SessionRecord, message: MessageForElsewhere, events: readonly CommitEntry[],
    place: Exclude<PlaceOfTurn, { readonly at: 'here' }>, by: SentBy, beginsBranch: boolean,
  ): void {
    const { turnId, driverId, branchId, createdAt } = message;
    if (beginsBranch) this.onBranchBegins?.(session.id);
    // The chat shows one of its branches.
    this.sink.commit([...events, ...(session.activeLeafId || beginsBranch
      ? [{ event: { type: 'session.updated' as const, session: { ...session, activeLeafId: message.id, updatedAt: createdAt } }, sessionId: session.id }]
      : [])]);
    const why = place.at === 'nowhere' ? place.why : this.elsewhere?.begin(message, by);
    if (why === undefined) return;
    const now = Date.now();
    this.sink.commit(this.sink.asNewestMessage({
      id: randomUUID(), sessionId: session.id, turnId, parentId: message.id, ...(branchId ? { branchId } : {}), role: 'assistant',
      content: `Error: ${why}`, ...(driverId ? { driverId } : {}), deliveryState: 'failed', error: why, createdAt: now, updatedAt: now,
    }));
  }

  // -------------------------------------------------------------------------
  // Live Turn Telemetry & Settlement
  // -------------------------------------------------------------------------

  /** The turn stopped to wait, so its reply is written so far. */
  private settleSuspendedTurnMessage(sessionId: string, assistantMessageId: string): void {
    if (this.disposed || this.sink.isClosed()) return;
    const message = this.sink.getMessage(assistantMessageId);
    if (message?.deliveryState !== 'streaming') return;
    this.sink.commit([{ event: { type: 'message.upserted', message: { ...message, deliveryState: 'sent', updatedAt: Date.now() } }, sessionId }]);
  }

  /**
   * The running reply has taken in what was sent since it began, and goes on below that. Gives the message it goes on in, and
   * nothing when it stands at the end already.
   */
  goOnBelow(sessionId: string, turnId: string): MessageRecord | undefined {
    if (this.disposed || this.sink.isClosed() || this.isSupersededTurn(sessionId, turnId)) return undefined;
    return this.replyParts.goOnBelow(sessionId, turnId);
  }

  /** The model gave no answer to what stands at the end of the running reply, but calls of it go on. The rest as `goOnBelow`. */
  goOnAfterFailure(sessionId: string, turnId: string, error: unknown): MessageRecord | undefined {
    if (this.disposed || this.sink.isClosed() || this.isSupersededTurn(sessionId, turnId)) return undefined;
    return this.replyParts.goOnAfterFailure(sessionId, turnId, this.whyItFailed(error));
  }

  private whyItFailed(error: unknown): string {
    if (isStorageError(error)) return withReason('The agent could not go on', error, dirname(this.sink.db.filename));
    return error instanceof Error ? error.message : String(error);
  }

  /**
   * Puts a message at the end of a chat that is neither to the agent nor from its reply. A reply that is being written there
   * finishes what it is at where it is, and goes on below the message with its next step.
   */
  addBeside(message: MessageRecord): void {
    const { sessionId } = message;
    this.sink.commit(this.sink.asNewestMessage(message));
    const turnId = this.sink.getSession(sessionId)?.activeTurnId;
    if (turnId) this.replyParts.wroteBeside(sessionId, turnId);
  }

  /** The message that a reply goes on in, which began in `messageId`. */
  private replyNow(sessionId: string, turnId: string, messageId: string): string {
    return this.replyParts.now(sessionId, turnId, messageId);
  }

  /** Finds the message for the next step of a reply. While nothing can be stored, it goes on in the one it is in. */
  private inItsPlace<T>(place: () => T, otherwise: T): T {
    try {
      return place();
    } catch (err) {
      if (!isStorageError(err)) throw err;
      return otherwise;
    }
  }

  /**
   * Stores what a reply has done. Nothing of it is lost when that fails: it waits in its order and is stored as soon as
   * something can be. False when it waits.
   */
  private storeStep(sessionId: string, turnId: string, step: () => CommitEntry[]): boolean {
    const key = SessionEngine.turnKey(sessionId, turnId);
    const waiting = this.unstoredSteps.get(key);
    if (waiting) {
      waiting.steps.push(step);
      return false;
    }
    try {
      this.sink.commit(step());
      return true;
    } catch (err) {
      if (this.disposed || this.sink.isClosed() || !isStorageError(err)) throw err;
      this.unstoredSteps.set(key, { sessionId, steps: [step], why: err });
      void rest().then(() => this.untilStored(() => this.storeSteps(key)));
      return false;
    }
  }

  private storeSteps(turnKey: string): void {
    const waiting = this.unstoredSteps.get(turnKey);
    if (!waiting) return;
    if (this.sink.getSession(waiting.sessionId)) {
      try {
        this.sink.commit(waiting.steps.flatMap((step) => step()));
      } catch (err) {
        waiting.why = err;
        if (isStorageError(err)) throw err;
        console.error('[goodvibes:session-engine] What a reply did could not be stored:', err);
      }
    }
    this.unstoredSteps.delete(turnKey);
  }

  /**
   * The same for what a reply does to the computer. While that can't be stored, as on a full disk, the reply takes no further
   * step, and its end says why. It goes on while something else only writes at that moment.
   */
  private storeDeed(sessionId: string, turnId: string, step: () => CommitEntry[]): void {
    if (this.storeStep(sessionId, turnId, step)) return;
    const key = SessionEngine.turnKey(sessionId, turnId);
    const why = this.unstoredSteps.get(key)?.why;
    const active = this.activeAbortControllers.get(sessionId);
    if (isOnlyBusy(why) || active?.turnId !== turnId || active.controller.signal.aborted) return;
    this.unstorable.set(key, this.whyItFailed(why));
    active.controller.abort();
  }

  emitDelta(sessionId: string, turnId: string, messageId: string, said: string): void {
    if (!said || this.isSupersededTurn(sessionId, turnId)) return;
    const delta = this.inItsPlace(() => this.replyParts.says(sessionId, turnId, said), said);
    if (!delta) return;
    const assistantMessageId = this.replyNow(sessionId, turnId, messageId);
    this.sink.emitStreamingDelta({ type: 'turn.delta', sessionId, turnId, assistantMessageId, delta }, sessionId);
  }

  emitThinkingDelta(sessionId: string, turnId: string, messageId: string, thought: string): void {
    if (!thought || this.isSupersededTurn(sessionId, turnId)) return;
    const delta = this.inItsPlace(() => this.replyParts.says(sessionId, turnId, thought), thought);
    if (!delta) return;
    const assistantMessageId = this.replyNow(sessionId, turnId, messageId);
    this.sink.emitStreamingDelta({ type: 'turn.thinking_delta', sessionId, turnId, assistantMessageId, delta }, sessionId);
  }

  emitUsage(sessionId: string, turnId: string, usage: TurnUsage): void {
    this.storeStep(sessionId, turnId, () => [{ event: { type: 'turn.usage', sessionId, turnId, usage }, sessionId }]);
  }

  /**
   * What a reply has cost, known only after it has ended. `said` is what was said of its use before. When the
   * reply has been taken back since, the session still has the cost, for as long as no other reply has used anything.
   */
  addLateCost(sessionId: string, turnId: string, said: TurnUsage, cost: Cost): void {
    if (this.disposed || this.sink.isClosed()) return;
    const known = this.sink.usageOfTurn(sessionId, turnId);
    if (!known && !isDeepStrictEqual(this.sink.getSession(sessionId)?.lastUsage, said)) return;
    const { costUsd: _formerUsd, costIs: _formerKind, ...tokens } = known?.usage ?? said;
    this.sink.commit([{
      event: {
        type: 'turn.usage', sessionId, turnId, usage: { ...tokens, ...cost },
        ...(known?.isOfEarlierTurn ? { isOfEarlierTurn: true as const } : {}),
      },
      sessionId,
    }]);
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

  /** A row of a turn that is no work of its own: the turn may still be tried again as if nothing had run. */
  showRow(sessionId: string, turnId: string, row: ToolActivitySummary): void {
    if (this.disposed || this.sink.isClosed()) return;
    this.sink.commit([{ event: { type: 'turn.tool_call', sessionId, turnId, tool: row }, sessionId }]);
  }

  /** A step takes as long as it works: the time it waited for the user's answer is no part of that. */
  private beginAtAnswer({ sessionId, turnId, callId }: { readonly sessionId: string; readonly turnId: string; readonly callId: string }): void {
    const metaKey = SessionEngine.toolMetaKey(sessionId, turnId, callId);
    const meta = this.activeToolMeta.get(metaKey);
    if (!meta) return;
    const now = Date.now();
    this.activeToolMeta.set(metaKey, { ...meta, startedAt: now, answeredAt: now });
    if (meta.shown?.status === 'running') this.emitToolCall(sessionId, turnId, meta.shown);
  }

  emitToolCall(sessionId: string, turnId: string, shown: ToolActivitySummary): void {
    if (!isWaitRow(shown)) this.markTurnExecutedTool(sessionId, turnId);
    this.inItsPlace(() => this.replyParts.calls(sessionId, turnId, shown), undefined);
    const metaKey = SessionEngine.toolMetaKey(sessionId, turnId, shown.callId);
    const prev = this.activeToolMeta.get(metaKey);
    const tool = prev?.answeredAt !== undefined && shown.startedAt < prev.answeredAt ? { ...shown, startedAt: prev.answeredAt } : shown;
    this.activeToolMeta.set(metaKey, {
      ...(prev?.answeredAt !== undefined ? { answeredAt: prev.answeredAt } : {}),
      toolName: tool.toolName,
      ...(prev?.riskClass !== undefined ? { riskClass: prev.riskClass } : {}),
      callDetail: tool.detail ?? prev?.callDetail,
      rawInput: prev?.rawInput,
      startedAt: tool.startedAt ?? prev?.startedAt ?? Date.now(),
      shown: tool,
      ...(prev?.deletes !== undefined ? { deletes: prev.deletes } : {}),
    });
    if (this.activeToolMeta.size > 1_000) {
      const oldest = this.activeToolMeta.keys().next().value;
      if (oldest !== undefined) this.activeToolMeta.delete(oldest);
    }
    this.storeDeed(sessionId, turnId, () => [{
      event: { type: 'turn.tool_call', sessionId, turnId, tool: { ...tool, label: withDeletedPaths(tool.label, prev?.deletes) } },
      sessionId,
    }]);
  }

  /** Shown at the call as long as it runs. */
  emitToolProgress(sessionId: string, turnId: string, callId: string, progress: string, since?: number): void {
    if (this.disposed || this.sink.isClosed()) return;
    try {
      this.sink.commit([{
        event: { type: 'turn.tool_progress', sessionId, turnId, callId, progress, ...(since !== undefined ? { since } : {}) },
        sessionId,
      }]);
    } catch (err) {
      // The next one takes its place, or the result does.
      if (!isStorageError(err)) throw err;
    }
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
    this.replyParts.callEnded(sessionId, turnId, callId);
    const metaKey = SessionEngine.toolMetaKey(sessionId, turnId, callId);
    const meta = this.activeToolMeta.get(metaKey);
    const toolName = meta?.toolName ?? 'unknown';
    this.activeToolMeta.delete(metaKey);
    const kept = output?.text ? boundToolOutput(output) : undefined;
    const finishedAt = Date.now();
    const isCutOff = status === 'cancelled' && this.pausedTurns.has(sessionId, turnId);
    this.storeDeed(sessionId, turnId, () => [
      {
        event: {
          type: 'turn.tool_result',
          sessionId,
          turnId,
          callId,
          status,
          ...(detail !== undefined ? { detail } : {}),
          ...(error !== undefined ? { error } : {}),
          finishedAt,
          ...(isCutOff ? { isCutOff } : {}),
          ...(kept ? { output: describeToolOutput(kept) } : {}),
          ...(output?.files?.length ? { attachments: this.keepFiles(sessionId, output.files) } : {}),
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
        ...(detail !== undefined ? { detail } : {}),
        ...(error !== undefined ? { error } : {}),
        ...(meta?.callDetail !== undefined ? { callDetail: meta.callDetail } : {}),
        rawInput: meta.rawInput,
        ...(meta?.startedAt !== undefined ? { startedAt: meta.startedAt } : {}),
      });
      return outcome && typeof outcome === 'object' && typeof outcome.additionalContext === 'string' && outcome.additionalContext.trim()
        ? outcome.additionalContext
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** Pictures and files a call brought, when its result comes from a program that says nothing of them. */
  addFilesToReply(sessionId: string, turnId: string, attachments: readonly AttachmentRecord[]): void {
    if (this.disposed || this.sink.isClosed() || attachments.length === 0 || !this.sink.getSession(sessionId)) return;
    this.storeStep(sessionId, turnId, () => [{ event: { type: 'turn.files', sessionId, turnId, attachments: this.keepFiles(sessionId, attachments) }, sessionId }]);
  }

  /** The end of a call that went on after its reply, for the row it has there. Without `ofTurn` it is the newest call of that id. */
  emitLateToolResult(
    sessionId: string,
    callId: string,
    status: 'done' | 'error' | 'cancelled',
    { detail = '', error, output }: { readonly detail?: string | undefined; readonly error?: string | undefined; readonly output?: ToolOutput | undefined },
    ofTurn?: string,
  ): void {
    if (this.disposed || this.sink.isClosed()) return;
    const turnId = this.sink.turnOfCall(sessionId, callId, ofTurn);
    // Without words of its own, the end still replaces what the row said while the call ran.
    if (turnId) this.emitToolResult(sessionId, turnId, callId, status, detail, error, output);
  }

  /** A reply of its own for text a program hands over after the turn `turnId` has ended. */
  addLateReply(sessionId: string, turnId: string, text: string): void {
    if (this.disposed || this.sink.isClosed() || this.getSessionUnavailableReason(sessionId)) return;
    const id = randomUUID();
    const at = Date.now();
    this.storeStep(sessionId, turnId, () => this.sink.asNewestMessage({
      id, sessionId, turnId, role: 'assistant', content: text,
      deliveryState: 'sent', createdAt: at, updatedAt: at,
    }));
    for (const listener of this.lateReplyListeners) {
      try { listener({ sessionId, turnId, text }); } catch { /* a listener never breaks the reply */ }
    }
  }

  /** Told of every reply that is added without a turn of its own. */
  onLateReply(listener: (reply: { readonly sessionId: string; readonly turnId: string; readonly text: string }) => void): void {
    this.lateReplyListeners.add(listener);
  }

  /**
   * Keep a call made without a model, such as a workflow's tool step, as a reply that holds only
   * that call. Returns how to say how it went.
   */
  startLoneToolCall(
    sessionId: string,
    turnId: string,
    call: Pick<ToolActivitySummary, 'callId' | 'toolName' | 'label' | 'detail'>,
  ): (status: 'done' | 'error' | 'cancelled', result: { readonly detail?: string | undefined; readonly error?: string | undefined; readonly output?: ToolOutput | undefined }) => void {
    const id = randomUUID();
    const startedAt = Date.now();
    this.sink.commit([
      ...this.sink.asNewestMessage({
        id, sessionId, turnId, role: 'assistant', content: '', deliveryState: 'streaming', tools: [], parts: [], createdAt: startedAt, updatedAt: startedAt,
      }),
      {
        event: {
          type: 'turn.tool_call',
          sessionId,
          turnId,
          tool: {
            callId: call.callId,
            toolName: call.toolName,
            status: 'running',
            label: call.label,
            ...(call.detail !== undefined ? { detail: call.detail } : {}),
            startedAt,
          },
        },
        sessionId,
      },
    ]);
    return (status, result) => {
      if (this.disposed || this.sink.isClosed()) return;
      const finishedAt = Date.now();
      const kept = result.output?.text ? boundToolOutput(result.output) : undefined;
      this.storeStep(sessionId, turnId, () => [{
        event: {
          type: 'turn.tool_result',
          sessionId,
          turnId,
          callId: call.callId,
          status,
          ...(result.detail !== undefined ? { detail: result.detail } : {}),
          ...(result.error !== undefined ? { error: result.error } : {}),
          finishedAt,
          ...(kept ? { output: describeToolOutput(kept) } : {}),
          ...(result.output?.files?.length ? { attachments: this.keepFiles(sessionId, result.output.files) } : {}),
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
    this.endApprovals((card) => card.sessionId === sessionId && (turnId === undefined || card.turnId === turnId)
      && !(turnCompleted && this.pendingApprovals.get(card.id)?.outlivesTurn), reason);
  }

  /** Nobody waits any more for the answers to these cards. */
  private endApprovals(isIts: (card: Pick<ApprovalRecord, 'id' | 'sessionId' | 'turnId'>) => boolean, reason: string): void {
    const now = Date.now();
    for (const [approvalId, pending] of [...this.pendingApprovals.entries()]) {
      const { sessionId } = pending;
      if (!isIts({ id: approvalId, sessionId, turnId: pending.turnId })) continue;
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
          const { sessionId } = existing;
          if (!isIts(existing)) continue;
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
    // Whoever knows it says so: a chat that was stopped and has a message since goes on, although its entry is still done.
    const isTerminated = this.isSessionTerminated ? this.isSessionTerminated(sessionId) : existingFleetNode?.status === 'done';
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

  /** Runs `store`, and keeps it when nothing can be written, so that the turn ends the same way as soon as something can. */
  private storeEnd(sessionId: string, turnId: string, storeIt: () => void): void {
    const key = SessionEngine.turnKey(sessionId, turnId);
    const store = (): void => {
      this.storeSteps(key);
      storeIt();
    };
    try {
      store();
    } catch (err) {
      if (isStorageError(err)) this.unstoredEnds.set(key, store);
      throw err;
    }
  }

  /** `content` is what the message says that the reply ended in, as far as its program knows of others. */
  settleTurnCompleted(sessionId: string, turnId: string, messageId: string, content: string): void {
    const assistantMessageId = this.replyNow(sessionId, turnId, messageId);
    this.storeEnd(sessionId, turnId, () => {
      this.storeCompleted(sessionId, turnId, assistantMessageId, this.replyParts.restOf(sessionId, turnId, content));
    });
  }

  /** All that the reply has said, of which `last` stands in its last message. */
  private wholeReply(sessionId: string, turnId: string, last: string): string {
    return this.replyParts.isDivided(sessionId, turnId) ? this.sink.textOfReply(sessionId, turnId) : last;
  }

  private storeCompleted(sessionId: string, turnId: string, assistantMessageId: string, content: string): void {
    this.abortAndClearControllerForTurn(sessionId, turnId);
    this.denyPendingApprovalsForTurn(sessionId, turnId, 'The agent finished without waiting for your answer', true);
    this.clearToolMetaForTurn(sessionId, turnId);
    if (this.pausedTurns.has(sessionId, turnId)) this.pausedTurns.take(sessionId);
    if (this.isSupersededTurn(sessionId, turnId)) return;
    const fleetUpdate = this.buildSessionFleetUpsertEvent(sessionId, 'idle');
    this.sink.commit([{ event: { type: 'turn.completed', sessionId, turnId, assistantMessageId, content }, sessionId }, fleetUpdate.entry]);
    const said = this.wholeReply(sessionId, turnId, content);
    void Promise.resolve(this.lifecycleHooks?.onPostTurn?.({ sessionId, turnId, status: 'completed', content: said })).catch(() => {});
    if (!fleetUpdate.isTerminated) this.drainNextQueuedTurn(sessionId);
  }

  settleTurnCancelled(sessionId: string, turnId: string, messageId: string, partialContent: string): void {
    const why = this.unstorable.get(SessionEngine.turnKey(sessionId, turnId));
    if (why !== undefined && !this.pausedTurns.has(sessionId, turnId)) {
      this.settleTurnFailed(sessionId, turnId, messageId, why, true);
      return;
    }
    const assistantMessageId = this.replyNow(sessionId, turnId, messageId);
    this.storeEnd(sessionId, turnId, () => {
      this.storeCancelled(sessionId, turnId, assistantMessageId, this.replyParts.restOf(sessionId, turnId, partialContent));
    });
  }

  /** `isCutOff`: it goes on on another machine. */
  private storeCancelled(sessionId: string, turnId: string, assistantMessageId: string, partialContent: string, isCutOff = false): void {
    this.abortAndClearControllerForTurn(sessionId, turnId);
    this.denyPendingApprovalsForTurn(sessionId, turnId, STOPPED_BEFORE_ANSWER);
    this.clearToolMetaForTurn(sessionId, turnId);
    const isPaused = this.pausedTurns.has(sessionId, turnId);
    const isSteered = this.isStoppedForMessage(sessionId, turnId) && !isPaused && !this.isSessionPaused?.(sessionId) && !this.isSessionTerminated?.(sessionId);
    const cutOffFor = isPaused ? 'pause' : isSteered ? 'message' : undefined;
    if (this.isSupersededTurn(sessionId, turnId)) {
      this.steeredTurns.delete(turnId);
      return;
    }
    const fleetUpdate = this.buildSessionFleetUpsertEvent(sessionId, 'idle', true);
    this.sink.commit([
      {
        event: {
          type: 'turn.cancelled', sessionId, turnId, assistantMessageId, partialContent,
          ...(isSteered ? { isSteered } : {}), ...(isPaused ? { isPaused } : {}), ...(isCutOff ? { isCutOff } : {}),
        },
        sessionId,
      },
      fleetUpdate.entry,
    ]);
    this.steeredTurns.delete(turnId);
    const said = this.wholeReply(sessionId, turnId, partialContent);
    void Promise.resolve(this.lifecycleHooks?.onPostTurn?.({ sessionId, turnId, status: 'cancelled', content: said, cutOffFor })).catch(() => {});
    if (!fleetUpdate.isTerminated) this.drainNextQueuedTurn(sessionId);
  }

  settleTurnFailed(sessionId: string, turnId: string, messageId: string, error: string, isUnanswered = false): void {
    const assistantMessageId = this.replyNow(sessionId, turnId, messageId);
    this.storeEnd(sessionId, turnId, () => this.storeFailed(sessionId, turnId, assistantMessageId, error, isUnanswered));
  }

  private storeFailed(sessionId: string, turnId: string, assistantMessageId: string, error: string, isUnanswered: boolean): void {
    if (this.pausedTurns.has(sessionId, turnId)) {
      this.settleTurnCancelled(sessionId, turnId, assistantMessageId, this.sink.getMessage(assistantMessageId)?.content ?? '');
      return;
    }
    this.abortAndClearControllerForTurn(sessionId, turnId);
    this.denyPendingApprovalsForTurn(sessionId, turnId, 'The agent ended with an error before you answered');
    this.clearToolMetaForTurn(sessionId, turnId);
    if (this.isSupersededTurn(sessionId, turnId)) return;
    const fleetUpdate = this.buildSessionFleetUpsertEvent(sessionId, 'error');
    const above = this.sink.endsAtFailureAbove(sessionId, assistantMessageId);
    this.sink.commit([
      ...(above?.entries ?? []),
      {
        event: {
          type: 'turn.failed', sessionId, turnId, assistantMessageId: above?.messageId ?? assistantMessageId, error, ...(isUnanswered ? { isUnanswered } : {}),
        },
        sessionId,
      },
      fleetUpdate.entry,
    ]);
    void Promise.resolve(this.lifecycleHooks?.onPostTurn?.({ sessionId, turnId, status: 'failed', content: error })).catch(() => {});
    if (!fleetUpdate.isTerminated) this.drainNextQueuedTurn(sessionId);
  }

  /**
   * Starts what is next in an idle session that is neither paused nor terminated: the reply that a pause cut off, or else
   * the first message in its queue.
   */
  drainSessionQueue(sessionId: string): boolean {
    if (this.disposed || this.sink.isClosed()) return false;
    const mayBegin = this.mayBegin?.(sessionId) !== false;
    const held = this.held.get(sessionId);
    if (held) {
      held.isQueueNext = true;
      return false;
    }
    if (!mayBegin || this.isSessionPaused?.(sessionId)) return false;
    if (this.isSessionTerminated?.(sessionId)) return false;
    const session = this.sink.getSession(sessionId);
    if (!session || session.status !== 'idle') return false;
    const queued = this.sink.listQueued(sessionId);
    const pausedTurn = this.pausedTurns.get(sessionId);
    if (pausedTurn && (!pausedTurn.instructionId || !queued[0] || this.waitingInstructions(sessionId, queued)[0] !== queued[0])) {
      const { explicitOwnerTurn, beganByItself } = pausedTurn;
      this.startTurnInternal(
        session, GO_ON_AFTER_PAUSE, undefined, explicitOwnerTurn, undefined, { continuesReply: false, crashes: 0 }, undefined, undefined, beganByItself, undefined,
        goingOn('The pause is over, and the reply goes on'),
      );
      return true;
    }
    for (const next of queued) {
      const { id: messageId, ownTurn: reason } = next;
      if (!reason) return this.startQueued(session, next);
      const driverId = this.sink.getQueuedChoice(messageId)?.driverId ?? session.driverId;
      const ownTurn = this.ownTurns?.ready(sessionId, { messageId, driverId, reason, content: next.content });
      if (ownTurn) {
        this.startTurnInternal(session, ownTurn.content, messageId, false, undefined, undefined, ownTurn);
        return true;
      }
      this.sink.commit([{ event: { type: 'queue.deleted', sessionId, itemId: messageId }, sessionId }]);
    }
    return false;
  }

  private drainNextQueuedTurn(sessionId: string): void {
    this.drainSessionQueue(sessionId);
  }

  // -------------------------------------------------------------------------
  // Approvals & Policy
  // -------------------------------------------------------------------------

  private getSessionUnavailableReason(sessionId: string): string | undefined {
    const session = this.sink.getSession(sessionId);
    if (!session) return 'This chat was deleted.';
    return session.status === 'closed' || session.status === 'suspended' ? whyNotIdle(session) : undefined;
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
    readonly placesThere?: ReadonlyMap<string, string> | undefined;
    readonly temporaryFolders?: ((isSandboxed: boolean) => Readonly<Record<string, string>> | undefined) | undefined;
    readonly lookAhead?: LookAhead | undefined;
    readonly rawInput?: Readonly<Record<string, unknown>> | undefined;
    /** For the input that a hook has made of `rawInput`. */
    readonly describe?: DescribeCall | undefined;
    /** The name of the program that makes the call, when it takes no other one for it: a hook can't change it then. */
    readonly takesNoChange?: string | undefined;
    readonly ownsItsInput?: boolean | undefined;
    readonly rawCommandUnverifiable?: string | undefined;
    readonly turnInputParty?: TurnInputParty | undefined;
    readonly goodvibesHomes?: readonly string[] | undefined;
    readonly sandboxed?: boolean | undefined;
    readonly canIsolateNetwork?: boolean | undefined;
    /** No card can be shown for this call. The level judges it the same; what would be a card is not run. */
    readonly autonomous?: boolean | undefined;
    readonly interactiveOwnerPresent?: boolean | undefined;
    /** The user asked for it and not the agent: it goes on when the turn is over. */
    readonly outlivesTurn?: boolean | undefined;
    readonly outgoingFields?: Readonly<Record<string, string | undefined>> | undefined;
    readonly exactMatchFields?: readonly string[] | undefined;
    readonly replyToEnvelopeSenders?: readonly string[] | undefined;
    readonly stripQuotedFields?: readonly string[] | undefined;
    readonly ownerAddresses?: readonly string[] | undefined;
    readonly ownerApproval?: OwnerApproval | undefined;
    readonly signal?: AbortSignal | undefined;
    /**
     * For calls that are judged side by side but get their cards one after the other: called before a card is shown, and over
     * when the one before is answered. `true` when there was one, whose answer can hold for this call too.
     */
    readonly cardTurn?: (() => Promise<boolean>) | undefined;
    readonly takesWhy?: ApprovalRecord['takesWhy'];
  }): Promise<{
    readonly allowed: boolean;
    readonly scope: ApprovalScope;
    readonly reason: string;
    /** The user said no on the card; it is missing when something else refused, or when the card went away unanswered. */
    readonly deniedByUser?: true | undefined;
    /** What the user said with it. */
    readonly deniedWhy?: string | undefined;
    /** The user approved exactly this call, on its card or for longer before. It is missing when a level or a wider rule let it run. */
    readonly confirmedByUser?: true | undefined;
    readonly updatedInput?: Readonly<Record<string, unknown>> | undefined;
    readonly additionalContext?: string | undefined;
    readonly isolateNetwork?: boolean | undefined;
    readonly allowNetworkOnce?: boolean | undefined;
    readonly ownerApproval?: OwnerApproval | undefined;
    /** Not run only because nobody could be asked here. */
    readonly needsApproval?: boolean | undefined;
    /** The call itself can't work, so nobody was asked; `reason` says why. */
    readonly cannotWork?: true | undefined;
  }> {
    if (this.disposed || this.sink.isClosed()) {
      return { allowed: false, scope: 'once', reason: 'GoodVibes is stopping.' };
    }
    const unavailableInit = this.getSessionUnavailableReason(input.sessionId);
    if (unavailableInit) {
      return { allowed: false, scope: 'once', reason: unavailableInit };
    }
    if (this.isLeft(input.turnId)) return { allowed: false, scope: 'once', reason: GOES_ON_ELSEWHERE };
    if (input.signal?.aborted) {
      return { allowed: false, scope: 'once', reason: 'Approval request cancelled before evaluation' };
    }
    const running = this.activeAbortControllers.get(input.sessionId);
    const turn = running?.turnId === input.turnId ? running.controller.signal : undefined;
    let hookRequestedAsk = false;
    let hookAskReason: string | undefined;
    let effectiveRawInput = input.rawInput;
    let effectiveCommand = input.command;
    let effectiveSummary = input.summary;
    let effectiveTargetPaths = input.targetPaths;
    let { placesThere, temporaryFolders, lookAhead } = input;
    let isCallOnCard = true;
    let effectiveOutgoingFields = input.outgoingFields;
    let effectiveExactMatchFields = input.exactMatchFields;
    let effectiveStripQuotedFields = input.stripQuotedFields;
    let hookAdditionalContext: string | undefined;
    let hookWarnings: readonly RuleWarning[] = [];
    const metaKey = SessionEngine.toolMetaKey(input.sessionId, input.turnId, input.callId);
    const recordToolExecMeta = (): void => {
      const prev = this.activeToolMeta.get(metaKey);
      this.activeToolMeta.set(metaKey, {
        toolName: prev?.toolName ?? input.toolName,
        riskClass: input.riskClass,
        ...(prev?.callDetail !== undefined ? { callDetail: prev.callDetail } : {}),
        rawInput: effectiveRawInput ?? prev?.rawInput,
        startedAt: prev?.startedAt ?? Date.now(),
        ...(prev?.shown !== undefined ? { shown: prev.shown } : {}),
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
          takesNoChange: input.takesNoChange,
        });
        if (this.disposed || this.sink.isClosed()) {
          return { allowed: false, scope: 'once', reason: 'GoodVibes is stopping.' };
        }
        const unavailableAfterHook = this.getSessionUnavailableReason(input.sessionId);
        if (unavailableAfterHook) {
          return { allowed: false, scope: 'once', reason: unavailableAfterHook };
        }
        if (input.signal?.aborted) {
          return { allowed: false, scope: 'once', reason: 'It was stopped while its hooks ran.' };
        }
        if (hookRes.updatedInput) {
          effectiveRawInput = { ...(effectiveRawInput ?? {}), ...hookRes.updatedInput };
          const isAnother = !isDeepStrictEqual(effectiveRawInput, input.rawInput);
          const described = isAnother ? await input.describe?.(effectiveRawInput) : undefined;
          const ownSummary = hookRes.updatedInput['summary'];
          isCallOnCard = !isAnother || (described !== undefined && typeof ownSummary !== 'string');
          if (described) {
            ({ label: effectiveSummary, command: effectiveCommand, targetPaths: effectiveTargetPaths, placesThere, temporaryFolders, lookAhead } = described);
            const shown = this.activeToolMeta.get(metaKey)?.shown;
            if (shown) this.emitToolCall(input.sessionId, input.turnId, { ...shown, label: described.label, detail: described.detail });
          }
          if (typeof hookRes.updatedInput['command'] === 'string') {
            effectiveCommand = described?.command ?? hookRes.updatedInput['command'];
          }
          recordToolExecMeta();
          if (typeof ownSummary === 'string') {
            effectiveSummary = ownSummary;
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
          // Re-extract the outgoing fields from the post-hook mutated input so they describe
          // the call as it runs, with recipients/URLs/bodies a pre-tool hook rewrote.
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
        hookWarnings = hookRes.warnings ?? [];
        if (hookRes.decision === 'ask') {
          hookRequestedAsk = true;
          hookAskReason = hookRes.reason ?? ASKED_BY_HOOK;
        } else if (!hookRes.allow || hookRes.decision === 'deny') {
          return {
            allowed: false,
            scope: 'once',
            reason: hookRes.reason ?? REFUSED_BY_HOOK,
            ...(hookAdditionalContext ? { additionalContext: hookAdditionalContext } : {}),
          };
        }
      } catch (err) {
        return { allowed: false, scope: 'once', reason: `The hooks before this call failed: ${err instanceof Error ? err.message : String(err)}` };
      }
    }
    const overrides = this.getSessionOverrides(input.sessionId);
    const levelNow = () => ({
      mode: this.permissionModeOf(input.sessionId),
      autonomyLevel: this.effectiveAutonomyLevel(input.sessionId),
    });
    const effectiveParty: TurnInputParty =
      overrides?.turnInputParty?.party === 'other'
        ? overrides.turnInputParty
        : input.turnInputParty ?? overrides?.turnInputParty ?? { party: 'owner' };
    // Runs nobody watches (schedules, workflows, incoming events) follow the chosen level like any session.
    const forOwner = effectiveParty.party === 'owner';
    // `high`, `max` and `yolo` approve network use.
    const keepsNetwork = ({ mode, autonomyLevel }: ReturnType<typeof levelNow>): boolean =>
      forOwner && (mode === 'just-vibes' || mode === 'yolo' || (mode === 'jev-decides' && autonomyLevel === 'high'));
    const networkFor = (isolateNetwork: boolean | undefined, runsLikeMax = false) =>
      keepsNetwork(policyReq) || runsLikeMax
        ? { isolateNetwork: false, allowNetworkOnce: true }
        : isolateNetwork !== undefined ? { isolateNetwork } : {};
    let requestContext: RequestContext | undefined;
    let policyReq = {
      ...levelNow(),
      sessionId: input.sessionId,
      userSessionId: this.userSessionOf(input.sessionId),
      conversation: () => (requestContext ??= this.requestContext(input.sessionId)),
      workspaceRoot: input.workspaceRoot,
      toolName: input.toolName,
      riskClass: input.riskClass,
      summary: effectiveSummary,
      command: effectiveCommand,
      targetPaths: effectiveTargetPaths,
      placesThere,
      temporaryFolders,
      rawInput: effectiveRawInput,
      ownsItsInput: input.ownsItsInput,
      actsOn: this.policy.targetOf({ toolName: input.toolName, rawInput: effectiveRawInput }),
      rawCommandUnverifiable: input.rawCommandUnverifiable,
      turnInputParty: effectiveParty,
      goodvibesHomes: input.goodvibesHomes,
      ...(input.sandboxed !== undefined ? { sandboxed: input.sandboxed } : {}),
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
    const rules = input.cardTurn ? this.policy.listRules() : [];
    let decision = await this.policy.evaluate(policyReq);
    const isKept = (): boolean => decision.action !== 'deny' && this.policy.matchKept(policyReq, decision.deletes ?? [], 'allow') !== undefined;
    if (
      input.cardTurn
      && (decision.action === 'ask' || (decision.action === 'allow' && hookRequestedAsk && !isKept()))
      && (!input.autonomous || input.interactiveOwnerPresent)
      && await input.cardTurn()
    ) {
      // Judged anew only when the answer can be another one by now: the decision model takes a moment.
      const rulesNow = this.policy.listRules();
      const level = levelNow();
      if (
        level.mode !== policyReq.mode || level.autonomyLevel !== policyReq.autonomyLevel
        || rulesNow.length !== rules.length || rulesNow.some((rule, i) => rule !== rules[i])
      ) {
        policyReq = { ...policyReq, ...level };
        decision = await this.policy.evaluate(policyReq);
      }
    }
    if (this.disposed || this.sink.isClosed()) {
      return { allowed: false, scope: 'once', reason: 'GoodVibes is stopping.' };
    }
    const unavailableAfterEval = this.getSessionUnavailableReason(input.sessionId);
    if (unavailableAfterEval) {
      return { allowed: false, scope: 'once', reason: unavailableAfterEval };
    }
    if (input.signal?.aborted) {
      return { allowed: false, scope: 'once', reason: 'Approval request cancelled during policy evaluation' };
    }
    const runsLikeMax = decision.action === 'allow' && decision.modelUnavailableReason !== undefined;
    if (!this.policy.isModelFailing()) {
      if (this.modelFailureShown.size > 0) this.endModelFailure();
    } else if (decision.action !== 'deny' && decision.modelUnavailableReason !== undefined) {
      this.showModelFailure(input.sessionId, decision.modelUnavailableReason);
    }
    if (decision.action === 'deny') return { allowed: false, scope: 'once', reason: decision.reason, ...hookExtras };
    for (const warning of [...hookWarnings, ...(decision.warnings ?? [])]) this.addRuleNote(input.sessionId, warning, input.turnId);
    const meta = this.activeToolMeta.get(metaKey);
    if (decision.deletes && meta) {
      this.activeToolMeta.set(metaKey, { ...meta, deletes: decision.deletes });
      if (meta.shown) this.emitToolCall(input.sessionId, input.turnId, meta.shown);
    }
    if (hookRequestedAsk && !isKept()) {
      const mergedReason = decision.action === 'allow'
        ? (hookAskReason ?? ASKED_BY_HOOK)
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
        ...(forOwner && this.policy.hasConfirmed(policyReq, decision.deletes ?? []) ? { confirmedByUser: true } : {}),
        ...hookExtras,
        ...networkFor(decision.isolateNetwork, runsLikeMax),
      };
    }

    // What goes wrong here goes wrong in the call too, which then says it.
    const ahead = await lookAhead?.(input.signal).catch(() => undefined);
    if (ahead?.whyNot !== undefined) return { allowed: false, scope: 'once', reason: ahead.whyNot, cannotWork: true, ...hookExtras };
    if (this.disposed || this.sink.isClosed()) return { allowed: false, scope: 'once', reason: 'GoodVibes is stopping.' };
    if (input.signal?.aborted) return { allowed: false, scope: 'once', reason: OVER_BEFORE_ANSWER, ...hookExtras };

    // Nobody can answer in a session a schedule or an incoming event started.
    if (input.autonomous && !input.interactiveOwnerPresent) {
      return {
        allowed: false,
        scope: 'once',
        reason: `Not run: it needs the user's approval, and they can't be asked here. ${decision.modelUnavailableReason === 'unconfigured'
          ? 'No decision model is set up that could decide instead. With one, or at a higher autonomy level, it can run.'
          : decision.reason}`,
        needsApproval: true,
        ...hookExtras,
      };
    }

    // The end of a turn closes its cards. One made after that would stay open.
    if (turn?.aborted && !input.outlivesTurn) {
      return { allowed: false, scope: 'once', reason: OVER_BEFORE_ANSWER, ...hookExtras };
    }

    // On another machine there is no network that could be closed.
    const needsNetworkReview =
      !keepsNetwork(policyReq)
      && !runsOnAnotherMachine(input.toolName)
      && (input.riskClass === 'exec' || input.riskClass === 'network' || Boolean(effectiveCommand))
      && decision.isolateNetwork === true;
    const sess = this.sink.getSession(input.sessionId);
    const canIsolate = input.canIsolateNetwork ?? (sess?.driverId === 'native' && input.sandboxed === true);
    const isNetworkIsolatedCommand = needsNetworkReview && canIsolate;
    const isNetworkIsolationUnavailable = needsNetworkReview && !canIsolate;
    const keep = keptAnswerFor(policyReq, {
      fixedRule: hookRequestedAsk || decision.reachesProduct === true || (decision.decidedBy === 'rule' && decision.hardBoundary === true),
      deletes: decision.deletes ?? [],
      needsUser: this.policy.needsUser(policyReq),
    }, this.policy.hostOf(policyReq));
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
    const fields: PendingApprovalFields = {
      sessionId: input.sessionId,
      turnId: input.turnId,
      toolName: input.toolName,
      workspaceRoot: input.workspaceRoot,
      keep,
      scopes: APPROVAL_SCOPES,
      decisionId: decision.decisionId,
      ...(hasTaintFindings ? { hasTaintFindings: true } : {}),
      ...(concreteOutgoingFields ? { outgoingFields: concreteOutgoingFields } : {}),
      outlivesTurn: input.outlivesTurn,
    };
    const approval: ApprovalRecord = {
      id: randomUUID(),
      sessionId: input.sessionId,
      turnId: input.turnId,
      callId: input.callId,
      toolName: input.toolName,
      riskClass: input.riskClass,
      summary: withDeletedPaths(effectiveSummary, decision.deletes),
      ...(effectiveCommand ? { detail: effectiveCommand } : {}),
      ...(isNetworkIsolatedCommand ? { networkIsolated: true } : {}),
      ...(isNetworkIsolationUnavailable ? { networkIsolationUnavailable: true } : {}),
      ...(decision.detectedDestinations?.length ? { detectedDestinations: [...decision.detectedDestinations] } : {}),
      ...(decision.deletes && decision.deletes.length > MAX_PATHS_NAMED ? { deletes: [...decision.deletes] } : {}),
      ...(ahead?.change ? { change: changeOnCard(ahead.change) } : {}),
      covers: keep.covers,
      reason: decision.reason,
      ...(decision.modelUnavailableReason === 'unconfigured' ? { needsDecisionModel: true as const } : {}),
      takesWhy: input.takesWhy ?? 'with-answer',
      scopes: [...APPROVAL_SCOPES],
      status: 'pending',
      createdAt: Date.now(),
    };
    const outcome = await this.waitForOwner(approval, fields, input.signal);
    if (outcome.answered) this.beginAtAnswer(input);

    if (this.disposed || this.sink.isClosed()) {
      return { allowed: false, scope: 'once', reason: 'GoodVibes is stopping.' };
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
      scope: outcome.scope,
      reason: outcome.approved
        ? (grantedNetworkOnce ? 'Approved once with network by owner.' : 'Approved by owner.')
        : outcome.whyRefused ?? (outcome.answered ? 'The user denied this.' : OVER_BEFORE_ANSWER),
      ...(!outcome.approved && outcome.answered && outcome.whyRefused === undefined ? { deniedByUser: true, deniedWhy: outcome.deniedWhy } : {}),
      ...(outcome.approved && !outcome.inAdvance && isCallOnCard ? { confirmedByUser: true } : {}),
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
      return { allowed: false, scope: 'once', reason: 'GoodVibes is stopping.' };
    }
    const unavailable = this.getSessionUnavailableReason(input.sessionId);
    if (unavailable) {
      return { allowed: false, scope: 'once', reason: unavailable };
    }
    if (this.isLeft(input.turnId)) return { allowed: false, scope: 'once', reason: GOES_ON_ELSEWHERE };
    if (input.signal?.aborted) {
      return { allowed: false, scope: 'once', reason: 'Approval request cancelled before evaluation' };
    }
    // Result hooks read what the call was, so it is kept the same way as for a gated call.
    const metaKey = SessionEngine.toolMetaKey(input.sessionId, input.turnId, input.callId);
    const prev = this.activeToolMeta.get(metaKey);
    this.activeToolMeta.set(metaKey, {
      toolName: prev?.toolName ?? input.toolName,
      riskClass: input.riskClass,
      ...(prev?.callDetail !== undefined ? { callDetail: prev.callDetail } : {}),
      rawInput: prev?.rawInput,
      startedAt: prev?.startedAt ?? Date.now(),
      ...(prev?.shown !== undefined ? { shown: prev.shown } : {}),
    });
    if (this.activeToolMeta.size > 1_000) {
      const oldest = this.activeToolMeta.keys().next().value;
      if (oldest !== undefined) this.activeToolMeta.delete(oldest);
    }
    const approval: ApprovalRecord = {
      id: randomUUID(),
      sessionId: input.sessionId,
      turnId: input.turnId,
      callId: input.callId,
      toolName: input.toolName,
      riskClass: input.riskClass,
      summary: input.summary,
      ...(input.detail ? { detail: cutCardDetail(input.detail) } : {}),
      ...(input.detailKind ? { detailKind: input.detailKind } : {}),
      ...(input.change ? { change: changeOnCard(input.change) } : {}),
      ...(input.folder ? { folder: input.folder } : {}),
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.takesWhy ? { takesWhy: input.takesWhy } : {}),
      askedBy: input.askedBy,
      scopes: [...input.scopes],
      ...(input.questions ? { questions: [...input.questions] } : {}),
      status: 'pending',
      createdAt: Date.now(),
    };
    const outcome = await this.waitForOwner(
      approval,
      {
        sessionId: input.sessionId,
        turnId: input.turnId,
        toolName: input.toolName,
        workspaceRoot: input.folder ?? '',
        scopes: input.scopes,
        outlivesTurn: input.outlivesTurn,
      },
      input.signal,
    );
    if (this.disposed || this.sink.isClosed()) {
      return { allowed: false, scope: 'once', reason: 'GoodVibes is stopping.' };
    }
    if (outcome.answered) this.beginAtAnswer(input);
    const unavailableAfter = this.getSessionUnavailableReason(input.sessionId);
    if (unavailableAfter) {
      return { allowed: false, scope: 'once', reason: unavailableAfter };
    }
    if (outcome.approved) {
      this.markTurnExecutedTool(input.sessionId, input.turnId);
    }
    return {
      allowed: outcome.approved,
      ...(outcome.answered ? { answered: true } : {}),
      scope: outcome.scope,
      ...(outcome.whyRefused !== undefined ? { reason: outcome.whyRefused } : {}),
      deniedWhy: outcome.deniedWhy,
      ...(outcome.answers !== undefined ? { answers: outcome.answers } : {}),
    };
  }

  /** Show an open card and wait for its answer, or for the turn that made it to end. */
  private async waitForOwner(
    asked: ApprovalRecord,
    fields: PendingApprovalFields,
    signal: AbortSignal | undefined,
  ): Promise<OwnerOutcome> {
    const approval = withNothingHidden(asked);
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
                    decisionReason: STOPPED_BEFORE_ANSWER,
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
        parkedEffectId = this.leavePlaceToWait(approval.sessionId, approval.turnId, 'answer');
      });
    } finally {
      this.takePlaceAfterWait(parkedEffectId, 'answer');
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
      /** The answer was there before the card, as with `--answer-permissions=allow`. */
      readonly inAdvance?: boolean | undefined;
    },
  ): ApprovalRecord | undefined {
    const existing = this.sink.getApproval(approvalId);
    if (!existing || existing.status !== 'pending') return undefined;
    const pending = this.pendingApprovals.get(approvalId);
    const sessionUnavailableReason = this.getSessionUnavailableReason(existing.sessionId);
    const sessionClosed = sessionUnavailableReason !== undefined;
    const effectiveApproved = approved && !sessionClosed;
    const allowNetworkOnce = effectiveApproved && pending?.keep !== undefined && options?.allowNetworkOnce === true;
    const requestedScope: ApprovalScope = sessionClosed || allowNetworkOnce ? 'once' : (options?.scope ?? 'once');
    const offered = pending?.scopes ?? ['once'];
    // An approval is never turned into a wider one than was asked for; the card stays open.
    if (effectiveApproved && !offered.includes(requestedScope) && !offered.includes('once')) {
      throw new RefusedError('ONLY_LASTING', 'This agent offers only a lasting approval.');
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
    const effectiveScope: ApprovalScope = offered.includes(requestedScope) ? requestedScope : 'once';
    if (pending?.keep && effectiveScope !== 'once') {
      const { covers, listedAs, ...rule } = pending.keep;
      this.policy.remember({
        ...rule,
        covers: withUnseenNamed(listedAs ?? covers),
        scope: effectiveScope,
        sessionId: pending.sessionId,
        workspaceRoot: pending.workspaceRoot,
        toolName: pending.toolName,
        ...(options?.inAdvance ? { inAdvance: true } : {}),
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
    // An answer that was there before the card says nothing about this call.
    if (pending?.keep && !options?.inAdvance) {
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
      ...(sessionClosed ? {} : { answered: true }),
      ...(options?.inAdvance ? { inAdvance: true } : {}),
      ...(options?.inAdvance && !effectiveApproved ? { whyRefused: options.reason ?? 'Nobody was asked about this.' } : {}),
      ...(!options?.inAdvance && !effectiveApproved && !sessionClosed ? { deniedWhy: options?.reason?.trim() || undefined } : {}),
      scope: effectiveScope,
      ...(ownerApproval !== undefined ? { ownerApproval } : {}),
      ...(allowNetworkOnce ? { allowNetworkOnce: true } : {}),
      ...(answers ? { answers } : {}),
    });
    return resolved;
  }

  /**
   * Fork an existing session (copying messages up to an optional anchor message ID) into a true child branch session.
   * The copy is made beside everything else, of what is there now, and there is no such session before all of it is stored.
   */
  async forkSession(
    sourceSessionId: string,
    options?: {
      readonly title?: string | undefined;
      /** Null for a copy without any of the messages. */
      readonly upToMessageId?: string | null | undefined;
      readonly worktreePath?: string | undefined;
      readonly branchName?: string | undefined;
      /** Then there is no copy, and what was stored for it is deleted. */
      readonly stop?: AbortSignal | undefined;
      /** Gives the copy what it has for itself, before it is there, and says what has another name in its texts because of that. */
      readonly furnish?: ((sessionId: string) => Promise<Renamed | undefined>) | undefined;
    },
  ): Promise<SessionRecord> {
    const { sink } = this;
    const src = sink.getSession(sourceSessionId);
    if (!src) throw noSuchChat();
    sink.flushStreamingDeltas();
    const srcMessages = sink.listMessages(sourceSessionId);
    let anchorIdx = srcMessages.length - 1;
    if (options?.upToMessageId === null) {
      anchorIdx = -1;
    } else if (options?.upToMessageId !== undefined) {
      anchorIdx = srcMessages.findIndex((m) => m.id === options.upToMessageId);
      if (anchorIdx === -1) throw noSuchMessage();
    }
    const resolvedWorktreePath = options?.worktreePath !== undefined ? options.worktreePath.trim() : src.worktreePath;
    const resolvedBranchName = options?.branchName !== undefined ? options.branchName.trim() : src.branchName;
    const fresh = this.newSession({
      projectId: src.projectId,
      parentSessionId: src.id,
      title: options?.title?.trim() || `${src.title} (fork)`,
      driverId: src.driverId,
      ...(src.model !== undefined ? { model: src.model } : {}),
      options: src.options ?? [],
      ...(resolvedWorktreePath ? { worktreePath: resolvedWorktreePath } : {}),
      ...(resolvedBranchName ? { branchName: resolvedBranchName } : {}),
    });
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
        ...endedInCopy(m, fresh.createdAt),
        id: newId,
        sessionId: fresh.id,
        ...(remappedParentId ? { parentId: remappedParentId } : {}),
      });
    }
    const attached = sink.listSessionWorkspaces(sourceSessionId).filter((root) => root.role === 'attached');
    const activeLeafId = src.activeLeafId && copied.at(-1)?.id;
    const forked: SessionRecord = {
      ...fresh,
      ...(attached.length > 0 ? { workspaceRoots: attached } : {}),
      ...(activeLeafId ? { activeLeafId } : {}),
    };
    const ofTurns = keysOfTurns(sink.db, sourceSessionId, new Set(copied.map((m) => m.turnId)));
    const notes = copied.length === 0 ? [] : sink.listNotes(sourceSessionId).flatMap((note): SessionNote[] => {
      const afterMessageId = note.afterMessageId && idMap.get(note.afterMessageId);
      return note.afterMessageId && !afterMessageId ? [] : [{ ...note, sessionId: forked.id, afterMessageId }];
    });
    const renamed = copied.length > 0 ? await options?.furnish?.(forked.id) : undefined;
    await sink.chatChanges.during(forked.id, async () => {
      await sink.chatChanges.store(forked.id, (function* () {
        for (const message of copied) yield withNewName(message, renamed);
      })(), (function* () {
        yield* copyTurns(sink.db, sourceSessionId, forked.id, ofTurns, idMap, renamed);
        for (const note of notes) yield sink.storeNote(withNewName(note, renamed));
      })(), options?.stop);
      options?.stop?.throwIfAborted();
      if (!sink.getSession(sourceSessionId)) throw noSuchChat();
      const overrides = this.getSessionOverrides(sourceSessionId);
      sink.importSessions({ sessions: [{ session: forked }] }, () => {
        if (copied.length > 0) {
          copyContextEdits(sink.db, sourceSessionId, forked.id, idMap, renamed);
          copyToolMemory(sink.db, sourceSessionId, forked.id, renamed);
        }
        // Propagate security sessionOverrides (including monotonic turnInputParty pin & permissionMode), untrusted-content exposure AND retained taint ledger
        if (overrides && Object.keys(overrides).length > 0) this.setSessionOverrides(forked.id, overrides);
        this.policy.exposure.inherit(sourceSessionId, forked.id);
        this.policy.taintLedger.inherit(sourceSessionId, forked.id);
      });
    });
    return { ...forked, ...ownLevelsIn(this.getSessionOverrides(forked.id)) };
  }

  /** Keep text the app showed in a session. */
  addNote(note: { readonly sessionId: string; readonly id: string; readonly text: string; readonly tone: SessionNote['tone'] }): void {
    const { text } = note;
    const left = text.length - MAX_SESSION_NOTE_CHARS;
    this.sink.addNote({
      sessionId: note.sessionId,
      id: note.id,
      tone: note.tone,
      text: left > 0 ? `${firstChars(text, MAX_SESSION_NOTE_CHARS)}\n… ${left.toLocaleString('en-US')} characters not kept …` : text,
    });
  }

  /** Tell the user what a rule or a hook has to say in a session: once for a turn, however many calls it is about, or once for the chat. */
  addRuleNote(sessionId: string, { id, text, isForChat }: RuleWarning, turnId = this.sink.getSession(sessionId)?.activeTurnId ?? randomUUID()): void {
    this.addNote({ sessionId: this.userSessionOf(sessionId), id: ruleNoteId(isForChat ? 'chat' : turnId, id), text, tone: 'plain' });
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

  listDeadLetterOutbox(limit = 50): readonly OutboxRow[] {
    return this.sink.listDeadLetterOutbox(limit);
  }

  /** List `process_bound` outbox rows in `'unknown'` status after an unclean daemon restart. */
  listUnknownOutboxRows(limit = 50): readonly OutboxRow[] {
    return this.sink.listUnknownOutboxRows(limit);
  }

  /** Resolve an `'unknown'` outbox row by re-queuing (and draining) or abandoning it. */
  resolveUnknownOutboxRow(id: number, resolution: 'requeue' | 'abandon'): boolean {
    const ok = this.sink.resolveUnknownOutboxRow(id, resolution);
    if (ok && resolution === 'requeue') {
      void this.drainOutbox();
    }
    return ok;
  }

  /** What of the open work may begin now in these lines. */
  private mayBeginIn(lines: readonly OutboxLine[]): NonNullable<Parameters<EventSink['claimPendingOutbox']>[2]> {
    return { excludeKinds: this.computeOutboxExcludeKinds(), lines, heldSessions: [...this.held.keys()] };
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
    // What waits for a place in a line that has none is not asked for again: the end of a run in it calls drainOutbox()
    const lines = OUTBOX_LINES.filter((line) => this.freePlacesOf(line) > 0);
    const delayMs = this.sink.getNextOutboxDelayMs(Date.now(), this.mayBeginIn(lines));
    if (delayMs !== null) this.wakeOutboxIn(delayMs);
  }

  private wakeOutboxIn(delayMs: number): void {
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
        const mayBegin = this.mayBeginIn(OUTBOX_LINES);
        const claimed: { readonly row: OutboxRow; readonly line: OutboxLine }[] = [];
        const problems: unknown[] = [];
        for (const line of OUTBOX_LINES) {
          const free = this.freePlacesOf(line);
          if (free <= 0) continue;
          try {
            for (const row of this.sink.claimPendingOutbox(free, Date.now(), { ...mayBegin, lines: [line] })) claimed.push({ row, line });
          } catch (err) {
            // What was claimed for the lines before still begins.
            problems.push(err);
            break;
          }
        }
        if (claimed.length === 0 && problems.length === 0) break;
        for (const { row, line } of claimed) {
          this.activeEffects.set(row.id, line);
          void runDetachedFromAsyncContext(() => this.runEffectRow(row)).catch((err: unknown) => {
            if (!this.disposed && !this.sink.isClosed()) console.error('[goodvibes:session-engine] How a piece of work ended could not be stored:', err);
          }).finally(() => {
            this.activeEffects.delete(row.id);
            this.saidToWait.delete(row.id);
            this.waitingEffects.delete(row.id);
            if (!this.disposed && !this.bootDrainDeferred && !this.sink.isClosed()) {
              void this.drainOutbox();
            }
          });
        }
        if (problems.length > 0) throw problems[0];
      }
      if (!this.disposed && !this.bootDrainDeferred && !this.sink.isClosed() && this.freePlacesOf('work') <= 0) this.sayWhoWaits();
      this.scheduleNextOutboxWakeup();
      this.failedDrains = 0;
    } catch (err) {
      if (this.disposed || this.sink.isClosed()) return;
      // The disk can be full or too busy for the moment. What waits is still there, and is asked for again.
      this.failedDrains += 1;
      if (this.failedDrains === 1) {
        console.error(`[goodvibes:session-engine] ${withReason('What waits to be done can\'t begin yet, and is tried again', err, dirname(this.sink.db.filename))}`);
      }
      this.wakeOutboxIn(this.computeOutboxBackoffMs(this.failedDrains));
    } finally {
      this.drainingOutbox = false;
    }
  }

  /**
   * Runs `store` until it goes through. While nothing can be written, as on a full disk, it is tried again. `failures` says
   * how often it was in vain. Nothing comes back when GoodVibes ends before.
   */
  private async untilStored<T>(store: () => T): Promise<{ readonly value: T; readonly failures: number } | undefined> {
    for (let failures = 0; !this.disposed && !this.sink.isClosed();) {
      try {
        return { value: store(), failures };
      } catch (err) {
        if (this.disposed || this.sink.isClosed()) return undefined;
        if (!isStorageError(err)) throw err;
        failures += 1;
        if (failures === 1) {
          console.error(`[goodvibes:session-engine] ${withReason('What was done can\'t be stored yet, and that is tried again', err, dirname(this.sink.db.filename))}`);
        }
        const delayMs = this.computeOutboxBackoffMs(failures);
        await new Promise<void>((resolve) => { unrefTimer(setTimeout(resolve, delayMs)); });
      }
    }
    return undefined;
  }

  private async runCustomEffectRow(row: OutboxRow): Promise<void> {
    const registered = this.outboxHandlers.get(row.kind);
    if (!registered) {
      if (this.skipUnregisteredOutboxKinds) {
        // Handler was unregistered concurrently (e.g. opt-in module disabled); release claim without burning attempts or dead-lettering.
        await this.untilStored(() => {
          this.sink.db
            .query("UPDATE outbox SET status = 'pending', attempts = MAX(0, attempts - 1), owner_epoch = NULL WHERE id = ? AND status = 'running'")
            .run(row.id);
        });
        return;
      }
      const errMsg = `No outbox handler registered for kind "${row.kind}"`;
      await this.untilStored(() => { this.sink.retryOrDeadLetterOutbox(row.id, errMsg, this.computeOutboxBackoffMs(row.attempts)); });
      return;
    }
    let failure: { readonly error: unknown } | undefined;
    try {
      await registered.handler(row);
    } catch (error) {
      failure = { error };
    }
    // Work that is done does not run again because that could not be stored.
    await this.untilStored(() => {
      if (!failure) {
        this.sink.markOutboxDone(row.id);
        return;
      }
      const errMsg = failure.error instanceof Error ? failure.error.message : String(failure.error);
      if (isTransientEffectError(failure.error)) this.sink.retryOrDeadLetterOutbox(row.id, errMsg, this.computeOutboxBackoffMs(row.attempts));
      else this.sink.deadLetterOutbox(row.id, errMsg);
    });
  }

  private async runEffectRow(row: OutboxRow): Promise<void> {
    if (row.kind !== 'run_turn') {
      await this.runCustomEffectRow(row);
      return;
    }
    const executor = this.turnExecutor;
    if (!executor) {
      await this.untilStored(() => this.sink.markOutboxDone(row.id));
      return;
    }
    const sessionId = String(row.payload['sessionId'] ?? '');
    const turnId = String(row.payload['turnId'] ?? '');
    const userMessageId = String(row.payload['userMessageId'] ?? '');
    const assistantMessageId = String(row.payload['assistantMessageId'] ?? '');
    // What stored a very long message has taken its time, so the rest of its turn comes after everything else.
    if (row.payload['prompt'] === undefined) await rest();
    if (this.disposed || this.sink.isClosed()) return;
    const read = (): { readonly prompt: string; readonly session: SessionRecord | undefined } => ({
      prompt: String(row.payload['prompt'] ?? this.sink.getMessage(userMessageId)?.content ?? ''),
      session: this.sink.getSession(sessionId),
    });
    let known: ReturnType<typeof read>;
    try {
      known = read();
    } catch {
      const later = await this.untilStored(read);
      if (!later) return;
      known = later.value;
    }
    const { prompt, session } = known;
    const explicitOwnerTurn = row.payload['explicitOwnerTurn'] === true;
    const rawAtts = row.payload['attachments'];
    const attachments = Array.isArray(rawAtts) ? (rawAtts as AttachmentRecord[]) : undefined;
    const options = OptionValueSchema.array().safeParse(row.payload['options']).data;
    const continuation = readTurnContinuation(row.payload['continuation']);
    const ownTurn = readOwnTurn(row.payload['ownTurn']);
    if (!session || session.status === 'closed' || session.status === 'suspended' || session.activeTurnId !== turnId) {
      await this.untilStored(() => this.sink.markOutboxDone(row.id));
      return;
    }
    // Register AbortController BEFORE awaiting async onPreTurn so cancelTurn/deleteSession always signals cleanly
    const controller = new AbortController();
    const turnKey = SessionEngine.turnKey(sessionId, turnId);
    const replyNow = (): string => this.replyNow(sessionId, turnId, assistantMessageId);
    this.activeAbortControllers.set(sessionId, { turnId, controller, explicitOwnerTurn, startedAt: performance.now() });
    this.activeTurnEffectIds.set(turnKey, row.id);
    this.unstoredEnds.delete(turnKey);

    /** Runs the turn, and gives back what stores its end. That may have to be tried again, so it finds what is stored already. */
    const run = async (): Promise<() => void> => {
      if (this.saidToWait.has(row.id) || row.payload['beganByItself'] === true) this.endPlaceWait(sessionId, turnId, assistantMessageId, 'done');
      if (this.isModelSilent) this.showModelFailure(sessionId, 'targets-slow');
      // It has waited for its place, or begins again.
      if (this.sink.lastMessage(sessionId)?.unasked) this.replyParts.wroteBeside(sessionId, turnId);
      let effectivePrompt = prompt;
      // A hook changes or refuses what is sent, and a turn the program already does is sent nothing.
      if (this.lifecycleHooks?.onPreTurn && !ownTurn?.isHeld) {
        try {
          const project = this.sink.getProject(session.projectId);
          const hookRes = await this.lifecycleHooks.onPreTurn({
            sessionId,
            turnId,
            prompt,
            cwd: session.worktreePath ?? project?.path ?? '',
            signal: controller.signal,
          });
          if (this.disposed || this.sink.isClosed()) return () => {};
          const liveAfterHook = this.sink.getSession(sessionId);
          if (controller.signal.aborted || !liveAfterHook || liveAfterHook.status === 'closed' || liveAfterHook.status === 'suspended' || liveAfterHook.activeTurnId !== turnId) {
            return () => {
              const now = this.sink.getSession(sessionId);
              if (now?.status === 'suspended') {
                this.settleSuspendedTurnMessage(sessionId, assistantMessageId);
              } else if (now && now.status !== 'closed' && now.activeTurnId === turnId) {
                this.settleTurnCancelled(sessionId, turnId, assistantMessageId, '');
              }
              this.sink.markOutboxDone(row.id);
            };
          }
          if (!hookRes.allow || hookRes.decision === 'deny') {
            return () => {
              this.settleTurnFailed(sessionId, turnId, assistantMessageId, hookRes.reason ?? REFUSED_BY_HOOK);
              this.sink.markOutboxDone(row.id);
            };
          }
          if (hookRes.updatedInput && typeof hookRes.updatedInput['prompt'] === 'string' && hookRes.updatedInput['prompt'].trim()) {
            effectivePrompt = hookRes.updatedInput['prompt'];
          }
          if (hookRes.additionalContext?.trim()) {
            effectivePrompt = `[Pre-Turn Hook Context]\n${hookRes.additionalContext.trim()}\n\n${effectivePrompt}`;
          }
        } catch (err) {
          const wasStopped = controller.signal.aborted;
          return () => {
            const liveAfterErr = this.sink.getSession(sessionId);
            if (liveAfterErr?.status === 'suspended') {
              this.settleSuspendedTurnMessage(sessionId, assistantMessageId);
            } else if (liveAfterErr && liveAfterErr.status !== 'closed' && liveAfterErr.activeTurnId === turnId) {
              if (wasStopped) {
                this.settleTurnCancelled(sessionId, turnId, assistantMessageId, '');
              } else {
                this.settleTurnFailed(sessionId, turnId, assistantMessageId, `The hooks before this reply failed: ${err instanceof Error ? err.message : String(err)}`);
              }
            }
            this.sink.markOutboxDone(row.id);
          };
        }
      }
      await executor({
        session,
        turnId,
        userMessageId,
        assistantMessageId,
        prompt: effectivePrompt,
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
        ...(options ? { options } : {}),
        explicitOwnerTurn,
        ...(continuation ? { continuation } : {}),
        ...(ownTurn ? { ownTurn } : {}),
        signal: controller.signal,
      });
      const wasStopped = controller.signal.aborted;
      return () => {
        const afterExec = this.sink.getSession(sessionId);
        if (afterExec?.status === 'suspended') {
          this.settleSuspendedTurnMessage(sessionId, replyNow());
          const existingFleet = this.sink.listFleetNodes().find((n) => n.id === `session:${sessionId}`);
          if (existingFleet?.status === 'running') {
            this.sink.commit([this.buildSessionFleetUpsertEvent(sessionId, 'waiting').entry]);
          }
        } else if (afterExec && afterExec.status !== 'closed' && afterExec.activeTurnId === turnId) {
          const accumulated = this.sink.getMessage(replyNow())?.content ?? '';
          if (wasStopped) this.settleTurnCancelled(sessionId, turnId, assistantMessageId, accumulated);
          else this.settleTurnCompleted(sessionId, turnId, assistantMessageId, accumulated);
        }
        this.sink.markOutboxDone(row.id);
      };
    };

    /** What stores the end of a turn that ended with `error`. */
    const endOf = (error: unknown): (() => void) => {
      const unstored = this.unstoredEnds.get(turnKey);
      if (unstored) {
        return () => {
          unstored();
          this.sink.markOutboxDone(row.id);
        };
      }
      const wasStopped = controller.signal.aborted;
      const errMsg = this.whyItFailed(error);
      const isUnanswered = isStorageError(error) || this.isUnanswered?.(error) === true;
      let isGivenUp = false;
      return () => {
        const current = this.sink.getSession(sessionId);
        if (!isGivenUp) {
          // Aborted, closed, or superseded turns must NEVER be re-queued as pending
          if (wasStopped || !current || current.status === 'closed' || current.status === 'suspended' || current.activeTurnId !== turnId) {
            if (current?.status === 'suspended') {
              this.settleSuspendedTurnMessage(sessionId, replyNow());
              const existingFleet = this.sink.listFleetNodes().find((n) => n.id === `session:${sessionId}`);
              if (existingFleet?.status === 'running') {
                this.sink.commit([this.buildSessionFleetUpsertEvent(sessionId, 'waiting').entry]);
              }
            } else if (wasStopped && current && current.status !== 'closed' && current.activeTurnId === turnId) {
              const partial = this.sink.getMessage(replyNow())?.content ?? '';
              this.settleTurnCancelled(sessionId, turnId, assistantMessageId, partial);
            }
            this.sink.markOutboxDone(row.id);
            return;
          }
          // Never automatically rerun an entire turn after any tool has already been gated/emitted/executed,
          // because repeating the turn would duplicate non-idempotent tool side effects. Nor after a message
          // it has taken in: the new attempt would begin without that.
          const hasExecutedTools =
            this.replyParts.isDivided(sessionId, turnId)
            || this.turnsWithExecutedTools.has(turnKey)
            || (this.sink.getMessage(assistantMessageId)?.tools?.some((tool) => !isWaitRow(tool)) ?? false);
          if (isTransientEffectError(error) && !hasExecutedTools && !ownTurn?.isHeld) {
            // It can begin again as soon as it is pending, so that comes last.
            if (row.attempts < row.maxAttempts) {
              this.denyPendingApprovalsForTurn(sessionId, turnId, 'The agent starts again and asks anew if it needs to');
              this.sink.resetAssistantMessageForRetry(sessionId, turnId, userMessageId, assistantMessageId, current.driverId);
            }
            if (this.sink.retryOrDeadLetterOutbox(row.id, errMsg, this.computeOutboxBackoffMs(row.attempts)).status === 'pending') return;
          } else {
            this.sink.deadLetterOutbox(row.id, errMsg);
          }
          isGivenUp = true;
        }
        if (current?.activeTurnId === turnId) this.settleTurnFailed(sessionId, turnId, assistantMessageId, errMsg, isUnanswered);
      };
    };

    const store = async (end: () => void): Promise<void> => {
      const stored = await this.untilStored(end);
      // When only a part of the end went through at first, what waits in the queue has not begun.
      if (stored && stored.failures > 0) await this.untilStored(() => this.drainSessionQueue(sessionId));
    };
    try {
      try {
        await store(await run());
      } catch (error) {
        if (this.disposed || this.sink.isClosed()) return;
        await store(endOf(error));
      }
    } finally {
      this.unstoredEnds.delete(turnKey);
      this.unstorable.delete(turnKey);
      this.replyParts.over(sessionId, turnId);
      if (this.activeTurnEffectIds.get(turnKey) === row.id) {
        this.activeTurnEffectIds.delete(turnKey);
      }
      this.waitingEffects.delete(row.id);
      this.clearToolMetaForTurn(sessionId, turnId);
      if (this.activeAbortControllers.get(sessionId)?.controller === controller) this.activeAbortControllers.delete(sessionId);
      if (!controller.signal.aborted) {
        try { controller.abort(); } catch { /* ignore abort listener errors */ }
      }
    }
  }
}

/** Nothing can be written or read at the moment, and the same can go through later. What SQLite refuses for good is none of these. */
function isStorageError(error: unknown): boolean {
  const code = String((error as { readonly code?: unknown } | null | undefined)?.code);
  return isDiskFull(error) || /^SQLITE_(?!CONSTRAINT|ERROR|MISMATCH|MISUSE|RANGE|SCHEMA|TOOBIG)/.test(code);
}

/** Something else writes at the moment, and is soon done. */
const isOnlyBusy = (error: unknown): boolean => /^SQLITE_(?:BUSY|LOCKED)/.test(String((error as { readonly code?: unknown } | null | undefined)?.code));

function isTransientEffectError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if ('retryable' in error && typeof error.retryable === 'boolean') return error.retryable;
  const code = 'code' in error && typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : '';
  return code === 'SQLITE_BUSY' || code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'EAGAIN';
}
