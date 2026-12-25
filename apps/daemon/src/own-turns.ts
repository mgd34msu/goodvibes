/**
 * Turns nobody typed a message for: an outside program went on by itself, or has to be told that work it
 * waits for has ended.
 */
import { randomUUID } from 'node:crypto';
import { MISSING_OWN_TURN_NOTE, ownTurnText, unrefTimer, type DriverId, type MessageRecord } from '@goodvibes/contracts';
import type { DriverOwnTurn, DriverOwnTurnContent } from '@goodvibes/driver-core';
import type { EventSink, OwnTurnOwner, OwnTurnRequest, SessionEngine, TurnExecutionContext } from '@goodvibes/kernel';
import type { ActiveDriverSessionEntry } from './daemon-context.ts';
import { programAsking } from './turn-driver.ts';

/** Before the second and last try to make the turn. */
const AGAIN_MS = 1_000;

interface AskedTurn {
  readonly sessionId: string;
  readonly driverId: DriverId;
  readonly turn: DriverOwnTurn;
}

function asRequest(messageId: string, driverId: DriverId, { reason, text }: DriverOwnTurnContent): OwnTurnRequest {
  return { messageId, driverId, reason, content: text ?? ownTurnText(reason, programAsking(driverId)) };
}

/** A message as a program reads it that was not there: the user did not say what stands for an own turn. */
export function asHistory(message: MessageRecord, reader: DriverId): MessageRecord {
  if (!message.ownTurn) return message;
  // GoodVibes' own agent is given the history as messages, in which the user and the agent take turns.
  return reader === 'native'
    ? { ...message, content: `[The user did not write this. ${message.content}]` }
    : { ...message, role: 'system' };
}

export class OwnTurns implements OwnTurnOwner {
  /** Those that have not started, by the id their message gets. */
  private readonly asked = new Map<string, AskedTurn>();
  /** Those that run, by turn. */
  private readonly running = new Map<string, DriverOwnTurn>();
  private readonly checkpoints = new Map<string, Promise<unknown>>();

  constructor(
    private readonly engine: SessionEngine,
    private readonly sink: EventSink,
    private readonly programs: ReadonlyMap<string, ActiveDriverSessionEntry>,
    private readonly isAllowed: (driverId: DriverId) => boolean,
    private readonly takeCheckpoint: (turn: { readonly sessionId: string; readonly turnId: string }) => Promise<unknown>,
  ) {
    engine.setOwnTurnOwner(this);
    sink.subscribe(({ event }) => {
      switch (event.type) {
        case 'turn.started': {
          const asked = this.asked.get(event.userMessageId);
          if (!asked) return;
          this.asked.delete(event.userMessageId);
          this.running.set(event.turnId, asked.turn);
          return;
        }
        case 'turn.completed':
        case 'turn.cancelled':
        case 'turn.failed':
          this.checkpoints.delete(event.turnId);
          // One that was stopped or failed early has not been shown what was kept for it.
          this.running.get(event.turnId)?.onDropped();
          this.running.delete(event.turnId);
          return;
        case 'session.deleted':
          for (const [messageId, { sessionId }] of this.asked) if (sessionId === event.sessionId) this.dropped(messageId);
      }
    });
  }

  begin(sessionId: string, driverId: DriverId, turn: DriverOwnTurn): void {
    const messageId = randomUUID();
    this.asked.set(messageId, { sessionId, driverId, turn });
    this.start(messageId, true);
  }

  /** The files as they were when the turn began. A program that is already at work does not wait for that. */
  checkpoint(sessionId: string, turnId: string): Promise<unknown> {
    const taken = this.checkpoints.get(turnId) ?? this.takeCheckpoint({ sessionId, turnId }).catch(() => {});
    this.checkpoints.set(turnId, taken);
    return taken;
  }

  /** The program an own turn goes on in, as it is. Without one the turn is sent to the session's program like a message. */
  programOf({ session, ownTurn, userMessageId }: TurnExecutionContext): ActiveDriverSessionEntry | undefined {
    if (!ownTurn) return undefined;
    const driverId = this.sink.getMessage(userMessageId)?.driverId ?? session.driverId;
    const entry = this.programs.get(session.id);
    const isSame = entry?.session.driverId === driverId;
    if (ownTurn.isHeld && !(isSame && entry.session.showOwnTurn)) throw new Error(this.missingText(driverId, true));
    if (isSame && (ownTurn.isHeld || entry.session.isAlive?.() !== false)) return entry;
    if (session.driverId !== driverId) throw new Error(this.missingText(driverId, false));
    return undefined;
  }

  ready(sessionId: string, waiting: OwnTurnRequest): OwnTurnRequest | undefined {
    const { messageId, driverId, reason } = waiting;
    const asked = this.asked.get(messageId);
    if (!asked) {
      // GoodVibes ended while the turn waited. What was kept of a reply is gone; a text to be sent is not.
      if (reason.isHeld) this.sayMissing(sessionId, messageId, driverId, true);
      return !reason.isHeld && this.sink.getSession(sessionId)?.driverId === driverId ? waiting : undefined;
    }
    const content = this.isAllowed(driverId) ? asked.turn.now() : undefined;
    if (!content) this.dropped(messageId);
    return content && asRequest(messageId, driverId, content);
  }

  dropped(messageId: string): void {
    const asked = this.asked.get(messageId);
    this.asked.delete(messageId);
    asked?.turn.onDropped();
  }

  private start(messageId: string, isFirstTry: boolean): void {
    const asked = this.asked.get(messageId);
    if (!asked) return;
    const { sessionId, driverId, turn } = asked;
    const content = this.isAllowed(driverId) && !this.sink.isClosed() ? turn.now() : undefined;
    if (!content) {
      this.dropped(messageId);
      return;
    }
    try {
      const started = this.engine.startOwnTurn(sessionId, asRequest(messageId, driverId, content));
      if (!started) this.dropped(messageId);
      // Its place among the running turns may have to be waited for, but the program changes files already.
      else if (started.turnId && content.reason.isHeld) void this.checkpoint(sessionId, started.turnId);
    } catch {
      if (isFirstTry) {
        unrefTimer(setTimeout(() => this.start(messageId, false), AGAIN_MS));
        return;
      }
      this.sayMissing(sessionId, messageId, driverId, content.reason.isHeld);
      this.dropped(messageId);
    }
  }

  private sayMissing(sessionId: string, messageId: string, driverId: DriverId, isHeld: boolean): void {
    try {
      this.engine.addNote({ sessionId, id: `${MISSING_OWN_TURN_NOTE}${messageId}`, tone: 'error', text: this.missingText(driverId, isHeld) });
    } catch { /* the store that fails here is the one the note would go to */ }
  }

  private missingText(driverId: DriverId, isHeld: boolean): string {
    const program = programAsking(driverId);
    return isHeld
      ? `${program} went on by itself, but what it said and did then could not be kept. It is missing here.`
      : `${program} could not be told that its work in the background has ended.`;
  }
}
