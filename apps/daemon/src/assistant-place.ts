/**
 * Follows the chat of the assistant and what it has started: when it rests, and that nothing begins here while it works on
 * another machine. When that one can't be reached any more, what it was at goes on here.
 */
import { ASSISTANT_ELSEWHERE, type AssistantPart, type SessionEvent } from '@goodvibes/contracts';
import { readRunTurn } from '@goodvibes/kernel';
import type { Assistant, AssistantChat } from '@goodvibes/mod-assistant';
import type { AssistantChatCopy } from './assistant-chat-copy.ts';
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
    private readonly daemon: Pick<DaemonContext, 'sink' | 'engine' | 'assistantMachines' | 'cutOffWork' | 'nativeDriver' | 'idleDriverSessions'>,
    private readonly assistant: Assistant,
    /** The chat, the list and the settings, as they go to the other machines. */
    readonly copy: AssistantChatCopy,
    changed: () => void,
  ) {
    const { sink, assistantMachines } = daemon;
    this.endings.push(
      () => copy.dispose(),
      assistantMachines.onMove(() => this.hold()),
      // Another machine can have set it up.
      assistant.store.onChange(() => { if (!this.letGo) this.hold(); }),
      sink.subscribe(({ event, sessionId }) => {
        if (sessionId === undefined || !MOVES_IT.has(event.type) || !this.isOfIt(event, sessionId, assistant.chat)) return;
        changed();
        // Whoever else has something to do at the end of a reply does it while the assistant is still here.
        if (this.resting.size > 0) sink.whenAllTold(() => this.tellRest());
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

  private tellRest(): void {
    if (this.isAtWork()) return;
    // What it does now, only the machine it is on says.
    this.copy.look();
    for (const listener of [...this.resting]) listener();
  }

  /** What a restart has cut off goes on here only when the assistant is here, so that waits until it is clear. */
  private holdLooks(): void {
    const { assistantMachines, engine } = this.daemon;
    const looks = this.assistant.looksHere();
    if (looks.length === 0 || assistantMachines.isHere()) return;
    const stop = new AbortController();
    this.endings.push(() => stop.abort());
    const isClear = assistantMachines.whenClear(stop.signal).catch(() => {});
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
    if (assistantMachines.isHere()) {
      if (chat) this.takeOver(chat.sessionId);
      this.letGo?.();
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

  /** It works here from now on. What another machine was at when it went off ends as cut off, and goes on here. */
  private takeOver(sessionId: string): void {
    const { sink, engine, assistantMachines, cutOffWork, nativeDriver, idleDriverSessions } = this.daemon;
    if (!sink.hasSetting(ASSISTANT_ELSEWHERE)) return;
    // What a program here knows of the chat ends where the assistant was here last.
    void nativeDriver?.evictSession(sessionId).catch(() => {});
    void idleDriverSessions.closeOf(sessionId).catch(() => {});
    this.copy.look();
    const from = assistantMachines.cutOffFrom();
    sink.db.transaction(() => {
      const turn = readRunTurn(sink.getSetting<{ readonly turn?: unknown }>(ASSISTANT_ELSEWHERE, {}).turn);
      const reply = sink.newestMessages(sessionId, ({ role }) => role === 'assistant')[0];
      sink.deleteSetting(ASSISTANT_ELSEWHERE);
      const asked = sink.endWorkOfElsewhere(sessionId, `${from?.name ?? 'The computer it was asked on'} can't be reached any more, so nothing waits for this answer.`);
      this.copy.endPrompts();
      // Should that machine have gone on after all, what it did counts.
      this.copy.look(true);
      if (!from || reply?.deliveryState !== 'streaming' || reply.turnId === undefined) return;
      cutOffWork.takeOver({
        ...(turn?.turnId === reply.turnId ? turn : { explicitOwnerTurn: false, beganByItself: false, isStopped: false }),
        sessionId,
        turnId: reply.turnId,
        assistantMessageId: reply.id,
        asked,
        on: from.name,
      });
    })();
    // What the user has sent meanwhile, on any machine.
    engine.drainSessionQueue(sessionId);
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

  isAtWork(): boolean {
    if (!this.daemon.assistantMachines.isHere()) return false;
    const { chat } = this.assistant;
    const session = chat && this.daemon.sink.getSession(chat.sessionId);
    return session?.status === 'running' || session?.status === 'waiting_approval' || this.assistant.isLooking();
  }

  onRest(listener: () => void): () => void {
    this.resting.add(listener);
    return () => { this.resting.delete(listener); };
  }
}
