import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { DaemonContext } from './daemon-context.ts';
import { handoffTree } from './handoff-folders.ts';

/** The sessions that wait to be moved, for the screen to show and for the next start to clear. */
const WAITING_HANDOFFS_KEY = 'handoff.waiting';
/** An agent that finishes may set its session to work again a moment later. */
const SETTLED_AFTER_MS = 750;

type WaitingHandoffs = Readonly<Record<string, { readonly to: string }>>;

interface WaitingHandoff {
  readonly to: string;
  /** Resolves to true once the session has moved, to false when it works again. */
  readonly move: () => Promise<boolean>;
  timer?: ReturnType<typeof setTimeout> | undefined;
  moving?: boolean | undefined;
}

/** Sessions that move to another computer as soon as the work in them is finished. */
export interface HandoffWaiting {
  /** Whether the session, or one that goes along with it, is at work. */
  readonly isWorking: (sessionId: string) => boolean;
  readonly moveWhenDone: (sessionId: string, to: string, move: () => Promise<boolean>) => void;
  /** Leaves the session here; false when nothing waits, or when it is on its way already. */
  readonly cancel: (sessionId: string) => boolean;
}

export function createHandoffWaiting(daemon: DaemonContext): HandoffWaiting {
  const { sink, engine } = daemon;
  const waiting = new Map<string, WaitingHandoff>();
  let unsubscribe: (() => void) | undefined;

  const note = (sessionId: string, text: string, tone: 'plain' | 'error' = 'plain'): void => {
    if (!sink.isClosed() && sink.getSession(sessionId)) engine.addNote({ sessionId, id: `handoff_${randomUUID()}`, text, tone });
  };
  const keep = (): void => {
    if (sink.isClosed()) return;
    if (waiting.size === 0) sink.deleteSetting(WAITING_HANDOFFS_KEY);
    else sink.setSetting(WAITING_HANDOFFS_KEY, Object.fromEntries([...waiting].map(([id, { to }]) => [id, { to }])) satisfies WaitingHandoffs);
  };

  const isWorking = (sessionId: string): boolean => handoffTree(sink.listSessions(), sessionId)
    .some((s) => s.status === 'running' || s.status === 'waiting_approval' || s.activeTurnId !== null);

  const forget = (sessionId: string): void => {
    clearTimeout(waiting.get(sessionId)?.timer);
    waiting.delete(sessionId);
    if (waiting.size === 0) {
      unsubscribe?.();
      unsubscribe = undefined;
    }
    keep();
  };

  const tryToMove = async (sessionId: string, handoff: WaitingHandoff): Promise<void> => {
    if (daemon.live.daemonStopped || sink.isClosed() || waiting.get(sessionId) !== handoff || handoff.moving) return;
    if (!sink.getSession(sessionId)) return forget(sessionId);
    if (isWorking(sessionId)) return;
    handoff.moving = true;
    try {
      if (!await handoff.move()) {
        handoff.moving = false;
        look(sessionId, handoff);
        return;
      }
      forget(sessionId);
      note(sessionId, `This session moved to ${handoff.to}.`);
    } catch (err) {
      if (daemon.live.daemonStopped || sink.isClosed()) return;
      forget(sessionId);
      note(sessionId, `This session could not move to ${handoff.to}: ${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  };
  const look = (sessionId: string, handoff: WaitingHandoff): void => {
    clearTimeout(handoff.timer);
    handoff.timer = setTimeout(() => void tryToMove(sessionId, handoff), SETTLED_AFTER_MS);
  };

  for (const [sessionId, { to }] of Object.entries(sink.getSetting<WaitingHandoffs>(WAITING_HANDOFFS_KEY, {}))) {
    note(sessionId, `GoodVibes was restarted before this session could move to ${to}. It is still here: send it again.`, 'error');
  }
  keep();

  return {
    isWorking,
    moveWhenDone(sessionId, to, move) {
      const before = waiting.get(sessionId);
      if (before?.moving) return;
      clearTimeout(before?.timer);
      // It moves for the person who asked for it, not for whatever finished last.
      const handoff: WaitingHandoff = { to, move: AsyncResource.bind(move) };
      waiting.set(sessionId, handoff);
      keep();
      unsubscribe ??= sink.subscribe(({ event }) => {
        if (event.type !== 'session.updated' && event.type !== 'session.deleted' && event.type !== 'turn.completed'
          && event.type !== 'turn.cancelled' && event.type !== 'turn.failed') return;
        for (const [id, pending] of waiting) look(id, pending);
      });
      if (before?.to !== to) note(sessionId, `This session moves to ${to} as soon as the work in it is finished.`);
      look(sessionId, handoff);
    },
    cancel(sessionId) {
      const handoff = waiting.get(sessionId);
      if (!handoff || handoff.moving) return false;
      forget(sessionId);
      note(sessionId, `This session does not move to ${handoff.to}.`);
      return true;
    },
  };
}
