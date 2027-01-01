/**
 * Follows the chat of the assistant and what it has started: when it rests, and that nothing begins in it here while another
 * machine is at work in it. When that one can't be reached any more, what it was at goes on here.
 */
import {
  ASSISTANT_CHAT_ID, ASSISTANT_ELSEWHERE, isWrittenByUser, PURCHASE_TOOL, withoutMiddle,
  type ApprovalRecord, type AssistantChange, type AssistantPart, type MessageRecord, type OneUseSecretPromptRecord, type SessionEvent, type StateOfLook,
} from '@goodvibes/contracts';
import { askedWith, groupTimeOf, readRunTurn, type EndOfLeftCall } from '@goodvibes/kernel';
import type { Assistant, AssistantChat } from '@goodvibes/mod-assistant';
import type { AssistantAbility } from './assistant-availability.ts';
import type { AssistantChatCopy } from './assistant-chat-copy.ts';
import type { AssistantFiles } from './assistant-files.ts';
import type { ChannelReplies } from './channel-replies.ts';
import { MAX_SHOWN_CHARS } from './cluster-outgoing-jobs.ts';
import { askAgain, goesOnWith } from './interrupted-work-resume.ts';
import type { DaemonContext } from './daemon-context.ts';
import { stopInChat } from './chat-stop.ts';

/** These calls do nothing themselves, so nothing is lost when they end with their reply. One for an agent has begun nothing as long as it lasts. */
const ONLY_WAITS: ReadonlySet<string> = new Set(['delegate', 'delegate_wait', 'request_user_secret', 'payments_window_open']);

/** What the assistant is told of a message of the user that got no answer on another machine. */
const unanswered = (messageId: string): string => `unanswered:${messageId}`;

/** What can change what the assistant does right now, or lets it go on. */
const MOVES_IT: ReadonlySet<SessionEvent['type']> = new Set<SessionEvent['type']>([
  'turn.started', 'turn.completed', 'turn.failed', 'turn.cancelled', 'turn.suspended', 'approval.requested', 'approval.resolved', 'session.created', 'session.deleted',
]);

export class AssistantPlace implements AssistantPart {
  private readonly resting = new Set<() => void>();
  private readonly endings: (() => void)[] = [];
  /** Lets the turns in the chat begin again. */
  private letGo: (() => void) | undefined;
  /** Another machine has given texts that are to be sent to channels from here. */
  private hasTexts = false;

  constructor(
    private readonly daemon: Pick<DaemonContext, 'sink' | 'engine' | 'execution' | 'live' | 'assistantMachines' | 'cutOffWork' | 'nativeDriver' | 'idleDriverSessions' | 'programActivities'>,
    private readonly assistant: Assistant,
    /** The chat, the list and the settings, as they go to the other machines. */
    readonly copy: AssistantChatCopy,
    readonly files: AssistantFiles,
    private readonly ability: AssistantAbility,
    private readonly channelReplies: Pick<ChannelReplies, 'takeOver' | 'letGo' | 'sendWaiting'>,
    private readonly changed: () => void,
  ) {
    const { sink, assistantMachines } = daemon;
    const time = groupTimeOf(sink.db);
    copy.onFiles = (hashes) => files.await(hashes);
    copy.onTexts = () => {
      this.hasTexts = true;
      this.sendTexts();
    };
    this.endings.push(
      () => copy.dispose(),
      () => files.dispose(),
      assistantMachines.onMove(() => {
        this.hold();
        this.sendTexts();
      }),
      time.watch(),
      time.onChange(() => this.noteClock()),
      // Another machine can have set it up.
      assistant.store.onChange(() => { if (!this.letGo) this.hold(); }),
      sink.subscribe(({ event, sessionId }) => {
        if (sessionId === ASSISTANT_CHAT_ID) {
          this.noteAnswer(event);
          if (event.type === 'approval.resolved' || event.type === 'secret_prompt.resolved') queueMicrotask(() => this.leaveEnded(sessionId));
          if (event.type === 'turn.completed' && this.copy.isFromHere('message', event.assistantMessageId)) {
            queueMicrotask(() => { if (!sink.isClosed()) assistantMachines.finished(goesOnWith(sink, sessionId, event.turnId)); });
          }
        }
        if (sessionId === undefined || !MOVES_IT.has(event.type) || !this.isOfIt(event, sessionId, assistant.chat)) return;
        changed();
        // Whoever else has something to do at the end of a reply does it while the chat is still here.
        if (this.resting.size > 0) sink.whenAllTold(() => this.lookRest());
        // What it writes comes after everything that hears of this event.
        queueMicrotask(() => assistant.goOn());
      }),
    );
  }

  noteClock(): void {
    this.changed();
    // Something can be due now.
    this.assistant.goOn();
  }

  /** To be called once the part that knows the machines has this. Until it is clear where the assistant is, nothing begins. */
  begin(): void {
    this.hold();
    this.holdLooks();
  }

  /** To be called when something ends that holds the chat here. */
  lookRest(): void {
    if (this.isChatAtWork()) return;
    for (const listener of [...this.resting]) listener();
  }

  /**
   * A look that a restart has cut off goes on here, unless another machine has begun it anew meanwhile. So it waits until that
   * is known. The assistant stops it then.
   */
  private holdLooks(): void {
    const { assistantMachines, engine } = this.daemon;
    const looks = this.assistant.looksHere();
    if (looks.length === 0 || assistantMachines.isUpToDate()) return;
    const { promise: isClear, resolve } = Promise.withResolvers<void>();
    const stop = assistantMachines.onMove(() => { if (assistantMachines.isUpToDate()) end(); });
    const end = (): void => {
      stop();
      resolve();
    };
    this.endings.push(end);
    for (const lookId of looks) void engine.whileNoTurnBegins(lookId, () => isClear, () => {}).catch(() => {});
  }

  /** Once it is known what of it this machine has sent itself. */
  private sendTexts(): void {
    if (!this.hasTexts || !this.daemon.assistantMachines.isUpToDate()) return;
    this.hasTexts = false;
    this.assistant.leaveOneOfEach();
    this.channelReplies.sendWaiting();
  }

  /** The user writes something here: that answers what the assistant has written by itself since they wrote last. */
  private noteAnswer(event: SessionEvent): void {
    const isWaiting = event.type === 'queue.enqueued';
    const written = isWaiting ? { ...event.item, role: 'user' as const } : event.type === 'message.upserted' ? event.message : undefined;
    if (!written || !isWrittenByUser(written) || !this.copy.isFromHere(isWaiting ? 'queued' : 'message', written.id)) return;
    let isAbove = isWaiting;
    const before = this.daemon.sink.newestMessages(written.sessionId, (message) => {
      if (message.id !== written.id) return isAbove ? isWrittenByUser(message) : message.createdAt < written.createdAt;
      isAbove = true;
      return false;
    });
    this.assistant.hasAnswered(before.flatMap(({ id, unasked, createdAt }) => (unasked && createdAt <= written.createdAt ? [id] : [])));
  }

  private isOfIt(event: SessionEvent, sessionId: string, chat: AssistantChat | undefined): boolean {
    return event.type === 'session.deleted'
      ? this.assistant.isChat(sessionId) || this.assistant.isLook(sessionId)
      : chat !== undefined && this.daemon.engine.userSessionOf(sessionId) === chat.sessionId;
  }

  private hold(): void {
    const { chat } = this.assistant;
    const { sink, assistantMachines } = this.daemon;
    if (assistantMachines.isChatHere()) {
      if (!assistantMachines.isSure()) {
        if (chat) this.keepResting(chat.sessionId);
        return;
      }
      if (chat && sink.hasSetting(ASSISTANT_ELSEWHERE)) {
        this.takeOver(chat.sessionId);
        this.assistant.leaveOneOfEach();
        this.channelReplies.takeOver(chat.sessionId);
      }
      // What it goes on with can need a file that has just come.
      const arriving = this.letGo && this.files.atWork();
      if (arriving) void arriving.then(() => { if (assistantMachines.isChatHere()) this.letGo?.(); });
      else this.letGo?.();
      return;
    }
    if (!chat) return;
    if (!sink.hasSetting(ASSISTANT_ELSEWHERE)) sink.setSetting(ASSISTANT_ELSEWHERE, {});
    this.keepResting(chat.sessionId);
    this.copy.isElsewhere();
  }

  /** No turn begins in the chat until `letGo`. */
  private keepResting(sessionId: string): void {
    if (this.letGo) return;
    void this.daemon.engine.whileNoTurnBegins(sessionId, () => new Promise<void>((resolve) => {
      this.letGo = () => {
        this.letGo = undefined;
        resolve();
      };
    }), () => {}).catch(() => {});
  }

  /**
   * This machine is at work in the chat from now on. What went on in it on another machine, or here when GoodVibes was
   * stopped, ends as cut off and goes on here.
   */
  private takeOver(sessionId: string): void {
    const { sink, engine, assistantMachines, nativeDriver, idleDriverSessions } = this.daemon;
    // What a program here knows of the chat ends where the assistant was here last.
    void nativeDriver?.evictSession(sessionId).catch(() => {});
    void idleDriverSessions.closeOf(sessionId).catch(() => {});
    this.copy.look();
    const on = assistantMachines.cutOffFrom()?.name;
    sink.db.transaction(() => {
      const turn = readRunTurn(sink.getSetting<{ readonly turn?: unknown }>(ASSISTANT_ELSEWHERE, {}).turn);
      const reply = sink.lastMessage(sessionId, ({ role, isUnasked }) => role === 'assistant' && !isUnasked);
      sink.deleteSetting(ASSISTANT_ELSEWHERE);
      const open = this.openIn(sessionId, () => true);
      // With no other machine in the group, nothing was done yet of a reply that hasn't begun: it begins once this is over.
      const waiting = assistantMachines.where() === undefined && sink.isTurnWaiting(sessionId) ? reply?.id : undefined;
      if (reply && !this.copy.isFromHere('message', reply.id)) this.keepModel(sessionId);
      const asked = sink.endWorkOfElsewhere(
        sessionId, on === undefined ? undefined : `${on} can't be reached any more, so nothing waits for this answer`,
        waiting === undefined ? undefined : (_kind, id) => id !== waiting,
      );
      this.copy.endPrompts(() => true);
      // Should that machine have gone on after all, what it did counts.
      this.copy.look({ isLeft: true, isAnew: true });
      // When this machine has left the group, that one goes on with the assistant, and this one rests.
      if (on === undefined && this.assistant.settings.isPaused) return;
      this.goOnWith(sessionId, reply?.deliveryState === 'streaming' && reply.id !== waiting ? reply : undefined, turn, asked, on, open);
    })();
    // What the user has sent meanwhile, on any machine.
    engine.drainSessionQueue(sessionId);
  }

  /** A chat for which no model was chosen goes on with the one that has answered in it, not with what this machine would take. */
  private keepModel(sessionId: string): void {
    const { sink, engine, nativeDriver } = this.daemon;
    const session = sink.getSession(sessionId);
    const model = session?.lastUsage?.model;
    if (!nativeDriver || session?.driverId !== 'native' || session.model !== undefined || !model) return;
    if (this.ability.isModelHere(nativeDriver, model)) engine.updateSession(sessionId, { model });
  }

  /** The cards and the requests for a password that wait in the chat for an answer on these machines. */
  private openIn(sessionId: string, isOf: (origin: string | undefined) => boolean): string[] {
    const { sink } = this.daemon;
    return [...sink.listApprovals(true), ...sink.listSecretPrompts()]
      .filter((asked) => asked.sessionId === sessionId && isOf(this.copy.askedOn(asked.id))).map(({ id }) => id);
  }

  /** `open` is what waited for an answer there, and `asked` the words of it. */
  private goOnWith(
    sessionId: string, reply: MessageRecord | undefined, turn: ReturnType<typeof readRunTurn>, asked: string | undefined, on: string | undefined,
    open: readonly string[],
  ): void {
    const { sink, engine, cutOffWork, assistantMachines } = this.daemon;
    // What waits here for its turn may have had one there, or gets one on another machine that this one can't see.
    assistantMachines.tookOver(sink.listQueued(sessionId).map(({ id }) => id));
    if (reply?.turnId !== undefined) {
      const [first] = sink.partsOfReply(sessionId, reply.turnId);
      // It is read here with the whole chat.
      if (first) for (const { id } of this.writtenInto(sessionId, reply.turnId, first.id)) this.assistant.needsNoTelling(unanswered(id));
      cutOffWork.takeOver({
        ...(turn?.turnId === reply.turnId ? turn : { explicitOwnerTurn: false, beganByItself: false, isStopped: false }),
        sessionId,
        turnId: reply.turnId,
        assistantMessageId: reply.id,
        asked,
        on,
      });
    } else if (on !== undefined && asked !== undefined) {
      assistantMachines.tookOver(open);
      engine.sendMessage(sessionId, askAgain(on, asked), {
        explicitOwnerTurn: false,
        beganByItself: false,
        happened: { source: 'machine', text: `${on} can't be reached any more, and nobody can answer there` },
      });
    }
  }

  /** This machine is at work in the chat too, so only what that one was at has ended. */
  endWorkOf(origin: string): void {
    const sessionId = this.chat();
    const on = this.daemon.assistantMachines.machineOf(origin)?.name;
    if (sessionId === undefined || on === undefined) return;
    const { sink } = this.daemon;
    sink.db.transaction(() => {
      const reply = sink.listStreamingMessages(sessionId).findLast(({ id, role }) => role === 'assistant' && this.copy.writtenOn(id) === origin);
      const open = this.openIn(sessionId, (askedOn) => askedOn === origin);
      const asked = sink.endWorkOfElsewhere(
        sessionId, `${on} can't be reached any more, so nothing waits for this answer`,
        (kind, id) => (kind === 'card' ? this.copy.askedOn(id) : this.copy.writtenOn(id)) === origin,
      );
      this.copy.endPrompts((askedOn) => askedOn === origin);
      this.copy.look({ isLeft: true });
      this.goOnWith(sessionId, reply, undefined, asked, on, open);
    })();
  }

  leaveTaken(ids: ReadonlySet<string>, on: string, isOwn: (id: string) => boolean): void {
    const sessionId = this.chat();
    if (sessionId === undefined) return;
    const { sink, execution } = this.daemon;
    const turnId = this.replyAmong(sessionId, ids, isOwn);
    const isLeft = ({ id, turnId: askedIn }: { readonly id: string; readonly turnId?: string | undefined }): boolean => (
      turnId !== undefined || ids.has(id) || (askedIn !== undefined && ids.has(askedIn)));
    const cards = sink.listApprovals(true)
      .filter((card) => card.sessionId === sessionId && [undefined, this.origin].includes(this.copy.askedOn(card.id)) && isLeft(card));
    const prompts = execution?.secretPrompts.listPendingPrompts(sessionId).filter(isLeft) ?? [];
    this.leaveReply(sessionId, { turnId, cards, prompts, on, why: `${on} has gone on with this, so nothing waits for this answer any more` });
    this.daemon.live.assistantHandoff?.withdraw();
    if (turnId !== undefined) this.tellOfUnanswered(sessionId, turnId, on);
  }

  waitingFrom(ids: readonly string[]): readonly string[] {
    return this.daemon.live.assistantHandoff?.waitingFrom(ids) ?? [];
  }

  /**
   * Another machine has ended what a reply here asks the user, as this one couldn't be reached. So nobody can answer it any
   * more, and the reply is over. When none has gone on with it once the chat is here for sure, this one does.
   */
  private leaveEnded(sessionId: string): void {
    const { sink, engine, execution, assistantMachines, cutOffWork } = this.daemon;
    if (sink.isClosed()) return;
    const open = new Set(sink.listSecretPrompts().map(({ id }) => id));
    const cards = engine.endedElsewhere(sessionId);
    const prompts = (execution?.secretPrompts.listPendingPrompts(sessionId) ?? []).filter(({ id }) => !open.has(id));
    const asked = [...cards, ...prompts];
    const origin = asked[0] && this.copy.askedOn(asked[0].id);
    const activeTurnId = sink.getSession(sessionId)?.activeTurnId;
    const turnId = asked.map((one) => one.turnId).find((id) => id !== undefined && (id === activeTurnId || engine.isCutOffByPause(sessionId, id)));
    const on = (origin === undefined ? undefined : assistantMachines.machineOf(origin)?.name) ?? 'another computer';
    const turn = sink.turnAtWork(sessionId);
    this.leaveReply(sessionId, { turnId, cards, prompts, on, why: 'Nothing waits for this answer any more' });
    const reply = turnId === undefined ? undefined : sink.replyOfTurn(sessionId, turnId);
    if (turnId === undefined || !reply) return;
    cutOffWork.takeOver({
      ...(turn?.turnId === turnId ? turn : { explicitOwnerTurn: false, beganByItself: false }),
      isStopped: true,
      sessionId,
      turnId,
      assistantMessageId: reply.id,
      asked: askedWith(cards),
      on: assistantMachines.machineOf(this.origin)?.name ?? 'this computer',
      isBack: true,
    });
  }

  /** The reply here is over, and so is what it asks the user, as the chat has gone on on that other machine. The calls that run go on to their end. */
  private leaveReply(sessionId: string, { turnId, cards, prompts, on, why }: {
    readonly turnId: string | undefined;
    readonly cards: readonly ApprovalRecord[];
    readonly prompts: readonly OneUseSecretPromptRecord[];
    readonly on: string;
    readonly why: string;
  }): void {
    if (turnId === undefined && cards.length + prompts.length === 0) return;
    const { engine, execution, live, nativeDriver, idleDriverSessions } = this.daemon;
    // Once this is over, the other machine may be the one that is at work in the chat.
    this.keepResting(sessionId);
    queueMicrotask(() => this.hold());

    const endPurchases = (which: readonly string[]): void => { for (const id of which) live.activePaymentsHandle?.goesOnElsewhere(id); };
    const unsent = (): readonly string[] => live.activePaymentsHandle?.windows.unsentIn(sessionId) ?? [];
    endPurchases(turnId !== undefined ? unsent() : cards.filter(({ toolName }) => toolName === PURCHASE_TOOL).map(({ callId }) => callId));
    for (const { id } of prompts) execution?.secretPrompts.cancelSecretPrompt(id);
    if (turnId !== undefined) {
      const isOver = engine.leaveReply(sessionId, turnId, why, {
        isOnlyWaiting: ({ toolName }) => ONLY_WAITS.has(toolName),
        ended: (end) => this.tellOfCall(turnId, end, on),
      });
      if (isOver) {
        nativeDriver?.letGoOf(sessionId);
        idleDriverSessions.letGoOf(sessionId, isOver);
        void isOver.then(() => endPurchases(unsent()));
      }
    }
    engine.withdrawApprovals(new Set(cards.map(({ id }) => id)), why);
  }

  /** What the user has written into a reply here that another machine has gone on with: that one may not have it, as neither could reach the other. */
  private tellOfUnanswered(sessionId: string, turnId: string, on: string): void {
    const { assistantMachines, sink } = this.daemon;
    const parts = sink.partsOfReply(sessionId, turnId);
    // A message is answered where the reply says or does something after it. What it was only just writing has no end.
    const answer = parts.findLast(({ content, tools = [] }, at) => tools.length > 0 || (content.trim() !== '' && at < parts.length - 1)) ?? parts[0];
    const here = assistantMachines.machineOf(this.origin)?.name ?? 'this computer';
    for (const { id, content } of answer ? this.writtenInto(sessionId, turnId, answer.id) : []) {
      this.assistant.happened(unanswered(id), [
        `While you went on with your reply on ${on}, the user wrote this on ${here}, where the reply is over now, and got no answer:`,
        withoutMiddle(content, MAX_SHOWN_CHARS),
        'Answer it now.',
      ].join('\n'), { source: 'machine', text: `What you wrote on ${here} is answered here` });
    }
  }

  /** What the user has written into a reply, after this message of it. */
  private writtenInto(sessionId: string, turnId: string, after: string): MessageRecord[] {
    return this.daemon.sink.newestMessages(sessionId, ({ id }) => id === after).filter((message) => message.turnId === turnId && message.id !== after && isWrittenByUser(message));
  }

  async stop(turnId?: string): Promise<boolean> {
    const sessionId = this.chat();
    if (sessionId === undefined) return false;
    if (this.daemon.assistantMachines.isChatHere()) return stopInChat(this.daemon, sessionId, turnId);
    // What runs there now is only shown here, but a command may have been left here.
    return turnId === undefined && this.daemon.engine.endLeftReplies(sessionId);
  }

  /** The reply that is being written or is paused here, when it is one of these, is to one of these messages, or goes on with such a reply. */
  private replyAmong(sessionId: string, ids: ReadonlySet<string>, isOwn: (id: string) => boolean): string | undefined {
    const { sink, engine } = this.daemon;
    const here = sink.getSession(sessionId)?.activeTurnId ?? [...ids].find((id) => engine.isCutOffByPause(sessionId, id));
    if (here === undefined) return undefined;
    for (const id of goesOnWith(sink, sessionId, here)) {
      if (ids.has(id)) return here;
      // This machine has gone on with that one itself, so this is the newer one.
      if (id !== here && isOwn(id)) return undefined;
    }
    return undefined;
  }

  /** The machine that has gone on with the reply knows only that this call had begun. */
  private tellOfCall(turnId: string, { call, status, detail, error, output }: EndOfLeftCall, on: string): void {
    const { assistantMachines } = this.daemon;
    const here = assistantMachines.machineOf(this.origin)?.name ?? 'this computer';
    const brought = output?.text || error || detail;
    this.assistant.happened(`left:${turnId}:${call.callId}`, [
      `"${call.label}" (${call.toolName}) was still at work on ${here} when your chat went to ${on}. It is over now${status === 'error' ? ' and has failed' : ''}.`,
      brought ? `This is what it gave:\n${withoutMiddle(brought, MAX_SHOWN_CHARS)}` : 'It gave nothing.',
    ].join('\n'), { source: 'machine', text: `${status === 'error' ? 'Failed' : 'Done'} on ${here}: ${call.label}` });
  }

  dispose(): void {
    for (const end of this.endings.splice(0)) end();
    this.letGo?.();
  }

  // What the part that knows the machines asks

  chat(): string | undefined {
    return this.assistant.chat?.sessionId;
  }

  mainMachine(): string | undefined {
    return this.assistant.settings.mainMachine;
  }

  isMainChosen(): boolean {
    return this.assistant.settings.isMainChosen === true;
  }

  settings(): AssistantChange | undefined {
    return this.assistant.settingsForOthers();
  }

  async canAnswer(): Promise<boolean> {
    const chat = this.chat();
    return chat !== undefined && this.ability.canAnswerIn(chat);
  }

  get origin(): string {
    return this.assistant.store.origin;
  }

  isAtWork(): boolean {
    return this.assistant.isLooking() || (this.daemon.assistantMachines.isChatHere() && this.isChatAtWork());
  }

  isChatAtWork(): boolean {
    const { daemon: { sink, live }, assistant: { chat } } = this;
    const session = chat && sink.getSession(chat.sessionId);
    if (!session) return false;
    return session.status === 'running' || session.status === 'waiting_approval'
      // A question can stand after the reply, the user can be in its browser or asked to go there, and a purchase goes to its
      // end where it was begun.
      || sink.listApprovals(true).some(({ id, sessionId }) => sessionId === chat.sessionId && [undefined, this.origin].includes(this.copy.askedOn(id)))
      || live.activeBrowserHandle?.views.isWithUser(chat.sessionId) === true
      || live.activePaymentsHandle?.windows.isBuyingIn(chat.sessionId) === true;
  }

  askedOn(cardId: string): string | undefined {
    return this.copy.askedOn(cardId);
  }

  stateOfLook(lookId: string): StateOfLook {
    return this.assistant.stateOfLook(lookId);
  }

  onRest(listener: () => void): () => void {
    this.resting.add(listener);
    return () => { this.resting.delete(listener); };
  }

  filesLookedThrough(): Promise<void> {
    return this.files.lookThrough();
  }

  async leave(): Promise<void> {
    const chat = this.chat();
    if (chat === undefined) return;
    const { sink } = this.daemon;
    const turn = sink.turnAtWork(chat);
    this.copy.look({ isAnew: true });
    sink.setSetting(ASSISTANT_ELSEWHERE, turn ? { turn } : {});
    await this.channelReplies.letGo(chat);
    this.copy.look();
  }
}
