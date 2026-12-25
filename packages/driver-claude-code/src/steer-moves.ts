/**
 * Claude Code reads a steer once the call it is waiting for has ended. A shell command or a helper can
 * go on in the background instead, so that Claude reads the message at once.
 */
import { unrefTimer } from '@goodvibes/contracts';

const MOVABLE: ReadonlySet<string> = new Set(['Bash', 'PowerShell', 'Task', 'Agent']);
/** A message nobody typed gives a command this long to end by itself. */
const UNTYPED_WAIT_MS = 3_000;
/** Claude Code takes some seconds to know a call it has just started as one it can move. */
const RETRY_MS = 1_000;
const RETRY_WINDOW_MS = 15_000;

interface OpenCall {
  readonly messageId: string | undefined;
  readonly isMovable: boolean;
  readonly startedAt: number;
}

/** The steers Claude has not read yet: none, only ones other agents sent, or one the user typed. */
export type WaitingSteers = 'none' | 'untyped' | 'typed';

export class SteerMoves {
  /** The calls Claude waits for, in the order it made them. */
  private readonly open = new Map<string, OpenCall>();
  /** Calls being moved, with the timer of one that is still given time. */
  private readonly moving = new Map<string, ReturnType<typeof setTimeout> | undefined>();
  /** The message Claude is still writing: more calls can follow in it. */
  private writing: string | undefined;

  constructor(
    /** False while Claude Code does not know the call as one it can move. */
    private readonly moveToBackground: (callId: string) => Promise<boolean>,
    private readonly waiting: () => WaitingSteers,
  ) {}

  opened(callId: string, name: string, input: unknown, messageId: string | undefined): void {
    const isBackground = input !== null && typeof input === 'object' && 'run_in_background' in input && input.run_in_background === true;
    this.open.set(callId, { messageId, isMovable: MOVABLE.has(name) && !isBackground, startedAt: Date.now() });
    this.move();
  }

  ended(callId: string): void {
    this.open.delete(callId);
    clearTimeout(this.moving.get(callId));
    this.moving.delete(callId);
  }

  isWriting(messageId: string | undefined): void {
    this.writing = messageId;
    if (messageId === undefined) this.move();
  }

  move(): void {
    const waiting = this.waiting();
    if (waiting === 'none') return;
    for (const [callId, call] of this.open) {
      if (!call.isMovable || this.mustFinish(callId)) continue;
      const timer = this.moving.get(callId);
      if (this.moving.has(callId) && (timer === undefined || waiting === 'untyped')) continue;
      clearTimeout(timer);
      const delay = waiting === 'typed' ? 0 : call.startedAt + UNTYPED_WAIT_MS - Date.now();
      if (delay <= 0) {
        this.start(callId);
      } else {
        const next = setTimeout(() => this.start(callId), delay);
        unrefTimer(next);
        this.moving.set(callId, next);
      }
    }
  }

  private start(callId: string): void {
    this.moving.set(callId, undefined);
    void this.tryMove(callId, Date.now() + RETRY_WINDOW_MS).catch(() => this.moving.delete(callId));
  }

  private async tryMove(callId: string, until: number): Promise<void> {
    if (!this.open.has(callId) || this.waiting() === 'none' || this.mustFinish(callId)) {
      this.moving.delete(callId);
      return;
    }
    if (await this.moveToBackground(callId)) {
      this.ended(callId);
    } else if (Date.now() + RETRY_MS < until) {
      unrefTimer(setTimeout(() => {
        void this.tryMove(callId, until).catch(() => this.moving.delete(callId));
      }, RETRY_MS));
    } else {
      this.moving.delete(callId);
    }
  }

  /** Later calls of the same message may need the result of this one, and moving it would let them run without. */
  private mustFinish(callId: string): boolean {
    const messageId = this.open.get(callId)?.messageId;
    if (messageId === undefined) return false;
    if (messageId === this.writing) return true;
    const later = [...this.open].slice([...this.open.keys()].indexOf(callId) + 1);
    return later.some(([, call]) => call.messageId === messageId);
  }
}
