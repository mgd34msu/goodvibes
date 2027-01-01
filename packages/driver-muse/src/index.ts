import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { ApprovalQuestion, ApprovalScope, AttachmentRecord, DriverStatusRecord, RiskClass } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import {
  attachedImages,
  assertDriverModelCompatible,
  buildMuseHarnessEnv,
  buildNonOwnerPartyEnv,
  createStderrRingBuffer,
  doneOrAborted,
  drainStream,
  extractHarnessApprovalTargets,
  formatHandoffPrefix,
  readOnlyFoldersNote,
  hasHarnessWritePayload,
  isNonOwnerTurn,
  lastWordsRead,
  NdjsonLineBuffer,
  COMPACT_COMMAND,
  isCompactCommand,
  partitionWorkspaceBinds,
  answerValues,
  askQuestions,
  questionRequest,
  resolveEffectiveHarnessRiskClass,
  resolveEffectiveTurnInputParty,
  resolveHarnessBinary,
  resolveSafeProbeCwd,
  isFullAccessLevel,
  isListedModel,
  KnownTurns,
  LEFT_RUNNING,
  sessionAutonomyLevel,
  readTaskList,
  ShellCommands,
  showTaskList,
  spawnExternalProgram,
  tooLargeText,
  PROGRAM_STOP_GRACE_MS,
  ProgramNotInstalledError,
  programToStart,
  SteerNotPossibleError,
  usableChoice,
  watchReply,
  type AddedMessages,
  type AddedMessagesQuestion,
  type AgentDriver,
  type DriverApprovalRequest,
  type DriverChoice,
  type DriverModelInfo,
  type DriverModelList,
  type DriverSession,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnResult,
  type DriverTurnUsage,
  type DriverUsageLimits,
  type ExternalProgramOptions,
  type OptionValue,
  type ProgramQuestion,
  type ProgramRecordFolders,
  type RanCommand,
  type SteeredMessage,
  type StoredConversations,
} from '@goodvibes/driver-core';
import { readJsonLine, stopChildGracefully, TooLargeError, type spawnContainedProcess, type TooLargeMessage } from '@goodvibes/sandbox';
import { addedIn, hasGoneOn, newTurnId, recordOf } from './external-turns.ts';
import {
  checkMuseStatus,
  isMuseUsageLimitFailure,
  museUsageLimitResetAt,
  museUsageToLimits,
  museModels,
  probeMuseModels,
  type MuseCommandRunner,
} from './capabilities.ts';
import { thoughtOf, words } from './fields.ts';
import { HelperCommands } from './helper-commands.ts';
import { MuseOwnReplies, type MuseNotice, type MuseOwnReply } from './unprompted-replies.ts';
import {
  addMuseRequestUsage,
  buildMuseMcpServersConfig,
  buildMuseServeArgs,
  extractMuseApprovalId,
  getEnvCaseInsensitive,
  museCachedTokens,
  museTokens,
  sanitizeMuseErrorText as sanitizeDriverErrorText,
} from './session-helpers.ts';
import { openMuseConversations } from './stored-conversations.ts';
import { ENDED_WITH_MUSE, isPlan, isResultReady, isStep, keptOf, messageIn, readKept, resultOf, stepOf, type KeptRead } from './tool-calls.ts';
import { firstChars, programBusy, programClosed, programEnded, programStopping, unrefTimer } from '@goodvibes/contracts';

export { buildMuseServeArgs } from './session-helpers.ts';

export {
  checkMuseStatus,
  isMuseUsageLimitFailure,
  MUSE_LATEST_DATE_MS,
  museUsageLimitResetAt,
  museUsageToLimits,
  parseMuseVersion,
  probeMuseModels,
  type MuseCommandRunner,
  type MuseProbeSpawnFn,
  type MuseStatusCheck,
} from './capabilities.ts';

export interface MuseSubprocessLike {
  readonly pid?: number | undefined;
  readonly stdin: { write(data: string | Uint8Array): unknown; flush?: () => unknown; end?: () => unknown };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr?: ReadableStream<Uint8Array> | undefined;
  readonly exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
}

export type MuseSpawnFn = (
  cmd: readonly string[],
  opts: { readonly cwd: string; readonly env: Record<string, string> },
) => MuseSubprocessLike;

export interface MuseDriverOptions {
  readonly binaryPath?: string | undefined;
  /** A managed policy that requires OS containment: the program is contained, or it does not start. */
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  /** Where running programs are recorded, so that the next daemon start can stop ones left behind. */
  readonly stateDir?: string | undefined;
  readonly spawnImpl?: MuseSpawnFn | undefined;
  readonly spawnContainedImpl?: typeof spawnContainedProcess | undefined;
  readonly statusRunImpl?: MuseCommandRunner | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
  /** The `META_API_KEY` the user has set for Muse in GoodVibes; the machine's own is not used. */
  readonly apiKey?: string | undefined;
}

interface PendingReq {
  readonly resolve: (val: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer?: ReturnType<typeof setTimeout> | undefined;
  readonly onResolveSync?: ((val: unknown) => void) | undefined;
  /** `refused`: the program answered with an error. Otherwise it gave no answer. */
  readonly onRejectSync?: ((refused?: boolean) => void) | undefined;
}

const MAX_MUSE_ITEM_PREFIX_BYTES = 64 * 1024;
const MAX_MUSE_TRACKED_ITEMS = 256;
/** For what is asked beside a running reply, which goes on without the answer. */
const SIDE_REQUEST_MS = 15_000;

/** The id Muse knows a model by: one of its own list as it is, any other without the provider in front. */
export function normalizeMuseModelId(raw: string): string | undefined {
  if (isListedModel('muse', raw)) return raw;
  const cleaned = raw.trim().replace(/^meta[/:]/i, '').trim();
  return cleaned || undefined;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** What a turn or a steer hands Muse: the text and the attached pictures. */
function museInput(text: string, attachments: readonly AttachmentRecord[] | undefined): ReadonlyArray<Record<string, unknown>> {
  return [
    { type: 'text', text },
    ...attachedImages(attachments).map((image) => ({ type: 'image', base64Data: image.dataBase64, mediaType: image.mimeType })),
  ];
}

/** The questions of a `userInput/requested` message, and the id of each. A typed answer always works. */
function museQuestions(params: Readonly<Record<string, unknown>>): {
  readonly ids: readonly string[];
  readonly questions: readonly ApprovalQuestion[];
} {
  const ids: string[] = [];
  const questions: ApprovalQuestion[] = [];
  const raw = Array.isArray(params['questions']) ? params['questions'] : [];
  for (const entry of raw) {
    const item = asRecord(entry);
    const id = typeof item?.['id'] === 'string' ? item['id'] : '';
    if (!id) continue;
    const header = typeof item?.['header'] === 'string' && item['header'] ? item['header'] : undefined;
    const options = (Array.isArray(item?.['options']) ? item['options'] : []).flatMap((value) => {
      const option = asRecord(value);
      const label = typeof option?.['label'] === 'string' ? option['label'] : '';
      if (!label) return [];
      const description = typeof option?.['description'] === 'string' ? option['description'] : undefined;
      return [{ label, ...(description ? { description } : {}) }];
    });
    ids.push(id);
    questions.push({
      question: typeof item?.['question'] === 'string' && item['question'] ? item['question'] : header ?? id,
      ...(header ? { header } : {}),
      options,
      multiSelect: asRecord(item?.['selection'])?.['mode'] === 'multiple',
      allowText: true,
    });
  }
  return { ids, questions };
}

type MuseApprovalScope = 'once' | 'session' | 'workspace';

const MUSE_APPROVE_KINDS = ['approved', 'allow_once', 'allow', 'approvedforsession', 'approvedpolicyamendment'];

/** The decision a choice stands for, under whichever name Muse sends it. */
function museChoiceKind(choice: Record<string, unknown>): string {
  return String(choice['decision'] ?? choice['kind'] ?? choice['choiceId']).trim().toLowerCase();
}

/** For how long an approving choice approves; undefined for any other choice. */
function museApprovingScope(choice: Record<string, unknown>): MuseApprovalScope | undefined {
  const kind = museChoiceKind(choice);
  const raw = choice['scope'];
  if (!MUSE_APPROVE_KINDS.includes(kind) || (raw !== undefined && raw !== null && typeof raw !== 'string')) {
    return undefined;
  }
  const scope = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (scope === 'session') return 'session';
  if (!['', 'once', 'turn', 'single'].includes(scope)) return 'workspace';
  if (kind === 'approvedforsession') return 'session';
  // A rule amendment that does not say how long it lasts is not an answer to offer.
  return kind === 'approvedpolicyamendment' ? undefined : 'once';
}

function museChoices(params: Record<string, unknown>): Record<string, unknown>[] {
  const raw = Array.isArray(params['availableChoices']) ? params['availableChoices'] : [];
  return raw.flatMap((entry) => {
    const choice = asRecord(entry);
    return choice && typeof choice['choiceId'] === 'string' && choice['choiceId'].trim() ? [choice] : [];
  });
}

/** The approvals a card offers for what Muse lists. */
function museCardScopes(params: Record<string, unknown>): MuseApprovalScope[] {
  const listed = museChoices(params).map(museApprovingScope);
  const scopes = (['once', 'session', 'workspace'] as const).filter((scope) => listed.includes(scope));
  return scopes.length > 0 ? scopes : ['once'];
}

/** The requirement Muse currently wants decided. */
function requirementOf(params: Record<string, unknown>): unknown {
  return params['currentRequirementId'] !== undefined ? params['currentRequirementId'] : params['requirementId'];
}

/** The card for an approval, as Muse's latest message describes it. */
function museApprovalCard(approvalId: string, params: Record<string, unknown>): DriverApprovalRequest {
  const subjectObj = asRecord(params['subject']);
  const toolName = String(params['toolName'] ?? subjectObj?.['kind'] ?? params['kind'] ?? 'muse_action');
  const lowerTool = toolName.toLowerCase();
  const isMcpTool =
    lowerTool.startsWith('mcp__')
    || lowerTool.startsWith('mcp:')
    || lowerTool.startsWith('mcp/');
  const baseShellTool =
    !isMcpTool
    && /^(?:exec|execute|bash|shell|sh|command|terminal|run_command|execute_command|command[_-]?exec(?:ution)?)$/.test(lowerTool);
  const extracted = extractHarnessApprovalTargets({
    toolName,
    riskClass: baseShellTool ? 'exec' : 'write',
    kind: baseShellTool ? 'command' : 'tool',
    rawInput: params,
  });
  const command = extracted.primaryCommand;
  const unverifiableReason = extracted.unverifiableReason;
  const isShellTool = baseShellTool || extracted.commands.length > 0;
  const carriesWritePayload = hasHarnessWritePayload(params);
  const effectiveRiskClass: RiskClass = resolveEffectiveHarnessRiskClass(
    baseShellTool ? 'exec' : 'write',
    isShellTool,
    carriesWritePayload,
  );
  const targetPaths = [...extracted.targetPaths];
  // What the card shows: the command, else the path, host or target Muse names.
  const subjectText = (key: string): string | undefined => {
    const value = subjectObj?.[key];
    return typeof value === 'string' && value.trim() ? value : undefined;
  };
  const shown = command ?? subjectText('command') ?? subjectText('path') ?? subjectText('host') ?? subjectText('target');
  return {
    callId: approvalId,
    toolName,
    // Preserve 'write' riskClass for non-shell tools AND elevate write-bearing shell payloads to 'write'.
    riskClass: effectiveRiskClass,
    kind: effectiveRiskClass === 'exec' ? 'command' : (targetPaths.length > 0 || carriesWritePayload) ? 'file-change' : 'tool',
    summary: toolName,
    ...(shown
      ? {
        detail: shown,
        detailKind: command || subjectText('command')
          ? 'command' as const
          : subjectText('path') ? 'files' as const : 'input' as const,
      }
      : {}),
    command,
    ...(targetPaths.length > 0 ? { targetPaths } : {}),
    rawInput: extracted.normalizedRawInput ?? params,
    ...(unverifiableReason ? { unverifiableReason } : {}),
    scopes: museCardScopes(params),
    ...(params['subagentOrigin'] !== undefined ? { askedBy: 'Muse · helper', outlivesTurn: true } : {}),
  };
}

/** Changes when a card that is up no longer says what the user would now approve. */
function museCardState(approvalId: string, params: Record<string, unknown>): string {
  return JSON.stringify([requirementOf(params), { ...museApprovalCard(approvalId, params), rawInput: undefined }]);
}

/**
 * Meta Muse Code CLI driver (`muse serve --trust-workspace`) over MSP stdio
 * NDJSON JSON-RPC 2.0:
 * - Starts the program with the user's own environment (contained only when a managed policy requires it)
 * - Sends the permission profile and approval mode of the session's level
 * - Supports `session/resume` with `sessionNotFound` fallback to `session/start`
 * - Answers the `approval/requested` notice with `approval/decide` and one of its `availableChoices`
 * - Tracks `session/tokenUsage`, `item/started`/`item/updated`/`item/completed` revisions, `usage/changed`,
 *   and 429 reset timestamps (`museUsageLimitResetAt`).
 */
export class MuseAgentDriver implements AgentDriver {
  readonly id = 'muse' as const;
  readonly displayName = 'Muse Code CLI';
  readonly capabilities = {
    streaming: true,
    tools: true,
    steer: true,
    rollback: false,
    usageProbe: true,
  } as const;
  readonly signInHelp = 'Start muse in a terminal and sign in there.';

  private lastUsage: DriverUsageLimits = {
    driverId: 'muse',
    available: false,
    summary: 'Quota updates arrive from Muse session events',
    windows: [],
  };

  /** Muse's own folder, once a session has named it. */
  private home: string | undefined;

  constructor(private readonly options: MuseDriverOptions = {}) {}

  recordFolders(): ProgramRecordFolders {
    const { env } = this.options;
    const usual = join(getEnvCaseInsensitive(env, 'HOME') || getEnvCaseInsensitive(env, 'USERPROFILE') || homedir(), '.muse');
    return { account: this.home ?? usual, others: [usual] };
  }

  async probeStatus(): Promise<DriverStatusRecord> {
    if (this.options.statusRunImpl) {
      const checked = await checkMuseStatus({
        binaryPath: this.options.binaryPath,
        env: this.options.env,
        requireOsContainment: this.options.requireOsContainment,
        runImpl: this.options.statusRunImpl,
      });
      const home = getEnvCaseInsensitive(this.options.env, 'HOME') || getEnvCaseInsensitive(this.options.env, 'USERPROFILE') || homedir();
      const hasAuthPresence = Boolean(
        this.options.spawnImpl
        || (home && (existsSync(join(home, '.muse', 'auth.json')) || existsSync(join(home, '.config', 'muse')))),
      );
      return {
        id: 'muse',
        displayName: this.displayName,
        installed: checked.installed && !checked.incompleteInstall,
        authenticated: checked.installed && !checked.incompleteInstall && hasAuthPresence,
        ...(checked.version ? { version: checked.version } : {}),
        ...(checked.binaryPath ? { binaryPath: checked.binaryPath } : {}),
        models: [],
        capabilities: this.capabilities,
      };
    }
    const bin = this.options.binaryPath ?? 'muse';
    const found = this.options.spawnImpl ? bin : resolveHarnessBinary(bin, { env: this.options.env });
    const home = getEnvCaseInsensitive(this.options.env, 'HOME') || getEnvCaseInsensitive(this.options.env, 'USERPROFILE') || homedir();
    const hasAuthPresence = Boolean(
      this.options.spawnImpl
      || this.options.apiKey
      || (home && (existsSync(join(home, '.muse', 'auth.json')) || existsSync(join(home, '.config', 'muse')))),
    );
    return {
      id: 'muse',
      displayName: this.displayName,
      installed: Boolean(found),
      authenticated: Boolean(found) && hasAuthPresence,
      ...(found ? { binaryPath: found } : {}),
      models: [],
      capabilities: this.capabilities,
    };
  }

  async probeModels({ signal }: ProgramQuestion = {}): Promise<DriverModelList> {
    const models = await probeMuseModels({
      signal,
      binaryPath: this.options.binaryPath,
      env: this.options.env,
      apiKey: this.options.apiKey,
      requireOsContainment: this.options.requireOsContainment,
      stateDir: this.options.stateDir,
      spawnImpl: this.options.spawnImpl,
      spawnContainedImpl: this.options.spawnContainedImpl,
    });
    return { models };
  }

  async probeUsage(): Promise<DriverUsageLimits> {
    return this.lastUsage;
  }

  async mayHaveAdded({ left, known }: AddedMessagesQuestion): Promise<boolean> {
    if (left.openCalls?.length) return true;
    return hasGoneOn(this.recordHomes(), left.sessionId, known);
  }

  /** Where Muse can keep its records of conversations. */
  private recordHomes(): readonly string[] {
    const env = this.options.env ?? process.env;
    const { account, others } = this.recordFolders();
    const data = getEnvCaseInsensitive(env, 'XDG_DATA_HOME') || join(getEnvCaseInsensitive(env, 'HOME') || homedir(), '.local', 'share');
    return [account, join(data, 'muse'), ...others];
  }

  async openConversations({ signal }: ProgramQuestion = {}): Promise<StoredConversations> {
    signal?.throwIfAborted();
    const bin = this.options.binaryPath ?? 'muse';
    const found = this.options.spawnImpl ? bin : resolveHarnessBinary(bin, { env: this.options.env });
    if (!found) throw new ProgramNotInstalledError('Muse is not installed.');
    return openMuseConversations(this.serve([found, 'serve', '--disable-shell', '--disable-write'], {
      cwd: resolveSafeProbeCwd(),
      env: buildMuseHarnessEnv(this.options.env ?? process.env, undefined, this.options.apiKey),
    }), signal);
  }

  private serve(
    command: readonly string[],
    { cwd, env, sessionId, workspaceRoots, extraRoBinds, extraRwBinds }: Pick<ExternalProgramOptions, 'cwd' | 'sessionId' | 'workspaceRoots' | 'extraRoBinds' | 'extraRwBinds'>
      & { readonly env: Record<string, string> },
  ): MuseSubprocessLike {
    if (this.options.spawnImpl) return this.options.spawnImpl(command, { cwd, env });
    const handle = spawnExternalProgram(command, {
      cwd,
      env,
      driverId: 'muse',
      requireOsContainment: this.options.requireOsContainment,
      sessionId,
      workspaceRoots,
      extraRoBinds,
      extraRwBinds,
      stateDir: this.options.stateDir,
      spawnContainedImpl: this.options.spawnContainedImpl,
    });
    if (!handle.stdin || !handle.stdout) {
      try { handle.kill(); } catch { /* ignore */ }
      throw new Error('Muse Code CLI failed to open stdio pipes');
    }
    return {
      pid: handle.pid,
      stdin: handle.stdin,
      stdout: handle.stdout,
      stderr: handle.stderr,
      exited: handle.exited,
      kill: (sig) => handle.kill(sig),
    };
  }

  async startSession(sessionOpts: DriverSessionOptions): Promise<DriverSession> {
    assertDriverModelCompatible('muse', sessionOpts.model);
    const { spawnImpl, spawnContainedImpl } = this.options;
    const bin = programToStart('muse', 'muse', { ...this.options, isStandIn: Boolean(spawnImpl ?? spawnContainedImpl) });
    const sourceEnv = this.options.env ?? process.env;
    const effectiveParty = resolveEffectiveTurnInputParty(sessionOpts.turnInputParty, sourceEnv);
    const partyEnv = buildNonOwnerPartyEnv(effectiveParty, sourceEnv);
    const env = buildMuseHarnessEnv(sourceEnv, partyEnv, this.options.apiKey);
    const isNonOwnerSession = isNonOwnerTurn(effectiveParty, env);
    // Muse takes its permission profile and sandbox at start: a change of level starts it again.
    const level = sessionAutonomyLevel(sessionOpts);
    const fullAccess = !isNonOwnerSession && isFullAccessLevel(level);
    const approvalMode = fullAccess ? 'allowAll' : 'promptUnmatched';
    const permissionProfile = fullAccess
      ? ':unrestricted'
      : !isNonOwnerSession && level === 'high' ? ':auto-review' : ':ask-me';
    const isReadOnlySession = level === 'off' || isNonOwnerSession;
    const workspaceBinds = partitionWorkspaceBinds(
      sessionOpts.cwd,
      sessionOpts.additionalWorkspaceRoots,
      sessionOpts.readOnlyWorkspaceRoots,
      isReadOnlySession,
    );
    const extraWorkspaceRoots = workspaceBinds.allAdditionalRoots;
    const allWorkspaceRoots = [sessionOpts.cwd, ...extraWorkspaceRoots];
    // At Off Muse keeps its shell and file tools and asks; a message from a channel goes without them.
    const museServeArgs = buildMuseServeArgs(bin, isNonOwnerSession, extraWorkspaceRoots, fullAccess);

    const proc = this.serve(museServeArgs, {
      cwd: sessionOpts.cwd,
      env,
      sessionId: sessionOpts.sessionId,
      workspaceRoots: workspaceBinds,
      extraRoBinds: sessionOpts.attachmentsDir ? [sessionOpts.attachmentsDir] : undefined,
      extraRwBinds: sessionOpts.workingCopiesDir ? [sessionOpts.workingCopiesDir] : undefined,
    });

    let nextId = 1;
    let closed = false;
    let stopping = false;
    let disconnected = false;
    const sessionAbort = new AbortController();
    const streamAbort = new AbortController();
    const knownTurns = new KnownTurns();
    let museSessionId = '';
    let activeModel = sessionOpts.model;
    let chosen: DriverChoice = sessionOpts;
    /** Muse's models, read when a thinking level is chosen: only they say which levels there are. */
    let models: readonly DriverModelInfo[] = [];
    let pendingAbortedTurnStarts = 0;
    let untrackedAbortedTurns = 0;
    const itemAgentTexts = new Map<string, string>();
    const itemEmittedLen = new Map<string, number>();
    const itemKinds = new Map<string, string>();
    /** The part of each thought that came last. */
    const thoughtParts = new Map<string, string>();
    const shownSteps = new Map<string, { readonly label: string; readonly startedAt: number }>();
    /** Those of them that can go on after the reply and have no result yet. */
    const openSteps = new Map<string, { readonly kind: 'shell' | 'monitor' | 'subagent'; readonly label: string }>();
    /** Calls that go on after the reply that shows them, by the id of their row there. */
    const left = new Set<string>();
    /** The same from before Muse was started again: what became of them is read from it. */
    const lostCalls = new Set<string>();
    /** Results that wait for the rest of an output. The turn ends after them. */
    const readings = new Set<Promise<void>>();
    /** Messages that came with "…" at the end so far, which Muse also puts where it cuts one off. */
    const openEnds = new Set<string>();
    /** What Muse says while the rest of a message is being read. It comes after that rest. */
    let held: MuseNotice[] | undefined;
    const shell = new ShellCommands(sessionOpts.onShellCommand);
    const helperCommands = new HelperCommands(() => recordOf(this.recordHomes(), museSessionId));
    const readRan = (): Promise<readonly RanCommand[]> => helperCommands.read();
    let sawUnkeyedItemDelta = false;
    const abortedTurnIds = new Set<string>();
    const activeAbortedTurnIds = new Set<string>();
    const hardCancelTimersByTurnId = new Map<string, ReturnType<typeof setTimeout>>();
    const pendingStartHardCancelTimers = new Set<ReturnType<typeof setTimeout>>();
    const untrackedHardCancelTimers: ReturnType<typeof setTimeout>[] = [];
    const clearAllHardCancelTimers = (): void => {
      for (const t of hardCancelTimersByTurnId.values()) clearTimeout(t);
      hardCancelTimersByTurnId.clear();
      for (const t of pendingStartHardCancelTimers) clearTimeout(t);
      pendingStartHardCancelTimers.clear();
      while (untrackedHardCancelTimers.length > 0) {
        const t = untrackedHardCancelTimers.pop();
        if (t) clearTimeout(t);
      }
    };
    const clearHardCancelForTurnId = (id: string): void => {
      const t = hardCancelTimersByTurnId.get(id);
      if (t) {
        clearTimeout(t);
        hardCancelTimersByTurnId.delete(id);
      }
    };
    const clearOldestUntrackedHardCancel = (): void => {
      const t = untrackedHardCancelTimers.shift();
      if (t) clearTimeout(t);
    };
    const markAbortedTurnId = (id: string | undefined): void => {
      if (!id) {
        untrackedAbortedTurns += 1;
        return;
      }
      if (abortedTurnIds.size >= 64) {
        const oldest = abortedTurnIds.values().next().value;
        if (oldest !== undefined) abortedTurnIds.delete(oldest);
      }
      abortedTurnIds.add(id);
      if (activeAbortedTurnIds.size >= 64) {
        const oldestActive = activeAbortedTurnIds.values().next().value;
        if (oldestActive !== undefined) {
          activeAbortedTurnIds.delete(oldestActive);
          clearHardCancelForTurnId(oldestActive);
        }
      }
      activeAbortedTurnIds.add(id);
    };
    const pending = new Map<number, PendingReq>();
    const inflightApprovals = new Map<string, AbortController>();
    /** Approvals Muse has asked for and not yet resolved, as its latest message describes them. */
    const approvals = new Map<string, { params: Record<string, unknown>; asking: boolean; answered?: string }>();
    const itemRevisions = new Map<string, number>();
    /** Questions already put to the user; Muse may send one both as a request and as a notice. */
    const questionsSeen = new Map<string, true>();

    const setBoundedMap = <V>(map: Map<string, V>, key: string, value: V): void => {
      if (map.size >= MAX_MUSE_TRACKED_ITEMS && !map.has(key)) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      map.set(key, value);
    };

    const clearTurnTracking = (): void => {
      itemAgentTexts.clear();
      itemEmittedLen.clear();
      itemKinds.clear();
      thoughtParts.clear();
      openEnds.clear();
      shownSteps.clear();
      openSteps.clear();
      itemRevisions.clear();
      joinedTurnIds.clear();
      sawUnkeyedItemDelta = false;
      shell.endAll({ exceptLeft: true });
    };

    /** What goes on after the reply gets its result in the reply's row once Muse has it. */
    const leaveOpenSteps = (turn: ActiveTurn, isStopped: boolean): void => {
      for (const [id, { kind, label }] of openSteps) {
        left.add(id);
        shell.leave(id);
        if (kind !== 'subagent') ownReplies.leave(id, kind, label);
        if (!isStopped) safeInvokeCallback(() => { turn.callbacks.onToolResult(id, LEFT_RUNNING.status, LEFT_RUNNING.detail); });
      }
      openSteps.clear();
    };

    const endCommand = (id: string, item: Record<string, unknown>): void => {
      const { status, output } = resultOf(item);
      shell.end(id, status === 'done', () => output?.text);
    };

    const endLeft = async (id: string, item: Record<string, unknown>): Promise<void> => {
      left.delete(id);
      endCommand(id, item);
      const kept = keptOf(item);
      const read = kept ? await readKept(readOutput, kept, sessionOpts.cwd).catch(() => undefined) : undefined;
      safeInvokeCallback(() => { sessionOpts.onLateResult?.({ callId: id, ...resultOf(item, read) }); });
      ownReplies.leftEnded(id);
    };

    const endWithMuse = (callIds: readonly string[]): void => {
      for (const callId of callIds) {
        safeInvokeCallback(() => { sessionOpts.onLateResult?.({ callId, status: 'cancelled', detail: ENDED_WITH_MUSE }); });
      }
    };

    const recordItemDelta = (key: string, delta: string): void => {
      const prevLen = itemEmittedLen.get(key) ?? 0;
      setBoundedMap(itemEmittedLen, key, prevLen + delta.length);
      const prevText = itemAgentTexts.get(key) ?? '';
      if (prevText.length < MAX_MUSE_ITEM_PREFIX_BYTES) {
        const rem = MAX_MUSE_ITEM_PREFIX_BYTES - prevText.length;
        setBoundedMap(itemAgentTexts, key, `${prevText}${delta.slice(0, rem)}`);
      }
    };

    const recordItemFullText = (key: string, text: string): void => {
      setBoundedMap(itemEmittedLen, key, text.length);
      setBoundedMap(
        itemAgentTexts,
        key,
        text.length <= MAX_MUSE_ITEM_PREFIX_BYTES ? text : text.slice(0, MAX_MUSE_ITEM_PREFIX_BYTES),
      );
    };

    const extractParamSessionId = (params: Record<string, unknown>): string | undefined => {
      const sessionObj = asRecord(params['session']);
      const raw = typeof params['sessionId'] === 'string'
        ? params['sessionId']
        : typeof sessionObj?.['sessionId'] === 'string'
          ? sessionObj['sessionId']
          : typeof sessionObj?.['id'] === 'string'
            ? sessionObj['id']
            : undefined;
      return raw && raw.trim() ? raw.trim() : undefined;
    };

    interface ActiveTurn {
      callbacks: DriverTurnCallbacks;
      signal: AbortSignal;
      turnAbort: AbortController;
      output: string;
      /** The message that `output` ends with. */
      lastMessage?: string;
      /** The newest message of the user that Muse has come to, and those sent into this reply that it hasn't, in their order. */
      lastRead?: string;
      readonly unread: string[];
      usage?: DriverTurnUsage | undefined;
      /** Only shortens the conversation: it ends with that item, whatever turn Muse counts it to. */
      readonly isCompaction: boolean;
      readonly begunAt: number;
      resolve: (res: DriverTurnResult) => void;
      reject: (err: Error) => void;
    }
    let activeTurn: ActiveTurn | null = null;
    const ownReplies = new MuseOwnReplies(sessionOpts, ({ turnIds, kept }) => {
      const turnId = turnIds.at(-1);
      if (!turnId || closed || stopping || disconnected) return;
      endUnseenTurn(turnId);
      // Muse waits for an answer to what nobody was asked: with no turn it is declined.
      for (const { method, params } of kept) if (method.endsWith('/requested')) handleNotification(method, params);
    });
    /** Turns Muse began by itself that the running turn shows as well. They do not end it. */
    const joinedTurnIds = new Set<string>();
    /** Whether the running turn shows a turn of Muse, as far as it is known yet which one it is. */
    const isInTurn = (turnId: string): boolean => !activeTurnId || turnId === activeTurnId || joinedTurnIds.has(turnId);
    let heardAt = 0;
    // Takes a workflow helper's request between turns. A stopped turn leaves nobody.
    let lastCallbacks: DriverTurnCallbacks | null = null;
    let activeTurnInterruptFn: (() => void) | null = null;
    const stderrRing = createStderrRingBuffer();
    let handoffPrefix = formatHandoffPrefix(sessionOpts);
    // Muse has no system prompt to add to, so the read-only marks go with the first message.
    let folderNote = readOnlyFoldersNote(sessionOpts.readOnlyWorkspaceRoots);

    /** Why GoodVibes gave Muse up. */
    let failure: Error | undefined;
    /** Why nothing can be sent any more: Muse ended, or the session was closed. */
    const goneError = (): Error =>
      disconnected && !closed && !stopping
        ? failure ?? new Error(programEnded('Muse', stderrRing.tail()))
        : new Error(programClosed('Muse'));

    const writeMsg = (payload: Record<string, unknown>): { readonly ok: true } | { readonly ok: false; readonly error: Error } => {
      if (closed || disconnected) return { ok: false, error: goneError() };
      try {
        proc.stdin.write(`${JSON.stringify(payload)}\n`);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err : new Error(String(err)) };
      }
    };

    const evictWedgedChild = (leakedRpcId?: number): void => {
      const stuck = new Error('Muse did not stop when it was told to, so GoodVibes ended it. Send your message again.');
      failure ??= stuck;
      clearAllHardCancelTimers();
      pendingAbortedTurnStarts = 0;
      untrackedAbortedTurns = 0;
      activeAbortedTurnIds.clear();
      if (leakedRpcId !== undefined) {
        const leaked = pending.get(leakedRpcId);
        if (leaked) {
          pending.delete(leakedRpcId);
          if (leaked.timer) clearTimeout(leaked.timer);
          leaked.onRejectSync?.();
          leaked.reject(stuck);
        }
      }
      disconnected = true;
      sessionAbort.abort();
      streamAbort.abort();
      for (const ac of inflightApprovals.values()) {
        try { ac.abort('disconnected'); } catch { /* ignore */ }
      }
      inflightApprovals.clear();
      for (const p of pending.values()) {
        if (p.timer) clearTimeout(p.timer);
        p.onRejectSync?.();
        p.reject(stuck);
      }
      pending.clear();
      if (activeTurn) {
        const turn = activeTurn;
        activeTurn = null;
        activeTurnId = undefined;
        clearTurnTracking();
        turn.reject(stuck);
      }
      if (!closed && !stopping) {
        void stopChildGracefully(proc, { graceMs: PROGRAM_STOP_GRACE_MS, forcedExitMs: 5_000 }).catch(() => {});
      }
    };

    /** Without `timeoutMs` Muse has as long as it runs; whoever waits can end it. */
    const request = (
      method: string,
      params: Record<string, unknown>,
      timeoutMs?: number,
      hooks?: {
        readonly onResolveSync?: ((val: unknown) => void) | undefined;
        readonly onRejectSync?: PendingReq['onRejectSync'];
        readonly allowWhileStopping?: boolean | undefined;
        readonly onAssignedId?: ((rpcId: number) => void) | undefined;
      },
    ): Promise<unknown> => {
      if (closed || disconnected || (stopping && !hooks?.allowWhileStopping)) {
        hooks?.onRejectSync?.();
        return Promise.reject(goneError());
      }
      const id = nextId++;
      hooks?.onAssignedId?.(id);
      return new Promise<unknown>((resolve, reject) => {
        const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
          if (pending.delete(id)) {
            hooks?.onRejectSync?.();
            reject(new Error(`Muse did not answer within ${Math.round(timeoutMs / 1000)} seconds (${method}).`));
          }
        }, timeoutMs);
        if (timer) unrefTimer(timer);
        pending.set(id, { resolve, reject, timer, onResolveSync: hooks?.onResolveSync, onRejectSync: hooks?.onRejectSync });
        // Muse takes a command id on everything that acts on a session.
        const wireParams = method === 'initialize' ? params : { commandId: Bun.randomUUIDv7(), ...params };
        const writeRes = writeMsg({ jsonrpc: '2.0', id, method, params: wireParams });
        if (!writeRes.ok && pending.delete(id)) {
          clearTimeout(timer);
          hooks?.onRejectSync?.();
          reject(writeRes.error);
        }
      });
    };

    /** Stops a turn that is not shown (any more). A Muse that does not end it is ended itself. */
    const endUnseenTurn = (turnId: string): void => {
      markAbortedTurnId(turnId);
      const timer = setTimeout(() => {
        hardCancelTimersByTurnId.delete(turnId);
        evictWedgedChild();
      }, 5_000);
      unrefTimer(timer);
      hardCancelTimersByTurnId.set(turnId, timer);
      void request('turn/interrupt', { sessionId: museSessionId, turnId }, 2_000).catch(() => {});
    };

    const readSession = async (excludeItems: boolean): Promise<Record<string, unknown> | null> =>
      asRecord(await request('session/read', { sessionId: museSessionId, excludeItems }, SIDE_REQUEST_MS));

    /** Undefined when Muse doesn't say, as an older one. */
    const saysAtWork = (read: Record<string, unknown> | null): boolean | undefined => {
      const session = asRecord(read?.['session']);
      if (!session) return undefined;
      return typeof session['activeTurnId'] === 'string' || !['idle', 'notLoaded'].includes(String(session['status']));
    };

    const isMuseAtWork = async (): Promise<boolean | undefined> => saysAtWork(await readSession(true));

    const readOutput = (params: Readonly<Record<string, unknown>>): Promise<unknown> =>
      request('item/readOutput', { sessionId: museSessionId, ...params }, SIDE_REQUEST_MS);

    /** Muse is done with a turn, and word of that never came. How it ended, and what else is missing, is read. */
    const endUnsaid = async (turn: ActiveTurn): Promise<void> => {
      const read = await readSession(false).catch(() => null);
      if (activeTurn !== turn) return;
      const history = asRecord(read?.['history'])?.['items'];
      const items = Array.isArray(history) ? history.map((item) => asRecord(item)).filter((item) => item !== null) : [];
      if (turn.isCompaction) {
        const item = items.findLast(({ kind, recordedAt }) => kind === 'compaction' && Date.parse(String(recordedAt)) >= turn.begunAt);
        if (item && item['status'] !== 'inProgress') takeNotice('item/completed', { item });
        return;
      }
      const turnId = activeTurnId;
      // What came before the newest item that is known has been shown.
      const known = items.findLastIndex(({ itemId }) => itemRevisions.has(String(itemId)));
      for (const [at, item] of turnId ? items.entries() : []) {
        const { itemId, revision, status } = item;
        const seen = itemRevisions.get(String(itemId));
        if (typeof item['turnId'] !== 'string' || !isInTurn(item['turnId']) || status === 'inProgress' || seen === revision) continue;
        if (seen === undefined && at < known) continue;
        if (seen === undefined) takeNotice('item/started', { item });
        takeNotice('item/completed', { item });
      }
      const lastTurn = asRecord(read?.['lastTurn']);
      takeNotice('turn/completed', lastTurn && lastTurn['turnId'] === turnId ? lastTurn : { ...(turnId ? { turnId } : {}) });
    };

    /** Stops a turn. One that Muse had ended before, while word of that got lost, ends the way it did then. */
    const interruptTurn = async (turn: ActiveTurn, turnId: string | undefined): Promise<void> => {
      await request('turn/interrupt', { sessionId: museSessionId, ...(turnId ? { turnId } : {}) }, 2_000).catch(() => {});
      if (!turnId || turn.isCompaction || activeTurn !== turn) return;
      const read = await readSession(true).catch(() => null);
      if (saysAtWork(read) === false && asRecord(read?.['lastTurn'])?.['turnId'] === turnId) await endUnsaid(turn);
    };

    const readModels = async (): Promise<void> => {
      const { reasoningEffort } = chosen;
      if (!reasoningEffort || reasoningEffort === 'none' || models.length > 0) return;
      models = museModels(await request('model/list', {}, 5_000).catch(() => null));
    };

    const evaluateMuseApproval = async (approvalId: string, params: Record<string, unknown>): Promise<{
      readonly superseded: boolean;
      readonly approved: boolean;
      readonly scope: ApprovalScope;
    }> => {
      const prior = inflightApprovals.get(approvalId);
      if (prior) prior.abort('superseded');
      const approvalAbort = new AbortController();
      inflightApprovals.set(approvalId, approvalAbort);

      const turnRef = activeTurn;
      const reqTurnObj = asRecord(params['turn']);
      const reqTurnId = typeof reqTurnObj?.['id'] === 'string'
        ? reqTurnObj['id']
        : typeof params['turnId'] === 'string'
          ? params['turnId']
          : undefined;
      const hasUnsettledAbortedTurn =
        pendingAbortedTurnStarts > 0 || activeAbortedTurnIds.size > 0 || untrackedAbortedTurns > 0;
      // A helper of a workflow asks under turn ids of its own, and may ask long after the reply
      // that started the workflow has ended. Its request needs the session, not a running turn.
      const fromHelper = params['subagentOrigin'] !== undefined;
      const isStaleReqTurn = (!turnRef && (!fromHelper || hasUnsettledAbortedTurn))
        || (hasUnsettledAbortedTurn && !reqTurnId)
        || (pendingAbortedTurnStarts > 0 && !activeTurnId)
        || Boolean(reqTurnId && (abortedTurnIds.has(reqTurnId) || (!fromHelper && !isInTurn(reqTurnId))));
      // Nobody after a Stop, also while Muse has yet to confirm it and the stopped turn still stands.
      const callbacks = turnRef || fromHelper ? lastCallbacks : null;
      // A Stop aborts every open request itself, so a helper's does not end with its turn.
      const effectiveSignal = turnRef && !fromHelper
        ? AbortSignal.any([approvalAbort.signal, turnRef.signal, turnRef.turnAbort.signal, sessionAbort.signal])
        : AbortSignal.any([approvalAbort.signal, sessionAbort.signal]);

      let approved = false;
      let scope: ApprovalScope = 'once';
      // Muse does not pass "allow all" on to the helpers of a workflow: the level answers for them.
      const childAtFullAccess = fullAccess && fromHelper;
      try {
        if (childAtFullAccess && callbacks && !isStaleReqTurn) {
          approved = true;
        } else if (!isNonOwnerSession && !isStaleReqTurn && callbacks && !effectiveSignal.aborted && !closed && !stopping && !disconnected) {
          const req = { ...museApprovalCard(approvalId, params), signal: effectiveSignal };
          if (callbacks.onApprovalDetailed) {
            const detailed = await callbacks.onApprovalDetailed(req, effectiveSignal);
            approved = detailed.approved;
            scope = detailed.scope ?? 'once';
          } else {
            approved = await callbacks.onApproval(req, effectiveSignal);
          }
        }
      } catch {
        approved = false;
      } finally {
        if (inflightApprovals.get(approvalId) === approvalAbort) {
          inflightApprovals.delete(approvalId);
        }
      }

      // Fence post-await allow against approval cancellation, turn abort, turn replacement, or session close
      const wasAborted = approvalAbort.signal.aborted;
      const abortReason = wasAborted ? approvalAbort.signal.reason : undefined;
      const superseded = abortReason === 'approval-resolved' || abortReason === 'superseded';
      if (
        wasAborted
        || closed
        || stopping
        || disconnected
        || (!fromHelper && (
          !turnRef
          || activeTurn !== turnRef
          || turnRef.signal.aborted
          || turnRef.turnAbort.signal.aborted
        ))
      ) {
        approved = false;
      }
      return { superseded, approved, scope };
    };

    /** The choice that approves for `scope`, never for longer; without one that declines it is the abort choice. */
    const selectMuseChoice = (params: Record<string, unknown>, isApproved: boolean, scope: ApprovalScope = 'once'): string | undefined => {
      const desiredKinds = isApproved
        ? MUSE_APPROVE_KINDS
        : ['denied', 'deniedpolicyamendment', 'abort', 'deny', 'reject_once', 'reject'];
      const wanted = museCardScopes(params).find((offered) => offered === scope) ?? 'once';
      let best: { choiceId: string; rank: number } | undefined;
      for (const choice of museChoices(params)) {
        const kind = museChoiceKind(choice);
        const kindIdx = desiredKinds.indexOf(kind);
        if (kindIdx === -1) continue;
        let breadth = 0;
        if (isApproved) {
          if (museApprovingScope(choice) !== wanted) continue;
          const named = typeof choice['scope'] === 'string' ? choice['scope'].trim().toLowerCase() : '';
          // Of the wider ones the workspace comes first; for once, a choice that says so.
          breadth = wanted === 'workspace'
            ? (named === 'workspace' ? 0 : named === 'project' ? 1 : 2)
            : (named !== '' ? 0 : 1);
        }
        const rank = breadth * desiredKinds.length + kindIdx;
        if (!best || rank < best.rank) best = { choiceId: String(choice['choiceId']).trim(), rank };
      }
      return best?.choiceId;
    };

    const answerMuseApproval = async (approvalId: string): Promise<void> => {
      const entry = approvals.get(approvalId);
      if (!entry) return;
      entry.asking = true;
      const { superseded, approved, scope } = await evaluateMuseApproval(approvalId, entry.params);
      if (superseded) return;
      entry.asking = false;
      if (closed || disconnected) return;
      // The latest message names the requirement to decide and the choices for it.
      const latest = entry.params;
      const choiceId = selectMuseChoice(latest, approved, scope)
        ?? (approved ? selectMuseChoice(latest, false) : undefined);
      if (!choiceId) {
        // Muse offers no way to say this: stop the turn rather than answer yes.
        const turnId = typeof latest['turnId'] === 'string' ? latest['turnId'] : activeTurnId;
        if (turnId) {
          await request('turn/interrupt', { sessionId: museSessionId, turnId }, 2_000).catch(() => {});
        }
        return;
      }
      const requirementId = requirementOf(latest);
      entry.answered = JSON.stringify(requirementId);
      await request('approval/decide', {
        sessionId: typeof latest['sessionId'] === 'string' ? latest['sessionId'] : museSessionId,
        approvalId,
        ...(requirementId !== undefined ? { requirementId } : {}),
        choiceId,
      }, 10_000).catch(() => {});
    };

    const answerMuseQuestion = async (params: Record<string, unknown>): Promise<void> => {
      const userInputId = typeof params['userInputId'] === 'string' ? params['userInputId'] : '';
      if (!userInputId || questionsSeen.has(userInputId)) return;
      setBoundedMap(questionsSeen, userInputId, true);
      const { ids, questions } = museQuestions(params);
      const key = `question:${userInputId}`;
      const settled = new AbortController();
      inflightApprovals.set(key, settled);
      const turnRef = activeTurn;
      const turnId = typeof params['turnId'] === 'string' ? params['turnId'] : undefined;
      const stale = !turnRef || Boolean(turnId && (abortedTurnIds.has(turnId) || !isInTurn(turnId)));
      const answers = turnRef && !stale && !isNonOwnerSession && !closed && !stopping && !disconnected
        ? await askQuestions(
          turnRef.callbacks,
          questionRequest({ callId: userInputId, toolName: 'request_user_input', questions }),
          AbortSignal.any([settled.signal, turnRef.signal, turnRef.turnAbort.signal, sessionAbort.signal]),
        )
        : undefined;
      // Settled somewhere else: Muse no longer waits for this one.
      if (settled.signal.aborted && settled.signal.reason === 'question-settled') return;
      if (inflightApprovals.get(key) === settled) inflightApprovals.delete(key);
      if (closed || disconnected) return;
      const cancel = async (): Promise<void> => {
        await request('userInput/cancel', {
          sessionId: museSessionId,
          userInputId,
          reason: 'The user declined to answer.',
        }, 10_000).catch(() => {});
      };
      if (!answers || activeTurn !== turnRef) {
        await cancel();
        return;
      }
      await request('userInput/answer', {
        sessionId: museSessionId,
        userInputId,
        answers: questions.map((question, i) => {
          const chosen = answerValues(question.options.map((o) => o.label), { options: answers[i]?.options ?? [] });
          const typed = answers[i]?.text;
          return {
            questionId: ids[i],
            ...(chosen.length === 0
              ? {}
              : question.multiSelect ? { selectedLabels: chosen } : { selectedLabel: chosen[0] }),
            ...(typed ? (chosen.length > 0 ? { note: typed } : { freeText: typed }) : {}),
          };
        }),
      }).catch(cancel);
    };

    const handleServerRequest = (id: number | string, method: string, params: Record<string, unknown>): void => {
      // The decision goes through the `approval/requested` notice and `approval/decide`.
      if (method === 'approval/request' || method === 'userInput/request') {
        writeMsg({ jsonrpc: '2.0', id, result: {} });
        return;
      }
      if (method === 'userInput/requested') {
        writeMsg({ jsonrpc: '2.0', id, result: {} });
        if (activeTurn || !ownReplies.keepRequest({ method, params })) void answerMuseQuestion(params);
        return;
      }
      writeMsg({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported method: ${method}` } });
    };

    const safeInvokeCallback = (fn: () => void): void => {
      try {
        fn();
      } catch {
        /* isolate observer callback errors from Muse transport loop */
      }
    };

    /** Notes what Muse has running and what has ended, as Muse says it and before anything is kept for later. */
    const noteWork = (method: string, params: Record<string, unknown>): void => {
      const sessionId = extractParamSessionId(params);
      if (sessionId && museSessionId && sessionId !== museSessionId) return;
      const isTurnRunning = activeTurn !== null;
      const item = asRecord(params['item']);
      if (method === 'turn/modelAttemptStarted') ownReplies.noteAsked();
      else if (method === 'monitor/inboxItemAdmitted') ownReplies.noteMonitor(params, isTurnRunning);
      else if (item?.['kind'] === 'subagent' || item?.['kind'] === 'workflow') {
        ownReplies.noteHelper(method, item, isTurnRunning);
        if (item['kind'] !== 'workflow') return;
        // It has helpers too, and is no step of the reply, which goes on beside it.
        const id = String(item['itemId'] ?? item['id'] ?? '');
        if (method === 'item/completed' || item['status'] !== 'inProgress' || isResultReady(item)) endCommand(id, item);
        else shell.note(id, { isBackground: true, readRan });
      } else if (item?.['kind'] === 'backgroundTerminalCompletion' && method === 'item/completed') ownReplies.noteCommandEnd(item, isTurnRunning);
    };

    const takeNotice = (method: string, params: Record<string, unknown>): void => {
      noteWork(method, params);
      handleNotification(method, params);
    };

    const handleNotification = (method: string, params: Record<string, unknown>): void => {
      if (method === 'usage/changed') {
        const normalized = museUsageToLimits(params);
        if (normalized.available) {
          this.lastUsage = normalized;
          activeTurn?.callbacks.onUsageLimitsUpdate?.(normalized);
        }
        return;
      }
      const notifSessionId = extractParamSessionId(params);
      if (notifSessionId && museSessionId && notifSessionId !== museSessionId) {
        // Only the approvals of this session's helpers pass, and the later messages about them.
        const approvalId = method.startsWith('approval/') ? extractMuseApprovalId(params) : undefined;
        const ofHelper = method.startsWith('approval/') && (
          params['subagentOrigin'] !== undefined
          || (approvalId !== undefined && approvals.get(approvalId)?.params['subagentOrigin'] !== undefined)
        );
        if (!ofHelper) return;
      }
      if (held && /^(?:item|turn|session)\//.test(method)) {
        held.push({ method, params });
        return;
      }
      if (method === 'view/gap') {
        const gapErr = new Error('Muse left out a part of what happened in this conversation, so it has to be opened again.');
        failure ??= gapErr;
        clearAllHardCancelTimers();
        disconnected = true;
        sessionAbort.abort();
        streamAbort.abort();
        for (const ac of inflightApprovals.values()) {
          try { ac.abort(); } catch { /* ignore */ }
        }
        inflightApprovals.clear();
        for (const p of pending.values()) {
          if (p.timer) clearTimeout(p.timer);
          p.onRejectSync?.();
          p.reject(gapErr);
        }
        pending.clear();
        if (activeTurn) {
          const turn = activeTurn;
          activeTurn = null;
          activeTurnId = undefined;
          clearTurnTracking();
          turn.reject(gapErr);
        }
        if (!closed && !stopping) {
          void stopChildGracefully(proc, { graceMs: PROGRAM_STOP_GRACE_MS, forcedExitMs: 5_000 }).catch(() => {});
        }
        return;
      }
      if (!activeTurn && (method.startsWith('approval/') || method.startsWith('userInput/')) && ownReplies.keepRequest({ method, params })) {
        return;
      }
      if (method === 'userInput/requested') {
        void answerMuseQuestion(params);
        return;
      }
      if (method === 'userInput/settled') {
        const userInputId = typeof params['userInputId'] === 'string' ? params['userInputId'] : '';
        inflightApprovals.get(`question:${userInputId}`)?.abort('question-settled');
        inflightApprovals.delete(`question:${userInputId}`);
        return;
      }
      if (method === 'approval/requested') {
        const approvalId = extractMuseApprovalId(params);
        if (approvalId) {
          setBoundedMap(approvals, approvalId, { params, asking: false });
          void answerMuseApproval(approvalId);
        }
        return;
      }
      if (method === 'approval/updated') {
        const approvalId = extractMuseApprovalId(params);
        const entry = approvalId ? approvals.get(approvalId) : undefined;
        if (!approvalId || !entry) return;
        const before = entry.params;
        entry.params = { ...before, ...params };
        // A card that is up is replaced when it no longer says what is asked. An approval already
        // answered asks again for a further stage.
        const asksAgain = entry.asking
          ? museCardState(approvalId, before) !== museCardState(approvalId, entry.params)
          : entry.answered !== undefined && entry.answered !== JSON.stringify(requirementOf(entry.params));
        if (asksAgain) void answerMuseApproval(approvalId);
        return;
      }
      if (method === 'approval/resolved') {
        const approvalId = extractMuseApprovalId(params);
        if (approvalId) {
          approvals.delete(approvalId);
          const ac = inflightApprovals.get(approvalId);
          ac?.abort('approval-resolved');
          inflightApprovals.delete(approvalId);
        }
        return;
      }
      const notifTurnObj = asRecord(params['turn']);
      const notifItemObj = asRecord(params['item']);
      const leftId = words(notifItemObj?.['itemId'], notifItemObj?.['id']);
      if (notifItemObj && leftId && left.has(leftId)) {
        if (method === 'item/completed' || isResultReady(notifItemObj)) void endLeft(leftId, notifItemObj);
        return;
      }
      const notifTurnId = typeof notifTurnObj?.['id'] === 'string'
        ? notifTurnObj['id']
        : typeof params['turnId'] === 'string'
          ? params['turnId']
          : typeof notifItemObj?.['turnId'] === 'string'
            ? notifItemObj['turnId']
            : undefined;
      if (method === 'turn/started' && notifTurnId) knownTurns.began(notifTurnId);
      if (method === 'turn/completed') {
        knownTurns.isAtEnd();
        if (notifTurnId && activeAbortedTurnIds.has(notifTurnId)) {
          activeAbortedTurnIds.delete(notifTurnId);
          clearHardCancelForTurnId(notifTurnId);
          return;
        }
        if (!notifTurnId && untrackedAbortedTurns > 0) {
          // Consume the untracked aborted turn's completion BEFORE the stale-notification gate
          // so subsequent turns are never permanently deadlocked when Muse omits `turnId`.
          untrackedAbortedTurns = Math.max(0, untrackedAbortedTurns - 1);
          clearOldestUntrackedHardCancel();
          return;
        }
      }
      if (!activeTurn) {
        const isOfStoppedTurn = pendingAbortedTurnStarts > 0 || (notifTurnId !== undefined && abortedTurnIds.has(notifTurnId));
        if (!isOfStoppedTurn) ownReplies.keep({ method, params }, notifTurnId);
        return;
      }
      if (pendingAbortedTurnStarts > 0 && !activeTurnId) return;
      const hasUnsettledAbortedTurn =
        pendingAbortedTurnStarts > 0 || activeAbortedTurnIds.size > 0 || untrackedAbortedTurns > 0;
      if (hasUnsettledAbortedTurn && !notifTurnId) {
        return;
      }
      if (notifTurnId && abortedTurnIds.has(notifTurnId)) return;
      if (notifTurnId && !isInTurn(notifTurnId)) {
        if (method !== 'turn/started') return;
        // Muse begins one by itself before it comes to ours.
        joinedTurnIds.add(notifTurnId);
      }

      const appendMuseDelta = (chunk: string, messageKey: string): void => {
        if (!chunk || !activeTurn) return;
        const turnRef = activeTurn;
        // Muse can write several messages in one turn, as when one was added to it.
        const shown = turnRef.output && messageKey !== turnRef.lastMessage ? `\n\n${chunk}` : chunk;
        turnRef.lastMessage = messageKey;
        turnRef.output += shown;
        safeInvokeCallback(() => {
          turnRef.callbacks.onDelta(shown);
        });
      };

      /** What the turn has used so far, over all its model requests. */
      const reportUsage = (inputTokens: number, outputTokens: number, cacheReadTokens: number | undefined): void => {
        if (!activeTurn || (inputTokens <= 0 && outputTokens <= 0 && cacheReadTokens === undefined)) return;
        const turnUsage: DriverTurnUsage = {
          inputTokens,
          outputTokens,
          ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
        };
        const turnRef = activeTurn;
        turnRef.usage = turnUsage;
        safeInvokeCallback(() => {
          turnRef.callbacks.onUsage?.(turnUsage);
        });
      };

      // Muse sends one of these for each model request.
      if (method === 'session/tokenUsage') {
        const used = addMuseRequestUsage(activeTurn.usage, params);
        reportUsage(used.inputTokens, used.outputTokens, used.cacheReadTokens);
        return;
      }

      if (method === 'turn/retryScheduled' || method === 'turn/modelRetryScheduled') {
        const turnRef = activeTurn;
        const { reason, errorKind, httpStatus } = params;
        const cause = [reason, errorKind].find((v): v is string => typeof v === 'string' && v.trim() !== '') ?? 'request failed';
        safeInvokeCallback(() => {
          turnRef.callbacks.onRetry?.({
            attempt: museTokens(params['attempt']),
            maxAttempts: museTokens(params['maxAttempts']),
            delayMs: museTokens(params['retryDelayMs']),
            reason: `${cause.replaceAll('_', ' ')}${typeof httpStatus === 'number' ? ` (HTTP ${httpStatus})` : ''}`,
          });
        });
        return;
      }

      if (method === 'session/todoListChanged') {
        const turnRef = activeTurn;
        safeInvokeCallback(() => { showTaskList(turnRef.callbacks, 'tasks', readTaskList(params['items']) ?? []); });
        return;
      }

      if (method === 'item/delta') {
        const field = typeof params['field'] === 'string' ? params['field'] : undefined;
        // A thought comes in parts: "summary.0", "summary.1".
        const thoughtPart = field?.startsWith('summary') === true ? field : undefined;
        if (field && field !== 'text' && field !== 'content' && !thoughtPart) return;
        const delta = typeof params['delta'] === 'string' ? params['delta'] : typeof params['text'] === 'string' ? params['text'] : '';
        if (delta) {
          const rawDeltaId = params['itemId'] ?? params['id'] ?? notifItemObj?.['itemId'] ?? notifItemObj?.['id'];
          const hasDeltaId = typeof rawDeltaId === 'string' && rawDeltaId.trim().length > 0;
          const deltaKey = hasDeltaId ? rawDeltaId.trim() : '__agent__';
          const trackedKind = hasDeltaId ? itemKinds.get(deltaKey) : undefined;
          if (trackedKind === 'reasoning' || trackedKind === 'thinking' || thoughtPart) {
            const isNewPart = thoughtPart !== undefined && thoughtParts.get(deltaKey) !== thoughtPart;
            const shown = isNewPart && itemEmittedLen.has(deltaKey) ? `\n\n${delta}` : delta;
            if (thoughtPart) setBoundedMap(thoughtParts, deltaKey, thoughtPart);
            recordItemDelta(deltaKey, shown);
            const turnRef = activeTurn;
            safeInvokeCallback(() => {
              turnRef.callbacks.onThinkingDelta?.(shown);
            });
            return;
          }
          if (trackedKind !== undefined && trackedKind !== 'message' && trackedKind !== 'agentMessage') {
            return;
          }
          if (!hasDeltaId) sawUnkeyedItemDelta = true;
          const said = openEnds.delete(deltaKey) ? `…${delta}` : delta;
          const isOpen = hasDeltaId && said.endsWith('…');
          if (isOpen) openEnds.add(deltaKey);
          const shown = isOpen ? said.slice(0, -1) : said;
          if (!shown) return;
          recordItemDelta(deltaKey, shown);
          appendMuseDelta(shown, deltaKey);
        }
      } else if (method === 'item/started' || method === 'item/updated' || method === 'item/completed') {
        const item = notifItemObj ?? params;
        const callId = String(item['itemId'] ?? item['id'] ?? item['callId'] ?? '').trim();
        const rev = typeof item['revision'] === 'number' ? item['revision'] : undefined;
        if (callId && rev !== undefined) {
          const prevRev = itemRevisions.get(callId) ?? -1;
          if (rev < prevRev) return;
          setBoundedMap(itemRevisions, callId, rev);
        }
        const explicitKind = typeof item['kind'] === 'string'
          ? item['kind']
          : typeof item['type'] === 'string'
            ? item['type']
            : undefined;
        const kind = explicitKind ?? (callId ? itemKinds.get(callId) : undefined) ?? 'tool';
        if (callId && kind) setBoundedMap(itemKinds, callId, kind);
        if (kind === 'userMessage' && callId && callId !== activeTurn.lastRead) {
          const { callbacks, lastRead, unread, output } = activeTurn;
          activeTurn.lastRead = callId;
          // The first is the one that asked for the reply.
          const read = lastRead !== undefined || output ? unread.splice(0, 1) : [];
          if (read.length > 0) safeInvokeCallback(() => { callbacks.onTakenIn?.(read); });
        }
        if (kind === 'userMessage' || kind === 'reminderChild') return;
        if (kind === 'compaction') {
          const turnRef = activeTurn;
          const { status, outcome } = item;
          const reason = [item['failureReason'], item['reason']].find((v): v is string => typeof v === 'string' && v.trim() !== '');
          const state = method !== 'item/completed' ? 'running' : status === 'completed' && (!outcome || outcome === 'compacted') ? 'done' : 'failed';
          safeInvokeCallback(() => { turnRef.callbacks.onCompaction?.(state, reason); });
          if (!turnRef.isCompaction || state === 'running') return;
          activeTurn = null;
          activeTurnId = undefined;
          // Its end is reported once more, and must not end the next turn.
          if (notifTurnId) abortedTurnIds.add(notifTurnId);
          clearTurnTracking();
          if (state === 'failed' && status !== 'cancelled') {
            turnRef.reject(new Error(sanitizeDriverErrorText(reason ?? 'Muse could not shorten the conversation')));
          } else {
            turnRef.resolve({ content: '', cancelled: status === 'cancelled', ...(turnRef.usage ? { usage: turnRef.usage } : {}) });
          }
          return;
        }
        if (kind === 'reasoning' || kind === 'thinking') {
          const text = thoughtOf(item);
          if (text) {
            const msgKey = callId || '__reasoning__';
            const prevText = itemAgentTexts.get(msgKey) ?? '';
            const prevLen = itemEmittedLen.get(msgKey) ?? prevText.length;
            const turnRef = activeTurn;
            if (prevLen === 0) {
              safeInvokeCallback(() => {
                turnRef.callbacks.onThinkingDelta?.(text);
              });
              recordItemFullText(msgKey, text);
            } else if (text.startsWith(prevText) && text.length > prevLen) {
              const suffix = text.slice(prevLen);
              safeInvokeCallback(() => {
                turnRef.callbacks.onThinkingDelta?.(suffix);
              });
              recordItemFullText(msgKey, text);
            }
          }
          return;
        }
        if (kind === 'message' || kind === 'agentMessage') {
          const given = typeof item['text'] === 'string' ? item['text'] : '';
          const show = (text: string): void => {
            if (!text) return;
            const msgKey = callId || '__agent__';
            let prevText = itemAgentTexts.get(msgKey) ?? '';
            let prevLen = itemEmittedLen.get(msgKey) ?? prevText.length;
            let matchedUnkeyed = false;
            if (prevLen === 0 && sawUnkeyedItemDelta) {
              const unkeyedText = itemAgentTexts.get('__agent__') ?? '';
              const unkeyedLen = itemEmittedLen.get('__agent__') ?? unkeyedText.length;
              if (unkeyedLen > 0 && unkeyedText && text.startsWith(unkeyedText) && text.length >= unkeyedLen) {
                prevText = unkeyedText;
                prevLen = unkeyedLen;
                matchedUnkeyed = true;
              } else if (unkeyedLen > 0 && unkeyedText && text.length <= unkeyedLen && unkeyedText.endsWith(text)) {
                recordItemFullText(msgKey, text);
                return;
              }
            }
            if (prevLen === 0) {
              appendMuseDelta(text, msgKey);
              recordItemFullText(msgKey, text);
            } else if (text.startsWith(prevText)) {
              if (text.length > prevLen) {
                appendMuseDelta(text.slice(prevLen), matchedUnkeyed ? '__agent__' : msgKey);
                recordItemFullText(msgKey, text);
                if (matchedUnkeyed) {
                  recordItemFullText('__agent__', text);
                }
              } else if (text.length === prevLen) {
                recordItemFullText(msgKey, text);
              }
            }
          };
          if (method !== 'item/completed') {
            // Of one that is cut off, its end says what it is.
            if (item['truncated'] !== true) show(given);
            return;
          }
          const kept = keptOf(item);
          if (!kept) {
            show(messageIn(item, given));
            return;
          }
          const turnRef = activeTurn;
          const behind: MuseNotice[] = [];
          held = behind;
          let read: KeptRead | undefined;
          void doneOrAborted(
            readKept(readOutput, kept, sessionOpts.cwd).then((it) => { read = it; }),
            AbortSignal.any([turnRef.signal, sessionAbort.signal]),
          ).then(() => {
            held = undefined;
            if (activeTurn === turnRef) show(messageIn(item, given, read?.text));
            for (const next of behind) handleNotification(next.method, next.params);
          });
          return;
        }
        if (!isStep(kind)) return;
        const step = stepOf(item, kind);
        // Its list of steps arrives by itself and shows as the plan.
        if (isPlan(step.toolName)) return;
        const isEnd = method === 'item/completed' || isResultReady(item);
        const known = callId ? shownSteps.get(callId) : undefined;
        // A helper's item goes on after its result.
        if (isResultReady(item) && known && !openSteps.has(callId)) return;
        if (step.command) shell.note(callId, kind === 'subagent' ? { ...step.command, readRan } : step.command);
        const goesOnAs = kind === 'subagent' ? kind : step.toolName === 'monitor' ? 'monitor' : step.command ? 'shell' : undefined;
        if (isEnd) openSteps.delete(callId);
        else if (callId && goesOnAs) openSteps.set(callId, { kind: goesOnAs, label: step.label });
        const turnRef = activeTurn;
        // What is said at its end can be less than what was said at its beginning.
        if (!known || (!isEnd && known.label !== step.label)) {
          const startedAt = known?.startedAt ?? Date.now();
          if (callId) setBoundedMap(shownSteps, callId, { label: step.label, startedAt });
          safeInvokeCallback(() => {
            turnRef.callbacks.onToolCall({ callId: callId || randomUUID(), toolName: step.toolName, label: step.label, status: 'running', startedAt });
          });
        }
        if (!isEnd || !callId) return;
        let read: KeptRead | undefined;
        const showResult = (): void => {
          const { status, detail, error, output } = resultOf(item, read);
          safeInvokeCallback(() => { turnRef.callbacks.onToolResult(callId, status, detail, error, output); });
        };
        endCommand(callId, item);
        const kept = keptOf(item);
        if (!kept) {
          showResult();
          return;
        }
        const reading = doneOrAborted(
          readKept(readOutput, kept, sessionOpts.cwd).then((it) => { read = it; }),
          AbortSignal.any([turnRef.signal, sessionAbort.signal]),
        ).then(showResult).finally(() => { readings.delete(reading); });
        readings.add(reading);
      } else if (method === 'item/toolCall') {
        const callId = String(params['callId'] ?? params['id'] ?? randomUUID());
        const toolName = String(params['toolName'] ?? params['name'] ?? 'muse_tool');
        const turnRef = activeTurn;
        safeInvokeCallback(() => {
          turnRef.callbacks.onToolCall({
            callId,
            toolName,
            label: String(params['label'] ?? `Muse ${toolName}`),
            status: 'running',
            startedAt: Date.now(),
          });
        });
      } else if (method === 'item/toolResult') {
        const callId = String(params['callId'] ?? params['id'] ?? '');
        if (callId) {
          const isErr = params['isError'] === true || params['status'] === 'error';
          const detail = typeof params['detail'] === 'string' ? firstChars(params['detail'], 200) : undefined;
          const errText = isErr
            ? (typeof params['error'] === 'string' ? firstChars(params['error'], 200) : (detail ?? 'Tool error'))
            : undefined;
          const turnRef = activeTurn;
          safeInvokeCallback(() => {
            turnRef.callbacks.onToolResult(
              callId,
              isErr ? 'error' : 'done',
              detail,
              errText,
              typeof params['detail'] === 'string' ? { kind: 'text', text: params['detail'] } : undefined,
            );
          });
        }
      } else if (method === 'turn/completed') {
        const turnObj = asRecord(params['turn']) ?? params;
        const completedTurnId = typeof turnObj['id'] === 'string'
          ? turnObj['id']
          : typeof params['turnId'] === 'string'
            ? params['turnId']
            : undefined;
        // Ignore stale turn/completed from an earlier aborted turn so Turn 2 is never cancelled!
        if (activeTurn.isCompaction || (completedTurnId && activeTurnId && completedTurnId !== activeTurnId)) {
          return;
        }
        if (completedTurnId && joinedTurnIds.has(completedTurnId)) return;
        // The turn's own numbers stand for output and cache; its input is the sum of the requests.
        const turnTotal = asRecord(params['usage']) ?? asRecord(turnObj['usage']);
        if (turnTotal && joinedTurnIds.size === 0) {
          const sum = activeTurn.usage;
          reportUsage(
            sum?.inputTokens ?? museTokens(turnTotal['inputTokens']) ?? 0,
            museTokens(turnTotal['outputTokens']) ?? sum?.outputTokens ?? 0,
            museCachedTokens(turnTotal) ?? sum?.cacheReadTokens,
          );
        }
        // A workflow helper's card stays up: the workflow goes on after the reply.
        for (const [key, ac] of inflightApprovals) {
          if (approvals.get(key)?.params['subagentOrigin'] !== undefined) continue;
          try { ac.abort(); } catch { /* ignore */ }
          inflightApprovals.delete(key);
        }
        const turn = activeTurn;
        const status = String(params['terminal'] ?? turnObj['terminal'] ?? params['status'] ?? turnObj['status'] ?? 'completed').toLowerCase();
        const isStopped = status === 'interrupted' || status === 'cancelled' || status === 'aborted';
        leaveOpenSteps(turn, isStopped);
        activeTurn = null;
        activeTurnId = undefined;
        clearTurnTracking();
        const settle = (end: () => void): void => {
          if (readings.size === 0) end();
          else void Promise.all(readings).then(end);
        };
        if (status === 'failed' || status === 'error') {
          const rawErr = params['error'] ?? turnObj['error'];
          const errObj = asRecord(rawErr);
          const quotaObj = asRecord(errObj?.['quota']);
          const rawQuotaResetMs = quotaObj?.['resetsAtMs'];
          const quotaResetMs = typeof rawQuotaResetMs === 'number' && Number.isFinite(rawQuotaResetMs) && rawQuotaResetMs > 0
            ? Math.min(rawQuotaResetMs < 1e12 ? rawQuotaResetMs * 1000 : rawQuotaResetMs, 8.64e15)
            : undefined;
          const rawErrText = typeof rawErr === 'string'
            ? rawErr
            : typeof errObj?.['message'] === 'string'
              ? errObj['message']
              : typeof params['reason'] === 'string'
                ? params['reason']
                : 'Muse turn failed';
          const errText = sanitizeDriverErrorText(rawErrText);
          if (isMuseUsageLimitFailure(rawErrText) || quotaResetMs !== undefined) {
            const resetAt = quotaResetMs ?? museUsageLimitResetAt(this.lastUsage);
            let resetIso: string | undefined;
            if (typeof resetAt === 'number' && Number.isFinite(resetAt) && resetAt > 0 && resetAt <= 8.64e15) {
              try {
                resetIso = new Date(resetAt).toISOString();
              } catch {
                resetIso = undefined;
              }
            }
            const resetHint = resetIso ? ` (resets at ${resetIso})` : '';
            settle(() => { turn.reject(new Error(`Muse quota limit reached${resetHint}: ${errText}`)); });
          } else {
            settle(() => { turn.reject(new Error(errText)); });
          }
        } else {
          settle(() => {
            turn.resolve({
              content: turn.output,
              cancelled: isStopped,
              ...(turn.usage ? { usage: turn.usage } : {}),
            });
          });
        }
      }
    };

    /** Shows in the running turn what Muse did by itself before it, and what it still does. */
    const showOwnReply = ({ turnIds, kept }: MuseOwnReply): void => {
      for (const turnId of turnIds) if (turnId !== activeTurnId) joinedTurnIds.add(turnId);
      for (const { method, params } of kept) handleNotification(method, params);
    };

    /** Everything after a line that has no room goes on. Who waits for what was in it hears why it doesn't come. */
    const leaveOut = (line: TooLargeMessage): void => {
      heardAt = Date.now();
      const { answers, asks } = line;
      const reason = tooLargeText('Muse', line);
      if (asks !== undefined) writeMsg({ jsonrpc: '2.0', id: asks, error: { code: -32000, message: 'The request is too large.' } });
      if (answers === undefined) {
        safeInvokeCallback(() => activeTurn?.callbacks.onNote?.(reason));
        return;
      }
      const asked = pending.get(answers);
      pending.delete(answers);
      if (asked?.timer) clearTimeout(asked.timer);
      asked?.onRejectSync?.();
      asked?.reject(new TooLargeError(reason));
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
          handleServerRequest(id, method, asRecord(msg['params']) ?? {});
        } else if (method) {
          takeNotice(method, asRecord(msg['params']) ?? {});
        } else if (typeof id === 'number') {
          const p = pending.get(id);
          if (p) {
            pending.delete(id);
            if (p.timer) clearTimeout(p.timer);
            const err = asRecord(msg['error']);
            if (err) {
              p.onRejectSync?.(true);
              p.reject(new Error(sanitizeDriverErrorText(err['message'] ?? 'Muse RPC error'), { cause: asRecord(err['data'])?.['kind'] }));
            } else {
              p.onResolveSync?.(msg['result']);
              p.resolve(msg['result']);
            }
          }
        }
      };
      try {
        while (!closed && !streamAbort.signal.aborted) {
          const { value, done } = await reader.read();
          const lines = done ? [...lineBuf.push(decoder.decode()), ...lineBuf.flush()] : lineBuf.push(decoder.decode(value, { stream: true }));
          for (const line of lines) {
            const reading = readJsonLine(line, takeMessage);
            if (reading) await reading;
          }
          if (done) break;
        }
      } catch (err) {
        if (!streamAbort.signal.aborted && !closed && !stopping) {
          stderrRing.append(err instanceof Error ? err.message : String(err));
        }
      } finally {
        streamAbort.signal.removeEventListener('abort', onStreamAbort);
        clearAllHardCancelTimers();
        disconnected = true;
        await cancelReaderOnce();
        reader.releaseLock();
        await lastWordsRead(stderrRead);
        sessionAbort.abort();
        streamAbort.abort();
        for (const ac of inflightApprovals.values()) ac.abort('disconnected');
        inflightApprovals.clear();
        if (!closed && !stopping) {
          void stopChildGracefully(proc, { graceMs: PROGRAM_STOP_GRACE_MS, forcedExitMs: 5_000 }).catch(() => {});
        }
        const gone = goneError();
        for (const p of pending.values()) {
          if (p.timer) clearTimeout(p.timer);
          p.onRejectSync?.();
          p.reject(gone);
        }
        pending.clear();
        shell.endAll();
        endWithMuse([...left]);
        if (activeTurn) {
          const turn = activeTurn;
          activeTurn = null;
          turn.reject(gone);
        }
      }
    };

    const stderrRead = drainStream(proc.stderr, stderrRing, streamAbort.signal);
    void readLoop();

    let resumed = false;
    // A stopped start ends the program now: the closed stream fails every request still waiting.
    const onStartAbort = (): void => { streamAbort.abort(); };
    try {
      sessionOpts.startSignal?.addEventListener('abort', onStartAbort, { once: true });
      sessionOpts.startSignal?.throwIfAborted();
      const mcpServersConfig = isNonOwnerSession ? undefined : buildMuseMcpServersConfig(sessionOpts.mcpServers);
      // Mandatory MSP initialize handshake before session/resume or session/start
      const initResult = asRecord(await request('initialize', {
        clientInfo: { name: 'goodvibes', title: 'GoodVibes', version: GOODVIBES_VERSION },
        capabilities: {
          requestedCapabilities: mcpServersConfig ? ['sessionMcp'] : [],
        },
      }));
      const schemaVersion = asRecord(initResult?.['schema'])?.['version'];
      if (schemaVersion !== undefined && schemaVersion !== 1) {
        throw new Error(`This Muse version speaks protocol ${String(schemaVersion)}; GoodVibes supports 1.`);
      }
      const museHome = initResult?.['museHome'];
      if (typeof museHome === 'string' && isAbsolute(museHome)) this.home = museHome;
      const initialized = writeMsg({ jsonrpc: '2.0', method: 'initialized' });
      if (!initialized.ok) throw initialized.error;
      const grantedCapabilities = Array.isArray(initResult?.['grantedCapabilities'])
        ? initResult['grantedCapabilities'].filter((c): c is string => typeof c === 'string')
        : [];
      const mcpConfig = mcpServersConfig && grantedCapabilities.includes('sessionMcp')
        ? { mcpServers: mcpServersConfig }
        : undefined;
      // The approval mode and permission profile are always sent: Muse's own default need not match the level.
      const cleanModel = sessionOpts.model ? normalizeMuseModelId(sessionOpts.model) : undefined;
      let started: Record<string, unknown> | null = null;
      if (sessionOpts.resumeSessionId) {
        try {
          const rawResumed = await request('session/resume', {
            sessionId: sessionOpts.resumeSessionId,
            ...(cleanModel ? { modelId: cleanModel } : {}),
            ...(mcpConfig !== undefined ? { config: mcpConfig } : {}),
            permissionProfile,
            excludeItems: true,
          });
          // Any non-throwing JSON-RPC result (including `null` or `true`) confirms session/resume succeeded
          started = asRecord(rawResumed);
          resumed = true;
        } catch (err) {
          if (closed || stopping || disconnected) throw err;
          if (err instanceof Error && err.cause === 'sessionInUse') {
            // A new one, begun with the history as text, would part the conversation.
            throw new Error(`This conversation is open in another Muse. Close it there, then send the message again. Muse says: ${err.message}`);
          }
          started = null;
          resumed = false;
        }
      }
      if (!resumed) {
        started = asRecord(await request('session/start', {
          workspaceRoot: sessionOpts.cwd,
          ...(extraWorkspaceRoots.length > 0 ? { workspaceRoots: allWorkspaceRoots } : {}),
          providerId: 'meta',
          ...(cleanModel ? { modelId: cleanModel } : {}),
          approvalMode,
          permissionProfile,
          ...(mcpConfig !== undefined ? { config: mcpConfig } : {}),
        }));
        // Nobody can be asked about these any more.
        endWithMuse((sessionOpts.resumeOpenCalls ?? []).map(({ callId }) => callId));
      } else {
        // Resumed session already retains its history on the agent; avoid duplicating handoff context on Turn 1
        handoffPrefix = '';
        knownTurns.reopened(sessionOpts.resumeKnown);
        for (const { callId } of sessionOpts.resumeOpenCalls ?? []) lostCalls.add(callId);
      }
      museSessionId = (started ? extractParamSessionId(started) : undefined)
        ?? (resumed ? sessionOpts.resumeSessionId : undefined)
        ?? sessionOpts.sessionId;
      if (resumed) {
        // Fail closed: never allow a resumed session to keep the approval mode of an earlier level.
        await request('session/setApprovalMode', { sessionId: museSessionId, mode: approvalMode });
        // If session/resume explicitly reported a different model than requested, align it via session/setModel
        const startedSessionRec = asRecord(started?.['session']);
        const rawReportedModel =
          typeof started?.['modelId'] === 'string'
            ? started['modelId']
            : typeof started?.['model'] === 'string'
              ? started['model']
              : typeof startedSessionRec?.['modelId'] === 'string'
                ? startedSessionRec['modelId']
                : typeof startedSessionRec?.['model'] === 'string'
                  ? startedSessionRec['model']
                  : undefined;
        const reportedNormalized = rawReportedModel ? normalizeMuseModelId(rawReportedModel) : undefined;
        if (cleanModel && reportedNormalized && reportedNormalized !== cleanModel) {
          await request(
            'session/setModel',
            { sessionId: museSessionId, model: { modelId: cleanModel, providerId: 'meta' } },
          ).catch((err) => {
            if (closed || stopping || disconnected) throw err;
          });
        }
      }
      await readModels();
      if (disconnected) throw goneError();
    } catch (err) {
      closed = true;
      sessionAbort.abort();
      streamAbort.abort();
      await stopChildGracefully(proc, { graceMs: PROGRAM_STOP_GRACE_MS, forcedExitMs: 5_000 });
      throw err;
    } finally {
      // The signal is the turn's: once started, the program outlives its Stop.
      sessionOpts.startSignal?.removeEventListener('abort', onStartAbort);
    }

    let completedTurns = 0;
    let activeTurnId: string | undefined;
    let stopPromise: Promise<void> | null = null;
    let startedAnew = !resumed && sessionOpts.resumeSessionId !== undefined;

    return {
      driverId: 'muse',
      sessionId: sessionOpts.sessionId,
      isAlive: () => !closed && !disconnected,
      // What it has running ends with the program.
      hasBackgroundWork: () => ownReplies.isWaiting || (!closed && !disconnected && ownReplies.hasWork),
      backgroundWork: () => (closed || disconnected ? [] : ownReplies.work),
      lastHeardAt: () => heardAt,
      commands: () => [COMPACT_COMMAND],
      resumeState: () => (museSessionId
        ? { sessionId: museSessionId, known: knownTurns.position, openCalls: [...lostCalls, ...left].map((callId) => ({ callId })) }
        : undefined),
      readAdded: async (): Promise<AddedMessages | undefined> => {
        if (closed || disconnected || activeTurn || ownReplies.hasWork) return undefined;
        const { sessionId, cwd } = sessionOpts;
        return knownTurns.read(async (known) => {
          const read = asRecord(await request('session/read', { sessionId: museSessionId, excludeItems: false }));
          const added = await addedIn(read ?? {}, { sessionId, cwd, known, readAt: Date.now(), readOutput, openCalls: [...lostCalls] });
          for (const { callId } of added.results ?? []) lostCalls.delete(callId);
          return added;
        });
      },
      noteAdded: (_turns, position) => { knownTurns.has(position); },
      showOwnTurn: async (callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        if (activeTurn) throw new Error(programBusy('Muse'));
        const own = signal.aborted ? undefined : ownReplies.take();
        const turnId = own?.turnIds.at(-1);
        if (!own || !turnId) return { content: '', cancelled: signal.aborted };
        const { promise, resolve, reject } = Promise.withResolvers<DriverTurnResult>();
        const turnAbort = new AbortController();
        let cancelFallbackTimer: ReturnType<typeof setTimeout> | undefined;
        const cleanup = (): void => {
          activeTurnId = undefined;
          turnAbort.abort('turn-ended');
          signal.removeEventListener('abort', onAbort);
          if (activeTurnInterruptFn === onAbort) activeTurnInterruptFn = null;
          clearTimeout(cancelFallbackTimer);
          endWatch();
        };
        const myTurn: ActiveTurn = {
          callbacks,
          signal,
          turnAbort,
          output: '',
          unread: [],
          isCompaction: false,
          begunAt: Date.now(),
          resolve: (result) => { cleanup(); resolve(result); },
          reject: (error) => { cleanup(); reject(error); },
        };
        const endWatch = watchReply({
          isAtWork: isMuseAtWork,
          hasBegun: () => true,
          onDone: () => { void endUnsaid(myTurn); },
        });
        const onAbort = (): void => {
          if (turnAbort.signal.aborted) return;
          lastCallbacks = null;
          turnAbort.abort('turn-interrupted');
          for (const ac of inflightApprovals.values()) ac.abort('turn-aborted');
          inflightApprovals.clear();
          void interruptTurn(myTurn, turnId);
          cancelFallbackTimer = setTimeout(() => {
            if (activeTurn !== myTurn) return;
            endUnseenTurn(turnId);
            activeTurn = null;
            leaveOpenSteps(myTurn, true);
            clearTurnTracking();
            myTurn.resolve({ content: myTurn.output, cancelled: true, ...(myTurn.usage ? { usage: myTurn.usage } : {}) });
          }, 2_000);
          unrefTimer(cancelFallbackTimer);
        };
        clearTurnTracking();
        activeTurn = myTurn;
        activeTurnId = turnId;
        lastCallbacks = callbacks;
        activeTurnInterruptFn = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
        safeInvokeCallback(() => { callbacks.onPromptSent?.(); });
        showOwnReply(own);
        if ((closed || disconnected) && activeTurn === myTurn) {
          activeTurn = null;
          myTurn.reject(goneError());
        }
        return promise;
      },
      sendTurn: async (prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        const isCompaction = isCompactCommand(prompt);
        // Muse does not shorten the conversation while it writes in it.
        if (isCompaction) {
          const endWatch = watchReply({ isAtWork: isMuseAtWork, hasBegun: () => true, onDone: () => { ownReplies.noteOver(); } });
          await doneOrAborted(ownReplies.over(), AbortSignal.any([signal, sessionAbort.signal])).finally(endWatch);
        }
        if (closed || stopping || disconnected) throw goneError();
        if (activeTurn) {
          throw new Error(programBusy('Muse'));
        }
        if (typeof sessionOpts.maxTurns === 'number' && sessionOpts.maxTurns > 0 && completedTurns >= sessionOpts.maxTurns) {
          throw new Error(`Muse session reached maxTurns limit (${sessionOpts.maxTurns})`);
        }
        if (signal.aborted) {
          lastCallbacks = null;
          return { content: '', cancelled: true };
        }
        if (startedAnew) {
          startedAnew = false;
          safeInvokeCallback(() => { callbacks.onStartedAnew?.(); });
        }
        return new Promise<DriverTurnResult>((resolve, reject) => {
          let abortRequested = false;
          let turnStartSettled = false;
          let hasMuseAccepted = false;
          let countedAbortedStart = false;
          let turnStartRpcId: number | undefined;
          let trackedAsUntrackedAbort = false;
          let hardCancelTimer: ReturnType<typeof setTimeout> | null = null;
          let cancelFallbackTimer: ReturnType<typeof setTimeout> | null = null;
          const cleanup = (): void => {
            signal.removeEventListener('abort', onAbort);
            if (activeTurnInterruptFn === onAbort) {
              activeTurnInterruptFn = null;
            }
            if (cancelFallbackTimer) {
              clearTimeout(cancelFallbackTimer);
              cancelFallbackTimer = null;
            }
            endWatch();
          };
          let hardCancelTimerBucket: 'pending-start' | 'untracked' | 'turn-id' | null = null;
          let hardCancelTimerTurnId: string | undefined;
          const removeHardCancelTimerFromBucket = (timer: ReturnType<typeof setTimeout>): void => {
            pendingStartHardCancelTimers.delete(timer);
            const idx = untrackedHardCancelTimers.indexOf(timer);
            if (idx !== -1) untrackedHardCancelTimers.splice(idx, 1);
            if (hardCancelTimerTurnId && hardCancelTimersByTurnId.get(hardCancelTimerTurnId) === timer) {
              hardCancelTimersByTurnId.delete(hardCancelTimerTurnId);
            }
          };
          const armHardCancelEviction = (
            bucket: 'pending-start' | 'untracked' | 'turn-id',
            detachedTurnId?: string,
          ): void => {
            if (hardCancelTimer) return;
            const timer = setTimeout(() => {
              hardCancelTimer = null;
              hardCancelTimerBucket = null;
              removeHardCancelTimerFromBucket(timer);
              // Bound hung-cancel teardown (matching AcpAgentDriver): if Muse ignores turn/interrupt
              // and neither settles turn/start nor emits turn/completed within 5s, evict the wedged child
              // so Turn 2+ never wedges for 10 minutes or blackholes approvals.
              evictWedgedChild(turnStartRpcId);
            }, 5_000);
            unrefTimer(timer);
            hardCancelTimer = timer;
            hardCancelTimerBucket = bucket;
            hardCancelTimerTurnId = detachedTurnId;
            if (bucket === 'turn-id' && detachedTurnId) {
              const prev = hardCancelTimersByTurnId.get(detachedTurnId);
              if (prev) clearTimeout(prev);
              hardCancelTimersByTurnId.set(detachedTurnId, timer);
            } else if (bucket === 'pending-start') {
              pendingStartHardCancelTimers.add(timer);
            } else {
              untrackedHardCancelTimers.push(timer);
            }
          };
          const turnAbort = new AbortController();
          const myTurn: ActiveTurn = {
            callbacks,
            signal,
            turnAbort,
            output: '',
            unread: [],
            isCompaction,
            begunAt: Date.now(),
            resolve: (r) => { if (!r.cancelled) completedTurns += 1; activeTurnId = undefined; turnAbort.abort('turn-ended'); cleanup(); resolve(r); },
            reject: (e) => { activeTurnId = undefined; turnAbort.abort('turn-ended'); cleanup(); reject(e); },
          };
          const endWatch = watchReply({
            isAtWork: isMuseAtWork,
            hasBegun: () => hasMuseAccepted,
            onDone: () => { void endUnsaid(myTurn); },
          });
          const onAbort = (): void => {
            if (abortRequested) return;
            abortRequested = true;
            lastCallbacks = null;
            turnAbort.abort('turn-interrupted');
            if (activeTurnInterruptFn === onAbort) {
              activeTurnInterruptFn = null;
            }
            for (const ac of inflightApprovals.values()) ac.abort('turn-aborted');
            inflightApprovals.clear();
            void interruptTurn(myTurn, activeTurnId);
            if (!cancelFallbackTimer) {
              cancelFallbackTimer = setTimeout(() => {
                if (activeTurn === myTurn) {
                  const detachedTurnId = activeTurnId;
                  if (detachedTurnId) {
                    markAbortedTurnId(detachedTurnId);
                    armHardCancelEviction('turn-id', detachedTurnId);
                  } else if (!turnStartSettled) {
                    if (!countedAbortedStart) {
                      countedAbortedStart = true;
                      pendingAbortedTurnStarts += 1;
                    }
                    armHardCancelEviction('pending-start');
                  } else {
                    trackedAsUntrackedAbort = true;
                    markAbortedTurnId(undefined);
                    armHardCancelEviction('untracked');
                  }
                  activeTurn = null;
                  activeTurnId = undefined;
                  leaveOpenSteps(myTurn, true);
                  clearTurnTracking();
                  myTurn.resolve({ content: myTurn.output, cancelled: true });
                }
              }, 2_000);
              unrefTimer(cancelFallbackTimer);
            }
          };
          clearTurnTracking();
          activeTurn = myTurn;
          lastCallbacks = callbacks;
          activeTurnInterruptFn = onAbort;
          signal.addEventListener('abort', onAbort, { once: true });
          const effectivePrompt = `${folderNote ? `${folderNote}\n\n` : ''}${handoffPrefix}${prompt}`;
          // Due again if Muse refuses the request that carries it.
          const sentPrefix = handoffPrefix;
          const sentNote = folderNote;
          const clearAbortedStartCounter = (): void => {
            turnStartSettled = true;
            if (countedAbortedStart) {
              countedAbortedStart = false;
              pendingAbortedTurnStarts = Math.max(0, pendingAbortedTurnStarts - 1);
            }
          };
          const { effort: reasoningEffort, refused } = usableChoice(
            chosen,
            models.find(({ id }) => activeModel !== undefined && normalizeMuseModelId(id) === normalizeMuseModelId(activeModel))?.options,
          );
          if (refused.length > 0) safeInvokeCallback(() => { callbacks.onOptionsRefused?.(refused); });
          void request(
            isCompaction ? 'session/compact' : 'turn/start',
            isCompaction ? { sessionId: museSessionId } : {
              commandId: newTurnId(sessionOpts.sessionId),
              sessionId: museSessionId,
              input: museInput(effectivePrompt, callbacks.attachments),
              displayText: prompt,
              workspaceRoots: allWorkspaceRoots,
              ifBusy: 'queue',
              ...(reasoningEffort ? { reasoningEffort } : {}),
            },
            undefined,
            {
              onAssignedId: (rpcId) => {
                turnStartRpcId = rpcId;
              },
              onResolveSync: (res) => {
                clearAbortedStartCounter();
                hasMuseAccepted = true;
                const r = asRecord(res);
                const t = asRecord(r?.['turn']);
                const startedTurnId = typeof r?.['turnId'] === 'string'
                  ? r['turnId']
                  : typeof t?.['id'] === 'string'
                    ? t['id']
                    : undefined;
                if (startedTurnId) knownTurns.began(startedTurnId);
                if (activeTurn !== myTurn) {
                  if (abortRequested) {
                    if (startedTurnId) {
                      if (trackedAsUntrackedAbort) {
                        trackedAsUntrackedAbort = false;
                        untrackedAbortedTurns = Math.max(0, untrackedAbortedTurns - 1);
                      }
                      if (hardCancelTimer) {
                        removeHardCancelTimerFromBucket(hardCancelTimer);
                        hardCancelTimerBucket = 'turn-id';
                        hardCancelTimerTurnId = startedTurnId;
                        const prev = hardCancelTimersByTurnId.get(startedTurnId);
                        if (prev && prev !== hardCancelTimer) clearTimeout(prev);
                        hardCancelTimersByTurnId.set(startedTurnId, hardCancelTimer);
                      } else {
                        armHardCancelEviction('turn-id', startedTurnId);
                      }
                      markAbortedTurnId(startedTurnId);
                    } else {
                      if (!trackedAsUntrackedAbort) {
                        trackedAsUntrackedAbort = true;
                        markAbortedTurnId(undefined);
                      }
                      if (hardCancelTimer) {
                        if (hardCancelTimerBucket !== 'untracked') {
                          removeHardCancelTimerFromBucket(hardCancelTimer);
                          hardCancelTimerBucket = 'untracked';
                          hardCancelTimerTurnId = undefined;
                          untrackedHardCancelTimers.push(hardCancelTimer);
                        }
                      } else {
                        armHardCancelEviction('untracked');
                      }
                    }
                    // Target Turn 1 specifically by `turnId` so we interrupt late-acked Turn 1
                    // even if Turn 2 has already started, without disturbing Turn 2!
                    if (startedTurnId && startedTurnId !== activeTurnId) {
                      void request('turn/interrupt', { sessionId: museSessionId, turnId: startedTurnId }, 2_000).catch(() => {});
                    }
                  }
                  return;
                }
                if (startedTurnId) activeTurnId = startedTurnId;
                if (isCompaction && r?.['status'] !== 'accepted') {
                  activeTurn = null;
                  myTurn.reject(new Error(typeof r?.['reason'] === 'string' ? sanitizeDriverErrorText(r['reason']) : 'Muse has nothing to shorten'));
                  return;
                }
                if (abortRequested) {
                  // Do NOT mark `startedTurnId` in `abortedTurnIds` while `myTurn` is still activeTurn:
                  // doing so would self-drop `turn/completed`, forcing a 2s hang and losing final usage.
                  // (`cancelFallbackTimer` marks it only if the 2s fallback detaches `myTurn`.)
                  void request('turn/interrupt', { sessionId: museSessionId, ...(startedTurnId ? { turnId: startedTurnId } : {}) }, 2_000).catch(() => {});
                }
              },
              onRejectSync: (refused) => {
                if (refused) {
                  handoffPrefix = sentPrefix;
                  folderNote = sentNote;
                  safeInvokeCallback(() => { callbacks.onPromptRefused?.(); });
                }
                clearAbortedStartCounter();
                // If an aborted turn/start itself rejected, Muse never started it and no turn/completed
                // will arrive — release untracked abort state and its hard-cancel timer immediately.
                if (abortRequested && activeTurn !== myTurn) {
                  if (trackedAsUntrackedAbort) {
                    trackedAsUntrackedAbort = false;
                    untrackedAbortedTurns = Math.max(0, untrackedAbortedTurns - 1);
                  }
                  if (hardCancelTimer) {
                    clearTimeout(hardCancelTimer);
                    removeHardCancelTimerFromBucket(hardCancelTimer);
                    hardCancelTimer = null;
                    hardCancelTimerBucket = null;
                    hardCancelTimerTurnId = undefined;
                  }
                }
              },
            },
          ).catch((err: unknown) => {
            if (activeTurn === myTurn) {
              activeTurn = null;
              myTurn.reject(err instanceof Error ? err : new Error(String(err)));
            }
          });
          // Still waiting for its answer: the request was written.
          if (turnStartRpcId !== undefined && pending.has(turnStartRpcId)) {
            if (!isCompaction) {
              handoffPrefix = '';
              folderNote = undefined;
            }
            safeInvokeCallback(() => { callbacks.onPromptSent?.(); });
          }
          // Muse comes to the message after what it began by itself.
          const own = isCompaction ? undefined : ownReplies.take();
          if (own) showOwnReply(own);
        });
      },
      steer: async (
        prompt: string,
        attachments?: readonly AttachmentRecord[],
        _isTyped?: boolean,
        _options?: readonly OptionValue[],
        message?: SteeredMessage,
      ) => {
        if (closed || stopping || disconnected) throw goneError();
        if (pendingAbortedTurnStarts > 0 || activeAbortedTurnIds.size > 0 || untrackedAbortedTurns > 0) {
          throw new Error(programStopping('Muse'));
        }
        if (!activeTurn) {
          throw new SteerNotPossibleError(`Cannot steer Muse session "${sessionOpts.sessionId}": no active turn in flight`);
        }
        if (!activeTurnId) throw new SteerNotPossibleError('Muse has not started this turn yet');
        const { unread } = activeTurn;
        const id = message?.messageId ?? '';
        unread.push(id);
        try {
          await request('turn/steer', {
            sessionId: museSessionId,
            expectedTurnId: activeTurnId,
            input: museInput(prompt, attachments),
          }, SIDE_REQUEST_MS);
        } catch (err) {
          const at = unread.indexOf(id);
          if (at >= 0) unread.splice(at, 1);
          throw err;
        }
      },
      setOptions: async (next: DriverChoice) => {
        chosen = next;
        await readModels();
      },
      setModel: async (model: string, next: DriverChoice = chosen) => {
        if (closed || stopping || disconnected) throw goneError();
        assertDriverModelCompatible('muse', model);
        const cleanModel = normalizeMuseModelId(model);
        if (!cleanModel) return;
        await request('session/setModel', {
          sessionId: museSessionId,
          model: { modelId: cleanModel, providerId: 'meta' },
        });
        activeModel = model;
        chosen = next;
        await readModels();
      },
      interrupt: async () => {
        if (closed || stopping || disconnected) throw goneError();
        activeTurnInterruptFn?.();
      },
      stop: async () => {
        if (stopPromise) return stopPromise;
        stopPromise = (async () => {
          if (closed) return;
          stopping = true;
          activeTurnInterruptFn = null;
          clearAllHardCancelTimers();
          sessionAbort.abort();
          for (const ac of inflightApprovals.values()) {
            try { ac.abort(); } catch { /* ignore */ }
          }
          inflightApprovals.clear();
          await stopChildGracefully(proc, {
            cancel: async () => {
              if (!disconnected) {
                await request('turn/interrupt', { sessionId: museSessionId }, 1_000, { allowWhileStopping: true }).catch(() => {});
              }
            },
            graceMs: PROGRAM_STOP_GRACE_MS,
            forcedExitMs: 5_000,
          });
          closed = true;
          streamAbort.abort();
          for (const p of pending.values()) {
            if (p.timer) clearTimeout(p.timer);
            p.reject(new Error('Muse session stopped'));
          }
          pending.clear();
          if (activeTurn) {
            const turn = activeTurn;
            activeTurn = null;
            turn.reject(new Error('Muse session stopped'));
          }
        })();
        return stopPromise;
      },
    };
  }
}
