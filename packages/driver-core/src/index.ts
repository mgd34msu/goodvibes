import { resolve } from 'node:path';
import type { ApprovalAnswer, ApprovalDetailKind, ApprovalQuestion, ApprovalScope, AttachmentRecord, AutonomyLevel, Cost, DescribeCall, DriverId, DriverStatusRecord, LookAhead, OptionValue, PermissionMode, ProgramModel, RiskClass, SignInAnswer, SignInMethod, SignInState, SignInStep, ToolActivitySummary, ToolOutput } from '@goodvibes/contracts';
import { fileSizeText, firstChars, HISTORY_AS_TEXT, lastChars, PROGRAM_NAMES } from '@goodvibes/contracts';
import type { TurnInputParty } from '@goodvibes/policy';
import { IncomingMessage, type RoomFor, type TooLargeMessage } from '@goodvibes/sandbox';
import type { AddedMessages, AddedMessagesQuestion, AddedTurn, KnownPosition } from './external-messages.ts';
import type { DriverBackgroundWork } from './background-work.ts';
import type { DriverCommand } from './commands.ts';
import type { DriverMcpServerSpec } from './env.ts';
import type { DriverChoice } from './model-choice.ts';
import type { DriverOwnTurn, DriverTypedMessage } from './unprompted-turns.ts';
import { isListedModel, type DriverModelList } from './program-models.ts';
import type { ProgramInstaller } from './program-setup.ts';
import type { ProgramAccount } from './provider-service.ts';
import type { DriverShellCommand } from './shell-commands.ts';
import type { SignInRun } from './sign-in-flow.ts';
import type { StoredConversations } from './stored-conversations.ts';
export { ProgramChecks, programIdentity, versionIn, type ProgramCheck } from './program-version-check.ts';
export {
  ProgramSetups,
  SERVICE_ENDS,
  type FetchOptions,
  type FoundProgram,
  type ProgramInstaller,
  type ProgramSetupHost,
  type UpdateWay,
} from './program-setup.ts';
export {
  accountEnv,
  AccountUnavailableError,
  expandHome,
  withAccount,
  type AccountDriverOptions,
  type AccountStart,
} from './program-accounts.ts';
export { runCommand, type CommandOptions, type CommandResult, type CommandRunner } from './run-command.ts';
export { saveJsonFile } from './json-file.ts';
export {
  isListedModel,
  mergeSessionList,
  noteListedModels,
  ProgramSignInNeededError,
  readStoredModels,
  readStoredOptions,
  type DriverModelList,
} from './program-models.ts';
export { COMPACT_COMMAND, isCompactCommand, programCommand, type DriverCommand } from './commands.ts';
export { displayPath } from './tool-display.ts';
export { plannedChange, textOfFile, withPlainLineEnds, type PlannedEdit } from './planned-change.ts';
export { usableChoice, type DriverChoice, type UsableChoice } from './model-choice.ts';
export { chosenValue, findOption, offeredEffort, thinkingLevels, thinkingOption, type ModelOption, type OptionValue } from '@goodvibes/contracts';
export { limitReachedText, limitResetText, usedUpLimit } from './limit-reset-text.ts';
export { AskedProgram, ProgramRefusalError } from './json-rpc-program.ts';
export { describeTaskList, readTaskList, showTaskList } from './task-list.ts';
export {
  CannotListConversationsError,
  ProgramNotInstalledError,
  readDataUrl,
  storedAttachment,
  storedFile,
  StoredMessages,
  titleByRequest,
  type SentFile,
  type StoredConversation,
  type StoredConversationPage,
  type StoredConversations,
  type StoredMessage,
} from './stored-conversations.ts';
export {
  idsOfTurns,
  isSamePlace,
  KnownTurns,
  withAdded,
  type AddedMessages,
  type AddedMessagesQuestion,
  type AddedTurn,
  type KnownPosition,
} from './external-messages.ts';
export { firstStart, type FirstStart } from './shared-start.ts';
export { folderOfDay, GrowingRecord, hasNewTurn, newestIn, timeOfId, writtenAt } from './record-file.ts';
export { attachedImages, attachedText, whoAttached, withAttachmentPaths, type AttachedImage } from './attachments.ts';
export {
  backgroundWorkLabel,
  bringsResult,
  END_UNTOLD,
  endedWithProgram,
  LEFT_RUNNING,
  lostWorkNote,
  STOPPED_ON_FAILURE_NOTE,
  stoppedWorkNote,
  WENT_ON,
  type DriverBackgroundWork,
  type DriverCallOutcome,
} from './background-work.ts';
export { type DriverOwnTurn, type DriverOwnTurnContent, type DriverTypedMessage } from './unprompted-turns.ts';
export { SILENCE_LIMIT_MS, watchReply, type WatchedReply } from './reply-liveness.ts';
export { folderAfter, ShellCommands, type DriverShellCommand, type RanCommand } from './shell-commands.ts';
export { answerValues, askQuestions, questionRequest } from './questions.ts';
export { formAsQuestions, unshownQuestionNote, type ElicitationForm } from './elicitation-form.ts';
export {
  canShowMcpPrompt,
  mcpPromptAnswer,
  mcpPromptAppName,
  mcpPromptRequest,
  offersSessionAnswer,
  unshownPromptNote,
  type McpPrompt,
  type McpPromptChoice,
  type McpPromptReply,
} from './mcp-prompts.ts';
export {
  collectCandidateCwds,
  isPathWithinAnyBindRoot,
  partitionWorkspaceBinds,
} from './read-only-guard.ts';

export {
  ACP_STARTED_FOR_ENV,
  buildAcpHarnessEnv,
  buildClaudeHarnessEnv,
  buildCodexHarnessEnv,
  buildConciseHarnessAppendPrompt,
  buildMuseHarnessEnv,
  buildNonOwnerPartyEnv,
  buildOpenCodeHarnessEnv,
  buildProgramEnv,
  DELETE_BY_FULL_PATH,
  FORBIDDEN_MCP_ENV_KEYS_UPPER,
  FORBIDDEN_MCP_RECORD_KEYS,
  isForbiddenMcpEnvName,
  isNonOwnerTurn,
  isRateLimitOrQuotaError,
  NESTED_HOST_SESSION_ENV_KEYS,
  readOnlyFoldersNote,
  resolveEffectiveTurnInputParty,
  resolvePathPreservingSymlinksBeforeDotDot,
  resolveHarnessSandboxBinds,
  codexHomeDir,
  openCodeDirs,
  resolveIsolatedHarnessProfileDir,
  resolveSafeProbeCwd,
  sanitizeMcpServers,
  type DriverMcpServerSpec,
} from './env.ts';
export { containedTmpFolder, remainsEnded, spawnExternalProgram, type ExternalProgramOptions } from './spawn-program.ts';
export { stopLeftoverPrograms } from './program-ledger.ts';
export { endWholeProgram, markForProgram, PROGRAM_STOP_GRACE_MS, type NotEnded } from './orphan-process-cleanup.ts';
export { AFTER_A_CRASH, endRestOfUnit, freeEndedUnit, programsInEndingUnit } from './systemd-unit-cleanup.ts';
export { hasServerRunning, noteMessage, withoutServers, workForSession } from './session-programs.ts';
export {
  discoverAcpPresets,
  discoverHostedHarnesses,
  getKnownBinarySearchDirs,
  harnessSearchPath,
  KNOWN_ACP_CANDIDATES,
  programToStart,
  resolveHarnessBinary,
  type DiscoveredAcpPreset,
  type DiscoveredHarness,
  type KnownAcpCandidate,
} from './discovery.ts';
export {
  detectUnverifiableCommand,
  extractHarnessApprovalTargets,
  hasHarnessWritePayload,
  hasRawInputCommandPayload,
  normalizeHarnessRawInputForPolicy,
  parsePatchTargetPaths,
  resolveEffectiveHarnessRiskClass,
  type HarnessApprovalKind,
  type HarnessApprovalTargets,
} from './approval-router.ts';
export {
  HARNESS_USAGE_CACHE_TTL_MS,
  HarnessProviderService,
  type ProgramAccount,
} from './provider-service.ts';
export { ProgramSignIns, type SignInRequest, type SignInSource } from './program-sign-ins.ts';
export { SharedQuestion, SharedQuestions } from './shared-question.ts';
export { orAborted, SignInFlows, type SignInRun, type SignInStage } from './sign-in-flow.ts';
export { checkedReturnAddress, deliverReturn, signInReturnOf, type SignInReturn } from './sign-in-return.ts';
export { askLocalPort, type LocalRequest } from './local-port.ts';

export interface DriverApprovalRequest {
  readonly callId: string;
  readonly toolName: string;
  readonly riskClass: RiskClass;
  readonly summary: string;
  readonly command?: string | undefined;
  readonly targetPaths?: readonly string[] | undefined;
  readonly placesThere?: ReadonlyMap<string, string> | undefined;
  readonly temporaryFolders?: ((isSandboxed: boolean) => Readonly<Record<string, string>> | undefined) | undefined;
  readonly lookAhead?: LookAhead | undefined;
  readonly kind?: 'command' | 'file-change' | 'permissions' | 'tool' | undefined;
  readonly acpKind?: string | undefined;
  readonly rawInput?: Readonly<Record<string, unknown>> | undefined;
  /** For the input that a hook has made of `rawInput`. */
  readonly describe?: DescribeCall | undefined;
  /** Set when the program runs `updatedInput` of the answer in place of the call it asks about. Most take only whether they may make that one. */
  readonly takesChange?: true | undefined;
  /** The tool is one of a plugin, so what its input means is up to that. */
  readonly ownsItsInput?: boolean | undefined;
  readonly unverifiableReason?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  /** What an external program's card shows, and which answers it takes. */
  readonly detail?: string | undefined;
  readonly detailKind?: ApprovalDetailKind | undefined;
  /** What the call changes in files, when the program says it. */
  readonly change?: ToolOutput | undefined;
  readonly folder?: string | undefined;
  readonly reason?: string | undefined;
  readonly askedBy?: string | undefined;
  /** Absent means only once. */
  readonly scopes?: readonly ApprovalScope[] | undefined;
  readonly questions?: readonly ApprovalQuestion[] | undefined;
  readonly outlivesTurn?: boolean | undefined;
}

export interface DriverApprovalOutcome {
  readonly answers?: readonly ApprovalAnswer[] | undefined;
  readonly approved: boolean;
  readonly scope?: 'once' | 'session' | 'workspace' | 'always' | undefined;
  readonly reason?: string | undefined;
  /** The user said no; it is missing when something else refused. */
  readonly deniedByUser?: true | undefined;
  /** What the user said with it. */
  readonly deniedWhy?: string | undefined;
  /** The call itself can't work, so nobody was asked; `reason` says why. */
  readonly cannotWork?: true | undefined;
  /** The user approved exactly this call; it is missing when something else let it run. */
  readonly confirmedByUser?: true | undefined;
  readonly updatedInput?: Readonly<Record<string, unknown>> | undefined;
  readonly additionalContext?: string | undefined;
  readonly isolateNetwork?: boolean | undefined;
}

/** What the row of a call says that the user denied. */
export const deniedByYou = (why: string | undefined): string => (why ? `You denied this: ${why}` : 'You denied this.');

/** What the agent reads of it. */
export const deniedByUser = (what: string, why: string | undefined): string => `The user denied ${what}${why ? `, and says: ${why}` : '.'}`;

/** What one request to a model used. */
export interface RequestTokens {
  readonly model: string;
  /** Without the cache. */
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  /** The part of `cacheWriteTokens` that is kept for an hour instead of five minutes. */
  readonly cacheWriteLongTokens: number;
  readonly isFast?: boolean | undefined;
}

export interface DriverTurnUsage extends Cost {
  /** Contains what was read from the cache and written to it, except in what Claude Code reports. */
  readonly inputTokens: number;
  /** Contains `thinkingTokens`. */
  readonly outputTokens: number;
  readonly cacheReadTokens?: number | undefined;
  readonly cacheWriteTokens?: number | undefined;
  readonly thinkingTokens?: number | undefined;
  /** Missing when nobody knows it; 0 is said only of what cost nothing. */
  readonly costUsd?: number | undefined;
  /** What the program has not said the cost of. It is worked out from these and added to `costUsd`. */
  readonly withoutCost?: readonly RequestTokens[] | undefined;
  /** The model that did the work, when the program says which it was. */
  readonly model?: string | undefined;
  /** Each model's part, from a driver that can use more than one for a reply. */
  readonly byModel?: readonly DriverTurnUsage[] | undefined;
}

/** Waits until `work` is done, or until the user has stopped what it is for. A failure of the work is passed on. */
export async function doneOrAborted(work: Promise<unknown>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  let abort!: () => void;
  const aborted = new Promise<void>((resolve) => { abort = resolve; });
  signal.addEventListener('abort', abort, { once: true });
  try {
    await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export interface DriverTurnCallbacks {
  readonly onDelta: (delta: string) => void;
  readonly onThinkingDelta?: ((delta: string) => void) | undefined;
  readonly onToolCall: (tool: ToolActivitySummary) => void;
  /** How far a call that still runs is, in one line, and since when, where the time matters; empty when there is nothing to say any more. */
  readonly onToolProgress?: ((callId: string, progress: string, since?: number) => void) | undefined;
  readonly onToolResult:
    | ((
        callId: string,
        status: 'done' | 'error' | 'cancelled',
        detail?: string,
        error?: string,
        output?: ToolOutput,
      ) => void)
    | ((
        callId: string,
        status: 'done' | 'error' | 'cancelled',
        detail?: string,
        error?: string,
        output?: ToolOutput,
      ) => string | undefined | Promise<string | undefined | void>);
  /** What an MCP tool is called with and what came back, for the page the tool may have. Said before the row shows the same. */
  readonly onMcpCall?: ((callId: string, call: DriverMcpCall) => void) | undefined;
  readonly onApproval: (req: DriverApprovalRequest, signal?: AbortSignal) => Promise<boolean>;
  readonly onApprovalDetailed?: ((req: DriverApprovalRequest, signal?: AbortSignal) => Promise<DriverApprovalOutcome>) | undefined;
  readonly onUsage?: ((usage: DriverTurnUsage) => void) | undefined;
  /** What the reply has cost, when the program says some of it only after its usage, which can be after the turn. */
  readonly onLateCost?: ((cost: Pick<DriverTurnUsage, 'costUsd' | 'withoutCost'>) => void) | undefined;
  readonly onUsageLimitsUpdate?: ((limits: DriverUsageLimits) => void) | undefined;
  /** The answer still comes in, though none of it can be shown yet. */
  readonly onSignOfLife?: (() => void) | undefined;
  /** Text the program hands over for the conversation after the reply has ended. */
  readonly onLateReply?: ((text: string) => void) | undefined;
  /** The user wrote something in the program's own app that the program has taken into this reply. */
  readonly onTyped?: ((message: DriverTypedMessage) => void) | undefined;
  /**
   * The agent has read these of the messages that were steered into this reply, so that what comes from now on stands below
   * them. A reply that comes to its end by itself has read them all.
   */
  readonly onTakenIn?: ((messageIds: readonly string[]) => void) | undefined;
  /** What the user is to know beside the reply, such as what the model did not get. */
  readonly onNote?: ((note: string) => void) | undefined;
  /** What came with the prompt, for an outside program the prompt already names the file of each. */
  readonly attachments?: readonly AttachmentRecord[] | undefined;
  /** The id the transcript stores this turn's prompt under; `DriverSession.rollback` names it. */
  readonly userMessageId?: string | undefined;
  /** What the user calls the conversation, for a program that shows its conversations by name. */
  readonly title?: string | undefined;
  /** The prompt asks the program to go on with a reply that was cut off when GoodVibes ended. */
  readonly continuesCutOff?: boolean | undefined;
  /**
   * The program has the prompt. A driver says so once it has written the text to a program that answers;
   * until then the program does not have it, however the turn ends.
   */
  readonly onPromptSent?: (() => void) | undefined;
  /** The program refused the request that carried the prompt, so it does not have it after all. */
  readonly onPromptRefused?: (() => void) | undefined;
  /** The program is started within the turn. `ready` is false when it ended before it could take the prompt. */
  readonly onStarting?: ((ready: Promise<boolean>) => void) | undefined;
  /**
   * The program could not reopen the conversation it was asked to and began a new one, with the
   * history as text.
   */
  readonly onStartedAnew?: (() => void) | undefined;
  /** The program sends a request again that its model service refused or lost, and waits until then. */
  readonly onRetry?: ((retry: DriverRetry) => void) | undefined;
  /** What the reply waits for before it can begin, in a sentence; `undefined` once it goes on. */
  readonly onWaiting?: ((what: string | undefined) => void) | undefined;
  /** The program goes on with another model than the one picked; `model` is its name on the program's list. */
  readonly onModelSwitched?: ((model: string) => void) | undefined;
  /** The model does not have these choices, or the program refused them: the message went without them. */
  readonly onOptionsRefused?: ((refused: readonly OptionValue[]) => void) | undefined;
  /** The program shortens its conversation to a summary, because it is full or was told to. */
  readonly onCompaction?: ((state: 'running' | 'done' | 'failed', reason?: string) => void) | undefined;
  /**
   * Whether the program should suggest what to say after this turn. Without a word on it, a program that
   * already runs stays as it was started.
   */
  readonly promptSuggestions?: boolean | undefined;
  /** What the user might want to say next, as the program sees it; empty takes the last one back. */
  readonly onPromptSuggestion?: ((text: string) => void) | undefined;
  /** An MCP server of the program's own settings needs a sign-in, so the program works without it. */
  readonly onServerNeedsSignIn?: ((name: string) => void) | undefined;
}

/** A call that goes on after its reply. */
export interface DriverOpenCall {
  readonly callId: string;
  /** What the program calls the turn or the message it stands in, where its driver needs that to find it again. */
  readonly nativeId?: string | undefined;
}

/** How a call has ended whose reply was over before. */
export interface DriverCallResult {
  readonly callId: string;
  readonly status: 'done' | 'error' | 'cancelled';
  readonly detail?: string | undefined;
  readonly error?: string | undefined;
  readonly output?: ToolOutput | undefined;
}

export interface DriverMcpCall {
  /** `mcp:<server>:<tool>`, or the name the program gives that tool. */
  readonly toolName: string;
  readonly arguments?: unknown;
  /** As much of the answer as the program passes on, as it came from the server where that is possible. */
  readonly result?: unknown;
}

export interface DriverRetry {
  readonly attempt?: number | undefined;
  readonly maxAttempts?: number | undefined;
  readonly delayMs?: number | undefined;
  readonly reason: string;
}

export interface DriverTurnResult {
  readonly content: string;
  readonly cancelled: boolean;
  /** The reply had come to its end when the turn was stopped. */
  readonly isComplete?: boolean | undefined;
  readonly usage?: DriverTurnUsage | undefined;
  readonly hitToolRoundLimit?: boolean | undefined;
  readonly toolRoundsExecuted?: number | undefined;
}

export interface DriverSessionOptions extends DriverChoice {
  readonly sessionId: string;
  readonly cwd: string;
  readonly additionalWorkspaceRoots?: readonly string[] | undefined;
  readonly readOnlyWorkspaceRoots?: readonly string[] | undefined;
  /** Where the user's attachments to this session are kept as files. Up to version 4.4.0 messages named these. */
  readonly attachmentsDir?: string | undefined;
  /** Where the copies of them are that the agent can work with, outside of GoodVibes' own data. */
  readonly workingCopiesDir?: string | undefined;
  readonly acpAgentId?: string | undefined;
  readonly model?: string | undefined;
  readonly permissionMode?: PermissionMode | undefined;
  /** The level an external program gets as its own mode; absent means Low. */
  readonly autonomyLevel?: AutonomyLevel | undefined;
  readonly systemPrompt?: string | undefined;
  readonly history?: ReadonlyArray<{ readonly role: 'user' | 'assistant' | 'system' | 'tool'; readonly content: string }> | undefined;
  /** How much of the history goes along as text. */
  readonly historyTokens?: number | undefined;
  readonly mcpServers?: readonly DriverMcpServerSpec[] | undefined;
  /** MCP servers of the program's own settings that the user does not want in GoodVibes, by name. */
  readonly leftOutServers?: readonly string[] | undefined;
  readonly resumeSessionId?: string | undefined;
  /** The cost a reopened conversation had reached, for a program that reports running totals. */
  readonly resumeTotalCostUsd?: number | undefined;
  /** The turns of a reopened conversation, so that it can still be rewound. */
  readonly resumeTurns?: readonly DriverTurnPoint[] | undefined;
  /** Where a rewound conversation goes on. */
  readonly resumeHeadId?: string | undefined;
  /** How far GoodVibes knows a reopened conversation. */
  readonly resumeKnown?: KnownPosition | undefined;
  /** The name a reopened conversation has in the program. */
  readonly resumeTitle?: string | undefined;
  /** The mode of its own the program was in before GoodVibes set another one in this conversation. */
  readonly resumeMode?: string | undefined;
  /** GoodVibes has set a model in a reopened conversation, and the program goes on with it until it gets another one. */
  readonly resumeHasModel?: boolean | undefined;
  /** What the attachments in a reopened conversation take of what the model accepts. */
  readonly resumeAttached?: DriverAttachedSize | undefined;
  /** Work that ended with the program that had the conversation before; the next prompt says so. */
  readonly resumeBackgroundWork?: readonly DriverBackgroundWork[] | undefined;
  /** GoodVibes ended the last reply of a reopened conversation; the next prompt says so. */
  readonly resumeStoppedOnFailure?: boolean | undefined;
  /** Calls of a reopened conversation that went on after their reply. `onLateResult` or `readAdded` says what became of them. */
  readonly resumeOpenCalls?: readonly DriverOpenCall[] | undefined;
  /** Told when `resumeState()` has changed during a turn: the program has another conversation, or got a message of GoodVibes. */
  readonly onConversationNamed?: (() => void) | undefined;
  /** Told when `resumeState().backgroundWork` or `openCalls` has changed. */
  readonly onBackgroundWork?: (() => void) | undefined;
  /** Told when a call has ended that went on after its reply, whether or not a turn runs now. */
  readonly onLateResult?: ((result: DriverCallResult) => void) | undefined;
  /** Told when the program has ended by itself while no turn ran. */
  readonly onProgramGone?: (() => void) | undefined;
  /** Asks for a turn nobody typed a message for. The program has asked for no other that still waits. */
  readonly onOwnTurn?: ((turn: DriverOwnTurn) => void) | undefined;
  /** Whether the chat goes on after the reply that has just ended. GoodVibes' own agent keeps only such a one at its provider. */
  readonly isGoneOnWith?: (() => boolean) | undefined;
  /** What the chat has cost before it was opened. GoodVibes' own agent counts on from there for the limit in dollars. */
  readonly spentUsd?: number | undefined;
  /** What the program has used for work that is not shown in any turn. */
  readonly onUsageOutsideTurn?: ((usage: DriverTurnUsage) => void) | undefined;
  /** Told when a command has ended that the program or a helper of it ran, in a turn or after it. */
  readonly onShellCommand?: ((command: DriverShellCommand) => void) | undefined;
  /** For a program that is told once, when it starts, whether it may suggest what to say next. */
  readonly promptSuggestions?: boolean | undefined;
  readonly claudeConfigDir?: string | undefined;
  readonly maxTurns?: number | undefined;
  readonly approvalMode?: 'interactive' | 'autonomous' | undefined;
  readonly turnInputParty?: TurnInputParty | undefined;
  /** Aborted when the turn that asked for this session ends before the session has started. */
  readonly startSignal?: AbortSignal | undefined;
}

/** The level a session's program starts at: the given one, else Low (Off for a plan session). */
export function sessionAutonomyLevel(
  opts: Pick<DriverSessionOptions, 'autonomyLevel' | 'permissionMode'>,
): AutonomyLevel {
  return opts.autonomyLevel ?? (opts.permissionMode === 'plan' ? 'off' : 'low');
}

/** Max and YOLO: the user's level allows it without a question. */
export function isFullAccessLevel(level: AutonomyLevel): boolean {
  return level === 'max' || level === 'yolo';
}

/** Whether a program runs in the same mode at both levels, so that it need not start again. */
export function sameProgramMode(a: AutonomyLevel, b: AutonomyLevel): boolean {
  return a === b || (isFullAccessLevel(a) && isFullAccessLevel(b));
}

/**
 * A driver cannot add a message to a running turn: there is none it could join, or the program has no
 * way to. Only this answer makes the steer a message of its own.
 */
export class SteerNotPossibleError extends Error {
  override readonly name = 'SteerNotPossibleError';
}

/** The turn a steer was meant for was stopped or failed first: the steer is not sent. */
export class SteerNotSentError extends Error {
  override readonly name = 'SteerNotSentError';

  constructor() {
    super('The steer was not sent: the reply it adds to was stopped or failed.');
  }
}

/** What there is to know of a message that is steered into a reply, beside its text. Outside programs need only its id. */
export interface SteeredMessage {
  /** The id the transcript stores it under. */
  readonly messageId: string;
  /** What the user wrote of the prompt. */
  readonly written: string;
  /** Said as soon as it is certain that the reply takes it in, and before the agent reads it: the transcript has to have it by then. */
  readonly onAccepted: () => void;
  /** It interrupts: the text that is being written ends where it is. */
  readonly endsText?: boolean | undefined;
  /** The user didn't write it: GoodVibes tells of something that has happened. */
  readonly isNews?: boolean | undefined;
  /** The agent itself wrote it to the user meanwhile, from something it looked at beside the reply. It only has to know of it. */
  readonly isOwn?: boolean | undefined;
}

export interface DriverSession {
  readonly driverId: DriverId;
  readonly sessionId: string;
  sendTurn(
    prompt: string,
    callbacks: DriverTurnCallbacks,
    signal: AbortSignal,
  ): Promise<DriverTurnResult>;
  /**
   * Shows the turn the program began by itself: what has been kept of it, then the rest as it comes.
   * The program is sent nothing.
   */
  showOwnTurn?(callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult>;
  /**
   * For an outside program the prompt already names the file of each of the `attachments`. `isTyped`:
   * the user wrote it just now, so it does not wait for a command that is running.
   */
  steer?(
    prompt: string,
    attachments?: readonly AttachmentRecord[],
    isTyped?: boolean,
    /** What is set for the model now, for a program that takes a new speed with a steer. */
    options?: readonly OptionValue[],
    message?: SteeredMessage,
  ): Promise<void>;
  /**
   * The user's Stop: ends the running reply or, when none runs, what the program works on by itself.
   * The stopped turn settles once that has really ended. `isForced`: Stop was pressed again meanwhile,
   * so the program is ended without waiting for it.
   */
  interrupt(options?: { readonly isForced?: boolean | undefined }): Promise<void>;
  /** `chosen` is what is set for the new model, for a session that has `setOptions`. */
  setModel?(model: string, chosen?: DriverChoice): Promise<void>;
  /** Takes over all that is set for the model with the next message. */
  setOptions?(chosen: DriverChoice): Promise<void>;
  /** The user renamed the session. */
  setTitle?(title: string): Promise<void>;
  readonly setReasoningEffort?:((effort: string | undefined) => Promise<void> | void) | undefined;
  /**
   * True: the conversation the driver holds now ends before the last `turns` turns, which begin with
   * that message. False: the driver has to be started again from the transcript.
   */
  rollback?(turns: number, firstRemovedUserMessageId?: string): Promise<boolean>;
  /**
   * What the user has added to the conversation in the program itself since `resumeState().known`. Asked between two turns;
   * `undefined` when the program tells of it by itself, or cannot be asked now.
   */
  readAdded?(signal: AbortSignal): Promise<AddedMessages | undefined>;
  /**
   * All up to there has its place in the transcript now, the messages in `turns` among it: a rewind can go back to before them.
   * `isUnread` as in the answer of `readAdded`.
   */
  noteAdded?(turns: readonly AddedTurn[], position: KnownPosition, isUnread?: boolean): void;
  /** False once the program behind the session is gone and the session cannot take another turn. */
  isAlive?(): boolean;
  /** The program was started with `systemPrompt` as its instructions, also when it reopened a conversation. */
  readonly hasInstructions?: boolean | undefined;
  /** How to reopen this conversation in a new session; `undefined` if the program cannot. */
  resumeState?(): DriverResumeState | undefined;
  /** Every call `onLateResult` can still tell a result of, where the program has more of them than `resumeState` names. */
  openCalls?(): readonly DriverOpenCall[];
  /** The program can no longer go on with this conversation: the next session begins from the transcript. */
  hasLostConversation?(): boolean;
  /** True while the program still works on something it started and has not reported finished. */
  hasBackgroundWork?(): boolean | Promise<boolean>;
  /** That work by name, for showing it to the user. */
  backgroundWork?(): readonly DriverBackgroundWork[];
  /** When the running program last sent anything. */
  lastHeardAt?(): number;
  /** The program's own commands; `undefined` while it has not said which it has. */
  commands?(): readonly DriverCommand[] | undefined;
  /** Signs in to an MCP server of the program's own settings; `undefined` while no program runs. */
  signInToServer?(name: string, remote: boolean): SignInRun | undefined;
  /** Another conversation has signed in to the server, so the program can connect to it now. */
  reconnectServer?(name: string): Promise<void>;
  stop(): Promise<void>;
}

export interface DriverResumeState {
  /** Passed back as `resumeSessionId`. */
  readonly sessionId: string;
  /** Passed back as `resumeTotalCostUsd`. */
  readonly totalCostUsd?: number | undefined;
  /** Passed back as `resumeTurns`, oldest first. */
  readonly turns?: readonly DriverTurnPoint[] | undefined;
  /** Passed back as `resumeHeadId`. */
  readonly headId?: string | undefined;
  /** Passed back as `resumeKnown`. */
  readonly known?: KnownPosition | undefined;
  /** Passed back as `resumeTitle`. */
  readonly title?: string | undefined;
  /** Passed back as `resumeMode`. */
  readonly mode?: string | undefined;
  /** Passed back as `resumeHasModel`. */
  readonly hasModel?: boolean | undefined;
  /** Passed back as `resumeAttached`. */
  readonly attached?: DriverAttachedSize | undefined;
  /** Passed back as `resumeBackgroundWork`: what the program works on by itself, or was not yet told it lost. */
  readonly backgroundWork?: readonly DriverBackgroundWork[] | undefined;
  /** Passed back as `resumeStoppedOnFailure`. */
  readonly stoppedOnFailure?: boolean | undefined;
  /** Passed back as `resumeOpenCalls`: calls that go on after their reply, whose rows wait for a result. */
  readonly openCalls?: readonly DriverOpenCall[] | undefined;
}

/** Bytes and document pages; a request to a model carries those of the whole conversation. */
export interface DriverAttachedSize {
  readonly bytes: number;
  readonly pages: number;
}

/** Turns of a conversation that are kept for a rewind. */
export const MAX_KEPT_TURNS = 200;

/** One turn of a program's conversation, for a rewind to before or after it. */
export interface DriverTurnPoint {
  /** The id the transcript stores the turn's prompt under. */
  readonly messageId: string;
  /** What the program calls the turn, or the message it begins or ends with. Only its driver reads it. */
  readonly nativeId: string;
  /** Messages of the turn that GoodVibes or the program itself wrote, where the program does not tell who did. */
  readonly writtenIds?: readonly string[] | undefined;
}

export interface DriverUsageWindow {
  readonly label: string;
  readonly usedPct: number;
  readonly durationMinutes?: number | undefined;
  readonly resetsAt?: string | undefined;
}

export interface DriverUsageLimits {
  readonly driverId: DriverId;
  readonly available: boolean;
  readonly partial?: boolean | undefined;
  readonly probeFailed?: boolean | undefined;
  readonly unauthenticated?: boolean | undefined;
  readonly tier?: string | undefined;
  readonly accountEmail?: string | undefined;
  readonly summary?: string | undefined;
  readonly windows: readonly DriverUsageWindow[];
}

export type DriverModelInfo = ProgramModel;

export interface DriverAuthStatus {
  readonly driverId: DriverId;
  readonly loggedIn: boolean;
  readonly supported: boolean;
  readonly email?: string | undefined;
  readonly subscriptionType?: string | undefined;
  readonly planLabel?: string | undefined;
  readonly detail?: string | undefined;
  /** The program cannot say it, and no sign-in was seen yet. */
  readonly isUnknown?: boolean | undefined;
  /** The program works without an account as it is set up. */
  readonly isNotNeeded?: boolean | undefined;
  /** Missing when that is always possible for the driver. */
  readonly canSignOut?: boolean | undefined;
  /** Where to do what GoodVibes cannot. */
  readonly help?: string | undefined;
}

export interface DriverAuthFlowSnapshot {
  readonly flowId: string;
  readonly method: string;
  readonly status: SignInState;
  readonly step?: SignInStep | undefined;
  /** What to do or what the program is doing while the sign-in is under way. */
  readonly message?: string | undefined;
  readonly error?: string | undefined;
  readonly startedAt: number;
  /** When it ends unless the user goes on with it, where that isn't the usual time after its start. */
  readonly endsAt?: number | undefined;
}

/** A terminal in which a program asks for a sign-in; the user answers in it. */
export interface SignInTerminal {
  readonly ptyId: string;
  readonly exited: Promise<number>;
  /** The last of what the program printed, as plain text. */
  printed(): string;
  /** Types into it. */
  write(text: string): void;
  close(): Promise<void>;
}

export type OpenSignInTerminal = (program: {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
}) => SignInTerminal;

export interface DriverSignInOptions extends ProgramAccount {
  readonly method?: string | undefined;
  /** The browser is on another device, so a page cannot return to this one. */
  readonly remote?: boolean | undefined;
  /** Ends the conversations that run on the account which is about to change. */
  readonly stopSessions?: (() => Promise<void>) | undefined;
  readonly openTerminal?: OpenSignInTerminal | undefined;
}

/** A program that is started for a question and has all the time it needs to start and to answer. */
export interface ProgramQuestion {
  /** Nobody waits for the answer any more: the program ends. */
  readonly signal?: AbortSignal | undefined;
}

/** Where a program keeps its conversations. Some of the folders may not be there. */
export interface ProgramRecordFolders {
  /** The folder GoodVibes runs it with. */
  readonly account: string;
  /** Those it has when the user starts it. */
  readonly others: readonly string[];
}

export interface AgentDriver {
  readonly id: DriverId;
  readonly displayName: string;
  readonly capabilities: DriverStatusRecord['capabilities'];
  /** For a program that GoodVibes can install and update. */
  readonly installer?: ProgramInstaller | undefined;
  probeStatus(options?: ProgramAccount): Promise<DriverStatusRecord>;
  /** All ACP agents together, for the list of programs. */
  probeAllAgents?(): Promise<DriverStatusRecord>;
  /** Asks the program for what `probeStatus` tells from its last answer. */
  refreshStatus?(account?: ProgramAccount): Promise<void>;
  probeUsage?(options?: { readonly providerId?: string | undefined }): Promise<DriverUsageLimits>;
  /**
   * Asks the program for the models of its signed-in account, and waits as long as the program runs.
   * `signal` ends the program with the question. With `forceRefresh` the user asked for it.
   */
  probeModels?(options?: ProgramAccount & ProgramQuestion & { readonly forceRefresh?: boolean | undefined }): Promise<DriverModelList>;
  authStatus?(options?: ProgramAccount & ProgramQuestion): Promise<DriverAuthStatus>;
  /** Answered without starting the program. */
  recordFolders?(): ProgramRecordFolders;
  /** The ways to sign in, the usual one first. */
  signInMethods?(account?: ProgramAccount): Promise<readonly SignInMethod[]>;
  startAuthLogin?(options?: DriverSignInOptions): Promise<DriverAuthFlowSnapshot>;
  getAuthFlow?(flowId: string): DriverAuthFlowSnapshot | undefined;
  answerAuthLogin?(flowId: string, answer: SignInAnswer): Promise<DriverAuthFlowSnapshot>;
  cancelAuthLogin?(flowId: string): Promise<boolean>;
  /**
   * The conversations the program keeps itself, those begun outside GoodVibes among them. `cwd` is
   * where a program is started that has to be; `signal` ends one that is still starting. Throws
   * `ProgramNotInstalledError`, `ProgramSignInNeededError` or `CannotListConversationsError` when that
   * is why there are none.
   */
  openConversations?(options: ProgramAccount & ProgramQuestion & { readonly cwd?: string | undefined }): Promise<StoredConversations>;
  /**
   * For a program that `StoredConversations.readAdded` can ask: whether that is worth it, found without starting the program.
   * True when it cannot be found this way.
   */
  mayHaveAdded?(question: ProgramAccount & AddedMessagesQuestion): Promise<boolean>;
  logoutAuth?(options?: ProgramAccount & Pick<DriverSignInOptions, 'stopSessions'>): Promise<{ readonly ok: boolean; readonly detail?: string | undefined }>;
  /** Where to sign in to a program that cannot be signed in to from GoodVibes. */
  readonly signInHelp?: string | undefined;
  /** The program was removed from GoodVibes: what is stored for its account goes too. */
  forgetAccount?(account: ProgramAccount): void;
  /** Whether something the user entered in a sign-in is stored for an account. */
  hasStoredValues?(account: ProgramAccount): boolean;
  /** The same as `DriverSession.signInToServer`, with a program started for it alone. */
  signInToServer?(name: string, options: ProgramAccount & { readonly remote: boolean; readonly cwd: string }): SignInRun;
  dispose?(): void;
  startSession(options: DriverSessionOptions): Promise<DriverSession>;
}

/**
 * Provider-family compatibility matrix to protect user subscriptions from bans
 * (never route a Claude model through Codex, or a Gemini model through Claude Code).
 *
 * When a model carries an explicit `<prefix>/...` provider prefix, ONLY direct vendor
 * prefixes (`anthropic`, `openai`, `openai-codex`, `google`, `gemini`, `meta`) map to a
 * vendor family; every cloud/router/local/custom prefix (`amazon-bedrock/`, `anthropic-vertex/`,
 * `openrouter/`, `lm-studio/`, `litellm/`, `zenmux-anthropic/`, `my-proxy/`, etc.) returns
 * `undefined` so it stays on GoodVibes Native instead of being hijacked into a vendor CLI harness.
 */
const DIRECT_VENDOR_PREFIX_FAMILY: Readonly<Record<string, string>> = {
  anthropic: 'anthropic',
  openai: 'openai',
  'openai-codex': 'openai',
  google: 'google',
  gemini: 'google',
  meta: 'meta',
};

const COLON_PROVIDER_PREFIX_RE = /^([a-z0-9][a-z0-9._-]{1,31}):(.+)$/;
const BEDROCK_MODEL_RE =
  /^(?:(?:global|us-gov|us|eu|apac|ap|jp|au|ca)\.)?(?:anthropic|meta|amazon|cohere|mistral|ai21|stability|deepseek|openai|google|qwen|writer|luma|twelvelabs)\./;

const COLON_NON_DIRECT_PROVIDERS: ReadonlySet<string> = new Set([
  'ollama',
  'ollama-cloud',
  'lm-studio',
  'lmstudio',
  'llama-cpp',
  'vllm',
  'sglang',
  'amazon-bedrock',
  'amazon-bedrock-mantle',
  'bedrock',
  'anthropic-vertex',
  'vertex',
  'openrouter',
  'litellm',
  'github-copilot',
  'copilot',
  'copilot-proxy',
  'opencode',
  'opencode-zen',
  'opencode-go',
  'vercel-ai-gateway',
  'cloudflare-ai-gateway',
  'zenmux',
  'zenmux-anthropic',
  'groq',
  'together',
  'fireworks',
  'deepinfra',
  'venice',
  'huggingface',
  'nvidia',
  'microsoft-foundry',
  'azure',
  'azure-openai',
  'aihubmix',
  'synthetic',
  'llm7',
  'xai',
  'deepseek',
  'mistral',
  'cohere',
  'perplexity',
  'cerebras',
  'sambanova',
  'moonshot',
  'kimi-code',
  'zhipu',
  'zai',
  'zai-coding',
  'qwen',
  'qwen-token-plan',
  'minimax',
  'stepfun',
  'qianfan',
  'inceptionlabs',
  'xiaomi',
  'xiaomi-token-plan',
  'novita',
  'nebius',
  'baseten',
  'chutes',
  'hyperbolic',
  'featherless',
  'siliconflow',
  'dashscope',
  'volcengine',
]);

const MODEL_FAMILY_TOKEN_RE = /(?:claude|gpt-|gemini|llama|muse|codex)|^o[134](?:$|[-.])/;
const BARE_MODEL_TAG_SUFFIX_RE =
  /^(?:latest|free|beta|extended|online|nitro|floor|exacto|thinking|preview|instruct|chat|base|code|vision|text|cloud|\d+(?:\.\d+)?[bm](?:-[a-z0-9._-]+)?|q\d[a-z0-9._-]*|fp\d+|bf\d+|f(?:16|32)|int\d+|v\d+(?:\.\d+)*|\d+)$/i;

function inferBareModelFamily(m: string): string | undefined {
  if (!m || BEDROCK_MODEL_RE.test(m)) return undefined;
  if (m.includes('claude')) return 'anthropic';
  if (m.startsWith('gpt-') || /^o[134](?:$|[-.])/.test(m) || m.includes('codex')) {
    return 'openai';
  }
  if (m.includes('gemini')) return 'google';
  if (m.includes('llama') || m.includes('muse')) return 'meta';
  return undefined;
}

function isValidDirectVendorModelSuffix(rest: string): boolean {
  if (!rest || rest.includes('/') || BEDROCK_MODEL_RE.test(rest)) return false;
  const colonIdx = rest.indexOf(':');
  if (colonIdx !== -1) {
    const colonPrefix = rest.slice(0, colonIdx);
    const colonSuffix = rest.slice(colonIdx + 1);
    if (
      !colonPrefix
      || !colonSuffix
      || colonPrefix === 'hf'
      || Object.hasOwn(DIRECT_VENDOR_PREFIX_FAMILY, colonPrefix)
      || COLON_NON_DIRECT_PROVIDERS.has(colonPrefix)
      || !BARE_MODEL_TAG_SUFFIX_RE.test(colonSuffix)
    ) {
      return false;
    }
  }
  return true;
}

export function inferProviderFamily(model?: string): string | undefined {
  if (!model) return undefined;
  const m = model.trim().toLowerCase();
  if (!m) return undefined;
  const slashIdx = m.indexOf('/');
  if (slashIdx > 0) {
    const prefix = m.slice(0, slashIdx);
    const rest = m.slice(slashIdx + 1);
    if (!Object.hasOwn(DIRECT_VENDOR_PREFIX_FAMILY, prefix)) return undefined;
    const prefixFamily = DIRECT_VENDOR_PREFIX_FAMILY[prefix]!;
    if (!isValidDirectVendorModelSuffix(rest)) return undefined;
    const suffixFamily = inferBareModelFamily(rest);
    if (suffixFamily && suffixFamily !== prefixFamily) return undefined;
    return prefixFamily;
  }
  const colonMatch = COLON_PROVIDER_PREFIX_RE.exec(m);
  if (colonMatch) {
    const prefix = colonMatch[1]!;
    const suffix = colonMatch[2]!;
    if (prefix === 'hf') return undefined;
    // Treat `<provider>:<model>` as an explicit provider prefix unless the suffix is a bare model tag (`:latest`, `:1.5b`, `:q4_k_m`, `:0`)
    if (Object.hasOwn(DIRECT_VENDOR_PREFIX_FAMILY, prefix) && !BARE_MODEL_TAG_SUFFIX_RE.test(suffix)) {
      const prefixFamily = DIRECT_VENDOR_PREFIX_FAMILY[prefix]!;
      if (!isValidDirectVendorModelSuffix(suffix)) return undefined;
      const suffixFamily = inferBareModelFamily(suffix);
      if (suffixFamily && suffixFamily !== prefixFamily) return undefined;
      return prefixFamily;
    }
    if (
      !BEDROCK_MODEL_RE.test(m)
      && (
        (COLON_NON_DIRECT_PROVIDERS.has(prefix) && !BARE_MODEL_TAG_SUFFIX_RE.test(suffix))
        || suffix.includes('/')
        || MODEL_FAMILY_TOKEN_RE.test(suffix)
        || !BARE_MODEL_TAG_SUFFIX_RE.test(suffix)
      )
    ) {
      return undefined;
    }
  }
  return inferBareModelFamily(m);
}

/** The model providers whose models each program can run. */
const DRIVER_ALLOWED_FAMILIES: Readonly<Partial<Record<DriverId, readonly string[]>>> = {
  'claude-code': ['anthropic'],
  codex: ['openai'],
  muse: ['meta'],
};

/** The providers that may be sent to each program. Antigravity offers models of other providers too, but takes only Google's. */
const PROVIDER_MAP_FAMILIES: Readonly<Partial<Record<DriverId, readonly string[]>>> = {
  ...DRIVER_ALLOWED_FAMILIES,
  antigravity: ['google'],
};

export function assertDriverModelCompatible(driverId: DriverId, model?: string): void {
  const allowed = Object.hasOwn(DRIVER_ALLOWED_FAMILIES, driverId)
    ? DRIVER_ALLOWED_FAMILIES[driverId]
    : undefined;
  if (!allowed || !model || isListedModel(driverId, model)) return;
  const family = inferProviderFamily(model);
  if (!family || !allowed.includes(family)) {
    throw new Error(`${PROGRAM_NAMES[driverId]} can't use the model "${model}". Choose one of its own models, or another program for this one.`);
  }
}

const UNSAFE_PROVIDER_KEYS: ReadonlySet<string> = new Set(['__proto__', 'prototype', 'constructor']);
const VALID_PROVIDER_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PROVIDER_KEY_ALIASES: Readonly<Record<string, string>> = {
  'openai-codex': 'openai',
};

/**
 * Validate and canonicalize a provider key against a target `DriverId`, blocking unsafe
 * prototype keys, malformed provider names, and single-vendor driver mismatches.
 * Returns the canonical normalized provider key.
 */
export function assertProviderDriverCompatible(provider: string, driverId: DriverId): string {
  const normalized = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
  if (!normalized) {
    throw new Error('Provider name must be a non-empty string.');
  }
  if (UNSAFE_PROVIDER_KEYS.has(normalized)) {
    throw new Error(`Refused unsafe provider key "${normalized}".`);
  }
  if (!VALID_PROVIDER_KEY_RE.test(normalized)) {
    throw new Error(`Invalid provider name "${provider}": must match [a-z0-9][a-z0-9._-]{0,63}.`);
  }
  const canonical = Object.hasOwn(PROVIDER_KEY_ALIASES, normalized)
    ? PROVIDER_KEY_ALIASES[normalized]!
    : normalized;
  const allowed = Object.hasOwn(PROVIDER_MAP_FAMILIES, driverId)
    ? PROVIDER_MAP_FAMILIES[driverId]
    : undefined;
  if (allowed) {
    const family = Object.hasOwn(DIRECT_VENDOR_PREFIX_FAMILY, canonical)
      ? DIRECT_VENDOR_PREFIX_FAMILY[canonical]
      : undefined;
    if (!family || !allowed.includes(family)) {
      throw new Error(`${PROGRAM_NAMES[driverId]} can't use the models of "${canonical}". Choose GoodVibes itself or another program for them.`);
    }
  }
  return canonical;
}

export class DriverRegistry {
  private readonly drivers = new Map<DriverId, AgentDriver>();

  register(driver: AgentDriver): void {
    this.drivers.set(driver.id, driver);
  }

  get(id: DriverId): AgentDriver | undefined {
    return this.drivers.get(id);
  }

  list(): AgentDriver[] {
    return [...this.drivers.values()];
  }

  async probeAll(): Promise<DriverStatusRecord[]> {
    return Promise.all(this.list().map((d) => d.probeAllAgents?.() ?? d.probeStatus()));
  }

  /**
   * Resolve the driver for a session: explicit session driver wins; otherwise
   * check per-provider concurrent harness map; unmapped providers ALWAYS fall
   * back to GoodVibes Native (`defaultDriver`, defaulting to `'native'`).
   */
  resolveForTurn(input: {
    readonly sessionDriverId?: DriverId | undefined;
    readonly model?: string | undefined;
    readonly defaultDriver?: DriverId | undefined;
    readonly providerDrivers?: Readonly<Record<string, DriverId>> | undefined;
  }): AgentDriver {
    const family = inferProviderFamily(input.model);
    const hasExplicitOverride = input.sessionDriverId !== undefined && input.sessionDriverId !== 'native';
    const mappedDriver = family && input.providerDrivers && Object.hasOwn(input.providerDrivers, family)
      ? input.providerDrivers[family]
      : undefined;
    let chosenId: DriverId = hasExplicitOverride
      ? input.sessionDriverId!
      : mappedDriver ?? (input.sessionDriverId ?? input.defaultDriver ?? 'native');
    assertDriverModelCompatible(chosenId, input.model);
    const driver = this.drivers.get(chosenId) ?? this.drivers.get('native');
    if (!driver) {
      throw new Error(`No AgentDriver registered for "${chosenId}"`);
    }
    return driver;
  }
}

/**
 * Strip ambient API keys, proxy base URLs, and nested session markers before
 * spawning external subscription CLI harnesses so they use the user's own login cleanly.
 * (Implemented case-insensitively in `./env.ts` and re-exported above.)
 */

/**
 * Cuts what a program writes into lines. Only a line that the free memory has no room for is left out:
 * `onTooLarge` hears what is known of it, and the lines after it come as always.
 */
export class NdjsonLineBuffer {
  /** The line that has begun and not ended yet. */
  private readonly begun: IncomingMessage;

  constructor(private readonly onTooLarge?: (line: TooLargeMessage) => void, roomFor?: RoomFor) {
    this.begun = new IncomingMessage(roomFor);
  }

  push(chunk: string): string[] {
    const lines: string[] = [];
    let start = 0;
    // A line can come in many pieces, so only the new one is searched for its end.
    for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', start)) {
      const line = this.ended(chunk.slice(start, end));
      if (line) lines.push(line);
      start = end + 1;
    }
    if (start < chunk.length) this.begun.add(chunk.slice(start));
    return lines;
  }

  private ended(last: string): string | undefined {
    if (!this.begun.isEmpty) this.begun.add(last);
    const line = this.begun.isEmpty ? last : this.begun.take();
    if (typeof line === 'string') return line.endsWith('\r') ? line.slice(0, -1) : line;
    this.onTooLarge?.(line);
    return undefined;
  }

  flush(): string[] {
    const rest = this.ended('')?.trim();
    return rest ? [rest] : [];
  }
}

/** Why a line was left out, for the conversation and for who waits for what was in it. */
export const tooLargeText = (program: string, { chars }: TooLargeMessage): string =>
  `${program} sent something that is too large for the free memory of this computer (${fileSizeText(chars)}), so it was skipped.`;

/** The last `maxChars` a program wrote to stderr, for saying why it failed. */
export interface StderrRingBuffer {
  append(text: string): void;
  /** Its whole lines, or the last of them that have room in `most` characters, without the codes for colors. */
  tail(most?: number): string;
}

/** What has room in a text that `sanitizeDriverErrorText` cuts at its end. */
export const SHORT_TAIL_CHARS = 400;

/** The lines as a terminal shows them in the end: a progress bar writes its line again and again. A return at an end may belong to the line's end. */
function linesAsTheyStand(text: string): string {
  if (!text.includes('\r')) return text;
  return text.split('\n').map((line) => {
    const written = line.split('\r').findLast((part) => Bun.stripANSI(part).trim() !== '') ?? '';
    return line.endsWith('\r') ? `${written}\r` : written;
  }).join('\n');
}

export function createStderrRingBuffer(maxChars = 2048): StderrRingBuffer {
  let buf = '';
  let isCut = false;
  return {
    append(text: string): void {
      if (!text) return;
      const lineStart = buf.lastIndexOf('\n') + 1;
      buf = buf.slice(0, lineStart) + linesAsTheyStand(buf.slice(lineStart) + text);
      if (buf.length > maxChars) {
        buf = lastChars(buf, maxChars);
        isCut = true;
      }
    },
    tail(most = maxChars): string {
      const kept = lastChars(buf, most);
      const lines = isCut || kept.length < buf.length ? kept.slice(kept.indexOf('\n') + 1).trim() : '';
      return Bun.stripANSI(lines || kept).replaceAll('\r', '').trim();
    },
  };
}

/** How long to wait at most for the last words of a program: what it started can keep its output open. */
const LAST_WORDS_MS = 1_000;

/** Waits until `reading` has read all that a program wrote before it ended, which can arrive after its end. */
export function lastWordsRead(reading: Promise<unknown>): Promise<void> {
  return doneOrAborted(reading, AbortSignal.timeout(LAST_WORDS_MS));
}

/**
 * Format mid-thread handoff context (`systemPrompt` + prior `history`) for external CLI harnesses
 * that do not accept structured message arrays on session creation.
 */
export function formatHandoffPrefix(
  sessionOpts: Pick<DriverSessionOptions, 'systemPrompt' | 'history' | 'historyTokens'>,
): string {
  const sections: string[] = [];
  if (sessionOpts.systemPrompt?.trim()) {
    sections.push(`<system_context>\n${sessionOpts.systemPrompt.trim()}\n</system_context>`);
  }
  const { recent } = newestWithin(sessionOpts.history ?? [], sessionOpts.historyTokens ?? HISTORY_AS_TEXT.initial);
  if (recent.length > 0) {
    const text = recent.map(({ role, content }) => `${role.toUpperCase()}: ${content}`).join('\n\n');
    sections.push(`<prior_conversation_handoff>\n${text}\n</prior_conversation_handoff>`);
  }
  return sections.length > 0 ? `${sections.join('\n\n')}\n\n` : '';
}

const CHARS_PER_TOKEN = 4;
/** Less of a message than this tells nothing. */
const LEAST_CHARS = 200;

/** The newest messages with text that fit, the oldest of them cut at its end. `from`: where in the list they begin. */
export function newestWithin<M extends { readonly content: string }>(
  messages: readonly M[],
  tokens: number,
): { readonly recent: readonly M[]; readonly from: number } {
  const recent: M[] = [];
  let left = tokens * CHARS_PER_TOKEN;
  let from = messages.length;
  while (from > 0 && left >= LEAST_CHARS) {
    from -= 1;
    const message = messages[from]!;
    if (!message.content.trim()) continue;
    recent.unshift(message.content.length > left ? { ...message, content: `${firstChars(message.content, left)}…` } : message);
    left -= message.content.length;
  }
  return { recent, from };
}

export const MAX_DRIVER_ERROR_CHARS = 512;

/**
 * Normalize and validate multi-repo `additionalWorkspaceRoots` against `cwd`:
 * trims, rejects NUL bytes and leading-dash flag-injection strings, resolves against `cwd`,
 * and deduplicates against `cwd` and repeated entries.
 */
export function normalizeAdditionalWorkspaceRoots(
  cwd: string,
  additionalWorkspaceRoots?: readonly string[] | undefined,
): string[] {
  if (!additionalWorkspaceRoots || additionalWorkspaceRoots.length === 0) return [];
  const primary = resolve(cwd);
  const seen = new Set<string>([primary]);
  const out: string[] = [];
  for (const raw of additionalWorkspaceRoots) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) continue;
    if (trimmed.includes('\0')) {
      throw new Error('Invalid additionalWorkspaceRoot: NUL byte not permitted');
    }
    if (trimmed.startsWith('-')) {
      throw new Error(`Invalid additionalWorkspaceRoot "${trimmed}": path must not start with "-"`);
    }
    const normalized = resolve(primary, trimmed);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

/** What a program, its connection or its sign-in says went wrong, at a length that fits in a message. */
export function sanitizeDriverErrorText(raw: unknown, maxChars = MAX_DRIVER_ERROR_CHARS): string {
  const str = (raw instanceof Error ? raw.message : String(raw ?? '')).trim();
  const limit = Math.max(16, maxChars);
  return str.length <= limit ? str : `${firstChars(str, limit - 3)}...`;
}

/** Drain a child stderr/stdout stream quietly (optionally capturing a bounded tail into `ringBuffer`) so OS pipe buffers never deadlock. Cancels the reader immediately when `signal` aborts so inherited pipe FDs never leak locks/closures. */
export async function drainStream(
  stream?: ReadableStream<Uint8Array>,
  ringBuffer?: StderrRingBuffer,
  signal?: AbortSignal,
): Promise<void> {
  if (!stream) return;
  const reader = stream.getReader();
  const decoder = ringBuffer ? new TextDecoder() : null;
  let cancelPromise: Promise<void> | null = null;
  const cancelOnce = (): Promise<void> => {
    if (!cancelPromise) {
      cancelPromise = reader.cancel().catch(() => {});
    }
    return cancelPromise;
  };
  const onAbort = (): void => {
    void cancelOnce();
  };
  if (signal) {
    if (signal.aborted) {
      await cancelOnce();
      reader.releaseLock();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    while (!signal?.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && ringBuffer && decoder) {
        ringBuffer.append(decoder.decode(value, { stream: true }));
      }
    }
  } catch {
    // stream closed on kill or cancelled on abort
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    await cancelOnce();
    reader.releaseLock();
  }
}
