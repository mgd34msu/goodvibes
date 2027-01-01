import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { firstChars, PROGRAM_NAMES, programBusy, programClosed, programEnded, programStopping, signInNeededText, type ApprovalQuestion, type AttachmentRecord, type DriverId, type DriverStatusRecord, type RiskClass } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import type { TurnInputParty } from '@goodvibes/policy';
import {
  backgroundWorkLabel,
  buildAcpHarnessEnv,
  buildClaudeHarnessEnv,
  createStderrRingBuffer,
  doneOrAborted,
  drainStream,
  endedWithProgram,
  extractHarnessApprovalTargets,
  formAsQuestions,
  formatHandoffPrefix,
  readOnlyFoldersNote,
  isPathWithinAnyBindRoot,
  lastWordsRead,
  END_UNTOLD,
  LEFT_RUNNING,
  NdjsonLineBuffer,
  partitionWorkspaceBinds,
  programCommand,
  askQuestions,
  questionRequest,
  resolveEffectiveHarnessRiskClass,
  resolveHarnessBinary,
  mergeSessionList,
  readTaskList,
  sanitizeMcpServers,
  ShellCommands,
  showTaskList,
  SteerNotPossibleError,
  sessionAutonomyLevel,
  spawnExternalProgram,
  ProgramNotInstalledError,
  ProgramSignInNeededError,
  PROGRAM_STOP_GRACE_MS,
  resolveSafeProbeCwd,
  tooLargeText,
  unshownQuestionNote,
  type AgentDriver,
  type DriverApprovalRequest,
  type DriverCallOutcome,
  type DriverChoice,
  type DriverCommand,
  type DriverModelList,
  type DriverSession,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnResult,
  type DriverTurnUsage,
  type DriverUsageLimits,
  type DriverUsageWindow,
  type OptionValue,
  type ProgramQuestion,
  type SteeredMessage,
  type StoredConversations,
} from '@goodvibes/driver-core';
import { readJsonLine, removeTree, stopChildGracefully, TooLargeError, type spawnContainedProcess, type TooLargeMessage } from '@goodvibes/sandbox';
import type { AcpAgentTraits } from './agent-traits.ts';
import { readClientFile } from './client-files.ts';
import { acpChildEnvironment, acpConnectionParty } from './connection-party.ts';
import { FilesBeforeEdits } from './edit-lines.ts';
import { AcpHostError, parseAcpAgentCommandEnv } from './manager.ts';
import { serverOverStdio, withoutServersNote } from './mcp-over-stdio.ts';
import { type AcpHelper, type AcpPromptFailure, OpenTurn } from './open-turn.ts';
import { AcpPermissionWire } from './permission-wire.ts';
import {
  acpAllowResponse,
  acpDiffPaths,
  acpLevelAllows,
  acpLevelNote,
} from './level-modes.ts';
import { acpGoesOnByItself, AcpOwnReplies, endedHelper, NO_LONG_WORK, type AcpOwnReply } from './unprompted-replies.ts';
import { acpPromptBlocks } from './prompt-blocks.ts';
import {
  ACP_AUTH_REQUIRED_CODE,
  ACP_CHILD_FORCED_EXIT_MS,
  ACP_CHILD_GRACE_MS,
  acpInitializeParams,
  AcpRequestError,
  acpSuggestedPrompt,
  acpUnfinishedReason,
  antigravityTakesPromptsWhileBusy,
  asRecord,
  mapAcpKindToRiskClass,
  mapAcpUsage,
  messageChunkText,
  permissionOutcomeFor,
  permissionScopesFor,
  usageWithPrompt,
  wellFormedPermissionOptions,
  type AcpPermissionResponseResult,
} from './protocol.ts';
import {
  answerFromVersion2,
  endFromVersion2,
  permissionFromVersion2,
  ReportsFromVersion2,
  requestToVersion2,
  setupFromVersion2,
  speaksVersion2,
} from './protocol-v2.ts';
import { hasRawInputCommandPayload, hasRawInputWritePayload, runnerCeilingRefusal, type AcpRunnerCeilingTask } from './runner-ceiling.ts';
import { AcpSessionSettings } from './session-settings.ts';
import { MODEL_LIST_FOLDER, openAcpConversations } from './stored-conversations.ts';
import {
  acpCallOutcome,
  acpFinalStatus,
  acpPlannedChange,
  acpRequestToolCall,
  acpToolOutput,
  acpToolResultChanged,
  antigravityInput,
  commandInTitle,
  commandOf,
  filesToEdit,
  mergeAcpToolCall,
  writtenBy,
  type AcpToolCallState,
} from './tool-display.ts';
import { joinWriteTargets, writesOnlyInside, writeTargets } from './write-targets.ts';
import { unrefTimer } from '@goodvibes/contracts';

export {
  ACP_AUTH_REQUIRED_CODE,
  ACP_CHILD_FORCED_EXIT_MS,
  ACP_CHILD_GRACE_MS,
  ACP_PROTOCOL_VERSION,
  acpInitializeParams,
  AcpRequestError,
  extractAcpPlainText,
  mapAcpKindToRiskClass,
  mapAcpUsage,
  mapPermissionOutcome,
  messageChunkText,
  PERMISSION_OPTIONS,
  permissionOutcomeFor,
  wellFormedPermissionOptions,
  type AcpPermissionOption,
  type AcpPermissionOptionKind,
  type AcpPermissionResponseResult,
} from './protocol.ts';
export type { AcpAgentTraits, AcpProgramTraits, AcpReportFilter } from './agent-traits.ts';
export type { AcpHelper, AcpLongWork, AcpPromptFailure, AcpPromptWatch, AcpUnseenWork } from './open-turn.ts';
export type { AcpToolCallState } from './tool-display.ts';
export {
  AcpPermissionWire,
  MAX_PENDING_PERMISSION_ASKS,
  type AcpPermissionHandle,
  type AcpPermissionWireOptions,
  type AcpPermissionWriteResult,
  type AcpWireScope,
} from './permission-wire.ts';
export {
  ACP_KIND_TOOLS,
  ACP_PATH_INPUT_KEYS,
  hasRawInputCommandPayload,
  hasRawInputWritePayload,
  runnerCeilingRefusal,
  type AcpRunnerCeilingTask,
  type AcpToolCallCeilingInput,
} from './runner-ceiling.ts';
export {
  ACP_STARTED_FOR_ENV,
  acpChildEnvironment,
  acpConnectionParty,
} from './connection-party.ts';
export { AcpAccounts, type AcpAccountsOptions } from './sign-in.ts';
export {
  createAcpStdioHost,
  type AcpHostFileChange,
  type AcpHostPermissionRequest,
  type AcpHostHistoryPart,
  type AcpHostToolUpdate,
  type AcpHostTurnHandler,
  type AcpPromptOutcome,
  type AcpStdioHostHandle,
  type AcpToolKind,
} from './agent.ts';
export {
  ACP_HOST_ERROR_STAGES,
  AcpHostError,
  AcpHostService,
  AcpManager,
  getDefaultAcpAgentCommand,
  HOSTED_ACP_STATES,
  parseAcpAgentCommandEnv,
  registerSelfAcpAgentCommand,
  type AcpHostErrorStage,
  type AcpSubagentTaskRequest,
  type HostedAcpSessionEntry,
  type HostedAcpState,
} from './manager.ts';
export {
  DynamicAcpRegistry,
  FIRST_PARTY_ACP_ADAPTERS,
  MAX_ACP_REGISTRY_MANIFEST_BYTES,
  type AcpAdapterCapabilitiesHint,
  type AcpRegistryAgentDescriptor,
  type AcpRegistryEntryInput,
  type AcpRegistryFetchResult,
  type AcpRegistryRejectedEntry,
  type DynamicAcpLaunchOptions,
  type DynamicAcpRegistryOptions,
} from './registry.ts';

export interface AcpSubprocessLike {
  readonly pid?: number | undefined;
  readonly stdin: { write(data: string | Uint8Array): unknown; flush?: () => unknown; end?: () => unknown };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr?: ReadableStream<Uint8Array> | undefined;
  readonly exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
}

export type AcpSpawnFn = (
  cmd: readonly string[],
  opts: { readonly cwd: string; readonly env: Record<string, string> },
) => AcpSubprocessLike;

export interface AcpDriverOptions {
  readonly id?: DriverId | undefined;
  readonly displayName?: string | undefined;
  readonly command?: readonly string[] | undefined;
  /** The agent's own option for an additional folder, given once for each. Most agents have none. */
  readonly addDirFlag?: string | false | undefined;
  /** The user's variables for the program; those of GoodVibes itself without it. */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly extraEnv?: Record<string, string> | undefined;
  readonly extraStripEnv?: readonly string[] | undefined;
  readonly extraRoBinds?: readonly string[] | undefined;
  readonly extraRwBinds?: readonly string[] | undefined;
  readonly buildEnv?: ((baseEnv: Readonly<Record<string, string | undefined>>, partyEnv: Record<string, string>) => Record<string, string>) | undefined;
  readonly spawnImpl?: AcpSpawnFn | undefined;
  readonly spawnContainedImpl?: typeof spawnContainedProcess | undefined;
  /** A managed policy that requires OS containment: the program is contained, or it does not start. */
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  /** Where running programs are recorded, so that the next daemon start can stop ones left behind. */
  readonly stateDir?: string | undefined;
  readonly runnerCeiling?: AcpRunnerCeilingTask | undefined;
  /** Sign-in method to use before the session is set up, for an agent that must be told up front. */
  readonly signInFirst?: string | undefined;
  readonly onStarted?: ((program: AcpSubprocessLike) => void) | undefined;
  /** Called when a session was set up, and when the agent says that it needs a sign-in. */
  readonly onSignInSeen?: ((isSignedIn: boolean) => void) | undefined;
  /** Called with the agent's answer to the opening message. An error it throws ends the start. */
  readonly onInitialized?: ((answer: Readonly<Record<string, unknown>>) => void) | undefined;
  /**
   * Takes the page the agent wants opened to sign in. Without it, the start or the turn ends because
   * a sign-in is needed. An error it throws ends the program.
   */
  readonly onSignInLink?: ((url: string) => void) | undefined;
  /** Whether a stored conversation can go on here. When it cannot, a new one gets the history. */
  readonly canReopen?: ((sessionId: string) => boolean) | undefined;
  /** Waited for before the first prompt to the program. The signal ends the wait with the turn. */
  readonly beforeFirstPrompt?: ((stopped: AbortSignal) => Promise<void>) | undefined;
  /** What to say about a program that ended by itself; the code is unknown when it came too late. */
  readonly exitError?: ((code: number | undefined) => Error | undefined) | undefined;
  /** Called with the models a session says it offers and what can be set for them, and the one it is on. */
  readonly onModels?: ((offer: DriverModelList, current: string | undefined) => void) | undefined;
  /** The model to begin on when none was chosen. Asked once the session's own list is known. */
  readonly defaultModel?: ((isReopened: boolean) => string | undefined) | undefined;
  /** The session is only opened to read its models: no sign-in is started, and it is deleted again. */
  readonly onlyListsModels?: boolean | undefined;
  /** The mode in which the agent reviews its own requests: it is put in it at High, and in `default` otherwise. */
  readonly autoMode?: string | undefined;
  /** Cancel requests that name another session. Without it they are a helper's and are shown. */
  readonly cancelOtherSessions?: boolean | undefined;
  /** The agent's work goes on after its reply: show what it asks then, and keep open requests. */
  readonly lateRequests?: boolean | undefined;
  /**
   * End a turn when the agent has sent nothing for this long while no tool runs and no request is open.
   * The program is replaced before the next turn.
   */
  readonly silenceLimitMs?: number | undefined;
  readonly beforeStart?: ((options: DriverSessionOptions) => Promise<void> | void) | undefined;
  readonly traits?: AcpAgentTraits | undefined;
}

interface PendingReq {
  readonly resolve: (val: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer?: ReturnType<typeof setTimeout> | undefined;
  readonly onSettle?: (() => void) | undefined;
}

/**
 * A permission request that is really a question: it comes as an interaction, or its options are
 * neither approve nor decline. The answer is the chosen option's id.
 */
function antigravityQuestion(
  toolCallId: string | undefined,
  toolCall: Readonly<Record<string, unknown>> | null,
  rawOptions: unknown,
): { readonly question: ApprovalQuestion; readonly optionIds: readonly string[] } | undefined {
  const options = (Array.isArray(rawOptions) ? rawOptions : []).map(asRecord);
  const isQuestion = Boolean(toolCallId?.startsWith('interaction_'))
    || !options.some((o) => /^(?:allow|reject)_/.test(String(o?.['kind'] ?? '')));
  const optionIds = options.map((o) => (typeof o?.['optionId'] === 'string' ? o['optionId'] : ''));
  if (!isQuestion || optionIds.length === 0 || optionIds.some((id) => !id.trim()) || new Set(optionIds).size !== optionIds.length) {
    return undefined;
  }
  const title = typeof toolCall?.['title'] === 'string' ? toolCall['title'].trim() : '';
  return {
    optionIds,
    question: {
      question: title || 'Which of these should the agent go on with?',
      options: options.map((o, i) => {
        const name = typeof o?.['name'] === 'string' ? o['name'].trim() : '';
        return { label: name || optionIds[i]! };
      }),
    },
  };
}

/** Reports that show the prompt has arrived. Others may come at any time. */
const PROMPT_ACTIVITY: ReadonlySet<string> = new Set([
  'user_message_chunk',
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
]);

const MAX_ACP_ERROR_CHARS = 512;
/** Of a line on stderr that has not ended yet. A sign-in address has at most half of this. */
const MAX_SIGN_IN_LINE_CHARS = 32_768;
/** An agent that has not said that it can reopen a conversation may leave the request for it unanswered. */
const UNANNOUNCED_REQUEST_MS = 15_000;
/** For what is asked beside the replies of an agent that has started. */
const SIDE_REQUEST_MS = 15_000;
const ACP_LATE_MODELS_MS = 5_000;
const ACP_DELETE_TIMEOUT_MS = 5_000;
/** A reply between two turns that does not end is handed over after this long. */
const LATE_REPLY_QUIET_MS = 2 * 60_000;
/** A command that has reported nothing for this long no longer keeps its program from being closed. */
const LEFT_COMMAND_MS = 30 * 60_000;
/** How long the helpers read last are shown before they are read again. */
const HELPERS_CURRENT_MS = 2_000;

function sanitizeDriverErrorText(raw: unknown): string {
  const str = (raw instanceof Error ? raw.message : String(raw ?? '')).trim();
  return str.length <= MAX_ACP_ERROR_CHARS ? str : `${firstChars(str, MAX_ACP_ERROR_CHARS - 3)}...`;
}

function normalizeAcpUsageLimits(driverId: DriverId, raw: unknown): DriverUsageLimits | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const rawWindows = Array.isArray(rec['windows']) ? rec['windows'] : [];
  const windows: DriverUsageWindow[] = [];
  for (const item of rawWindows) {
    const w = asRecord(item);
    if (!w) continue;
    const label = typeof w['label'] === 'string' && w['label'].trim() ? w['label'].trim() : undefined;
    const usedRaw = typeof w['usedPct'] === 'number'
      ? w['usedPct']
      : typeof w['usedPercent'] === 'number'
        ? w['usedPercent']
        : typeof w['utilization'] === 'number'
          ? (w['utilization'] <= 1 ? w['utilization'] * 100 : w['utilization'])
          : undefined;
    if (!label || usedRaw === undefined || !Number.isFinite(usedRaw)) continue;
    const usedPct = Math.max(0, Math.min(100, Math.round(usedRaw)));
    const durationMinutes = typeof w['durationMinutes'] === 'number' && Number.isFinite(w['durationMinutes']) && w['durationMinutes'] > 0
      ? Math.round(w['durationMinutes'])
      : undefined;
    const resetsAt = typeof w['resetsAt'] === 'string' && w['resetsAt'].trim()
      ? w['resetsAt'].trim()
      : undefined;
    windows.push({
      label,
      usedPct,
      ...(durationMinutes !== undefined ? { durationMinutes } : {}),
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    });
  }
  const available = rec['available'] === true || windows.length > 0;
  if (!available) return undefined;
  const tier = typeof rec['tier'] === 'string' && rec['tier'].trim() ? rec['tier'].trim() : undefined;
  const summary = typeof rec['summary'] === 'string' && rec['summary'].trim()
    ? firstChars(rec['summary'].trim(), 240)
    : windows.length > 0
      ? windows.map((w) => `${w.label}: ${w.usedPct}%`).join(' · ')
      : undefined;
  return {
    driverId,
    available: true,
    ...(rec['partial'] === true ? { partial: true } : {}),
    ...(tier ? { tier } : {}),
    ...(summary ? { summary } : {}),
    windows,
  };
}

/** What is looked for when no agent is chosen. */
const ANY_AGENT = 'acp';

function findProgram(name: string, env: Record<string, string>, cwd?: string): string {
  const found = resolveHarnessBinary(name, { env, ...(cwd ? { cwd } : {}) });
  if (found) return found;
  throw new Error(name === ANY_AGENT
    ? 'No ACP agent is chosen. Choose one, or add one in the settings of the programs.'
    : `There is no program "${name}" on this computer. Install it, or add its folder to the search path (PATH).`);
}

function isAcpMethodUnsupportedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /method not found|-32601|not supported|unsupported|not implemented|unknown method/i.test(msg);
}

/**
 * Full Agent Client Protocol (ACP) stdio NDJSON JSON-RPC 2.0 client driver:
 * - Starts the agent with the user's own environment (contained only when a managed policy requires it)
 * - Enforces `AcpPermissionWire` synchronous pre-write fence & deterministic `runnerCeilingRefusal`
 * - Validates permission options strictly via `wellFormedPermissionOptions` + `permissionOutcomeFor`
 * - Supports `initialize` (15s timeout), `authenticate` when the agent asks for it, `session/resume` fallback to `session/new`,
 *   `session/set_config_option` (`model` + `thought_level`) + fallback `session/set_model`,
 *   capability-negotiated `session/steer` and `session/usage` / `usage/probe`,
 *   `agent_thought_chunk`, `tool_call`/`tool_call_update`, bounded 64 KiB output capture,
 *   and `stopChildGracefully` teardown.
 */
export class AcpAgentDriver implements AgentDriver {
  readonly id: DriverId;
  readonly displayName: string;
  readonly capabilities = {
    streaming: true,
    tools: true,
    steer: true,
    rollback: false,
    usageProbe: true,
  } as const;

  private lastUsageLimits: DriverUsageLimits | undefined;
  private activeUsageProbers = new Set<() => Promise<DriverUsageLimits | undefined>>();

  constructor(private readonly options: AcpDriverOptions = {}) {
    this.id = options.id ?? 'acp';
    this.displayName = options.displayName ?? 'ACP Agent';
  }

  async probeUsage(): Promise<DriverUsageLimits> {
    for (const prober of [...this.activeUsageProbers].reverse()) {
      try {
        const live = await prober();
        if (live?.available) {
          this.lastUsageLimits = live;
          return live;
        }
      } catch {
        // Fall through to cached or unavailable fallback
      }
    }
    if (this.lastUsageLimits?.available) {
      return this.lastUsageLimits;
    }
    return {
      driverId: this.id,
      available: false,
      summary: `${this.displayName} does not advertise usage probe capability`,
      windows: [],
    };
  }

  command(): readonly string[] {
    if (this.options.command && this.options.command.length > 0) {
      return this.options.command;
    }
    const fromEnv =
      parseAcpAgentCommandEnv(process.env['ACP_AGENT_CMD'])
      ?? parseAcpAgentCommandEnv(process.env['GOODVIBES_ACP_COMMAND']);
    return fromEnv && fromEnv.length > 0 ? fromEnv : [ANY_AGENT];
  }

  /** What the agent alone is given besides the user's own environment. */
  ownVariables(): Readonly<Record<string, string>> {
    return this.options.extraEnv ?? {};
  }

  /** The agent's environment when it is not started for a conversation. */
  environment(): Record<string, string> {
    return buildAcpHarnessEnv(this.options.env ?? process.env, this.options.extraEnv);
  }

  /** Where the agent's program is. */
  program(): string {
    const name = this.command()[0] ?? ANY_AGENT;
    return this.options.spawnImpl ? name : findProgram(name, this.environment());
  }

  /** Starts the agent for something other than a conversation. */
  startProgram(): AcpSubprocessLike {
    const argv = [this.program(), ...this.command().slice(1)];
    const env = this.environment();
    const cwd = resolveSafeProbeCwd();
    if (this.options.spawnImpl) return this.options.spawnImpl(argv, { cwd, env });
    return this.withPipes(spawnExternalProgram(argv, {
      cwd,
      env,
      driverId: this.id,
      requireOsContainment: this.options.requireOsContainment,
      stateDir: this.options.stateDir,
      spawnContainedImpl: this.options.spawnContainedImpl,
    }));
  }

  private withPipes(handle: ReturnType<typeof spawnExternalProgram>): AcpSubprocessLike {
    const { pid, stdin, stdout, stderr, exited } = handle;
    if (!stdin || !stdout) {
      try { handle.kill(); } catch { /* ignore */ }
      throw new Error(`ACP driver "${this.id}" failed to open stdio pipes`);
    }
    return { pid, stdin, stdout, stderr, exited, kill: (signal) => handle.kill(signal) };
  }

  async probeStatus(): Promise<DriverStatusRecord> {
    const cmd = this.command();
    const bin = cmd[0] ?? ANY_AGENT;
    const found = this.options.spawnImpl
      ? bin
      : resolveHarnessBinary(bin, { env: this.options.env });
    return {
      id: this.id,
      displayName: this.displayName,
      installed: Boolean(found),
      authenticated: Boolean(found),
      ...(found ? { binaryPath: found } : {}),
      models: [],
      capabilities: this.capabilities,
    };
  }

  /** Asks the agent for its models by opening a session, in an empty folder, that nothing is sent to. */
  async probeModels({ signal }: ProgramQuestion = {}): Promise<DriverModelList> {
    return this.modelsOfSession(ACP_LATE_MODELS_MS, signal);
  }

  /** Opens a session, in an empty folder, and ends it. Throws when the agent needs a sign-in for that. */
  async openConversation(signal: AbortSignal): Promise<void> {
    await this.modelsOfSession(0, signal);
  }

  private async modelsOfSession(waitForModelsMs: number, startSignal: AbortSignal | undefined): Promise<DriverModelList> {
    let list: DriverModelList = { models: [] };
    let gotModels: () => void = () => {};
    const listed = new Promise<void>((done) => { gotModels = done; });
    const asking = new AcpAgentDriver({
      ...this.options,
      onlyListsModels: true,
      signInFirst: undefined,
      // Kilo keeps its sessions in a database; this one is not to appear there.
      extraEnv: { ...this.options.extraEnv, KILO_DB: ':memory:' },
      onModels: (offered) => {
        list = mergeSessionList(list, offered);
        if (list.models.length > 0) gotModels();
      },
    });
    const cwd = await mkdtemp(join(tmpdir(), MODEL_LIST_FOLDER));
    try {
      const session = await asking.startSession({ sessionId: 'models', cwd, startSignal });
      if (list.models.length === 0 && waitForModelsMs > 0) {
        // Some agents read their list only after the session has been set up.
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([listed, new Promise<void>((done) => { timer = setTimeout(done, waitForModelsMs); })]);
        clearTimeout(timer);
      }
      await session.stop();
      return list;
    } catch (err) {
      const cause = err instanceof AcpHostError ? err.causeError : err;
      if (cause instanceof ProgramSignInNeededError || (cause instanceof AcpRequestError && cause.code === ACP_AUTH_REQUIRED_CODE)) {
        throw new ProgramSignInNeededError(`${this.displayName} is not signed in.`);
      }
      throw err;
    } finally {
      await removeTree(cwd);
    }
  }

  async openConversations({ cwd, signal }: ProgramQuestion & { readonly cwd?: string | undefined } = {}): Promise<StoredConversations> {
    if (!this.options.spawnImpl && !resolveHarnessBinary(this.command()[0]!, { env: this.options.env })) {
      throw new ProgramNotInstalledError(`${this.displayName} is not installed.`);
    }
    signal?.throwIfAborted();
    const { proc } = this.launch({ sessionId: 'conversations', cwd: cwd ?? resolveSafeProbeCwd() });
    return openAcpConversations({ program: proc, name: this.displayName, signal });
  }

  /** Starts the program in the folder of a session, with what that session may open. */
  private launch(sessionOpts: DriverSessionOptions) {
    const baseCmd = this.command();
    const rawCombinedAdditional = [
      ...(sessionOpts.additionalWorkspaceRoots ?? []),
      ...(this.options.runnerCeiling?.workingDirectories ?? []),
    ];
    const combinedReadOnlyRoots = [
      ...(sessionOpts.readOnlyWorkspaceRoots ?? []),
      ...(this.options.runnerCeiling?.readOnlyWorkspaceRoots ?? []),
    ];
    const level = sessionAutonomyLevel(sessionOpts);
    const folderMarks = partitionWorkspaceBinds(
      sessionOpts.cwd,
      rawCombinedAdditional,
      combinedReadOnlyRoots.length > 0 ? combinedReadOnlyRoots : undefined,
    );
    const initialWorkspaceBinds = partitionWorkspaceBinds(
      sessionOpts.cwd,
      rawCombinedAdditional,
      combinedReadOnlyRoots.length > 0 ? combinedReadOnlyRoots : undefined,
      level === 'off',
    );
    const extraWorkspaceRoots = initialWorkspaceBinds.allAdditionalRoots;
    const { addDirFlag } = this.options;
    const cmd: readonly string[] = addDirFlag
      ? [...baseCmd, ...extraWorkspaceRoots.flatMap((dir) => [addDirFlag, dir])]
      : baseCmd;
    const inheritedParty = acpConnectionParty(process.env);
    const extraEnvParty = this.options.extraEnv
      ? acpConnectionParty(this.options.extraEnv)
      : { party: 'owner' as const };
    const effectiveParty: TurnInputParty | undefined =
      sessionOpts.turnInputParty?.party === 'other'
        ? sessionOpts.turnInputParty
        : inheritedParty.party === 'other'
          ? inheritedParty
          : extraEnvParty.party === 'other'
            ? extraEnvParty
            : sessionOpts.turnInputParty;
    const partyEnv = effectiveParty
      ? acpChildEnvironment(effectiveParty, this.options.extraEnv ?? {})
      : (this.options.extraEnv ?? {});
    const userEnv = this.options.env ?? process.env;
    const baseEnv = this.options.buildEnv
      ? this.options.buildEnv(userEnv, partyEnv)
      : sessionOpts.claudeConfigDir?.trim()
        ? buildClaudeHarnessEnv(userEnv, {
            claudeConfigDir: sessionOpts.claudeConfigDir,
            extraOverrides: partyEnv,
          })
        : buildAcpHarnessEnv(userEnv, partyEnv);
    if (this.options.extraStripEnv) {
      const stripUpper = new Set(this.options.extraStripEnv.map((k) => k.toUpperCase()));
      // Never allow extraStripEnv to strip non-owner confinement marker
      stripUpper.delete('GOODVIBES_ACP_STARTED_FOR');
      for (const k of Object.keys(baseEnv)) {
        if (stripUpper.has(k.toUpperCase())) delete baseEnv[k];
      }
    }
    if (partyEnv['GOODVIBES_ACP_STARTED_FOR']) {
      const hasMarkerInBase = Object.keys(baseEnv).some((k) => k.toUpperCase() === 'GOODVIBES_ACP_STARTED_FOR');
      if (!hasMarkerInBase) {
        baseEnv['GOODVIBES_ACP_STARTED_FOR'] = partyEnv['GOODVIBES_ACP_STARTED_FOR'];
      }
    }
    const isNonOwnerSession =
      effectiveParty?.party === 'other'
      || acpConnectionParty(baseEnv).party === 'other';
    const isPlanMode = level === 'off';
    let proc: AcpSubprocessLike;
    try {
      if (this.options.spawnImpl) {
        proc = this.options.spawnImpl(cmd, { cwd: sessionOpts.cwd, env: baseEnv });
      } else {
        const isReadOnlyLaunch = isPlanMode || isNonOwnerSession;
        const activeBinds = partitionWorkspaceBinds(
          sessionOpts.cwd,
          rawCombinedAdditional,
          combinedReadOnlyRoots.length > 0 ? combinedReadOnlyRoots : undefined,
          isReadOnlyLaunch,
        );
        const roGuardRoots = [...combinedReadOnlyRoots, ...activeBinds.roRoots];
        const optionRwBinds: string[] = [];
        const movedRoBinds: string[] = [];
        for (const rwEntry of this.options.extraRwBinds ?? []) {
          if (roGuardRoots.length > 0 && isPathWithinAnyBindRoot(rwEntry, roGuardRoots, sessionOpts.cwd)) {
            movedRoBinds.push(rwEntry);
          } else {
            optionRwBinds.push(rwEntry);
          }
        }
        // Start by the path `probeStatus` finds it at. A stand-in spawner takes made-up names.
        const argv = this.options.spawnContainedImpl ? cmd : [findProgram(cmd[0]!, baseEnv, sessionOpts.cwd), ...cmd.slice(1)];
        proc = this.withPipes(spawnExternalProgram(argv, {
          cwd: sessionOpts.cwd,
          env: baseEnv,
          driverId: this.id,
          requireOsContainment: this.options.requireOsContainment,
          sessionId: sessionOpts.sessionId,
          claudeConfigDir: sessionOpts.claudeConfigDir,
          workspaceRoots: activeBinds,
          extraRoBinds: [
            ...(this.options.extraRoBinds ?? []),
            ...(this.options.runnerCeiling?.extraRoBinds ?? []),
            ...movedRoBinds,
            ...(sessionOpts.attachmentsDir ? [sessionOpts.attachmentsDir] : []),
          ],
          extraRwBinds: [...optionRwBinds, ...(sessionOpts.workingCopiesDir ? [sessionOpts.workingCopiesDir] : [])],
          startsOwnProgram: true,
          stateDir: this.options.stateDir,
          spawnContainedImpl: this.options.spawnContainedImpl,
        }));
      }
    } catch (err) {
      throw new AcpHostError('spawn', err instanceof Error ? err.message : String(err), err);
    }
    this.options.onStarted?.(proc);
    return { proc, baseEnv, level, folderMarks, extraWorkspaceRoots, combinedReadOnlyRoots, isNonOwnerSession };
  }

  async startSession(sessionOpts: DriverSessionOptions): Promise<DriverSession> {
    await this.options.beforeStart?.(sessionOpts);
    const { proc, baseEnv, level, folderMarks, extraWorkspaceRoots, combinedReadOnlyRoots, isNonOwnerSession } = this.launch(sessionOpts);

    const permissionWire = new AcpPermissionWire();
    const { traits } = this.options;
    const { reports, longWork } = traits?.program?.() ?? {};
    const startedAt = Date.now();
    const stderrRing = createStderrRingBuffer();
    const streamAbort = new AbortController();
    let nextId = 1;
    let closed = false;
    let stopping = false;
    let disconnected = false;
    let acpSessionId = '';
    /** What the agent reports, for one that speaks version 2 of the protocol. */
    let version2: ReportsFromVersion2 | undefined;
    /** The prompt a version 2 agent works on. Its answer only says that the agent has it; the end comes as a report. */
    let promptInWork: { readonly id: number; isTaken: boolean; hasBegun: boolean; end?: ReturnType<typeof endFromVersion2> } | undefined;
    const pending = new Map<number, PendingReq>();
    let activeCallbacks: DriverTurnCallbacks | null = null;
    const activeToolCalls = new Map<string, AcpToolCallState>();
    const settings = new AcpSessionSettings({
      name: this.displayName,
      level,
      autoMode: this.options.autoMode,
      isNonOwner: isNonOwnerSession,
      earlierMode: sessionOpts.resumeSessionId ? sessionOpts.resumeMode : undefined,
      decidesOnModels: traits?.decidesOnModels === true,
      hasModelRequest: () => !version2 && !traits?.decidesOnModels,
      request: async (method, params) => {
        const answer = await request(method, { sessionId: acpSessionId, ...params });
        return version2 ? setupFromVersion2(answer) : answer;
      },
      isGone: () => closed || stopping || disconnected,
      onOffer: (offer, current) => {
        if (offer.models.length > 0 || offer.options?.length) this.options.onModels?.(offer, current);
      },
    });
    let activeTurnSignal: AbortSignal | null = null;
    // For late requests: who takes them between turns, and a signal only the user's stop aborts.
    let lastCallbacks: DriverTurnCallbacks | null = null;
    let activeStopSignal: AbortSignal | null = null;
    let activeOutput = '';
    // Whether anything of the running reply has come: until then an error for an answer is a refusal of the prompt.
    let replyBegan = false;
    /** The text before is over, by a call or by the end of a reply. The next one starts a paragraph of its own. */
    let paragraphDue = false;
    /** The message the text last came from, with an agent that says it. */
    let lastMessageId: string | undefined;
    /** What the user wrote into the reply and the agent has not been seen to read, in the order it was sent. `prompt`: it went out as this one of the turn. */
    let unread: Array<{ readonly id: string; readonly prompt?: number }> = [];
    /** The message of the user that the agent repeats just now, in one piece or several. */
    let repeated: { readonly id: unknown } | undefined;
    /** Forms of the agent the user has not answered. */
    let openForms = 0;
    let openTurn: OpenTurn | undefined;
    /** Ends the running turn because the program is gone. */
    let endTurn: ((err: Error) => void) | null = null;
    /** The next message starts the program again: a Stop can leave Antigravity stuck in its prompt. */
    let isReplaced = false;
    /** The program cannot go on with its conversation, so nobody reopens it. */
    let isConversationLost = false;
    /** Commands that went on after their turn; the program is not closed for being idle while one `isExpected`. */
    const leftCommands = new Map<string, { call: AcpToolCallState; heardAt: number; readonly isExpected: boolean }>();
    /** Calls that had no end when their turn was over. The agent may still tell it. */
    const unendedCalls = new Map<string, AcpToolCallState>();
    const shell = new ShellCommands(sessionOpts.onShellCommand);
    let turnStartedAt = Date.now();
    /** What the agent says by itself between two turns, until its reply ends. */
    let lateText = '';
    /** Takes the place of the late text for an agent that is known to go on by itself, once its conversation is open. */
    let ownReplies: AcpOwnReplies | undefined;
    /** Only an agent of version 2 says so. */
    let isAtWork = false;
    /** Ends the turn an agent of version 2 began by itself. */
    let endOwnTurn: ((err: Error | undefined) => void) | undefined;
    let lateTimer: ReturnType<typeof setTimeout> | undefined;
    const deliverLateText = (): void => {
      clearTimeout(lateTimer);
      const text = lateText.trim();
      lateText = '';
      if (text) lastCallbacks?.onLateReply?.(text);
    };
    /**
     * Whether the agent has got to work on its first prompt, or that turn is over. A message for the
     * running turn waits for it: right after the start, the agent takes two prompts in any order.
     */
    let hasBegun = false;
    let settleBegun!: () => void;
    const begun = new Promise<void>((resolve) => { settleBegun = resolve; });
    const noteBegun = (): void => {
      hasBegun = true;
      settleBegun();
    };
    let heardAt = 0;
    let pendingAbortedPrompts = 0;
    const abortedPromptDrainWaiters = new Set<() => void>();
    const notifyAbortedPromptDrainWaiters = (): void => {
      if (pendingAbortedPrompts > 0 && !disconnected && !closed && !stopping) return;
      for (const wake of abortedPromptDrainWaiters) wake();
      abortedPromptDrainWaiters.clear();
    };
    const waitForAbortedPromptsDrain = (signal: AbortSignal): Promise<void> => {
      if (pendingAbortedPrompts <= 0 || disconnected || closed || stopping || signal.aborted) {
        return Promise.resolve();
      }
      return new Promise<void>((resolveWait) => {
        const done = (): void => {
          abortedPromptDrainWaiters.delete(done);
          signal.removeEventListener('abort', done);
          resolveWait();
        };
        abortedPromptDrainWaiters.add(done);
        signal.addEventListener('abort', done, { once: true });
      });
    };

    /** Why GoodVibes gave the program up. Every request still open ends with it. */
    let failure: Error | undefined;
    const giveUp = (err: Error): void => {
      if (failure || closed || stopping || disconnected) return;
      failure = err;
      disconnected = true;
      streamAbort.abort();
    };
    /** Looks for the sign-in page in a line that is no message of the protocol. */
    const lookForSignIn = (line: string, from: 'stdout' | 'stderr'): void => {
      try {
        const url = traits?.signInLink?.(line, from);
        if (url === undefined) return;
        if (!this.options.onSignInLink) {
          throw new AcpRequestError(`${this.displayName} asks for a sign-in.`, ACP_AUTH_REQUIRED_CODE);
        }
        this.options.onSignInLink(url);
      } catch (err) {
        giveUp(err instanceof Error ? err : new Error(String(err)));
      }
    };
    /** Why nothing can be sent any more: the program ended, or the session was closed. */
    const goneError = (stage: 'session' | 'prompt'): Error =>
      disconnected && !closed && !stopping
        ? failure ?? new AcpHostError(stage, programEnded(this.displayName, stderrRing.tail()))
        : new AcpHostError(stage, programClosed(this.displayName));

    const writeMsg = (payload: Record<string, unknown>): { readonly ok: true } | { readonly ok: false; readonly error: Error } => {
      if (closed || disconnected) return { ok: false, error: goneError('session') };
      try {
        proc.stdin.write(`${JSON.stringify(payload)}\n`);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err : new Error(String(err)) };
      }
    };

    const request = (
      method: string,
      params: Readonly<Record<string, unknown>>,
      timeoutMs?: number,
      onSettle?: () => void,
      allowWhileStopping?: boolean,
      onAssignedId?: (rpcId: number) => void,
    ): Promise<unknown> => {
      if (closed || disconnected || (stopping && !allowWhileStopping)) {
        onSettle?.();
        return Promise.reject(goneError('session'));
      }
      const id = nextId++;
      onAssignedId?.(id);
      return new Promise<unknown>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        if (timeoutMs && timeoutMs > 0) {
          timer = setTimeout(() => {
            if (pending.delete(id)) {
              onSettle?.();
              reject(new Error(`${this.displayName} did not answer within ${Math.round(timeoutMs / 1000)} seconds (${method}).`));
            }
          }, timeoutMs);
          unrefTimer(timer);
        }
        pending.set(id, { resolve, reject, timer, onSettle });
        if (version2 && method === 'session/prompt') promptInWork = { id, isTaken: false, hasBegun: false };
        const sent = version2
          ? requestToVersion2(method, params, (name) => resolveHarnessBinary(name, { env: baseEnv, cwd: sessionOpts.cwd }) ?? name)
          : { method, params };
        const writeRes = writeMsg({ jsonrpc: '2.0', id, ...sent });
        if (!writeRes.ok && pending.delete(id)) {
          if (timer) clearTimeout(timer);
          onSettle?.();
          reject(writeRes.error);
        }
      });
    };

    /** Settles the prompt of a version 2 agent, once it both has taken it and has come to its end. */
    const endPromptInWork = (): void => {
      if (!promptInWork?.isTaken || !promptInWork.end) return;
      const { id, end } = promptInWork;
      promptInWork = undefined;
      const prompt = pending.get(id);
      if (!prompt) return;
      pending.delete(id);
      prompt.onSettle?.();
      if (end.error) prompt.reject(end.error);
      else prompt.resolve({ stopReason: end.stopReason ?? 'end_turn' });
    };

    const handleServerRequest = async (id: number | string, method: string, sentParams: Record<string, unknown>): Promise<void> => {
      const asksPermission = method === 'session/request_permission' || method === 'request_permission';
      const params = version2 && asksPermission ? permissionFromVersion2(sentParams) : sentParams;
      if ((asksPermission || method === 'elicitation/create') && !activeCallbacks && !isReplaced && pendingAbortedPrompts === 0
        && ownReplies && (longWork || version2 || ownReplies.isWaiting) && ownReplies.keepRequest({
        ask: () => { void handleServerRequest(id, method, sentParams); },
        refuse: () => {
          writeMsg({ jsonrpc: '2.0', id, result: asksPermission ? { outcome: { outcome: 'cancelled' } } : { action: 'cancel' } });
        },
      })) return;
      if (asksPermission) {
        const sentToolCall = asRecord(params['toolCall']);
        const toolCallId = typeof sentToolCall?.['toolCallId'] === 'string' && sentToolCall['toolCallId'].trim()
          ? sentToolCall['toolCallId'].trim()
          : undefined;
        const reqSessionId = typeof params['sessionId'] === 'string' && params['sessionId'].trim()
          ? params['sessionId'].trim()
          : undefined;
        const isForeignSession = Boolean(reqSessionId && acpSessionId && reqSessionId !== acpSessionId);
        // Tool call ids are the session's own, so a helper's request never takes one of our calls.
        const reported = toolCallId && !isForeignSession ? activeToolCalls.get(toolCallId) : undefined;
        const subject = asRecord(params['subject']);
        const runsCommand = subject?.['type'] === 'command';
        const toolCall = acpRequestToolCall(sentToolCall, runsCommand, reported);
        if (toolCallId && toolCall && !isForeignSession) {
          filesBefore.read(toolCallId, filesToEdit(mergeAcpToolCall(reported, toolCall)), true);
        }
        // Observe synchronously BEFORE any sessionId return or await so duplicate rpcIds with mismatched
        // sessionId still trip AcpPermissionWire's single-incarnation fence and invalidate any prior ask.
        const permHandle = permissionWire.observeIncoming(id);
        // Another session on this connection is a helper the agent started.
        if (isForeignSession && this.options.cancelOtherSessions) {
          const cancelledResp: AcpPermissionResponseResult = { outcome: { outcome: 'cancelled' } };
          permHandle.bindDecision(cancelledResp, () => !closed && !stopping);
          permHandle.write(writeMsg, cancelledResp);
          return;
        }

        // Capture active turn callbacks & signal SYNCHRONOUSLY BEFORE any await so stale/replaced turns can never authorize late replies
        const late = this.options.lateRequests === true && !isNonOwnerSession;
        const expectedCallbacks = activeCallbacks ?? (late ? lastCallbacks : null);
        const turnSignal = late ? activeStopSignal : activeTurnSignal;
        const effectiveSignal = turnSignal ? AbortSignal.any([permHandle.signal, turnSignal]) : permHandle.signal;
        const outlivesTurn = late ? { outlivesTurn: true } : {};
        // A late request stays asked after its turn; any other ends with it.
        const sameTurn = (): boolean => late || activeCallbacks === expectedCallbacks;

        let response: AcpPermissionResponseResult;
        try {
          const optionsList = wellFormedPermissionOptions(params['options']);
          // Antigravity asks its questions this way.
          const asked = this.id === 'antigravity' ? antigravityQuestion(toolCallId, toolCall, params['options']) : undefined;
          if (asked && pendingAbortedPrompts === 0 && expectedCallbacks && !effectiveSignal.aborted) {
            const answers = isNonOwnerSession
              ? undefined
              : await askQuestions(
                expectedCallbacks,
                {
                  ...questionRequest({ callId: toolCallId ?? randomUUID(), toolName: 'question', questions: [asked.question] }),
                  ...outlivesTurn,
                },
                effectiveSignal,
              );
            const chosen = asked.optionIds[answers?.[0]?.options[0] ?? -1];
            response = chosen !== undefined && !closed && !stopping && !effectiveSignal.aborted && sameTurn()
              ? { outcome: { outcome: 'selected', optionId: chosen } }
              : { outcome: { outcome: 'cancelled' } };
          } else if (pendingAbortedPrompts > 0 || !expectedCallbacks || !optionsList || effectiveSignal.aborted) {
            response = { outcome: { outcome: 'cancelled' } };
          } else {
            const acpKind = runsCommand ? 'execute' : typeof toolCall?.['kind'] === 'string' ? toolCall['kind'] : undefined;
            const title = typeof toolCall?.['title'] === 'string' && toolCall['title'].trim()
              ? toolCall['title'].trim()
              : (acpKind ?? 'acp_tool');
            // Pass raw `rawInput` and `locations` UNMODIFIED into `runnerCeilingRefusal` so non-plain
            // rawInput / non-array locations fail closed instead of being silently coerced to undefined.
            const rawInputUnknown = toolCall?.['rawInput'];
            const locationsUnknown = toolCall?.['locations'];
            const rawInput = asRecord(rawInputUnknown) ?? undefined;
            const baseRiskClass = mapAcpKindToRiskClass(acpKind);
            const own = this.id === 'antigravity' ? antigravityInput(rawInputUnknown) : undefined;
            const extracted = extractHarnessApprovalTargets({
              toolName: title,
              riskClass: baseRiskClass,
              acpKind,
              command: typeof subject?.['command'] === 'string' ? subject['command'] : own?.command,
              rawInput,
            });
            const command = extracted.primaryCommand ?? commandInTitle(title, acpKind);
            const carriesWritePayload = hasRawInputWritePayload(rawInputUnknown);
            const hasCommands = command !== undefined || hasRawInputCommandPayload(rawInputUnknown);
            const lowerAcpKind = (acpKind ?? '').trim().toLowerCase();
            // Never clobber write/network/admin or write-carrying payloads down to 'exec':
            // PolicyGate fast-paths read-only 'exec' commands in Plan mode, Jev-decides, and
            // skips direct-path inspection in `detectRunByItselfMutation` when effectiveRiskClass === 'exec'.
            const effectiveRiskClass: RiskClass = resolveEffectiveHarnessRiskClass(
              baseRiskClass,
              hasCommands,
              carriesWritePayload,
              { acpKind },
            );

            // 1. The ceiling of a bounded task, when one was given, is checked before anyone is asked.
            //    Pass the original `acpKind` so `runnerCeilingRefusal` enforces the CAPABILITY UNION of
            //    `acpKind` AND any smuggled command/write payloads in `rawInputUnknown` (never kind replacement).
            const ceilingRefusal = this.options.runnerCeiling
              ? runnerCeilingRefusal(this.options.runnerCeiling, {
                kind: acpKind,
                title,
                locations: locationsUnknown as readonly unknown[] | undefined,
                rawInput: rawInputUnknown,
              })
              : null;

            let unverifiableReason = extracted.unverifiableReason;
            if (rawInputUnknown !== undefined && !rawInput) {
              unverifiableReason = 'its input is no list of fields.';
            }
            const targetPaths: string[] = [...extracted.targetPaths];
            const NO_PLACE = 'one of the places it names is no file or folder.';
            if (locationsUnknown !== undefined && locationsUnknown !== null) {
              if (!Array.isArray(locationsUnknown)) {
                unverifiableReason ??= 'the places it names are no list.';
              } else {
                for (const loc of locationsUnknown) {
                  if (typeof loc === 'string') {
                    const trimmedLoc = loc.trim();
                    if (!trimmedLoc) {
                      unverifiableReason ??= NO_PLACE;
                    } else if (!targetPaths.includes(trimmedLoc)) {
                      targetPaths.push(trimmedLoc);
                    }
                  } else {
                    const lr = asRecord(loc);
                    if (!lr) {
                      unverifiableReason ??= NO_PLACE;
                      continue;
                    }
                    let foundAny = false;
                    if ('path' in lr && lr['path'] !== undefined) {
                      if (typeof lr['path'] !== 'string' || !lr['path'].trim()) {
                        unverifiableReason ??= NO_PLACE;
                      } else {
                        const lp = lr['path'].trim();
                        if (!targetPaths.includes(lp)) targetPaths.push(lp);
                        foundAny = true;
                      }
                    }
                    if ('uri' in lr && lr['uri'] !== undefined) {
                      if (typeof lr['uri'] !== 'string' || !lr['uri'].trim()) {
                        unverifiableReason ??= NO_PLACE;
                      } else {
                        const lu = lr['uri'].trim();
                        if (!targetPaths.includes(lu)) targetPaths.push(lu);
                        foundAny = true;
                      }
                    }
                    if (!foundAny) {
                      unverifiableReason ??= NO_PLACE;
                    }
                  }
                }
              }
            }

            const approvalKind: 'command' | 'file-change' | 'tool' =
              effectiveRiskClass === 'exec'
                ? 'command'
                : (lowerAcpKind === 'edit' || lowerAcpKind === 'delete' || lowerAcpKind === 'move' || carriesWritePayload)
                  ? 'file-change'
                  : 'tool';
            // 2. The agent decides what needs asking; only a channel's turn is refused here.
            const driverHardDeny =
              isNonOwnerSession && (effectiveRiskClass !== 'read' || Boolean(unverifiableReason));

            // 3. What the level itself already allows.
            const levelAllows = !isNonOwnerSession && acpLevelAllows({
              level,
              autoMode: this.options.autoMode,
              modes: settings.modes,
              kind: acpKind,
              changesStayInside: () => writesOnlyInside(
                joinWriteTargets(reported?.writes, writeTargets(toolCall)),
                { cwd: sessionOpts.cwd, writable: folderMarks.rwRoots, readOnly: folderMarks.roRoots },
              ),
            });

            if (ceilingRefusal || driverHardDeny) {
              response = permissionOutcomeFor(optionsList, { approved: false, scope: 'once' });
            } else if (levelAllows) {
              response = acpAllowResponse(optionsList);
            } else {
              const callId = toolCallId ?? randomUUID();
              // A file tool may name its action in a field called `command`: its card names the files too.
              const fileTool = ['read', 'search', 'edit', 'delete', 'move'].includes(lowerAcpKind);
              // The input and locations may leave a file out that the change itself names.
              const changed = acpDiffPaths(toolCall);
              const named = [...new Set([...targetPaths, ...changed])];
              const files = named.length === 0 && fileTool && own?.file ? [own.file] : named;
              const change = acpPlannedChange(toolCall, sessionOpts.cwd);
              const shown: Pick<DriverApprovalRequest, 'detail' | 'detailKind'> = command && !(fileTool && files.length > 0)
                ? { detail: command, detailKind: 'command' }
                : change && files.every((file) => changed.includes(file)) ? {} : files.length > 0
                  ? { detail: [...(command ? [command] : []), ...files].join('\n'), detailKind: command ? 'input' : 'files' }
                  : rawInput && Object.keys(rawInput).length > 0
                    ? { detail: JSON.stringify(rawInput, null, 2), detailKind: 'input' }
                    : {};
              const lasting = optionsList.find((option) => option.kind === 'allow_always')?.warning;
              const approvalReq: DriverApprovalRequest = {
                callId,
                toolName: title,
                riskClass: effectiveRiskClass,
                summary: title,
                ...shown,
                change,
                ...(command && own?.folder ? { folder: own.folder } : {}),
                ...(lasting ? { reason: `Before you allow this for the whole conversation: ${lasting}` } : {}),
                kind: approvalKind,
                acpKind,
                command,
                ...(targetPaths.length > 0 ? { targetPaths } : {}),
                rawInput: extracted.normalizedRawInput ?? rawInput,
                ...(unverifiableReason ? { unverifiableReason } : {}),
                scopes: permissionScopesFor(optionsList),
                ...outlivesTurn,
                signal: effectiveSignal,
              };
              const detailed = expectedCallbacks.onApprovalDetailed
                ? await expectedCallbacks.onApprovalDetailed(approvalReq, effectiveSignal)
                : { approved: await expectedCallbacks.onApproval(approvalReq, effectiveSignal), scope: 'once' as const };
              response = effectiveSignal.aborted || closed || stopping || !sameTurn()
                ? { outcome: { outcome: 'cancelled' } }
                : permissionOutcomeFor(optionsList, {
                    approved: detailed.approved,
                    scope: detailed.scope,
                  });
            }
          }
        } catch {
          response = { outcome: { outcome: 'cancelled' } };
        }

        permHandle.bindDecision(
          response,
          () => !closed && !stopping && !effectiveSignal.aborted && sameTurn(),
        );
        permHandle.write(writeMsg, response);
        openTurn?.requestAnswered();
        return;
      }
      if (method === 'elicitation/create') {
        openForms += 1;
        const callbacks = activeCallbacks;
        const turnSignal = activeTurnSignal;
        const stopped = (): boolean => closed || stopping || pendingAbortedPrompts > 0
          || !callbacks || activeCallbacks !== callbacks || !turnSignal || turnSignal.aborted;
        const message = typeof params['message'] === 'string' ? params['message'] : '';
        const form = params['mode'] === 'form' ? formAsQuestions(params['requestedSchema'], message) : undefined;
        // Codex's adapter asks before a server's tool in this way: only Off and Low want that asked.
        const forServerTool = asRecord(params['_meta'])?.['codex_approval_kind'] === 'mcp_tool_call';
        let result: Record<string, unknown> = { action: 'decline' };
        if (stopped() || !callbacks || !turnSignal) {
          result = { action: 'cancel' };
        } else if (isNonOwnerSession || !form) {
          // Declined.
        } else if (typeof form === 'string') {
          callbacks.onNote?.(unshownQuestionNote(this.displayName, message, form));
        } else if (forServerTool && level !== 'off' && level !== 'low') {
          result = { action: 'accept', content: {} };
        } else if (form.questions.length === 0) {
          // Nothing to fill in: a plain yes or no.
          const answer = await callbacks.onApprovalDetailed?.({
            callId: randomUUID(),
            toolName: 'elicitation',
            riskClass: 'network',
            summary: message || `${this.displayName} asks to go on`,
            scopes: ['once'],
            signal: turnSignal,
          }, turnSignal).catch(() => undefined);
          if (stopped()) result = { action: 'cancel' };
          else if (answer?.approved) result = { action: 'accept', content: {} };
        } else {
          const answers = await askQuestions(
            callbacks,
            { ...questionRequest({ callId: randomUUID(), toolName: 'elicitation', questions: form.questions }), summary: form.summary },
            turnSignal,
          ).catch(() => undefined);
          const content = answers ? form.content(answers) : undefined;
          if (stopped()) result = { action: 'cancel' };
          else if (content) result = { action: 'accept', content };
        }
        openForms -= 1;
        writeMsg({ jsonrpc: '2.0', id, result });
        openTurn?.requestAnswered();
        return;
      }
      if (method === 'fs/read_text_file' && traits?.readsFilesThroughUs) {
        const roots = [
          sessionOpts.cwd,
          ...extraWorkspaceRoots,
          ...[sessionOpts.attachmentsDir, sessionOpts.workingCopiesDir].filter((dir) => dir !== undefined),
        ];
        const answer = await readClientFile(params, sessionOpts.cwd, roots).then(
          (result) => ({ result }),
          (err: unknown) => ({
            error: err instanceof AcpRequestError ? { code: err.code, message: err.message } : { code: -32603, message: 'Could not read the file.' },
          }),
        );
        const done = reports?.fileRead(String(params['path']), 'result' in answer);
        if (done) showReport(done);
        writeMsg({ jsonrpc: '2.0', id, ...answer });
        return;
      }
      writeMsg({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported client method: ${method}` } });
    };

    let commands: readonly DriverCommand[] | undefined;
    const noteCommands = (listed: unknown): void => {
      if (!Array.isArray(listed)) return;
      commands = listed.flatMap((entry) => {
        const { name, description } = asRecord(entry) ?? {};
        if (typeof name !== 'string' || !name) return [];
        return [{ name: name.replace(/^\//u, ''), ...(typeof description === 'string' && description ? { description } : {}) }];
      });
    };

    const isAsking = (): boolean => permissionWire.pendingCount > 0 || openForms > 0;

    /** Takes a report that comes while no turn runs. */
    const noteLateReport = (update: Readonly<Record<string, unknown>>): void => {
      if (isReplaced) return;
      if (ownReplies) {
        const callId = String(update['toolCallId'] ?? '');
        const call = activeToolCalls.get(callId);
        if (!call) {
          ownReplies.keep(update);
          return;
        }
        // A step of the reply before.
        const now = mergeAcpToolCall(call, update);
        activeToolCalls.set(callId, now);
        if (!acpFinalStatus(call.status) && acpFinalStatus(now.status)) ownReplies.noteEnded(now, true);
        return;
      }
      if (!lastCallbacks) return;
      if (update['sessionUpdate'] === 'usage_update') deliverLateText();
      if (update['sessionUpdate'] !== 'agent_message_chunk') return;
      lateText += messageChunkText(update);
      clearTimeout(lateTimer);
      lateTimer = setTimeout(deliverLateText, LATE_REPLY_QUIET_MS);
      unrefTimer(lateTimer);
    };

    const noteCommand = (callId: string, call: AcpToolCallState, startedAt = call.startedAt): void => {
      const status = acpFinalStatus(call.status);
      // An agent may leave out what kind of call it is, and may still say it until the call has ended.
      if (call.kind !== 'execute' && (call.kind !== undefined || !status)) return;
      shell.note(callId, { text: commandOf(call), folder: antigravityInput(call.rawInput).folder }, startedAt);
      if (status) shell.end(callId, status === 'done', () => writtenBy(call));
    };

    const filesBefore = new FilesBeforeEdits(sessionOpts.cwd);

    const tellLate = (callId: string, outcome: DriverCallOutcome): void => {
      try { sessionOpts.onLateResult?.({ callId, ...outcome }); } catch { /* isolate observer callback error */ }
    };

    /** Takes a report about a call of an earlier turn that had not ended with it. */
    const isOfEarlierCall = (update: Readonly<Record<string, unknown>>): boolean => {
      const callId = String(update['toolCallId'] ?? '');
      const left = leftCommands.get(callId);
      const before = left?.call ?? unendedCalls.get(callId);
      if (!before) return false;
      if (!left && activeCallbacks && update['sessionUpdate'] === 'tool_call') {
        // The agent gives the ids of an earlier turn again.
        unendedCalls.delete(callId);
        return false;
      }
      const call = mergeAcpToolCall(before, update);
      if (left) {
        left.call = call;
        left.heardAt = Date.now();
        noteCommand(callId, call);
      } else unendedCalls.set(callId, call);
      const status = acpFinalStatus(call.status);
      if (status) {
        leftCommands.delete(callId);
        unendedCalls.delete(callId);
        tellLate(callId, acpCallOutcome(call, status, update['error'], sessionOpts.cwd, (path) => filesBefore.of(callId, path)));
        ownReplies?.noteEnded(call, left?.isExpected !== false && !activeCallbacks && !isReplaced);
      }
      return true;
    };

    /** The program is gone, and these with it. */
    const endWithProgram = (callIds: readonly string[]): void => {
      const outcome = endedWithProgram(this.id === 'acp' ? this.displayName : PROGRAM_NAMES[this.id]);
      for (const callId of callIds) tellLate(callId, outcome);
    };
    const endLeftCommands = (): void => {
      const callIds = [...leftCommands.keys()];
      leftCommands.clear();
      unendedCalls.clear();
      endWithProgram(callIds);
    };

    /** The rows of the running turn that say a step still runs. */
    const openRows = new Set<string>();

    /** When the last turn was over. */
    let turnEndedAt = Date.now();
    /** What a helper runs isn't reported by itself. */
    const noteHelper = ({ callId, readRan }: AcpHelper): void => {
      shell.note(callId, { readRan }, activeToolCalls.get(callId)?.startedAt);
    };
    const showHelper = (helper: AcpHelper): void => {
      if (!activeCallbacks) return;
      const { callId, title, isWorking, report } = helper;
      const call = activeToolCalls.get(callId);
      const label = call?.label ?? firstChars(title, 200);
      noteHelper(helper);
      if (!isWorking) shell.end(callId, true, () => report);
      if (isWorking) {
        openRows.add(callId);
        activeCallbacks.onToolCall({ callId, toolName: call?.kind ?? 'tool', label, status: 'running', startedAt: call?.startedAt ?? Date.now() });
        return;
      }
      openRows.delete(callId);
      activeCallbacks.onToolResult(callId, 'done', firstChars(report ?? '', 200) || label, undefined, report
        ? { kind: 'text', text: report }
        : call && acpToolOutput(call, sessionOpts.cwd));
    };

    /** The turn is over. Not every agent says of each step how it ends, so none of these rows stays open for it. */
    const endOpenRows = (how: 'done' | 'error' | 'cancelled'): void => {
      for (const callId of openRows) {
        const call = activeToolCalls.get(callId);
        if (how !== 'done') {
          activeCallbacks?.onToolResult(callId, how, call?.label, how === 'error' ? 'The turn ended first' : undefined);
          continue;
        }
        if (call && !acpFinalStatus(call.status)) unendedCalls.set(callId, call);
        const output = call && acpToolOutput(call, sessionOpts.cwd);
        // Whether a change that was announced has been made isn't known either.
        activeCallbacks?.onToolResult(callId, END_UNTOLD.status, END_UNTOLD.detail, undefined, output?.kind === 'diff' ? undefined : output);
      }
      openRows.clear();
    };

    /** Shows a report in the running turn. */
    const showReport = (update: Readonly<Record<string, unknown>>): void => {
      if (isOfEarlierCall(update) || pendingAbortedPrompts > 0) return;
      if (!activeCallbacks) {
        noteLateReport(update);
        return;
      }
      const kind = String(update['sessionUpdate'] ?? update['type'] ?? '');
      if (kind !== 'tool_call' && kind !== 'tool_call_update') openTurn?.heard(update);
      if (kind === 'usage_update' || kind === 'rate_limit') {
        paragraphDue ||= longWork !== undefined;
        const parsedLimits = normalizeAcpUsageLimits(this.id, update);
        if (parsedLimits) {
          this.lastUsageLimits = parsedLimits;
          activeCallbacks.onUsageLimitsUpdate?.(parsedLimits);
        }
        return;
      }
      if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk' || kind === 'tool_call' || kind === 'tool_call_update' || kind === 'plan') {
        replyBegan = true;
      }
      // Some repeat each message as they come to it, the one that asks for the reply before they begin.
      if (kind === 'user_message_chunk') {
        const isNext = !repeated || repeated.id !== update['messageId'];
        repeated = { id: update['messageId'] };
        const read = isNext && replyBegan ? unread.splice(0, 1) : [];
        if (read.length > 0) activeCallbacks.onTakenIn?.(read.map(({ id }) => id));
      } else {
        repeated = undefined;
      }
      if (kind === 'tool_call' || kind === 'user_message_chunk') paragraphDue = true;
      if (kind === 'agent_message_chunk') {
        const said = messageChunkText(update);
        const { messageId } = update;
        if (said && typeof messageId === 'string') {
          paragraphDue ||= lastMessageId !== undefined && messageId !== lastMessageId;
          lastMessageId = messageId;
        }
        if (said) {
          const text = paragraphDue && activeOutput ? `\n\n${said}` : said;
          paragraphDue = false;
          activeOutput += text;
          activeCallbacks.onDelta(text);
        }
      } else if (kind === 'agent_thought_chunk') {
        const thought = messageChunkText(update);
        if (thought) {
          activeCallbacks.onThinkingDelta?.(thought);
        }
      } else if (kind === 'plan') {
        const steps = readTaskList(update['entries']);
        if (steps) showTaskList(activeCallbacks, 'tasks', steps);
      } else if (kind === 'compaction_update') {
        const { status, error } = update;
        const reason = typeof error === 'string' && error ? error : undefined;
        activeCallbacks.onCompaction?.(status === 'completed' ? 'done' : status === 'failed' || status === 'cancelled' ? 'failed' : 'running', reason);
      } else if (kind === 'notice') {
        const title = typeof update['title'] === 'string' ? firstChars(update['title'].trim(), 1024) : '';
        if (!title) return;
        const text = typeof update['description'] === 'string' ? update['description'].trim() : '';
        const callId = randomUUID();
        const now = Date.now();
        activeCallbacks.onToolCall({ callId, toolName: 'notice', label: title, status: 'done', startedAt: now, finishedAt: now });
        if (text) activeCallbacks.onToolResult(callId, 'done', title, undefined, { kind: 'text', text });
      } else if (kind === 'tool_call' || kind === 'tool_call_update') {
        const callId = String(update['toolCallId'] ?? randomUUID());
        const known = activeToolCalls.get(callId);
        const call = mergeAcpToolCall(known, update);
        activeToolCalls.set(callId, call);
        // Of one that arrives already finished, only the turn is known in which it ran.
        if (!known) noteCommand(callId, call, acpFinalStatus(call.status) ? turnStartedAt : call.startedAt);
        else if (!acpFinalStatus(known.status)) noteCommand(callId, call);
        if (!acpFinalStatus(call.status)) filesBefore.read(callId, filesToEdit(call), false);
        openTurn?.heard(update);
        if (!call.shown) return;
        const prev = known?.shown ? known : undefined;
        const { label: title } = call;
        const toolName = call.kind ?? 'tool';
        const finalStatus = acpFinalStatus(call.status);
        activeCallbacks.onMcpCall?.(callId, {
          toolName: call.title ?? toolName,
          arguments: call.rawInput,
          ...(finalStatus && call.rawOutput !== undefined ? { result: call.rawOutput } : {}),
        });
        if (!finalStatus || (finalStatus === 'done' && openTurn?.holdsRow(callId))) {
          openRows.add(callId);
          activeCallbacks.onToolCall({
            callId,
            toolName,
            label: title,
            status: 'running',
            startedAt: call.startedAt,
          });
          return;
        }
        const reported = prev !== undefined && acpFinalStatus(prev.status) !== undefined;
        if (reported && prev.status === call.status && !acpToolResultChanged(prev, call)) return;
        openRows.delete(callId);
        // A step that arrives already finished was never announced; a result alone would be dropped.
        if (!prev) {
          activeCallbacks.onToolCall({
            callId,
            toolName,
            label: title,
            status: finalStatus,
            startedAt: call.startedAt,
            finishedAt: Date.now(),
          });
        }
        const { detail, error, output } = acpCallOutcome(call, finalStatus, update['error'], sessionOpts.cwd, (path) => filesBefore.of(callId, path));
        activeCallbacks.onToolResult(callId, finalStatus, detail, error, output);
        filesBefore.ended(callId);
      }
    };

    const handleNotification = (method: string, params: Record<string, unknown>): void => {
      if (method === 'session/usage' || method === 'usage/update' || method === 'usage/changed') {
        const parsedLimits = normalizeAcpUsageLimits(this.id, params);
        if (parsedLimits) {
          this.lastUsageLimits = parsedLimits;
          activeCallbacks?.onUsageLimitsUpdate?.(parsedLimits);
        }
        return;
      }
      // Another session on this connection is a helper: what it reports is not this session's.
      const notifSessionId = typeof params['sessionId'] === 'string' && params['sessionId'].trim()
        ? params['sessionId'].trim()
        : undefined;
      if (method !== 'session/update') return;
      if (notifSessionId && acpSessionId && notifSessionId !== acpSessionId) return;
      const reported = asRecord(params['update']) ?? params;
      if (version2 && reported['sessionUpdate'] === 'state_update') {
        const end = endFromVersion2(reported);
        isAtWork = !end;
        if (end) {
          ownReplies?.over(end.error);
          endOwnTurn?.(end.error);
        }
        if (!promptInWork) return;
        if (!end) promptInWork.hasBegun = true;
        // The agent also says it is idle when something in the background has changed.
        else if (promptInWork.isTaken || promptInWork.hasBegun) promptInWork.end = end;
        endPromptInWork();
        return;
      }
      const sent = version2 ? version2.translate(reported) : reported;
      if (!sent) return;
      // The model list can change at any time, also between turns.
      if (sent['sessionUpdate'] === 'config_option_update') {
        settings.report(sent);
        return;
      }
      if (sent['sessionUpdate'] === 'current_mode_update') {
        settings.reportMode(sent['currentModeId']);
        return;
      }
      if (sent['sessionUpdate'] === 'available_commands_update') {
        noteCommands(sent['availableCommands']);
        return;
      }
      if (sent['sessionUpdate'] === 'prompt_suggestions_update') {
        if (sessionOpts.promptSuggestions && lastCallbacks?.promptSuggestions) {
          lastCallbacks.onPromptSuggestion?.(acpSuggestedPrompt(sent['suggestions']));
        }
        return;
      }
      if (activeCallbacks && PROMPT_ACTIVITY.has(String(sent['sessionUpdate']))) noteBegun();
      const update = reports ? reports.report(sent, acpSessionId) : sent;
      if (update) showReport(update);
    };

    const takePending = (id: number): PendingReq | undefined => {
      const asked = pending.get(id);
      pending.delete(id);
      if (asked?.timer) clearTimeout(asked.timer);
      asked?.onSettle?.();
      return asked;
    };

    /** Everything after a line that has no room goes on. Who waits for what was in it hears why it doesn't come. */
    const leaveOut = (line: TooLargeMessage): void => {
      heardAt = Date.now();
      const { answers, asks } = line;
      const reason = tooLargeText(this.displayName, line);
      if (asks !== undefined) writeMsg({ jsonrpc: '2.0', id: asks, error: { code: -32000, message: 'The request is too large.' } });
      if (answers === undefined) activeCallbacks?.onNote?.(reason);
      else takePending(answers)?.reject(new TooLargeError(reason));
    };

    const readLoop = async (): Promise<void> => {
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      const lineBuf = new NdjsonLineBuffer(leaveOut);
      let cancelPromise: Promise<void> | null = null;
      const cancelReaderOnce = (): Promise<void> => {
        if (!cancelPromise) cancelPromise = reader.cancel().catch(() => {});
        return cancelPromise;
      };
      const onStreamAbort = (): void => {
        void cancelReaderOnce();
      };
      if (streamAbort.signal.aborted) {
        await cancelReaderOnce();
        reader.releaseLock();
        return;
      }
      streamAbort.signal.addEventListener('abort', onStreamAbort, { once: true });
      const takeMessage = (parsed: unknown): void => {
        const msg = asRecord(parsed);
        if (!msg) return;
        heardAt = Date.now();
        const id = msg['id'];
        const method = typeof msg['method'] === 'string' ? msg['method'] : undefined;
        if (method && (typeof id === 'number' || typeof id === 'string')) {
          void handleServerRequest(id, method, asRecord(msg['params']) ?? {});
        } else if (method) {
          try {
            handleNotification(method, asRecord(msg['params']) ?? {});
          } catch {
            // Isolate UI/observer callback errors so they cannot tear down the ACP transport readLoop
          }
        } else if (typeof id === 'number') {
          const p = pending.get(id);
          const err = asRecord(msg['error']);
          if (p && promptInWork?.id === id && !err) {
            promptInWork.isTaken = true;
            endPromptInWork();
          } else if (p) {
            if (promptInWork?.id === id) promptInWork = undefined;
            takePending(id);
            if (err) {
              const code = typeof err['code'] === 'number' ? err['code'] : undefined;
              const details = asRecord(err['data'])?.['details'];
              p.reject(new AcpRequestError(
                sanitizeDriverErrorText(err['message'] ?? 'ACP error'),
                code,
                typeof details === 'string' ? sanitizeDriverErrorText(details) : undefined,
              ));
            }
            else p.resolve(msg['result']);
          }
        }
      };
      const takeText = (line: string): void => lookForSignIn(line, 'stdout');
      let readLoopErrored = false;
      try {
        while (!closed && !streamAbort.signal.aborted) {
          const { value, done } = await reader.read();
          const lines = done ? [...lineBuf.push(decoder.decode()), ...lineBuf.flush()] : lineBuf.push(decoder.decode(value, { stream: true }));
          for (const line of lines) {
            const reading = readJsonLine(line, takeMessage, takeText);
            if (reading) await reading;
          }
          if (done) break;
        }
      } catch (err) {
        if (!streamAbort.signal.aborted && !closed && !stopping) {
          readLoopErrored = true;
          stderrRing.append(err instanceof Error ? err.message : String(err));
        }
      } finally {
        streamAbort.signal.removeEventListener('abort', onStreamAbort);
        disconnected = true;
        await cancelReaderOnce();
        reader.releaseLock();
        await lastWordsRead(stderrRead);
        streamAbort.abort();
        permissionWire.dispose('ACP process stdout closed');
        if ((readLoopErrored || failure) && !closed && !stopping) {
          void stopChildGracefully(proc, { graceMs: PROGRAM_STOP_GRACE_MS, forcedExitMs: ACP_CHILD_FORCED_EXIT_MS }).catch(() => {});
        }
        if (!failure && !closed && !stopping && this.options.exitError) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const code = await Promise.race([
            proc.exited.catch(() => undefined),
            new Promise<undefined>((done) => { timer = setTimeout(() => done(undefined), ACP_CHILD_GRACE_MS); }),
          ]);
          clearTimeout(timer);
          failure = this.options.exitError(code);
        }
        const gone = failure ?? new Error(programEnded(this.displayName, stderrRing.tail()));
        for (const p of pending.values()) {
          if (p.timer) clearTimeout(p.timer);
          p.onSettle?.();
          p.reject(gone);
        }
        pending.clear();
        // A turn that only waits for what the program does beside its reply has no request open.
        if (openTurn?.isHeld) endTurn?.(gone);
        deliverLateText();
        isAtWork = false;
        ownReplies?.over(gone);
        endLeftCommands();
        shell.endAll();
        notifyAbortedPromptDrainWaiters();
      }
    };

    let handoffPrefix = '';
    /** What goes with the first message, for an agent that takes no instructions when it is set up. */
    let startNotes = '';
    let hasInstructions = false;
    let stderrRest = '';
    const stderrRead = drainStream(proc.stderr, {
      tail: () => stderrRing.tail(),
      append: (text) => {
        stderrRing.append(text);
        if (!traits?.signInLink) return;
        const lines = `${stderrRest}${text}`.split('\n');
        stderrRest = (lines.pop() ?? '').slice(-MAX_SIGN_IN_LINE_CHARS);
        for (const line of lines) lookForSignIn(line.trimEnd(), 'stderr');
      },
    }, streamAbort.signal);
    void readLoop();

    const cleanupOnStartupError = async (): Promise<void> => {
      closed = true;
      streamAbort.abort();
      permissionWire.dispose('ACP startup failed');
      await stopChildGracefully(proc, { graceMs: PROGRAM_STOP_GRACE_MS, forcedExitMs: ACP_CHILD_FORCED_EXIT_MS });
    };

    // An agent has as long as it runs: to start, to connect its servers and to load what it needs.
    // A stopped start, one that waits for a sign-in included, ends the program and every wait with it.
    const onStartAbort = (): void => { void cleanupOnStartupError().catch(() => {}); };
    sessionOpts.startSignal?.addEventListener('abort', onStartAbort, { once: true });
    if (sessionOpts.startSignal?.aborted) onStartAbort();
    const authenticate = async (methodId: string): Promise<void> => {
      await request('authenticate', { methodId });
    };
    const signInNeeded = (err: AcpRequestError): ProgramSignInNeededError => {
      this.options.onSignInSeen?.(false);
      const said = /^\W*authentication (?:is )?required\W*$/i.test(err.message) ? '' : ` ${this.displayName} says: ${err.message}`;
      return new ProgramSignInNeededError(`${signInNeededText(this.displayName)}${said}`);
    };

    let initResult: Record<string, unknown> | null = null;
    let authMethods: readonly Record<string, unknown>[] = [];
    try {
      const answer = asRecord(await request('initialize', acpInitializeParams({
        version: GOODVIBES_VERSION,
        readsFiles: traits?.readsFilesThroughUs === true,
        promptSuggestions: sessionOpts.promptSuggestions === true,
      })));
      if (answer && speaksVersion2(answer)) version2 = new ReportsFromVersion2();
      initResult = answer && version2 ? answerFromVersion2(answer) : answer;
      this.options.onInitialized?.(initResult ?? {});

      authMethods = (Array.isArray(initResult?.['authMethods']) ? initResult['authMethods'] : [])
        .map((m) => asRecord(m))
        .filter((m): m is Record<string, unknown> => m !== null);
      const signInFirst = this.options.signInFirst;
      if (signInFirst) {
        // Antigravity accepts methods it does not list; only the business one needs the personal one.
        const listed = authMethods.some((m) => m['id'] === signInFirst);
        await authenticate(signInFirst === 'oauth-business' && !listed ? 'oauth-personal' : signInFirst);
      }
    } catch (err) {
      await cleanupOnStartupError();
      throw new AcpHostError('initialize', err instanceof Error ? err.message : String(err), err);
    }

    let supportsSteer = false;
    const promptSteers = this.id === 'antigravity' && !version2 && antigravityTakesPromptsWhileBusy(asRecord(initResult?.['agentInfo'])?.['version']);
    let steerWithPrompt: ((text: string, attachments: readonly AttachmentRecord[] | undefined, id: string) => boolean) | null = null;
    let supportsUsageProbe = false;
    let canDelete = false;
    let canReopen = false;
    /** The conversation that was to be reopened is gone, and this one is new. */
    let startedAnew = false;
    /** The servers the agent has no way to take. The chat says so once, when the conversation begins. */
    let serversLeftOut: string[] = [];
    let promptCaps: Record<string, unknown> | null = null;
    try {
      const agentCaps = asRecord(initResult?.['agentCapabilities']);
      promptCaps = asRecord(agentCaps?.['promptCapabilities']);
      const sessionCaps = asRecord(agentCaps?.['sessionCapabilities']);
      const capEnabled = (val: unknown): boolean => val === true || asRecord(val) !== null;
      canReopen = agentCaps?.['loadSession'] === true || Boolean(sessionCaps && Object.hasOwn(sessionCaps, 'resume'));
      canDelete = capEnabled(sessionCaps?.['delete']);
      supportsSteer = capEnabled(agentCaps?.['steer']) || capEnabled(sessionCaps?.['steer']);
      supportsUsageProbe =
        capEnabled(agentCaps?.['usage'])
        || capEnabled(agentCaps?.['usageProbe'])
        || capEnabled(sessionCaps?.['usage'])
        || capEnabled(sessionCaps?.['usageProbe']);
      const mcpCaps = asRecord(agentCaps?.['mcpCapabilities']);
      const takesHttp = mcpCaps?.['http'] === true || (mcpCaps?.['http'] === undefined && traits?.takesHttpServers === true);
      // In version 1 of the protocol every agent has to take programs, and none says so.
      const takesPrograms = mcpCaps?.['stdio'] !== false;
      const acpMcpServers: Array<Record<string, unknown>> = [];
      const toPairs = (values: Readonly<Record<string, string>> = {}) => Object.entries(values).map(([name, value]) => ({ name, value }));
      if (!isNonOwnerSession) {
        for (const server of sanitizeMcpServers(sessionOpts.mcpServers)) {
          if (server.url && takesHttp) {
            acpMcpServers.push({ name: server.id, type: 'http', url: server.url, headers: toPairs(server.headers) });
            continue;
          }
          const { command: [command, ...args] = [], env } = server.url ? serverOverStdio(server) : server;
          if (takesPrograms && command) acpMcpServers.push({ name: server.id, command, args, env: toPairs(env) });
          else serversLeftOut.push(server.id);
        }
      }

      const folderParams = extraWorkspaceRoots.length > 0 && capEnabled(sessionCaps?.['additionalDirectories'])
        ? { additionalDirectories: extraWorkspaceRoots }
        : {};

      const notesFor = (isReopened: boolean): string =>
        [acpLevelNote(level, isReopened), readOnlyFoldersNote(combinedReadOnlyRoots)].filter(Boolean).join('\n\n');
      const setupExtras = (isReopened: boolean): { readonly _meta?: Readonly<Record<string, unknown>> } => {
        const instructions = [sessionOpts.systemPrompt?.trim(), notesFor(isReopened)].filter(Boolean).join('\n\n');
        const extras = this.options.onlyListsModels
          ? undefined
          : traits?.sessionExtras?.(initResult ?? {}, { instructions, mcpServers: acpMcpServers.map((s) => String(s['name'])) });
        hasInstructions = extras?.takesInstructions === true;
        return extras?.meta ? { _meta: extras.meta } : {};
      };

      // Attempt session/load or session/resume when resumeSessionId is supplied (honoring
      // agentCapabilities.loadSession and JSON-RPC `result: null`); fall back cleanly to session/new.
      const setUpSession = async (): Promise<{ created: Record<string, unknown> | null; resumed: boolean }> => {
        if (sessionOpts.resumeSessionId && this.options.canReopen?.(sessionOpts.resumeSessionId) !== false) {
          const supportsLoadSession = agentCaps?.['loadSession'] === true;
          const supportsResumeSession = sessionCaps ? Object.hasOwn(sessionCaps, 'resume') : false;
          const resumeMethods: readonly ('session/load' | 'session/resume')[] = traits?.onlyResumes || version2
            ? ['session/resume']
            : supportsLoadSession && !supportsResumeSession
              ? ['session/load', 'session/resume']
              : ['session/resume', 'session/load'];
          for (const resumeMethod of resumeMethods) {
            const isAnnounced = resumeMethod === 'session/load' ? supportsLoadSession : supportsResumeSession;
            try {
              const rawResumed = await request(resumeMethod, {
                sessionId: sessionOpts.resumeSessionId,
                cwd: sessionOpts.cwd,
                mcpServers: acpMcpServers,
                ...folderParams,
                ...setupExtras(true),
              }, isAnnounced ? undefined : UNANNOUNCED_REQUEST_MS);
              return { created: asRecord(version2 ? setupFromVersion2(rawResumed) : rawResumed), resumed: true };
            } catch (err) {
              if (closed || stopping || disconnected) throw err;
              if (err instanceof AcpRequestError && err.code === ACP_AUTH_REQUIRED_CODE) throw err;
            }
          }
        }
        const created = await request('session/new', {
          cwd: sessionOpts.cwd,
          mcpServers: acpMcpServers,
          ...folderParams,
          ...setupExtras(false),
        });
        return { created: asRecord(version2 ? setupFromVersion2(created) : created), resumed: false };
      };
      let setup: Awaited<ReturnType<typeof setUpSession>>;
      try {
        setup = await setUpSession();
      } catch (err) {
        const { signInFirst } = this.options;
        if (!(err instanceof AcpRequestError) || err.code !== ACP_AUTH_REQUIRED_CODE) throw err;
        if (signInFirst === undefined) throw signInNeeded(err);
        if (authMethods.length === 0 || this.options.onlyListsModels) throw err;
        await authenticate(signInFirst);
        setup = await setUpSession();
      }
      this.options.onSignInSeen?.(true);
      const { created: sessionCreated, resumed: resumedExisting } = setup;
      // A resumed or loaded session already holds its history on the agent; do not send the handoff text again.
      if (resumedExisting) {
        serversLeftOut = [];
      } else {
        handoffPrefix = formatHandoffPrefix({
          systemPrompt: hasInstructions ? undefined : sessionOpts.systemPrompt,
          history: sessionOpts.history,
          historyTokens: sessionOpts.historyTokens,
        });
        startedAnew = sessionOpts.resumeSessionId !== undefined;
      }
      if (!hasInstructions) startNotes = notesFor(resumedExisting);
      const createdSessionId =
        typeof sessionCreated?.['sessionId'] === 'string' && sessionCreated['sessionId'].trim()
          ? sessionCreated['sessionId'].trim()
          : undefined;
      acpSessionId = createdSessionId ?? (resumedExisting ? sessionOpts.resumeSessionId! : sessionOpts.sessionId);

      settings.open(sessionCreated, !resumedExisting);
      noteCommands(sessionCreated?.['availableCommands']);
      if (!this.options.onlyListsModels) {
        const model = sessionOpts.model || this.options.defaultModel?.(resumedExisting);
        await settings.apply(model ? { id: model, isPicked: Boolean(sessionOpts.model) } : undefined, sessionOpts);
      }

      if (disconnected) throw goneError('session');
    } catch (err) {
      await cleanupOnStartupError();
      if (err instanceof ProgramSignInNeededError) throw err;
      throw new AcpHostError('session', err instanceof Error ? err.message : String(err), err);
    }

    let chosen: DriverChoice = sessionOpts;
    let turnInFlight = false;
    let turnsCompleted = 0;
    let stopPromise: Promise<void> | null = null;
    let stopActiveTurn: ((isForced: boolean) => void) | null = null;

    /** Ends the program for the user's Stop, and with it all it works on. Comes back when it is gone. */
    const endProgram = async (isForced: boolean): Promise<void> => {
      isReplaced = true;
      await stopChildGracefully(proc, {
        graceMs: isForced ? 0 : PROGRAM_STOP_GRACE_MS,
        forcedExitMs: ACP_CHILD_FORCED_EXIT_MS,
      }).catch(() => {});
      disconnected = true;
      streamAbort.abort();
    };

    /** The helpers at work as last read. */
    let helpersAtWork: readonly AcpHelper[] = [];
    let helpersReadAt = 0;
    const readHelpers = async (): Promise<readonly AcpHelper[]> => {
      if (!longWork || closed || disconnected) return [];
      helpersReadAt = Date.now();
      helpersAtWork = (await longWork.helpers(acpSessionId, new Set())).filter((helper) => helper.isWorking);
      return helpersAtWork;
    };
    const isWorkingByItself = async (): Promise<boolean> => {
      if (!longWork || closed || disconnected) return false;
      return leftCommands.size > 0 || (await readHelpers()).length > 0 || await longWork.unseenWork(acpSessionId, startedAt) !== undefined;
    };

    const sessionUsageProber = async (): Promise<DriverUsageLimits | undefined> => {
      if (closed || stopping || disconnected || !supportsUsageProbe) return undefined;
      try {
        const raw = await request('session/usage', { sessionId: acpSessionId }, SIDE_REQUEST_MS);
        return normalizeAcpUsageLimits(this.id, raw);
      } catch (err) {
        if (closed || stopping || disconnected) return undefined;
        if (!isAcpMethodUnsupportedError(err)) throw err;
        try {
          const rawFallback = await request('usage/probe', { sessionId: acpSessionId }, SIDE_REQUEST_MS);
          return normalizeAcpUsageLimits(this.id, rawFallback);
        } catch (fallbackErr) {
          if (isAcpMethodUnsupportedError(fallbackErr)) return undefined;
          throw fallbackErr;
        }
      }
    };
    if (supportsUsageProbe) {
      this.activeUsageProbers.add(sessionUsageProber);
    }

    const { onOwnTurn } = sessionOpts;
    if (onOwnTurn && (longWork || version2 || acpGoesOnByItself(initResult))) {
      ownReplies = new AcpOwnReplies({
        onOwnTurn,
        endedHelpers: async () => {
          const before = new Set(helpersAtWork.map(({ callId }) => callId));
          if (!longWork || before.size === 0) return [];
          const ended = (await longWork.helpers(acpSessionId, before)).filter(({ callId, isWorking }) => !isWorking && before.has(callId));
          for (const { callId, report, readRan } of ended) {
            // Until then it was told of with the turn.
            shell.note(callId, { readRan }, turnEndedAt);
            shell.end(callId, true, () => report);
          }
          return ended.map(endedHelper);
        },
        isAtWork: () => (version2 ? isAtWork : undefined),
      });
    }

    // Those of the program before this one.
    endWithProgram((sessionOpts.resumeOpenCalls ?? []).map(({ callId }) => callId));

    // The signal is the turn's: once started, the program outlives its Stop.
    sessionOpts.startSignal?.removeEventListener('abort', onStartAbort);
    const session = {
      driverId: this.id,
      sessionId: sessionOpts.sessionId,
      isAlive: () => !closed && !disconnected && !isReplaced,
      commands: () => commands,
      hasInstructions,
      resumeState: () => (canReopen && acpSessionId
        ? {
            sessionId: acpSessionId,
            ...(settings.earlierMode !== undefined ? { mode: settings.earlierMode } : {}),
            openCalls: [...leftCommands.keys()].map((callId) => ({ callId })),
          }
        : undefined),
      openCalls: () => [...leftCommands.keys(), ...unendedCalls.keys()].map((callId) => ({ callId })),
      hasLostConversation: () => isConversationLost,
      hasBackgroundWork: async () => {
        if (isAtWork || ownReplies?.isWaiting) return true;
        if (!longWork || closed || disconnected || isReplaced) return false;
        const now = Date.now();
        if ([...leftCommands.values()].some((command) => command.isExpected && now - command.heardAt < LEFT_COMMAND_MS)) return true;
        return (await readHelpers()).length > 0;
      },
      backgroundWork: () => {
        if (!longWork || closed || disconnected || isReplaced) return [];
        if (Date.now() - helpersReadAt > HELPERS_CURRENT_MS) void readHelpers().catch(() => {});
        return [
          ...[...leftCommands].map(([id, { call, isExpected }]) => (
            { id, kind: 'shell' as const, label: backgroundWorkLabel(call.label, 'command', ''), isAwaited: isExpected })),
          ...helpersAtWork.map(({ callId, title }) => ({ id: callId, kind: 'subagent' as const, label: backgroundWorkLabel(title, 'helper', '') })),
        ];
      },
      lastHeardAt: () => heardAt,
      /** `own`: what the agent does by itself, which is shown in place of an answer to a prompt. */
      sendTurn: async (prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal, own?: AcpOwnReply): Promise<DriverTurnResult> => {
        if (!own && (closed || stopping || disconnected)) throw goneError('prompt');
        if (turnInFlight) {
          throw new AcpHostError('prompt', programBusy(this.displayName));
        }
        if (!own && sessionOpts.maxTurns !== undefined && sessionOpts.maxTurns > 0 && turnsCompleted >= sessionOpts.maxTurns) {
          throw new AcpHostError('prompt', `ACP session "${sessionOpts.sessionId}" reached maxTurns (${sessionOpts.maxTurns})`);
        }
        if (signal.aborted) {
          return { content: '', cancelled: true };
        }
        // Block new turns until any previously cancelled `session/prompt` settles (or is force-killed),
        // preventing single-flight rejection ("A prompt is already active") and dropped updates/permissions.
        if (pendingAbortedPrompts > 0) {
          await waitForAbortedPromptsDrain(signal);
          if (signal.aborted) {
            return { content: '', cancelled: true };
          }
          if (closed || stopping || disconnected) throw goneError('prompt');
          if (turnInFlight) {
            throw new AcpHostError('prompt', programBusy(this.displayName));
          }
        }
        turnInFlight = true;
        if (settings.isDue && !own) {
          let isSet = false;
          try {
            await doneOrAborted(settings.apply(undefined, chosen).then(() => { isSet = true; }), signal);
          } catch (err) {
            turnInFlight = false;
            throw err;
          }
          if (signal.aborted) {
            // An agent that has not answered yet would take the next message without what was to be set.
            if (!isSet) await endProgram(false);
            turnInFlight = false;
            return { content: '', cancelled: true };
          }
        }
        if (startedAnew && !own) {
          startedAnew = false;
          try { callbacks.onStartedAnew?.(); } catch { /* isolate observer callback error */ }
        }
        if (serversLeftOut.length > 0 && !own) {
          const note = withoutServersNote(this.displayName, serversLeftOut);
          serversLeftOut = [];
          try { callbacks.onNote?.(note); } catch { /* isolate observer callback error */ }
        }
        const refused = own ? [] : settings.takeRefused();
        if (refused.length > 0) {
          try { callbacks.onOptionsRefused?.(refused); } catch { /* isolate observer callback error */ }
        }
        const turnInterruptAbort = new AbortController();
        const effectiveTurnSignal = AbortSignal.any([signal, turnInterruptAbort.signal]);
        activeCallbacks = callbacks;
        turnStartedAt = Date.now();
        activeToolCalls.clear();
        activeTurnSignal = effectiveTurnSignal;
        const userStopped = new AbortController();
        activeStopSignal = userStopped.signal;
        deliverLateText();
        lastCallbacks = callbacks;
        openRows.clear();
        filesBefore.clear();
        helpersAtWork = [];
        helpersReadAt = 0;
        paragraphDue = false;
        activeOutput = '';
        replyBegan = false;
        unread = [];
        repeated = undefined;
        let cancelFallbackTimer: ReturnType<typeof setTimeout> | null = null;
        let hardCancelKillTimer: ReturnType<typeof setTimeout> | null = null;
        let silenceTimer: ReturnType<typeof setTimeout> | undefined;
        /** Prompts of this turn the agent has not answered: the first, and those sent to steer it. */
        const openPrompts = new Set<number>();
        let countedAbortedPrompt = false;
        let turnUsage: DriverTurnUsage | undefined;
        let turnSettled = false;
        let abortHandled = false;
        let settle!: (how: DriverTurnResult | { readonly error: unknown }) => void;
        const ended = new Promise<DriverTurnResult>((resolve, reject) => {
          settle = (how) => {
            if (turnSettled) return;
            turnSettled = true;
            openTurn?.close();
            endOpenRows('error' in how ? 'error' : how.cancelled ? 'cancelled' : 'done');
            if ('error' in how) reject(how.error);
            else resolve(how);
          };
        });
        // The turn may be over before anyone waits for its end.
        ended.catch(() => {});
        endTurn = (error) => {
          // A stopped turn ends as such, once its program is gone.
          if (!abortHandled) settle({ error });
        };
        const resultNow = (cancelled: boolean): DriverTurnResult => ({
          content: activeOutput,
          cancelled,
          ...(turnUsage ? { usage: turnUsage } : {}),
        });
        const clearHardCancelKillTimer = (): void => {
          if (hardCancelKillTimer) {
            clearTimeout(hardCancelKillTimer);
            hardCancelKillTimer = null;
          }
        };
        const settleWithoutProgram = (isForced: boolean): void => {
          void endProgram(isForced).then(() => settle(resultNow(true)));
        };
        const stopTurn = (isForced: boolean): void => {
          if (abortHandled) {
            if (isForced) settleWithoutProgram(true);
            return;
          }
          abortHandled = true;
          if (traits?.stopLimitMs !== undefined) isReplaced = true;
          turnInterruptAbort.abort();
          userStopped.abort();
          lastCallbacks = null;
          permissionWire.cancelAllPending('ACP turn aborted');
          writeMsg({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: acpSessionId } });
          // The prompt may have its answer already. None comes for the work that goes on.
          if (isForced || (longWork && openTurn?.isHeld)) {
            settleWithoutProgram(isForced);
            return;
          }
          if (traits?.stopLimitMs !== undefined) {
            cancelFallbackTimer = setTimeout(() => settleWithoutProgram(false), traits.stopLimitMs);
            unrefTimer(cancelFallbackTimer);
          } else {
            cancelFallbackTimer = setTimeout(() => {
              if (openPrompts.size > 0 && !countedAbortedPrompt) {
                countedAbortedPrompt = true;
                pendingAbortedPrompts += 1;
                // Bound hung-cancel teardown: if the child still ignores `session/cancel`,
                // evict the leaked RPC entry and terminate the wedged child so the session never wedges forever.
                hardCancelKillTimer = setTimeout(() => {
                  hardCancelKillTimer = null;
                  if (openPrompts.size === 0) return;
                  const stuck = new AcpHostError('prompt', `${this.displayName} did not stop when it was told to, so GoodVibes ended it. Send your message again.`);
                  for (const rpcId of [...openPrompts]) {
                    const leaked = pending.get(rpcId);
                    if (leaked) {
                      pending.delete(rpcId);
                      if (leaked.timer) clearTimeout(leaked.timer);
                      leaked.onSettle?.();
                      leaked.reject(stuck);
                    }
                  }
                  giveUp(stuck);
                  permissionWire.dispose('ACP process hung after session/cancel');
                  notifyAbortedPromptDrainWaiters();
                }, 5_000);
                unrefTimer(hardCancelKillTimer);
              }
              settle(resultNow(true));
            }, 2_000);
            unrefTimer(cancelFallbackTimer);
          }
        };
        const onAbort = (): void => stopTurn(false);
        stopActiveTurn = stopTurn;
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          if (!own) for (const { ask } of ownReplies?.promptSending() ?? []) ask();
          if (!own && !hasBegun && this.options.beforeFirstPrompt) {
            await this.options.beforeFirstPrompt(effectiveTurnSignal);
            if (effectiveTurnSignal.aborted) return { content: '', cancelled: true };
            if (closed || stopping || disconnected) throw goneError('prompt');
          }
          // The agent takes one of its own commands only when nothing stands before it: the rest waits.
          const typed = programCommand(prompt);
          const ownCommand = typed !== undefined && (commands === undefined || commands.some(({ name }) => name === typed.name));
          const sentNotes = ownCommand ? '' : startNotes;
          // Due again if the agent refuses the prompt that carries them.
          const sentPrefix = ownCommand ? '' : handoffPrefix;
          const effectivePrompt = `${sentNotes ? `${sentNotes}\n\n` : ''}${sentPrefix}${prompt}`;
          if (longWork || own) {
            openTurn = new OpenTurn({
              work: longWork ?? NO_LONG_WORK,
              sessionId: acpSessionId,
              startedAt,
              calls: activeToolCalls,
              tellsReplyEnd: longWork !== undefined,
              isAsking: () => isAsking() || isAtWork,
              heardAt: () => heardAt,
              hasEarlierCommand: () => leftCommands.size > 0,
              noteHelper,
              showHelper,
              leaveCommand: (callId, isExpected) => {
                const call = activeToolCalls.get(callId);
                if (!call) return;
                leftCommands.set(callId, { call, heardAt: Date.now(), isExpected });
                shell.leave(callId);
                if (openRows.delete(callId)) callbacks.onToolResult(callId, LEFT_RUNNING.status, LEFT_RUNNING.detail);
              },
              finish: ({ isCancelled, needsNewProgram }) => {
                if (needsNewProgram) isReplaced = true;
                settle(resultNow(isCancelled));
              },
            });
          }
          /** The turn ends with the prompt sent last. */
          let lastPrompt = 0;
          let wentOn = false;
          let quietSince = Date.now();
          const failWith = (failure: AcpPromptFailure): void => {
            isReplaced = true;
            if (failure.losesConversation) isConversationLost = true;
            settle({ error: new Error(failure.message) });
          };
          /** The agent has answered the prompt sent last. */
          const promptAnswered = (stopReason: string): void => {
            const isCancelled = effectiveTurnSignal.aborted || stopReason === 'cancelled';
            if (!isCancelled) {
              const failure = openTurn?.outcome(stopReason);
              if (failure?.goOnWith && !wentOn) {
                wentOn = true;
                try { callbacks.onRetry?.({ reason: failure.message }); } catch { /* isolate observer callback error */ }
                if (sendPrompt(failure.goOnWith, undefined, false)) return;
              }
              if (failure) {
                failWith(failure);
                return;
              }
              const unfinished = acpUnfinishedReason(stopReason);
              if (unfinished) {
                settle({ error: new Error(unfinished) });
                return;
              }
            }
            if (openTurn && !effectiveTurnSignal.aborted) void openTurn.promptAnswered(isCancelled);
            // With work that goes on, the end of the answer is not yet that of the reply.
            else settle({ ...resultNow(isCancelled), ...(!openTurn && stopReason === 'end_turn' ? { isComplete: true } : {}) });
          };
          /** True when the prompt was written and waits for its answer. */
          const sendPrompt = (text: string, attachments: readonly AttachmentRecord[] | undefined, isFirst: boolean): boolean => {
            let sentId: number | undefined;
            // This throws for a message that can't be sent. The reply that runs is to go on as if there had been none.
            const blocks = acpPromptBlocks(text, attachments, promptCaps, this.id === 'antigravity');
            const promptNumber = ++lastPrompt;
            quietSince = Date.now();
            reports?.promptSent();
            version2?.promptSent();
            openTurn?.promptSending();
            request(
              'session/prompt',
              { sessionId: acpSessionId, prompt: blocks },
              undefined,
              () => {
                if (sentId !== undefined) openPrompts.delete(sentId);
                if (openPrompts.size > 0) return;
                clearHardCancelKillTimer();
                if (countedAbortedPrompt) {
                  countedAbortedPrompt = false;
                  pendingAbortedPrompts = Math.max(0, pendingAbortedPrompts - 1);
                  notifyAbortedPromptDrainWaiters();
                }
              },
              false,
              (rpcId) => {
                sentId = rpcId;
                openPrompts.add(rpcId);
              },
            ).then(
              (rawRes) => {
                const res = asRecord(rawRes);
                const usage = mapAcpUsage(res?.['usage'], traits?.countsCachedApart);
                if (usage && !turnSettled && !effectiveTurnSignal.aborted) {
                  const total = usageWithPrompt(turnUsage, usage);
                  turnUsage = total;
                  try { callbacks.onUsage?.(total); } catch { /* isolate observer callback error */ }
                }
                // What an earlier prompt ended with does not count once a later one steers the turn.
                if (promptNumber !== lastPrompt) {
                  paragraphDue = true;
                  // It is at the one after it now.
                  const read = unread.filter(({ prompt }) => prompt !== undefined && prompt <= promptNumber + 1);
                  unread = unread.filter((message) => !read.includes(message));
                  if (!turnSettled && read.length > 0) try { callbacks.onTakenIn?.(read.map(({ id }) => id)); } catch { /* isolate observer callback error */ }
                } else if (!turnSettled) promptAnswered(String(res?.['stopReason'] ?? 'end_turn'));
              },
              (err: unknown) => {
                if (abortHandled && !closed && !stopping) {
                  if (disconnected) settleWithoutProgram(false);
                  else settle(resultNow(true));
                  return;
                }
                if (isFirst && err instanceof AcpRequestError && !replyBegan) {
                  if (sentPrefix) handoffPrefix = sentPrefix;
                  if (sentNotes) startNotes = sentNotes;
                  try { callbacks.onPromptRefused?.(); } catch { /* isolate observer callback error */ }
                }
                if (promptNumber !== lastPrompt || turnSettled) return;
                if (wentOn) isReplaced = true;
                const asksForSignIn = err instanceof AcpRequestError && err.code === ACP_AUTH_REQUIRED_CODE
                  && this.options.signInFirst === undefined && authMethods.length > 0;
                if (asksForSignIn) isReplaced = true;
                settle({ error: asksForSignIn ? signInNeeded(err) : err });
              },
            );
            return sentId !== undefined && pending.has(sentId);
          };
          if (own) {
            openTurn?.wentOnByItself();
            if (!own.isOver) endOwnTurn = (err) => settle(err ? { error: err } : resultNow(abortHandled));
            for (const kept of own.kept) {
              if ('ask' in kept) kept.ask();
              else showReport(kept.update);
            }
            if (own.isOver) settle(own.error ? { error: own.error } : resultNow(false));
          } else if (sendPrompt(effectivePrompt, callbacks.attachments, true)) {
            if (sentPrefix) handoffPrefix = '';
            if (sentNotes) startNotes = '';
            try { callbacks.onPromptSent?.(); } catch { /* isolate observer callback error */ }
          }
          steerWithPrompt = (text, attachments, id) => {
            if (turnSettled || !sendPrompt(text, attachments, false)) return false;
            unread.push({ id, prompt: lastPrompt });
            return true;
          };
          const silenceLimitMs = own ? undefined : this.options.silenceLimitMs;
          if (silenceLimitMs !== undefined) {
            const isPaused = (): boolean => openTurn?.isHeld === true || openTurn?.hasHelpers === true || isAsking()
              || [...activeToolCalls.values()].some((call) => !acpFinalStatus(call.status) && longWork?.outlivesPrompt(call) !== 'daemon');
            let marks: readonly string[] = [];
            const watchSilence = async (): Promise<void> => {
              const checkedAt = Date.now();
              const left = Math.max(quietSince, heardAt) + silenceLimitMs - checkedAt;
              let goesOn = left > 0 || isPaused();
              const unseen = goesOn ? undefined : await openTurn?.unseenWork();
              if (turnSettled) return;
              if (!goesOn) {
                goesOn = heardAt > checkedAt || quietSince > checkedAt || isPaused()
                  || (unseen !== undefined && (unseen.isBusy || unseen.marks.some((mark) => !marks.includes(mark))));
                marks = unseen?.marks ?? [];
              }
              if (goesOn) {
                if (left <= 0) quietSince = Date.now();
                const pauseMs = Math.min(left > 0 ? left : silenceLimitMs, 60_000);
                const pausedAt = Date.now();
                silenceTimer = setTimeout(() => {
                  // A computer that slept in between is not a silent agent.
                  if (Date.now() - pausedAt > pauseMs + 10_000) quietSince = Date.now();
                  void watchSilence();
                }, pauseMs);
                unrefTimer(silenceTimer);
                return;
              }
              isReplaced = true;
              writeMsg({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: acpSessionId } });
              const outcome = openTurn?.unansweredOutcome();
              if (outcome === 'completed' && !unseen) {
                settle(resultNow(false));
                return;
              }
              const minutes = Math.round(silenceLimitMs / 60_000);
              failWith(outcome !== undefined && outcome !== 'completed' ? outcome : {
                message: `Nothing has come from ${this.displayName} in ${minutes} minutes, so this reply was given up. Write again to go on: the agent is opened anew with this conversation.`,
              });
            };
            void watchSilence();
          }
          const result = await ended;
          if (result.cancelled) return result;
          if (!own) turnsCompleted += 1;
          const model = result.usage && await longWork?.usedModel(acpSessionId).catch(() => undefined);
          return result.usage && model ? { ...result, usage: { ...result.usage, model } } : result;
        } finally {
          clearTimeout(silenceTimer);
          openTurn?.close();
          openTurn = undefined;
          endTurn = null;
          endOwnTurn = undefined;
          version2?.replyEnded();
          if (abortHandled && !isReplaced) ownReplies?.stopped();
          openRows.clear();
          shell.endAll({ exceptLeft: true });
          turnEndedAt = Date.now();
          if (cancelFallbackTimer) {
            clearTimeout(cancelFallbackTimer);
            cancelFallbackTimer = null;
          }
          stopActiveTurn = null;
          signal.removeEventListener('abort', onAbort);
          turnInterruptAbort.abort();
          noteBegun();
          steerWithPrompt = null;
          if (!this.options.lateRequests || isNonOwnerSession) permissionWire.cancelAllPending('ACP turn ended');
          activeCallbacks = null;
          activeTurnSignal = null;
          activeStopSignal = null;
          turnInFlight = false;
        }
      },
      steer: async (
        prompt: string,
        attachments?: readonly AttachmentRecord[],
        _isTyped?: boolean,
        _options?: readonly OptionValue[],
        message?: SteeredMessage,
      ) => {
        const id = message?.messageId ?? '';
        if (closed || stopping || disconnected) throw goneError('prompt');
        if (pendingAbortedPrompts > 0) {
          throw new AcpHostError('prompt', programStopping(this.displayName));
        }
        if (!turnInFlight) {
          throw new SteerNotPossibleError(`Cannot steer ACP session "${sessionOpts.sessionId}": no active turn in flight`);
        }
        const trimmed = prompt.trim();
        if (!trimmed) {
          throw new AcpHostError('prompt', 'Steer message cannot be empty');
        }
        if (promptSteers) {
          await begun;
          // The agent takes no message while a request of its own waits for an answer.
          if (isAsking() || activeStopSignal?.aborted || !steerWithPrompt?.(trimmed, attachments, id)) {
            throw new SteerNotPossibleError(`${this.displayName} cannot take a message right now`);
          }
          return;
        }
        if (!supportsSteer) {
          throw new SteerNotPossibleError(`ACP agent "${this.displayName}" does not advertise steer capability`);
        }
        const sent = { id };
        unread.push(sent);
        try {
          await request(
            'session/steer',
            {
              sessionId: acpSessionId,
              prompt: acpPromptBlocks(trimmed, attachments, promptCaps, this.id === 'antigravity'),
            },
            SIDE_REQUEST_MS,
          );
        } catch (err) {
          unread = unread.filter((other) => other !== sent);
          throw err;
        }
      },
      setModel: async (model: string, next: DriverChoice = chosen) => {
        if (closed || stopping || disconnected) throw goneError('session');
        chosen = next;
        await settings.apply({ id: model, isPicked: true }, next);
      },
      setOptions: async (next: DriverChoice) => {
        if (closed || stopping || disconnected) throw goneError('session');
        chosen = next;
        await settings.apply(undefined, next);
      },
      interrupt: async (stopOptions) => {
        const isForced = stopOptions?.isForced === true;
        if (stopActiveTurn) {
          stopActiveTurn(isForced);
          return;
        }
        permissionWire.cancelAllPending('ACP turn interrupted');
        ownReplies?.stopped();
        writeMsg({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: acpSessionId } });
        // The agent may not have answered the prompt of the turn stopped before.
        if ((isForced && pendingAbortedPrompts > 0) || await isWorkingByItself().catch(() => true)) await endProgram(isForced);
      },
      stop: async () => {
        if (stopPromise) return stopPromise;
        stopPromise = (async () => {
          if (closed) return;
          stopping = true;
          this.activeUsageProbers.delete(sessionUsageProber);
          const sid = acpSessionId;
          permissionWire.dispose('ACP session stopped');
          await stopChildGracefully(proc, {
            cancel: async () => {
              if (sid && !disconnected) {
                if (this.options.onlyListsModels && canDelete) {
                  await request('session/delete', { sessionId: sid }, ACP_DELETE_TIMEOUT_MS, undefined, true).catch(() => {});
                  return;
                }
                try {
                  await request('session/close', { sessionId: sid }, ACP_CHILD_GRACE_MS, undefined, true);
                } catch {
                  writeMsg({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: sid } });
                }
              }
            },
            graceMs: PROGRAM_STOP_GRACE_MS,
            forcedExitMs: ACP_CHILD_FORCED_EXIT_MS,
          });
          closed = true;
          streamAbort.abort();
          endLeftCommands();
          notifyAbortedPromptDrainWaiters();
          for (const p of pending.values()) {
            if (p.timer) clearTimeout(p.timer);
            p.onSettle?.();
            p.reject(new AcpHostError('session', programClosed(this.displayName)));
          }
          pending.clear();
        })();
        return stopPromise;
      },
    } satisfies DriverSession;
    return {
      ...session,
      showOwnTurn: async (callbacks, signal) => {
        const own = ownReplies?.take();
        return own ? session.sendTurn('', callbacks, signal, own) : { content: '', cancelled: false };
      },
    };
  }
}
