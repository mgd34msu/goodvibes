/**
 * Answers that are begun while somebody on a call is perhaps only pausing, when that is switched on. Nothing of one is
 * shown, spoken, stored or done. The turn of the message takes it over once the thought is over, and it is dropped when the
 * person goes on. What a dropped one has used counts.
 */
import { randomUUID } from 'node:crypto';
import type { SessionRecord } from '@goodvibes/contracts';
import { workForSession, type DriverTurnUsage } from '@goodvibes/driver-core';
import type { AnswerAhead } from '@goodvibes/driver-native';
import type { EventSink, TurnExecutionContext } from '@goodvibes/kernel';

/** What a message has brought back of memory and knowledge. It counts as told once the message has gone out. */
export interface Recalled {
  readonly block: string;
  readonly told: (turnId: string) => void;
}

/** One that was begun. */
export class BegunAhead {
  private readonly stopped = new AbortController();
  recalled: Recalled | undefined;
  answer: AnswerAhead | undefined;
  /** The model that is asked. */
  model: string | undefined;

  /** @param after the last message of the chat, which it comes after */
  constructor(readonly session: SessionRecord, readonly text: string, readonly after: string | undefined) {}

  get signal(): AbortSignal {
    return this.stopped.signal;
  }

  stop(): void {
    this.stopped.abort();
  }
}

export interface AheadOfTurns {
  /** Does all that comes before a model is asked, and asks it. */
  readonly begin: (turn: TurnExecutionContext, one: BegunAhead) => Promise<void>;
  /** A hook may refuse or change a message before a model gets it, and nothing goes past it. */
  readonly hasHooks: () => boolean;
  readonly bookUsage: (one: BegunAhead, usage: DriverTurnUsage) => void;
}

export class AnswersAhead {
  /** By their chats. */
  private readonly begun = new Map<string, BegunAhead>();
  /** By their chats too: settles when a model is asked, or when none will be. */
  private readonly beginning = new Map<string, Promise<void>>();
  /** Set by what runs the turns. */
  turns: AheadOfTurns | undefined;

  constructor(private readonly sink: EventSink) {}

  begin(sessionId: string, text: string): void {
    const session = this.sink.getSession(sessionId);
    const isFree = session?.status === 'idle' && !session.activeTurnId && session.driverId === 'native' && this.sink.listQueued(sessionId).length === 0;
    if (!session || !isFree || !this.turns || this.turns.hasHooks()) {
      this.drop(sessionId);
      return;
    }
    const after = this.lastOf(session);
    const before = this.begun.get(sessionId);
    if (before?.text === text && before.after === after) return;
    this.drop(sessionId);
    const one = new BegunAhead(session, text, after);
    this.begun.set(sessionId, one);
    const turn: TurnExecutionContext = {
      session,
      turnId: randomUUID(),
      userMessageId: randomUUID(),
      assistantMessageId: randomUUID(),
      prompt: text,
      options: session.options,
      explicitOwnerTurn: true,
      signal: one.signal,
    };
    const { turns } = this;
    // Two at once would open the same conversation. Its turn has the same problem as this one, and says so.
    const isReady: Promise<void> = this.untilReady(sessionId)
      .then(() => (one.signal.aborted ? undefined : workForSession(sessionId, () => turns.begin(turn, one))))
      .catch(() => {})
      .finally(() => { if (this.beginning.get(sessionId) === isReady) this.beginning.delete(sessionId); });
    this.beginning.set(sessionId, isReady);
  }

  private async untilReady(sessionId: string): Promise<void> {
    await this.beginning.get(sessionId);
  }

  /** The message its turn would come after. */
  private lastOf({ id, activeLeafId }: SessionRecord): string | undefined {
    const leaf = activeLeafId === undefined ? undefined : this.sink.aboutMessage(activeLeafId);
    return leaf?.sessionId === id ? activeLeafId : this.sink.lastMessage(id)?.id;
  }

  drop(sessionId: string): void {
    const one = this.begun.get(sessionId);
    if (!one) return;
    this.begun.delete(sessionId);
    void this.end(one);
  }

  /** The one that was begun for this turn, once its model is asked. */
  async takeFor({ session, prompt, userMessageId, attachments, continuation, ownTurn }: TurnExecutionContext): Promise<BegunAhead | undefined> {
    const one = this.begun.get(session.id);
    const isPlain = !attachments?.length && !continuation && !ownTurn;
    const isIt = isPlain && one?.text === prompt && one.after === this.sink.aboutMessage(userMessageId)?.parentId;
    if (isIt) this.begun.delete(session.id);
    else this.drop(session.id);
    await this.untilReady(session.id);
    return isIt ? one : undefined;
  }

  /** Its turn is over, or it has none. */
  async end(one: BegunAhead): Promise<void> {
    one.stop();
    await this.untilReady(one.session.id);
    const usage = await one.answer?.drop();
    if (usage && !this.sink.isClosed()) this.turns?.bookUsage(one, usage);
  }
}
