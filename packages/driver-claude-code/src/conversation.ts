/** One conversation with Claude Code: its program, the turns, and what is needed to go on with it later. */
import { randomUUID, type UUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { EffortLevel, HookCallback, McpServerStatus, Options } from '@anthropic-ai/claude-agent-sdk';
import {
  canLeaveOutServer,
  CONTEXT_OPTION,
  firstChars,
  LARGE_CONTEXT,
  nameProgramWork,
  ownTurnText,
  programBusy,
  programClosed,
  programEnded,
  SPEED_OPTION,
  unrefTimer,
  type AttachmentRecord,
} from '@goodvibes/contracts';
import {
  assertDriverModelCompatible,
  buildConciseHarnessAppendPrompt,
  chosenValue,
  createStderrRingBuffer,
  doneOrAborted,
  drainStream,
  formatHandoffPrefix,
  idsOfTurns,
  isListedModel,
  isRateLimitOrQuotaError,
  lastWordsRead,
  limitReachedText,
  limitResetText,
  lostWorkNote,
  MAX_KEPT_TURNS,
  offeredEffort,
  PROGRAM_STOP_GRACE_MS,
  programCommand,
  programIdentity,
  readOnlyFoldersNote,
  readTaskList,
  sanitizeDriverErrorText,
  sanitizeMcpServers,
  sessionAutonomyLevel,
  showTaskList,
  SteerNotPossibleError,
  SteerNotSentError,
  STOPPED_ON_FAILURE_NOTE,
  stoppedWorkNote,
  usedUpLimit,
  withAdded,
  withoutServers,
  type AddedMessages,
  type AddedTurn,
  type DriverAttachedSize,
  type DriverBackgroundWork,
  type DriverChoice,
  type DriverCommand,
  type DriverResumeState,
  type DriverSession,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnPoint,
  type DriverTurnResult,
  type DriverTurnUsage,
  type DriverUsageLimits,
  type KnownPosition,
  type OptionValue,
  type RequestTokens,
  type SignInRun,
  type SteeredMessage,
  type StderrRingBuffer,
} from '@goodvibes/driver-core';
import { stopChildGracefully } from '@goodvibes/sandbox';
import { asPlainRecord, plainRecords } from './approval-guard.ts';
import { ClaudeBackgroundWork } from './background-work.ts';
import {
  claudeCommands,
  claudeLimitName,
  EFFORT_LEVELS,
  LARGE_WINDOW,
  listedClaudeModel,
  normalizeClaudeResetsAt,
  THINKS_OPTION,
  ULTRACODE_OPTION,
} from './capabilities.ts';
import { askClaude, openClaudeQuery, type ClaudeQuery, type ClaudeSdk, type ClaudeSpawnFn } from './claude-query.ts';
import { claudeResumePoint, hasGoneOn, hasUnseenMessages, readClaudeAdditions, readClaudeHistory, type ClaudeResumePoint } from './history.ts';
import {
  adoptClaudeTaskList,
  answeredWithin,
  claudeMcpServers,
  forgetsTotalCost,
  startClaude,
  takesServersAtStart,
  taskListOf,
  timedOutConnecting,
  waitsForMcpAsTheUserSays,
  type ClaudeMcpServers,
  type SlowMcpServers,
} from './launch.ts';
import { claudeProjectsDir, findClaudeTranscript, undoRemovedNotes } from './memory-notes.ts';
import { withLaunch, type ClaudeLaunch } from './launch-arguments.ts';
import { claudeModeForLevel, forbiddenClaudeModes, type ClaudePermissionMode } from './mode-limits.ts';
import {
  BEGIN_WAIT_MS,
  isPartOfReply,
  isReceipt,
  SHOWN_WAIT_MS,
  SIGN_WAIT_MS,
  type KeptFrame,
  type OwnReply,
} from './unprompted-replies.ts';
import { ClaudeAttachmentBudget, claudePromptContent, pdfPagesOf, type ClaudePrompt, type CountPdfPages, type PdfPageCounts } from './prompt-content.ts';
import { ReopenedTotal, replyCost, type ReplyCost } from './resumed-cost.ts';
import { claudeRequestHandlers, type ClaudeAsker } from './requests.ts';
import { requestsOfResult, SeenRequests, type TokenCounts } from './request-usage.ts';
import { claudeServerSignIn } from './server-sign-in.ts';
import { claudeSettingsVariables } from './claude-settings.ts';
import { ClaudeShellCommands } from './shell-commands.ts';
import { SteerMoves } from './steer-backgrounding.ts';
import { isClaudeTaskTool, noteTaskCall, storedClaudeTasks, type ClaudeTasks } from './task-list.ts';
import { claudeMcpResult, claudeToolLabel, claudeToolOutput } from './tool-display.ts';

/** How long Claude has to end a stopped reply before its program is closed anyway. */
const STOP_WAIT_MS = 10_000;
/** How long a request may go without any answer. */
const SILENCE_MS = 10 * 60_000;
const SWITCH_TIMEOUT_MS = 10_000;
const RENAME_TIMEOUT_MS = 10_000;
const MCP_STATUS_TIMEOUT_MS = 2_000;
const NOTHING_ATTACHED: DriverAttachedSize = { bytes: 0, pages: 0 };
const NO_CONVERSATION = 'No conversation found with session ID:';
const NO_MESSAGE = 'No message found with message.uuid of:';

type Frame = Readonly<Record<string, unknown>>;

export interface ClaudeConversationSetup {
  readonly sdk: ClaudeSdk;
  /** Where Claude Code is at a start. Throws when it isn't installed. */
  readonly bin: () => string;
  readonly env: Readonly<Record<string, string>>;
  readonly spawn: ClaudeSpawnFn;
  readonly session: DriverSessionOptions;
  readonly resumeSessionId: string | undefined;
  readonly isNonOwnerSession: boolean;
  /** What the user set for the account. */
  readonly launch?: ClaudeLaunch | undefined;
  /** The session's other folders. */
  readonly extraRoots: readonly string[];
  readonly slowServers: SlowMcpServers;
  /** MCP servers the user was already told about, so that a program that starts again does not repeat it. */
  readonly toldAboutServers: Set<string>;
  /**
   * Work the user has stopped, by session, until Claude has a message that says so. The stored state of
   * the conversation does not have it: what is listed there GoodVibes takes up again by itself.
   */
  readonly stoppedWork: Map<string, readonly DriverBackgroundWork[]>;
  /** How to end the programs that only stay to say what a reply has cost. */
  readonly staying: Set<() => Promise<void>>;
  readonly countPdfPages?: CountPdfPages | undefined;
  /** Keeps a limit Claude reports; the answer is all that is known of them now. */
  readonly noteLimit: (info: Frame) => DriverUsageLimits | undefined;
}

/** A started `claude`, from before it runs until it has ended. */
interface Running {
  claude: ClaudeQuery | undefined;
  readonly abort: AbortController;
  readonly stderr: StderrRingBuffer;
  stderrRead: Promise<void>;
  readonly isResumed: boolean;
  /** Whether it can take messages; `false` when it ended first. */
  readonly ready: Promise<boolean>;
  settleReady: (isReady: boolean) => void;
  isReady: boolean;
  /** It answers, so that what is written to it is with it. A Stop before that ends it. */
  heard: boolean;
  /** It has sent something of the conversation. */
  hasAnswered: boolean;
  isInitSeen: boolean;
  /** Something it has sent may be in its total cost already. */
  hasSpent: boolean;
  /** What the conversation had cost before, while it is not known and nothing is known to be added to it. */
  reopened: ReopenedTotal | undefined;
  /** Set while a reply has ended whose cost is not known before that. */
  costComes: Promise<void> | undefined;
  /** `/clear` has begun a new conversation, and most versions count its cost from zero. */
  mayCountFromZero: boolean;
  version: string | undefined;
  /** The model it started with, and which program file it is. */
  readonly startedWith: string | undefined;
  readonly identity: Promise<string | undefined>;
  /** What it was told last. */
  setting: ClaudeSetting;
  /** Whether it suggests what to say next, which it is told when it starts. */
  readonly suggests: boolean;
  openedMode: ClaudePermissionMode;
  mode: string;
  servers: ClaudeMcpServers;
  serversInBackground: readonly string[];
  mustCheckServers: boolean;
  /** It was given the earlier conversation. */
  hasHandoff: boolean;
  readonly sentUuids: Set<string>;
  /** Messages of the conversation this program wrote or was given. */
  readonly knownUuids: Set<string>;
  transcript: string | undefined;
  /** What it has shown about the ids of the messages sent to it. */
  repeatsIds: boolean;
  repeatsIdsBeforeResult: boolean;
  /** Work of its own: what it left running, and a reply it began by itself. */
  readonly work: ClaudeBackgroundWork;
  /** What earlier replies had left running when the newest one began, by id. */
  workBefore: ReadonlySet<string>;
  readonly commands: ClaudeShellCommands;
  isInOwnReply: boolean;
  /** The user wants to see nothing of that reply, or of one that begins before this time. */
  skipsOwnReplyUntil: number;
  isStoppedByUser: boolean;
}

interface Steer extends ClaudePrompt {
  /** The id it has in GoodVibes. */
  readonly messageId: string;
  readonly isTyped: boolean;
  readonly size: DriverAttachedSize;
}

/** A turn that is being stopped. It is over only once its program is gone. */
interface Stopping {
  /** Why GoodVibes gives the reply up; without one the user stopped it. */
  readonly failure: Error | undefined;
  /** Ends the wait for the end of the reply. */
  timer: ReturnType<typeof setTimeout> | undefined;
  usage: DriverTurnUsage | undefined;
  /** The chat says what ended with the program. */
  hasSaidEnd: boolean;
}

interface Turn extends TokenCounts {
  readonly callbacks: DriverTurnCallbacks;
  readonly signal: AbortSignal;
  /** Claude began it by itself: there is no prompt. */
  readonly isOwn: boolean;
  /** Of a turn of its own: Claude has begun to reply, and what was kept has a further reply behind this one. */
  hasBegun: boolean;
  hasMoreKept: boolean;
  beginTimer: ReturnType<typeof setTimeout> | undefined;
  /** Aborted only when the turn is stopped, not when its reply ends. */
  readonly stopped: AbortController;
  stopping: Stopping | undefined;
  /** Resolved when the turn has its result. */
  readonly over: Promise<void>;
  running: Running | null;
  promptWritten: boolean;
  output: string;
  /** Claude is in the middle of a message of its own. */
  isWriting: boolean;
  sawStreamDelta: boolean;
  costUsd?: number | undefined;
  /** The requests Claude Code has not said the cost of, or not yet. */
  withoutCost: readonly RequestTokens[];
  /** Its requests since the last result. */
  readonly seen: SeenRequests;
  /** Its usage has been given to GoodVibes. */
  hasReported: boolean;
  /** `fast` or `standard`, as the last part of the reply says it ran. */
  speed?: unknown;
  lastAssistantError?: string | undefined;
  readonly prompt: string;
  promptUuid: UUID;
  /** Set once a frame says it answers this turn's prompt or a steer. */
  promptSeen: boolean;
  /** Frames that may belong to another turn, until the prompt's id is seen. */
  heldFrames: Frame[];
  readonly steerUuids: Set<string>;
  /** Steers Claude has not read yet, by id. */
  readonly pendingSteers: Map<string, Steer>;
  /** The texts of those it has. */
  readonly readSteers: string[];
  readonly resentSteers: Set<string>;
  /** Token counts of earlier results of this turn, when it went on to answer a steer. */
  heldUsage: TokenCounts | undefined;
  separatorDue: boolean;
  segmentHasText: boolean;
  /** Claude has said all it had to say: its last message has ended, and not to call a tool. */
  isAnswered: boolean;
  /** When each tool call started, by its id. */
  readonly toolCallStarts: Map<string, number>;
  /** Calls that change Claude's task list, until they have ended. */
  readonly taskCalls: Map<string, { readonly name: string; readonly input: unknown }>;
  /** The names of the MCP tools that are still called. */
  readonly mcpCalls: Map<string, string>;
  readonly moves: SteerMoves;
  /** What Claude Code has said besides the reply. */
  readonly notices: Set<string>;
  silence: ReturnType<typeof setTimeout> | undefined;
  /** This turn in the conversation, and the last message in it that is not only thinking. */
  readonly point: { readonly messageId: string; nativeId: string };
  resumableId: string;
  readonly onAbort: () => void;
  readonly settle: (result: DriverTurnResult | Error) => void;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

/** Why Claude Code sends a request again. */
function retryReason(frame: Frame): string {
  const { error, error_status: status } = frame;
  const kind = typeof error === 'string' && error !== 'unknown' ? error.replaceAll('_', ' ') : 'request failed';
  return typeof status === 'number' ? `${kind} (HTTP ${status})` : kind;
}

function isolated(tell: () => void): void {
  try {
    tell();
  } catch {
    // What GoodVibes does with an update must not end the conversation.
  }
}

/** The model as Claude Code takes it: an id of its own list unchanged, any other one without the model provider's name. */
export function normalizeClaudeModelId(raw: string): string | undefined {
  if (isListedModel('claude-code', raw)) return raw;
  const cleaned = raw.trim().replace(/^anthropic[/:]/i, '').trim();
  if (cleaned.startsWith('-')) {
    throw new Error(`Invalid Claude model ID "${raw}": model ID must not start with "-"`);
  }
  return cleaned || undefined;
}

/** The messages a frame belongs to, by the ids they were sent with: a single one, or several Claude read together. */
function answeredMessages({ user_message_uuids: several, user_message_uuid: one }: Frame): readonly string[] {
  const ids: readonly unknown[] = Array.isArray(several) ? several : [one];
  return ids.filter((id) => typeof id === 'string');
}

/** Those of the steers that Claude has read now, by their ids in GoodVibes. */
function takeRead({ pendingSteers, readSteers }: Turn, uuids: readonly string[]): readonly string[] {
  return uuids.flatMap((uuid) => {
    const steer = pendingSteers.get(uuid);
    if (!steer) return [];
    pendingSteers.delete(uuid);
    readSteers.push(steer.text);
    return [steer.messageId];
  });
}

/** Claude Code shortens its conversation, or has. */
function compactionOf(frame: Frame): { readonly state: 'running' | 'done' | 'failed'; readonly error: string | undefined } | undefined {
  const { type, subtype, status, compact_result: result, compact_error: error } = frame;
  if (type !== 'system' || (subtype !== 'compact_boundary' && result === undefined && status !== 'compacting')) return undefined;
  return {
    state: result === 'failed' ? 'failed' : status === 'compacting' ? 'running' : 'done',
    error: typeof error === 'string' ? error : undefined,
  };
}

function claudeEffort(level: string | undefined): EffortLevel | undefined {
  const offered = offeredEffort(level, EFFORT_LEVELS);
  return EFFORT_LEVELS.find((known) => known === offered);
}

/** The model and what is set for it, as Claude Code is told. */
interface ClaudeSetting {
  readonly model: string | undefined;
  readonly effort: EffortLevel | undefined;
  readonly thinks: boolean | undefined;
  readonly fastMode: boolean;
  readonly ultracode: boolean | undefined;
}

function claudeSetting(picked: string | undefined, { reasoningEffort, options }: DriverChoice): ClaudeSetting {
  const model = picked === undefined ? undefined : normalizeClaudeModelId(picked);
  const contextWindow = chosenValue(options, CONTEXT_OPTION);
  const isOn = (id: string): boolean | undefined => {
    const value = chosenValue(options, id);
    return typeof value === 'boolean' ? value : undefined;
  };
  const ultracode = isOn(ULTRACODE_OPTION);
  return {
    model: model === undefined || contextWindow === undefined
      ? model
      : `${model.replace(LARGE_CONTEXT, '')}${contextWindow === LARGE_WINDOW ? '[1m]' : ''}`,
    effort: ultracode ? 'xhigh' : claudeEffort(reasoningEffort),
    thinks: isOn(THINKS_OPTION),
    fastMode: isOn(SPEED_OPTION) ?? false,
    ultracode,
  };
}

/** The models the user can put in the place of a short name; a running program keeps the one it began with. */
const SHORT_NAME_VARIABLES: Readonly<Record<string, string>> = {
  opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
  sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
};

/** Why a reply ran at the normal speed. */
function normalSpeedReason(frame: Frame): string {
  if (frame['fast_mode_state'] === 'cooldown') return 'the limit of fast mode is reached, and it goes on by itself later';
  switch (frame['fast_mode_disabled_reason']) {
    case 'free': return 'your plan does not include it';
    case 'preference': return 'your settings of Claude Code turn it off';
    case 'extra_usage_disabled': return 'extra usage is turned off for your account';
    case 'network_error': return 'Claude Code could not ask Anthropic whether it may use it';
    case 'not_first_party': return 'it only works directly with Anthropic, not through another provider or an address of your own';
    case 'disabled_by_env': return 'CLAUDE_CODE_DISABLE_FAST_MODE turns it off';
    case 'model_not_allowed': return 'this model may not run in it on your account';
    default: return 'Claude Code did not say why';
  }
}

/** `/home/me/x` is no command, though it begins like one. Taken for one, the message would wait for the next turn. */
const STARTS_WITH_PATH = /^\/[^\s/]*\//u;

export class ClaudeConversation implements DriverSession {
  readonly driverId = 'claude-code' as const;
  readonly hasInstructions = true;
  readonly sessionId: string;

  private running: Running | null = null;
  private turn: Turn | null = null;
  private closed = false;
  private closing: Promise<void> | undefined;
  /** Set while a program that was closed is still ending. It holds the conversation until it is gone. */
  private ending: Promise<void> | null = null;
  /** The programs `ending` waits for. */
  private readonly endingPrograms = new Set<ClaudeQuery['child']>();
  private readonly sessionAbort = new AbortController();

  private claudeSessionId: string | undefined;
  /** The turns of the conversation, oldest first; `nativeId` is the last message of the turn's reply, empty without one. */
  private turnPoints: ReadonlyArray<DriverTurnPoint & { readonly isAdded?: boolean | undefined }>;
  /** Turns before the first of these are no longer known. */
  private readonly hasForgottenTurns: boolean;
  /** Where a rewound conversation goes on, until Claude has answered there. */
  private resumeAt: string | undefined;
  /** The newest message GoodVibes has of what Claude Code stored. */
  private known: KnownPosition | undefined;
  /** What the user added behind that has not been read yet. */
  private isBehind = false;
  private lastTotalCostUsd: number | undefined;
  /** What Claude has begun by itself and is not shown yet. */
  private ownReply: OwnReply<Running> | undefined;
  /** Resolved with the next sign of such a reply, and with the next turn. */
  private ownReplySeen = Promise.withResolvers<void>();
  private turnOpened = Promise.withResolvers<void>();
  private budget: ClaudeAttachmentBudget;
  private title: string | undefined;
  /** The title Claude Code has for the conversation. */
  private appliedTitle: string | undefined;
  /** What a new conversation is told, should this one turn out to be gone. */
  private readonly history: NonNullable<DriverSessionOptions['history']>[number][] = [];
  private readonly historyTokens: number | undefined;
  private handoffPrefix: string;

  private model: string | undefined;
  private chosen: DriverChoice;
  private hasSaidNormalSpeed = false;
  private knownCommands: readonly DriverCommand[] | undefined;
  /** The models of the account, as the program said them when it started. */
  private accountModels: unknown;
  private tasks: ClaudeTasks | undefined;
  /** Claude Code's own work asks after the reply has ended: the last turn's callbacks take it. */
  private lastCallbacks: DriverTurnCallbacks | null = null;
  /** The prompt Claude Code has once it answers. */
  private awaitingRead: DriverTurnCallbacks | null = null;
  private heardAt = 0;
  /** Why the program does not have the level's own mode, until a turn has said so. */
  private modeWarning: string | undefined;
  private saidModeWarning: string | undefined;
  /** Plans already added to a reply, by tool use. */
  private readonly shownPlans = new Set<string>();
  /** Questions of MCP servers that are approved for the whole conversation. */
  private readonly sessionAnswers = new Set<string>();
  /** Work that ended with a program, until Claude has a message that says so. */
  private lostWork: readonly DriverBackgroundWork[];
  /** What the message that is being read says of it. */
  private toldLostWork: readonly DriverBackgroundWork[] = [];
  /** What was ended with a stopped reply in a program that goes on, until Claude has a message that says so. */
  private stoppedStarts: readonly DriverBackgroundWork[] = [];
  /** What ended with a program between two replies, until the next one tells the user. */
  private unsaidEnd: string | undefined;
  /** GoodVibes ended the last reply because it could not go on, which Claude takes for the user's Stop. */
  private stoppedOnFailure: boolean;
  /** Limits Claude has said are reached, with the time they reset. */
  private readonly reachedLimits = new Map<string, string | undefined>();

  constructor(private readonly setup: ClaudeConversationSetup) {
    const { session, resumeSessionId } = setup;
    const isReopened = resumeSessionId !== undefined;
    this.sessionId = session.sessionId;
    this.claudeSessionId = resumeSessionId;
    this.turnPoints = isReopened ? (session.resumeTurns ?? []).map((turn) => ({ ...turn })) : [];
    this.hasForgottenTurns = this.turnPoints.length >= MAX_KEPT_TURNS;
    this.resumeAt = isReopened ? session.resumeHeadId : undefined;
    this.known = isReopened ? session.resumeKnown : undefined;
    this.lastTotalCostUsd = isReopened ? session.resumeTotalCostUsd : 0;
    this.budget = new ClaudeAttachmentBudget(isReopened ? session.resumeAttached : undefined);
    this.appliedTitle = isReopened ? session.resumeTitle : undefined;
    this.lostWork = isReopened ? session.resumeBackgroundWork ?? [] : [];
    this.stoppedOnFailure = isReopened && session.resumeStoppedOnFailure === true;
    if (!isReopened) setup.stoppedWork.delete(this.sessionId);
    this.model = session.model;
    this.chosen = session;
    this.history.push(...(session.history ?? []));
    // A reopened conversation already holds the history.
    this.historyTokens = session.historyTokens;
    this.handoffPrefix = isReopened ? '' : formatHandoffPrefix({ history: session.history, historyTokens: this.historyTokens });
  }

  // A program that ends is started again for the next turn, so the session stays usable until stopped.
  isAlive(): boolean {
    return !this.closed;
  }

  hasBackgroundWork(): boolean {
    return this.ownReply !== undefined || (this.running !== null && this.hasWork(this.running));
  }

  private hasWork(running: Running): boolean {
    return running.isInOwnReply || running.work.list.length > 0;
  }

  backgroundWork(): readonly DriverBackgroundWork[] {
    const { running, ownReply } = this;
    const shown = running?.work.shown((taskId, callId) => running.commands.textOf(taskId, callId)) ?? [];
    // A wake-up or the end of a task makes Claude write without a prompt.
    const isReplying = ownReply !== undefined || running?.isInOwnReply === true;
    return isReplying ? [...shown, { id: 'own-reply', kind: 'task', label: 'a reply it began by itself' }] : shown;
  }

  /** What ends in time of what it does by itself. A server it has started is never done, so nothing waits for that. */
  private async hasUnfinishedWork(running: Running): Promise<boolean> {
    if (!this.hasWork(running)) return false;
    const work = this.backgroundWork();
    return (await withoutServers(this.sessionId, work).catch(() => work)).length > 0;
  }

  private tellWork(): void {
    isolated(() => { this.setup.session.onBackgroundWork?.(); });
  }

  lastHeardAt(): number {
    return this.heardAt;
  }

  commands(): readonly DriverCommand[] | undefined {
    return this.knownCommands;
  }

  resumeState(): DriverResumeState | undefined {
    if (this.claudeSessionId === undefined) return undefined;
    return {
      sessionId: this.claudeSessionId,
      ...(this.lastTotalCostUsd !== undefined ? { totalCostUsd: this.lastTotalCostUsd } : {}),
      turns: this.turnPoints,
      ...(this.resumeAt !== undefined ? { headId: this.resumeAt } : {}),
      known: this.known,
      ...(this.appliedTitle !== undefined ? { title: this.appliedTitle } : {}),
      attached: this.budget.used,
      backgroundWork: [...this.lostWork, ...(this.running?.work.list ?? [])],
      ...(this.stoppedOnFailure ? { stoppedOnFailure: true } : {}),
    };
  }

  /** What the user added in a terminal. Behind a place the conversation has gone back to, it is no longer part of it. */
  async readAdded(): Promise<AddedMessages | undefined> {
    const { known, claudeSessionId: sessionId, running, setup: { env, session: { cwd } } } = this;
    const isReplying = this.ownReply !== undefined || running?.isInOwnReply === true;
    if (this.closed || this.turn || !known || sessionId === undefined || this.resumeAt !== undefined || isReplying) return undefined;
    const transcript = running?.transcript ?? await findClaudeTranscript(claudeProjectsDir(env, cwd), sessionId);
    if (running) running.transcript = transcript;
    const hasMore = transcript !== undefined && (this.isBehind || await hasGoneOn(transcript, known, running?.knownUuids));
    if (!hasMore) return { messages: [], unfinished: [], position: known };
    this.isBehind = true;
    const ours = [...idsOfTurns(this.turnPoints), ...(running?.sentUuids ?? [])];
    const added = await readClaudeAdditions({ sessionId, cwd, known, ours }, env);
    if (added.messages.length === 0) this.isBehind = false;
    // With nothing left to do, Claude Code starts again before the next message and has read them then.
    return running && this.hasWork(running) ? { ...added, isUnread: true } : added;
  }

  noteAdded(turns: readonly AddedTurn[], position: KnownPosition, isUnread = false): void {
    this.turnPoints = withAdded(this.turnPoints, turns, (turn) => ({ ...turn, isAdded: true }));
    this.known = position;
    this.isBehind = false;
    // The next message brings them, so Claude Code need not start again for them.
    if (isUnread && position.lastId !== undefined) this.running?.knownUuids.add(position.lastId);
  }

  /** What stands before it is known too, unless there is something that could not be read. */
  private noteKnown(uuid: string): void {
    if (!this.isBehind) this.known = { lastId: uuid, at: Date.now() };
  }

  // --- The program -----------------------------------------------------------------------------

  /** Which file Claude Code is now; nothing while it is not installed. */
  private async identity(): Promise<string | undefined> {
    try {
      return await programIdentity(this.setup.bin());
    } catch {
      return undefined;
    }
  }

  private ensureRunning({ continuesCutOff = false, promptSuggestions = false, onStarting }: DriverTurnCallbacks): Running {
    if (this.running) return this.running;
    if (this.claudeSessionId === undefined) this.lastTotalCostUsd = 0;
    let settleReady!: (isReady: boolean) => void;
    const setting = claudeSetting(this.model, this.chosen);
    const running: Running = {
      claude: undefined,
      abort: new AbortController(),
      stderr: createStderrRingBuffer(),
      stderrRead: Promise.resolve(),
      isResumed: this.claudeSessionId !== undefined,
      ready: new Promise<boolean>((resolve) => { settleReady = resolve; }),
      settleReady: (isReady) => settleReady(isReady),
      isReady: false,
      heard: false,
      hasAnswered: false,
      isInitSeen: false,
      hasSpent: false,
      reopened: undefined,
      costComes: undefined,
      mayCountFromZero: false,
      version: undefined,
      startedWith: setting.model,
      setting,
      identity: this.identity(),
      suggests: promptSuggestions,
      openedMode: 'default',
      mode: 'default',
      servers: {},
      serversInBackground: [],
      mustCheckServers: false,
      hasHandoff: false,
      sentUuids: new Set(),
      knownUuids: new Set(),
      transcript: undefined,
      repeatsIds: false,
      repeatsIdsBeforeResult: false,
      work: new ClaudeBackgroundWork(() => {
        if (this.running === running) this.tellWork();
      }),
      workBefore: new Set(),
      commands: new ClaudeShellCommands(this.setup.session.onShellCommand, this.setup.session.cwd),
      isInOwnReply: false,
      skipsOwnReplyUntil: 0,
      isStoppedByUser: false,
    };
    this.running = running;
    void this.start(running, this.claudeSessionId, continuesCutOff).then(
      () => this.read(running),
      (err: unknown) => this.ended(running, err instanceof Error ? err : new Error(String(err)), true),
    );
    isolated(() => { onStarting?.(running.ready); });
    return running;
  }

  private async start(running: Running, resume: string | undefined, continuesCutOff: boolean): Promise<void> {
    const { session, env, isNonOwnerSession, slowServers } = this.setup;
    const bin = this.setup.bin();
    const { cwd } = session;
    if (resume !== undefined) adoptClaudeTaskList(env, cwd, this.sessionId, resume);
    const goesOn = continuesCutOff && resume !== undefined;
    const point: ClaudeResumePoint = goesOn
      ? claudeResumePoint(await readClaudeHistory({ sessionId: resume, cwd }, env), this.resumeAt)
      : { at: this.resumeAt, endsOnFailedRequest: false };
    const level = this.setup.launch?.level ?? sessionAutonomyLevel(session);
    // A message from a channel stays in plan mode, whatever the level.
    const { mode, warning } = isNonOwnerSession
      ? { mode: 'plan' as const, warning: undefined }
      : claudeModeForLevel(level, await forbiddenClaudeModes(level, { env, cwd }));
    if (running.abort.signal.aborted) return;
    running.openedMode = mode;
    running.mode = mode;
    this.modeWarning = warning;
    if (this.turn) this.sayModeWarning(this.turn.callbacks);

    // Plan mode asks before using a server; a message from a channel goes without them.
    const specs = isNonOwnerSession ? [] : sanitizeMcpServers(session.mcpServers);
    running.servers = claudeMcpServers(specs);
    const { title } = this;
    const usual = this.queryOptions(running, mode, specs.map((spec) => spec.id));
    const options = this.setup.launch ? withLaunch(usual, this.setup.launch) : usual;
    const childEnv: Record<string, string> = {
      ...env,
      // Claude Code keeps a list per conversation, so `/clear` would begin an empty one.
      CLAUDE_CODE_TASK_LIST_ID: taskListOf(env, this.sessionId),
      // A reopened conversation sends its first request before its servers connect, and Claude is told they are gone.
      ...(resume !== undefined && env['MCP_CONNECTION_NONBLOCKING'] === undefined ? { MCP_CONNECTION_NONBLOCKING: '0' } : {}),
      ...(goesOn && !point.endsOnFailedRequest
        ? { CLAUDE_CODE_RESUME_INTERRUPTED_TURN: '1', CLAUDE_CODE_RESUME_REASON: 'user_resume' }
        : {}),
    };
    const waitsAsUserSays = waitsForMcpAsTheUserSays(env, claudeSettingsVariables(env, cwd));
    const program = Object.keys(running.servers).length > 0 && !waitsAsUserSays ? await running.identity : undefined;
    const started = await startClaude({
      resume,
      servers: running.servers,
      slow: waitsAsUserSays ? undefined : {
        isSlow: (name) => slowServers.has(slowServers.key(program, cwd, name, running.servers[name])),
        forget: () => slowServers.clear(),
      },
      signal: running.abort.signal,
      open: (id, extraEnv) => {
        if (running.abort.signal.aborted) throw new Error('Claude Code was stopped while it started');
        const claude = openClaudeQuery(this.setup.sdk, {
          bin,
          cwd,
          env: { ...extraEnv, ...childEnv },
          spawn: this.setup.spawn,
          moreArguments: this.setup.launch?.again,
          options: { ...options, ...id, ...(resume !== undefined && point.at !== undefined ? { resumeSessionAt: point.at } : {}) },
        });
        running.claude = claude;
        running.stderrRead = drainStream(claude.child.stderr, running.stderr, running.abort.signal);
        claude.query.initializationResult().then((answer) => {
          this.knownCommands = claudeCommands(answer.commands);
          this.accountModels = answer.models;
          if (this.running === running && running.claude === claude) this.hear(running);
        }, () => {});
        return claude;
      },
    });
    if (running.abort.signal.aborted) return;
    running.serversInBackground = started.inBackground;
    if (resume === undefined) this.appliedTitle = title;
    if (started.leftOut.length > 0 && this.turn) {
      this.sayNotice(
        this.turn.callbacks,
        `Claude Code did not get past its MCP servers while it started, so it works without them for now: ${started.leftOut.join(', ')}.`,
      );
    }
    running.isReady = true;
    running.settleReady(true);
  }

  private queryOptions(running: Running, mode: ClaudePermissionMode, serverIds: readonly string[]): Options {
    const { session, extraRoots, isNonOwnerSession } = this.setup;
    const { model, effort, thinks, fastMode, ultracode } = running.setting;
    // With a name it does not take, Claude Code would leave the whole list aside.
    const denied = (session.leftOutServers ?? []).filter((name) => canLeaveOutServer({ driverId: 'claude-code', name }));
    const append = [
      this.setup.launch?.appendPrompt,
      session.systemPrompt?.trim(),
      buildConciseHarnessAppendPrompt({
        cwd: session.cwd,
        mcpServerIds: serverIds,
        extraNote: [
          readOnlyFoldersNote(session.readOnlyWorkspaceRoots),
          'When a result says "manually backgrounded by user", the user did not ask for that: GoodVibes let the command or helper go on in the background so that you can read a new message.',
        ].filter(Boolean).join('\n'),
      }),
    ].filter(Boolean).join('\n\n');
    const onStop: HookCallback = async (input) => {
      if (input.hook_event_name === 'Stop' && input.session_crons !== undefined) {
        running.work.noteCrons(input.session_crons);
      }
      return {};
    };
    return {
      ...(model !== undefined ? { model } : {}),
      // With a name given, Claude Code does not ask a model for one.
      ...(this.title !== undefined ? { title: this.title } : {}),
      tools: { type: 'preset', preset: 'claude_code' },
      permissionMode: mode,
      // Claude Code takes this mode only from a caller that says so.
      ...(mode === 'bypassPermissions' ? { allowDangerouslySkipPermissions: true } : {}),
      includePartialMessages: true,
      promptSuggestions: running.suggests,
      ...(effort !== undefined ? { effort } : {}),
      ...(session.maxTurns !== undefined && session.maxTurns > 0 ? { maxTurns: Math.floor(session.maxTurns) } : {}),
      ...(thinks === false ? {} : { thinking: { type: 'adaptive', display: 'summarized' } }),
      settings: {
        ...(thinks === false ? {} : { showThinkingSummaries: true }),
        ...(thinks !== undefined ? { alwaysThinkingEnabled: thinks } : {}),
        fastMode,
        ...(ultracode !== undefined ? { ultracode } : {}),
        ...(denied.length > 0 ? { deniedMcpServers: denied.map((serverName) => ({ serverName })) } : {}),
      },
      systemPrompt: { type: 'preset', preset: 'claude_code', append },
      ...claudeRequestHandlers({
        isNonOwnerSession,
        cwd: session.cwd,
        isFullAccess: () => running.mode === 'bypassPermissions',
        sessionAnswers: this.sessionAnswers,
        open: (withdrawn, isHelpers) => this.openRequest(running, withdrawn, isHelpers),
        showPlan: (id, plan, asker) => this.showPlan(id, plan, asker),
      }),
      supportedDialogKinds: ['resume_return'],
      // Stop ends the tasks of its own reply one by one. Otherwise Claude Code would end those of earlier replies too.
      perTaskStopAffordance: true,
      hooks: { Stop: [{ hooks: [onStop] }] },
      // Claude Code would ask before it reads what the user attached.
      additionalDirectories: [session.cwd, ...extraRoots, ...[session.attachmentsDir, session.workingCopiesDir].filter((dir) => dir !== undefined)],
    };
  }

  /** Reads what Claude sends until its program ends. */
  private async read(running: Running): Promise<void> {
    const claude = running.claude;
    if (!claude || running.abort.signal.aborted) return;
    let failure: Error | undefined;
    try {
      for await (const message of claude.query) {
        if (running.abort.signal.aborted) break;
        const frame = asPlainRecord(message);
        if (!frame) continue;
        if (frame['type'] === 'result' && running.mustCheckServers && this.turn?.running === running) {
          await this.checkServers(running, this.turn.callbacks);
        }
        this.handle(running, frame);
      }
    } catch (err) {
      failure = err instanceof Error ? err : new Error(String(err));
    }
    await this.ended(running, failure, false);
  }

  /** Ends a program. The next one starts once it is gone. */
  private end(running: Running): Promise<void> {
    if (!running.abort.signal.aborted && running.work.list.length > 0) {
      if (running.isStoppedByUser) this.setup.stoppedWork.set(this.sessionId, [...this.stoppedWork, ...running.work.list]);
      else this.lostWork = [...this.lostWork, ...running.work.list];
    }
    if (this.stoppedStarts.length > 0) {
      this.setup.stoppedWork.set(this.sessionId, [...this.stoppedWork, ...this.stoppedStarts]);
      this.stoppedStarts = [];
    }
    const all: Promise<void> = Promise.all([this.ending, this.close(running)]).then(() => {
      if (this.ending === all) this.ending = null;
    });
    this.ending = all;
    return all;
  }

  private async close(running: Running): Promise<void> {
    running.abort.abort();
    running.settleReady(false);
    const { claude } = running;
    if (!claude) return;
    claude.close();
    this.endingPrograms.add(claude.child);
    await stopChildGracefully(claude.child, { graceMs: PROGRAM_STOP_GRACE_MS, forcedExitMs: 5_000 }).catch(() => {});
    this.endingPrograms.delete(claude.child);
    running.commands.endAll();
  }

  /** Ends the program; the conversation goes on with a new one. */
  private recycle(running: Running): void {
    if (this.running === running) this.running = null;
    void this.end(running);
  }

  /**
   * Ends a program that is in no turn. One that has yet to say what a reply has cost stays until it has,
   * and nobody waits for it: it writes nothing more, so a new one may take the conversation meanwhile.
   */
  private letGo(running: Running): void {
    const { costComes } = running;
    if (!costComes || this.hasWork(running)) {
      this.recycle(running);
      return;
    }
    if (this.running === running) this.running = null;
    const { staying } = this.setup;
    const end = async (): Promise<void> => {
      if (staying.delete(end)) await this.close(running);
    };
    staying.add(end);
    void costComes.then(end);
  }

  /** Does not let the programs that are ending finish what they do before that. */
  private killEnding(): void {
    for (const child of this.endingPrograms) {
      try { child.kill('SIGKILL'); } catch { /* It is gone already. */ }
    }
  }

  private async ended(running: Running, failure: Error | undefined, isStartFailure: boolean): Promise<void> {
    const wasCurrent = this.running === running;
    if (wasCurrent) this.running = null;
    const isCutOff = this.turn?.running === running && !this.turn.stopping;
    if (wasCurrent && !isStartFailure && (isCutOff || !running.hasAnswered)) await lastWordsRead(running.stderrRead);
    if (!this.closed) void this.end(running);
    const turn = this.turn;
    if (wasCurrent && !turn && !this.closed) isolated(() => { this.setup.session.onProgramGone?.(); });
    if (!turn || turn.running !== running) return;
    this.countUnfinished(turn);
    if (turn.stopping) {
      await this.closeStopped(turn);
      return;
    }
    if (turn.isOwn && !turn.hasBegun) {
      this.settle(turn, { content: '', cancelled: false });
      return;
    }
    const said = running.stderr.tail();
    if (running.isResumed && !running.hasAnswered && said.includes(NO_CONVERSATION)) {
      this.restartWithoutResume(turn);
      return;
    }
    // A steer the program never read is sent to a new one, once.
    const unread = [...turn.pendingSteers.keys()];
    if (!this.closed && !isStartFailure && unread.length > 0 && !unread.some((uuid) => turn.resentSteers.has(uuid))) {
      this.resendSteers(turn, unread);
      return;
    }
    if (isStartFailure && failure) {
      this.settle(turn, failure);
      return;
    }
    const isGivenUp = failure !== undefined && running.claude?.hasExited() === false;
    this.settle(turn, new Error(isGivenUp && !said
      ? `Claude Code could not go on: ${sanitizeDriverErrorText(failure.message)}`
      : programEnded('Claude Code', said)));
  }

  private hear(running: Running): void {
    running.heard = true;
    this.heardAt = Date.now();
    this.tellPromptRead();
  }

  // --- Requests ----------------------------------------------------------------------------------

  /**
   * Who answers a request, and when it stops waiting: the program ended, the session or the turn was
   * stopped, or Claude withdrew it. A reply that ends does not end the request.
   */
  private async openRequest(running: Running, withdrawn: AbortSignal, isHelpers: boolean): Promise<ClaudeAsker> {
    // The SDK hands over a request ahead of the messages that came before it.
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    if (!isHelpers && !this.turn && this.running === running && this.setup.session.onOwnTurn) {
      await doneOrAborted(this.ownReplyShown(), AbortSignal.any([withdrawn, running.abort.signal]));
    }
    const isCurrent = !this.closed && this.running === running;
    // The program of a message that is about to be sent is this one, unless a new one takes its place.
    const turn = isCurrent && (this.turn?.running ?? running) === running ? this.turn : null;
    const callbacks = turn?.callbacks
      ?? (isCurrent && !this.turn && !this.setup.isNonOwnerSession ? this.lastCallbacks : null);
    return {
      callbacks,
      signal: AbortSignal.any([
        withdrawn,
        running.abort.signal,
        this.sessionAbort.signal,
        ...(turn ? [turn.stopped.signal] : []),
      ]),
    };
  }

  /** Claude itself asks although no reply is shown: it has begun one, and the question belongs in its turn. */
  private async ownReplyShown(): Promise<void> {
    if (!this.ownReply) await answeredWithin(SIGN_WAIT_MS, Promise.race([this.ownReplySeen.promise, this.turnOpened.promise]));
    if (this.ownReply && !this.turn) await answeredWithin(SHOWN_WAIT_MS, this.turnOpened.promise);
  }

  private showPlan(id: string, plan: string, asker: ClaudeAsker): boolean {
    if (this.shownPlans.has(id)) return true;
    const turn = this.turn?.callbacks === asker.callbacks ? this.turn : null;
    if (turn) {
      this.emitText(turn, `\n\n${plan}\n\n`);
    } else if (asker.callbacks?.onLateReply) {
      // Handed over by work that goes on after the reply: it goes into the conversation by itself.
      isolated(() => asker.callbacks?.onLateReply?.(plan));
    } else {
      return false;
    }
    this.shownPlans.add(id);
    return true;
  }

  // --- What the user is told ---------------------------------------------------------------------

  private sayNotice(callbacks: DriverTurnCallbacks, said: string): void {
    const callId = `sandbox-warning-claude-${randomUUID()}`;
    const at = Date.now();
    isolated(() => {
      callbacks.onToolCall({ callId, toolName: 'sandbox_warning', status: 'done', label: said, detail: said, startedAt: at, finishedAt: at });
      void callbacks.onToolResult(callId, 'done', said);
    });
  }

  private sayModeWarning(callbacks: DriverTurnCallbacks): void {
    const warning = this.modeWarning;
    if (!warning || warning === this.saidModeWarning) return;
    this.saidModeWarning = warning;
    this.sayNotice(callbacks, warning);
  }

  /** Which servers Claude Code did not get to work. It says so only in its status, some time after the start. */
  private async checkServers(running: Running, callbacks: DriverTurnCallbacks): Promise<void> {
    let statuses: readonly McpServerStatus[] = [];
    const asked = running.claude?.query.mcpServerStatus().then((answer) => { statuses = answer; }) ?? Promise.resolve();
    await answeredWithin(MCP_STATUS_TIMEOUT_MS, asked);
    running.mustCheckServers = statuses.some((status) => status.status === 'pending');
    const { slowServers, session, toldAboutServers } = this.setup;
    const program = await running.identity;
    const mayStartWithoutWaiting = takesServersAtStart(running.version)
      && !waitsForMcpAsTheUserSays(this.setup.env, claudeSettingsVariables(this.setup.env, session.cwd));
    for (const status of statuses) {
      const { name } = status;
      // Connectors of the user's claude.ai account, which they may never have connected.
      if (status.scope === 'claudeai') continue;
      const config = running.servers[name];
      if (config) {
        const key = slowServers.key(program, session.cwd, name, config);
        if (status.status === 'connected') slowServers.connected(key);
        else if (mayStartWithoutWaiting && timedOutConnecting(status) && !running.serversInBackground.includes(name)) slowServers.timedOut(key);
      }
      const about = JSON.stringify([this.sessionId, name]);
      if (status.status === 'connected') toldAboutServers.delete(about);
      if ((status.status !== 'needs-auth' && status.status !== 'failed') || toldAboutServers.has(about)) continue;
      toldAboutServers.add(about);
      // One of GoodVibes' servers is signed in to in GoodVibes.
      if (status.status === 'needs-auth' && !config && callbacks.onServerNeedsSignIn) {
        isolated(() => callbacks.onServerNeedsSignIn?.(name));
        continue;
      }
      this.sayNotice(callbacks, status.status === 'needs-auth'
        ? `The MCP server "${name}" needs a sign-in, so Claude Code works without it.`
        : `The MCP server "${name}" did not start, so Claude Code works without it.`);
    }
  }

  private emitText(turn: Turn, said: string): void {
    // A blank line between the answer to the prompt and the answer to a steer.
    const delta = turn.separatorDue && turn.output.length > 0 ? `\n\n${said}` : said;
    turn.separatorDue = false;
    turn.segmentHasText = true;
    turn.output += delta;
    isolated(() => { turn.callbacks.onDelta(delta); });
  }

  private tellPromptRead(): void {
    const callbacks = this.awaitingRead;
    this.awaitingRead = null;
    if (callbacks) this.stoppedOnFailure = false;
    if (callbacks && this.toldLostWork.length > 0) {
      const isUntold = (work: DriverBackgroundWork): boolean => !this.toldLostWork.includes(work);
      this.lostWork = this.lostWork.filter(isUntold);
      this.setup.stoppedWork.set(this.sessionId, this.stoppedWork.filter(isUntold));
      this.stoppedStarts = this.stoppedStarts.filter(isUntold);
      this.toldLostWork = [];
    }
    if (callbacks) isolated(() => { callbacks.onPromptSent?.(); });
  }

  // --- Messages to Claude ------------------------------------------------------------------------

  private get stoppedWork(): readonly DriverBackgroundWork[] {
    return this.setup.stoppedWork.get(this.sessionId) ?? [];
  }

  /** Sends a prompt or a steer, with the earlier conversation in front for a program that has not had it. */
  private write(running: Running, prompt: ClaudePrompt, uuid: UUID, isSteer: boolean): DriverAttachedSize {
    // One of Claude's own commands goes alone, and the earlier conversation with the message after it.
    const withHandoff = Boolean(this.handoffPrefix && !running.hasHandoff && !programCommand(prompt.text));
    running.sentUuids.add(uuid);
    running.knownUuids.add(uuid);
    this.noteKnown(uuid);
    const takesNotes = !isSteer && !programCommand(prompt.text);
    const lost = takesNotes ? [...this.lostWork, ...this.stoppedWork] : [];
    const stopped = takesNotes ? this.stoppedStarts : [];
    if (lost.length > 0 || stopped.length > 0) this.toldLostWork = [...lost, ...stopped];
    const notes = [
      ...(takesNotes && this.stoppedOnFailure ? [STOPPED_ON_FAILURE_NOTE] : []),
      ...(lost.length > 0 ? [lostWorkNote(lost)] : []),
      ...(stopped.length > 0 ? [stoppedWorkNote(stopped)] : []),
    ];
    const before = this.budget.used;
    const content = claudePromptContent({
      ...prompt,
      text: `${withHandoff ? this.handoffPrefix : ''}${notes.map((note) => `${note}\n\n`).join('')}${prompt.text}`,
    }, this.budget);
    const after = this.budget.used;
    running.claude?.send({
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      uuid,
      ...(isSteer ? { priority: 'next' as const } : {}),
      ...(isSteer && STARTS_WITH_PATH.test(prompt.text) ? { client_composed: true as const } : {}),
    });
    if (withHandoff) running.hasHandoff = true;
    return { bytes: after.bytes - before.bytes, pages: after.pages - before.pages };
  }

  /** Tells Claude Code what the conversation is called now; `claude --resume` lists it by that name. */
  private applyTitle(running: Running): void {
    const { title } = this;
    const { claude } = running;
    if (title === undefined || title === this.appliedTitle || !claude) return;
    this.appliedTitle = title;
    const failed = (): void => {
      if (this.appliedTitle === title) this.appliedTitle = undefined;
    };
    const answer = askClaude(claude.query, { subtype: 'rename_session', title, source: 'host' });
    answer.catch(failed);
    void answeredWithin(RENAME_TIMEOUT_MS, answer).then((isAnswered) => { if (!isAnswered) failed(); });
  }

  /** The program for this turn, once it can take a message; undefined when the turn is over before that. */
  private async runningFor(turn: Turn): Promise<Running | undefined> {
    // The new program takes the conversation only once the one before is gone.
    while (this.ending) await this.ending;
    if (!this.goesOn(turn)) return undefined;
    const running = this.ensureRunning(turn.callbacks);
    turn.running = running;
    const isReady = running.isReady || await running.ready;
    return isReady && this.goesOn(turn) && this.running === running ? running : undefined;
  }

  private goesOn(turn: Turn): boolean {
    return this.turn === turn && !turn.stopping && !this.closed;
  }

  private sendPrompt(turn: Turn): void {
    const send = async (): Promise<void> => {
      while (this.ending) await this.ending;
      if (!this.goesOn(turn)) return;
      await this.prepareIdle(turn.callbacks.promptSuggestions);
      const { attachments } = turn.callbacks;
      const pdfPages = await this.pdfPagesOf(turn, attachments);
      const running = await this.runningFor(turn);
      if (!running || !this.goesOn(turn)) return;
      this.applyTitle(running);
      if (this.unsaidEnd) this.sayNotice(turn.callbacks, this.unsaidEnd);
      this.unsaidEnd = undefined;
      this.noteReplyBegins(running);
      running.work.noteAsked();
      this.write(running, { text: turn.prompt, attachments, pdfPages }, turn.promptUuid, false);
      turn.promptWritten = true;
      // Going back to a command sent ahead of the earlier conversation would lose that conversation.
      if (!this.handoffPrefix || running.hasHandoff) this.turnPoints = [...this.turnPoints, turn.point];
      this.awaitingRead = turn.callbacks;
      if (running.heard) this.tellPromptRead();
      // Sent to a program that has ended since, before it read them.
      this.resendSteers(turn, [...turn.pendingSteers.keys()]);
    };
    send().catch((err: unknown) => this.settle(turn, err instanceof Error ? err : new Error(String(err))));
  }

  private pdfPagesOf({ signal, stopped }: Turn, attachments: readonly AttachmentRecord[] | undefined): Promise<PdfPageCounts> {
    return pdfPagesOf(attachments, this.setup.countPdfPages, AbortSignal.any([signal, stopped.signal]));
  }

  /** What runs from now on was started by this reply, and ends when it is stopped. */
  private noteReplyBegins(running: Running): void {
    running.workBefore = running.work.ahead;
  }

  /** Whether the program that has waited since the last turn can still take the next one. */
  private async prepareIdle(suggests: boolean | undefined): Promise<void> {
    const { running } = this;
    if (!running?.isReady || !running.claude) return;
    const isStartedOtherwise = suggests !== undefined && suggests !== running.suggests;
    if ((isStartedOtherwise && !this.hasWork(running)) || await this.hasMissedMessages(running)) {
      // Work of its own would end with it.
      if (this.running === running && !this.hasWork(running)) this.letGo(running);
      return;
    }
    // Claude goes on planning after its plan was shown. A mode other than that is one its own settings chose.
    if (this.running !== running || running.mode !== 'plan' || running.openedMode === 'plan') return;
    try {
      await running.claude.query.setPermissionMode(running.openedMode);
      running.mode = running.openedMode;
    } catch (err) {
      if (running.openedMode !== 'bypassPermissions') throw err;
      await running.claude.query.setPermissionMode('default');
      running.mode = 'default';
    }
  }

  /** The user went on with this conversation in a terminal, which the waiting program does not know. */
  private async hasMissedMessages(running: Running): Promise<boolean> {
    const { env, session } = this.setup;
    if (running.knownUuids.size === 0 || this.claudeSessionId === undefined) return false;
    try {
      running.transcript ??= await findClaudeTranscript(claudeProjectsDir(env, session.cwd), this.claudeSessionId);
      return running.transcript !== undefined && await hasUnseenMessages(running.transcript, ({ uuid }) => running.knownUuids.has(uuid));
    } catch {
      return false;
    }
  }

  /** Sends steers that Claude dropped, or never read before its program ended, as prompts of the same turn. */
  private resendSteers(turn: Turn, uuids: readonly string[]): void {
    if (turn.stopping) return;
    const again = uuids.flatMap((uuid) => {
      const steer = turn.pendingSteers.get(uuid);
      if (!steer) return [];
      turn.pendingSteers.delete(uuid);
      this.budget.release(steer.size);
      if (turn.resentSteers.has(uuid)) {
        this.settle(turn, new Error('Claude Code did not read the message sent while it was replying'));
        return [];
      }
      const next = randomUUID();
      const waiting: Steer = { ...steer, size: NOTHING_ATTACHED };
      turn.steerUuids.add(next);
      turn.resentSteers.add(next);
      turn.pendingSteers.set(next, waiting);
      return [{ uuid: next, steer: waiting }];
    });
    if (again.length === 0 || !this.goesOn(turn)) return;
    this.runningFor(turn).then((running) => {
      if (!running || !this.goesOn(turn)) return;
      for (const { uuid, steer } of again) {
        turn.pendingSteers.set(uuid, { ...steer, size: this.write(running, steer, uuid, false) });
      }
    }).catch((err: unknown) => this.settle(turn, err instanceof Error ? err : new Error(String(err))));
  }

  // --- What Claude sends -------------------------------------------------------------------------

  private handle(running: Running, frame: Frame): void {
    if (this.running !== running) return;
    const type = String(frame['type'] ?? '');
    const isInit = type === 'system' && frame['subtype'] === 'init';
    const isRoot = !frame['parent_tool_use_id'];
    this.noteSession(running, frame);
    this.noteMode(running, frame, isInit);
    // An error result of a reopened conversation may say that there is none.
    if (!(type === 'result' && running.isResumed && frame['is_error'] === true)) {
      running.hasAnswered = true;
      this.hear(running);
    }
    if (isInit) this.noteInit(running, frame);
    if (isRoot && (type === 'assistant' || type === 'user') && typeof frame['uuid'] === 'string') {
      running.knownUuids.add(frame['uuid']);
      this.noteKnown(frame['uuid']);
    }
    if (type === 'rate_limit_event') {
      this.noteLimit(asPlainRecord(frame['rate_limit_info']));
      return;
    }
    if (type === 'prompt_suggestion') {
      const suggestion = text(frame['suggestion']);
      // It comes after the reply, and is of no use once the next one has begun.
      if (suggestion && !this.turn && this.lastCallbacks?.promptSuggestions) {
        isolated(() => this.lastCallbacks?.onPromptSuggestion?.(suggestion));
      }
      return;
    }
    // Background tasks report between turns too.
    const goesOn = running.work.note(frame);
    running.commands.note(frame);
    this.noteCompaction(frame);
    if (answeredMessages(frame).some((id) => running.sentUuids.has(id))) {
      running.repeatsIds = true;
      if (type !== 'result') running.repeatsIdsBeforeResult = true;
    }
    if (isReceipt(frame)) return;
    if (type === 'assistant' || type === 'result') running.hasSpent = true;
    const received = { frame, cost: type === 'result' ? this.takeCost(running, frame) : replyCost() };
    const { turn } = this;
    if (turn?.running !== running || (running.isInOwnReply && this.isBeforeAnswer(turn, frame))) {
      this.keepOwnReply(running, received, goesOn);
      return;
    }
    if (turn.isOwn && isPartOfReply(frame)) running.isInOwnReply = type !== 'result';
    this.apply(turn, running, received);
  }

  /** What a result is for, when it does not name the messages it answers. */
  private static isOfOwnReply(frame: Frame): boolean {
    const originKind = asPlainRecord(frame['origin'])?.['kind'];
    return typeof originKind === 'string' && originKind !== 'human';
  }

  /** Whether Claude is still in the reply it had begun by itself when the message of this turn was sent. */
  private isBeforeAnswer(turn: Turn, frame: Frame): boolean {
    if (turn.isOwn || turn.promptSeen || frame['type'] === 'command_lifecycle') return false;
    const answered = answeredMessages(frame);
    if (answered.length > 0) return !answered.some((id) => id === turn.promptUuid || turn.steerUuids.has(id));
    return frame['type'] !== 'result' || ClaudeConversation.isOfOwnReply(frame);
  }

  /** Keeps what Claude writes by itself, and asks for a turn to show it in. */
  private keepOwnReply(running: Running, received: KeptFrame, goesOn: boolean): void {
    const isPart = isPartOfReply(received.frame);
    const isEnd = received.frame['type'] === 'result';
    const begins = isPart && !running.isInOwnReply;
    // Another helper has reported since the one the user did not want to hear of.
    if (goesOn && !running.isInOwnReply) running.skipsOwnReplyUntil = 0;
    // At its end the message that waited behind it is next.
    if (begins || isEnd) this.noteReplyBegins(running);
    const isSkipped = Date.now() < running.skipsOwnReplyUntil || (begins && !this.ownReply && running.work.isAboutStopped());
    if (isPart) {
      running.isInOwnReply = !isEnd;
      running.skipsOwnReplyUntil = isSkipped && !isEnd ? Infinity : 0;
    }
    const { onOwnTurn } = this.setup.session;
    if (isSkipped || !onOwnTurn) {
      this.countUnshown(received);
      return;
    }
    const known = this.ownReply;
    if (!known && !isPart && !goesOn) return;
    const own: OwnReply<Running> = known ?? { program: running, causes: [], kept: [], hasBegun: false, isOlderThanLastTurn: false };
    own.kept.push(received);
    own.hasBegun ||= isPart;
    own.isOlderThanLastTurn = false;
    if (begins || goesOn) own.causes.push(...running.work.takeEnded());
    if (begins && own.causes.length === 0) own.causes.push(running.work.otherCause());
    if (known) return;
    this.ownReply = own;
    this.ownReplySeen.resolve();
    this.ownReplySeen = Promise.withResolvers();
    isolated(() => {
      onOwnTurn({
        now: () => {
          const causes = own.causes.length > 0 ? [...own.causes] : [running.work.otherCause()];
          return this.ownReply === own ? { reason: { isHeld: true, causes } } : undefined;
        },
        onDropped: () => this.dropOwnReply(own),
      });
    });
  }

  /** Nobody is shown this reply, and what Claude still writes of it neither. What it costs counts. */
  private dropOwnReply(own: OwnReply<Running>): void {
    if (this.ownReply !== own) return;
    this.ownReply = undefined;
    for (const kept of own.kept) this.countUnshown(kept);
    own.program.skipsOwnReplyUntil = own.program.isInOwnReply ? Infinity : own.hasBegun ? 0 : Date.now() + BEGIN_WAIT_MS;
    this.tellWork();
  }

  private countUnshown({ frame, cost }: KeptFrame): void {
    if (frame['type'] !== 'result') return;
    if (cost.isAwaited) {
      cost.whenKnown = () => { this.countUnshown({ frame, cost }); };
      return;
    }
    const usage = asPlainRecord(frame['usage']);
    const cacheReadTokens = count(usage?.['cache_read_input_tokens']);
    const { usd: costUsd } = cost;
    isolated(() => {
      this.setup.session.onUsageOutsideTurn?.({
        inputTokens: count(usage?.['input_tokens']) ?? 0,
        outputTokens: count(usage?.['output_tokens']) ?? 0,
        ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        ...(costUsd !== undefined ? { costUsd } : { withoutCost: requestsOfResult(frame, undefined) }),
      });
    });
  }

  /** Claude has begun to answer a message of the user, so what it wrote by itself is complete. */
  private endOwnReply(running: Running): void {
    if (running.isInOwnReply) this.noteReplyBegins(running);
    running.isInOwnReply = false;
    running.skipsOwnReplyUntil = 0;
    const own = this.ownReply;
    if (own?.hasBegun) {
      own.isOlderThanLastTurn = true;
    } else if (own) {
      // The report it was seen to go on for it reads with the message, or after it.
      this.ownReply = undefined;
      running.work.putBack(own.causes);
    }
  }

  private apply(turn: Turn, running: Running, { frame, cost }: KeptFrame): void {
    const type = String(frame['type'] ?? '');
    const isRoot = !frame['parent_tool_use_id'];
    const answered = answeredMessages(frame);
    const compaction = compactionOf(frame);
    if (turn.isOwn && isPartOfReply(frame)) {
      turn.hasBegun = true;
      clearTimeout(turn.beginTimer);
    }
    this.watchSilence(turn, frame);
    // What a reply ends with that comes to its end needs no place below the message.
    const read = takeRead(turn, answered);
    if (type !== 'result' || turn.stopping || frame['is_error'] === true) this.tellTakenIn(turn, read);
    if (type === 'system' && frame['subtype'] === 'api_retry') {
      this.tellRetry(turn, frame);
      return;
    }
    if (type === 'system' && this.applyClaudeNotice(turn, frame)) return;
    if (compaction) {
      isolated(() => { turn.callbacks.onCompaction?.(compaction.state, compaction.error); });
      return;
    }
    if (type === 'command_lifecycle') {
      this.noteSentMessage(turn, frame);
      return;
    }

    const answersTurn = answered.some((id) => id === turn.promptUuid || turn.steerUuids.has(id));
    if (type === 'result' && !turn.isOwn) {
      // A result for another turn does not end this one. Without ids, only its origin can say so.
      const isOther = answered.length > 0 ? !answersTurn : running.repeatsIds && ClaudeConversation.isOfOwnReply(frame);
      if (isOther) {
        if (frame['num_turns'] === 0) return;
        const held = turn.heldFrames.splice(0);
        turn.lastAssistantError = undefined;
        if (held.length === 0) {
          this.addCost(turn, cost, requestsOfResult(frame, undefined));
          return;
        }
        // Claude had begun a reply of its own just before it got the message.
        for (const before of held) this.keepOwnReply(running, { frame: before, cost: replyCost() }, false);
        this.keepOwnReply(running, { frame, cost }, false);
        return;
      }
    }
    if (!turn.promptSeen && (answersTurn || type === 'result')) {
      turn.promptSeen = true;
      this.endOwnReply(running);
      for (const held of turn.heldFrames.splice(0)) this.applyFrame(turn, held);
    }
    if (type === 'result') {
      this.handleResult(turn, frame, cost, turn.isOwn ? running.repeatsIds : answered.length > 0);
      return;
    }
    if (isRoot && (type === 'assistant' || type === 'stream_event' || type === 'user') && running.repeatsIdsBeforeResult && !turn.promptSeen) {
      turn.heldFrames.push(frame);
      return;
    }
    this.applyFrame(turn, frame);
  }

  /** Claude Code says what becomes of each message it was sent. One it throws away has to be sent again. */
  private noteSentMessage(turn: Turn, { command_uuid: id, state }: Frame): void {
    if (typeof id !== 'string') return;
    if (state === 'started') this.tellTakenIn(turn, takeRead(turn, [id]));
    if (state === 'cancelled' || state === 'discarded' || state === 'refused') this.resendSteers(turn, [id]);
  }

  private tellTakenIn({ callbacks }: Turn, read: readonly string[]): void {
    if (read.length > 0) isolated(() => { callbacks.onTakenIn?.(read); });
  }

  private noteSession(running: Running, frame: Frame): void {
    const id = typeof frame['session_id'] === 'string' ? frame['session_id'].trim() : '';
    if (!id || id.startsWith('-')) return;
    const isNew = this.claudeSessionId !== id;
    // `/clear` begins a new conversation in the same program.
    if (running.isInitSeen && this.claudeSessionId !== undefined && isNew) {
      this.turnPoints = this.turn ? [this.turn.point] : [];
      this.resumeAt = undefined;
      this.isBehind = false;
      this.budget = new ClaudeAttachmentBudget();
      this.history.length = 0;
      // The user has cleared that too, also when it was still to be sent.
      this.handoffPrefix = '';
      this.sessionAnswers.clear();
      running.knownUuids.clear();
      running.transcript = undefined;
      running.mayCountFromZero = true;
    }
    this.claudeSessionId = id;
    // From now on the conversation itself carries what came before it.
    if (running.hasHandoff) this.handoffPrefix = '';
    if (isNew) isolated(() => { this.setup.session.onConversationNamed?.(); });
  }

  private noteMode(running: Running, frame: Frame, isInit: boolean): void {
    if (frame['type'] !== 'system' || (!isInit && frame['subtype'] !== 'status')) return;
    const mode = frame['permissionMode'];
    if (typeof mode !== 'string') return;
    running.mode = mode;
    // Not only the settings can rule Auto out, so what the started program says is what counts.
    if (isInit && !running.isInitSeen && running.openedMode === 'auto' && mode !== 'auto') {
      this.modeWarning ??= "Claude Code's Auto mode is not available here, so it asks about each action. Its settings turn it off, or the model has none.";
      if (this.turn) this.sayModeWarning(this.turn.callbacks);
    }
  }

  private noteInit(running: Running, frame: Frame): void {
    running.version = text(frame['claude_code_version']) ?? running.version;
    running.mustCheckServers = plainRecords(frame['mcp_servers']).some(({ name, status }) =>
      (status === 'pending' || status === 'needs-auth' || status === 'failed') && !String(name).startsWith('claude.ai '));
    if (!running.isInitSeen && running.isResumed) this.learnTotalCost(running);
    running.isInitSeen = true;
    if (!this.knownCommands && Array.isArray(frame['slash_commands'])) {
      this.knownCommands = claudeCommands(frame['slash_commands'].map((name: unknown) => ({ name })));
    }
  }

  private noteLimit(info: Frame | null): void {
    if (!info) return;
    const label = claudeLimitName(info['rateLimitType']);
    const resetsAt = normalizeClaudeResetsAt(info['resetsAt']);
    const goesOnPaid = info['overageStatus'] === 'allowed' || info['overageStatus'] === 'allowed_warning'
      || info['isUsingOverage'] === true || info['overageInUse'] === true;
    if (info['status'] === 'rejected' && !goesOnPaid) {
      if (this.turn && !(this.reachedLimits.has(label) && this.reachedLimits.get(label) === resetsAt)) {
        // Claude Code keeps the request and sends it again once the limit has reset.
        this.sayNotice(this.turn.callbacks, `Claude's ${label} limit is reached, and this turn is paused.${limitResetText(resetsAt)}`);
      }
      this.reachedLimits.set(label, resetsAt);
    } else if (info['status'] !== undefined) {
      this.reachedLimits.delete(label);
    }
    const limits = this.setup.noteLimit(info);
    if (limits) isolated(() => { this.turn?.callbacks.onUsageLimitsUpdate?.(limits); });
  }

  private noteCompaction(frame: Frame): void {
    const state = compactionOf(frame)?.state;
    if (state === 'running') this.budget.compactionStarted();
    else if (state === 'failed') this.budget.compactionEnded(false);
    else if (state === 'done' && frame['subtype'] === 'compact_boundary') {
      const about = asPlainRecord(frame['compact_metadata']);
      this.budget.compactionEnded(true, Boolean(about?.['preserved_segment'] ?? about?.['preserved_messages']));
    }
  }

  /**
   * Which total a reopened conversation goes on counting from. It need not be the one of the last reply:
   * Claude Code saves it only when it ends normally, and the conversation may have gone back to an earlier
   * message. Asked once Claude has the prompt, so that the reply does not wait for it.
   */
  private learnTotalCost(running: Running): void {
    if (forgetsTotalCost(running.version)) {
      this.lastTotalCostUsd = 0;
      return;
    }
    const reopened = new ReopenedTotal();
    running.reopened = reopened;
    const ask = async (): Promise<void> => {
      const answer = await running.claude?.query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
      const said = asPlainRecord(answer?.session) ?? null;
      const total = count(said?.['total_cost_usd']);
      // The SDK hands over an answer ahead of the messages that came before it.
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      if (total !== undefined && this.running === running && !running.hasSpent && !running.mayCountFromZero) {
        this.lastTotalCostUsd = total;
        running.reopened = undefined;
        return;
      }
      reopened.answered(said);
    };
    // Without an answer the total of the last reply counts.
    ask().catch(() => { reopened.answered(null); });
  }

  /** Claude reports the cost of the whole conversation with each result; this is what the result adds to it. */
  private takeCost(running: Running, frame: Frame): ReplyCost {
    const total = count(frame['total_cost_usd']);
    const known = this.lastTotalCostUsd;
    if (total === undefined) return replyCost();
    const isLess = known !== undefined && total < known;
    const isFromZero = isLess && running.mayCountFromZero;
    // A program that fails says 0, whatever the conversation has cost.
    if (total === 0 && isLess && !isFromZero) return replyCost();
    running.mayCountFromZero = false;
    this.lastTotalCostUsd = total;
    const { reopened } = running;
    running.reopened = undefined;
    if (isFromZero) return replyCost(total);
    if (reopened) {
      const cost = reopened.costOf(frame, total, known);
      if (cost.isAwaited) running.costComes = reopened.isAnswered.then(() => { running.costComes = undefined; });
      return cost;
    }
    return replyCost(known === undefined || isLess ? undefined : total - known);
  }

  /** Counts the cost of a result, which can become known after the reply has ended, or never. */
  private addCost(turn: Turn, cost: ReplyCost, requests: readonly RequestTokens[]): void {
    const add = (usd: number): void => { turn.costUsd = (turn.costUsd ?? 0) + usd; };
    if (cost.usd !== undefined) {
      add(cost.usd);
      return;
    }
    turn.withoutCost = [...turn.withoutCost, ...requests];
    if (!cost.isAwaited) return;
    cost.whenKnown = () => {
      if (cost.usd === undefined) return;
      add(cost.usd);
      turn.withoutCost = turn.withoutCost.filter((request) => !requests.includes(request));
      if (turn.hasReported) isolated(() => { turn.callbacks.onLateCost?.(this.costOf(turn)); });
    };
  }

  private costOf({ costUsd, withoutCost, seen }: Turn): Pick<DriverTurnUsage, 'costUsd' | 'withoutCost'> {
    const all = [...withoutCost, ...seen.all()];
    return { ...(costUsd !== undefined ? { costUsd } : {}), ...(all.length > 0 ? { withoutCost: all } : {}) };
  }

  private tellRetry(turn: Turn, frame: Frame): void {
    isolated(() => {
      turn.callbacks.onRetry?.({
        attempt: count(frame['attempt']),
        maxAttempts: count(frame['max_retries']),
        delayMs: count(frame['retry_delay_ms']),
        reason: retryReason(frame),
      });
    });
  }

  /**
   * Ends a reply for which nothing comes back. Claude's first words normally take seconds. Behind a
   * gateway that never closes the connection there would be no end to it, and Claude Code alone gives
   * each of its attempts many minutes.
   */
  private watchSilence(turn: Turn, frame: Frame): void {
    if (turn.stopping || frame['parent_tool_use_id']) return;
    const subtype = frame['type'] === 'system' ? String(frame['subtype']) : '';
    const isRetry = subtype === 'api_retry';
    const isPromptTaken = frame['type'] === 'command_lifecycle' && frame['state'] === 'started' && frame['command_uuid'] === turn.promptUuid;
    const isAsking = isRetry || isPromptTaken || (subtype === 'status' && frame['status'] === 'requesting');
    // What runs in the background says nothing about the request, but a task that this reply starts does.
    const isElsewhere = subtype.startsWith('task_') && !(subtype === 'task_started' && (count(frame['spawn_depth']) ?? 1) <= 1);
    if (!isAsking && isElsewhere) return;
    clearTimeout(turn.silence);
    turn.silence = undefined;
    if (!isAsking) return;
    const failure = isRetry
      ? `Claude did not answer: ${retryReason(frame)}.`
      : `This reply was ended because no answer had come for ${SILENCE_MS / 60_000} minutes. The connection to Claude's API is stuck, or a gateway you use for it is. Send the message again, and check the gateway if you have one.`;
    // Before the next attempt Claude Code can wait long itself, and has said so.
    const pauseMs = isRetry ? count(frame['retry_delay_ms']) ?? 0 : 0;
    turn.silence = setTimeout(() => this.stopTurn(turn, new Error(failure)), Math.min(pauseMs + SILENCE_MS, 2 ** 31 - 1));
    unrefTimer(turn.silence);
  }

  /** What Claude Code itself has to say, such as another model that answers; true when there is no more to it. */
  private applyClaudeNotice(turn: Turn, frame: Frame): boolean {
    const { subtype, level } = frame;
    const paneId = subtype === 'ui_panes' ? text(frame['focus_requested_id']) : undefined;
    if (paneId !== undefined) {
      const mod = text(plainRecords(frame['panes']).find(({ id }) => id === paneId)?.['plugin']) ?? paneId;
      this.stopTurn(turn, new Error(`"${mod}", a mod of your Claude Code, opened a panel and waits for you to answer there. Such panels only exist in a terminal, so this reply was ended. Run this step with claude in a terminal, or switch the mod off and send the message again.`));
      return true;
    }
    if (subtype !== 'model_refusal_fallback' && !(subtype === 'informational' && level !== 'info')) return false;
    this.noteSwitchedModel(turn, frame);
    const said = text(frame['content'])?.trim();
    if (!said) return true;
    turn.notices.add(said);
    // Of a hook that runs at the end of each reply, only what makes Claude go on belongs in the conversation.
    const isPassive = level === 'notice' && said.startsWith('Stop says: ') && frame['prevent_continuation'] !== true;
    if (!isPassive) this.sayNotice(turn.callbacks, said);
    return true;
  }

  /** Claude Code left the picked model for another one: the next message is sent to that one too. */
  private noteSwitchedModel(turn: Turn, frame: Frame): void {
    const picked = turn.running?.setting.model;
    // `local`: only the request that was refused went to the other model.
    if (frame['scope'] === 'local' || picked === undefined) return;
    const restriction = asPlainRecord(frame['model_restriction']);
    const from = text(restriction ? restriction['requested_model'] : frame['original_model']);
    const to = text(restriction ? restriction['effective_model'] : frame['fallback_model']);
    if (!from || !to) return;
    const listed = (name: string): string => listedClaudeModel(this.accountModels, name);
    if (listed(from) === listed(to) || listed(from) !== listed(picked)) return;
    isolated(() => { turn.callbacks.onModelSwitched?.(listed(to)); });
  }

  private showTasks(turn: Turn, entries: unknown): void {
    isolated(() => { showTaskList(turn.callbacks, 'tasks', readTaskList(entries) ?? []); });
  }

  /** Notes the last message of the turn's reply. Claude cannot go back to one that is only thinking. */
  private noteReplyEnd(turn: Turn, frame: Frame): void {
    const { uuid } = frame;
    if (typeof uuid !== 'string' || frame['parent_tool_use_id']) return;
    const content = asPlainRecord(frame['message'])?.['content'];
    const kinds = Array.isArray(content) ? content.map((block) => asPlainRecord(block)?.['type']) : [];
    if (frame['type'] === 'user') {
      if (kinds.includes('tool_result')) turn.resumableId = uuid;
      return;
    }
    const isOnlyThinking = kinds.length > 0 && kinds.every((kind) => kind === 'thinking' || kind === 'redacted_thinking');
    if (!isOnlyThinking) turn.resumableId = uuid;
    turn.point.nativeId = turn.resumableId;
    this.resumeAt = undefined;
  }

  private applyFrame(turn: Turn, frame: Frame): void {
    if (turn.seen.note(frame)) this.report(turn);
    if (frame['type'] === 'user' || frame['type'] === 'assistant') this.noteReplyEnd(turn, frame);
    if (frame['type'] === 'stream_event') this.applyStreamEvent(turn, frame);
    else if (frame['type'] === 'user') this.applyToolResults(turn, frame);
    else if (frame['type'] === 'assistant') this.applyAssistantMessage(turn, frame);
  }

  private applyStreamEvent(turn: Turn, frame: Frame): void {
    const event = asPlainRecord(frame['event']);
    const kind = event?.['type'];
    if ((kind === 'message_start' || kind === 'message_stop') && !frame['parent_tool_use_id']) {
      const messageId = asPlainRecord(event?.['message'])?.['id'];
      turn.moves.isWriting(kind === 'message_start' && typeof messageId === 'string' ? messageId : undefined);
      turn.isWriting = kind === 'message_start';
      if (kind === 'message_start') turn.isAnswered = false;
      return;
    }
    if (kind === 'message_delta' && !frame['parent_tool_use_id']) {
      turn.isAnswered = asPlainRecord(event?.['delta'])?.['stop_reason'] === 'end_turn';
      return;
    }
    if (kind === 'content_block_start') {
      const block = asPlainRecord(event?.['content_block']);
      if (block?.['type'] !== 'tool_use') return;
      const callId = String(block['id'] ?? randomUUID());
      const name = String(block['name'] ?? 'tool');
      if (!turn.toolCallStarts.has(callId) && !isClaudeTaskTool(name)) this.showCall(turn, callId, name, undefined);
      return;
    }
    const delta = asPlainRecord(event?.['delta']);
    if (delta?.['type'] === 'text_delta' && typeof delta['text'] === 'string') {
      turn.sawStreamDelta = true;
      this.emitText(turn, delta['text']);
    } else if (delta?.['type'] === 'thinking_delta' && typeof delta['thinking'] === 'string') {
      const thought = delta['thinking'];
      isolated(() => { turn.callbacks.onThinkingDelta?.(thought); });
    }
  }

  private showCall(turn: Turn, callId: string, name: string, label: string | undefined): void {
    const startedAt = turn.toolCallStarts.get(callId) ?? Date.now();
    turn.toolCallStarts.set(callId, startedAt);
    isolated(() => {
      turn.callbacks.onToolCall({
        callId,
        toolName: name,
        label: label ?? `Claude running ${name}`,
        status: 'running',
        startedAt,
      });
    });
  }

  private applyToolResults(turn: Turn, frame: Frame): void {
    // A result can come while Claude still writes the message whose text is shown already.
    if (!turn.isWriting) turn.sawStreamDelta = false;
    const content = asPlainRecord(frame['message'])?.['content'];
    const blocks: readonly unknown[] = Array.isArray(content) ? content : [];
    for (const entry of blocks) {
      const block = asPlainRecord(entry);
      if (block?.['type'] !== 'tool_result' || typeof block['tool_use_id'] !== 'string') continue;
      const callId = block['tool_use_id'];
      const isError = block['is_error'] === true;
      const said = typeof block['content'] === 'string'
        ? block['content']
        : Array.isArray(block['content'])
          ? block['content'].map((part) => text(asPlainRecord(part)?.['text'])).filter(Boolean).join('\n') || undefined
          : undefined;
      turn.moves.ended(callId);
      // The structured result belongs to the whole message, so it only speaks for a call that came alone.
      const structured = blocks.length === 1 ? frame['tool_use_result'] : undefined;
      const taskCall = turn.taskCalls.get(callId);
      if (taskCall) {
        turn.taskCalls.delete(callId);
        this.tasks ??= storedClaudeTasks(this.setup.env, this.setup.session.cwd, this.sessionId);
        if (!isError && noteTaskCall(this.tasks, taskCall.name, taskCall.input, structured ?? said)) {
          this.showTasks(turn, [...this.tasks.values()]);
        }
        continue;
      }
      const mcpTool = turn.mcpCalls.get(callId);
      if (mcpTool !== undefined) {
        turn.mcpCalls.delete(callId);
        isolated(() => { turn.callbacks.onMcpCall?.(callId, { toolName: mcpTool, result: claudeMcpResult(block['content'], isError) }); });
      }
      const detail = said === undefined ? undefined : firstChars(said, 200);
      const output = claudeToolOutput(structured, said, this.setup.session.cwd);
      isolated(() => {
        turn.callbacks.onToolResult(callId, isError ? 'error' : 'done', detail, isError ? detail ?? 'Tool error' : undefined, output);
      });
    }
  }

  private applyAssistantMessage(turn: Turn, frame: Frame): void {
    const message = asPlainRecord(frame['message']);
    const isRoot = !frame['parent_tool_use_id'];
    if (isRoot) turn.speed = asPlainRecord(message?.['usage'])?.['speed'] ?? turn.speed;
    turn.lastAssistantError = [frame['error'], message?.['error']].find((error) => typeof error === 'string');
    let said = '';
    for (const entry of Array.isArray(message?.['content']) ? message['content'] : []) {
      const block = asPlainRecord(entry);
      if (block?.['type'] === 'text' && typeof block['text'] === 'string') said += block['text'];
      if (block?.['type'] !== 'tool_use') continue;
      const callId = String(block['id'] ?? randomUUID());
      const name = String(block['name'] ?? 'tool');
      const input = block['input'];
      if (isRoot) turn.moves.opened(callId, name, input, text(message?.['id']));
      if (isClaudeTaskTool(name)) {
        turn.taskCalls.set(callId, { name, input });
        // A helper's own list is not the conversation's.
        if (name === 'TodoWrite' && isRoot) this.showTasks(turn, asPlainRecord(input)?.['todos']);
        continue;
      }
      if (name.startsWith('mcp__')) {
        turn.mcpCalls.set(callId, name);
        isolated(() => { turn.callbacks.onMcpCall?.(callId, { toolName: name, arguments: input }); });
      }
      const label = claudeToolLabel(name, input, this.setup.session.cwd);
      // The stream only names a call as it starts; what it was asked to do comes with this message.
      if (label || !turn.toolCallStarts.has(callId)) this.showCall(turn, callId, name, label);
    }
    if (!said) return;
    if (!turn.sawStreamDelta) this.emitText(turn, said);
    turn.sawStreamDelta = false;
  }

  // --- The end of a turn -------------------------------------------------------------------------

  private usageOf(turn: Turn): TokenCounts {
    const { heldUsage: held } = turn;
    const cached = turn.cacheReadTokens === undefined && held?.cacheReadTokens === undefined
      ? undefined
      : (held?.cacheReadTokens ?? 0) + (turn.cacheReadTokens ?? 0);
    return {
      inputTokens: (held?.inputTokens ?? 0) + turn.inputTokens,
      outputTokens: (held?.outputTokens ?? 0) + turn.outputTokens,
      ...(cached !== undefined ? { cacheReadTokens: cached } : {}),
    };
  }

  /** Says what the turn has used so far, so that it is known however the turn ends. */
  private report(turn: Turn): DriverTurnUsage {
    const usage: DriverTurnUsage = { ...turn.seen.addedTo(this.usageOf(turn)), ...this.costOf(turn) };
    isolated(() => { turn.callbacks.onUsage?.(usage); });
    turn.hasReported = true;
    return usage;
  }

  /** Counts what a program has used that ended without a result to say it. */
  private countUnfinished(turn: Turn): void {
    if (turn.seen.all().length === 0) return;
    turn.heldUsage = turn.seen.addedTo(turn.heldUsage ?? { inputTokens: 0, outputTokens: 0 });
    turn.withoutCost = [...turn.withoutCost, ...turn.seen.take()];
    this.report(turn);
  }

  /** Keeps the turn open for the answer still to come, and what this result used. */
  private holdResult(turn: Turn): void {
    turn.heldUsage = this.usageOf(turn);
    turn.inputTokens = 0;
    turn.outputTokens = 0;
    turn.cacheReadTokens = undefined;
    turn.sawStreamDelta = false;
    turn.segmentHasText = false;
    turn.separatorDue = true;
  }

  /** The stored conversation is gone: start a new one from the history and ask again, in the same turn. */
  private restartWithoutResume(turn: Turn): void {
    this.claudeSessionId = undefined;
    this.resumeAt = undefined;
    this.known = undefined;
    this.isBehind = false;
    this.turnPoints = [];
    this.tasks = undefined;
    this.lostWork = [];
    this.setup.stoppedWork.delete(this.sessionId);
    this.stoppedOnFailure = false;
    this.budget = new ClaudeAttachmentBudget();
    this.lastTotalCostUsd = 0;
    isolated(() => { turn.callbacks.onStartedAnew?.(); });
    this.handoffPrefix = formatHandoffPrefix({ history: this.history, historyTokens: this.historyTokens });
    if (this.running) this.recycle(this.running);
    turn.running = null;
    turn.promptWritten = false;
    turn.promptUuid = randomUUID();
    turn.resumableId = turn.promptUuid;
    turn.promptSeen = false;
    turn.heldFrames = [];
    this.sendPrompt(turn);
  }

  /** Says once why a reply ran at the normal speed although the user chose the fast one. */
  private sayNormalSpeed(turn: Turn, frame: Frame, speed: unknown): void {
    if (!turn.running?.setting.fastMode || this.hasSaidNormalSpeed || (speed ?? turn.speed) !== 'standard') return;
    // Claude Code is still asking whether it may.
    if (frame['fast_mode_disabled_reason'] === 'pending') return;
    this.hasSaidNormalSpeed = true;
    this.sayNotice(turn.callbacks, `This reply ran at the normal speed although you chose Fast mode: ${normalSpeedReason(frame)}.`);
  }

  private handleResult(turn: Turn, frame: Frame, cost: ReplyCost, repeatsItsIds: boolean): void {
    const errors: readonly unknown[] = Array.isArray(frame['errors']) ? frame['errors'] : [];
    const isGone = [...errors, frame['result']].some((error) =>
      typeof error === 'string' && (error.startsWith(NO_CONVERSATION) || error.startsWith(NO_MESSAGE)));
    const { stopping } = turn;
    if (!stopping && !turn.isOwn && turn.running?.isResumed && frame['is_error'] === true && isGone) {
      this.restartWithoutResume(turn);
      return;
    }
    const usage = asPlainRecord(frame['usage']);
    turn.inputTokens = count(usage?.['input_tokens']) ?? turn.inputTokens;
    turn.outputTokens = count(usage?.['output_tokens']) ?? turn.outputTokens;
    turn.cacheReadTokens = count(usage?.['cache_read_input_tokens']) ?? turn.cacheReadTokens;
    this.addCost(turn, cost, turn.seen.take(frame));
    // A steer that cuts the reply off ends Claude's turn, not this one.
    const isCutOff = frame['terminal_reason'] === 'aborted_streaming' || frame['terminal_reason'] === 'aborted_tools';
    if (!stopping && isCutOff && turn.pendingSteers.size > 0) {
      this.holdResult(turn);
      return;
    }
    const isTypedLimit = frame['api_error_status'] === 429 || frame['error'] === 'rate_limit' || turn.lastAssistantError === 'rate_limit';
    const isFailed = frame['is_error'] === true || isTypedLimit;
    const said = frame['result'];
    if (!isFailed && typeof said === 'string' && !turn.segmentHasText && !turn.notices.has(said.trim())) this.emitText(turn, said);
    // A steer that came too late for this reply gets one of its own, marked with the steer's id.
    if (!stopping && !isFailed && repeatsItsIds && turn.pendingSteers.size > 0) {
      this.holdResult(turn);
      return;
    }
    if (turn.hasMoreKept) {
      if (isFailed) this.sayNotice(turn.callbacks, sanitizeDriverErrorText(text(said) ?? 'Claude turn error'));
      this.holdResult(turn);
      return;
    }
    // A turn that ends in an error cost money too.
    const turnUsage = this.report(turn);
    if (!isFailed && !stopping) this.sayNormalSpeed(turn, frame, usage?.['speed']);
    if (stopping) {
      stopping.usage = turnUsage;
      if (!isFailed && !isCutOff && frame['subtype'] === 'success') turn.isAnswered = true;
      void this.closeStopped(turn, true);
      return;
    }
    if (!isFailed) {
      this.settle(turn, { content: turn.output, cancelled: false, usage: turnUsage });
      return;
    }
    const reported = errors.length > 0 ? errors.map(String).join('; ') : text(said) ?? (isTypedLimit ? 'rate_limit' : 'Claude turn error');
    const reason = sanitizeDriverErrorText(reported);
    const isLimit = isTypedLimit || isRateLimitOrQuotaError(reported);
    // Claude's own words can name the limit and the time already.
    const limit = /\breset/iu.test(reason)
      ? undefined
      : usedUpLimit([...this.reachedLimits].map(([label, resetsAt]) => ({ label, usedPct: 100, resetsAt })));
    this.settle(turn, new Error(isLimit ? `Claude rate/quota limit reached: ${limitReachedText(reason, limit)}` : reason));
  }

  private settle(turn: Turn, result: DriverTurnResult | Error): void {
    if (this.turn !== turn) return;
    this.countUnfinished(turn);
    this.turn = null;
    clearTimeout(turn.silence);
    clearTimeout(turn.beginTimer);
    clearTimeout(turn.stopping?.timer);
    turn.signal.removeEventListener('abort', turn.onAbort);
    // A stopped reply's message was still read, and is part of what a new conversation is told.
    if (turn.running?.heard) {
      this.history.push({ role: 'user', content: [turn.prompt, ...turn.readSteers].join('\n\n') });
      if (!(result instanceof Error) && result.content) this.history.push({ role: 'assistant', content: result.content });
    }
    // A steer still unread would be answered during the next prompt: that program ends first.
    if (turn.pendingSteers.size > 0 && turn.running && this.running === turn.running && !this.closed) this.recycle(turn.running);
    turn.settle(result);
  }

  // --- What GoodVibes asks of the session --------------------------------------------------------

  async sendTurn(prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> {
    // Never a second program on the conversation before the first has ended.
    if (this.ending) await doneOrAborted(this.ending, signal);
    if (this.closed) throw new Error(programClosed('Claude Code'));
    if (this.turn) throw new Error(programBusy('Claude Code'));
    if (signal.aborted) return { content: '', cancelled: true };
    if (callbacks.title !== undefined) this.title = callbacks.title;
    if (this.running) this.sayModeWarning(callbacks);
    return this.openTurn(prompt, callbacks, signal, undefined, (turn) => this.sendPrompt(turn));
  }

  async showOwnTurn(callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> {
    if (this.turn) throw new Error(programBusy('Claude Code'));
    const own = this.ownReply;
    if (!own || signal.aborted) return { content: '', cancelled: signal.aborted };
    const said = ownTurnText({ isHeld: true, causes: own.causes }, 'Claude Code');
    return this.openTurn(`[The user did not write this. ${said}]`, callbacks, signal, own.program, (turn) => this.showKept(turn, own));
  }

  /** Shows what has been kept of the reply; the rest comes as Claude writes it. */
  private showKept(turn: Turn, own: OwnReply<Running>): void {
    this.ownReply = undefined;
    const before = this.turnPoints.at(-1)?.nativeId;
    this.turnPoints = [...this.turnPoints, turn.point];
    isolated(() => { turn.callbacks.onPromptSent?.(); });
    const last = own.kept.findLastIndex(({ frame }) => isPartOfReply(frame));
    for (const [index, received] of own.kept.entries()) {
      turn.hasMoreKept = index < last;
      this.apply(turn, own.program, received);
      if (this.turn !== turn) break;
    }
    // Going back to before a later turn must not take this one's end for the end of that turn.
    if (own.isOlderThanLastTurn && before) turn.point.nativeId = before;
    if (this.turn !== turn) return;
    if (turn.hasBegun && !own.program.isInOwnReply) {
      // Claude went over to a message of the user without an end of its own reply.
      this.settle(turn, { content: turn.output, cancelled: false });
    } else if (this.running !== own.program) {
      this.settle(turn, turn.hasBegun ? new Error(programEnded('Claude Code', own.program.stderr.tail())) : { content: '', cancelled: false });
    } else if (!turn.hasBegun) {
      turn.beginTimer = setTimeout(() => this.settle(turn, { content: '', cancelled: false }), BEGIN_WAIT_MS);
      unrefTimer(turn.beginTimer);
    }
  }

  private openTurn(
    prompt: string,
    callbacks: DriverTurnCallbacks,
    signal: AbortSignal,
    /** The program that does the turn already, of itself. */
    alreadyIn: Running | undefined,
    begin: (turn: Turn) => void,
  ): Promise<DriverTurnResult> {
    this.lastCallbacks = callbacks;
    return new Promise<DriverTurnResult>((resolve, reject) => {
      const promptUuid = randomUUID();
      const over = Promise.withResolvers<void>();
      const isOwn = alreadyIn !== undefined;
      const turn: Turn = {
        callbacks,
        signal,
        isOwn,
        hasBegun: !isOwn,
        hasMoreKept: false,
        beginTimer: undefined,
        stopped: new AbortController(),
        stopping: undefined,
        over: over.promise,
        running: alreadyIn ?? null,
        promptWritten: isOwn,
        output: '',
        isWriting: false,
        sawStreamDelta: false,
        withoutCost: [],
        seen: new SeenRequests(),
        hasReported: false,
        inputTokens: 0,
        outputTokens: 0,
        prompt,
        promptUuid,
        promptSeen: isOwn,
        heldFrames: [],
        steerUuids: new Set(),
        pendingSteers: new Map(),
        readSteers: [],
        resentSteers: new Set(),
        heldUsage: undefined,
        separatorDue: false,
        segmentHasText: false,
        isAnswered: false,
        toolCallStarts: new Map(),
        taskCalls: new Map(),
        mcpCalls: new Map(),
        moves: new SteerMoves(
          (callId) => turn.running?.claude?.query.backgroundTasks(callId) ?? Promise.resolve(false),
          () => {
            if (!this.goesOn(turn) || turn.running !== this.running || turn.pendingSteers.size === 0) return 'none';
            return [...turn.pendingSteers.values()].some((steer) => steer.isTyped) ? 'typed' : 'untyped';
          },
        ),
        notices: new Set(),
        silence: undefined,
        point: { messageId: callbacks.userMessageId ?? promptUuid, nativeId: '' },
        resumableId: promptUuid,
        onAbort: () => this.stopTurn(turn),
        settle: (result) => {
          if (result instanceof Error) reject(result);
          else resolve(result);
          over.resolve();
        },
      };
      this.turn = turn;
      signal.addEventListener('abort', turn.onAbort, { once: true });
      begin(turn);
      this.turnOpened.resolve();
      this.turnOpened = Promise.withResolvers();
    });
  }

  /**
   * Stops the reply; with a failure, because it cannot go on. Claude gets the time to end it, and then
   * the program is closed. One Stop can arrive here twice, over the turn's signal and over `interrupt`.
   */
  private stopTurn(turn: Turn, failure?: Error): void {
    if (this.turn !== turn || turn.stopping) return;
    const stopping: Stopping = { failure, timer: undefined, usage: undefined, hasSaidEnd: false };
    turn.stopping = stopping;
    clearTimeout(turn.silence);
    turn.stopped.abort();
    const { running } = turn;
    const isWaiting = turn.isOwn && !turn.hasBegun;
    if (!running || isWaiting || (running.isReady && running.heard && !turn.promptWritten)) {
      if (running && isWaiting) running.skipsOwnReplyUntil = Date.now() + BEGIN_WAIT_MS;
      // Claude has nothing of this turn. What it does of its own goes on.
      queueMicrotask(() => this.settle(turn, this.stoppedResult(turn, stopping)));
      return;
    }
    running.isStoppedByUser = failure === undefined;
    if (!running.isReady || !running.heard) {
      // Still starting: there is nothing to interrupt and it has read nothing.
      this.awaitingRead = null;
      this.turnPoints = this.turnPoints.filter((point) => point !== turn.point);
      void this.closeStopped(turn);
      return;
    }
    this.stoppedOnFailure = failure !== undefined;
    stopping.timer = setTimeout(() => { void this.closeStopped(turn); }, STOP_WAIT_MS);
    unrefTimer(stopping.timer);
    // Without anything to interrupt no end of a reply follows either.
    running.claude?.query.interrupt().catch(() => this.closeStopped(turn));
  }

  private stoppedResult(turn: Turn, { failure, usage }: Stopping): DriverTurnResult | Error {
    const isComplete = turn.isAnswered && turn.pendingSteers.size === 0;
    return failure ?? { content: turn.output, cancelled: true, ...(isComplete ? { isComplete } : {}), ...(usage ? { usage } : {}) };
  }

  /**
   * Ends a stopped turn once its program is gone. The program stays when Claude has ended the reply and earlier ones have left
   * something running in it.
   */
  private async closeStopped(turn: Turn, hasReplyEnded = false): Promise<void> {
    const { stopping, running } = turn;
    if (!stopping) return;
    clearTimeout(stopping.timer);
    const earlier = running?.work.list.filter(({ id }) => running.workBefore.has(id)) ?? [];
    if (running && hasReplyEnded && earlier.length > 0 && await this.endStarted(turn, running)) {
      running.isStoppedByUser = false;
      this.settle(turn, this.stoppedResult(turn, stopping));
      return;
    }
    if (running && earlier.length > 0 && !stopping.hasSaidEnd) {
      stopping.hasSaidEnd = true;
      this.sayNotice(
        turn.callbacks,
        `Claude Code had to be ended, and with it what earlier replies had left running: ${nameProgramWork(running.work.names(earlier))}.`,
      );
    }
    if (running && this.running === running) {
      // A message it has not read yet would be answered after all.
      if (turn.pendingSteers.size > 0) this.recycle(running);
      else this.letGo(running);
    }
    while (this.ending) await this.ending;
    this.settle(turn, this.stoppedResult(turn, stopping));
  }

  /** Ends what the stopped reply has started in the background. False when that ends only with the program. */
  private async endStarted(turn: Turn, running: Running): Promise<boolean> {
    const { claude, work, workBefore } = running;
    // A message it has not read yet would be answered after all.
    if (!claude || this.running !== running || turn.pendingSteers.size > 0) return false;
    const started = work.list.filter(({ id }) => !workBefore.has(id));
    if (started.length === 0) return true;
    if (!started.every(({ id }) => work.isTask(id))) return false;
    work.noteStopped(started.map(({ id }) => id));
    this.stoppedStarts = [...this.stoppedStarts, ...started];
    let isDone = false;
    // Claude Code refuses to stop one that has just come to its end.
    const end = ({ id }: DriverBackgroundWork): Promise<void> => claude.query.stopTask(id).catch((err: unknown) => {
      if (!work.hasEnded(id)) throw err;
    });
    const ends = Promise.all(started.map(end)).then(() => { isDone = true; });
    await answeredWithin(STOP_WAIT_MS, ends);
    return isDone && this.running === running;
  }

  /** The reply that can take a message in, and its program. `of`: only that one. */
  private replyToSteer(of?: Turn): { readonly turn: Turn; readonly running: Running } {
    if (this.closed) throw new Error(programClosed('Claude Code'));
    const { turn, running } = this;
    if ((of ?? turn)?.stopping) throw new SteerNotSentError();
    if (!turn || (of && of !== turn) || !turn.promptWritten || !running || turn.running !== running) {
      throw new SteerNotPossibleError(`Cannot steer Claude Code session "${this.sessionId}": no active turn in flight`);
    }
    // Without repeated ids an answer could be lost, so the caller stops the turn and sends this next.
    if (!running.repeatsIds) {
      throw new SteerNotPossibleError(`Cannot steer Claude Code session "${this.sessionId}": Claude Code has not said which message it is answering`);
    }
    return { turn, running };
  }

  async steer(
    prompt: string,
    attachments?: readonly AttachmentRecord[],
    isTyped = false,
    _options?: readonly OptionValue[],
    message?: SteeredMessage,
  ): Promise<void> {
    const asked = this.replyToSteer();
    const pdfPages = attachments?.length ? await this.pdfPagesOf(asked.turn, attachments) : undefined;
    const { turn, running } = pdfPages ? this.replyToSteer(asked.turn) : asked;
    const sent: ClaudePrompt = { text: prompt, attachments, pdfPages };
    const uuid = randomUUID();
    turn.steerUuids.add(uuid);
    turn.pendingSteers.set(uuid, { messageId: message?.messageId ?? '', ...sent, isTyped, size: this.write(running, sent, uuid, true) });
    // Should GoodVibes end now, the message is still known as its own.
    isolated(() => { this.setup.session.onConversationNamed?.(); });
    turn.moves.move();
  }

  async setModel(model: string, chosen: DriverChoice = this.chosen): Promise<void> {
    assertDriverModelCompatible('claude-code', model);
    await this.change(model, chosen);
  }

  async setOptions(chosen: DriverChoice): Promise<void> {
    await this.change(this.model, chosen);
  }

  private async change(model: string | undefined, chosen: DriverChoice): Promise<void> {
    if (this.closed) throw new Error(programClosed('Claude Code'));
    const next = claudeSetting(model, chosen);
    const before = { model: this.model, chosen: this.chosen };
    this.model = model;
    this.chosen = chosen;
    const { running } = this;
    if (!running || isDeepStrictEqual(next, running.setting)) return;
    if (next.fastMode !== running.setting.fastMode) this.hasSaidNormalSpeed = false;
    try {
      await this.switchOver(running, (claude) => this.tell(running, claude, next));
    } catch (err) {
      this.model = before.model;
      this.chosen = before.chosen;
      throw err;
    }
  }

  /** Tells the running program what is set now; rejects when only a new one can take it. */
  private async tell(running: Running, claude: ClaudeQuery, next: ClaudeSetting): Promise<void> {
    const { setting: now } = running;
    if (next.thinks !== now.thinks || (next.effort === undefined && now.effort !== undefined)) throw new Error('Claude Code has to start again');
    if (next.model !== now.model) {
      const { env, session } = this.setup;
      const variable = SHORT_NAME_VARIABLES[next.model?.replace(LARGE_CONTEXT, '') ?? ''];
      if (variable && { ...env, ...claudeSettingsVariables(env, session.cwd) }[variable]) throw new Error('Claude Code has to start again');
      // After an update, another model runs on the new program, which may be the only one that has it.
      const startedAs = await running.identity;
      const isUpdated = startedAs !== undefined && await this.identity().then((file) => file !== undefined && file !== startedAs);
      if (isUpdated && running.startedWith !== next.model && !this.hasWork(running)) throw new Error('Claude Code was updated');
      await claude.query.setModel(next.model);
    }
    // Another model starts at its own thinking level, and a level sent alone turns Ultracode off.
    await claude.query.applyFlagSettings({
      effortLevel: next.effort ?? null,
      fastMode: next.fastMode,
      ultracode: next.ultracode ?? null,
    });
    running.setting = next;
  }

  /** Changes the running program; one that cannot be changed is replaced, unless it works on something of its own. */
  private async switchOver(running: Running, change: (claude: ClaudeQuery) => Promise<void>): Promise<void> {
    let isDone = false;
    let answers = false;
    if (running.isReady && running.claude) {
      answers = await answeredWithin(SWITCH_TIMEOUT_MS, change(running.claude).then(() => { isDone = true; }));
    }
    if (isDone || this.running !== running) return;
    const isBusy = await this.hasUnfinishedWork(running);
    if (this.running !== running) return;
    if (isBusy) {
      throw new Error('Claude Code has to start again for this change of the model or its options, and that would end what it still does or has planned in the background. Wait until that is done or press Stop, and then send the message again. You can also go back to the model and options you had.');
    }
    const ended = nameProgramWork(running.work.names(running.work.list));
    if (ended) this.unsaidEnd = `Claude Code had to start again, and that ended what it had left running: ${ended}.`;
    if (answers) this.letGo(running);
    else this.recycle(running);
  }

  async setTitle(title: string): Promise<void> {
    this.title = title;
    // One that is still starting gets it with the prompt it starts for.
    if (this.running?.isReady) this.applyTitle(this.running);
  }

  signInToServer(name: string, remote: boolean): SignInRun | undefined {
    const { running } = this;
    return running?.isReady && running.claude
      ? claudeServerSignIn({ query: running.claude.query, name, remote, over: running.abort.signal })
      : undefined;
  }

  async reconnectServer(name: string): Promise<void> {
    if (this.running?.isReady) await this.running.claude?.query.reconnectMcpServer(name);
  }

  async interrupt({ isForced = false }: { readonly isForced?: boolean | undefined } = {}): Promise<void> {
    const { turn, running } = this;
    if (turn) {
      this.stopTurn(turn);
      if (isForced && turn.promptWritten) void this.closeStopped(turn);
    } else if (running && this.hasWork(running)) {
      running.isStoppedByUser = true;
      this.recycle(running);
      this.tellWork();
    }
    if (isForced) this.killEnding();
    if (turn) await turn.over;
    else while (this.ending) await this.ending;
  }

  async rollback(_turns: number, firstRemovedUserMessageId?: string): Promise<boolean> {
    if (this.closed || this.turn || !this.claudeSessionId) return false;
    const index = this.turnPoints.findIndex((point) => point.messageId === firstRemovedUserMessageId);
    const headId = this.turnPoints[index - 1]?.nativeId;
    const isStart = index === 0 && !this.hasForgottenTurns;
    if (!headId && !isStart) return false;
    // Claude goes back only as it opens the conversation, so the next message starts it again there.
    if (this.ownReply) this.dropOwnReply(this.ownReply);
    if (this.running) this.letGo(this.running);
    if (this.ending) await this.ending;
    const { env, session } = this.setup;
    await undoRemovedNotes({ env, cwd: session.cwd, sessionId: this.claudeSessionId, headId: this.resumeAt, cursorId: headId ?? null })
      // The conversation is what the user wants back; its notes are kept when that fails.
      .catch(() => {});
    if (!headId) return false;
    // What was started in the turns taken back is no longer part of the conversation.
    this.lostWork = [];
    this.setup.stoppedWork.delete(this.sessionId);
    this.stoppedOnFailure = false;
    // Before the first turn the history is already that of the rewound transcript.
    let removed = this.lastCallbacks ? this.turnPoints.slice(index).filter(({ isAdded }) => !isAdded).length : 0;
    while (removed > 0 && this.history.length > 0) {
      if (this.history.pop()?.role === 'user') removed -= 1;
    }
    this.turnPoints = this.turnPoints.slice(0, index);
    this.resumeAt = headId;
    this.isBehind = false;
    this.noteKnown(headId);
    return true;
  }

  stop(): Promise<void> {
    this.closing ??= (async () => {
      if (this.ownReply) this.dropOwnReply(this.ownReply);
      this.closed = true;
      this.sessionAbort.abort();
      const { turn, running } = this;
      if (turn) {
        this.settle(turn, turn.stopping
          ? this.stoppedResult(turn, turn.stopping)
          : new Error(programClosed('Claude Code')));
      }
      this.running = null;
      if (running && turn?.running === running) void this.end(running);
      else if (running) this.letGo(running);
      while (this.ending) await this.ending;
    })();
    return this.closing;
  }
}
