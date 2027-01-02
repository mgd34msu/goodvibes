import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { ApprovalAnswer, ApprovalQuestion, AttachmentRecord, DriverStatusRecord, RiskClass } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import {
  buildConciseHarnessAppendPrompt,
  buildNonOwnerPartyEnv,
  readOnlyFoldersNote,
  buildOpenCodeHarnessEnv,
  createStderrRingBuffer,
  drainStream,
  extractHarnessApprovalTargets,
  formatHandoffPrefix,
  hasHarnessWritePayload,
  idsOfTurns,
  isRateLimitOrQuotaError,
  openCodeDirs,
  partitionWorkspaceBinds,
  answerValues,
  askQuestions,
  questionRequest,
  resolveEffectiveHarnessRiskClass,
  resolveEffectiveTurnInputParty,
  resolveHarnessBinary,
  isFullAccessLevel,
  SteerNotPossibleError,
  SteerNotSentError,
  resolveSafeProbeCwd,
  ProgramNotInstalledError,
  programToStart,
  readTaskList,
  sanitizeMcpServers,
  showTaskList,
  spawnExternalProgram,
  PROGRAM_STOP_GRACE_MS,
  isCompactCommand,
  backgroundWorkLabel,
  doneOrAborted,
  firstStart,
  lastWordsRead,
  LEFT_RUNNING,
  orAborted,
  watchReply,
  withAdded,
  type AddedMessagesQuestion,
  type AgentDriver,
  type DriverAuthStatus,
  type DriverBackgroundWork,
  type DriverChoice,
  type DriverCommand,
  type DriverModelList,
  type DriverSession,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnPoint,
  type DriverTurnResult,
  type DriverTurnUsage,
  type DriverUsageLimits,
  type FirstStart,
  type KnownPosition,
  type OptionValue,
  type ProgramQuestion,
  type ProgramRecordFolders,
  type SteeredMessage,
  type StoredConversations,
} from '@goodvibes/driver-core';
import {
  ContainmentUnavailableError,
  readBoundedJsonStrict,
  readBoundedTextStrict,
  stopChildGracefully,
  type spawnContainedProcess,
  type ContainedProcessHandle,
} from '@goodvibes/sandbox';
import { hasGoneOn, readAddedLater, readAddedV1, readNewestMessageV1 } from './external-messages.ts';
import { listOpenCodeCommands, openCodeCommandOf, openCodeLastModel } from './commands.ts';
import { openedOrAborted, QUIET_LIMIT_MS, readData, type OpenCodeEvent } from './event-stream.ts';
import { joinGivenServer, missingServerNote, missingServersNote, type GivenServerConversation } from './user-server-mcp.ts';
import { checkGivenServer, givenServerBase, openCodeAuthorization, type GivenOpenCodeServer } from './user-server.ts';
import { leftBy, OpenCodeLeftCalls } from './background-calls.ts';
import { openCodeMessage, positionOf, type OpenCodeMessage } from './message-pages.ts';
import { cutReplyError, isCutShort, MISSED_MESSAGES, readMessagesFrom, readOpenRequests, silentError } from './missed-events.ts';
import { openCodeDefaultModel } from './default-model.ts';
import { NO_DEFAULT_NOTE, OpenCodeChoices, readAgentOption, readOpenCodeOffer } from './model-options.ts';
import { changeIn, filesGiven, finishedCall, openCodeToolOutput } from './tool-display.ts';
import { OpenCodeHelperSessions, openCodeSessionReader } from './helper-sessions.ts';
import { isHelperReport, isMarked, isOfCompaction, TypedMessages } from './message-ownership.ts';
import { OpenCodeOwnReplies } from './unprompted-replies.ts';
import { pointsInCopy } from './rewind-copy.ts';
import { openCodeConversations, type RunningOpenCode } from './stored-conversations.ts';
import { isEndedCommand, OpenCodeShellCommands } from './shell-commands.ts';
import { takeBack } from './rewind.ts';
import { firstChars, programBusy, programClosed, programEnded, skillCallLabel, unrefTimer } from '@goodvibes/contracts';
import {
  addOpenCodeStepUsage,
  allocateLoopbackPort,
  answerOpenCodeRequest,
  assertLoopbackBaseUrl,
  buildOpenCodePermissionRules,
  discardBody,
  encodeOpenCodeDirectoryHeader,
  encodeSafePathSegment,
  endsWithRules,
  extractOpenCodeRateLimitHeaders,
  listOpenCodeModels,
  readOpenCodeCallInput,
  OPENCODE_REQUEST_TIMEOUT_MS,
  OPENCODE_LAST_STOP_MS,
  OPENCODE_STOP_CHECK_MS,
  OPENCODE_STOP_LIMIT_MS,
  openCodeParts,
  openCodeTurnFailure,
  pause,
  reopenDelayMs,
  requestOpenCode,
  sendOpenCodeReply,
  splitOpenCodeModel,
  steerOpenCodeSessionHttp,
  updateOpenCodePartTextState,
  whenOpenCodeAnswers,
  withAnswerLimit,
  withOpeningLimit,
  type OpenCodeGap,
  type OpenCodeGeneration,
  type OpenCodePermissionRule,
  type OpenCodeServer,
  type OpenCodeSseStreamState,
} from './session-controls.ts';
import { StartedServers, withoutPlace } from './session-servers.ts';
import {
  createOpenCodeV2Session,
  openCodeV2DefaultModel,
  listOpenCodeV2Models,
  openCodeV2Rules,
  openCodeV2Session,
  setOpenCodeV2Agent,
  type OpenCodeV2Rule,
} from './v2.ts';

export {
  allocateLoopbackPort,
  assertLoopbackBaseUrl,
  encodeOpenCodeDirectoryHeader,
  extractOpenCodeRateLimitHeaders,
  updateOpenCodePartTextState,
  type OpenCodeSseStreamState,
} from './session-controls.ts';

export { takeLeftServersAway } from './user-server-mcp.ts';

export type OpenCodeFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface OpenCodeDriverOptions {
  readonly binaryPath?: string | undefined;
  /** Optional already-running loopback HTTP server URL (for managed or test servers). */
  readonly baseUrl?: string | undefined;
  readonly password?: string | undefined;
  /** The user's own running server, which GoodVibes then uses in place of one it starts. */
  readonly server?: GivenOpenCodeServer | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** A managed policy that requires OS containment: the program is contained, or it does not start. */
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  /** Where running programs are recorded, so that the next daemon start can stop ones left behind. */
  readonly stateDir?: string | undefined;
  readonly fetchImpl?: OpenCodeFetchLike | undefined;
  readonly spawnContainedImpl?: typeof spawnContainedProcess | undefined;
}

/** In place of a server's name, when OpenCode has none of them. */
const EVERY_SERVER = '*';
/** Every program of this computer can reach a server GoodVibes starts. */
const MIN_PASSWORD_CHARS = 16;
/** A forced stop kills the server right after asking it to end. */
const FORCED_STOP_GRACE_MS = 10;
const EXIT_NOTICE_MS = 500;
/** OpenCode 1 says only when asked which helpers go on after a reply. */
const WORK_CHECK_MS = 5_000;
/** How long until OpenCode is asked again what it waits for, when it could not be reached. */
const REQUESTS_RETRY_MS = 1_000;
/** Two texts of one reply would run together without it. */
const BETWEEN_TEXTS = '\n\n';
const MAX_HANDLED_PERMISSIONS = 2_048;
const MAX_RESPONSE_JSON_BYTES = 8 * 1024 * 1024;
function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** The questions of a `question.asked` event; OpenCode takes a typed answer unless it says not to. */
function openCodeQuestions(request: Readonly<Record<string, unknown>>): ApprovalQuestion[] {
  const raw = Array.isArray(request['questions']) ? request['questions'] : [];
  return raw.map((entry, index) => {
    const item = asRecord(entry);
    const header = typeof item?.['header'] === 'string' && item['header'].trim() ? item['header'].trim() : undefined;
    const question = typeof item?.['question'] === 'string' && item['question'].trim()
      ? item['question'].trim()
      : header ?? `Question ${index + 1}`;
    const options = (Array.isArray(item?.['options']) ? item['options'] : []).map((value) => {
      const option = asRecord(value);
      const label = typeof option?.['label'] === 'string' ? option['label'] : '';
      const description = typeof option?.['description'] === 'string' ? option['description'] : undefined;
      return { label, ...(description ? { description } : {}) };
    });
    return {
      question,
      ...(header ? { header } : {}),
      options,
      multiSelect: item?.['multiple'] === true,
      allowText: item?.['custom'] !== false,
    };
  });
}

/** A new session takes its model as `{ id, providerID }`, and only with both. */
function createModel(model: string | undefined): { readonly model?: { readonly id: string; readonly providerID: string } } {
  if (!model) return {};
  const { providerID, modelID } = splitOpenCodeModel(model);
  return providerID ? { model: { id: modelID, providerID } } : {};
}

/** What one turn has been told about itself, by events and by the reply. */
interface OpenCodeTurnState {
  /** OpenCode's id of the message this turn started with; a rewind goes back to it. */
  userMessageId?: string;
  /** It was sent with a mark that OpenCode has not told of yet: until then another message can be one the user sent in OpenCode. */
  awaitsMark?: boolean;
  /** It is one of OpenCode's commands, which are sent without a mark. */
  isCommand?: boolean;
  /** OpenCode began this one by itself: GoodVibes sent nothing. */
  readonly isOwnReply?: boolean;
  /** Messages without a mark that GoodVibes sent or shows, or OpenCode wrote while GoodVibes listened. */
  readonly writtenIds: Set<string>;
  /** What the prompt was sent with; a steer is sent with the same. */
  promptedWith?: Readonly<Record<string, unknown>>;
  steered: boolean;
  /** What was sent into the reply, in its order, and OpenCode's ids of these as far as it has told of them. */
  readonly steers: string[];
  readonly steerIds: string[];
  /** How many of them a step has read. */
  readSteers: number;
  readonly partTypes: Map<string, string>;
  readonly stepIds: Set<string>;
  readonly finishedCalls: Set<string>;
  /** The newest of OpenCode's messages that was told of; each step of a reply is one. */
  lastReplyId?: string;
  /** The message of the user that one is an answer to. */
  answers?: string;
  /** What the user wrote in OpenCode and nothing has followed yet. */
  unanswered?: string | undefined;
  /** OpenCode has finished the reply, and only the answer to the request is on its way: `next` once the user has written again. */
  finished?: 'waits' | 'next' | undefined;
  usage?: DriverTurnUsage;
  error?: string;
  aborted: boolean;
  /** Set once the answer to the message can no longer come: the session is done with it. */
  onIdle?: () => void;
}

interface OpenCodeStreamResult {
  readonly text: string;
  /** Why the stream broke off. */
  readonly failure?: Error;
}

/** Whether a text or a thought is written to its end. */
const isFinishedText = (part: Readonly<Record<string, unknown>>): boolean => asRecord(part['time'])?.['end'] !== undefined;

export class OpenCodeAgentDriver implements AgentDriver {
  readonly id = 'opencode' as const;
  readonly displayName = 'OpenCode';
  readonly capabilities = {
    streaming: true,
    tools: true,
    steer: true,
    rollback: true,
    usageProbe: false,
  } as const;

  readonly signInHelp = 'Sign in to the model providers of OpenCode in a terminal: opencode auth login';

  private lastUsageLimits: DriverUsageLimits | undefined;
  /** The MCP servers that a conversation knows to be missing, by their names, or `EVERY_SERVER`. */
  private readonly saidMissingServers = new Map<string, ReadonlySet<string>>();

  constructor(private readonly options: OpenCodeDriverOptions = {}) {}

  /** OpenCode has nothing to ask; these are the limits its replies' headers last named. */
  async probeUsage(): Promise<DriverUsageLimits> {
    if (this.lastUsageLimits?.available) {
      return this.lastUsageLimits;
    }
    return {
      driverId: 'opencode',
      available: false,
      summary: 'OpenCode server did not advertise usage limits',
      windows: [],
    };
  }

  private get env(): Readonly<Record<string, string | undefined>> {
    return this.options.env ?? process.env;
  }

  /** For a server GoodVibes starts. One the user runs is never told the password of the machine's variable. */
  private ownPassword(): string {
    const { password } = this.options;
    if (password && password.length < MIN_PASSWORD_CHARS) {
      throw new Error(`OpenCode server password must be at least ${MIN_PASSWORD_CHARS} characters`);
    }
    const ofMachine = this.env['OPENCODE_SERVER_PASSWORD'];
    return password || (ofMachine && ofMachine.length >= MIN_PASSWORD_CHARS ? ofMachine : randomBytes(24).toString('base64url'));
  }

  recordFolders(): ProgramRecordFolders {
    const chosen = (this.env['OPENCODE_DATA_DIR'] ?? '').split(',').map((folder) => folder.trim()).filter(Boolean);
    const [account = openCodeDirs(this.env).data, ...others] = chosen;
    return { account, others };
  }

  async probeStatus(): Promise<DriverStatusRecord> {
    const { server, baseUrl, binaryPath: bin = 'opencode', env } = this.options;
    const found = server || baseUrl ? bin : resolveHarnessBinary(bin, { env });
    // It works with keys of the environment or of its settings, and with its free models, without that file. Whether a server
    // of the user's is there and takes the password is only known once it was asked.
    const hasAuth = !server && (Boolean(baseUrl) || existsSync(join(openCodeDirs(this.env).data, 'auth.json')));
    return {
      id: 'opencode',
      displayName: this.displayName,
      installed: Boolean(found),
      authenticated: Boolean(found) && hasAuth,
      ...(found && !hasAuth ? { signInUnknown: true } : {}),
      ...(found ? { binaryPath: found } : {}),
      models: [],
      capabilities: this.capabilities,
    };
  }

  /** Asks a server the user runs. Of one that GoodVibes starts, the files say what there is to say. */
  async authStatus({ signal }: ProgramQuestion = {}): Promise<DriverAuthStatus> {
    const shared = { driverId: 'opencode', supported: false } as const;
    if (!this.options.server) {
      const { authenticated, signInUnknown } = await this.probeStatus();
      return { ...shared, loggedIn: authenticated, isUnknown: signInUnknown };
    }
    try {
      const { close } = await this.openServer(signal);
      await close();
      return { ...shared, loggedIn: true };
    } catch (err) {
      signal?.throwIfAborted();
      return {
        ...shared,
        loggedIn: false,
        isUnknown: true,
        detail: err instanceof Error ? err.message : String(err),
        help: 'You can change its address and password in the settings of this account.',
      };
    }
  }

  async probeModels({ signal }: ProgramQuestion = {}): Promise<DriverModelList> {
    const { server, generation, close } = await this.openServer(signal);
    try {
      const reading = generation === 'v2'
        ? listOpenCodeV2Models(server, resolveSafeProbeCwd()).then((models) => ({ models, options: [] }))
        : readOpenCodeOffer(server);
      return await orAborted(reading, signal);
    } finally {
      await close();
    }
  }

  async openConversations({ signal }: ProgramQuestion = {}): Promise<StoredConversations> {
    const { binaryPath, baseUrl, env, server } = this.options;
    if (!baseUrl && !server && !resolveHarnessBinary(binaryPath ?? 'opencode', { env })) {
      throw new ProgramNotInstalledError('OpenCode is not installed.');
    }
    const running = await this.openServer(signal);
    const storeFolder = baseUrl || server ? undefined : openCodeDirs(this.env).data;
    return { ...openCodeConversations(running), readAdded: (question) => readAddedLater(running, question, storeFolder) };
  }

  async mayHaveAdded({ left, known }: AddedMessagesQuestion): Promise<boolean> {
    if (this.options.server || this.options.baseUrl || left.openCalls?.length) return true;
    return hasGoneOn(this.database, left.sessionId, known);
  }

  private get database(): string {
    return resolve(openCodeDirs(this.env).data, this.env['OPENCODE_DB'] || 'opencode.db');
  }

  private async firstStart(program: string, signal: AbortSignal | undefined): Promise<FirstStart | undefined> {
    if (this.options.spawnContainedImpl) return undefined;
    const { database } = this;
    return firstStart({ program, folder: dirname(database), isDatabase: (name) => name.startsWith(basename(database)) }, signal);
  }

  private program(): string {
    return programToStart('opencode', 'opencode', { ...this.options, isStandIn: Boolean(this.options.spawnContainedImpl) });
  }

  /** A server for requests that belong to no conversation: the user's own where there is one. */
  private async openServer(signal: AbortSignal | undefined): Promise<RunningOpenCode> {
    signal?.throwIfAborted();
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': `GoodVibes/${GOODVIBES_VERSION}`,
      'x-goodvibes-client': 'goodvibes',
    };
    let baseClean: string;
    let password = this.options.password;
    let ephemeralProc: ContainedProcessHandle | null = null;
    let generation: OpenCodeGeneration | undefined;
    let first: FirstStart | undefined;
    const ended = new AbortController();
    const probeStreamAbort = new AbortController();
    const close = async (): Promise<void> => {
      probeStreamAbort.abort();
      if (ephemeralProc) {
        await stopChildGracefully(ephemeralProc, { graceMs: 250, forcedExitMs: 2_000 }).catch(() => {});
        ended.abort();
      }
    };
    try {
      if (this.options.server) {
        baseClean = givenServerBase(this.options.server.address);
        password = this.options.server.password;
      } else if (this.options.baseUrl) {
        baseClean = assertLoopbackBaseUrl(this.options.baseUrl);
      } else {
        const bin = this.program();
        first = await this.firstStart(bin, signal);
        const port = await allocateLoopbackPort();
        baseClean = `http://127.0.0.1:${port}`;
        password = this.ownPassword();
        const env = buildOpenCodeHarnessEnv(this.env, password);
        ephemeralProc = spawnExternalProgram([bin, 'serve', '--hostname', '127.0.0.1', '--port', String(port)], {
          cwd: resolveSafeProbeCwd(),
          env,
          driverId: 'opencode',
          requireOsContainment: this.options.requireOsContainment,
          stateDir: this.options.stateDir,
          spawnContainedImpl: this.options.spawnContainedImpl,
        });
        void drainStream(ephemeralProc.stdout, undefined, probeStreamAbort.signal);
        void drainStream(ephemeralProc.stderr, undefined, probeStreamAbort.signal);
        void ephemeralProc.exited.catch(() => {}).then(() => { ended.abort(); });
        const authorization = openCodeAuthorization(password);
        generation = await whenOpenCodeAnswers({ baseClean, fetchImpl, authorization, headers, ended: ended.signal }, signal);
        if (!generation) throw new Error('OpenCode ended while it was starting.');
        first?.(true);
      }
      if (password) {
        headers['authorization'] = openCodeAuthorization(password);
      }
      const server = { baseClean, headers, fetchImpl, ...(ephemeralProc ? { ended: ended.signal } : {}) };
      if (this.options.server) generation = await checkGivenServer(server, signal);
      return { server, generation: generation ?? 'v1', hasEnded: () => ended.signal.aborted, close };
    } catch (err) {
      await close();
      first?.(false);
      throw err;
    }
  }

  async startSession(sessionOpts: DriverSessionOptions): Promise<DriverSession> {
    const effectiveParty = resolveEffectiveTurnInputParty(sessionOpts.turnInputParty, this.env);
    const effectiveSessionOpts: DriverSessionOptions =
      effectiveParty !== sessionOpts.turnInputParty
        ? { ...sessionOpts, turnInputParty: effectiveParty }
        : sessionOpts;
    const permPolicy = buildOpenCodePermissionRules(effectiveSessionOpts, this.env);
    const workspaceBinds = partitionWorkspaceBinds(
      sessionOpts.cwd,
      sessionOpts.additionalWorkspaceRoots,
      sessionOpts.readOnlyWorkspaceRoots,
      permPolicy.isReadOnly,
    );
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const { server: given } = this.options;
    const password = this.ownPassword();
    const authHeader = given ? given.password && openCodeAuthorization(given.password) : openCodeAuthorization(password);
    let proc: ContainedProcessHandle | null = null;
    let first: FirstStart | undefined;
    /** GoodVibes has ended the server, or is about to. */
    let closed = false;
    let hasExited = false;
    /** The server is gone, and what it said last has been read. */
    const childExitAbort = new AbortController();
    /** Only for a server that has ended. */
    const saidAll = (): Promise<void> => doneOrAborted(new Promise(() => {}), childExitAbort.signal);
    const procStreamAbort = new AbortController();
    const stderrRing = createStderrRingBuffer();
    let baseUrl = given ? givenServerBase(given.address)
      : this.options.baseUrl ? assertLoopbackBaseUrl(this.options.baseUrl) : undefined;
    let baseClean = '';
    const encodedDirectoryHeader = encodeOpenCodeDirectoryHeader(sessionOpts.cwd);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(authHeader ? { authorization: authHeader } : {}),
      'x-opencode-directory': encodedDirectoryHeader,
      'user-agent': `GoodVibes/${GOODVIBES_VERSION}`,
      'x-goodvibes-client': 'goodvibes',
    };

    const assertChildAlive = (): void => {
      if (proc && hasExited && !closed) throw new Error(programEnded('OpenCode', stderrRing.tail()));
    };
    /** Ends the server with all it runs and waits until it is gone. A forced call shortens one that waits. */
    const endServer = async (isForced = false): Promise<void> => {
      closed = true;
      procStreamAbort.abort();
      if (proc) {
        await stopChildGracefully(proc, { graceMs: isForced ? FORCED_STOP_GRACE_MS : PROGRAM_STOP_GRACE_MS, forcedExitMs: 5_000 });
      }
      // An OpenCode that still connects to servers is waited for beside this. What stays there goes at the next start.
      if (inGiven) await doneOrAborted(inGiven.leave(), AbortSignal.timeout(OPENCODE_REQUEST_TIMEOUT_MS));
      childExitAbort.abort();
      if (!inGiven) await left.endAll();
    };

    let server: OpenCodeServer;
    let remoteSessionId: string;
    let encodedRemoteSessionId: string;
    let reopened = false;
    /** The MCP servers of GoodVibes that OpenCode has. */
    let serversTaken: readonly string[];
    let addingServers: Promise<readonly string[]> = Promise.resolve([]);
    /** A server given to us by URL is taken to be 1.x. */
    let generation: OpenCodeGeneration = 'v1';
    /** The conversation among the others in a server the user runs. */
    let inGiven: GivenServerConversation | undefined;
    /** The servers in one that GoodVibes started. */
    let inStarted: StartedServers | undefined;
    /** Why OpenCode does not have some of the MCP servers, by their names there. */
    const failedServers = new Map<string, string>();
    const rules = (): readonly OpenCodePermissionRule[] => inGiven?.v1Rules() ?? permPolicy.permission;
    const v2Rules = (): readonly OpenCodeV2Rule[] => inGiven?.v2Rules() ?? openCodeV2Rules(permPolicy);
    try {
      if (!baseUrl) {
        const bin = this.program();
        first = await this.firstStart(bin, sessionOpts.startSignal);
        const port = await allocateLoopbackPort();
        baseUrl = `http://127.0.0.1:${port}`;
        const partyEnv = buildNonOwnerPartyEnv(effectiveParty, {});
        // The user's own OpenCode configuration stays; the session's rules go with the session.
        const env = buildOpenCodeHarnessEnv(this.env, password, partyEnv);
        proc = spawnExternalProgram([bin, 'serve', '--hostname', '127.0.0.1', '--port', String(port)], {
          cwd: sessionOpts.cwd,
          env,
          driverId: 'opencode',
          requireOsContainment: this.options.requireOsContainment,
          sessionId: sessionOpts.sessionId,
          workspaceRoots: workspaceBinds,
          extraRoBinds: sessionOpts.attachmentsDir ? [sessionOpts.attachmentsDir] : undefined,
          extraRwBinds: sessionOpts.workingCopiesDir ? [sessionOpts.workingCopiesDir] : undefined,
          stdin: 'ignore',
          stateDir: this.options.stateDir,
          spawnContainedImpl: this.options.spawnContainedImpl,
        });
        // That it listens is no reason for its end.
        const outRing = { tail: stderrRing.tail, append: (text: string) => stderrRing.append(text.replace(/^opencode server listening on .*\n?/m, '')) };
        const outputRead = Promise.all([
          drainStream(proc.stdout, outRing, procStreamAbort.signal),
          drainStream(proc.stderr, stderrRing, procStreamAbort.signal),
        ]);
        void proc.exited.catch(() => {}).then(async () => {
          hasExited = true;
          await lastWordsRead(outputRead);
          childExitAbort.abort();
        });
      }

      baseClean = given ? baseUrl : assertLoopbackBaseUrl(baseUrl);
      // Stop ends a server that is still starting: every request made for the start gives up with it.
      const { startSignal } = sessionOpts;
      const startFetch: OpenCodeFetchLike = startSignal
        ? (url, init) => fetchImpl(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, startSignal]) : startSignal })
        : fetchImpl;

      server = { baseClean, headers, fetchImpl, ...(proc ? { ended: childExitAbort.signal } : {}) };
      const starting = { ...server, fetchImpl: startFetch };
      if (given) generation = await checkGivenServer(server, startSignal);
      if (proc) {
        const ready = await whenOpenCodeAnswers({
          baseClean,
          fetchImpl,
          authorization: openCodeAuthorization(password),
          headers: { 'x-opencode-directory': encodedDirectoryHeader, 'user-agent': `GoodVibes/${GOODVIBES_VERSION}` },
          ended: childExitAbort.signal,
        }, startSignal);
        assertChildAlive();
        if (!ready) throw new Error('OpenCode ended while it was starting.');
        generation = ready;
        first?.(true);
      }
      const servers = permPolicy.isNonOwner ? [] : sanitizeMcpServers(sessionOpts.mcpServers);
      const joinGiven = async (rulesBefore?: unknown): Promise<GivenServerConversation | undefined> => given && joinGivenServer({
        list: { server, generation, directory: sessionOpts.cwd, failures: failedServers },
        conversationId: sessionOpts.sessionId,
        policy: permPolicy,
        stateDir: this.options.stateDir,
        servers,
        rulesBefore,
        signal: startSignal,
      });
      if (!given && servers.length > 0) {
        inStarted = new StartedServers({ server, generation, directory: sessionOpts.cwd, failures: failedServers }, servers);
        addingServers = inStarted.give(startSignal);
        // A start that fails before it is waited for says why itself.
        addingServers.catch(() => {});
      }

      // Reopen the earlier conversation if the server still has it. It keeps the permission rules it
      // was made with, so this session's rules are put on it before it is used.
      const resumeId = sessionOpts.resumeSessionId;
      if (resumeId) {
        try {
          const resumePath = `${generation === 'v2' ? '/api/session' : '/session'}/${encodeSafePathSegment(resumeId, 'sessionId')}`;
          const found = await requestOpenCode(starting, 'GET', resumePath);
          if (found.ok) {
            const foundRec = asRecord(await readBoundedJsonStrict(found, MAX_RESPONSE_JSON_BYTES, 'OpenCode'));
            const session = asRecord(foundRec?.['data']) ?? foundRec;
            if (session?.['id'] === resumeId) {
              const rulesBefore = session[generation === 'v2' ? 'permissions' : 'permission'];
              inGiven = await joinGiven(rulesBefore);
              // OpenCode 1 adds rules to those of the session, so they would grow each time it is opened.
              if (generation === 'v1' && endsWithRules(rulesBefore, rules())) {
                reopened = true;
              } else {
                const updated = await requestOpenCode(starting, 'PATCH', resumePath, {
                  body: generation === 'v2' ? { permissions: v2Rules() } : { permission: rules() },
                });
                await discardBody(updated);
                if (updated.ok && generation === 'v2' && (session['agent'] === 'plan') !== permPolicy.isReadOnly) {
                  await setOpenCodeV2Agent(starting, resumeId, permPolicy.isReadOnly ? 'plan' : 'build');
                }
                reopened = updated.ok;
              }
            }
          } else {
            await discardBody(found);
          }
        } catch {
          startSignal?.throwIfAborted();
          assertChildAlive();
          // Not reopened: a new conversation is made below, with the history as text.
        }
      }
      inGiven ??= await joinGiven();
      if (reopened && resumeId) {
        remoteSessionId = resumeId;
      } else if (generation === 'v2') {
        remoteSessionId = await createOpenCodeV2Session(starting, {
          cwd: sessionOpts.cwd,
          title: `GoodVibes ${sessionOpts.sessionId}`,
          model: sessionOpts.model,
          isReadOnly: permPolicy.isReadOnly,
          rules: v2Rules(),
        });
      } else {
        const createResp = await requestOpenCode(starting, 'POST', '/session', {
          body: {
            title: `GoodVibes ${sessionOpts.sessionId}`,
            permission: rules(),
            ...createModel(sessionOpts.model),
          },
        });
        if (!createResp.ok) {
          await discardBody(createResp);
          throw new Error(`OpenCode session create failed: HTTP ${createResp.status}`);
        }
        const rawCreated = await readBoundedJsonStrict(createResp, MAX_RESPONSE_JSON_BYTES, 'OpenCode');
        const createdRec = asRecord(rawCreated);
        if (!createdRec) {
          throw new Error('OpenCode session create returned a non-object JSON response');
        }
        const createdDataRec = asRecord(createdRec['data']);
        const rawCreatedId = createdRec['id'];
        if (rawCreatedId !== undefined && typeof rawCreatedId !== 'string') {
          throw new Error('OpenCode session create returned a non-string session id');
        }
        const rawDataId = createdDataRec?.['id'];
        if (rawDataId !== undefined && typeof rawDataId !== 'string') {
          throw new Error('OpenCode session create returned a non-string session id');
        }
        remoteSessionId = rawCreatedId ?? rawDataId ?? sessionOpts.sessionId;
      }
      encodedRemoteSessionId = encodeSafePathSegment(remoteSessionId, 'sessionId');
      serversTaken = inGiven ? await inGiven.open(() => remoteSessionId, startSignal) : await addingServers;
    } catch (err) {
      void inGiven?.leave();
      const endedByItself = proc !== null && hasExited;
      if (proc) {
        await stopChildGracefully(proc, { graceMs: 250, forcedExitMs: 3_000 });
        proc = null;
      }
      first?.(false);
      if (endedByItself) await saidAll();
      procStreamAbort.abort();
      if (endedByItself && !sessionOpts.startSignal?.aborted) throw new Error(programEnded('OpenCode', stderrRing.tail()), { cause: err });
      // NEVER swallow ContainmentUnavailableError or fail open past requireOsContainment!
      if (err instanceof ContainmentUnavailableError) {
        throw err;
      }
      const tail = stderrRing.tail();
      const message = err instanceof Error ? err.message : String(err);
      throw tail && !message.includes(tail) ? new Error(`${message}: ${tail}`, { cause: err }) : err;
    }

    /** Goes on when the message that waits for it is stopped, and the next one waits for the same. */
    let givingServers: Promise<void> | undefined;
    const sayMissingServers = (callbacks: DriverTurnCallbacks): void => {
      const problem = inGiven?.problem;
      const notes: ReadonlyArray<readonly [string, string]> = problem === undefined
        ? [...failedServers].map(([listed, reason]) => {
            const name = withoutPlace(listed);
            return [name, missingServerNote(name, reason)];
          })
        : [[EVERY_SERVER, missingServersNote(baseClean, problem)]];
      const { sessionId } = sessionOpts;
      const said = this.saidMissingServers.get(sessionId);
      if (notes.length > 0) this.saidMissingServers.set(sessionId, new Set(notes.map(([name]) => name)));
      else this.saidMissingServers.delete(sessionId);
      for (const [name, note] of notes) {
        if (said?.has(name)) continue;
        try { callbacks.onNote?.(note); } catch { /* isolate observer callback error */ }
      }
    };
    /** Before each message: OpenCode has the servers, or the conversation says once why it does not. */
    const readyServers = async (callbacks: DriverTurnCallbacks, over: AbortSignal): Promise<void> => {
      givingServers ??= (inGiven ?? inStarted)?.ensure().finally(() => { givingServers = undefined; });
      await givingServers;
      sayMissingServers(callbacks);
      // OpenCode 2 is not waited for: it can still be connecting when the message goes out.
      void inStarted?.tried.then(() => { if (!over.aborted) sayMissingServers(callbacks); });
    };

    const choices = new OpenCodeChoices(sessionOpts, {
      models: () => (generation === 'v2' ? listOpenCodeV2Models(server, sessionOpts.cwd) : listOpenCodeModels(server)),
      agents: () => (generation === 'v2' ? Promise.resolve([]) : readAgentOption(server)),
      defaultModel: (agent) => (generation === 'v2' ? openCodeV2DefaultModel(server, sessionOpts.cwd) : openCodeDefaultModel(server, agent)),
    });
    let activeModel = sessionOpts.model;
    /** GoodVibes has set a model in the conversation. OpenCode goes on with it until it gets another one. */
    let hadModel = activeModel !== undefined || (reopened && sessionOpts.resumeHasModel === true);
    let isDefaultMissed = false;
    let completedTurns = 0;
    const helpers = new OpenCodeHelperSessions(
      () => remoteSessionId,
      openCodeSessionReader(server, generation === 'v2' ? '/api/session' : '/session'),
    );
    const handledPermissions = new Set<string>();
    /** OpenCode's ids of the messages we sent; their parts are our own words. */
    const userMessageIds = new Set<string>();
    const shellCommands = new OpenCodeShellCommands(sessionOpts.onShellCommand);
    /** The calls of OpenCode 1 whose helpers go on. */
    const left = new OpenCodeLeftCalls({
      server,
      generation,
      cwd: sessionOpts.cwd,
      storeFolder: undefined,
      signal: childExitAbort.signal,
      isEnding: () => closed,
      tell: (result) => {
        try { sessionOpts.onLateResult?.(result); } catch { /* isolate observer callback error */ }
      },
    }, generation === 'v1' ? sessionOpts.resumeOpenCalls ?? [] : []);
    if (!inGiven) {
      // What an earlier server of GoodVibes ran ended with it, and this one's ends with this one.
      left.lookForEnds(() => false);
      childExitAbort.signal.addEventListener('abort', () => { void left.endAll(); }, { once: true });
    }
    const notePart = (sessionId: string, part: Readonly<Record<string, unknown>>): void => {
      if (sessionId === remoteSessionId) left.note(part);
      if (!isEndedCommand(part)) return;
      if (sessionId === remoteSessionId) {
        shellCommands.note(part);
        return;
      }
      void helpers.isHelper(sessionId).then((ours) => {
        if (ours) shellCommands.note(part);
      }).catch(() => {});
    };
    const ownReplies = new OpenCodeOwnReplies({
      server,
      sessionId: () => remoteSessionId,
      isShown: (id) => userMessageIds.has(id),
      hasShown: () => userMessageIds.size > 0,
      isAtWork: (signal) => isReplyAtWork(signal),
      stopReply: () => { void stopReply(); },
      notePart,
      serverExited: childExitAbort.signal,
      session: sessionOpts,
    });
    /** Its replies that only sum up the conversation to shorten it, and whether each is finished. */
    const summaries = new Map<string, boolean>();
    let commands: readonly DriverCommand[] | undefined;
    const loadCommands = async (): Promise<readonly DriverCommand[]> => {
      commands = await listOpenCodeCommands(server, generation, sessionOpts.cwd);
      return commands;
    };
    void loadCommands();
    let rewindPoints: Array<DriverTurnPoint & { readonly completedBefore: number }> = reopened
      ? (sessionOpts.resumeTurns ?? []).map((turn) => ({ ...turn, completedBefore: 0 }))
      : [];
    for (const id of idsOfTurns(rewindPoints)) userMessageIds.add(id);
    /** OpenCode's messages this server has told of, and whether those are all of GoodVibes' own since `known`. */
    const shownReplies = new Set<string>();
    /** OpenCode's id of the last message a turn has told of. */
    let newestId: string | undefined;
    let knowsReplies = !reopened;
    /** How far GoodVibes has the conversation; what came after that it has only in part. */
    let known: KnownPosition | undefined = reopened ? sessionOpts.resumeKnown : { at: 0 };
    let turnState: OpenCodeTurnState | null = null;
    let lastPromptedWith: OpenCodeTurnState['promptedWith'];
    /** What the next turn starts with: it has shown a reply OpenCode began by itself already. */
    let usedByOwnReply: DriverTurnUsage | undefined;
    /** Fails the running turn; set by each turn. */
    let abandonTurn: (error: Error) => void = () => {};

    const noteTurnError = (raw: unknown): void => {
      const rec = asRecord(raw);
      if (!rec || !turnState) return;
      const name = typeof rec['name'] === 'string' ? rec['name'] : 'UnknownError';
      if (name === 'MessageAbortedError') {
        turnState.aborted = true;
        return;
      }
      const message = asRecord(rec['data'])?.['message'];
      turnState.error = firstChars(typeof message === 'string' && message ? message : name, 300);
    };
    /** Takes a part of a message of the user's side. Not each of them is from GoodVibes: the user can write in OpenCode as well. */
    const noteUserPart = (messageId: string, part: Readonly<Record<string, unknown>>): void => {
      if (!turnState) return;
      typedMessages.addPart(messageId, part);
      if (isHelperReport(part)) turnState.writtenIds.add(messageId);
      if (!isMarked(part, sessionOpts.sessionId)) return;
      if (!turnState.awaitsMark) {
        const { steers, steerIds, userMessageId } = turnState;
        if (messageId !== userMessageId && steerIds.length < steers.length && !steerIds.includes(messageId)) steerIds.push(messageId);
        return;
      }
      turnState.userMessageId = messageId;
      turnState.awaitsMark = false;
    };
    const typedMessages = new TypedMessages(sessionOpts.sessionId);
    /** Shows what the user wrote in OpenCode, once all of it is there. */
    const showTyped = (callbacks: DriverTurnCallbacks): void => {
      const state = turnState;
      if (!state) return;
      const isOwn = (id: string): boolean => state.isCommand === true && id === state.userMessageId;
      for (const { message, isAgain } of typedMessages.take(state.isOwnReply === true && !state.steered, isOwn)) {
        state.writtenIds.add(message.id);
        state.unanswered = message.id;
        if (isAgain) continue;
        try { callbacks.onTyped?.(message); } catch { /* isolate observer callback error */ }
      }
    };
    /** The end of a turn. What OpenCode answers only after it is a reply of its own. */
    const endTyped = (callbacks: DriverTurnCallbacks): void => {
      showTyped(callbacks);
      newestId = turnState?.lastReplyId ?? turnState?.userMessageId ?? newestId;
      if (turnState?.unanswered) userMessageIds.delete(turnState.unanswered);
      // The stream was closed before the rest of them came: they are read with what comes after the turn.
      for (const id of typedMessages.forget()) if (id !== turnState?.userMessageId) userMessageIds.delete(id);
    };
    /** One model request's numbers, counted once however often the part arrives. */
    const addStep = (partId: string, part: Record<string, unknown>, callbacks: DriverTurnCallbacks): void => {
      if (!turnState || turnState.stepIds.has(partId)) return;
      turnState.stepIds.add(partId);
      turnState.usage = addOpenCodeStepUsage(turnState.usage, part['tokens'], part['cost']);
      try { callbacks.onUsage?.(turnState.usage); } catch { /* isolate observer callback error */ }
    };

    /** The cards the user sees, by OpenCode's id of the request, to close one that was answered somewhere else. */
    const openCards = new Map<string, AbortController>();
    const closeCard = (requestId: string | undefined): void => { openCards.get(requestId ?? '')?.abort(); };
    const handledQuestions = new Set<string>();
    /**
     * Puts the questions to the user as one card. `declined` when the user said no on it, undefined
     * when nobody could be asked, `closed` when there is nothing to send at all.
     */
    const askUser = async (
      requestId: string,
      questions: readonly ApprovalQuestion[],
      askingSessionId: string | undefined,
      callbacks: DriverTurnCallbacks,
      turnSignal: AbortSignal,
      /** Why the card is shown again. */
      reason?: string,
    ): Promise<readonly ApprovalAnswer[] | 'declined' | 'closed' | undefined> => {
      if (reason === undefined && handledQuestions.has(requestId)) return 'closed';
      handledQuestions.add(requestId);
      const elsewhere = new AbortController();
      openCards.set(requestId, elsewhere);
      const waiting = AbortSignal.any([turnSignal, elsewhere.signal]);
      const canAsk = !permPolicy.isNonOwner && !closed && Boolean(callbacks.onApprovalDetailed) && questions.length > 0;
      const answers = !canAsk
        ? undefined
        : await askQuestions(
          callbacks,
          questionRequest({
            callId: requestId,
            toolName: 'question',
            questions,
            ...helpers.askedBy(askingSessionId),
            reason,
          }),
          waiting,
        );
      openCards.delete(requestId);
      if (elsewhere.signal.aborted) return 'closed';
      if (turnSignal.aborted || closed) return undefined;
      return answers ?? (canAsk ? 'declined' : undefined);
    };
    const answerQuestion = async (
      request: Record<string, unknown>,
      callbacks: DriverTurnCallbacks,
      turnSignal: AbortSignal,
    ): Promise<void> => {
      const requestId = typeof request['id'] === 'string' ? request['id'] : '';
      if (!requestId) return;
      const encodedId = encodeSafePathSegment(requestId, 'questionId');
      const questions = openCodeQuestions(request);
      const askingSessionId = typeof request['sessionID'] === 'string' ? request['sessionID'] : undefined;
      const isOver = (): boolean => turnSignal.aborted || closed;
      await answerOpenCodeRequest({
        ask: (reason) => askUser(requestId, questions, askingSessionId, callbacks, turnSignal, reason),
        reply: async (answers) => {
          if (answers === 'closed') return undefined;
          const given = typeof answers === 'object' ? answers : undefined;
          return sendOpenCodeReply(
            fetchImpl,
            `${baseClean}/question/${encodedId}/${given ? 'reply' : 'reject'}`,
            'POST',
            headers,
            given && { answers: questions.map((q, i) => answerValues(q.options.map((o) => o.label), given[i])) },
            isOver,
          );
        },
        fromCard: (answers) => answers !== undefined,
        over: isOver,
        abandon: (error) => abandonTurn(error),
      });
    };

    const parseOpenCodeSseStream = async (
      body: ReadableStream<Uint8Array>,
      callbacks: DriverTurnCallbacks,
      signal: AbortSignal,
      filterSessionId?: string,
      suppressDeltas?: () => boolean,
      approvalSignal?: AbortSignal,
      streamState?: OpenCodeSseStreamState,
      stopOnTerminal = true,
      /** What it returns is awaited before the first event, for what happened while no stream was open. */
      onBegin?: (show: (event: OpenCodeEvent) => void) => Promise<void> | undefined,
    ): Promise<OpenCodeStreamResult> => {
      let full = '';
      const over = new AbortController();
      const state: OpenCodeSseStreamState = streamState ?? {
        sawExplicitDelta: false,
        seenPartText: new Map<string, string>(),
        seenPartLen: new Map<string, number>(),
      };
      const seenPartLen = state.seenPartLen ?? new Map<string, number>();

      const appendFull = (chunkText: string): void => { full += chunkText; };

      const asRec = (v: unknown): Record<string, unknown> | null =>
        v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
      const firstString = (...vals: readonly unknown[]): string | undefined => {
        for (const v of vals) {
          if (typeof v === 'string') return v;
        }
        return undefined;
      };
      const firstNonEmptyString = (...vals: readonly unknown[]): string | undefined => {
        for (const v of vals) {
          if (typeof v === 'string' && v.length > 0) return v;
        }
        return undefined;
      };
      const stringifySafeText = (v: unknown): string | undefined => {
        if (v === undefined || v === null) return undefined;
        if (typeof v === 'string') return v;
        if (typeof v === 'number' || typeof v === 'boolean') return String(v);
        try {
          return JSON.stringify(v);
        } catch {
          return String(v);
        }
      };

      const safeInvokeCallback = (fn: () => void): void => {
        try {
          fn();
        } catch {
          /* isolate observer callback errors from OpenCode SSE stream */
        }
      };

      const showText = (text: string, partId: string | undefined): void => {
        if (!text || suppressDeltas?.()) return;
        // Each part is a text of its own, as the answer to a message is that was added to the reply.
        const shown = partId !== undefined && state.lastText !== undefined && partId !== state.lastText ? `${BETWEEN_TEXTS}${text}` : text;
        if (partId !== undefined) state.lastText = partId;
        appendFull(shown);
        safeInvokeCallback(() => { callbacks.onDelta(shown); });
      };
      const showThought = (thought: string): void => {
        if (thought && !suppressDeltas?.()) safeInvokeCallback(() => { callbacks.onThinkingDelta?.(thought); });
      };

      /** The stream was not open for a while: these are the messages since then, as OpenCode has them now. */
      const showMissed = (messages: readonly OpenCodeMessage[]): void => {
        state.gap = { begun: new Set(), finished: state.gap?.finished ?? new Set() };
        // It broke off in the middle of one the user wrote.
        for (const { info, parts } of messages) for (const part of parts) typedMessages.addPart(String(info['id']), part);
        for (const { info, parts } of messages) {
          const sessionID = filterSessionId;
          const isWritten = asRec(info['time'])?.['completed'] !== undefined;
          processEvent({ type: 'message.updated', properties: { sessionID, info } });
          for (const part of parts) {
            if (info['role'] === 'user' && typeof info['id'] === 'string') {
              noteUserPart(info['id'], part);
              left.note(part);
            }
            const isText = part['type'] === 'text' || part['type'] === 'reasoning';
            // What is still being written has no text here yet. It comes whole when it is finished.
            if (isText && (typeof part['id'] !== 'string' || (!isWritten && !isFinishedText(part)))) continue;
            processEvent({ type: 'message.part.updated', properties: { sessionID, part: isText ? { ...part, time: { end: 0 } } : part } });
          }
        }
      };
      /** After a gap: shows what is still missing of a text or thought. */
      const showRest = (gap: OpenCodeGap, partId: string, part: Record<string, unknown>): void => {
        if (gap.finished.has(partId)) return;
        const text = typeof part['text'] === 'string' ? part['text'] : '';
        const shownLength = seenPartLen.get(partId) ?? 0;
        seenPartLen.set(partId, Math.max(text.length, shownLength));
        (isFinishedText(part) ? gap.finished : gap.begun).add(partId);
        if (part['type'] === 'reasoning') showThought(text.slice(shownLength));
        else showText(text.slice(shownLength), partId);
      };

      const processData = (payload: string): void => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(payload);
        } catch {
          return;
        }
        const event = asRec(parsed);
        if (event) processEvent(event);
      };

      const processEvent = (parsedObj: Record<string, unknown>): void => {
        // Support OpenCode `/global/event` `{ payload: { type, properties } }` wrapper as well as direct `/event` envelopes
        const unwrapped = asRec(parsedObj['payload']) ?? parsedObj;
        const evType = firstString(unwrapped['type']);
        const propsRec = asRec(unwrapped['properties']);
        const partRec = asRec(propsRec?.['part']);
        const infoRec = asRec(propsRec?.['info']);
        const stateRec = asRec(partRec?.['state']);
        const toolRec = asRec(unwrapped['tool']);
        const permRec = asRec(unwrapped['permission']);

        const evSession = firstString(
          unwrapped['sessionId'],
          unwrapped['sessionID'],
          propsRec?.['sessionID'],
          propsRec?.['sessionId'],
          partRec?.['sessionID'],
          infoRec?.['sessionID'],
        );
        if (evType === 'question.replied' || evType === 'question.rejected' || evType === 'permission.replied') {
          closeCard(firstString(propsRec?.['requestID'], propsRec?.['permissionID']));
          return;
        }
        if (partRec) notePart(evSession ?? remoteSessionId, partRec);
        // Fail closed on shared /event bus: only our session, and what its helpers ask.
        if (filterSessionId && evSession !== filterSessionId) {
          const asks = evType === 'permission.asked' || evType === 'permission.updated' || evType === 'question.asked';
          if (!asks || !evSession) return;
          if (!helpers.has(evSession)) {
            void helpers.isHelper(evSession).then((ours) => {
              if (ours) processEvent(parsedObj);
            }).catch(() => {});
            return;
          }
        }
        const isOurs = !filterSessionId || evSession === filterSessionId;
        const isOfUser = userMessageIds.has(firstString(infoRec?.['id'], partRec?.['messageID'], propsRec?.['messageID']) ?? '');
        if (isOurs && turnState?.finished && evType?.startsWith('message.')) {
          // What the user writes now is no longer answered in this turn. It is read after it, with the whole answer.
          if (infoRec?.['role'] === 'user' && !isOfUser) turnState.finished = 'next';
          if (turnState.finished === 'next') return;
          if (!isOfUser) turnState.finished = undefined;
        }
        // While a turn begins, two streams tell of what the user writes. The second one says nothing of whether the newest message is complete.
        if (isOurs && evType !== MISSED_MESSAGES && !isOfUser) showTyped(callbacks);
        // Only `session.idle` signals session-level turn quiescence (never `message.completed`,
        // which fires mid-turn between assistant tool-call steps). On the background `/event`
        // bus (`stopOnTerminal === false`), keep listening until the POST completes so a stale
        // initial `session.idle` can never close the permission responder before the turn finishes.
        if (evType === 'session.idle') {
          if (turnState?.awaitsMark === false && !turnState.steered) turnState.finished ??= 'waits';
          turnState?.onIdle?.();
          if (stopOnTerminal) over.abort();
          return;
        }
        if (evType === MISSED_MESSAGES) {
          showMissed((Array.isArray(propsRec?.['messages']) ? propsRec['messages'] : []).map(openCodeMessage));
          return;
        }
        if (evType === 'session.error') {
          noteTurnError(propsRec?.['error']);
          return;
        }
        const sessionStatus = evType === 'session.status' ? asRec(propsRec?.['status']) : null;
        if (sessionStatus?.['type'] === 'retry') {
          const { attempt, message, next } = sessionStatus;
          try {
            callbacks.onRetry?.({
              attempt: typeof attempt === 'number' ? attempt : undefined,
              delayMs: typeof next === 'number' ? next - Date.now() : undefined,
              reason: typeof message === 'string' && message ? message : 'request failed',
            });
          } catch { /* isolate observer callback error */ }
          return;
        }
        // Parts carry no role; the message they belong to is announced before them.
        if (infoRec?.['role'] === 'user') {
          const id = firstNonEmptyString(infoRec['id']);
          if (id && !userMessageIds.has(id)) {
            userMessageIds.add(id);
            if (turnState) typedMessages.begin(id);
            // What comes before the message was sent is the user's in OpenCode. One that is there already comes again
            // when it has a summary of what was changed after it.
            if (turnState?.promptedWith && turnState.userMessageId === undefined && !infoRec['summary']) turnState.userMessageId = id;
          }
          return;
        }
        const summaryId = infoRec?.['summary'] === true ? firstNonEmptyString(infoRec['id']) : undefined;
        if (infoRec && summaryId) {
          const isFinished = asRec(infoRec['time'])?.['completed'] !== undefined;
          if (summaries.get(summaryId) === isFinished) return;
          summaries.set(summaryId, isFinished);
          typedMessages.noteCompaction();
          safeInvokeCallback(() => { callbacks.onCompaction?.(isFinished ? infoRec['error'] ? 'failed' : 'done' : 'running'); });
          return;
        }
        const ofMessage = firstString(partRec?.['messageID'], propsRec?.['messageID']);
        if (partRec?.['role'] === 'user' || (ofMessage && userMessageIds.has(ofMessage))) {
          if (ofMessage && partRec) noteUserPart(ofMessage, partRec);
          return;
        }
        const replyId = ofMessage ?? (infoRec?.['role'] === 'assistant' ? firstString(infoRec['id']) : undefined);
        if (replyId && turnState) {
          if (replyId !== turnState.lastReplyId) {
            turnState.unanswered = undefined;
            // Each step names the newest message it has read.
            const answers = firstNonEmptyString(infoRec?.['parentID']);
            if (answers !== undefined && answers !== turnState.answers) {
              const { steers, steerIds, readSteers, awaitsMark } = turnState;
              const inOrder = steers.length > readSteers ? [...userMessageIds] : [];
              const at = inOrder.indexOf(answers);
              // An old OpenCode does not keep the marks.
              const upTo = awaitsMark ? steers.length : steerIds.filter((id) => inOrder.indexOf(id) <= at).length;
              if (turnState.answers !== undefined && upTo > readSteers) {
                turnState.readSteers = upTo;
                safeInvokeCallback(() => { callbacks.onTakenIn?.(steers.slice(readSteers, upTo)); });
              }
              turnState.answers = answers;
            }
          }
          turnState.lastReplyId = replyId;
          shownReplies.add(replyId);
        }
        if (ofMessage && summaries.has(ofMessage)) {
          const stepId = firstNonEmptyString(partRec?.['id']);
          if (partRec?.['type'] === 'step-finish' && stepId) addStep(stepId, partRec, callbacks);
          return;
        }

        const propField = firstString(propsRec?.['field']);
        if (evType === 'message.part.delta' && propField && propField !== 'text') return;
        const partId = firstNonEmptyString(partRec?.['id']);
        const partType = firstNonEmptyString(partRec?.['type']);
        if (partId && partType) turnState?.partTypes.set(partId, partType);
        if (partRec && partId && partType === 'step-finish') {
          addStep(partId, partRec, callbacks);
          return;
        }
        if (state.gap && partRec && partId && (partType === 'text' || partType === 'reasoning')) {
          showRest(state.gap, partId, partRec);
          return;
        }
        const deltaOf = evType === 'message.part.delta' ? firstNonEmptyString(propsRec?.['partID']) : undefined;
        if (deltaOf) {
          // The beginning was missed: what is said now goes behind it, when it comes whole. It can have done so already.
          if (state.gap && (!state.gap.begun.has(deltaOf) || state.gap.finished.has(deltaOf))) return;
          seenPartLen.set(deltaOf, (seenPartLen.get(deltaOf) ?? 0) + (firstString(propsRec?.['delta']) ?? '').length);
        }
        if (evType === 'message.part.delta' && turnState?.partTypes.get(deltaOf ?? '') === 'reasoning') {
          showThought(firstString(propsRec?.['delta']) ?? '');
          return;
        }
        const explicitDelta = firstString(unwrapped['delta'], unwrapped['text'], propsRec?.['delta']) ?? '';
        let delta = explicitDelta;
        if (evType === 'message.part.delta' || explicitDelta.length > 0) {
          state.sawExplicitDelta = true;
        }
        if (partRec?.['type'] === 'text' && typeof partRec['text'] === 'string') {
          const partId = firstString(partRec['id']) ?? '__default__';
          const partDelta = updateOpenCodePartTextState(state, seenPartLen, partId, partRec['text'], Boolean(delta));
          if (!delta && partDelta) {
            delta = partDelta;
          }
        }
        showText(delta, deltaOf ?? partId);
        if (partRec?.['type'] === 'tool') {
          const callId = firstNonEmptyString(partRec['callID'], partRec['id']);
          const toolName = withoutPlace(firstNonEmptyString(partRec['tool']) ?? 'opencode_tool');
          const st = firstNonEmptyString(stateRec?.['status']) ?? 'running';
          const helperSession = toolName === 'task' ? firstNonEmptyString(asRec(stateRec?.['metadata'])?.['sessionId']) : undefined;
          if (helperSession) {
            ownReplies.noteHelper(helperSession, { name: firstNonEmptyString(asRec(stateRec?.['input'])?.['description']), callId });
          }
          if (toolName === 'todowrite') {
            const steps = readTaskList(asRecord(stateRec?.['input'])?.['todos']);
            if (steps && st === 'completed') safeInvokeCallback(() => { showTaskList(callbacks, 'tasks', steps); });
          } else if (callId && !turnState?.finishedCalls.has(callId)) {
            if (/^(?:completed|done|error|failed)$/.test(st)) turnState?.finishedCalls.add(callId);
            const helperId = st === 'completed' && toolName === 'task' ? leftBy(stateRec?.['metadata']) : undefined;
            if (helperId !== undefined) {
              safeInvokeCallback(() => { callbacks.onToolResult(callId, LEFT_RUNNING.status, LEFT_RUNNING.detail); });
              left.leave(callId, helperId, { isShown: true, isRunning: true });
              // Should GoodVibes end within this reply, it asks for the rest afterwards.
              safeInvokeCallback(() => { sessionOpts.onConversationNamed?.(); });
            } else if (st === 'completed' || st === 'done') {
              const rawOutput = stringifySafeText(stateRec?.['output']);
              const result = filesGiven(toolName, stateRec?.['attachments']);
              if (result) safeInvokeCallback(() => { callbacks.onMcpCall?.(callId, { toolName, result }); });
              const { status, detail } = finishedCall(stateRec?.['metadata'], rawOutput);
              safeInvokeCallback(() => {
                callbacks.onToolResult(callId, status, detail, undefined, openCodeToolOutput(toolName, stateRec, rawOutput, sessionOpts.cwd));
              });
            } else if (st === 'error' || st === 'failed') {
              const rawErr = stringifySafeText(stateRec?.['error']) ?? stringifySafeText(stateRec?.['output']) ?? 'Tool error';
              const errText = firstChars(rawErr, 200);
              safeInvokeCallback(() => {
                callbacks.onToolResult(callId, 'error', errText, errText, { kind: 'text', text: rawErr });
              });
            } else {
              const rawTitle = skillCallLabel(toolName, stateRec?.['input']) ?? firstNonEmptyString(stateRec?.['title']) ?? `OpenCode ${toolName}`;
              safeInvokeCallback(() => { callbacks.onMcpCall?.(callId, { toolName, arguments: stateRec?.['input'] }); });
              safeInvokeCallback(() => {
                callbacks.onToolCall({
                  callId,
                  toolName,
                  label: rawTitle,
                  status: 'running',
                  startedAt: Date.now(),
                });
              });
            }
          }
        }
        if (toolRec) {
          const toolName = firstNonEmptyString(toolRec['name']);
          const callId = firstNonEmptyString(toolRec['id']) ?? (toolName ? `oc_${Date.now()}` : undefined);
          const rawDetail = stringifySafeText(toolRec['detail']);
          const toolStatus = firstString(toolRec['status']);
          if (callId && (toolStatus === 'done' || toolStatus === 'error')) {
            const errText = toolStatus === 'error'
              ? stringifySafeText(toolRec['error']) ?? rawDetail ?? 'Tool error'
              : undefined;
            safeInvokeCallback(() => {
              callbacks.onToolResult(callId, toolStatus, rawDetail, errText);
            });
          } else if (callId && toolName) {
            safeInvokeCallback(() => {
              callbacks.onToolCall({
                callId,
                toolName,
                label: `OpenCode ${toolName}`,
                status: 'running',
                startedAt: Date.now(),
              });
            });
          }
        }

        // Support real OpenCode `permission.updated` / `permission.asked` events AND legacy `ev.permission` envelopes
        if (evType === 'question.asked') {
          void answerQuestion(propsRec ?? {}, callbacks, approvalSignal ?? signal).catch(() => {});
          return;
        }
        const isPropPerm = evType === 'permission.updated' || evType === 'permission.asked';
        const permId = isPropPerm
          ? firstNonEmptyString(propsRec?.['id'], propsRec?.['permissionID'], propsRec?.['requestID'])
          : firstNonEmptyString(permRec?.['id']);
        if (permId && !handledPermissions.has(permId)) {
          if (handledPermissions.size >= MAX_HANDLED_PERMISSIONS) {
            const oldest = handledPermissions.values().next().value;
            if (oldest !== undefined) handledPermissions.delete(oldest);
          }
          handledPermissions.add(permId);
          const permSourceObj = isPropPerm ? (propsRec ?? {}) : (permRec ?? {});
          const rawToolField = isPropPerm
            ? firstNonEmptyString(propsRec?.['toolName'], propsRec?.['tool'])
            : firstNonEmptyString(permRec?.['toolName']);
          const askedFor = isPropPerm ? firstNonEmptyString(propsRec?.['permission'], propsRec?.['type']) : undefined;
          const rawPermTypeField = askedFor === undefined ? undefined : withoutPlace(askedFor);
          const permTokens = isPropPerm
            ? [propsRec?.['permission'], propsRec?.['type']]
                .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
                .map((v) => v.trim().toLowerCase())
            : [];
          const rawToolLower = (rawToolField ?? '').trim().toLowerCase();
          const isMcpTool =
            rawToolLower.startsWith('mcp__')
            || rawToolLower.startsWith('mcp:')
            || rawToolLower.startsWith('mcp/');
          const isPermissionsKind =
            permTokens.some((t) => t === 'external_directory' || t === 'permission' || t === 'permissions')
            || rawToolLower === 'external_directory'
            || rawToolLower === 'permissions';
          const isExplicitWriteType = permTokens.some((t) =>
            /^(?:edit|write|patch|delete|remove|move|rename|create|mkdir|apply_patch|file_write|file_edit|file_change|notebook_edit)$/.test(t),
          );
          const isExplicitNetworkType = permTokens.some((t) =>
            /^(?:fetch|webfetch|web_fetch|websearch|web_search|network|http|https)$/.test(t),
          );
          const OPENCODE_BUILTIN_SHELL_RE =
            /^(?:bash|sh|shell|exec|execute|command|terminal|run_command|execute_command|command[_-]?exec(?:ution)?)$/;
          // Evaluate `isPermissionsKind` and explicit write/network types BEFORE `isShellTool`,
          // and match built-in shell tools strictly (anchored allowlist, never `mcp__*` or arbitrary substrings).
          const isShellTool =
            !isPermissionsKind
            && !isExplicitWriteType
            && !isExplicitNetworkType
            && !isMcpTool
            && (
              (permTokens.length > 0 && permTokens.some((t) => OPENCODE_BUILTIN_SHELL_RE.test(t)))
              || (permTokens.length === 0 && OPENCODE_BUILTIN_SHELL_RE.test(rawToolLower))
            );
          // For `external_directory` / permission events, prefer `permission`/`type` as `toolName`
          // so content-search tool names (`grep`, `rg`) never cause `pattern`/`patterns` to be skipped.
          const permToolName = isPropPerm
            ? (
              isPermissionsKind
                ? (rawPermTypeField ?? rawToolField ?? 'external_directory')
                : (rawToolField ?? rawPermTypeField ?? 'opencode_action')
            )
            : (rawToolField ?? 'opencode_action');
          const lowerTool = permToolName.toLowerCase();
          const isReadOnlyTool = /^(?:read|read_file|glob|grep|ls|list|list_dir|find)$/.test(lowerTool);
          const isReadOnlyType = permTokens.length === 0 || permTokens.every((t) => /^(?:read|read_file|glob|grep|ls|list|list_dir|find)$/.test(t));
          const isReadOnly = !isPermissionsKind && isReadOnlyTool && isReadOnlyType;
          const isNetworkTool =
            !isPermissionsKind
            && !isExplicitWriteType
            && (
              isExplicitNetworkType
              || /^(?:fetch|webfetch|web_fetch|websearch|web_search)$/.test(rawToolLower)
            );
          const baseRiskClass: 'exec' | 'write' | 'network' | 'read' =
            isPermissionsKind || isExplicitWriteType
              ? 'write'
              : isShellTool
                ? 'exec'
                : isNetworkTool
                  ? 'network'
                  : isReadOnly
                    ? 'read'
                    : 'write';
          let patternUnverifiableReason: string | undefined;
          if (isPropPerm && propsRec) {
            if ('patterns' in propsRec && propsRec['patterns'] !== undefined) {
              if (!Array.isArray(propsRec['patterns'])) {
                patternUnverifiableReason = `what ${permToolName} is asked for ("patterns") is no list.`;
              } else {
                for (let pi = 0; pi < propsRec['patterns'].length; pi += 1) {
                  const entry = propsRec['patterns'][pi];
                  if (typeof entry !== 'string' || !entry.trim()) {
                    patternUnverifiableReason = `a part of what ${permToolName} is asked for ("patterns[${pi}]") is empty or no text.`;
                    break;
                  }
                }
              }
            }
            if (!patternUnverifiableReason && 'pattern' in propsRec && propsRec['pattern'] !== undefined) {
              if (typeof propsRec['pattern'] !== 'string' || !propsRec['pattern'].trim()) {
                patternUnverifiableReason = `what ${permToolName} is asked for ("pattern") is empty or no text.`;
              }
            }
          }
          const pluralPatterns = isPropPerm && Array.isArray(propsRec?.['patterns'])
            ? propsRec['patterns'].filter((p): p is string => typeof p === 'string' && p.trim().length > 0).map((p) => p.trim())
            : [];
          const singularPattern = isPropPerm && typeof propsRec?.['pattern'] === 'string' && propsRec['pattern'].trim()
            ? propsRec['pattern'].trim()
            : undefined;
          const allPatterns: string[] = [];
          if (singularPattern) allPatterns.push(singularPattern);
          for (const pat of pluralPatterns) {
            if (!allPatterns.includes(pat)) allPatterns.push(pat);
          }
          // Pass each shell pattern as an independent entry in `rawInput.commands` AND join
          // display/primary command with `\n` (NEVER `&&`) so `#` comments or unclosed quotes
          // in one pattern can NEVER swallow subsequent patterns and blind policy shell AST rails.
          const patternCmd = isPropPerm && isShellTool && allPatterns.length > 0
            ? (allPatterns.length === 1 ? allPatterns[0] : allPatterns.join('\n'))
            : undefined;
          let effectivePermSourceObj: Record<string, unknown> = permSourceObj;
          if (isPropPerm && isShellTool && allPatterns.length > 0) {
            const existingCmds = permSourceObj['commands'];
            if (existingCmds === undefined) {
              effectivePermSourceObj = { ...permSourceObj, commands: [...allPatterns] };
            } else if (Array.isArray(existingCmds)) {
              effectivePermSourceObj = { ...permSourceObj, commands: [...existingCmds, ...allPatterns] };
            }
          }
          const shellPatternSet = new Set<string>(isShellTool ? allPatterns : []);
          const extracted = extractHarnessApprovalTargets({
            toolName: permToolName,
            riskClass: baseRiskClass,
            command: patternCmd,
            rawInput: effectivePermSourceObj,
          });
          const permCommand = extracted.primaryCommand;
          const unverifiableReason = patternUnverifiableReason ?? extracted.unverifiableReason;
          const permPaths: string[] = extracted.targetPaths.filter((p) => !isShellTool || !shellPatternSet.has(p));
          // For `permission.asked`/`permission.updated` non-shell events (and unconditionally for `external_directory`
          // / permissions kind), always include `pattern` / `patterns` as target paths so `reachesProductPastGate`
          // evaluates them even when paired with a content-search tool name like `grep`/`rg`.
          if ((isPropPerm && !isShellTool) || isPermissionsKind) {
            for (const pat of allPatterns) {
              if (!permPaths.includes(pat)) permPaths.push(pat);
            }
          }
          const permSummary = isPropPerm
            ? (rawPermTypeField ?? permToolName)
            : (firstNonEmptyString(permRec?.['summary']) ?? permToolName);
          // For the tool of an MCP server OpenCode only names the tool and says `*`: the card shows what the call was given.
          const isAboutWholeTool = allPatterns.length > 0 && allPatterns.every((pattern) => pattern === '*');
          // The card shows what OpenCode asks about, one pattern per line.
          const shown = isAboutWholeTool ? []
            : allPatterns.length > 0
              ? allPatterns
              : permCommand ? [permCommand] : permPaths;
          // Preserve monotonic risk escalation: NEVER downgrade 'write'/'network'/'admin' to 'exec'
          // when a command field is also present, and always promote write-bearing payloads to 'write'.
          const carriesWritePayload = hasHarnessWritePayload(permSourceObj);
          const riskClass: RiskClass = resolveEffectiveHarnessRiskClass(
            baseRiskClass,
            extracted.commands.length > 0,
            carriesWritePayload,
          );
          const permAbortSignal = approvalSignal ?? signal;
          const approvalKind: 'command' | 'file-change' | 'permissions' | 'tool' =
            isPermissionsKind
              ? 'permissions'
              : riskClass === 'exec'
                ? 'command'
                : (riskClass === 'write' && (permPaths.length > 0 || carriesWritePayload))
                  ? 'file-change'
                  : 'tool';
          const change = changeIn(permSourceObj['metadata'], sessionOpts.cwd);
          const isAboutFiles = !isShellTool && !isPermissionsKind && permPaths.length > 0;
          const approvalReq = {
            callId: permId,
            toolName: permToolName,
            riskClass,
            kind: approvalKind,
            summary: permSummary,
            // The change names its files.
            ...(shown.length > 0 && !(change && isAboutFiles)
              ? {
                detail: shown.join('\n'),
                detailKind: isShellTool
                  ? 'command' as const
                  : isPermissionsKind ? 'permissions' as const : isAboutFiles ? 'files' as const : 'input' as const,
              }
              : {}),
            change,
            ...(permCommand ? { command: permCommand } : {}),
            ...(permPaths.length > 0 ? { targetPaths: permPaths } : {}),
            rawInput: extracted.normalizedRawInput ?? effectivePermSourceObj,
            ...(unverifiableReason ? { unverifiableReason } : {}),
            // OpenCode keeps "always" for the whole project, so there is no answer for the session only.
            scopes: ['once', 'workspace'] as const,
            signal: permAbortSignal,
            ...helpers.askedBy(evSession),
          };
          // OpenCode 2 takes the answer under the session that asked.
          const answerSessionId = evSession && helpers.has(evSession)
            ? encodeSafePathSegment(evSession, 'sessionId')
            : encodedRemoteSessionId;
          // Dispatch permission approval & response asynchronously so SSE `readLoop` NEVER stalls!
          const decide = async (reason: string | undefined) => {
            let decision: 'once' | 'always' | 'reject' = 'reject';
            let fromCard = false;
            let message: string | undefined;
            const elsewhere = new AbortController();
            const waiting = AbortSignal.any([permAbortSignal, elsewhere.signal]);
            const hardDenyReadOnly =
              permPolicy.isNonOwner && (riskClass !== 'read' || Boolean(unverifiableReason));
            if (!permPolicy.isNonOwner && isFullAccessLevel(permPolicy.level)) {
              // The level allows whatever OpenCode still asks about.
              decision = 'once';
            } else if (!hardDenyReadOnly && !permAbortSignal.aborted && !closed) {
              openCards.set(permId, elsewhere);
              const input = isAboutWholeTool
                ? await readOpenCodeCallInput(server, evSession ?? remoteSessionId, propsRec?.['tool'], waiting)
                : undefined;
              const card = {
                ...approvalReq,
                signal: waiting,
                ...(input && !approvalReq.change ? { detail: JSON.stringify(input, null, 2), detailKind: 'input' as const } : {}),
                ...(reason ? { reason } : {}),
              };
              try {
                if (callbacks.onApprovalDetailed) {
                  const res = await callbacks.onApprovalDetailed(card, waiting);
                  decision = !res.approved ? 'reject' : res.scope === 'workspace' ? 'always' : 'once';
                  message = res.deniedWhy;
                } else {
                  decision = await callbacks.onApproval(card, waiting) ? 'once' : 'reject';
                }
                fromCard = true;
              } catch {
                decision = 'reject';
              }
              openCards.delete(permId);
              if (elsewhere.signal.aborted) return { decision: 'closed' as const, fromCard: true, message: undefined };
            }
            // Fence post-await allow against turn completion/abort or session close
            if (permAbortSignal.aborted || closed) {
              decision = 'reject';
            }
            return { decision, fromCard, ...(decision === 'reject' && message ? { message } : {}) };
          };
          let encodedPermId: string;
          try {
            encodedPermId = encodeSafePathSegment(permId, 'permissionId');
          } catch {
            return;
          }
          const path = generation === 'v2'
            ? `/api/session/${answerSessionId}/permission/${encodedPermId}/reply`
            : `/permission/${encodedPermId}/reply`;
          const isOver = (): boolean => permAbortSignal.aborted || closed;
          void answerOpenCodeRequest({
            ask: decide,
            // Answered somewhere else, there is nothing left to send.
            reply: async ({ decision, message }) => (decision === 'closed' ? undefined : sendOpenCodeReply(
              fetchImpl,
              `${baseClean}${path}`,
              'POST',
              headers,
              { ...(generation === 'v2' ? { decision } : { reply: decision }), ...(message ? { message } : {}) },
              isOver,
            )),
            fromCard: (answer) => answer.fromCard,
            over: isOver,
            abandon: (error) => abandonTurn(error),
          });
        }
      };

      let failure: Error | undefined;
      await readData(body, processData, {
        onBegin: onBegin && (() => onBegin(({ type, data }) => { processEvent({ type, properties: data }); })),
        closing: AbortSignal.any([signal, over.signal]),
        quietLimitMs: onBegin && QUIET_LIMIT_MS,
      }).catch((err: unknown) => { failure = err instanceof Error ? err : new Error(String(err)); });
      return { text: full, ...(failure ? { failure } : {}) };
    };
    /** Takes one event as if it had come over the stream. */
    const readOneEvent = async (
      { type, data }: OpenCodeEvent,
      callbacks: DriverTurnCallbacks,
      signal: AbortSignal,
      streamState?: OpenCodeSseStreamState,
    ): Promise<OpenCodeStreamResult> => {
      const { body } = new Response(`data: ${JSON.stringify({ type, properties: data })}\n\n`);
      return body
        ? parseOpenCodeSseStream(body, callbacks, signal, undefined, undefined, signal, streamState, false)
        : { text: '' };
    };

    const appendSystem = buildConciseHarnessAppendPrompt({
      cwd: sessionOpts.cwd,
      ...(serversTaken.length > 0 ? { mcpServerIds: serversTaken } : {}),
      // At Off, OpenCode's plan agent says what may be done.
      extraNote: permPolicy.isNonOwner
        ?'Read-only session: inspect files only; do not modify files or run mutating commands.'
        : readOnlyFoldersNote(sessionOpts.readOnlyWorkspaceRoots),
    });
    let handoffPrefix = reopened ? '' : formatHandoffPrefix(sessionOpts);
    let startedAnew = !reopened && sessionOpts.resumeSessionId !== undefined;
    let turnInFlight = false;
    let hasHadTurn = false;
    /** OpenCode 1: true once the running turn's message is on its way, false if the turn ended before. */
    let messageSent = Promise.withResolvers<boolean>();
    let activeTurnInterruptFn: (() => void) | null = null;
    const sessionAbort = new AbortController();
    let stopPromise: Promise<void> | null = null;
    let pendingStop: Promise<void> | null = null;

    /** OpenCode 1: the sessions that work on something, or undefined when its answer does not say. */
    const askForWork = async (signal?: AbortSignal): Promise<readonly string[] | undefined> => {
      const resp = await requestOpenCode(server, 'GET', '/session/status', { signal: signal ?? AbortSignal.timeout(OPENCODE_REQUEST_TIMEOUT_MS) });
      if (!resp.ok) {
        await discardBody(resp);
        return undefined;
      }
      const statuses = asRecord(await readBoundedJsonStrict(resp, MAX_RESPONSE_JSON_BYTES, 'OpenCode').catch(() => null));
      if (!statuses) return undefined;
      return Object.keys(statuses).filter((id) => {
        const type = asRecord(statuses[id])?.['type'];
        return type === 'busy' || type === 'retry';
      });
    };
    const sessionsAtWork = async (signal?: AbortSignal): Promise<readonly string[]> => (await askForWork(signal)) ?? [];
    const isReplyAtWork = async (signal: AbortSignal): Promise<boolean | undefined> =>
      (await askForWork(signal))?.includes(remoteSessionId);

    /** Stops the running reply of OpenCode 1 and waits until it has ended. One that does not ends with the server. */
    const stopReply = (): Promise<void> => {
      if (childExitAbort.signal.aborted) return Promise.resolve();
      if (pendingStop) return pendingStop;
      const limit = AbortSignal.any([AbortSignal.timeout(OPENCODE_STOP_LIMIT_MS), childExitAbort.signal]);
      const stop = (async () => {
        try {
          await discardBody(await requestOpenCode(server, 'POST', `/session/${encodedRemoteSessionId}/abort`, { signal: limit }));
          // Nothing waits for the end of a reply once its session is closed.
          while (!closed && (await sessionsAtWork(limit)).includes(remoteSessionId)) {
            await doneOrAborted(pause(OPENCODE_STOP_CHECK_MS), limit);
          }
        } catch {
          await endServer();
        }
      })().finally(() => {
        if (pendingStop === stop) pendingStop = null;
      });
      pendingStop = stop;
      return stop;
    };

    /** What went on after the last reply, as OpenCode 1 said when it was last asked. */
    let work: readonly DriverBackgroundWork[] = [];
    let workTimer: ReturnType<typeof setTimeout> | undefined;
    const readWork = async (): Promise<readonly DriverBackgroundWork[]> => {
      const found = (await Promise.all((await sessionsAtWork()).map(async (id): Promise<readonly DriverBackgroundWork[]> => {
        const known = work.find((entry) => entry.id === id);
        if (known) return [known];
        if (id === remoteSessionId) return [{ id, kind: 'task', label: backgroundWorkLabel(undefined, 'a reply to finished work', '') }];
        // In a server the user runs, other conversations can be at work as well.
        return await helpers.isHelper(id) ? [{ id, kind: 'subagent', label: backgroundWorkLabel(helpers.titleOf(id), 'helper', '') }] : [];
      }))).flat();
      if (turnInFlight) return found;
      const isSame = found.length === work.length && found.every(({ id }) => work.some((entry) => entry.id === id));
      const over = work.filter(({ id }) => !found.some((entry) => entry.id === id));
      work = found;
      // One that was stopped in OpenCode's own app reports nothing.
      if (over.length > 0) left.lookForEnds((id) => !over.some((entry) => entry.id === id));
      if (!isSame) {
        try { sessionOpts.onBackgroundWork?.(); } catch { /* isolate observer callback error */ }
      }
      return found;
    };
    /** Ends the helpers of this conversation, and then what it answers itself to one that ended before. */
    const stopWork = async (isForced: boolean): Promise<void> => {
      const signal = AbortSignal.any([AbortSignal.timeout(isForced ? OPENCODE_LAST_STOP_MS : OPENCODE_STOP_LIMIT_MS), childExitAbort.signal]);
      const stopIn = (id: string): Promise<void> =>
        requestOpenCode(server, 'POST', `/session/${encodeSafePathSegment(id, 'sessionId')}/abort`, { signal }).then(discardBody).catch(() => {});
      for (const { id } of work) if (id !== remoteSessionId) await left.stop(id, () => stopIn(id));
      await stopIn(remoteSessionId);
    };
    /** Keeps `work` as it is in OpenCode, for as long as something goes on. */
    const followWork = async (wasAtWork = false): Promise<void> => {
      clearTimeout(workTimer);
      const isOver = (): boolean => closed || turnInFlight || childExitAbort.signal.aborted;
      if (isOver()) return;
      const before = work;
      let found = await readWork().catch(() => []);
      if (isOver()) return;
      // A server the user runs has their own app at it as well, so something can come at any time.
      const isShared = inGiven !== undefined && sessionOpts.onOwnTurn !== undefined;
      // A helper that has just ended can still have to report.
      const isQuiet = found.length === 0 && !wasAtWork;
      if (isQuiet && (!isShared || ownReplies.isFollowing)) {
        if (!isShared) ownReplies.close();
        return;
      }
      const known = [...before, ...found].filter(({ kind }) => kind === 'subagent');
      for (const { id, label } of known) ownReplies.noteHelper(id, { name: label });
      if (sessionOpts.onOwnTurn && !ownReplies.isFollowing) {
        await ownReplies.follow();
        found = await readWork().catch(() => []);
        if (isOver()) return;
      }
      const isReplying = found.some(({ id }) => id === remoteSessionId);
      if (isReplying || known.some((helper) => !found.some(({ id }) => id === helper.id))) {
        await ownReplies.catchUp().catch(() => {});
        if (isOver()) return;
      }
      if (isQuiet && found.length === 0) return;
      clearTimeout(workTimer);
      workTimer = setTimeout(() => { void followWork(found.length > 0); }, WORK_CHECK_MS);
      unrefTimer(workTimer);
    };

    if (generation === 'v2') {
      return openCodeV2Session({
        server,
        isShared: inGiven !== undefined,
        storeFolder: proc ? openCodeDirs(this.env).data : undefined,
        sessionOpts,
        remoteSessionId,
        reopened,
        choices,
        commands: () => commands,
        loadCommands,
        hasServerExited: () => hasExited,
        serverExited: childExitAbort.signal,
        assertServerAlive: assertChildAlive,
        stopServer: endServer,
        moveTo: async (copyId) => {
          const encodedCopyId = encodeSafePathSegment(copyId, 'sessionId');
          const ruled = await requestOpenCode(server, 'PATCH', `/api/session/${encodedCopyId}`, { body: { permissions: v2Rules() } });
          await discardBody(ruled);
          if (!ruled.ok) throw new Error('OpenCode did not take the rules for the copy.');
          if (permPolicy.isReadOnly) await setOpenCodeV2Agent(server, copyId, 'plan');
          remoteSessionId = copyId;
          encodedRemoteSessionId = encodedCopyId;
        },
        beforeTurn: readyServers,
        stopCalls: () => { inGiven?.stopCalls(); },
        systemAppend: appendSystem,
        handoffPrefix,
        startedAnew,
        helpers,
        askUser,
        openCards: () => [...openCards.keys()],
        closeCard,
        // 2.x's request, handed to the path that judges 1.x's `permission.asked`.
        answerPermission: async (properties, callbacks, signal, abandon) => {
          abandonTurn = abandon;
          await readOneEvent({ type: 'permission.asked', data: properties }, callbacks, signal);
        },
      });
    }

    // In a server the user runs, helpers can have gone on or ended while GoodVibes was away.
    if (inGiven && !left.isEmpty) {
      void askForWork().then((ids) => { if (ids) left.lookForEnds((id) => ids.includes(id)); }).catch(() => {});
    }

    const showOwnReply = async (
      callbacks: DriverTurnCallbacks,
      signal: AbortSignal,
    ): Promise<DriverTurnResult & { readonly failure?: Error }> => {
      if (turnInFlight) throw new Error(programBusy('OpenCode'));
      const done = new AbortController();
      const interrupted = new AbortController();
      const failed = new AbortController();
      // Not the end of the server: what it wrote before is shown all the same.
      const stopped = AbortSignal.any([signal, interrupted.signal, sessionAbort.signal, failed.signal]);
      const own = signal.aborted ? undefined : ownReplies.take(stopped);
      if (!own) return { content: '', cancelled: signal.aborted };
      turnInFlight = true;
      clearTimeout(workTimer);
      messageSent = Promise.withResolvers<boolean>();
      messageSent.resolve(true);
      const state: OpenCodeTurnState = {
        isOwnReply: true,
        userMessageId: own.messageId,
        steered: false,
        steers: [],
        steerIds: [],
        readSteers: 0,
        writtenIds: new Set(),
        partTypes: new Map(),
        stepIds: new Set(),
        finishedCalls: new Set(),
        aborted: false,
        ...(lastPromptedWith ? { promptedWith: lastPromptedWith } : {}),
      };
      turnState = state;
      const completedBefore = completedTurns;
      let isReadAgain = false;
      const endWatch = watchReply({
        isAtWork: isReplyAtWork,
        hasBegun: () => true,
        onDone: () => {
          if (isReadAgain) failed.abort(cutReplyError());
          isReadAgain = true;
          ownReplies.readAgain();
        },
        onSilent: () => failed.abort(silentError()),
      });
      abandonTurn = (error) => failed.abort(error);
      const interrupt = (): void => interrupted.abort();
      activeTurnInterruptFn = interrupt;
      const onStopped = (): void => {
        if (!childExitAbort.signal.aborted) void stopReply();
      };
      stopped.addEventListener('abort', onStopped, { once: true });
      try {
        const asking = AbortSignal.any([stopped, childExitAbort.signal, done.signal]);
        const { text: content } = await parseOpenCodeSseStream(own.events, callbacks, stopped, remoteSessionId, undefined, asking, undefined, false);
        const usage = state.usage ? { usage: state.usage } : {};
        if (failed.signal.reason instanceof Error) return { content, cancelled: false, failure: failed.signal.reason, ...usage };
        if (stopped.aborted || state.aborted) return { content, cancelled: true, ...usage };
        if (state.error) return { content, cancelled: false, failure: openCodeTurnFailure(state.error), ...usage };
        if (own.isCut()) return { content, cancelled: false, failure: cutReplyError(), ...usage };
        if (!own.isOver()) {
          assertChildAlive();
          const failure = new Error('OpenCode closed the connection its reply came through. The rest of it is missing here.');
          return { content, cancelled: false, failure, ...usage };
        }
        completedTurns += 1;
        return { content, cancelled: false, ...usage };
      } finally {
        endWatch();
        if (activeTurnInterruptFn === interrupt) activeTurnInterruptFn = null;
        stopped.removeEventListener('abort', onStopped);
        done.abort();
        if (pendingStop) await pendingStop;
        endTyped(callbacks);
        if (callbacks.userMessageId && state.userMessageId) {
          rewindPoints.push({ messageId: callbacks.userMessageId, nativeId: state.userMessageId, writtenIds: [...state.writtenIds], completedBefore });
        }
        turnState = null;
        turnInFlight = false;
        helpers.clear();
      }
    };

    const session: DriverSession = {
      driverId: 'opencode',
      sessionId: sessionOpts.sessionId,
      isAlive: () => !closed && !hasExited,
      commands: () => commands,
      resumeState: () => ({ sessionId: remoteSessionId, turns: rewindPoints, hasModel: hadModel, known, openCalls: left.openCalls() }),
      readAdded: async (signal) => {
        if (closed || turnInFlight || ownReplies.hasReply || childExitAbort.signal.aborted) return undefined;
        if (inGiven && hasHadTurn) {
          // It tells of it itself, as long as somebody listens.
          await doneOrAborted(ownReplies.follow(), signal);
          return undefined;
        }
        if (!known) return undefined;
        return readAddedV1({
          server,
          conversationId: remoteSessionId,
          sessionId: sessionOpts.sessionId,
          cwd: sessionOpts.cwd,
          known,
          isKnown: (id) => userMessageIds.has(id) || shownReplies.has(id),
          knowsReplies,
          signal: AbortSignal.any([signal, sessionAbort.signal, childExitAbort.signal]),
        });
      },
      noteAdded: (turns, position) => {
        rewindPoints = withAdded(rewindPoints, turns, (turn, next) => ({ ...turn, completedBefore: next?.completedBefore ?? completedTurns }));
        for (const id of idsOfTurns(turns)) userMessageIds.add(id);
        known = position;
        knowsReplies = true;
      },
      // A helper can go on after the reply that started it. OpenCode names the sessions at work.
      hasBackgroundWork: async () => !closed
        && (ownReplies.hasReply || (!childExitAbort.signal.aborted && (await readWork()).length > 0)),
      backgroundWork: () => (childExitAbort.signal.aborted ? [] : work),
      showOwnTurn: async (callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        try { callbacks.onPromptSent?.(); } catch { /* isolate observer callback error */ }
        try {
          const { failure, ...reply } = await showOwnReply(callbacks, signal);
          if (failure) throw failure;
          return reply;
        } finally {
          void followWork(true);
        }
      },
      sendTurn: async (prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        if (closed) {
          throw new Error(programClosed('OpenCode'));
        }
        if (turnInFlight) {
          throw new Error(programBusy('OpenCode'));
        }
        if (signal.aborted) {
          return { content: '', cancelled: true };
        }
        if (typeof sessionOpts.maxTurns === 'number' && sessionOpts.maxTurns > 0 && completedTurns >= sessionOpts.maxTurns) {
          throw new Error(`OpenCode session reached maxTurns limit (${sessionOpts.maxTurns})`);
        }
        turnInFlight = true;
        hasHadTurn = true;
        messageSent = Promise.withResolvers<boolean>();
        if (pendingStop) {
          await pendingStop;
          if (closed || signal.aborted) {
            turnInFlight = false;
            messageSent.resolve(false);
            if (closed) throw new Error(programClosed('OpenCode'));
            return { content: '', cancelled: true };
          }
        }
        /** Nobody listened when the turn began: what the user has written since this message is read once its stream is open. */
        const unheardSince = inGiven && !ownReplies.isListening ? newestId : undefined;
        ownReplies.giveWay();
        const state: OpenCodeTurnState = {
          steered: false,
          steers: [],
          steerIds: [],
          readSteers: 0,
          writtenIds: new Set(),
          partTypes: new Map(),
          stepIds: new Set(),
          finishedCalls: new Set(),
          aborted: false,
          ...(usedByOwnReply ? { usage: usedByOwnReply } : {}),
        };
        usedByOwnReply = undefined;
        turnState = state;
        const completedBefore = completedTurns;
        const turnDoneAbort = new AbortController();
        const turnInterruptAbort = new AbortController();
        const eventStreamAbort = new AbortController();
        /** Aborted with the error the turn ends with: OpenCode is silent, or asks something nobody can answer. */
        const turnFailedAbort = new AbortController();
        /** Aborted when OpenCode is done and its answer never came. */
        const turnOverAbort = new AbortController();
        const endWatch = watchReply({
          isAtWork: isReplyAtWork,
          hasBegun: () => state.userMessageId !== undefined,
          onDone: () => turnOverAbort.abort(),
          onSilent: () => turnFailedAbort.abort(silentError()),
        });
        abandonTurn = (error) => turnFailedAbort.abort(error);
        const combinedSignal = AbortSignal.any([
          signal,
          turnInterruptAbort.signal,
          sessionAbort.signal,
          childExitAbort.signal,
          turnFailedAbort.signal,
        ]);
        const onDirectInterrupt = (): void => {
          turnDoneAbort.abort();
          eventStreamAbort.abort();
          turnInterruptAbort.abort();
        };
        activeTurnInterruptFn = onDirectInterrupt;
        const onOuterAbort = (): void => {
          turnDoneAbort.abort();
          eventStreamAbort.abort();
          if (!childExitAbort.signal.aborted) {
            void stopReply();
          }
        };
        if (combinedSignal.aborted) {
          onOuterAbort();
        } else {
          combinedSignal.addEventListener('abort', onOuterAbort, { once: true });
        }
        let streamedFromEventBus = '';
        let postSseActive = false;
        let eventBusReadySettled = false;
        let resolveEventBusReady!: () => void;
        const eventBusReady = new Promise<void>((r) => {
          resolveEventBusReady = r;
        });
        let eventBusReadyTimer: ReturnType<typeof setTimeout> | null = null;
        const markEventBusReady = (): void => {
          if (eventBusReadySettled) return;
          eventBusReadySettled = true;
          if (eventBusReadyTimer) {
            clearTimeout(eventBusReadyTimer);
            eventBusReadyTimer = null;
          }
          resolveEventBusReady();
        };
        eventBusReadyTimer = setTimeout(markEventBusReady, 2_000);
        unrefTimer(eventBusReadyTimer);
        if (combinedSignal.aborted) {
          markEventBusReady();
        } else {
          combinedSignal.addEventListener('abort', markEventBusReady, { once: true });
        }
        const eventBusStreamState: OpenCodeSseStreamState = {
          sawExplicitDelta: false,
          seenPartText: new Map<string, string>(),
          seenPartLen: new Map<string, number>(),
        };
        const addStreamed = ({ text }: OpenCodeStreamResult): void => { streamedFromEventBus += text; };
        /** No stream was open for a while, and what happened since `missedFrom` has not been read yet. */
        let isBehind = false;
        /** The newest message that was told of before the gap. */
        let missedFrom: string | undefined;
        const readFrom = (from: string | undefined, stop: AbortSignal): Promise<readonly OpenCodeMessage[]> =>
          (from === undefined ? Promise.resolve([]) : readMessagesFrom(server, remoteSessionId, ({ info }) => info['id'] === from, stop));
        /** Asks the user what OpenCode waits for already, and closes the cards it no longer waits for. */
        const showOpenRequests = async (show: (event: OpenCodeEvent) => void): Promise<void> => {
          const { signal: stop } = eventStreamAbort;
          while (!stop.aborted) {
            const shown = [...openCards.keys()];
            try {
              const { events, isGone } = await readOpenRequests(server, stop);
              for (const event of events) show(event);
              for (const id of shown) if (isGone(id)) closeCard(id);
              return;
            } catch {
              await doneOrAborted(pause(REQUESTS_RETRY_MS), stop);
            }
          }
        };
        const catchUp = async (show: (event: OpenCodeEvent) => void): Promise<void> => {
          // Before the message was told of, only the answer to it says where the reply begins.
          const from = missedFrom ?? state.userMessageId;
          const messages = await readFrom(from, eventStreamAbort.signal);
          show({ type: MISSED_MESSAGES, data: { sessionID: remoteSessionId, messages } });
          isBehind = from === undefined;
          if (state.onIdle && await isReplyAtWork(withAnswerLimit(eventStreamAbort.signal)) === false) state.onIdle();
        };
        const showUnheard = async (show: (event: OpenCodeEvent) => void, since: string): Promise<void> => {
          const read = await readFrom(since, eventStreamAbort.signal).catch(() => []);
          const messages = read.filter(({ info }) => !userMessageIds.has(String(info['id'])) && !shownReplies.has(String(info['id'])));
          if (messages.length > 0) show({ type: MISSED_MESSAGES, data: { sessionID: remoteSessionId, messages } });
        };
        /** Listens as long as the turn lasts: what OpenCode asks the user comes only this way. */
        const startEventBus = async (): Promise<void> => {
          try {
            let attempt = 0;
            let unanswered = 0;
            while (!eventStreamAbort.signal.aborted) {
              if (attempt > 0) {
                if (!isBehind) missedFrom = state.lastReplyId ?? state.userMessageId;
                isBehind = true;
                await doneOrAborted(pause(reopenDelayMs(attempt)), eventStreamAbort.signal);
                if (eventStreamAbort.signal.aborted) return;
              }
              const currentAttempt = attempt;
              attempt += 1;
              try {
                // Bun would end a stream that is quiet for five minutes.
                const request: RequestInit & { readonly timeout: false } = {
                  method: 'GET',
                  timeout: false,
                  redirect: 'error',
                  headers: {
                    ...(authHeader ? { authorization: authHeader } : {}),
                    accept: 'text/event-stream',
                    'x-opencode-directory': encodedDirectoryHeader,
                    'user-agent': `GoodVibes/${GOODVIBES_VERSION}`,
                    'x-goodvibes-client': 'goodvibes',
                  },
                  signal: eventStreamAbort.signal,
                };
                const limit = currentAttempt === 0
                  ? AbortSignal.timeout(QUIET_LIMIT_MS)
                  : withOpeningLimit(eventStreamAbort.signal, unanswered);
                unanswered += 1;
                const evResp = await openedOrAborted(fetchImpl(`${baseClean}/event`, request), limit);
                unanswered = 0;
                if (currentAttempt === 0) markEventBusReady();
                if (evResp.ok && evResp.body && (evResp.headers.get('content-type') ?? '').includes('text/event-stream')) {
                  addStreamed(await parseOpenCodeSseStream(
                    evResp.body,
                    callbacks,
                    eventStreamAbort.signal,
                    remoteSessionId,
                    () => postSseActive,
                    turnDoneAbort.signal,
                    eventBusStreamState,
                    false,
                    (show) => {
                      ownReplies.handOver(({ type, data }) => { show({ type, data: { sessionID: remoteSessionId, ...data } }); });
                      void showOpenRequests(show);
                      if (isBehind) return catchUp(show);
                      return unheardSince === undefined ? undefined : showUnheard(show, unheardSince);
                    },
                  ));
                  // It ended while the message is still being answered: open it again.
                  continue;
                }
                await evResp.body?.cancel().catch(() => {});
                // Permanently unsupported /event endpoint (404/405/501) or auth rejection (401/403)
                if (
                  evResp.status === 404
                  || evResp.status === 405
                  || evResp.status === 501
                  || evResp.status === 401
                  || evResp.status === 403
                ) {
                  return;
                }
                // Transient non-200 (e.g. 502/503/504/429) or non-SSE glitch: reconnect with backoff
              } catch {
                if (currentAttempt === 0) markEventBusReady();
                if (eventStreamAbort.signal.aborted) return;
              }
            }
          } finally {
            markEventBusReady();
          }
        };
        const eventBusPromise = startEventBus();
        // Due again if OpenCode does not take the message that carries it.
        const sentPrefix = handoffPrefix;
        const noteNotTaken = (): void => {
          // OpenCode has announced the message under an id of its own: it is stored.
          if (state.userMessageId !== undefined) return;
          handoffPrefix = sentPrefix;
          try { callbacks.onPromptRefused?.(); } catch { /* isolate observer callback error */ }
        };
        /** A server that ends loses its connections first; that it has ended follows a moment later. */
        const noticeExit = async (): Promise<void> => {
          if (proc && !turnOverAbort.signal.aborted) await doneOrAborted(pause(EXIT_NOTICE_MS), combinedSignal);
          if (hasExited) await saidAll();
        };
        /** Ends the reply with its last message; `messages` are the last ones, or those that were not told of in full. */
        const endWith = async (answer: Record<string, unknown>, messages?: readonly OpenCodeMessage[]): Promise<DriverTurnResult> => {
          state.finished = undefined;
          const { untold } = ownReplies;
          if (untold.length > 0) {
            const event = { type: MISSED_MESSAGES, data: { messages: untold } };
            addStreamed(await readOneEvent(event, callbacks, turnDoneAbort.signal, eventBusStreamState));
          }
          const infoRec = asRecord(answer['info']);
          const rawParts = Array.isArray(answer['parts']) ? answer['parts'] : [];
          if (state.userMessageId === undefined && !state.steered && typeof infoRec?.['parentID'] === 'string') {
            state.userMessageId = infoRec['parentID'];
            userMessageIds.add(infoRec['parentID']);
          }
          // A command has no mark. That its answer belongs to the message tells that it is this one.
          if (state.awaitsMark !== false && state.userMessageId !== undefined && infoRec?.['parentID'] === state.userMessageId) {
            state.writtenIds.add(state.userMessageId);
          }
          // What the user writes in another OpenCode program is told of only there, but the reply can be the answer to it.
          const isAnswerToOther = typeof infoRec?.['parentID'] === 'string' && !userMessageIds.has(infoRec['parentID']);
          const missed = messages ?? (isBehind || isAnswerToOther ? await readFrom(missedFrom ?? state.userMessageId, combinedSignal).catch(() => []) : []);
          // The stream was closed when the answer came, which can be ahead of the last events.
          const event = { type: MISSED_MESSAGES, data: { messages: missed.length > 0 ? missed : [openCodeMessage(answer)] } };
          addStreamed(await readOneEvent(event, callbacks, turnDoneAbort.signal, eventBusStreamState));
          for (const rawPart of rawParts) {
            const part = asRecord(rawPart);
            if (part?.['type'] === 'step-finish' && typeof part['id'] === 'string') addStep(part['id'], part, callbacks);
          }
          // A reply without step parts still names what its last request used.
          if (state.stepIds.size === 0 && (asRecord(infoRec?.['tokens']) || typeof infoRec?.['cost'] === 'number')) {
            state.usage = addOpenCodeStepUsage(state.usage, infoRec?.['tokens'], infoRec?.['cost']);
            try { callbacks.onUsage?.(state.usage); } catch { /* isolate observer callback error */ }
          }
          const usage = state.usage;
          noteTurnError(infoRec?.['error']);
          if (state.aborted) {
            return { content: streamedFromEventBus, cancelled: true, ...(usage ? { usage } : {}) };
          }
          if (state.error) throw openCodeTurnFailure(state.error);
          completedTurns += 1;
          const partsText = rawParts
            .flatMap((p) => {
              const pr = asRecord(p);
              return pr?.['type'] === 'text' && typeof pr['text'] === 'string' && pr['text'] ? [pr['text']] : [];
            })
            .join(BETWEEN_TEXTS);
          const text = (typeof answer['text'] === 'string' && answer['text'].length > 0)
            ? answer['text']
            : partsText;
          if (text) {
            if (!streamedFromEventBus) {
              try { callbacks.onDelta(text); } catch { /* isolate observer callback error */ }
            } else if (text.startsWith(streamedFromEventBus) && text.length > streamedFromEventBus.length) {
              try { callbacks.onDelta(text.slice(streamedFromEventBus.length)); } catch { /* isolate observer callback error */ }
            }
          }
          // The answer is only the last message, and a reply that used a tool has more than one.
          const content = streamedFromEventBus.includes(text) ? streamedFromEventBus : text;
          return { content, cancelled: combinedSignal.aborted, isComplete: true, ...(usage ? { usage } : {}) };
        };
        /** OpenCode is done but its answer never came: the reply is what OpenCode has written of it. */
        const endWithoutAnswer = async (): Promise<DriverTurnResult> => {
          const from = (isBehind ? missedFrom : state.lastReplyId) ?? state.userMessageId;
          const messages = await readFrom(from, combinedSignal).catch(() => []);
          if (combinedSignal.aborted) return { content: streamedFromEventBus, cancelled: true };
          if (isCutShort(messages)) throw cutReplyError();
          const last = messages.findLast(({ info }) => info['role'] === 'assistant' && info['summary'] !== true);
          return endWith(last ? { ...last } : { text: streamedFromEventBus }, messages);
        };
        /** The answer to the message broke off. */
        const onAnswerLost = async (err: unknown): Promise<DriverTurnResult> => {
          await noticeExit();
          const isOver = AbortSignal.any([combinedSignal, turnOverAbort.signal]);
          if (state.userMessageId !== undefined && !isOver.aborted) {
            // OpenCode has the message and goes on with its reply. The stream tells that, and its end.
            state.onIdle = () => turnOverAbort.abort();
            void isReplyAtWork(isOver).then((isAtWork) => {
              if (isAtWork === false && state.lastReplyId !== undefined) turnOverAbort.abort();
            }, () => {});
            await doneOrAborted(new Promise(() => {}), isOver);
          }
          eventStreamAbort.abort();
          await eventBusPromise.catch(() => {});
          if (childExitAbort.signal.aborted && !closed) {
            noteNotTaken();
            assertChildAlive();
          }
          turnFailedAbort.signal.throwIfAborted();
          if (combinedSignal.aborted) return { content: streamedFromEventBus, cancelled: true };
          if (turnOverAbort.signal.aborted) return endWithoutAnswer();
          noteNotTaken();
          // Without its reply OpenCode would go on working unseen.
          await stopReply();
          throw err;
        };

        try {
          await eventBusReady;
          // Its own commands go alone, and the earlier conversation with the message after them.
          const isCompaction = isCompactCommand(prompt);
          const preparing = Promise.all([
            isCompaction ? undefined : openCodeCommandOf(prompt, loadCommands),
            choices.of(activeModel, { hadModel, isReadOnly: permPolicy.isReadOnly }),
          ]);
          await doneOrAborted(preparing, combinedSignal);
          if (combinedSignal.aborted) {
            eventStreamAbort.abort();
            await eventBusPromise.catch(() => {});
            if (childExitAbort.signal.aborted) {
              assertChildAlive();
            }
            turnFailedAbort.signal.throwIfAborted();
            return { content: streamedFromEventBus, cancelled: true };
          }
          const [command, { model, variant, agent, refused, isDefaultUnknown }] = await preparing;
          hadModel ||= model !== undefined;
          if (startedAnew) {
            startedAnew = false;
            try { callbacks.onStartedAnew?.(); } catch { /* isolate observer callback error */ }
          }
          const isOwnCommand = isCompaction || command !== undefined;
          const effectivePrompt = handoffPrefix ? `${handoffPrefix}${prompt}` : prompt;
          if (refused.length > 0) {
            try { callbacks.onOptionsRefused?.(refused); } catch { /* isolate observer callback error */ }
          }
          if (isDefaultUnknown && !isDefaultMissed) {
            try { callbacks.onNote?.(NO_DEFAULT_NOTE); } catch { /* isolate observer callback error */ }
          }
          isDefaultMissed = isDefaultUnknown;
          const promptedWith = {
            system: appendSystem,
            ...(agent ? { agent } : {}),
            ...(model ? { model: splitOpenCodeModel(model) } : {}),
            ...(variant ? { variant } : {}),
          };
          state.promptedWith = promptedWith;
          if (isOwnCommand) state.isCommand = true;
          else state.awaitsMark = true;
          lastPromptedWith = promptedWith;
          let resp: Response;
          // The reply comes when the turn is over, and Bun would give up after five quiet minutes.
          const message: RequestInit & { readonly timeout: false } = {
            method: 'POST',
            redirect: 'error',
            headers,
            signal: AbortSignal.any([combinedSignal, turnOverAbort.signal]),
            timeout: false,
            body: JSON.stringify(isCompaction
              ? {
                  ...(model
                    ? splitOpenCodeModel(model)
                    : await openCodeLastModel(server, encodedRemoteSessionId, combinedSignal).catch(() => undefined)),
                  auto: false,
                }
              : command
                ? {
                    ...promptedWith,
                    command: command.name,
                    arguments: command.rest,
                    ...(model ? { model } : {}),
                    parts: openCodeParts('', callbacks.attachments, sessionOpts.sessionId).slice(1),
                  }
                : {
                    parts: openCodeParts(effectivePrompt, callbacks.attachments, sessionOpts.sessionId),
                    ...promptedWith,
                  }),
          };
          try {
            const route = isCompaction ? 'summarize' : command ? 'command' : 'message';
            const reply = fetchImpl(`${baseClean}/session/${encodedRemoteSessionId}/${route}`, message);
            messageSent.resolve(true);
            if (!isOwnCommand) handoffPrefix = '';
            try { callbacks.onPromptSent?.(); } catch { /* isolate observer callback error */ }
            resp = await reply;
          } catch (err) {
            return await onAnswerLost(err);
          }
          const observedLimits = extractOpenCodeRateLimitHeaders(resp.headers, resp.status);
          if (observedLimits) {
            this.lastUsageLimits = observedLimits;
            try { callbacks.onUsageLimitsUpdate?.(observedLimits); } catch { /* isolate observer callback error */ }
          }
          if (!resp.ok) {
            eventStreamAbort.abort();
            await eventBusPromise.catch(() => {});
            noteNotTaken();
            const errBody = await readBoundedTextStrict(resp, 8 * 1024, 'OpenCode error').catch(() => '');
            const detail = firstChars(errBody, 300);
            const prefix = resp.status === 429 || isRateLimitOrQuotaError(detail)
              ? 'OpenCode rate/quota limit reached: '
              : '';
            throw new Error(`${prefix}OpenCode message failed: HTTP ${resp.status}${detail ? ` (${detail})` : ''}`);
          }
          const contentType = resp.headers.get('content-type') ?? '';
          if (contentType.includes('text/event-stream') && resp.body) {
            postSseActive = true;
            eventStreamAbort.abort();
            await eventBusPromise.catch(() => {});
            let postAccum = '';
            let diverged = false;
            let prefixMatched = false;
            const dedupCallbacks: DriverTurnCallbacks = {
              ...callbacks,
              onDelta(chunk) {
                if (!streamedFromEventBus || diverged || prefixMatched) {
                  callbacks.onDelta(chunk);
                  return;
                }
                postAccum += chunk;
                if (streamedFromEventBus.startsWith(postAccum)) {
                  if (postAccum.length === streamedFromEventBus.length) {
                    prefixMatched = true;
                    postAccum = '';
                  }
                  return;
                }
                if (postAccum.startsWith(streamedFromEventBus)) {
                  const tail = postAccum.slice(streamedFromEventBus.length);
                  prefixMatched = true;
                  postAccum = '';
                  if (tail) callbacks.onDelta(tail);
                  return;
                }
                diverged = true;
                const tail = postAccum;
                postAccum = '';
                if (tail) callbacks.onDelta(tail);
              },
            };
            const postRes = await parseOpenCodeSseStream(resp.body, dedupCallbacks, turnDoneAbort.signal, undefined, undefined, turnDoneAbort.signal);
            if (childExitAbort.signal.aborted) {
              assertChildAlive();
            }
            turnFailedAbort.signal.throwIfAborted();
            if (postRes.failure && !combinedSignal.aborted) {
              if (turnOverAbort.signal.aborted) return await endWithoutAnswer();
              await stopReply();
              throw postRes.failure;
            }
            const full = postRes.text;
            const content = diverged
              ? `${streamedFromEventBus}${full}`
              : full.length >= streamedFromEventBus.length
                ? full
                : streamedFromEventBus;
            if (combinedSignal.aborted || state.aborted) {
              return { content, cancelled: true };
            }
            if (state.error) throw openCodeTurnFailure(state.error);
            completedTurns += 1;
            return { content, cancelled: false };
          }
          let rawJson: unknown;
          try {
            rawJson = await resp.json();
          } catch (err) {
            return await onAnswerLost(err);
          }
          eventStreamAbort.abort();
          await eventBusPromise.catch(() => {});
          if (childExitAbort.signal.aborted) {
            assertChildAlive();
          }
          turnFailedAbort.signal.throwIfAborted();
          if (combinedSignal.aborted) {
            return { content: streamedFromEventBus, cancelled: true };
          }
          // The answer to shortening the conversation is `true`.
          const msgRec = isCompaction ? {} : asRecord(rawJson);
          if (!msgRec) {
            throw new Error('OpenCode message returned a non-object JSON response');
          }
          return await endWith(msgRec);
        } finally {
          endWatch();
          if (activeTurnInterruptFn === onDirectInterrupt) {
            activeTurnInterruptFn = null;
          }
          markEventBusReady();
          combinedSignal.removeEventListener('abort', markEventBusReady);
          turnDoneAbort.abort();
          eventStreamAbort.abort();
          combinedSignal.removeEventListener('abort', onOuterAbort);
          await eventBusPromise.catch(() => {});
          ownReplies.close();
          if (pendingStop) {
            await pendingStop;
          }
          endTyped(callbacks);
          // Going back to a command sent ahead of the earlier conversation would lose that conversation.
          if (callbacks.userMessageId && state.userMessageId && !handoffPrefix) {
            rewindPoints.push({ messageId: callbacks.userMessageId, nativeId: state.userMessageId, writtenIds: [...state.writtenIds], completedBefore });
          }
          turnState = null;
          turnInFlight = false;
          messageSent.resolve(false);
          helpers.clear();
          void followWork();
        }
      },
      steer: async (
        prompt: string,
        attachments?: readonly AttachmentRecord[],
        _isTyped?: boolean,
        _options?: readonly OptionValue[],
        message?: SteeredMessage,
      ) => {
        assertChildAlive();
        if (closed) throw new Error(programClosed('OpenCode'));
        const idle = `Cannot steer OpenCode session "${sessionOpts.sessionId}": no active turn in flight`;
        // A turn that has its state and is being stopped takes nothing more.
        if (!turnInFlight || (pendingStop && turnState)) throw new SteerNotPossibleError(idle);
        // The message it adds to may still be waiting for a stopped run to end.
        const sent = messageSent;
        if (!(await sent.promise) || pendingStop) throw new SteerNotSentError();
        const running = turnState;
        if (messageSent !== sent || !running?.promptedWith) throw new SteerNotPossibleError(idle);
        running.steered = true;
        running.finished = undefined;
        const id = message?.messageId ?? '';
        running.steers.push(id);
        try {
          await steerOpenCodeSessionHttp(server, {
            sessionId: sessionOpts.sessionId, encodedRemoteSessionId, prompt, attachments, turn: running.promptedWith,
          });
        } catch (err) {
          running.steers.splice(running.steers.lastIndexOf(id), 1);
          throw err;
        }
      },
      setModel: async (model: string, chosen?: DriverChoice) => {
        if (closed) {
          throw new Error(programClosed('OpenCode'));
        }
        activeModel = model;
        if (chosen) choices.set(chosen);
      },
      setOptions: async (chosen: DriverChoice) => {
        choices.set(chosen);
      },
      interrupt: async ({ isForced = false } = {}) => {
        if (turnInFlight && !isForced) {
          activeTurnInterruptFn?.();
          await stopReply();
          return;
        }
        // Without a reply Stop is for what still runs. That ends with the server; the next message opens
        // the conversation again.
        if (!turnInFlight && !closed && (await readWork().catch(() => [])).length === 0) return;
        // A server the user runs goes on when GoodVibes leaves it.
        if (inGiven && !closed) await stopWork(isForced);
        await endServer(isForced);
      },
      rollback: async (_turns: number, firstRemovedUserMessageId?: string) => {
        if (closed || childExitAbort.signal.aborted || turnInFlight) return false;
        const index = rewindPoints.findIndex((point) => point.messageId === firstRemovedUserMessageId);
        const first = rewindPoints[index];
        // The first turn can hold the history before it as text, which must stay.
        if (!first || index === 0) return false;
        const written = new Set(rewindPoints.slice(index).flatMap(({ writtenIds }) => writtenIds ?? []));
        const isKnown = ({ info, parts }: OpenCodeMessage): boolean => written.has(String(info['id']))
          || parts.some((part) => isMarked(part, sessionOpts.sessionId) || isOfCompaction(part) || isHelperReport(part));
        try {
          const earlier = await takeBack(server, { remoteSessionId, messageId: first.nativeId, permission: rules(), isKnown });
          if (!earlier) return false;
          remoteSessionId = earlier.sessionId;
          encodedRemoteSessionId = encodeSafePathSegment(earlier.sessionId, 'sessionId');
          rewindPoints = [...pointsInCopy(rewindPoints.slice(0, index), earlier.messageIds)];
          for (const id of earlier.messageIds.values()) userMessageIds.add(id);
          completedTurns = first.completedBefore;
          const { cwd } = sessionOpts;
          const newest = await readNewestMessageV1({ server, conversationId: remoteSessionId, cwd, signal: sessionAbort.signal }).catch(() => undefined);
          if (newest) known = positionOf(newest.info);
          return true;
        } catch {
          return false;
        }
      },
      stop: async () => {
        if (stopPromise) return stopPromise;
        stopPromise = (async () => {
          closed = true;
          clearTimeout(workTimer);
          sessionAbort.abort();
          ownReplies.close();
          // A server that GoodVibes did not start goes on, so its reply has to be stopped.
          if (!proc) await pendingStop;
          await endServer();
        })();
        return stopPromise;
      },
    };
    return {
      ...session,
      sendTurn: async (prompt, callbacks, signal) => {
        const stopped = AbortSignal.any([signal, sessionAbort.signal]);
        if (inGiven || inStarted) await doneOrAborted(readyServers(callbacks, stopped), stopped);
        await ownReplies.ready(AbortSignal.any([signal, sessionAbort.signal, childExitAbort.signal]));
        if (!ownReplies.hasReply || turnInFlight) return session.sendTurn(prompt, callbacks, signal);
        // The message waits until OpenCode has done what it began by itself, and shows that first.
        const own = await showOwnReply(callbacks, signal);
        if (own.cancelled) return own;
        usedByOwnReply = own.usage;
        const failure = own.failure ? `${own.content ? '\n\n' : ''}(${own.failure.message})` : '';
        const between = own.content || failure ? `${failure}\n\n` : '';
        if (between) {
          try { callbacks.onDelta(between); } catch { /* isolate observer callback error */ }
        }
        const reply = await session.sendTurn(prompt, callbacks, signal);
        return { ...reply, content: `${own.content}${between}${reply.content}` };
      },
    };
  }
}
