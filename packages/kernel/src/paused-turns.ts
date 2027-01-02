/** The turns that a pause cut off: stored, so that they also go on when their session is resumed after a restart. */
import type { EventSink } from './event-sink.ts';
import type { GivenSettings } from './settings-of-run.ts';

/** What a session hears when it goes on with work that a pause cut off. */
export const GO_ON_AFTER_PAUSE =
  'You were paused while you worked on this. Go on from where you stopped, and do not do again what is already done.';

export interface PausedTurn {
  readonly turnId: string;
  readonly explicitOwnerTurn: boolean;
  /** No person had asked for it. Not known of one that was paused up to version 4.4.0. */
  readonly beganByItself?: boolean | undefined;
  /** The settings that the run had which it is for. */
  readonly settings?: GivenSettings | undefined;
  /** The message in the queue it goes on with, sent into the session while it was paused. */
  readonly instructionId?: string | undefined;
}

export class PausedTurns {
  private static readonly KEY = 'fleet.pausedTurns';
  private readonly bySession: Map<string, PausedTurn>;

  constructor(private readonly sink: EventSink, pausedSessions: Iterable<string> = []) {
    if (sink.hasSetting(PausedTurns.KEY)) {
      this.bySession = new Map(Object.entries(sink.getSetting<Record<string, PausedTurn>>(PausedTurns.KEY, {})));
      return;
    }
    this.bySession = new Map([...pausedSessions].flatMap((sessionId) => {
      const turnId = turnCutOffEarlier(sink, sessionId);
      return turnId ? [[sessionId, { turnId, explicitOwnerTurn: false }]] : [];
    }));
    this.save();
  }

  get(sessionId: string): PausedTurn | undefined {
    return this.bySession.get(sessionId);
  }

  /** Whether this is the turn of the session that a pause cuts off. */
  has(sessionId: string, turnId: string): boolean {
    return this.bySession.get(sessionId)?.turnId === turnId;
  }

  set(sessionId: string, turn: PausedTurn): void {
    this.bySession.set(sessionId, turn);
    this.save();
  }

  take(sessionId: string): PausedTurn | undefined {
    const turn = this.bySession.get(sessionId);
    if (turn) {
      this.bySession.delete(sessionId);
      this.save();
    }
    return turn;
  }

  private save(): void {
    if (!this.sink.isClosed()) this.sink.setSetting(PausedTurns.KEY, Object.fromEntries(this.bySession));
  }
}

/**
 * Up to version 4.4.0 it was not written down what a pause cut off. The node of the session changed when it was paused, so
 * a reply that ended after that was cut off by the pause, and one that had ended before was stopped by the user.
 */
function turnCutOffEarlier(sink: EventSink, sessionId: string): string | undefined {
  const pausedAt = sink.listFleetNodes().find((node) => node.id === `session:${sessionId}`)?.updatedAt;
  const reply = sink.lastMessage(sessionId, (message) => message.role === 'assistant');
  return pausedAt !== undefined && reply?.deliveryState === 'cancelled' && reply.updatedAt >= pausedAt ? reply.turnId : undefined;
}
