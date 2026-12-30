/**
 * Follows the chat of the assistant and what it has started: when it rests, and that nothing begins in it here while another
 * machine is at work in it. When that one can't be reached any more, what it was at goes on here.
 */
import { ASSISTANT_ELSEWHERE, type AssistantPart, type MessageRecord, type SessionEvent, type StateOfLook } from '@goodvibes/contracts';
import { readRunTurn } from '@goodvibes/kernel';
import type { Assistant, AssistantChat } from '@goodvibes/mod-assistant';
import type { AssistantAbility } from './assistant-ability.ts';
import type { AssistantChatCopy } from './assistant-chat-copy.ts';
import type { AssistantFiles } from './assistant-files.ts';
import type { ChannelReplies } from './channel-replies.ts';
import { askAgain } from './cut-off-work.ts';
import type { DaemonContext } from './daemon-context.ts';

/** What can change what the assistant does right now, or lets it go on. */
const MOVES_IT: ReadonlySet<SessionEvent['type']> = new Set<SessionEvent['type']>([
  'turn.started', 'turn.completed', 'turn.failed', 'turn.cancelled', 'turn.suspended', 'approval.requested', 'approval.resolved', 'session.created', 'session.deleted',
]);

export class AssistantPlace implements AssistantPart {
  private readonly resting = new Set<() => void>();
  private readonly endings: (() => void)[] = [];
  /** Lets the turns in the chat begin again. */
  private letGo: (() => void) | undefined;

  constructor(
    private readonly daemon: Pick<DaemonContext, 'sink' | 'engine' | 'live' | 'assistantMachines' | 'cutOffWork' | 'nativeDriver' | 'idleDriverSessions'>,
    private readonly assistant: Assistant,
    /** The chat, the list and the settings, as they go to the other machines. */
    readonly copy: AssistantChatCopy,
    readonly files: AssistantFiles,
    private readonly ability: AssistantAbility,
    private readonly channelReplies: Pick<ChannelReplies, 'takeOver' | 'letGo' | 'sendWaiting'>,
    changed: () => void,
  ) {
    const { sink, assistantMachines } = daemon;
    copy.onFiles = (hashes) => files.await(hashes);
    copy.onTexts = () => channelReplies.sendWaiting();
    this.endings.push(
      () => copy.dispose(),
      () => files.dispose(),
      assistantMachines.onMove(() => this.hold()),
      // Another machine can have set it up.
      assistant.store.onChange(() => { if (!this.letGo) this.hold(); }),
      sink.subscribe(({ event, sessionId }) => {
        if (sessionId === undefined || !MOVES_IT.has(event.type) || !this.isOfIt(event, sessionId, assistant.chat)) return;
        changed();
        // Whoever else has something to do at the end of a reply does it while the chat is still here.
        if (this.resting.size > 0) sink.whenAllTold(() => this.lookRest());
        // What it writes comes after everything that hears of this event.
        queueMicrotask(() => assistant.goOn());
      }),
    );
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

  private isOfIt(event: SessionEvent, sessionId: string, chat: AssistantChat | undefined): boolean {
    return event.type === 'session.deleted'
      ? this.assistant.isChat(sessionId) || this.assistant.isLook(sessionId)
      : chat !== undefined && this.daemon.engine.userSessionOf(sessionId) === chat.sessionId;
  }

  private hold(): void {
    const { chat } = this.assistant;
    const { sink, engine, assistantMachines } = this.daemon;
    if (assistantMachines.isChatHere()) {
      if (chat && sink.hasSetting(ASSISTANT_ELSEWHERE)) {
        this.takeOver(chat.sessionId);
        this.channelReplies.takeOver(chat.sessionId);
      }
      // What it goes on with can need a file that has just come.
      const arriving = this.letGo && this.files.atWork();
      if (arriving) void arriving.then(() => { if (assistantMachines.isChatHere()) this.letGo?.(); });
      else this.letGo?.();
      return;
    }
    if (!chat || this.letGo) return;
    if (!sink.hasSetting(ASSISTANT_ELSEWHERE)) sink.setSetting(ASSISTANT_ELSEWHERE, {});
    void engine.whileNoTurnBegins(chat.sessionId, () => new Promise<void>((resolve) => {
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
      const asked = sink.endWorkOfElsewhere(sessionId, on === undefined ? undefined : `${on} can't be reached any more, so nothing waits for this answer`);
      this.copy.endPrompts(() => true);
      // Should that machine have gone on after all, what it did counts.
      this.copy.look({ isLeft: true, isAnew: true });
      // When this machine has left the group, that one goes on with the assistant, and this one rests.
      if (on === undefined && this.assistant.settings.isPaused) return;
      this.goOnWith(sessionId, reply?.deliveryState === 'streaming' ? reply : undefined, turn, asked, on);
    })();
    // What the user has sent meanwhile, on any machine.
    engine.drainSessionQueue(sessionId);
  }

  private goOnWith(sessionId: string, reply: MessageRecord | undefined, turn: ReturnType<typeof readRunTurn>, asked: string | undefined, on: string | undefined): void {
    const { engine, cutOffWork } = this.daemon;
    if (reply?.turnId !== undefined) {
      cutOffWork.takeOver({
        ...(turn?.turnId === reply.turnId ? turn : { explicitOwnerTurn: false, beganByItself: false, isStopped: false }),
        sessionId,
        turnId: reply.turnId,
        assistantMessageId: reply.id,
        asked,
        on,
      });
    } else if (on !== undefined && asked !== undefined) {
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
      const asked = sink.endWorkOfElsewhere(
        sessionId, `${on} can't be reached any more, so nothing waits for this answer`,
        (kind, id) => (kind === 'card' ? this.copy.askedOn(id) : this.copy.writtenOn(id)) === origin,
      );
      this.copy.endPrompts((askedOn) => askedOn === origin);
      this.copy.look({ isLeft: true });
      this.goOnWith(sessionId, reply, undefined, asked, on);
    })();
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
