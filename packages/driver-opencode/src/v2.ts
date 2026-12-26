/**
 * A conversation with OpenCode 2. A message sent to its server is only queued there; what becomes of it
 * is told in one stream of events for all sessions. A reply is over with the end of an execution of our
 * session that had the message.
 */
import {
  ownTurnName,
  type ApprovalAnswer,
  type ApprovalQuestion,
  type AttachmentRecord,
  type OwnTurnCause,
  type ToolOutput,
} from '@goodvibes/contracts';
import {
  backgroundWorkLabel,
  doneOrAborted,
  isCompactCommand,
  isFullAccessLevel,
  readTaskList,
  showTaskList,
  SteerNotPossibleError,
  SteerNotSentError,
  type DriverBackgroundWork,
  type DriverChoice,
  type DriverCommand,
  type DriverModelInfo,
  type DriverResumeState,
  type DriverSession,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnPoint,
  type DriverTurnResult,
  type DriverTurnUsage,
} from '@goodvibes/driver-core';
import { readBoundedJsonStrict } from '@goodvibes/sandbox';
import { openCodeCommandOf } from './commands.ts';
import { openOpenCodeEvents, type OpenCodeEvent } from './event-stream.ts';
import { openCodeFormCard } from './form-card.ts';
import type { OpenCodeHelperSessions } from './helper-sessions.ts';
import type { OpenCodeChoices } from './model-options.ts';
import { watchReply } from './reply-watch.ts';
import {
  addOpenCodeStepUsage,
  answerOpenCodeRequest,
  discardBody,
  encodeSafePathSegment,
  OPENCODE_STOP_CHECK_MS,
  OPENCODE_STOP_LIMIT_MS,
  openCodeFiles,
  openCodeTurnFailure,
  pause,
  refusalOf,
  requestOpenCode,
  sendOpenCodeReply,
  sortOpenCodeModels,
  splitOpenCodeModel,
  contextWindowOf,
  variantOption,
  type OpenCodePolicy,
  type OpenCodeServer,
} from './session-controls.ts';
import { withoutPlace } from './session-servers.ts';
import { openCodeToolOutput } from './tool-display.ts';

type Fields = Readonly<Record<string, unknown>>;

const START_TIMEOUT_MS = 15_000;
const REWIND_TIMEOUT_MS = 30_000;
const LAST_STOP_TIMEOUT_MS = 2_000;
/** A server that ends closes its stream first; its exit code follows within this time. */
const EXIT_NOTICE_MS = 500;
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
const MAX_REPLY_CHARS = 4 * 1024 * 1024;
const MAX_DETAIL_CHARS = 200;
const MAX_ENDED = 32;
/** What GoodVibes tells OpenCode about the session, beside the instructions OpenCode has of its own. */
const INSTRUCTIONS_NAME = 'goodvibes';

const record = (value: unknown): Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};

const words = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

const shown = (value: string): string => value.slice(0, MAX_DETAIL_CHARS);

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
  return record(await readBoundedJsonStrict(response, MAX_ANSWER_BYTES, 'OpenCode answer'))['data'];
}

const asError = (err: unknown): Error => (err instanceof Error ? err : new Error(String(err)));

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
    signal: AbortSignal.timeout(START_TIMEOUT_MS),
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

// ---------------------------------------------------------------------------
// The conversation
// ---------------------------------------------------------------------------

export interface OpenCodeV2SessionInput {
  readonly server: OpenCodeServer;
  readonly sessionOpts: DriverSessionOptions;
  readonly remoteSessionId: string;
  /** The conversation is an earlier one that the server still had. */
  readonly reopened: boolean;
  readonly choices: OpenCodeChoices;
  readonly commands: () => readonly DriverCommand[] | undefined;
  readonly loadCommands: () => Promise<readonly DriverCommand[]>;
  readonly serverExited: AbortSignal;
  /** Throws, with what the server last printed, when it ended by itself. */
  readonly assertServerAlive: () => void;
  /** Ends the server and resolves when it is gone; `isForced` gives it no time to end by itself. */
  readonly stopServer: (isForced?: boolean) => Promise<void>;
  /** What has to be so before OpenCode gets a message. */
  readonly beforeTurn?: (() => Promise<void>) | undefined;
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
  readonly closeQuestion: (requestId: string) => void;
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
  /** What OpenCode calls the message; a rewind goes back to it. */
  messageId?: string;
  /** Messages it took and has not put before the model yet, and those it has. */
  readonly queued: Set<string>;
  readonly delivered: Set<string>;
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
  content: string;
  usage?: DriverTurnUsage;
  stopping?: Promise<void>;
  endWatch?: () => void;
}

/** What OpenCode has done by itself since the last turn: it answers the reports of its helpers and commands. */
interface OwnReply {
  readonly kept: OpenCodeEvent[];
  readonly causes: OwnTurnCause[];
  /** How many turns a rewind could go back to when it began. */
  readonly pointsBefore: number;
  /** The first report it answers. */
  firstItem: string | undefined;
  isAsked: boolean;
  /** How it has ended; `undefined` while it goes on. */
  end: TurnEnd | undefined;
}

class OpenCodeV2Conversation implements DriverSession {
  readonly driverId = 'opencode' as const;
  readonly sessionId: string;
  readonly commands: () => readonly DriverCommand[] | undefined;

  private readonly server: OpenCodeServer;
  private readonly ownId: string;
  private readonly rewindPoints: Array<DriverTurnPoint & { readonly completedBefore: number }>;
  /** Ends the stream of events. */
  private readonly closing = new AbortController();
  private isClosed = false;
  private isFollowing = false;
  private turn: Turn | undefined;
  private completedTurns = 0;
  private handoffPrefix: string;
  private startedAnew: boolean;
  private hasGivenInstructions = false;
  private model: string | undefined;
  /** The model and level the session was last given, as `useModel` compares them. */
  private modelInSession: string | undefined;

  /** Whether an execution of our session is running, and how many have begun. */
  private isAtWork = false;
  private executions = 0;
  /** Helpers at work and running commands: every one that began and has not ended, and those known to be ours. */
  private readonly begun = new Set<string>();
  private readonly work = new Map<string, DriverBackgroundWork & { readonly name: string | undefined }>();
  /** What helpers asked while no turn ran; the next turn asks the user. */
  private readonly unasked = new Map<string, (turn: Turn) => Promise<void>>();
  /** What has ended and OpenCode has not read of yet, and the reports it has not come to. */
  private ended: Array<{ readonly id: string; readonly cause: OwnTurnCause }> = [];
  private readonly reports = new Map<string, OwnTurnCause>();
  /** The calls that started helpers, by the helpers' sessions. */
  private readonly helperCalls = new Map<string, string>();
  private ownReply: OwnReply | undefined;
  /** The user wants to see nothing of what OpenCode does now. */
  private isSkipping = false;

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
    this.rewindPoints = reopened ? (sessionOpts.resumeTurns ?? []).map((turn) => ({ ...turn, completedBefore: 0 })) : [];
    input.serverExited.addEventListener('abort', () => { this.onServerExit(); }, { once: true });
  }

  isAlive(): boolean {
    return !this.isClosed && !this.input.serverExited.aborted;
  }

  resumeState(): DriverResumeState {
    return { sessionId: this.ownId, turns: this.rewindPoints };
  }

  // --- A turn ------------------------------------------------------------------------------------

  async sendTurn(prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> {
    this.assertOpen();
    if (this.turn) throw new Error(`OpenCode session "${this.sessionId}" already has a turn in flight`);
    if (signal.aborted) return { content: '', cancelled: true };
    const { maxTurns } = this.input.sessionOpts;
    if (maxTurns !== undefined && maxTurns > 0 && this.completedTurns >= maxTurns) {
      throw new Error(`OpenCode session reached maxTurns limit (${maxTurns})`);
    }
    return this.runTurn(callbacks, signal, (turn) => this.begin(turn, prompt));
  }

  async showOwnTurn(callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> {
    if (this.turn) throw new Error(`OpenCode session "${this.sessionId}" already has a turn in flight`);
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
      steers: new Set(),
      hasBegun: false,
      isHurried: false,
      calls: new Map(),
      streamed: new Map(),
      content: '',
    };
    this.turn = turn;
    turn.endWatch = watchReply({
      isAtWork: (asking) => this.hasReplyAtWork(asking),
      hasBegun: () => turn.hasBegun && turn.messageId !== undefined,
      onDone: () => {
        this.isAtWork = false;
        void this.onExecutionEnd(turn, 'done').catch((err: unknown) => this.endReply(turn, asError(err)));
      },
      onSilent: (error) => { void this.endReply(turn, error); },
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
    for (const { type, data } of own.kept) this.onReplyEvent(turn, type, data);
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
    const { variant, refused } = await this.input.choices.of(this.model);
    await this.useModel(variant, over.signal);
    if (refused.length > 0) isolated(() => { callbacks.onOptionsRefused?.(refused); });
    await this.giveInstructions(over.signal);
    if (this.input.beforeTurn) await doneOrAborted(this.input.beforeTurn(), over.signal);
    const isCompaction = isCompactCommand(prompt);
    const command = isCompaction ? undefined : await openCodeCommandOf(prompt, this.input.loadCommands);
    if (over.signal.aborted) return;
    if (this.startedAnew) {
      this.startedAnew = false;
      isolated(() => { callbacks.onStartedAnew?.(); });
    }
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
    await this.send(
      turn,
      '/prompt',
      { text: `${turn.earlier}${prompt}`, files: promptFiles(turn.callbacks.attachments) },
      // Not given up when the turn is stopped: only its answer tells whether there is a reply to stop.
      this.input.serverExited,
    );
  }

  /** A command goes alone: the earlier conversation stays due for the message after it. */
  private async sendCommand(turn: Turn, { name, rest }: { readonly name: string; readonly rest: string }): Promise<void> {
    await this.send(turn, '/command', { name, text: rest, files: promptFiles(turn.callbacks.attachments) }, turn.over.signal);
    // Not every command asks the model. One that did not has done its work by now, and no execution follows.
    if (turn.messageId || await this.isActive(turn.over.signal)) return;
    if (!turn.messageId && !this.isAtWork) this.settle(turn, 'done');
  }

  private async send(turn: Turn, path: string, body: Fields, signal: AbortSignal): Promise<void> {
    try {
      const taken = record(await ask(this.server, 'POST', sessionPath(this.ownId, path), 'OpenCode did not take the message', { body, signal }));
      const id = words(taken['id']);
      if (id) this.noteTaken(turn, id);
      turn.taken.resolve(true);
    } catch (err) {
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

  private async useModel(variant: string | undefined, signal: AbortSignal): Promise<void> {
    const model = modelReference(this.model, variant);
    const wanted = JSON.stringify(model);
    if (!model || wanted === this.modelInSession) return;
    await tell(this.server, 'POST', sessionPath(this.ownId, '/model'), 'OpenCode did not change its model', { body: { model }, signal });
    this.modelInSession = wanted;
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
      this.rewindPoints.push({ messageId: userMessageId, nativeId, completedBefore: turn.completedBefore });
    }
    if (end === 'done') this.completedTurns += 1;
    if (end instanceof Error) turn.result.reject(end);
    else turn.result.resolve({ content: turn.content, cancelled: end === 'cancelled', ...(turn.usage ? { usage: turn.usage } : {}) });
    if (this.backgroundWork().length > 0) this.onWorkChanged();
  }

  // --- Stop --------------------------------------------------------------------------------------

  async interrupt({ isForced = false }: { readonly isForced?: boolean | undefined } = {}): Promise<void> {
    const { turn } = this;
    if (turn && !isForced) return this.endReply(turn, 'cancelled');
    // Without a reply Stop is for what still runs. That ends with the server; the next message opens
    // the conversation again.
    if (!turn && !this.isClosed && !this.hasBackgroundWork()) return;
    await this.endServer(isForced);
    if (turn) this.settle(turn, 'cancelled');
  }

  /** Stops the reply of a turn, which settles as `end` when OpenCode has ended it or is gone itself. */
  private endReply(turn: Turn, end: TurnEnd): Promise<void> {
    if (this.turn !== turn) return Promise.resolve();
    turn.stopping ??= this.stopReply(turn, end);
    return turn.stopping;
  }

  private async stopReply(turn: Turn, end: TurnEnd): Promise<void> {
    turn.over.abort();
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
      await tell(this.server, 'POST', sessionPath(this.ownId, '/interrupt'), 'OpenCode did not stop', { signal: AbortSignal.timeout(LAST_STOP_TIMEOUT_MS) })
        .catch(() => {});
    }
    await this.endServer(false);
    if (this.turn) this.settle(this.turn, 'cancelled');
  }

  private async endServer(isForced: boolean): Promise<void> {
    this.isClosed = true;
    await this.input.stopServer(isForced);
    this.closing.abort();
  }

  private onServerExit(): void {
    this.forgetWork();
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
    if (!this.isAlive()) throw new Error(`OpenCode session "${this.sessionId}" is already closed`);
  }

  // --- Between and beside messages ---------------------------------------------------------------

  async steer(prompt: string, attachments?: readonly AttachmentRecord[], isTyped = false): Promise<void> {
    this.assertOpen();
    const text = prompt.trim();
    if (!text) throw new Error('Write something before you send it.');
    const { turn } = this;
    const idle = `Cannot steer OpenCode session "${this.sessionId}": no active turn in flight`;
    if (!turn || turn.stopping) throw new SteerNotPossibleError(idle);
    // Before the message it adds to it would be read as the message itself.
    if (!(await turn.taken.promise) || turn.stopping) throw new SteerNotSentError();
    if (this.turn !== turn) throw new SteerNotPossibleError(idle);
    const sent = this.sendSteer(turn, text, attachments);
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

  private async sendSteer(turn: Turn, text: string, attachments: readonly AttachmentRecord[] | undefined): Promise<void> {
    const taken = record(await ask(this.server, 'POST', sessionPath(this.ownId, '/prompt'), 'OpenCode did not take the message', {
      body: { text, files: promptFiles(attachments), delivery: 'steer' },
    }));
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
    const signal = AbortSignal.timeout(REWIND_TIMEOUT_MS);
    const refused = 'OpenCode did not go back';
    try {
      // Without `files: false` OpenCode would also undo what was changed in the folder.
      await tell(this.server, 'POST', sessionPath(this.ownId, '/revert/stage'), refused, { body: { messageID: first.nativeId, files: false }, signal });
      await tell(this.server, 'POST', sessionPath(this.ownId, '/revert/commit'), refused, { signal });
    } catch {
      await tell(this.server, 'DELETE', sessionPath(this.ownId, '/revert'), refused).catch(() => {});
      return false;
    }
    this.rewindPoints.length = index;
    this.completedTurns = first.completedBefore;
    return true;
  }

  // --- What OpenCode does by itself --------------------------------------------------------------

  /** Takes an event of our session that is not part of a turn. */
  private onEventOutsideTurn(event: OpenCodeEvent): void {
    const { onOwnTurn } = this.input.sessionOpts;
    const { type, data } = event;
    const hasEnded = type === 'session.execution.succeeded' || type === 'session.execution.interrupted' || type === 'session.execution.failed';
    if (this.isSkipping || !onOwnTurn) {
      this.countUnshown([event]);
      return;
    }
    if (type === 'session.execution.started') {
      // A second one before the first was shown: both are one reply.
      const pointsBefore = this.rewindPoints.length;
      this.ownReply ??= { kept: [], causes: [], pointsBefore, firstItem: undefined, isAsked: false, end: undefined };
      this.ownReply.end = undefined;
      return;
    }
    const own = this.ownReply;
    if (!own || type === 'session.inbox.enqueued') return;
    if (type === 'session.inbox.delivered') {
      const id = words(data['inboxID']);
      if (!id) return;
      own.firstItem ??= id;
      own.causes.push(this.reports.get(id) ?? { kind: 'task', result: 'unknown' });
      this.reports.delete(id);
      return;
    }
    if (!hasEnded) {
      own.kept.push(event);
    } else if (own.kept.length > 0 || type === 'session.execution.failed') {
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
          ? { reason: { isHeld: true, causes: own.causes.length > 0 ? [...own.causes] : [{ kind: 'program', result: 'unknown' }] } }
          : undefined),
        onDropped: () => { this.dropOwnReply(own); },
      });
    });
  }

  private dropOwnReply(own: OwnReply): void {
    if (this.ownReply !== own) return;
    this.ownReply = undefined;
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
    this.reports.set(id, ended?.cause ?? { kind: 'task', result: 'unknown', ...ownTurnName(words(item['description'])) });
  }

  // --- Work that goes on after a reply -----------------------------------------------------------

  hasBackgroundWork(): boolean {
    return this.ownReply !== undefined || this.backgroundWork().length > 0;
  }

  backgroundWork(): readonly DriverBackgroundWork[] {
    const work = [...this.work.values()].map(({ id, kind, label }): DriverBackgroundWork => ({ id, kind, label }));
    // OpenCode answers by itself when something it left running has ended.
    if (this.isAtWork && !this.turn) {
      work.push({ id: this.ownId, kind: 'task', label: backgroundWorkLabel(undefined, 'a reply to finished work', '') });
    }
    return work;
  }

  private async beginWork(
    id: string,
    sessionId: string,
    kind: 'shell' | 'subagent',
    named: () => string | undefined,
  ): Promise<void> {
    this.begun.add(id);
    // It can be over before the server has said whose session it is.
    if (!(await this.isOurs(sessionId)) || !this.begun.has(id)) return;
    const name = named();
    const label = backgroundWorkLabel(name?.split('\n', 1)[0], kind === 'shell' ? 'command' : 'helper', '');
    this.work.set(id, { id, kind, label, name });
    this.onWorkChanged();
  }

  private endWork(id: string, how: Pick<OwnTurnCause, 'result' | 'exitCode'>): void {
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
    this.begun.clear();
    this.work.clear();
    this.unasked.clear();
    this.isAtWork = false;
    if (hadWork) this.onWorkChanged();
  }

  private onWorkChanged(): void {
    if (!this.turn) isolated(() => { this.input.sessionOpts.onBackgroundWork?.(); });
  }

  // --- Events ------------------------------------------------------------------------------------

  private async follow(signal: AbortSignal): Promise<void> {
    if (this.isFollowing) return;
    const { ended } = await openOpenCodeEvents(
      this.server,
      'v2',
      (event) => { isolated(() => { this.onEvent(event); }); },
      signal,
      this.closing.signal,
    );
    this.isFollowing = true;
    void ended.then(() => this.onStreamEnd());
    this.isAtWork = await this.isActive(signal);
  }

  private async onStreamEnd(): Promise<void> {
    this.isFollowing = false;
    this.isSkipping = false;
    this.forgetWork();
    const { turn, ownReply: own } = this;
    if ((!turn && !own) || this.isClosed) return;
    await doneOrAborted(pause(EXIT_NOTICE_MS), this.input.serverExited);
    const reason = new Error('OpenCode closed the connection its replies come through, so the reply was stopped.');
    if (own) own.end ??= reason;
    if (turn) await this.endReply(turn, reason);
  }

  /** Rejects only when there is no answer at all. */
  private async hasReplyAtWork(signal: AbortSignal): Promise<boolean | undefined> {
    const response = await requestOpenCode(this.server, 'GET', '/api/session/active', { signal });
    if (!response.ok) {
      await discardBody(response);
      return undefined;
    }
    const answer = await readBoundedJsonStrict(response, MAX_ANSWER_BYTES, 'OpenCode answer').catch(() => undefined);
    return answer === undefined ? undefined : Object.hasOwn(record(record(answer)['data']), this.ownId);
  }

  private async isActive(signal: AbortSignal): Promise<boolean> {
    const active = await ask(this.server, 'GET', '/api/session/active', 'OpenCode did not say what it works on', { signal });
    return Object.hasOwn(record(active), this.ownId);
  }

  private async isOurs(sessionId: string): Promise<boolean> {
    return sessionId === this.ownId || this.input.helpers.isHelper(sessionId);
  }

  private onEvent({ type, data }: OpenCodeEvent): void {
    const sessionId = words(data['sessionID']);
    switch (type) {
      case 'shell.created': {
        const info = record(data['info']);
        this.onCommandStart(words(info['id']), words(record(info['metadata'])['sessionID']), words(info['command']));
        return;
      }
      case 'shell.exited': {
        const { exit } = data;
        this.endWork(String(data['id']), typeof exit === 'number'
          ? { result: exit === 0 ? 'finished' : 'failed', exitCode: exit }
          : { result: 'unknown' });
        return;
      }
      case 'shell.deleted':
        this.endWork(String(data['id']), { result: 'cancelled' });
        return;
      case 'form.created': {
        const form = record(data['form']);
        this.onRequest(words(form['id']), words(form['sessionID']), (turn, id, asking) => this.answerForm(turn, id, asking, form));
        return;
      }
      case 'form.replied':
      case 'form.cancelled':
        this.unasked.delete(String(data['id']));
        this.input.closeQuestion(String(data['id']));
        return;
      case 'permission.asked':
        this.onRequest(words(data['id']), sessionId, (turn, id, asking) => this.answerPermission(turn, id, asking, data));
        return;
      case 'permission.replied':
        this.unasked.delete(String(data['requestID']));
        return;
      default:
        if (sessionId === this.ownId) this.onOwnEvent({ type, data });
        else if (sessionId) this.onHelperEvent(type, sessionId);
    }
  }

  private onHelperEvent(type: string, sessionId: string): void {
    if (type === 'session.execution.started') {
      void this.beginWork(sessionId, sessionId, 'subagent', () => this.input.helpers.titleOf(sessionId));
    } else if (type.startsWith('session.execution.')) {
      const result = type.endsWith('succeeded') ? 'finished' : type.endsWith('failed') ? 'failed' : 'cancelled';
      this.endWork(sessionId, { result });
    }
  }

  private onCommandStart(id: string | undefined, sessionId: string | undefined, command: string | undefined): void {
    if (!id || !sessionId) return;
    if (this.turn?.isHurried && sessionId === this.ownId) void this.releaseCommand();
    void this.beginWork(id, sessionId, 'shell', () => command);
  }

  private onOwnEvent(event: OpenCodeEvent): void {
    const { turn } = this;
    const { type, data } = event;
    if (type === 'session.inbox.enqueued' && record(data['item'])['type'] === 'synthetic') {
      this.noteReport(String(data['inboxID']), record(data['item']));
    }
    if (!turn?.sending) this.onEventOutsideTurn(event);
    switch (type) {
      case 'session.execution.started':
        this.isAtWork = true;
        this.executions += 1;
        if (turn?.sending) turn.hasBegun = true;
        this.onWorkChanged();
        return;
      case 'session.execution.succeeded':
      case 'session.execution.interrupted':
      case 'session.execution.failed': {
        this.isAtWork = false;
        this.isSkipping = false;
        this.onWorkChanged();
        if (!turn?.sending) return;
        void this.onExecutionEnd(turn, executionEnd(type, data)).catch((err: unknown) => this.endReply(turn, asError(err)));
        return;
      }
      case 'session.inbox.enqueued': {
        const id = words(data['inboxID']);
        const kind = record(data['item'])['type'];
        // What a command puts to the model has no other name for us.
        if (turn?.sending && !turn.messageId && id && (kind === 'user' || kind === 'compaction')) this.noteTaken(turn, id);
        return;
      }
      case 'session.inbox.delivered': {
        const id = words(data['inboxID']);
        if (!turn || !id) return;
        this.reports.delete(id);
        turn.delivered.add(id);
        turn.queued.delete(id);
        if (id === turn.messageId) turn.hasBegun = true;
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
      case 'session.text.ended':
        this.addText(turn, newText(turn, 'text', data));
        return;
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
            reason: errorText(error),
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
        isolated(() => { callbacks.onCompaction?.('failed', errorText(data['error'])); });
        return;
      default:
        if (type.startsWith('session.tool.')) this.onToolEvent(turn, type, data);
    }
  }

  private addText(turn: Turn, text: string): void {
    if (!text) return;
    turn.content += text.slice(0, MAX_REPLY_CHARS - turn.content.length);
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
    }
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
    const { detail, output } = callResult(name, input, data['content'], data['metadata'], this.input.sessionOpts.cwd);
    isolated(() => { void callbacks.onToolResult(callId, 'done', detail, undefined, output); });
  }

  // --- Requests to the user ----------------------------------------------------------------------

  /** Hands a request of our session or a helper's to the running turn, or keeps it for the next. */
  private onRequest(
    id: string | undefined,
    sessionId: string | undefined,
    answer: (turn: Turn, id: string, sessionId: string) => Promise<void>,
  ): void {
    if (!id || !sessionId) return;
    void this.isOurs(sessionId).then((isOurs) => {
      if (!isOurs) return;
      if (this.turn) void answer(this.turn, id, sessionId);
      else this.unasked.set(id, (turn) => answer(turn, id, sessionId));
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
    const reply = (method: 'POST' | 'DELETE', url: string, body?: unknown): Promise<string | undefined> =>
      sendOpenCodeReply(this.server.fetchImpl, url, method, this.server.headers, body);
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
      over: () => turn.over.signal.aborted || this.isClosed,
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

function executionEnd(type: string, data: Fields): TurnEnd {
  if (type === 'session.execution.succeeded') return 'done';
  return type === 'session.execution.interrupted' ? 'cancelled' : openCodeTurnFailure(errorText(data['error']));
}

/** What a finished call gave back, in short and as it is shown. */
export function callResult(name: string, input: Fields, content: unknown, metadata: unknown, cwd: string): {
  readonly detail?: string;
  readonly output?: ToolOutput | undefined;
} {
  const text = (Array.isArray(content) ? content : []).flatMap((part: unknown) => {
    const said = record(part)['text'];
    return typeof said === 'string' ? [said] : [];
  }).join('\n');
  const state = { input: { ...input, filePath: input['path'] }, metadata };
  return { ...(text ? { detail: shown(text) } : {}), output: openCodeToolOutput(name, state, text, cwd) };
}

export function errorText(error: unknown): string {
  const { message, type } = record(error);
  return (words(message) ?? words(type) ?? 'no reason given').slice(0, 300);
}

/** What a call is about, in the words of its input. */
export function callLabel(name: string, input: Fields): string {
  if (name === 'shell') return shown(words(input['description']) ?? words(input['command']) ?? 'OpenCode shell');
  const about = ['path', 'pattern', 'url', 'query', 'description', 'name'].flatMap((field) => words(input[field]) ?? [])[0];
  return about ? shown(`${name} ${about}`) : `OpenCode ${name}`;
}
