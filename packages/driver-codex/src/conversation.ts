/** A conversation with Codex: one thread of an app server that runs for this session alone. */
import { canLeaveOutServer, programBusy, programClosed, SPEED_OPTION, unrefTimer, type AttachmentRecord, type AutonomyLevel } from '@goodvibes/contracts';
import {
  assertDriverModelCompatible,
  attachedImages,
  buildConciseHarnessAppendPrompt,
  chosenValue,
  COMPACT_COMMAND,
  doneOrAborted,
  findOption,
  formatHandoffPrefix,
  idsOfTurns,
  isCompactCommand,
  isFullAccessLevel,
  KnownTurns,
  PROGRAM_STOP_GRACE_MS,
  readOnlyFoldersNote,
  sanitizeMcpServers,
  SteerNotPossibleError,
  thinkingLevels,
  usableChoice,
  watchReply,
  withAdded,
  type AddedMessages,
  type AddedTurn,
  type DriverBackgroundWork,
  type DriverCallResult,
  type DriverChoice,
  type DriverCommand,
  type DriverOpenCall,
  type DriverResumeState,
  type DriverSession,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnPoint,
  type DriverTurnResult,
  type DriverTurnUsage,
  type KnownPosition,
  type OptionValue,
  type SignInRun,
  type SteeredMessage,
} from '@goodvibes/driver-core';
import { stopChildGracefully } from '@goodvibes/sandbox';
import { hasGoneOn, readAddedTurns, resultsOfCalls } from './external-turns.ts';
import {
  CodexAppServer,
  CodexRefusalError,
  SIDE_REQUEST_TIMEOUT_MS,
  type CodexRequestId,
  type CodexSubprocessLike,
} from './app-server.ts';
import { CodexEndedWork } from './finished-background-work.ts';
import { list, record, words, type Fields } from './fields.ts';
import { CodexGoal, NEXT_TURN_WAIT_MS } from './goal.ts';
import {
  CYBER_OPTION,
  normalizeCodexModelId,
  readCodexConfig,
  readCodexModels,
  STANDARD_TIER,
  type CodexOffer,
  type CodexRequest,
} from './models.ts';
import type { CodexPermissions } from './permissions.ts';
import { answerCodexRequest } from './requests.ts';
import { CodexRunningWork } from './background-work.ts';
import { serverNeedingSignIn, ServerSignInEnds, signInToCodexServer } from './server-sign-in.ts';
import { canShortenInBackground, shorteningSettings } from './background-compaction.ts';
import { CodexThreadHold, hasSessionHooks } from './thread-lock.ts';
import { hasStoredValues, recordOf } from './thread-log.ts';
import { ENDED_WITH_CODEX } from './tool-display.ts';
import { CodexTurn, type CodexTurnEnd } from './turn.ts';
import { CodexTurnUsage } from './turn-usage.ts';
import { CodexAccountLimits } from './usage-limits.ts';

/** How long Codex has to end a stopped reply; after that the program is ended. */
const STOP_LIMIT_MS = 10_000;
/** How long after a refusal it is asked again to stop: a reply can be too young for it. */
const STOP_RETRY_MS = 200;
/** How often it is looked up whether a reply that is being stopped is over. */
const STOP_LOOK_MS = 1_000;
/** A forced stop kills the program right after asking it to end. */
const FORCED_STOP_GRACE_MS = 10;
const LAST_STOP_TIMEOUT_MS = 2_000;
/** How long a message waits for the list of models. Without it what the user chose goes to Codex unchecked. */
const MODEL_LIST_WAIT_MS = 5_000;
const NO_DEFAULT_NOTE = 'Codex does not say which model is its default, so it goes on with the one it used last in this chat.';
const IS_WRITTEN_IN = /active writer|thread writer/i;
const STEER_SPEED_TIMEOUT_MS = 5_000;

export interface CodexConversationInput {
  readonly program: CodexSubprocessLike;
  readonly sessionOpts: DriverSessionOptions;
  readonly level: AutonomyLevel;
  /** Someone other than the user writes in this session. */
  readonly isNonOwner: boolean;
  readonly permissions: CodexPermissions;
  /** The folder in which Codex keeps its threads. */
  readonly home: string;
}

export class CodexConversation implements DriverSession {
  readonly driverId = 'codex' as const;
  readonly sessionId: string;

  private readonly server: CodexAppServer;
  private readonly work: CodexRunningWork;
  private readonly endedWork: CodexEndedWork;
  private readonly goal: CodexGoal;
  private nextTurnTimer: ReturnType<typeof setTimeout> | undefined;
  /** Resolves when a turn Codex began although nobody is there for it is over. */
  private ownTurnStopped: Promise<void> | undefined;
  private readonly limits = new CodexAccountLimits();
  private readonly turnUsage = new CodexTurnUsage();
  private threadId = '';
  /** The model the thread runs on, as Codex reported it. */
  private threadModel: string | undefined;
  private model: string | undefined;
  /** GoodVibes has set a model in the thread. Codex goes on with it until it gets another one, also in a thread that is opened again. */
  private hadModel = false;
  private isDefaultMissed = false;
  private chosen: DriverChoice;
  /** What Codex has for each model; undefined when it did not say. Read while the thread opens. */
  private offer: CodexOffer | undefined;
  private offerRead: Promise<void> = Promise.resolve();
  /** The speed this session has set for the thread, which keeps it. */
  private tier: string | undefined;
  private shortening: Fields = {};
  private readonly hold = new CodexThreadHold(
    async () => {
      await this.askAside('thread/unsubscribe', { threadId: this.threadId });
      this.knownTurns.letGo();
    },
    () => this.takeUp(),
  );
  /** Said by Codex. The user's hooks for the beginning or the end of a session would run again and again. */
  private hasNoSessionHooks = false;
  /** Only the open thread has these: an approval for the session, and values a script of Codex has put aside. */
  private hasSessionApproval = false;
  private hasStoredValues = false;
  /** The conversation before this session, as text for the first message. */
  private handoffPrefix = '';
  /** An earlier conversation could not be reopened, and the user was not told yet. */
  private hasStartedAnew = false;
  /** Which Codex turn answered which of our messages, oldest first; a rewind names a message. */
  private turnPoints: Array<DriverTurnPoint & { readonly completedBefore: number }> = [];
  private readonly knownTurns = new KnownTurns();
  /** Commands the conversation was left with, until Codex says what became of them. */
  private lostCalls: readonly DriverOpenCall[] = [];
  private completedTurns = 0;
  private turn: CodexTurn | undefined;
  /** Servers that need a sign-in, which the user was not told yet. */
  private readonly serversToTell = new Set<string>();
  private readonly toldServers = new Set<string>();
  private readonly serverSignIns = new ServerSignInEnds();
  /** Rejects when Codex is gone. */
  private readonly gone = Promise.withResolvers<never>();
  /** GoodVibes has ended the program, or is about to. */
  private isClosed = false;

  /** Starts the thread, or reopens it. The program ends again when that fails. */
  static async open(input: CodexConversationInput): Promise<CodexConversation> {
    const conversation = new CodexConversation(input);
    const { startSignal } = input.sessionOpts;
    // The closed connection fails every request the start still waits for.
    const onStop = (): void => { void conversation.server.close(); };
    startSignal?.addEventListener('abort', onStop, { once: true });
    try {
      startSignal?.throwIfAborted();
      await conversation.start();
      return conversation;
    } catch (err) {
      await conversation.endProgram();
      throw err;
    } finally {
      // The signal is the turn's: once started, the program outlives its Stop.
      startSignal?.removeEventListener('abort', onStop);
    }
  }

  private constructor(private readonly input: CodexConversationInput) {
    this.sessionId = input.sessionOpts.sessionId;
    this.model = input.sessionOpts.model;
    this.chosen = input.sessionOpts;
    this.gone.promise.catch(() => {});
    this.server = new CodexAppServer(input.program, {
      onNotice: (method, params) => { this.onNotice(method, params); },
      onRequest: (id, method, params) => { void this.onRequest(id, method, params); },
      onLeftOut: (reason) => { this.turn?.tell((callbacks) => { callbacks.onNote?.(reason); }); },
      onEnd: () => { this.onServerEnd(); },
    });
    this.goal = new CodexGoal(this.server);
    this.endedWork = new CodexEndedWork(input.sessionOpts.onOwnTurn, () => !this.isAtTurnLimit());
    this.work = new CodexRunningWork({
      cwd: input.sessionOpts.cwd,
      listTerminals: (params) => this.askAside('thread/backgroundTerminals/list', params),
      interrupt: (params) => this.server.request('turn/interrupt', params, { timeoutMs: STOP_LIMIT_MS }),
      endTerminal: (params) => this.server.request('thread/backgroundTerminals/terminate', params, { timeoutMs: STOP_LIMIT_MS }),
      onChange: () => { this.onWorkChanged(); },
      onEnded: (ended) => { this.endedWork.add(ended); },
      onLateResult: (result) => { this.tellLateResult(result); },
      isReplying: () => this.turn !== undefined,
      isStopping: () => this.turn?.stopping !== undefined,
      isEnding: () => this.isClosed,
      onShellCommand: input.sessionOpts.onShellCommand,
    });
  }

  // --- Start -------------------------------------------------------------------------------------

  private async start(): Promise<void> {
    const { sessionOpts } = this.input;
    const about = await this.server.initialize();
    const request: CodexRequest = (method, params) => this.server.request(method, params);
    const userConfig = readCodexConfig(request, sessionOpts.cwd);
    this.offerRead = readCodexModels(request, userConfig).then((offer) => { this.offer = offer; }, () => {});
    void this.askAside('hooks/list', { cwds: [sessionOpts.cwd] }).then((hooks) => { this.hasNoSessionHooks = !hasSessionHooks(hooks); }, () => {});
    if (canShortenInBackground(about?.['userAgent'])) this.shortening = shorteningSettings(await userConfig);
    const { resumeSessionId } = sessionOpts;
    let opened: Fields | undefined;
    let isReopened = false;
    if (resumeSessionId) {
      try {
        opened = await this.reopenThread(resumeSessionId);
        isReopened = true;
      } catch (err) {
        // A new thread, begun below with the history as text, only when Codex no longer has this one:
        // while another Codex writes in it, or when Codex has ended, that would part the conversation.
        if (!(err instanceof CodexRefusalError)) throw err;
      }
    }
    if (!isReopened) opened = await this.openThread('thread/start', {});
    const thread = record(opened?.['thread']);
    this.threadId = String(thread?.['id'] ?? opened?.['threadId'] ?? (isReopened ? resumeSessionId : sessionOpts.sessionId));
    this.threadModel = modelIn(opened) ?? (sessionOpts.model ? normalizeCodexModelId(sessionOpts.model) : undefined);
    this.hadModel = this.model !== undefined || (isReopened && sessionOpts.resumeHasModel === true);
    // A reopened thread has the history already.
    this.handoffPrefix = isReopened ? '' : formatHandoffPrefix(sessionOpts);
    this.hasStartedAnew = !isReopened && resumeSessionId !== undefined;
    this.lostCalls = sessionOpts.resumeOpenCalls ?? [];
    if (isReopened) {
      this.turnPoints.push(...(sessionOpts.resumeTurns ?? []).map((point) => ({ ...point, completedBefore: 0 })));
      this.knownTurns.reopened(sessionOpts.resumeKnown);
      void this.endLostCalls();
    } else {
      this.tellLost(this.lostCalls.map(({ callId }) => ({ callId, ...ENDED_WITH_CODEX })));
    }
  }

  /** Nobody waits for this; what Codex does not say now is asked for the next time. */
  private async endLostCalls(): Promise<void> {
    if (this.lostCalls.length === 0) return;
    const ask = (method: string, params: Fields): Promise<unknown> => this.askAside(method, params);
    const results = await resultsOfCalls(ask, this.threadId, this.lostCalls, this.input.sessionOpts.cwd).catch(() => undefined);
    if (results) this.tellLost(results);
  }

  private tellLost(results: readonly DriverCallResult[]): void {
    this.lostCalls = [];
    for (const result of results) this.tellLateResult(result);
  }

  private tellLateResult(result: DriverCallResult): void {
    try {
      this.input.sessionOpts.onLateResult?.(result);
    } catch {
      // Its own affair.
    }
  }

  /** Throws Codex' refusal when it no longer has the thread. */
  private async reopenThread(threadId: string): Promise<Fields | undefined> {
    try {
      return await this.openThread('thread/resume', { threadId, excludeTurns: true });
    } catch (err) {
      if (!(err instanceof CodexRefusalError) || !IS_WRITTEN_IN.test(err.message)) throw err;
      throw new Error(`This conversation is open in another Codex. Close it there, then send the message again. Codex says: ${err.message}`);
    }
  }

  /**
   * Codex refuses to leave out a server that is no longer in its settings. Which one that is it says in
   * its error, and otherwise it is asked again without any.
   */
  private async openThread(method: 'thread/start' | 'thread/resume', which: Fields): Promise<Fields | undefined> {
    const { sessionOpts } = this.input;
    let leftOut = (sessionOpts.leftOutServers ?? []).filter((name) => canLeaveOutServer({ driverId: 'codex', name }));
    for (;;) {
      try {
        return record(await this.server.request(method, { ...which, ...this.threadSettings(leftOut) }));
      } catch (err) {
        if (leftOut.length === 0 || !(err instanceof CodexRefusalError)) throw err;
        const others = leftOut.filter((name) => !err.message.includes(name));
        leftOut = others.length < leftOut.length ? others : [];
      }
    }
  }

  private threadSettings(leftOut: readonly string[]) {
    const { sessionOpts, level, isNonOwner, permissions } = this.input;
    const model = this.model ? normalizeCodexModelId(this.model) : undefined;
    const mcpServers = isNonOwner ? {} : serverSettings(sessionOpts.mcpServers);
    const mcpServerIds = Object.keys(mcpServers);
    const config = { ...serverConfig(mcpServers, leftOut), ...this.shortening };
    return {
      cwd: sessionOpts.cwd,
      // All sent, so that the user's own Codex settings never give a thread more than the level does.
      // Here a thread takes only the name of a sandbox; each turn sends the level's whole policy.
      sandbox: isFullAccessLevel(level) && !isNonOwner ? 'danger-full-access' : 'read-only',
      approvalPolicy: permissions.approvalPolicy,
      approvalsReviewer: permissions.approvalsReviewer,
      developerInstructions: buildConciseHarnessAppendPrompt({
        cwd: sessionOpts.cwd,
        mcpServerIds,
        // At Off, Codex's own plan mode says what may be done; it can ask for more.
        extraNote: isNonOwner
          ? 'Read-only session: inspect files only; do not modify files or run mutating commands.'
          : readOnlyFoldersNote(sessionOpts.readOnlyWorkspaceRoots),
      }),
      ...(model ? { model } : {}),
      ...(Object.keys(config).length > 0 ? { config } : {}),
    };
  }

  // --- The thread between two messages -----------------------------------------------------------

  /** Nothing is at work in the thread, and it can be opened again as it was. */
  private letGo(): void {
    const isIdle = (): boolean => this.isAlive() && !this.turn && !this.goal.isActive && !this.hasBackgroundWork();
    this.hold.letGo(async () => {
      if (!isIdle() || !this.hasNoSessionHooks || this.hasSessionApproval || this.hasStoredValues) return false;
      const path = await recordOf(this.input.home, this.threadId);
      if (path === undefined) return false;
      this.hasStoredValues = await hasStoredValues(path);
      return isIdle() && !this.hasStoredValues;
    });
  }

  private async takeUp(): Promise<void> {
    const opened = await this.reopenThread(this.threadId);
    this.threadModel = modelIn(opened) ?? this.threadModel;
    this.tier = undefined;
    // What Codex used there meanwhile is not this session's.
    this.turnUsage.reset();
    this.knownTurns.takenUp();
  }

  // --- What the session is -----------------------------------------------------------------------

  isAlive(): boolean {
    return !this.isClosed && !this.server.hasEnded;
  }

  lastHeardAt(): number {
    return this.server.heardAt;
  }

  commands(): readonly DriverCommand[] {
    return [COMPACT_COMMAND];
  }

  resumeState(): DriverResumeState {
    return {
      sessionId: this.threadId,
      turns: this.turnPoints,
      hasModel: this.hadModel,
      known: this.knownTurns.position,
      openCalls: [...this.lostCalls, ...this.work.openCalls()],
    };
  }

  async readAdded(): Promise<AddedMessages | undefined> {
    if (!this.isAlive() || this.turn) return undefined;
    const { threadId, input: { home, sessionOpts: { cwd } } } = this;
    const ofTurns = idsOfTurns(this.turnPoints);
    return this.knownTurns.read(async (known, isOurs) => {
      if (this.hold.isLetGo && !(await hasGoneOn(home, threadId, known))) return { messages: [], unfinished: [], position: known };
      return readAddedTurns({
        ask: (method, params) => this.server.request(method, params),
        threadId,
        cwd,
        known,
        readAt: Date.now(),
        isKnown: (id) => isOurs(id) || ofTurns.has(id),
      });
    });
  }

  noteAdded(turns: readonly AddedTurn[], position: KnownPosition): void {
    const { completedTurns: completedBefore } = this;
    this.turnPoints = withAdded(this.turnPoints, turns, (turn) => ({ ...turn, completedBefore }));
    this.knownTurns.has(position);
  }

  /** Commands and helpers of Codex, which end with the program. */
  backgroundWork(): readonly DriverBackgroundWork[] {
    return this.isAlive() ? this.work.list() : [];
  }

  hasBackgroundWork(): boolean {
    return this.backgroundWork().length > 0;
  }

  private onWorkChanged(): void {
    if (this.turn) return;
    try {
      this.input.sessionOpts.onBackgroundWork?.();
    } catch {
      // Its own affair.
    }
    this.letGo();
  }

  private assertOpen(): void {
    if (this.isClosed) throw new Error(programClosed('Codex'));
    if (this.server.hasEnded) throw this.server.endedError();
  }

  private isAtTurnLimit(): boolean {
    const { maxTurns } = this.input.sessionOpts;
    return maxTurns !== undefined && maxTurns > 0 && this.completedTurns >= maxTurns;
  }

  // --- A turn ------------------------------------------------------------------------------------

  async sendTurn(prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> {
    this.assertOpen();
    if (this.turn) throw new Error(programBusy('Codex'));
    if (signal.aborted) return { content: '', cancelled: true };
    if (this.isAtTurnLimit()) throw new Error(`Codex session reached maxTurns limit (${this.input.sessionOpts.maxTurns})`);
    const turn = new CodexTurn(callbacks, this.input.sessionOpts.cwd);
    this.turn = turn;
    this.endedWork.sent(prompt);
    this.turnUsage.startTurn();
    const onStop = (): void => { void this.stopTurn(turn, 'cancelled'); };
    signal.addEventListener('abort', onStop, { once: true });
    const endWatch = watchReply({
      isAtWork: () => this.isAtWork(turn),
      hasBegun: () => turn.id !== undefined,
      onDone: () => { void this.endUnsaid(turn); },
    });
    if (this.hasStartedAnew) {
      this.hasStartedAnew = false;
      turn.tell(() => { callbacks.onStartedAnew?.(); });
    }
    this.tellServers();
    void this.send(turn, prompt, callbacks);
    try {
      return await turn.result;
    } finally {
      endWatch();
      signal.removeEventListener('abort', onStop);
    }
  }

  /** Undefined when Codex doesn't say, as an older one, or begins the next turn for its goal by itself. */
  private async isAtWork(turn: CodexTurn): Promise<boolean | undefined> {
    const answer = record(await this.askAside('thread/read', { threadId: this.threadId, includeTurns: false }));
    const state = words(record(record(answer?.['thread'])?.['status'])?.['type']);
    return state === undefined || turn.isBetween ? undefined : state === 'active';
  }

  /** Codex is done with a turn, and word of that never came. How it ended, and what else is missing, is read. */
  private async endUnsaid(turn: CodexTurn): Promise<void> {
    const stored = await this.storedTurn(turn);
    if (this.turn === turn && !turn.stopping && !turn.isBetween) this.endAsStored(turn, stored);
  }

  /** The turn as Codex has stored it, when that is the newest one. */
  private async storedTurn({ id }: CodexTurn): Promise<Fields | undefined> {
    const page = await this.askAside('thread/turns/list', { threadId: this.threadId, limit: 1, itemsView: 'full' }).catch(() => undefined);
    return list(record(page)?.['data']).map(record).find((stored) => stored?.['id'] === id);
  }

  private endAsStored(turn: CodexTurn, stored: Fields | undefined): void {
    turn.catchUp(list(stored?.['items']).map(record).filter((item) => item !== undefined));
    const ended = { turn: stored ?? { id: turn.id, status: turn.hasFailed ? 'failed' : 'completed' } };
    this.work.note('turn/completed', ended, this.threadId, false);
    this.onTurnEnd(turn, ended);
  }

  private async send(turn: CodexTurn, prompt: string, callbacks: DriverTurnCallbacks): Promise<void> {
    const { completedTurns: completedBefore, handoffPrefix: earlier } = this;
    const { userMessageId } = callbacks;
    const isCompaction = isCompactCommand(prompt);
    const request = (method: string, params: Fields): Promise<unknown> => this.server.request(method, params, {
      onSent: () => {
        if (!isCompaction) this.handoffPrefix = '';
        turn.tell(() => { callbacks.onPromptSent?.(); });
      },
      onAnswer: (answer) => {
        const id = words(record(record(answer)?.['turn'])?.['id']) ?? words(record(answer)?.['turnId']);
        if (id && userMessageId) {
          this.turnPoints.push({ messageId: userMessageId, nativeId: id, completedBefore });
          // Should GoodVibes end now, this turn is still known as its own.
          turn.tell(() => { this.input.sessionOpts.onConversationNamed?.(); });
        }
        // The turn that shortens the conversation gets its id only when it starts.
        if (id || !isCompaction) turn.name(id);
      },
    });
    try {
      // A message that came into such a turn would end with it.
      if (this.ownTurnStopped) await doneOrAborted(this.ownTurnStopped, turn.over.signal);
      await doneOrAborted(this.hold.take(), turn.over.signal);
      if (this.endedByStop(turn)) return;
      if (isCompaction) {
        await request('thread/compact/start', { threadId: this.threadId });
        return;
      }
      const isBackToDefault = !this.model && this.hadModel;
      await doneOrAborted(isBackToDefault ? this.offerRead : Promise.race([this.offerRead, pause(MODEL_LIST_WAIT_MS)]), turn.over.signal);
      if (this.endedByStop(turn)) return;
      const isDefaultUnknown = isBackToDefault && !this.offer?.defaultModel;
      if (isDefaultUnknown && !this.isDefaultMissed) turn.tell(() => { callbacks.onNote?.(NO_DEFAULT_NOTE); });
      this.isDefaultMissed = isDefaultUnknown;
      if (this.model) this.hadModel = true;
      const { params, extras, refused } = this.turnParams(prompt, callbacks.attachments, this.offer);
      let left = refused;
      try {
        await request('turn/start', { ...params, ...extras });
        this.tier = extras.serviceTier ?? this.tier;
      } catch (err) {
        // The account may have lost what the list still had: the message goes without it.
        if (!(err instanceof CodexRefusalError) || Object.keys(extras).length === 0 || turn.stopping) throw err;
        await request('turn/start', params);
        left = [...refused, ...(this.chosen.options ?? []).filter((value) => !refused.includes(value))];
      }
      if (left.length > 0) turn.tell(() => { callbacks.onOptionsRefused?.(left); });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      if (error instanceof CodexRefusalError) {
        this.handoffPrefix = earlier;
        turn.tell(() => { callbacks.onPromptRefused?.(); });
        // Codex no longer has the thread: the next message begins a new one, with the history as text.
        if (this.hold.isLetGo) await this.endProgram({ as: error });
      }
      if (!this.isClosed) this.settle(turn, turn.stopping?.as ?? error);
    }
  }

  private turnParams(prompt: string, attachments: readonly AttachmentRecord[] | undefined, offer: CodexOffer | undefined): {
    readonly params: Fields;
    /** What Codex can refuse although its list has it. */
    readonly extras: { readonly serviceTier?: string; readonly cyberAccessProgram?: string };
    readonly refused: readonly OptionValue[];
  } {
    const { level, permissions } = this.input;
    const wantedModel = this.model ?? (this.hadModel ? offer?.defaultModel : undefined);
    const chosenModel = wantedModel ? normalizeCodexModelId(wantedModel) : undefined;
    const model = chosenModel ?? this.threadModel;
    const options = offer?.models.find(({ id }) => normalizeCodexModelId(id) === model)?.options;
    const chosen = usableChoice(this.chosen, options);
    // Without a level Codex takes the one in the user's settings, which this model may not have.
    const effort = chosen.effort ?? thinkingLevels(options)?.default;
    const byItself = (id: string): string | undefined => {
      const option = findOption(options, id);
      return option?.kind === 'choice' ? option.default : undefined;
    };
    const picked = (id: string): string | undefined => {
      const value = chosenValue(chosen.values, id);
      return typeof value === 'string' ? value : undefined;
    };
    const isTierKept = this.tier !== undefined && findOption(options, SPEED_OPTION) !== undefined;
    const serviceTier = picked(SPEED_OPTION) ?? (isTierKept ? byItself(SPEED_OPTION) ?? STANDARD_TIER : undefined);
    // Codex does not keep this one from message to message.
    const cyberAccessProgram = picked(CYBER_OPTION) ?? byItself(CYBER_OPTION);
    const earlier = this.handoffPrefix.trimEnd();
    const params = {
      threadId: this.threadId,
      input: codexInput(earlier ? `${earlier}\n\n${prompt}` : prompt, attachments),
      ...(chosenModel ? { model: chosenModel } : {}),
      ...(effort ? { effort } : {}),
      summary: offer?.summary ?? 'auto',
      ...permissions,
      // Codex keeps the mode on the thread: both are sent, so that leaving Off leaves plan.
      ...(model
        ? {
            collaborationMode: {
              mode: level === 'off' ? 'plan' : 'default',
              settings: { model, ...(effort ? { reasoning_effort: effort } : {}) },
            },
          }
        : {}),
    };
    return {
      params,
      extras: { ...(serviceTier ? { serviceTier } : {}), ...(cyberAccessProgram ? { cyberAccessProgram } : {}) },
      refused: chosen.refused,
    };
  }

  /** Whether the turn was stopped before Codex had it, which ends it. */
  private endedByStop(turn: CodexTurn): boolean {
    if (turn.stopping) this.settle(turn, turn.stopping.as);
    return turn.stopping !== undefined;
  }

  private settle(turn: CodexTurn, end: CodexTurnEnd): void {
    if (this.turn !== turn) return;
    this.turn = undefined;
    clearTimeout(this.nextTurnTimer);
    if (end === 'done') this.completedTurns += 1;
    this.knownTurns.isAtEnd();
    turn.settle(end);
    if (this.hasBackgroundWork()) this.onWorkChanged();
    else this.letGo();
  }

  /** Codex begins the next turn for its goal at once, or not at all, as in plan mode. */
  private waitForNextTurn(turn: CodexTurn): void {
    turn.isBetween = true;
    this.nextTurnTimer = setTimeout(() => { void this.endAtGoal(turn, 'done'); }, NEXT_TURN_WAIT_MS);
    unrefTimer(this.nextTurnTimer);
  }

  /** Ends a turn between two of Codex, which must then not begin another. Unless it has: that one goes on. */
  private async endAtGoal(turn: CodexTurn, end: CodexTurnEnd): Promise<void> {
    await this.goal.pause(this.threadId);
    if (turn.isBetween && turn.stopping) await this.endWorkOf(turn);
    if (turn.isBetween) this.settle(turn, turn.stopping?.as ?? end);
  }

  /** What a stopped reply has started ends before the reply does, so that nothing of it is shown as still running. */
  private endWorkOf(turn: CodexTurn): Promise<void> {
    turn.endingWork ??= this.work.endStartedIn(turn.ids);
    return turn.endingWork;
  }

  /** Codex works for its goal although nobody has sent anything and nobody would see it. */
  private async stopOwnTurn(turnId: string): Promise<void> {
    if (!await this.goal.isActiveIn(this.threadId)) return;
    // The goal of a conversation that was just reopened stays, and goes on with the next message.
    if (this.completedTurns > 0) await this.goal.pause(this.threadId);
    await this.server.request('turn/interrupt', { threadId: this.threadId, turnId }, { timeoutMs: STOP_LIMIT_MS }).catch(() => {});
  }

  // --- Stop --------------------------------------------------------------------------------------

  async interrupt({ isForced = false }: { readonly isForced?: boolean | undefined } = {}): Promise<void> {
    const { turn } = this;
    if (turn && !isForced) return this.stopTurn(turn, 'cancelled');
    // Without a reply Stop is for what still runs. That ends with the program; the next message opens
    // the conversation again.
    if (!turn && !this.isClosed && !this.hasBackgroundWork()) return;
    await this.endProgram({ isForced });
  }

  /** Stops the reply of a turn, which settles as `as` when Codex has ended it or is gone itself. */
  private stopTurn(turn: CodexTurn, as: 'cancelled' | Error): Promise<void> {
    if (this.turn !== turn) return Promise.resolve();
    turn.stopping ??= { as, finished: this.stopReply(turn) };
    return turn.stopping.finished;
  }

  private async stopReply(turn: CodexTurn): Promise<void> {
    turn.over.abort();
    clearTimeout(this.nextTurnTimer);
    if (turn.isBetween) await this.endAtGoal(turn, 'cancelled');
    if (this.turn !== turn) return;
    // Not `AbortSignal.timeout`: in Bun it no longer fires once a listener was taken off it.
    const limit = new AbortController();
    const timer = setTimeout(() => { limit.abort(); }, STOP_LIMIT_MS);
    unrefTimer(timer);
    const settled = turn.result.then(() => {}, () => {});
    const settledWithin = (ms: number): Promise<void> => doneOrAborted(Promise.race([settled, pause(ms)]), limit.signal);
    // It can have been over before, and word of that never came.
    const look = async (): Promise<void> => {
      if (turn.endingWork) return;
      const stored = await this.storedTurn(turn);
      if (this.turn === turn && !turn.endingWork && stored && stored['status'] !== 'inProgress') this.endAsStored(turn, stored);
    };
    await doneOrAborted(turn.named, limit.signal);
    const isGoing = (): boolean => this.turn === turn && !limit.signal.aborted;
    let isTaken = false;
    while (isGoing() && !isTaken) {
      await doneOrAborted(this.interruptTurn(turn, STOP_LIMIT_MS).then(() => { isTaken = true; }, () => {}), limit.signal);
      if (isTaken || !isGoing()) break;
      void look();
      await settledWithin(STOP_RETRY_MS);
    }
    while (isGoing()) {
      await settledWithin(STOP_LOOK_MS);
      if (isGoing()) void look();
    }
    clearTimeout(timer);
    if (this.turn === turn) await this.endProgram();
  }

  private interruptTurn(turn: CodexTurn, timeoutMs: number): Promise<unknown> {
    return this.server.request('turn/interrupt', { threadId: this.threadId, turnId: turn.id }, { timeoutMs });
  }

  async stop(): Promise<void> {
    const { turn } = this;
    // Codex would first finish a reply that is running.
    if (turn?.id && !turn.stopping && this.isAlive()) {
      turn.over.abort();
      await this.interruptTurn(turn, LAST_STOP_TIMEOUT_MS).catch(() => {});
    }
    await this.endProgram({ as: new Error('Codex was closed while it was replying.') });
  }

  /** Ends Codex with all it runs and waits until it is gone. A forced call shortens one that waits. */
  private async endProgram({ isForced = false, as = 'cancelled' }: {
    readonly isForced?: boolean;
    /** What a running turn ends as that nobody has stopped before. */
    readonly as?: 'cancelled' | Error;
  } = {}): Promise<void> {
    this.isClosed = true;
    this.turn?.over.abort();
    await stopChildGracefully(this.input.program, {
      graceMs: isForced ? FORCED_STOP_GRACE_MS : PROGRAM_STOP_GRACE_MS,
      forcedExitMs: 5_000,
    });
    await this.server.close();
    this.work.clear();
    if (this.turn) this.settle(this.turn, this.turn.stopping?.as ?? as);
  }

  private onServerEnd(): void {
    this.gone.reject(new Error('Codex ended before the sign-in was finished. Start it again.'));
    this.hold.noteClosed();
    if (this.isClosed) return;
    this.work.clear();
    const gone = stopChildGracefully(this.input.program, { graceMs: PROGRAM_STOP_GRACE_MS, forcedExitMs: 5_000 }).catch(() => {});
    const { turn } = this;
    if (turn?.stopping) void gone.then(() => { this.settle(turn, turn.stopping?.as ?? 'cancelled'); });
    else if (turn) this.settle(turn, this.server.endedError());
  }

  // --- Between and beside messages ---------------------------------------------------------------

  /** Without a reply that waits for it, and that Stop would end, a request does not wait for ever. */
  private askAside(method: string, params: Fields): Promise<unknown> {
    return this.server.request(method, params, { timeoutMs: SIDE_REQUEST_TIMEOUT_MS });
  }

  async steer(
    prompt: string,
    attachments?: readonly AttachmentRecord[],
    _isTyped?: boolean,
    options?: readonly OptionValue[],
    message?: SteeredMessage,
  ): Promise<void> {
    this.assertOpen();
    const { turn } = this;
    const assertSteerable = (): void => {
      if (this.turn === turn && turn?.id && !turn.stopping && !turn.isBetween) return;
      throw new SteerNotPossibleError(`Cannot steer Codex session "${this.sessionId}": no active turn in flight`);
    };
    assertSteerable();
    const serviceTier = chosenValue(options, SPEED_OPTION);
    if (typeof serviceTier === 'string' && serviceTier !== this.tier) {
      try {
        await this.server.request('thread/settings/update', { threadId: this.threadId, serviceTier }, { timeoutMs: STEER_SPEED_TIMEOUT_MS });
        this.tier = serviceTier;
      } catch (err) {
        console.warn(`[goodvibes] Codex did not change its speed within a reply: ${err instanceof Error ? err.message : String(err)}`);
      }
      assertSteerable();
    }
    const id = message?.messageId ?? '';
    turn?.unread.push(id);
    try {
      await this.askAside('turn/steer', {
        threadId: this.threadId,
        expectedTurnId: turn?.id,
        input: codexInput(prompt, attachments),
      });
    } catch (err) {
      const at = turn?.unread.indexOf(id) ?? -1;
      if (at >= 0) turn?.unread.splice(at, 1);
      throw err;
    }
  }

  // Codex takes the model and all that is set for it with the next `turn/start`.
  async setModel(model: string, chosen: DriverChoice = this.chosen): Promise<void> {
    this.assertOpen();
    assertDriverModelCompatible('codex', model);
    this.model = model;
    this.chosen = chosen;
  }

  async setOptions(chosen: DriverChoice): Promise<void> {
    this.assertOpen();
    this.chosen = chosen;
  }

  /** Only a name in Codex's own lists: the session does without it. */
  async setTitle(title: string): Promise<void> {
    if (!this.isAlive()) return;
    await this.askAside('thread/name/set', { threadId: this.threadId, name: title }).catch(() => {});
  }

  async rollback(_turns: number, firstRemovedUserMessageId?: string): Promise<boolean> {
    if (!this.isAlive() || this.turn) return false;
    const index = this.turnPoints.findIndex(({ messageId }) => messageId === firstRemovedUserMessageId);
    const first = this.turnPoints[index];
    // The first turn can hold the history before it as text, which must stay.
    if (!first || index === 0) return false;
    try {
      await this.hold.take();
      await this.askAside('thread/revert', { threadId: this.threadId, beforeTurnId: first.nativeId });
    } catch {
      // An older Codex, or a thread it stored in its old format: the caller starts again.
      return false;
    }
    this.turnPoints.length = index;
    this.knownTurns.wentBackTo(this.turnPoints.at(-1)?.nativeId);
    this.completedTurns = first.completedBefore;
    this.turnUsage.reset();
    this.letGo();
    return true;
  }

  // --- MCP servers of Codex's own settings -------------------------------------------------------

  private noteServer(params: Fields): void {
    const name = words(params['name']);
    // One of GoodVibes' servers is signed in to in GoodVibes.
    if (!name || this.input.sessionOpts.mcpServers?.some(({ id }) => id === name)) return;
    if (!serverNeedingSignIn(params)) this.serversToTell.delete(name);
    else if (!this.toldServers.has(name)) this.serversToTell.add(name);
    // Codex says how its servers are each time a thread is opened.
    if (params['status'] === 'ready') this.toldServers.delete(name);
    this.tellServers();
  }

  /** Only a reply has a place to say it. */
  private tellServers(): void {
    const { turn } = this;
    if (!turn || this.input.isNonOwner) return;
    for (const name of this.serversToTell) {
      turn.tell((callbacks) => { callbacks.onServerNeedsSignIn?.(name); });
      this.toldServers.add(name);
    }
    this.serversToTell.clear();
  }

  signInToServer(name: string, remote: boolean): SignInRun | undefined {
    if (!this.isAlive()) return undefined;
    const { server, serverSignIns: ends, threadId } = this;
    return (stage) => Promise.race([
      this.hold.take().then(() => signInToCodexServer({ server, ends, name, threadId, remote }, stage)),
      this.gone.promise,
    ]);
  }

  async reconnectServer(): Promise<void> {
    this.toldServers.clear();
    if (this.isAlive()) await this.askAside('config/mcpServer/reload', {});
  }

  // --- What Codex sends --------------------------------------------------------------------------

  private async onRequest(id: CodexRequestId, method: string, params: Fields): Promise<void> {
    const { level, isNonOwner } = this.input;
    const { turn } = this;
    const inThread = threadOf(params) ?? this.threadId;
    // A helper asks under the ids of its own thread and turn.
    const isHelper = inThread !== this.threadId;
    const turnId = turnOf(params);
    const isOfTurn = turn !== undefined && !turn.stopping && (isHelper || !turnId || turnId === turn.id);
    const result = await answerCodexRequest(method, params, isOfTurn && !isNonOwner
      ? {
          callbacks: turn.callbacks,
          over: turn.over.signal,
          level,
          helperName: isHelper ? this.work.helperName(inThread) : undefined,
          changedFiles: turn.changedFiles,
          onSessionApproval: () => { this.hasSessionApproval = true; },
        }
      : undefined);
    this.server.answer(id, method, result);
  }

  private onNotice(method: string, params: Fields): void {
    const { turn } = this;
    if (method === 'account/rateLimits/updated') {
      const limits = this.limits.take(params['rateLimits']);
      if (limits) turn?.tell((callbacks) => { callbacks.onUsageLimitsUpdate?.(limits); });
      return;
    }
    if (method === 'mcpServer/oauthLogin/completed') {
      this.serverSignIns.note(params);
      return;
    }
    const inThread = threadOf(params) ?? this.threadId;
    if (method === 'mcpServer/startupStatus/updated') {
      // A thread that is being opened reports before it has told its id.
      if (!this.threadId || inThread === this.threadId) this.noteServer(params);
      return;
    }
    const isHelper = inThread !== this.threadId;
    this.work.note(method, params, inThread, isHelper);
    if (isHelper) {
      // The files a helper changes are named here, and not in its request.
      if (method === 'item/started') turn?.noteChangedFiles(record(params['item']) ?? params);
      return;
    }
    this.goal.note(method, params);
    if (method === 'thread/closed') this.hold.noteClosed();
    const turnId = turnOf(params);
    if (method === 'turn/started' && turnId) {
      this.knownTurns.began(turnId);
      // One turn follows another: the end of the one before may not have come.
      if (turn?.isBetween || (turn?.id !== undefined && turn.id !== turnId)) {
        clearTimeout(this.nextTurnTimer);
        turn.goOn(turnId);
      } else if (turn) {
        turn.name(turnId);
      } else {
        this.ownTurnStopped = this.stopOwnTurn(turnId);
      }
    }
    // Something an earlier turn left running can still report before the new one has its id.
    const isOfTurn = turn !== undefined && (!turnId || turnId === turn.id);
    if (method === 'thread/tokenUsage/updated') {
      // A notice of another turn still moves the thread's total.
      const usage = this.turnUsage.add(params, isOfTurn);
      if (!usage) return;
      if (isOfTurn) turn.noteUsage(usage);
      else this.noteUsageOutsideTurn(usage);
      return;
    }
    if (!isOfTurn || turn.isBetween || turn.endingWork) return;
    if (method === 'turn/completed') this.onTurnEnd(turn, params);
    else turn.note(method, params);
  }

  private onTurnEnd(turn: CodexTurn, params: Fields): void {
    const ended = turn.endOf(params, this.limits);
    const end = turn.stopping?.as ?? ended;
    if (end === 'done' && this.goal.isActive) {
      this.waitForNextTurn(turn);
      return;
    }
    turn.isComplete = ended === 'done' && !this.goal.isActive;
    if (turn.stopping && !turn.isComplete) void this.endWorkOf(turn).then(() => { this.settle(turn, end); });
    else this.settle(turn, end);
  }

  private noteUsageOutsideTurn(usage: DriverTurnUsage): void {
    try {
      this.input.sessionOpts.onUsageOutsideTurn?.(usage);
    } catch {
      // Its own affair.
    }
  }
}

/** What a turn or a steer hands Codex: the text and the attached pictures. */
function codexInput(text: string, attachments: readonly AttachmentRecord[] | undefined): readonly Fields[] {
  return [
    { type: 'text', text },
    ...attachedImages(attachments).map(({ mimeType, dataBase64 }) => ({ type: 'image', url: `data:${mimeType};base64,${dataBase64}` })),
  ];
}

/**
 * A year each, since Codex has no word for "never". Otherwise it stops a call after a minute, and leaves out a server
 * that did not answer at once when the thread began: these are all reached through GoodVibes, which may be busy just then.
 */
const NO_LIMITS = { startup_timeout_sec: 31_536_000, tool_timeout_sec: 31_536_000 };

/** The session's MCP servers in the form of Codex's own settings. */
function serverSettings(servers: DriverSessionOptions['mcpServers']): Fields {
  return Object.fromEntries(sanitizeMcpServers(servers).flatMap(({ id, command, env, url, headers }): Array<[string, Fields]> => {
    const [program, ...args] = command ?? [];
    if (program) return [[id, { command: program, args, ...(env && Object.keys(env).length > 0 ? { env } : {}), ...NO_LIMITS }]];
    if (url) return [[id, { url, ...(headers && Object.keys(headers).length > 0 ? { http_headers: headers } : {}), ...NO_LIMITS }]];
    return [];
  }));
}

/**
 * What a thread is told about servers, beside the user's own settings of Codex. Codex applies the keys in no
 * order, so servers of GoodVibes and the ones left out go under one key: of two, one could undo the other.
 */
function serverConfig(servers: Fields, leftOut: readonly string[]): Fields {
  if (Object.keys(servers).length > 0) {
    return { mcp_servers: { ...Object.fromEntries(leftOut.map((name) => [name, { enabled: false }])), ...servers } };
  }
  return Object.fromEntries(leftOut.map((name) => [`mcp_servers.${name}.enabled`, false]));
}

/** The model of a thread that was just opened. */
const modelIn = (opened: Fields | undefined): string | undefined => words(opened?.['model']) ?? words(record(opened?.['thread'])?.['model']);

/** The thread a message of Codex is about, wherever it names it. */
function threadOf(params: Fields): string | undefined {
  return words(params['threadId'])
    ?? words(record(params['thread'])?.['id'])
    ?? words(record(params['turn'])?.['threadId'])
    ?? words(record(params['item'])?.['threadId']);
}

function turnOf(params: Fields): string | undefined {
  return words(record(params['turn'])?.['id']) ?? words(params['turnId']);
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => { unrefTimer(setTimeout(resolve, ms)); });
}
