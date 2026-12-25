import { unrefTimer, type EventEnvelope, type SessionRecord } from '@goodvibes/contracts';

/** A turn hangs once nothing has come from it for this long. */
const TURN_HANGS_AFTER_MS = 30 * 60_000;

export const TURN_HUNG = `stopped, because nothing came from it for ${TURN_HANGS_AFTER_MS / 60_000} minutes`;

export interface TurnHangWatch {
  /** Feed it every event of the daemon; it keeps to those of its session. */
  readonly onEnvelope: (envelope: EventEnvelope) => void;
  readonly cancel: () => void;
}

const watched = new Map<string, () => void>();

/** Something came for the session's turn that no event tells of, such as a piece of a file the model is still writing. */
export function noteSignOfLife(sessionId: string): void {
  watched.get(sessionId)?.();
}

/**
 * Notices a turn in which nothing happens any more. However long the work takes, it goes on as long as there is
 * output, a tool at work, or something it waits for: an answer of the user, a wake-up, the end of a pause, or its turn
 * among the others.
 */
export function watchForHang(options: {
  readonly sessionId: string;
  readonly getSession: (sessionId: string) => SessionRecord | undefined;
  readonly isTurnRunning: (sessionId: string) => boolean;
  readonly isPaused: (sessionId: string) => boolean;
  readonly onHang: () => void;
}): TurnHangWatch {
  const { sessionId } = options;
  const toolsAtWork = new Set<string>();
  // This clock stands still while the computer sleeps, so waking up does not look like a long silence.
  let lastSignAt = performance.now();
  const sign = (): void => { lastSignAt = performance.now(); };
  let timer: ReturnType<typeof setTimeout> | undefined;

  const waitsOrWorks = (): boolean => {
    if (toolsAtWork.size > 0 || options.isPaused(sessionId)) return true;
    const session = options.getSession(sessionId);
    if (session?.status === 'waiting_approval' || session?.status === 'suspended') return true;
    return Boolean(session?.activeTurnId) && !options.isTurnRunning(sessionId);
  };
  const check = (): void => {
    if (waitsOrWorks()) sign();
    const left = lastSignAt + TURN_HANGS_AFTER_MS - performance.now();
    if (left > 0) arm(left);
    else options.onHang();
  };
  const arm = (ms: number): void => {
    timer = setTimeout(check, ms);
    unrefTimer(timer);
  };
  arm(TURN_HANGS_AFTER_MS);
  watched.set(sessionId, sign);

  return {
    onEnvelope: (envelope) => {
      if (envelope.sessionId !== sessionId) return;
      sign();
      const { event } = envelope;
      if (event.type === 'turn.tool_call') {
        if (event.tool.status === 'running') toolsAtWork.add(event.tool.callId);
        else toolsAtWork.delete(event.tool.callId);
      } else if (event.type === 'turn.tool_result') {
        toolsAtWork.delete(event.callId);
      }
    },
    cancel: () => {
      clearTimeout(timer);
      watched.delete(sessionId);
    },
  };
}
