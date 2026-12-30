/** Tells when a conversation is done: not with each reply while its program still goes on by itself. */
import { unrefTimer, type SessionEvent } from '@goodvibes/contracts';
import type { EventSink } from '@goodvibes/kernel';
import type { ProgramWork } from './idle-driver-sessions.ts';

export type FinishedTurn = Extract<SessionEvent, { type: 'turn.completed' }>;

/** A program begins its reply to work that has ended within this time, or does not reply to it. */
const REPLIES_WITHIN_MS = 30_000;

interface Finished {
  readonly turn: FinishedTurn;
  /** It only told how far something is that a monitor watches. */
  readonly isProgress: boolean;
  /** The program was still at work when it ended. */
  isHeld: boolean;
  timer?: ReturnType<typeof setTimeout> | undefined;
}

export class FinishedTurns {
  /** The last turn of each session, until it is announced or another one runs. */
  private readonly bySession = new Map<string, Finished>();
  private readonly progressTurns = new Set<string>();

  constructor(
    sink: EventSink,
    private readonly announce: (turn: FinishedTurn) => void,
    /** The chat of the assistant while it works on another machine, which announces what it finishes. */
    isShownOnly: (sessionId: string) => boolean = () => false,
  ) {
    sink.subscribe(({ event, sessionId }) => {
      if (sessionId !== undefined && isShownOnly(sessionId)) return;
      switch (event.type) {
        case 'turn.started': {
          const ownTurn = sink.aboutMessage(event.userMessageId)?.ownTurn;
          if (ownTurn || this.bySession.get(event.sessionId)?.isHeld) this.drop(event.sessionId);
          if (ownTurn?.causes.every(({ result }) => result === 'update')) this.progressTurns.add(event.turnId);
          return;
        }
        case 'message.upserted': {
          const { role, ownTurn, turnId } = event.message;
          // With a message of the user's in it, the turn is the user's.
          if (role === 'user' && !ownTurn && turnId !== undefined) this.progressTurns.delete(turnId);
          return;
        }
        case 'turn.completed':
          this.drop(event.sessionId);
          this.bySession.set(event.sessionId, {
            turn: event,
            isProgress: this.progressTurns.delete(event.turnId),
            isHeld: false,
          });
          return;
        case 'turn.cancelled':
        case 'turn.failed':
          this.progressTurns.delete(event.turnId);
          return;
        case 'session.deleted':
          this.drop(event.sessionId);
      }
    });
  }

  /** Call with what the session's program is at work on, after each turn and whenever that changes. */
  look(sessionId: string, work: ProgramWork | undefined): void {
    const finished = this.bySession.get(sessionId);
    if (!finished) return;
    clearTimeout(finished.timer);
    if (work?.bringsReply || (finished.isProgress && work?.hasMonitor)) {
      finished.isHeld = true;
    } else if (finished.isHeld) {
      finished.timer = setTimeout(() => this.tell(sessionId, finished), REPLIES_WITHIN_MS);
      unrefTimer(finished.timer);
    } else {
      this.tell(sessionId, finished);
    }
  }

  /** The user has stopped what the program was still at work on, or it goes on. */
  drop(sessionId: string): void {
    clearTimeout(this.bySession.get(sessionId)?.timer);
    this.bySession.delete(sessionId);
  }

  private tell(sessionId: string, finished: Finished): void {
    this.bySession.delete(sessionId);
    this.announce(finished.turn);
  }
}
