/** Follows the chat of the assistant and what it has started: when it rests, and that nothing begins here while it works on another machine. */
import type { AssistantPart, SessionEvent } from '@goodvibes/contracts';
import type { Assistant, AssistantChat } from '@goodvibes/mod-assistant';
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
    private readonly daemon: Pick<DaemonContext, 'sink' | 'engine' | 'assistantMachines'>,
    private readonly assistant: Assistant,
    changed: () => void,
  ) {
    const { sink, assistantMachines } = daemon;
    this.endings.push(
      assistantMachines.onMove(() => this.hold()),
      // Another machine can have set it up.
      assistant.store.onChange(() => { if (!this.letGo) this.hold(); }),
      sink.subscribe(({ event, sessionId }) => {
        if (sessionId === undefined || !MOVES_IT.has(event.type) || !this.isOfIt(event, sessionId, assistant.chat)) return;
        changed();
        if (!this.isAtWork()) for (const listener of [...this.resting]) listener();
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
    if (this.daemon.assistantMachines.isHere()) {
      this.letGo?.();
      return;
    }
    const { chat } = this.assistant;
    if (!chat || this.letGo) return;
    void this.daemon.engine.whileNoTurnBegins(chat.sessionId, () => new Promise<void>((resolve) => {
      this.letGo = () => {
        this.letGo = undefined;
        resolve();
      };
    }), () => {}).catch(() => {});
  }

  dispose(): void {
    for (const end of this.endings.splice(0)) end();
    this.letGo?.();
  }

  // What the part that knows the machines asks

  get copy(): AssistantPart['copy'] {
    return this.assistant.store;
  }

  chat(): string | undefined {
    return this.assistant.chat?.sessionId;
  }

  mainMachine(): string | undefined {
    return this.assistant.settings.mainMachine;
  }

  isAtWork(): boolean {
    const { chat } = this.assistant;
    const session = chat && this.daemon.sink.getSession(chat.sessionId);
    return session?.status === 'running' || session?.status === 'waiting_approval' || this.assistant.isLooking();
  }

  onRest(listener: () => void): () => void {
    this.resting.add(listener);
    return () => { this.resting.delete(listener); };
  }
}
