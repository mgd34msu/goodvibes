/**
 * A conversation with OpenCode 2. A message sent to its server is only queued there; what becomes of it
 * is told in one stream of events for all sessions. A reply is over with the end of an execution of our
 * session that had the message.
 */
import {
  firstChars,
  ownTurnName,
  programBusy,
  programClosed,
  type ApprovalAnswer,
  type ApprovalQuestion,
  type AttachmentRecord,
  type OwnTurnCause,
  skillCallLabel,
  type ToolOutput,
} from '@goodvibes/contracts';
import {
  backgroundWorkLabel,
  doneOrAborted,
  idsOfTurns,
  isCompactCommand,
  isFullAccessLevel,
  LEFT_RUNNING,
  readTaskList,
  showTaskList,
  SILENCE_LIMIT_MS,
  SteerNotPossibleError,
  SteerNotSentError,
  watchReply,
  withAdded,
  type AddedMessages,
  type AddedTurn,
  type DriverBackgroundWork,
  type DriverChoice,
  type DriverCommand,
  type DriverModelInfo,
  type DriverResumeState,
  type DriverSession,
  type DriverSessionOptions,
  type DriverShellCommand,
  type DriverTurnCallbacks,
  type DriverTurnPoint,
  type DriverTurnResult,
  type DriverTurnUsage,
  type DriverTypedMessage,
  type KnownPosition,
  type OptionValue,
  type SteeredMessage,
} from '@goodvibes/driver-core';
import { readBoundedJsonStrict } from '@goodvibes/sandbox';
import { readAddedV2 } from './external-messages.ts';
import { openCodeCommandOf } from './commands.ts';
import { openOpenCodeEvents, type OpenCodeEvent } from './event-stream.ts';
import { openCodeFormCard } from './form-card.ts';
import type { OpenCodeHelperSessions } from './helper-sessions.ts';
import { leftBy, OpenCodeLeftCalls } from './background-calls.ts';
import { positionOf } from './message-pages.ts';
import { cutReplyError, readAnswer, silentError } from './missed-events.ts';
import { NO_DEFAULT_NOTE, type OpenCodeChoices } from './model-options.ts';
import { isMarked, markOf, typedMessage, writtenInV2 } from './message-ownership.ts';
import { pointsInCopy } from './rewind-copy.ts';
import {
  addOpenCodeStepUsage,
  answerOpenCodeRequest,
  discardBody,
  encodeSafePathSegment,
  OPENCODE_LAST_STOP_MS,
  OPENCODE_STOP_CHECK_MS,
  OPENCODE_STOP_LIMIT_MS,
  openCodeFiles,
  openCodeTurnFailure,
  pause,
  refusalOf,
  reopenDelayMs,
  requestOpenCode,
  sendOpenCodeReply,
  sortOpenCodeModels,
  splitOpenCodeModel,
  contextWindowOf,
  variantOption,
  withAnswerLimit,
  withOpeningLimit,
  type OpenCodePolicy,
  type OpenCodeServer,
} from './session-controls.ts';
import { withoutPlace } from './session-servers.ts';
import { filesGiven, finishedCall, openCodeToolOutput } from './tool-display.ts';
import {
  eventKey,
  eventsOfMessage,
  pieceKey,
  readInbox,
  readNewestMessage,
  readOpenV2Requests,
  readRunningShells,
  readShell,
  readV2MessagesFrom,
  removeShell,
} from './v2-missed-events.ts';

type Fields = Readonly<Record<string, unknown>>;

const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
const MAX_DETAIL_CHARS = 200;
const MAX_ENDED = 32;
/** What GoodVibes tells OpenCode about the session, beside the instructions OpenCode has of its own. */
const INSTRUCTIONS_NAME = 'goodvibes';
/**
 * The messages of a conversation in which the user has written nothing. With a synthetic one OpenCode tells the model
 * something, such as the end of a command, also while GoodVibes is away.
 */
const NEVER_THE_USERS = new Set(['assistant', 'idle', 'system', 'synthetic', 'compaction', 'agent-selected', 'model-switched', 'location-switched']);

const record = (value: unknown): Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};

const words = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

const shown = (value: string): string => firstChars(value, MAX_DETAIL_CHARS);

/** What the user's side does with a report must not end the reply. */
function isolated(report: () => void): void {
  try {
    report();
  } catch {
    // Its own affair.
  }
}

// ---------------------------------------------------------------------------
// What a level allows
// ---------------------------------------------------------------------------

export interface OpenCodeV2Rule {
  readonly action: string;
  readonly resource: string;
  readonly effect: 'allow' | 'ask' | 'deny';
}

const rule = (effect: OpenCodeV2Rule['effect'], action: string, resource = '*'): OpenCodeV2Rule =>
  ({ action, resource, effect });

/**
 * The rules of a session, for OpenCode 2; the last one that matches a request decides, and helpers have
 * them too. Only what the level is about is named, so the user's own rules go on counting for the rest.
 */
export function openCodeV2Rules({ isNonOwner, level, editAllowed, extraFolders }: OpenCodePolicy): readonly OpenCodeV2Rule[] {
  if (isNonOwner) {
    return [
      rule('ask', '*'),
      ...['shell', 'edit', 'webfetch', 'websearch', 'external_directory'].map((action) => rule('deny', action)),
    ];
  }
  if (isFullAccessLevel(level)) return [rule('allow', '*')];
  return [
    rule('ask', 'shell'),
    rule(level === 'off' ? 'deny' : editAllowed ? 'allow' : 'ask', 'edit'),
    rule('ask', 'external_directory'),
    ...extraFolders.map((folder) => rule('allow', 'external_directory', folder)),
  ];
}

// ---------------------------------------------------------------------------
// Requests to the server
// ---------------------------------------------------------------------------

type Method = Parameters<typeof requestOpenCode>[1];

interface RequestDetails {
  readonly body?: unknown;
  readonly signal?: AbortSignal | undefined;
}

/** Sends a request whose answer holds nothing to read. `refused` says what OpenCode did not do. */
async function tell(server: OpenCodeServer, method: Method, path: string, refused: string, details: RequestDetails = {}): Promise<void> {
  const response = await requestOpenCode(server, method, path, details);
  if (!response.ok) throw new Error(`${refused} (${await refusalOf(response)}).`);
  await discardBody(response);
}

/** The `data` of the answer; undefined when the answer is empty. */
async function ask(server: OpenCodeServer, method: Method, path: string, refused: string, details: RequestDetails = {}): Promise<unknown> {
  const response = await requestOpenCode(server, method, path, details);
  if (!response.ok) throw new Error(`${refused} (${await refusalOf(response)}).`);
  if (response.status === 204) {
    await discardBody(response);
    return undefined;
  }
  return record(await readBoundedJsonStrict(response, MAX_ANSWER_BYTES, 'OpenCode'))['data'];
}

const asError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)));

const ID_LETTERS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** An id in the form OpenCode gives its messages: the time, then letters by chance. */
function newMessageId(): string {
  const time = BigInt.asUintN(48, BigInt(Date.now()) * 4096n).toString(16).padStart(12, '0');
  return `msg_${time}${Array.from(crypto.getRandomValues(new Uint8Array(14)), (byte) => ID_LETTERS[byte % ID_LETTERS.length]).join('')}`;
}

const codeOf = (err: unknown): unknown => (err instanceof Error && 'code' in err ? err.code : undefined);
/** Whether the connection broke off after the request went out, so that nobody knows whether it arrived. */
const wasSent = (err: unknown): boolean => ['ECONNRESET', 'ConnectionClosed', 'EPIPE'].includes(String(codeOf(err)));

/** Sends a message again whose answer broke off. Under the id it has, OpenCode takes it once. */
async function untilAnswered(post: () => Promise<unknown>, over: AbortSignal): Promise<unknown> {
  for (let attempt = 1, isUnsure = false; ; attempt += 1) {
    try {
      return await post();
    } catch (err) {
      isUnsure ||= wasSent(err);
      if (!isUnsure || codeOf(err) === undefined || over.aborted) throw err;
    }
    await doneOrAborted(pause(reopenDelayMs(attempt)), over);
  }
}

const sessionPath = (sessionId: string, rest = ''): string =>
  `/api/session/${encodeSafePathSegment(sessionId, 'sessionId')}${rest}`;

/** A model as OpenCode 2 takes it, which has to name the provider. */
function modelReference(model: string | undefined, variant?: string | undefined): Fields | undefined {
  const { providerID, modelID } = splitOpenCodeModel(model ?? '');
  return providerID ? { id: modelID, providerID, ...(variant ? { variant } : {}) } : undefined;
}

export async function createOpenCodeV2Session(
  server: OpenCodeServer,
  { cwd, title, model, isReadOnly, rules }: {
    readonly cwd: string;
    readonly title: string;
    readonly model: string | undefined;
    readonly isReadOnly: boolean;
    readonly rules: readonly OpenCodeV2Rule[];
  },
): Promise<string> {
  const reference = modelReference(model);
  const created = record(await ask(server, 'POST', '/api/session', 'OpenCode did not begin a conversation', {
    body: {
      title,
      location: { directory: cwd },
      permissions: rules,
      ...(isReadOnly ? { agent: 'plan' } : {}),
      ...(reference ? { model: reference } : {}),
    },
  }));
  const id = words(created['id']);
  if (!id) throw new Error('OpenCode began a conversation, but did not say its id.');
  return id;
}

export function setOpenCodeV2Agent(server: OpenCodeServer, sessionId: string, agent: 'plan' | 'build'): Promise<void> {
  return tell(server, 'POST', sessionPath(sessionId, '/agent'), 'OpenCode did not change its agent', { body: { agent } });
}

/** The models of every provider the user is signed in to inside OpenCode 2. */
export async function listOpenCodeV2Models(server: OpenCodeServer, directory: string): Promise<readonly DriverModelInfo[]> {
  const where = new URLSearchParams({ 'location[directory]': directory }).toString();
  const [models, providers] = await Promise.all([
    ask(server, 'GET', `/api/model?${where}`, 'OpenCode did not list its models'),
    // Only for the names; without them the models are listed under the providers' ids.
    ask(server, 'GET', `/api/provider?${where}`, 'OpenCode did not list its providers').catch(() => []),
  ]);
  const providerNames = new Map((Array.isArray(providers) ? providers : []).map((entry: unknown) => {
    const { id, name } = record(entry);
    return [words(id), words(name)] as const;
  }));
  return sortOpenCodeModels((Array.isArray(models) ? models : []).flatMap((entry: unknown) => {
    const model = record(entry);
    const id = words(model['id']);
    const providerId = words(model['providerID']);
    if (!id || !providerId || model['enabled'] === false) return [];
    const providerName = providerNames.get(providerId);
    return [{
      id: `${providerId}/${id}`,
      displayName: words(model['name']) ?? id,
      providerId,
      ...(providerName ? { providerName } : {}),
      ...contextWindowOf(model),
      options: variantOption((Array.isArray(model['variants']) ? model['variants'] : [])
        .flatMap((variant: unknown) => words(record(variant)['id']) ?? [])),
    }];
  }));
}

/** The model OpenCode takes by itself when a conversation has none. */
export async function openCodeV2DefaultModel(server: OpenCodeServer, directory: string): Promise<string | undefined> {
  const where = new URLSearchParams({ 'location[directory]': directory }).toString();
  const model = record(await ask(server, 'GET', `/api/model/default?${where}`, 'OpenCode did not say which model it takes'));
  const id = words(model['id']);
  const providerId = words(model['providerID']);
  return id && providerId ? `${providerId}/${id}` : undefined;
}

// ---------------------------------------------------------------------------
// The conversation
// ---------------------------------------------------------------------------

export interface OpenCodeV2SessionInput {
  readonly server: OpenCodeServer;
  /** The user runs the server, so OpenCode's own app is at it as well. */
  readonly isShared: boolean;
  /** Where OpenCode keeps its conversations and what its commands write, unless the user runs the server. */
  readonly storeFolder?: string | undefined;
  readonly sessionOpts: DriverSessionOptions;
  readonly remoteSessionId: string;
  /** The conversation is an earlier one that the server still had. */
  readonly reopened: boolean;
  readonly choices: OpenCodeChoices;
  readonly commands: () => readonly DriverCommand[] | undefined;
  readonly loadCommands: () => Promise<readonly DriverCommand[]>;
  readonly hasServerExited: () => boolean;
  /** Aborted when it has exited and what it said last has been read. */
  readonly serverExited: AbortSignal;
  /** Throws, with what the server last printed, when it ended by itself. */
  readonly assertServerAlive: () => void;
  /** Ends the server and resolves when it is gone; `isForced` gives it no time to end by itself. */
  readonly stopServer: (isForced?: boolean) => Promise<void>;
  /** The conversation goes on in a copy, which gets the rules this one has. */
  readonly moveTo: (remoteSessionId: string) => Promise<void>;
  /** What has to be so before OpenCode gets a message. */
  readonly beforeTurn: (callbacks: DriverTurnCallbacks, over: AbortSignal) => Promise<void>;
  /** A reply is over, with all OpenCode does for it: ends the calls to MCP servers whose results it has not asked for. */
  readonly stopCalls: () => void;
  readonly systemAppend: string;
  /** The conversation before this session, as text for the first message. */
  readonly handoffPrefix: string;
  /** An earlier conversation could not be reopened. */
  readonly startedAnew: boolean;
  readonly helpers: OpenCodeHelperSessions;
  readonly askUser: (
    requestId: string,
    questions: readonly ApprovalQuestion[],
    askingSessionId: string | undefined,
    callbacks: DriverTurnCallbacks,
    turnSignal: AbortSignal,
    reason?: string,
  ) => Promise<readonly ApprovalAnswer[] | 'declined' | 'closed' | undefined>;
  /** The requests the user has a card for. */
  readonly openCards: () => readonly string[];
  /** Closes the card of a request that was answered somewhere else. */
  readonly closeCard: (requestId: string) => void;
  /** Judges and answers a permission request in the form OpenCode 1 has for it. */
  readonly answerPermission: (
    properties: Fields,
    callbacks: DriverTurnCallbacks,
    signal: AbortSignal,
    abandon: (error: Error) => void,
  ) => Promise<void>;
}

export function openCodeV2Session(input: OpenCodeV2SessionInput): DriverSession {
  return new OpenCodeV2Conversation(input);
}

type WorkKind = 'shell' | 'subagent';

/** How a turn ends: with its reply, stopped by the user, or with an error. */
type TurnEnd = 'done' | 'cancelled' | Error;

type Deferred<T> = ReturnType<typeof Promise.withResolvers<T>>;

interface Turn {
  readonly callbacks: DriverTurnCallbacks;
  readonly completedBefore: number;
  readonly result: Deferred<DriverTurnResult>;
  /** Aborted when the turn ends or is being stopped: its cards close and its preparations give up. */
  readonly over: AbortController;
  /** True once OpenCode has the message, false when the turn ended before. */
  readonly taken: Deferred<boolean>;
  /** The request with the message. A turn without one yet has nothing in OpenCode that could be stopped. */
  sending?: Promise<void>;
  /** The conversation before this session, as the prompt of this turn carried it. */
  earlier?: string;
  /** The id the message was sent with. A command is sent without one, and `messageId` is the first message that came then. */
  sentId?: string;
  isCommand?: boolean;
  /** What OpenCode calls the message; a rewind goes back to it. */
  messageId?: string;
  /** Messages in it without a mark: that of the command, and those the user sent in OpenCode. */
  readonly unmarked: Set<string>;
  /** Of those, the ones the conversation in GoodVibes has as messages of the user. */
  readonly shown: Set<string>;
  /** What OpenCode reported in it. */
  readonly reports: Set<string>;
  /** Messages it took and has not put before the model yet, and those it has. */
  readonly queued: Set<string>;
  readonly delivered: Set<string>;
  /** What was sent into it and is not before the model yet, by OpenCode's id: the id it has in GoodVibes. */
  readonly steered: Map<string, string>;
  readonly steers: Set<Promise<void>>;
  /** From here on, what happens in the session belongs to this turn. */
  hasBegun: boolean;
  /** The user added a message that is not to wait for a running command. */
  isHurried: boolean;
  readonly calls: Map<string, { readonly name: string; readonly startedAt: number; input: Fields }>;
  /** What OpenCode had begun by itself and this turn shows as well; a rewind takes that away with it. */
  ownItem?: string | undefined;
  /** How much of each piece of text and thinking has come. */
  readonly streamed: Map<string, number>;
  /** The piece of text that `content` ends with. */
  lastText?: string;
  content: string;
  usage?: DriverTurnUsage;
  stopping?: Promise<void>;
  /** OpenCode has said that the reply came to its end, though it was to be stopped. */
  isComplete?: boolean;
  endWatch?: () => void;
}

/**
 * What OpenCode has done by itself since the last turn: it answers the reports of its helpers and commands, and what
 * the user writes in its own app.
 */
interface OwnReply {
  readonly kept: OpenCodeEvent[];
  readonly causes: OwnTurnCause[];
  readonly typed: DriverTypedMessage[];
  /** How many turns a rewind could go back to when it began. */
  readonly pointsBefore: number;
  /** The first message it answers, and which of them are reports. */
  firstItem: string | undefined;
  readonly reports: string[];
  isAsked: boolean;
  /** How it has ended; `undefined` while it goes on. */
  end: TurnEnd | undefined;
}

class OpenCodeV2Conversation implements DriverSession {
  readonly driverId = 'opencode' as const;
  readonly sessionId: string;
  readonly commands: () => readonly DriverCommand[] | undefined;

  private readonly server: OpenCodeServer;
  private ownId: string;
  private rewindPoints: ReadonlyArray<DriverTurnPoint & { readonly completedBefore: number }>;
  /** Ends the stream of events. */
  private readonly closing = new AbortController();
  /** Ends the one that is open now; it is then opened again. */
  private stream: AbortController | undefined;
  private isClosed = false;
  private isFollowing = false;
  private hasFollowed = false;
  /** Ends the attempts to open the stream again. */
  private reopening: AbortController | undefined;
  private reopenings = 0;
  /** The stream once began while OpenCode could be at work already. */
  private hasPaused = false;
  /** The newest message something was told of, where reading goes on after a pause; undefined when there was none. */
  private newest: string | undefined;
  /** What was told of that message, and what was read after the last pause and can still come in the stream. */
  private readonly told = new Set<string>();
  private readonly read = new Set<string>();
  /** Pieces of text whose beginning came in the stream that is open now; what is missing of the others is not known. */
  private readonly begunPieces = new Set<string>();
  private turn: Turn | undefined;
  private completedTurns = 0;
  private handoffPrefix: string;
  private startedAnew: boolean;
  private hasGivenInstructions = false;
  private model: string | undefined;
  /** The model and level the session was last given, as `useModel` compares them. */
  private modelInSession: string | undefined;
  /** GoodVibes has set a model in the session. OpenCode cannot take one away, only put another in its place. */
  private hadModel: boolean;
  private isDefaultMissed = false;

  /** Whether an execution of our session is running, and how many have begun. */
  private isAtWork = false;
  private executions = 0;
  /** Helpers at work and running commands: every one that began and has not ended, and those known to be ours. */
  private readonly begun = new Map<string, WorkKind>();
  /** Every command the server runs, by the turn it began in. */
  private readonly shells = new Map<string, Omit<DriverShellCommand, 'isDone'> & { readonly isOurs: Promise<boolean>; readonly turn: Turn | undefined }>();
  private readonly work = new Map<string, DriverBackgroundWork & { readonly name: string | undefined }>();
  /** The requests OpenCode is known to have made. */
  private readonly asked = new Set<string>();
  /** What helpers asked while no turn ran; the next turn asks the user. */
  private readonly unasked = new Map<string, (turn: Turn) => Promise<void>>();
  /** What has ended and OpenCode has not read of yet, and the reports it has not come to. */
  private ended: Array<{ readonly id: string; readonly cause: OwnTurnCause }> = [];
  private readonly reports = new Map<string, OwnTurnCause>();
  /** What the user has written in OpenCode, until OpenCode puts it before the model. */
  private readonly typed = new Map<string, DriverTypedMessage>();
  /** The calls that started helpers, by the helpers' sessions. */
  private readonly helperCalls = new Map<string, string>();
  /** The calls whose rows wait for the end of what they began. */
  private readonly left: OpenCodeLeftCalls;
  private ownReply: OwnReply | undefined;
  /** The user wants to see nothing of what OpenCode does now. */
  private isSkipping = false;
  /** How far GoodVibes has the conversation; what came after that it has only in part. */
  private known: KnownPosition | undefined;
  /** The messages this server has told of, and whether those are all of GoodVibes' own since `known`. */
  private readonly heard = new Set<string>();
  private knowsReplies: boolean;

  constructor(private readonly input: OpenCodeV2SessionInput) {
    const { sessionOpts, reopened } = input;
    this.server = input.server;
    this.ownId = input.remoteSessionId;
    this.sessionId = sessionOpts.sessionId;
    this.commands = input.commands;
    this.handoffPrefix = input.handoffPrefix;
    this.startedAnew = input.startedAnew;
    this.model = sessionOpts.model;
    this.modelInSession = reopened ? undefined : JSON.stringify(modelReference(sessionOpts.model));
    this.hadModel = sessionOpts.model !== undefined || (reopened && sessionOpts.resumeHasModel === true);
    this.rewindPoints = reopened ? (sessionOpts.resumeTurns ?? []).map((turn) => ({ ...turn, completedBefore: 0 })) : [];
    this.known = reopened ? sessionOpts.resumeKnown : { at: 0 };
    this.knowsReplies = !reopened;
    this.left = new OpenCodeLeftCalls({
      server: input.server,
      generation: 'v2',
      cwd: sessionOpts.cwd,
      storeFolder: input.storeFolder,
      signal: AbortSignal.any([input.serverExited, this.closing.signal]),
      isEnding: () => this.isClosed,
      tell: (result) => { isolated(() => { sessionOpts.onLateResult?.(result); }); },
      onUnread: () => { this.stream?.abort(); },
    }, sessionOpts.resumeOpenCalls ?? []);
    // What an earlier server of GoodVibes ran ended with it. One the user runs is asked with the first message.
    if (!input.isShared) this.left.lookForEnds(() => false);
    input.serverExited.addEventListener('abort', () => { this.onServerExit(); }, { once: true });
  }

  isAlive(): boolean {
    return !this.isClosed && !this.input.hasServerExited();
  }

  resumeState(): DriverResumeState {
    return { sessionId: this.ownId, turns: this.rewindPoints, hasModel: this.hadModel, known: this.known, openCalls: this.left.openCalls() };
  }

  async readAdded(signal: AbortSignal): Promise<AddedMessages | undefined> {
    const { known } = this;
    if (this.input.isShared && this.hasFollowed) {
      // It tells of it itself, as long as somebody listens.
      const isUnheard = this.hasMoreToTell && !this.isFollowing;
      if (this.isAlive() && !this.turn && (isUnheard || !this.left.isEmpty)) await this.askForEnds(signal);
      return undefined;
    }
    if (!known || !this.isAlive() || this.turn || this.ownReply || this.isAtWork) return undefined;
    const ofTurns = idsOfTurns(this.rewindPoints);
    const { newest, ...added } = await readAddedV2({
      server: this.server,
      conversationId: this.ownId,
      sessionId: this.sessionId,
      cwd: this.input.sessionOpts.cwd,
      known,
      isKnown: (id) => this.heard.has(id) || ofTurns.has(id),
      knowsReplies: this.knowsReplies,
      signal: AbortSignal.any([signal, this.input.serverExited, this.closing.signal]),
    });
    if (newest && !this.turn && !this.isAtWork) this.goOnFrom(newest);
    return added;
  }

  noteAdded(turns: readonly AddedTurn[], position: KnownPosition): void {
    this.rewindPoints = withAdded(this.rewindPoints, turns, (turn, next) => ({ ...turn, completedBefore: next?.completedBefore ?? this.completedTurns }));
    this.known = position;
    this.knowsReplies = true;
  }

  // --- A turn ------------------------------------------------------------------------------------

  async sendTurn(prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> {
    this.assertOpen();
    if (this.turn) throw new Error(programBusy('OpenCode'));
    if (signal.aborted) return { content: '', cancelled: true };
    const { maxTurns } = this.input.sessionOpts;
    if (maxTurns !== undefined && maxTurns > 0 && this.completedTurns >= maxTurns) {
      throw new Error(`OpenCode session reached maxTurns limit (${maxTurns})`);
    }
    return this.runTurn(callbacks, signal, (turn) => this.begin(turn, prompt));
  }

  async showOwnTurn(callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> {
    if (this.turn) throw new Error(programBusy('OpenCode'));
    const own = this.ownReply;
    if (!own || signal.aborted) return { content: '', cancelled: signal.aborted };
    return this.runTurn(callbacks, signal, async (turn) => {
      turn.sending = Promise.resolve();
      turn.taken.resolve(true);
      isolated(() => { callbacks.onPromptSent?.(); });
      this.showKept(turn, own);
      this.askUnasked(turn);
      if (own.end !== undefined) this.settle(turn, own.end);
    });
  }

  private async runTurn(
    callbacks: DriverTurnCallbacks,
    signal: AbortSignal,
    begin: (turn: Turn) => Promise<void>,
  ): Promise<DriverTurnResult> {
    const turn: Turn = {
      callbacks,
      completedBefore: this.completedTurns,
      result: Promise.withResolvers(),
      over: new AbortController(),
      taken: Promise.withResolvers(),
      queued: new Set(),
      delivered: new Set(),
      unmarked: new Set(),
      shown: new Set(),
      reports: new Set(),
      steered: new Map(),
      steers: new Set(),
      hasBegun: false,
      isHurried: false,
      calls: new Map(),
      streamed: new Map(),
      content: '',
    };
    this.turn = turn;
    let isReadAgain = false;
    turn.endWatch = watchReply({
      isAtWork: (asking) => this.hasReplyAtWork(asking),
      hasBegun: () => turn.hasBegun && turn.messageId !== undefined,
      onDone: () => {
        if (!isReadAgain) {
          // The stream can be dead without having ended. What it did not tell is read when it is opened again.
          isReadAgain = true;
          this.stream?.abort();
          return;
        }
        // OpenCode is done, and what it wrote at the end cannot be read.
        const end = this.isAtWork ? cutReplyError() : 'done';
        this.isAtWork = false;
        void this.onExecutionEnd(turn, end).catch((err: unknown) => this.endReply(turn, asError(err)));
      },
      onSilent: () => { void this.endReply(turn, silentError()); },
    });
    const onStop = (): void => { void this.endReply(turn, 'cancelled'); };
    signal.addEventListener('abort', onStop, { once: true });
    begin(turn).catch((err: unknown) => this.endReply(turn, asError(err)));
    try {
      return await turn.result.promise;
    } finally {
      signal.removeEventListener('abort', onStop);
    }
  }

  /** From here on, what OpenCode does by itself is part of this turn. */
  private showKept(turn: Turn, own: OwnReply): void {
    this.ownReply = undefined;
    turn.hasBegun = true;
    // Shown after a later message, going back to it would take that message away in OpenCode as well.
    if (own.pointsBefore === this.rewindPoints.length) turn.ownItem = own.firstItem;
    for (const id of own.reports) turn.reports.add(id);
    for (const message of own.typed) this.showTyped(turn, message);
    for (const { type, data } of own.kept) this.onReplyEvent(turn, type, data);
  }

  private showTyped(turn: Turn, message: DriverTypedMessage): void {
    turn.shown.add(message.id);
    isolated(() => { turn.callbacks.onTyped?.(message); });
  }

  private askUnasked(turn: Turn): void {
    for (const [id, answer] of this.unasked) {
      this.unasked.delete(id);
      void answer(turn);
    }
  }

  private async begin(turn: Turn, prompt: string): Promise<void> {
    const { callbacks, over } = turn;
    await this.follow(over.signal);
    const { model, variant, refused, isDefaultUnknown } = await this.input.choices.of(this.model, { hadModel: this.hadModel });
    await this.useModel(model, variant, over.signal);
    if (refused.length > 0) isolated(() => { callbacks.onOptionsRefused?.(refused); });
    if (isDefaultUnknown && !this.isDefaultMissed) isolated(() => { callbacks.onNote?.(NO_DEFAULT_NOTE); });
    this.isDefaultMissed = isDefaultUnknown;
    await this.giveInstructions(over.signal);
    await doneOrAborted(this.input.beforeTurn(callbacks, over.signal), over.signal);
    const isCompaction = isCompactCommand(prompt);
    const command = isCompaction ? undefined : await openCodeCommandOf(prompt, this.input.loadCommands);
    if (over.signal.aborted) return;
    if (this.startedAnew) {
      this.startedAnew = false;
      isolated(() => { callbacks.onStartedAnew?.(); });
    }
    // The message begins a reply of its own, unless OpenCode or a helper is still at work for the one before.
    if (!this.isAtWork && ![...this.work.values()].some(({ kind }) => kind === 'subagent')) this.input.stopCalls();
    // OpenCode can be at work on what a finished command or helper gave back. It takes the message into that.
    turn.hasBegun = !this.isAtWork;
    if (this.isAtWork && this.ownReply) this.showKept(turn, this.ownReply);
    turn.sending = isCompaction
      ? this.send(turn, '/compact', {}, this.input.serverExited)
      : command
        ? this.sendCommand(turn, command)
        : this.sendPrompt(turn, prompt);
    isolated(() => { callbacks.onPromptSent?.(); });
    this.askUnasked(turn);
    await turn.sending;
  }

  private async sendPrompt(turn: Turn, prompt: string): Promise<void> {
    turn.earlier = this.handoffPrefix;
    this.handoffPrefix = '';
    turn.sentId = newMessageId();
    await this.send(
      turn,
      '/prompt',
      {
        id: turn.sentId,
        text: `${turn.earlier}${prompt}`,
        files: promptFiles(turn.callbacks.attachments),
        metadata: markOf(this.sessionId),
      },
      // Not given up when the turn is stopped: only its answer tells whether there is a reply to stop.
      this.input.serverExited,
    );
  }

  /** A command goes alone: the earlier conversation stays due for the message after it. */
  private async sendCommand(turn: Turn, { name, rest }: { readonly name: string; readonly rest: string }): Promise<void> {
    turn.isCommand = true;
    await this.send(turn, '/command', { name, text: rest, files: promptFiles(turn.callbacks.attachments) }, turn.over.signal);
    // Not every command asks the model. One that did not has done its work by now, and no execution follows.
    if (turn.messageId || await this.isActive(turn.over.signal)) return;
    if (!turn.messageId && !this.isAtWork) this.settle(turn, 'done');
  }

  private async send(turn: Turn, path: string, body: Fields, signal: AbortSignal): Promise<void> {
    const post = (): Promise<unknown> => ask(this.server, 'POST', sessionPath(this.ownId, path), 'OpenCode did not take the message', { body, signal });
    try {
      const taken = record(await (body['id'] === undefined ? post() : untilAnswered(post, turn.over.signal)));
      const id = words(taken['id']);
      if (id) this.noteTaken(turn, id);
      turn.taken.resolve(true);
    } catch (err) {
      // The answer broke off, but its events said already that OpenCode has the message.
      if (turn.messageId && wasSent(err)) return;
      const isGivenUp = signal.aborted && !this.input.serverExited.aborted;
      if (!turn.messageId && !isGivenUp) this.noteRefused(turn);
      throw err;
    }
  }

  /** OpenCode does not have the message, so what went with it is due again. */
  private noteRefused(turn: Turn): void {
    if (turn.earlier) this.handoffPrefix = turn.earlier;
    isolated(() => { turn.callbacks.onPromptRefused?.(); });
  }

  private noteTaken(turn: Turn, id: string): void {
    turn.messageId ??= id;
    if (!turn.delivered.has(id)) turn.queued.add(id);
    turn.taken.resolve(true);
  }

  /** OpenCode has got a message: that of this turn, one added to it, or one the user sent in OpenCode. */
  private noteMessage(turn: Turn, id: string, item: Fields): void {
    if (item['type'] === 'user' && !this.hasMark(item)) turn.unmarked.add(id);
    if (!turn.messageId && (turn.sentId ?? id) === id) this.noteTaken(turn, id);
  }

  private hasMark(item: Fields): boolean {
    return isMarked(item, this.sessionId) || isMarked(record(item['payload']), this.sessionId);
  }

  private async useModel(name: string | undefined, variant: string | undefined, signal: AbortSignal): Promise<void> {
    const model = modelReference(name, variant);
    const wanted = JSON.stringify(model);
    if (!model || wanted === this.modelInSession) return;
    await tell(this.server, 'POST', sessionPath(this.ownId, '/model'), 'OpenCode did not change its model', { body: { model }, signal });
    this.modelInSession = wanted;
    this.hadModel = true;
  }

  private async giveInstructions(signal: AbortSignal): Promise<void> {
    if (this.hasGivenInstructions) return;
    // The route is marked experimental. A server without it still answers, only without knowing these.
    const response = await requestOpenCode(
      this.server,
      'PUT',
      `/api/experimental/session/${encodeSafePathSegment(this.ownId, 'sessionId')}/instructions/entries/${INSTRUCTIONS_NAME}`,
      { body: { value: this.input.systemAppend }, signal },
    );
    await discardBody(response);
    this.hasGivenInstructions = response.ok;
  }

  /**
   * An execution of our session has ended, and with it the turn, unless a message is still waiting: one
   * that came while the execution was ending is for the next, which begins when this one is settled.
   */
  private async onExecutionEnd(turn: Turn, end: TurnEnd): Promise<void> {
    const { executions } = this;
    await Promise.allSettled([turn.sending]);
    for (let quietChecks = 0; quietChecks < 2;) {
      while (turn.steers.size > 0) await Promise.allSettled([...turn.steers]);
      if (this.turn !== turn || turn.stopping || this.isAtWork || this.executions !== executions) return;
      if (turn.queued.size === 0) break;
      quietChecks = await this.isActive(turn.over.signal) ? 0 : quietChecks + 1;
      await pause(OPENCODE_STOP_CHECK_MS);
    }
    if (this.turn !== turn || turn.stopping || this.isAtWork) return;
    // Nothing takes a message that still waits now, and the next message is not to bring it along.
    const isUnread = turn.messageId !== undefined && turn.queued.has(turn.messageId);
    if (isUnread) await this.takeBack(turn, turn.over.signal);
    if (turn.stopping || this.isAtWork) return;
    this.settle(turn, isUnread && end === 'done' ? new Error('OpenCode did not begin to answer.') : end);
  }

  private settle(turn: Turn, end: TurnEnd): void {
    if (this.turn !== turn) return;
    this.turn = undefined;
    turn.endWatch?.();
    turn.over.abort();
    turn.taken.resolve(false);
    this.input.helpers.clear();
    const { userMessageId } = turn.callbacks;
    const nativeId = turn.ownItem ?? turn.messageId;
    // Going back to a command sent ahead of the earlier conversation would lose that conversation.
    if (userMessageId && nativeId && !this.handoffPrefix) {
      // With one message more, nobody can tell which is that of the command.
      const writtenIds = [...turn.reports, ...turn.shown, ...(turn.isCommand && turn.unmarked.size === 1 ? turn.unmarked : [])];
      this.rewindPoints = [...this.rewindPoints, { messageId: userMessageId, nativeId, writtenIds, completedBefore: turn.completedBefore }];
    }
    if (end === 'done') this.completedTurns += 1;
    if (end instanceof Error) turn.result.reject(end);
    else {
      turn.result.resolve({
        content: turn.content, cancelled: end === 'cancelled',
        ...(end === 'cancelled' && turn.isComplete ? { isComplete: true } : {}), ...(turn.usage ? { usage: turn.usage } : {}),
      });
    }
    if (this.backgroundWork().length > 0) this.onWorkChanged();
    if (!this.hasBackgroundWork()) this.input.stopCalls();
  }

  // --- Stop --------------------------------------------------------------------------------------

  async interrupt({ isForced = false }: { readonly isForced?: boolean | undefined } = {}): Promise<void> {
    const { turn } = this;
    if (turn && !isForced) return this.endReply(turn, 'cancelled');
    // Without a reply Stop is for what still runs. That ends with the server; the next message opens
    // the conversation again.
    if (!turn && !this.isClosed && !this.hasBackgroundWork()) return;
    if (this.input.isShared && !this.isClosed) await this.stopWork(isForced ? OPENCODE_LAST_STOP_MS : OPENCODE_STOP_LIMIT_MS);
    await this.endServer(isForced);
    if (turn) this.settle(turn, 'cancelled');
  }

  /** A server the user runs goes on when GoodVibes leaves it, so all this conversation still does there is ended before. */
  private async stopWork(limitMs: number): Promise<void> {
    const signal = AbortSignal.any([AbortSignal.timeout(limitMs), this.closing.signal]);
    const stopSession = (id: string): Promise<void> => tell(this.server, 'POST', sessionPath(id, '/interrupt'), 'OpenCode did not stop', { signal });
    await Promise.allSettled([...this.work.values()].map(({ id, kind }) => this.left.stop(
      id,
      () => (kind === 'shell' ? removeShell(this.server, this.input.sessionOpts.cwd, id, signal) : stopSession(id)),
    )));
    // OpenCode would answer the report of each.
    await stopSession(this.ownId).catch(() => {});
  }

  /** Stops the reply of a turn, which settles as `end` when OpenCode has ended it or is gone itself. */
  private endReply(turn: Turn, end: TurnEnd): Promise<void> {
    if (this.turn !== turn) return Promise.resolve();
    turn.stopping ??= this.stopReply(turn, end);
    return turn.stopping;
  }

  private async stopReply(turn: Turn, end: TurnEnd): Promise<void> {
    turn.over.abort();
    if (end === 'cancelled') this.input.stopCalls();
    if (turn.sending) {
      const limit = AbortSignal.any([AbortSignal.timeout(OPENCODE_STOP_LIMIT_MS), this.input.serverExited]);
      await this.stopExecution(turn, turn.sending, limit).catch(() => this.endServer(false));
    }
    this.settle(turn, end);
  }

  private async stopExecution(turn: Turn, sending: Promise<void>, limit: AbortSignal): Promise<void> {
    await doneOrAborted(Promise.allSettled([sending, ...turn.steers]), limit);
    // A command that was given up can still put its message to the model, so one look is not enough.
    const enough = turn.messageId ? 1 : 2;
    for (let quietChecks = 0; ;) {
      await tell(this.server, 'POST', sessionPath(this.ownId, '/interrupt'), 'OpenCode did not stop', { signal: limit });
      await this.takeBack(turn, limit);
      quietChecks = await this.isActive(limit) ? 0 : quietChecks + 1;
      if (quietChecks >= enough) break;
      await doneOrAborted(pause(OPENCODE_STOP_CHECK_MS), limit);
    }
    // Its last events, with what the reply used, can come after that answer.
    for (let checks = 0; this.isAtWork && checks < 10; checks += 1) await doneOrAborted(pause(50), limit);
  }

  /** Messages the stopped reply had not come to would otherwise be answered with the next one. */
  private async takeBack(turn: Turn, signal: AbortSignal): Promise<void> {
    for (const id of turn.queued) {
      turn.queued.delete(id);
      // What the user wrote in OpenCode stays there, and comes with the next message.
      if (this.typed.has(id)) {
        if (id === turn.messageId) delete turn.messageId;
        continue;
      }
      const path = sessionPath(this.ownId, `/inbox/${encodeSafePathSegment(id, 'messageId')}`);
      const response = await requestOpenCode(this.server, 'DELETE', path, { signal });
      await discardBody(response);
      if (!response.ok || id !== turn.messageId) continue;
      delete turn.messageId;
      if (turn.earlier !== undefined) this.noteRefused(turn);
    }
  }

  async stop(): Promise<void> {
    // A server that GoodVibes did not start goes on after this.
    if (this.turn?.sending && this.isAlive()) {
      await tell(this.server, 'POST', sessionPath(this.ownId, '/interrupt'), 'OpenCode did not stop', { signal: AbortSignal.timeout(OPENCODE_LAST_STOP_MS) })
        .catch(() => {});
    }
    await this.endServer(false);
    if (this.turn) this.settle(this.turn, 'cancelled');
  }

  private async endServer(isForced: boolean): Promise<void> {
    this.isClosed = true;
    await this.input.stopServer(isForced);
    this.closing.abort();
    if (!this.input.isShared) await this.left.endAll();
  }

  private onServerExit(): void {
    this.forgetWork();
    // One the user runs goes on with them after GoodVibes has left it.
    if (!this.input.isShared) void this.left.endAll();
    let reason = new Error('OpenCode ended while it was replying.');
    try {
      this.input.assertServerAlive();
    } catch (err) {
      if (err instanceof Error) reason = err;
    }
    if (this.ownReply) this.ownReply.end ??= reason;
    if (!this.turn || this.turn.stopping || this.isClosed) return;
    this.settle(this.turn, reason);
  }

  private assertOpen(): void {
    this.input.assertServerAlive();
    if (!this.isAlive()) throw new Error(programClosed('OpenCode'));
  }

  // --- Between and beside messages ---------------------------------------------------------------

  async steer(
    prompt: string,
    attachments?: readonly AttachmentRecord[],
    isTyped = false,
    _options?: readonly OptionValue[],
    message?: SteeredMessage,
  ): Promise<void> {
    this.assertOpen();
    const text = prompt.trim();
    if (!text) throw new Error('Write something before you send it.');
    const { turn } = this;
    const idle = `Cannot steer OpenCode session "${this.sessionId}": no active turn in flight`;
    if (!turn || turn.stopping) throw new SteerNotPossibleError(idle);
    // Before the message it adds to it would be read as the message itself.
    if (!(await turn.taken.promise) || turn.stopping) throw new SteerNotSentError();
    if (this.turn !== turn) throw new SteerNotPossibleError(idle);
    const sent = this.sendSteer(turn, text, attachments, message?.messageId ?? '');
    turn.steers.add(sent);
    try {
      await sent;
    } finally {
      turn.steers.delete(sent);
    }
    if (!isTyped) return;
    turn.isHurried = true;
    await this.releaseCommand();
  }

  private async sendSteer(turn: Turn, text: string, attachments: readonly AttachmentRecord[] | undefined, messageId: string): Promise<void> {
    const body = { id: newMessageId(), text, files: promptFiles(attachments), metadata: markOf(this.sessionId), delivery: 'steer' };
    turn.steered.set(body.id, messageId);
    const taken = record(await untilAnswered(
      () => ask(this.server, 'POST', sessionPath(this.ownId, '/prompt'), 'OpenCode did not take the message', { body }),
      turn.over.signal,
    ));
    const id = words(taken['id']);
    if (id && !turn.delivered.has(id)) turn.queued.add(id);
  }

  /** OpenCode reads a new message when its step is over, and a step waits for its commands. */
  private async releaseCommand(): Promise<void> {
    await tell(this.server, 'POST', sessionPath(this.ownId, '/background'), 'OpenCode went on waiting for its command').catch(() => {});
  }

  async setModel(model: string, chosen?: DriverChoice): Promise<void> {
    this.assertOpen();
    this.model = model;
    if (chosen) this.input.choices.set(chosen);
  }

  async setOptions(chosen: DriverChoice): Promise<void> {
    this.assertOpen();
    this.input.choices.set(chosen);
  }

  async rollback(_turns: number, firstRemovedUserMessageId?: string): Promise<boolean> {
    if (!this.isAlive() || this.turn) return false;
    const index = this.rewindPoints.findIndex(({ messageId }) => messageId === firstRemovedUserMessageId);
    const first = this.rewindPoints[index];
    // The first turn can hold the history before it as text, which must stay.
    if (!first || index === 0) return false;
    const written = new Set(this.rewindPoints.slice(index).flatMap(({ writtenIds }) => writtenIds ?? []));
    try {
      const messageIds = await this.isTakenOut(first.nativeId, written) ? undefined : await this.moveToCopy(first.nativeId);
      const kept = this.rewindPoints.slice(0, index);
      this.rewindPoints = messageIds ? pointsInCopy(kept, messageIds) : kept;
    } catch {
      return false;
    }
    this.completedTurns = first.completedBefore;
    const newest = await readNewestMessage(this.server, this.ownId, this.input.serverExited).catch(() => undefined);
    if (newest) {
      this.goOnFrom(newest);
      this.known = positionOf(newest);
    }
    return true;
  }

  /** Takes a message and all after it out of the conversation, unless the user has written something there in OpenCode. */
  private async isTakenOut(messageId: string, written: ReadonlySet<string>): Promise<boolean> {
    const { serverExited } = this.input;
    const going = await readV2MessagesFrom(this.server, this.ownId, messageId, serverExited);
    const isKnown = (message: Fields): boolean => NEVER_THE_USERS.has(String(message['type']))
      || isMarked(message, this.sessionId) || written.has(String(message['id']));
    if (going.length === 0 || !going.every(isKnown)) return false;
    const refused = 'OpenCode did not go back';
    try {
      // Refused while OpenCode answers. Without `files: false` it would also undo what was changed in the folder.
      await tell(this.server, 'POST', sessionPath(this.ownId, '/revert/stage'), refused, { body: { messageID: messageId, files: false } });
      // What the user sends from here on is not taken away with it.
      const newest = await readNewestMessage(this.server, this.ownId, serverExited);
      if (newest?.['id'] === going.at(-1)?.['id']) {
        await tell(this.server, 'POST', sessionPath(this.ownId, '/revert/commit'), refused);
        return true;
      }
    } catch {
      // It can still be copied.
    }
    await tell(this.server, 'DELETE', sessionPath(this.ownId, '/revert'), refused).catch(() => {});
    return false;
  }

  /** Goes on in a copy that ends before a message; the conversation itself stays as it is. Gives the ids of the copies. */
  private async moveToCopy(messageId: string): Promise<ReadonlyMap<string, string>> {
    const { serverExited } = this.input;
    const refused = 'OpenCode did not copy the conversation';
    const own = await readV2MessagesFrom(this.server, this.ownId, undefined, serverExited);
    const kept = own.slice(0, Math.max(0, own.findIndex(({ id }) => id === messageId)));
    const copyId = words(record(await ask(this.server, 'POST', sessionPath(this.ownId, '/fork'), refused, { body: { before: messageId } }))['id']);
    const copied = copyId ? await readV2MessagesFrom(this.server, copyId, undefined, serverExited) : [];
    if (!copyId || kept.length === 0 || copied.length !== kept.length || copied.some(({ type }, at) => type !== kept[at]?.['type'])) {
      throw new Error(`${refused}.`);
    }
    await this.input.moveTo(copyId);
    this.ownId = copyId;
    this.modelInSession = undefined;
    this.hasGivenInstructions = false;
    // What OpenCode does now, it does in the conversation that is left.
    this.isAtWork = false;
    this.isSkipping = false;
    this.ownReply = undefined;
    return new Map(kept.map(({ id }, at) => [String(id), String(copied[at]?.['id'])]));
  }

  // --- What OpenCode does by itself --------------------------------------------------------------

  /** Takes an event of our session that is not part of a turn. */
  private onEventOutsideTurn(event: OpenCodeEvent): void {
    const { onOwnTurn } = this.input.sessionOpts;
    const { type, data } = event;
    // Without a reply it belongs to one that was stopped before its last events came.
    if (this.isSkipping || !onOwnTurn || (!this.ownReply && type !== 'session.execution.started')) {
      this.countUnshown([event]);
      return;
    }
    if (type === 'session.execution.started') {
      // A second one before the first was shown: both are one reply.
      const pointsBefore = this.rewindPoints.length;
      this.ownReply ??= { kept: [], causes: [], typed: [], reports: [], pointsBefore, firstItem: undefined, isAsked: false, end: undefined };
      this.ownReply.end = undefined;
      return;
    }
    const own = this.ownReply;
    if (!own || type === 'session.inbox.enqueued') return;
    if (type === 'session.inbox.delivered') {
      const id = words(data['inboxID']);
      if (!id) return;
      own.firstItem ??= id;
      const typed = this.typed.get(id);
      if (typed) {
        own.typed.push(typed);
        return;
      }
      own.causes.push(this.reports.get(id) ?? { kind: 'task', result: 'unknown' });
      if (this.reports.delete(id)) own.reports.push(id);
      return;
    }
    if (!isExecutionEnd(type)) {
      own.kept.push(event);
      if (type === 'session.tool.success') this.leaveCall(data, false);
    } else if (own.kept.length > 0 || own.typed.length > 0 || type === 'session.execution.failed') {
      own.end = executionEnd(type, data);
    } else {
      this.ownReply = undefined;
      return;
    }
    if (own.isAsked) return;
    // Only now, when it has been told of everything it begins with.
    own.isAsked = true;
    isolated(() => {
      onOwnTurn({
        now: () => (this.ownReply === own
          ? {
              reason: { isHeld: true, causes: own.causes.length > 0 ? [...own.causes] : [{ kind: 'program', result: 'unknown' }] },
              typed: own.typed.find(({ id }) => id === own.firstItem),
            }
          : undefined),
        onDropped: () => { this.dropOwnReply(own); },
      });
    });
  }

  private dropOwnReply(own: OwnReply): void {
    if (this.ownReply !== own) return;
    this.ownReply = undefined;
    this.left.dropUnshown();
    this.countUnshown(own.kept);
    if (own.end !== undefined) return;
    this.isSkipping = true;
    void tell(this.server, 'POST', sessionPath(this.ownId, '/interrupt'), 'OpenCode did not stop').catch(() => {});
  }

  private countUnshown(events: readonly OpenCodeEvent[]): void {
    let usage: DriverTurnUsage | undefined;
    for (const { type, data } of events) {
      if (type !== 'session.step.ended' && type !== 'session.step.failed') continue;
      usage = addOpenCodeStepUsage(usage, data['tokens'], data['cost']);
    }
    if (usage) isolated(() => { this.input.sessionOpts.onUsageOutsideTurn?.(usage); });
  }

  /** A report of something that has ended; it need not say what, and then it is the last thing that has. */
  private noteReport(id: string, item: Fields): void {
    const said = JSON.stringify(item);
    const named = this.ended.findIndex(({ id: endedId }) => said.includes(endedId));
    const [ended] = this.ended.splice(named, 1);
    const description = words(item['description']) ?? words(record(item['payload'])['description']);
    this.reports.set(id, ended?.cause ?? { kind: 'task', result: 'unknown', ...ownTurnName(description) });
  }

  // --- Work that goes on after a reply -----------------------------------------------------------

  hasBackgroundWork(): boolean {
    return this.ownReply !== undefined || this.backgroundWork().length > 0;
  }

  backgroundWork(): readonly DriverBackgroundWork[] {
    const work = [...this.work.values()].map(({ id, kind, label, name }): DriverBackgroundWork => (
      { id, kind, label, ...(kind === 'shell' ? { command: name } : {}) }));
    // OpenCode answers by itself when something it left running has ended.
    if ((this.isAtWork && !this.turn) || this.ownReply) {
      work.push({ id: this.ownId, kind: 'task', label: backgroundWorkLabel(undefined, 'a reply to finished work', '') });
    }
    return work;
  }

  private async beginWork(
    id: string,
    sessionId: string,
    kind: WorkKind,
    named: () => string | undefined,
  ): Promise<void> {
    this.begun.set(id, kind);
    // It can be over before the server has said whose session it is.
    if (!(await this.isOurs(sessionId)) || !this.begun.has(id)) return;
    const name = named();
    const label = backgroundWorkLabel(name?.split('\n', 1)[0], kind === 'shell' ? 'command' : 'helper', '');
    this.work.set(id, { id, kind, label, name });
    this.onWorkChanged();
  }

  private endShell(id: string, isDone: boolean): void {
    const shell = this.shells.get(id);
    if (!shell) return;
    this.shells.delete(id);
    const { isOurs, turn, ...command } = shell;
    const isBackground = turn !== this.turn;
    void isOurs.then((ours) => {
      if (ours) isolated(() => { this.input.sessionOpts.onShellCommand?.({ ...command, isDone, isBackground }); });
    });
  }

  private endWork(id: string, how: Pick<OwnTurnCause, 'result' | 'exitCode'>): void {
    this.endShell(id, how.result === 'finished');
    this.begun.delete(id);
    const work = this.work.get(id);
    if (!work) return;
    this.work.delete(id);
    const callId = this.helperCalls.get(id);
    const cause: OwnTurnCause = {
      kind: work.kind === 'shell' ? 'command' : 'helper',
      ...how,
      ...ownTurnName(work.name),
      ...(callId !== undefined ? { callId } : {}),
    };
    this.ended = [...this.ended, { id, cause }].slice(-MAX_ENDED);
    this.onWorkChanged();
  }

  private forgetWork(): void {
    const hadWork = this.backgroundWork().length > 0;
    for (const id of [...this.shells.keys()]) this.endShell(id, false);
    this.begun.clear();
    this.work.clear();
    // When OpenCode still waits for them, they are asked after the next message.
    for (const id of this.unasked.keys()) this.asked.delete(id);
    this.unasked.clear();
    this.isAtWork = false;
    if (hadWork) this.onWorkChanged();
  }

  private onWorkChanged(): void {
    if (!this.turn) isolated(() => { this.input.sessionOpts.onBackgroundWork?.(); });
  }

  // --- Events ------------------------------------------------------------------------------------

  /** Opens the stream of events unless it is open. */
  private async follow(signal: AbortSignal): Promise<void> {
    if (this.isFollowing) return;
    this.reopening?.abort();
    try {
      await this.open(signal);
    } catch (err) {
      if (this.hasFollowed) void this.keepOpen();
      throw err;
    }
  }

  /** Resolves when all that the stream did not tell so far has been read. `answering` is for the stream alone. */
  private async open(opening: AbortSignal, answering = opening): Promise<void> {
    const stream = new AbortController();
    const giveUp = (): void => { stream.abort(); };
    opening.addEventListener('abort', giveUp, { once: true });
    const isFirst = !this.hasFollowed;
    const isNew = isFirst && !this.input.reopened && this.left.isEmpty;
    const read = Promise.withResolvers<boolean>();
    try {
      const { ended } = await openOpenCodeEvents(
        this.server,
        'v2',
        (event) => { isolated(() => { this.onEvent(event); }); },
        AbortSignal.any([opening, answering]),
        AbortSignal.any([this.closing.signal, stream.signal]),
        isNew ? undefined : async () => {
          await this.readMissed(opening, isFirst);
          read.resolve(true);
        },
      );
      if (isNew) {
        this.isAtWork = await this.isActive(opening);
      } else if (!(await Promise.race([read.promise, ended.then(() => false)]))) {
        opening.throwIfAborted();
        throw new Error('OpenCode closed its stream of events.');
      }
      this.stream = stream;
      this.isFollowing = true;
      this.hasFollowed = true;
      void ended.then(() => this.keepOpen());
    } catch (err) {
      stream.abort();
      throw err;
    } finally {
      opening.removeEventListener('abort', giveUp);
    }
  }

  /** A server the user runs has their own app at it as well, so something can come at any time. */
  private get hasMoreToTell(): boolean {
    return this.input.isShared && this.input.sessionOpts.onOwnTurn !== undefined;
  }

  /** The stream is not open: opens it again for as long as there is something it could tell of. */
  private async keepOpen(): Promise<void> {
    this.isFollowing = false;
    const reopening = new AbortController();
    this.reopening = reopening;
    const signal = AbortSignal.any([reopening.signal, this.closing.signal, this.input.serverExited]);
    let reached = performance.now();
    let failed = 0;
    // A call can wait for an end that came while the connection was already broken.
    while (this.hasMoreToTell || this.turn || this.hasBackgroundWork() || !this.left.isEmpty) {
      this.reopenings += 1;
      await doneOrAborted(pause(reopenDelayMs(this.reopenings)), signal);
      if (signal.aborted) break;
      try {
        await this.open(withAnswerLimit(signal), withOpeningLimit(signal, failed));
        return;
      } catch {
        failed += 1;
        // The watch over a reply ends it when OpenCode is gone for good. Without a reply this does the same.
        if (this.turn) reached = performance.now();
        else if (performance.now() - reached > SILENCE_LIMIT_MS) break;
      }
    }
    // A new message opens it again itself.
    if (reopening.signal.aborted) return;
    if (this.ownReply) this.ownReply.end ??= silentError();
    this.isSkipping = false;
    this.forgetWork();
  }

  /** Reads what happened while the stream was not open, and tells it as the stream would have. */
  private async readMissed(signal: AbortSignal, isFirst: boolean): Promise<void> {
    const { cwd } = this.input.sessionOpts;
    this.hasPaused = true;
    this.begunPieces.clear();
    this.read.clear();
    const waiting = [...this.input.openCards(), ...this.unasked.keys()];
    const [active, shells, requests, newest] = await Promise.all([
      this.readActive(signal),
      readRunningShells(this.server, cwd, signal),
      readOpenV2Requests(this.server, cwd, signal),
      isFirst ? readNewestMessage(this.server, this.ownId, signal) : undefined,
    ]);
    await this.readWork(active, shells, signal);
    if (isFirst) {
      this.isAtWork = active?.has(this.ownId) ?? false;
      if (newest) this.goOnFrom(newest);
    } else {
      await this.readReply(signal);
    }
    for (const id of waiting) {
      if (!requests.isGone(id)) continue;
      this.unasked.delete(id);
      this.input.closeCard(id);
    }
    for (const event of requests.events) this.onEvent(event);
  }

  /** All up to this message is known, and all that stands in it. */
  private goOnFrom(message: Fields): void {
    this.newest = words(message['id']);
    this.told.clear();
    for (const event of eventsOfMessage(message)) this.told.add(eventKey(event) ?? '');
  }

  private async readReply(signal: AbortSignal): Promise<void> {
    for (let looks = 1; ; looks += 1) {
      const isActive = await this.hasReplyAtWork(signal);
      const [messages, inbox] = await Promise.all([
        readV2MessagesFrom(this.server, this.ownId, this.newest, signal),
        readInbox(this.server, this.ownId, signal),
      ]);
      for (const message of messages) this.tellMessage(message);
      for (const event of inbox) if (!this.read.has(eventKey(event) ?? '')) this.tell(event);
      if (isActive !== false || !this.isAtWork) return;
      // The end can be on its way. When it is not, OpenCode was started anew in the middle.
      if (looks === 3) break;
      await doneOrAborted(pause(OPENCODE_STOP_CHECK_MS), signal);
    }
    const lost = cutReplyError();
    this.isAtWork = false;
    if (this.ownReply) this.ownReply.end ??= lost;
    if (this.turn?.hasBegun) void this.endReply(this.turn, lost);
    this.onWorkChanged();
  }

  private tellMessage(message: Fields): void {
    for (const event of eventsOfMessage(message)) {
      const key = eventKey(event);
      if (key !== undefined) this.read.add(key);
      if (key !== undefined && this.told.has(key)) continue;
      const isEnd = isExecutionEnd(event.type);
      if (isEnd && !this.isAtWork) continue;
      if (!isEnd && !this.isAtWork) this.tell({ type: 'session.execution.started', data: {} });
      isolated(() => { this.tell(event); });
    }
  }

  /** Which helpers and commands began or ended. */
  private async readWork(active: ReadonlySet<string> | undefined, shells: readonly Fields[] | undefined, signal: AbortSignal): Promise<void> {
    const runs = new Set(shells?.map(({ id }) => id));
    for (const [id, kind] of this.begun) {
      if (kind === 'shell' ? !shells || runs.has(id) : !active || active.has(id)) continue;
      if (!this.work.has(id)) {
        this.endShell(id, false);
        this.begun.delete(id);
      } else if (kind === 'shell') {
        this.endWork(id, shellEnd(await readShell(this.server, this.input.sessionOpts.cwd, id, signal)));
      } else {
        this.endWork(id, { result: helperResult((await readNewestMessage(this.server, id, signal))?.['outcome']) });
      }
    }
    for (const id of active ?? []) if (id !== this.ownId && !this.begun.has(id)) this.onHelperEvent('session.execution.started', id);
    for (const info of shells ?? []) if (!this.begun.has(String(info['id']))) this.onEvent({ type: 'shell.created', data: { info } });
    this.lookForEnds(active, shells);
  }

  private lookForEnds(active: ReadonlySet<string> | undefined, shells: readonly Fields[] | undefined): void {
    const runs = new Set(shells?.map(({ id }) => id));
    this.left.lookForEnds((id, isHelper) => (isHelper ? active?.has(id) : shells && runs.has(id)));
  }

  /** Asks the server for the ends that calls still wait for. Nobody waits for the answer. */
  private async askForEnds(signal: AbortSignal): Promise<void> {
    // Where that is in vain, it is tried on by itself.
    if (!this.isFollowing) return this.follow(signal).catch(() => {});
    void Promise.all([this.readActive(signal), readRunningShells(this.server, this.input.sessionOpts.cwd, signal)])
      .then(([active, shells]) => { this.lookForEnds(active, shells); }, () => {});
  }

  /** The sessions OpenCode works in now; undefined when it does not say. Rejects when there is no answer at all. */
  private async readActive(signal: AbortSignal): Promise<ReadonlySet<string> | undefined> {
    const answer = await readAnswer(this.server, '/api/session/active', signal);
    return answer === undefined ? undefined : new Set(Object.keys(record(record(answer)['data'])));
  }

  private async hasReplyAtWork(signal: AbortSignal): Promise<boolean | undefined> {
    return (await this.readActive(signal))?.has(this.ownId);
  }

  private async isActive(signal: AbortSignal): Promise<boolean> {
    const active = await ask(this.server, 'GET', '/api/session/active', 'OpenCode did not say what it works on', { signal });
    return Object.hasOwn(record(active), this.ownId);
  }

  private async isOurs(sessionId: string): Promise<boolean> {
    // Where the server can't say it, the call that began the helper does.
    return sessionId === this.ownId || await this.input.helpers.isHelper(sessionId) || this.left.has(sessionId);
  }

  private onEvent({ type, data }: OpenCodeEvent): void {
    const sessionId = words(data['sessionID']);
    switch (type) {
      case 'shell.created': {
        const info = record(data['info']);
        this.onCommandStart(words(info['id']), words(record(info['metadata'])['sessionID']), words(info['command']), words(info['cwd']));
        return;
      }
      case 'shell.exited':
        this.endWork(String(data['id']), shellEnd(data));
        this.left.end(String(data['id']), data);
        return;
      case 'shell.deleted':
        this.endWork(String(data['id']), { result: 'cancelled' });
        this.left.end(String(data['id']), { status: 'killed' });
        return;
      case 'form.created': {
        const form = record(data['form']);
        this.onRequest(words(form['id']), words(form['sessionID']), (turn, id, asking) => this.answerForm(turn, id, asking, form));
        return;
      }
      case 'form.replied':
      case 'form.cancelled':
        this.unasked.delete(String(data['id']));
        this.input.closeCard(String(data['id']));
        return;
      case 'permission.asked':
        this.onRequest(words(data['id']), sessionId, (turn, id, asking) => this.answerPermission(turn, id, asking, data));
        return;
      case 'permission.replied':
        this.unasked.delete(String(data['requestID']));
        this.input.closeCard(String(data['requestID']));
        return;
      default:
        if (sessionId === this.ownId) this.onOwnEvent({ type, data });
        else if (sessionId) this.onHelperEvent(type, sessionId);
    }
  }

  private onHelperEvent(type: string, sessionId: string): void {
    if (type === 'session.execution.started') {
      void this.beginWork(sessionId, sessionId, 'subagent', () => this.input.helpers.titleOf(sessionId));
    } else if (isExecutionEnd(type)) {
      const outcome = type.slice('session.execution.'.length);
      this.endWork(sessionId, { result: helperResult(outcome) });
      this.left.end(sessionId, { outcome });
    }
  }

  private onCommandStart(id: string | undefined, sessionId: string | undefined, command: string | undefined, folder: string | undefined): void {
    if (!id || !sessionId) return;
    this.shells.set(id, { isOurs: this.isOurs(sessionId), turn: this.turn, text: command, folder, startedAt: Date.now() });
    if (this.turn?.isHurried && sessionId === this.ownId) void this.releaseCommand();
    void this.beginWork(id, sessionId, 'shell', () => command);
  }

  private onOwnEvent(event: OpenCodeEvent): void {
    if (this.hasPaused && this.isReadOrPartial(event)) return;
    this.tell(event);
  }

  /** Whether an event tells what was read already, or a part of a text of which the parts before are not known. */
  private isReadOrPartial(event: OpenCodeEvent): boolean {
    const key = eventKey(event);
    if (key !== undefined && this.read.has(key)) return true;
    const piece = pieceKey(event);
    if (piece === undefined) return false;
    if (this.read.has(piece)) return true;
    if (event.type.endsWith('.started')) this.begunPieces.add(piece);
    // The end of a piece brings all of it.
    else if (event.type.endsWith('.ended')) this.begunPieces.delete(piece);
    else return !this.begunPieces.has(piece);
    return false;
  }

  private noteTold(event: OpenCodeEvent): void {
    const { type, data } = event;
    if (type === 'session.inbox.enqueued') return;
    const begun = type === 'session.inbox.delivered' ? data['inboxID'] : type === 'session.step.started' ? data['assistantMessageID'] : undefined;
    if (typeof begun === 'string' && begun !== this.newest) {
      this.heard.add(begun);
      this.newest = begun;
      this.told.clear();
    }
    const key = eventKey(event);
    if (key !== undefined) this.told.add(key);
  }

  private tell(event: OpenCodeEvent): void {
    const { turn } = this;
    const { type, data } = event;
    this.noteTold(event);
    // Read after a pause, a message that was delivered is also the first that is known of it.
    const item = record(data['item']);
    const itemId = words(data['inboxID']);
    if (itemId && item['type'] === 'synthetic' && !this.reports.has(itemId)) this.noteReport(itemId, item);
    if (itemId && turn?.sending && (item['type'] === 'user' || item['type'] === 'compaction')) this.noteMessage(turn, itemId, item);
    if (itemId && item['type'] === 'user' && !this.hasMark(item) && !(turn?.isCommand && turn.messageId === itemId)) {
      const typed = typedMessage(itemId, writtenInV2(item));
      if (typed) this.typed.set(itemId, typed);
    }
    if (!turn?.sending) this.onEventOutsideTurn(event);
    switch (type) {
      case 'session.execution.started':
        this.isAtWork = true;
        this.executions += 1;
        if (turn?.sending) {
          turn.hasBegun = true;
          turn.isComplete = false;
        }
        this.onWorkChanged();
        return;
      case 'session.execution.succeeded':
      case 'session.execution.interrupted':
      case 'session.execution.failed': {
        this.isAtWork = false;
        this.isSkipping = false;
        this.onWorkChanged();
        if (!turn?.sending) return;
        turn.isComplete = type === 'session.execution.succeeded' && turn.queued.size === 0;
        void this.onExecutionEnd(turn, executionEnd(type, data)).catch((err: unknown) => this.endReply(turn, asError(err)));
        return;
      }
      case 'session.inbox.enqueued':
        return;
      case 'session.inbox.cancelled':
        if (itemId && this.typed.delete(itemId)) turn?.queued.delete(itemId);
        return;
      case 'session.inbox.delivered': {
        if (!itemId) return;
        const typed = this.typed.get(itemId);
        this.typed.delete(itemId);
        if (!turn) return;
        if (typed && turn.sending) this.showTyped(turn, typed);
        if (this.reports.delete(itemId)) turn.reports.add(itemId);
        turn.delivered.add(itemId);
        turn.queued.delete(itemId);
        if (itemId === turn.messageId) turn.hasBegun = true;
        else {
          const read = turn.steered.get(itemId);
          if (read === undefined) return;
          turn.steered.delete(itemId);
          isolated(() => { turn.callbacks.onTakenIn?.([read]); });
        }
        return;
      }
      default:
        // What a stopped reply still writes and uses belongs to it as well.
        if (turn?.hasBegun) this.onReplyEvent(turn, type, data);
        else if (turn?.sending) this.countUnshown([event]);
    }
  }

  private onReplyEvent(turn: Turn, type: string, data: Fields): void {
    const { callbacks } = turn;
    switch (type) {
      case 'session.step.started':
        turn.isHurried = false;
        return;
      case 'session.step.ended':
      case 'session.step.failed':
        this.addUsage(turn, data);
        return;
      case 'session.text.delta':
      case 'session.text.ended': {
        const text = newText(turn, 'text', data);
        if (!text) return;
        // It can answer twice, as it does after its own reminder of the plan mode. Without this, both would run together.
        const message = `${String(data['assistantMessageID'])} ${String(data['ordinal'])}`;
        this.addText(turn, turn.content && message !== turn.lastText ? `\n\n${text}` : text);
        turn.lastText = message;
        return;
      }
      case 'session.reasoning.delta':
      case 'session.reasoning.ended': {
        const thought = newText(turn, 'thinking', data);
        if (thought) isolated(() => { callbacks.onThinkingDelta?.(thought); });
        return;
      }
      case 'session.retry.scheduled': {
        const { attempt, at, error } = data;
        isolated(() => {
          callbacks.onRetry?.({
            // The request itself is number 1, so its first repetition is number 2.
            attempt: typeof attempt === 'number' && attempt > 1 ? attempt - 1 : undefined,
            delayMs: typeof at === 'number' ? Math.max(0, at - Date.now()) : undefined,
            reason: reasonOf(error),
          });
        });
        return;
      }
      case 'session.compaction.started':
        isolated(() => { callbacks.onCompaction?.('running'); });
        return;
      case 'session.compaction.ended':
        this.addUsage(turn, data);
        isolated(() => { callbacks.onCompaction?.('done'); });
        return;
      case 'session.compaction.failed':
        this.addUsage(turn, data);
        isolated(() => { callbacks.onCompaction?.('failed', reasonOf(data['error'])); });
        return;
      default:
        if (type.startsWith('session.tool.')) this.onToolEvent(turn, type, data);
    }
  }

  private addText(turn: Turn, text: string): void {
    if (!text) return;
    turn.content += text;
    isolated(() => { turn.callbacks.onDelta(text); });
  }

  private addUsage(turn: Turn, { tokens, cost }: Fields): void {
    if (tokens === undefined && cost === undefined) return;
    const usage = addOpenCodeStepUsage(turn.usage, tokens, cost);
    turn.usage = usage;
    isolated(() => { turn.callbacks.onUsage?.(usage); });
  }

  // --- Tools -------------------------------------------------------------------------------------

  private onToolEvent(turn: Turn, type: string, data: Fields): void {
    const id = words(data['id']);
    if (!id) return;
    if (type === 'session.tool.input.started') {
      turn.calls.set(id, { name: withoutPlace(words(data['name']) ?? 'tool'), startedAt: Date.now(), input: {} });
      this.showCall(turn, id);
      return;
    }
    const call = turn.calls.get(id);
    if (!call) return;
    if (type === 'session.tool.called') {
      call.input = record(data['input']);
      this.showCall(turn, id);
    } else if (type === 'session.tool.success' || type === 'session.tool.failed') {
      const metadata = record(data['metadata']);
      const helper = words(metadata['sessionID']) ?? words(metadata['sessionId']);
      if (helper) this.helperCalls.set(helper, id);
      turn.calls.delete(id);
      this.showResult(turn, id, call, type === 'session.tool.success' ? undefined : errorText(data['error']), data);
      if (type !== 'session.tool.success' || !this.leaveCall(data, true)) return;
      // Should GoodVibes end within this reply, it asks for the rest afterwards.
      isolated(() => { this.input.sessionOpts.onConversationNamed?.(); });
    }
  }

  /** Whether OpenCode goes on with what a finished call began. */
  private leaveCall({ id, metadata }: Fields, isShown: boolean): boolean {
    const nativeId = leftBy(metadata);
    if (nativeId === undefined) return false;
    this.left.leave(String(id), nativeId, { isShown, isRunning: this.begun.has(nativeId) });
    // Whose helper it is may have been asked in vain before.
    if (this.begun.get(nativeId) === 'subagent' && !this.work.has(nativeId)) this.onHelperEvent('session.execution.started', nativeId);
    return true;
  }

  private showCall(turn: Turn, callId: string): void {
    const call = turn.calls.get(callId);
    if (!call || call.name === 'todowrite') return;
    isolated(() => { turn.callbacks.onMcpCall?.(callId, { toolName: call.name, arguments: call.input }); });
    isolated(() => {
      turn.callbacks.onToolCall({
        callId,
        toolName: call.name,
        label: callLabel(call.name, call.input),
        status: 'running',
        startedAt: call.startedAt,
      });
    });
  }

  private showResult(
    turn: Turn,
    callId: string,
    { name, input }: { readonly name: string; readonly input: Fields },
    error: string | undefined,
    data: Fields,
  ): void {
    const { callbacks } = turn;
    if (name === 'todowrite') {
      const steps = error === undefined ? readTaskList(input['todos']) : undefined;
      if (steps) isolated(() => { showTaskList(callbacks, 'tasks', steps); });
      return;
    }
    if (error !== undefined) {
      const output: ToolOutput = { kind: 'text', text: error };
      isolated(() => { void callbacks.onToolResult(callId, 'error', shown(error), shown(error), output); });
      return;
    }
    if (leftBy(data['metadata']) !== undefined) {
      isolated(() => { void callbacks.onToolResult(callId, LEFT_RUNNING.status, LEFT_RUNNING.detail); });
      return;
    }
    const result = filesGiven(name, data['content']);
    if (result) isolated(() => { callbacks.onMcpCall?.(callId, { toolName: name, arguments: input, result }); });
    const { status, detail, output } = callResult(name, input, data['content'], data['metadata'], this.input.sessionOpts.cwd);
    isolated(() => { void callbacks.onToolResult(callId, status, detail, undefined, output); });
  }

  // --- Requests to the user ----------------------------------------------------------------------

  /** Hands a request of our session or a helper's to the running turn, or keeps it for the next. */
  private onRequest(
    id: string | undefined,
    sessionId: string | undefined,
    answer: (turn: Turn, id: string, sessionId: string) => Promise<void>,
  ): void {
    if (!id || !sessionId || this.asked.has(id)) return;
    this.asked.add(id);
    void this.isOurs(sessionId).then((isOurs) => {
      if (!isOurs) this.asked.delete(id);
      else if (this.turn) void answer(this.turn, id, sessionId);
      // The end of a turn makes its helpers unknown again.
      else this.unasked.set(id, (turn) => this.isOurs(sessionId).then(() => answer(turn, id, sessionId)));
    });
  }

  private async answerPermission(turn: Turn, id: string, sessionID: string, request: Fields): Promise<void> {
    const { action, resources, metadata } = request;
    await this.input.answerPermission(
      { id, sessionID, permission: action, patterns: resources, ...(metadata !== undefined ? { metadata } : {}) },
      turn.callbacks,
      turn.over.signal,
      (error) => { void this.endReply(turn, error); },
    );
  }

  private async answerForm(turn: Turn, id: string, sessionId: string, form: Fields): Promise<void> {
    const path = `${this.server.baseClean}${sessionPath(sessionId, `/form/${encodeSafePathSegment(id, 'formId')}`)}`;
    const isOver = (): boolean => turn.over.signal.aborted || this.isClosed;
    const reply = (method: 'POST' | 'DELETE', url: string, body?: unknown): Promise<string | undefined> =>
      sendOpenCodeReply(this.server.fetchImpl, url, method, this.server.headers, body, isOver);
    // Without a message OpenCode would end its step instead of going on.
    const decline = (message: string): Promise<string | undefined> =>
      reply('DELETE', `${path}?${new URLSearchParams({ message }).toString()}`);

    const card = openCodeFormCard(form);
    if (!card) {
      const title = words(form['title']);
      this.addText(turn, `\n\n(OpenCode asked something${title ? ` under “${shown(title)}”` : ''} that GoodVibes cannot show as a question. It was told to go on without an answer.)\n\n`);
      await decline('These questions could not be shown to the user. Go on without the answers, or ask in your reply.');
      return;
    }
    await answerOpenCodeRequest({
      ask: (reason) => this.input.askUser(id, card.questions, sessionId, turn.callbacks, turn.over.signal, reason),
      reply: async (answers) => {
        if (answers === 'closed') return undefined;
        if (answers === 'declined') return decline('The user chose not to answer. Go on without the answers.');
        if (answers === undefined) return decline('Nobody can answer questions now. Go on without the answers.');
        return reply('POST', `${path}/reply`, card.reply(answers));
      },
      fromCard: (answers) => answers !== undefined,
      over: isOver,
      abandon: (error) => { void this.endReply(turn, error); },
    });
  }
}

/** The part of a piece of text that has not come yet; its end repeats the whole piece. */
function newText(turn: Turn, kind: 'text' | 'thinking', data: Fields): string {
  const piece = `${kind} ${String(data['assistantMessageID'])} ${String(data['ordinal'])}`;
  const before = turn.streamed.get(piece) ?? 0;
  const { delta, text } = data;
  const added = typeof delta === 'string' ? delta : typeof text === 'string' ? text.slice(before) : '';
  turn.streamed.set(piece, before + added.length);
  return added;
}

function promptFiles(attachments: readonly AttachmentRecord[] | undefined): ReadonlyArray<{ readonly uri: string; readonly name: string }> {
  return openCodeFiles(attachments).map(({ url, filename }) => ({ uri: url, name: filename }));
}

const EXECUTION_ENDS: ReadonlySet<string> = new Set(['session.execution.succeeded', 'session.execution.interrupted', 'session.execution.failed']);
const isExecutionEnd = (type: string): boolean => EXECUTION_ENDS.has(type);

function helperResult(outcome: unknown): OwnTurnCause['result'] {
  return outcome === 'succeeded' ? 'finished' : outcome === 'failed' ? 'failed' : outcome === 'interrupted' ? 'cancelled' : 'unknown';
}

function shellEnd({ exit }: Fields): Pick<OwnTurnCause, 'result' | 'exitCode'> {
  return typeof exit === 'number' ? { result: exit === 0 ? 'finished' : 'failed', exitCode: exit } : { result: 'unknown' };
}

function executionEnd(type: string, data: Fields): TurnEnd {
  if (type === 'session.execution.succeeded') return 'done';
  return type === 'session.execution.interrupted' ? 'cancelled' : openCodeTurnFailure(reasonOf(data['error']));
}

/** What a finished call gave back, in short and as it is shown. */
export function callResult(name: string, input: Fields, content: unknown, metadata: unknown, cwd: string): {
  readonly status: 'done' | 'error';
  readonly detail?: string;
  readonly output?: ToolOutput | undefined;
} {
  const text = (Array.isArray(content) ? content : []).flatMap((part: unknown) => {
    const said = record(part)['text'];
    return typeof said === 'string' ? [said] : [];
  }).join('\n');
  const state = { input: { ...input, filePath: input['path'] }, metadata };
  return { ...finishedCall(metadata, text), output: openCodeToolOutput(name, state, text, cwd) };
}

/** All an error says. What a command wrote before it failed can be in there. */
export function errorText(error: unknown): string {
  const { message, type } = record(error);
  return words(message) ?? words(type) ?? 'no reason given';
}

/** Why something other than a tool did not work. */
export const reasonOf = (error: unknown): string => firstChars(errorText(error), 300);

/** What a call is about, in the words of its input. */
export function callLabel(name: string, input: Fields): string {
  if (name === 'shell') return shown(words(input['description']) ?? words(input['command']) ?? 'OpenCode shell');
  const skill = skillCallLabel(name, input);
  if (skill !== undefined) return shown(skill);
  const about = ['path', 'pattern', 'url', 'query', 'description', 'name'].flatMap((field) => words(input[field]) ?? [])[0];
  return about ? shown(`${name} ${about}`) : `OpenCode ${name}`;
}
