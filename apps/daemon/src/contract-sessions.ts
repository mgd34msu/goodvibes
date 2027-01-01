import type { FleetCoordinator } from '@goodvibes/fleet';
import type { EventSink, SessionEngine } from '@goodvibes/kernel';
import type { SessionRecord } from '@goodvibes/contracts';
import type { ContractAttemptSessions } from '@goodvibes/mod-contracts';
import { GO_ON_AFTER_RESTART, leftOff, WORK_GOES_ON } from './resume-message-text.ts';
import type { ActiveDriverSessionEntry, DaemonContext } from './daemon-context.ts';

/** How long a stopped session gets to end its commands. */
const ENDS_WITHIN_MS = 10_000;

/** The sessions that work on a contract: what became of them, letting them go on, and ending them. */
export function createContractAttemptSessions(deps: {
  readonly sink: EventSink;
  readonly engine: SessionEngine;
  readonly fleet: FleetCoordinator;
  readonly daemonCtx: Pick<DaemonContext, 'markDelegatedChild' | 'whenToolsReady' | 'cutOffWork'>;
  readonly activeDriverSessions: Map<string, ActiveDriverSessionEntry>;
  readonly pausedSessions: Set<string>;
  readonly delegationDepth: ReadonlyMap<string, number>;
  /** The session that started the workflow a session works on a step of. */
  readonly workflowCallerOf: (sessionId: string) => string | undefined;
  readonly isStopped: () => boolean;
}): ContractAttemptSessions {
  const { sink, engine, fleet, daemonCtx, activeDriverSessions, pausedSessions } = deps;
  const showAtWork = (session: SessionRecord): void => {
    daemonCtx.markDelegatedChild(session.id, 1);
    fleet.upsertNode({
      id: `sub_${session.id}`,
      sessionId: session.id,
      kind: 'subagent',
      driverId: session.driverId,
      label: session.title,
      status: 'running',
      isBackgroundService: false,
    });
  };
  return {
    ready: () => daemonCtx.whenToolsReady([]),
    state: (sessionId) => {
      const session = sink.getSession(sessionId);
      if (!session || session.status === 'closed') return { at: 'gone' };
      const { stillToCome, lastReply } = leftOff(engine, session);
      if (stillToCome) return { at: 'work' };
      if (!lastReply) return { at: 'gone' };
      if (lastReply.deliveryState !== 'sent' && lastReply.deliveryState !== 'failed') return { at: 'interrupted' };
      return {
        at: 'end',
        status: lastReply.deliveryState === 'sent' ? 'completed' : 'failed',
        content: lastReply.content,
        endedAt: lastReply.updatedAt,
      };
    },
    goOn: (sessionId) => {
      const session = sink.getSession(sessionId);
      if (!session) throw new Error('Its session is gone.');
      return daemonCtx.cutOffWork.takeUp(sessionId, (continuation) => {
        showAtWork(session);
        engine.sendMessage(sessionId, GO_ON_AFTER_RESTART, { explicitOwnerTurn: false, continuation, happened: WORK_GOES_ON });
      });
    },
    isPaused: (sessionId) => pausedSessions.has(sessionId),
    // A copy of a session also has a parent, but was started by the user.
    startedBy: (sessionId) => (deps.delegationDepth.has(sessionId) ? sink.getSession(sessionId)?.parentSessionId : undefined)
      ?? deps.workflowCallerOf(sessionId),
    stop: async (sessionId) => {
      if (deps.isStopped()) return false;
      const session = sink.getSession(sessionId);
      const wasPaused = pausedSessions.delete(sessionId);
      if (!session || (!session.activeTurnId && session.status !== 'suspended' && !wasPaused)) return false;
      try {
        // Also keeps messages that wait in the session from starting it again
        fleet.interruptNode(`sub_${sessionId}`);
      } catch { /* its node has already ended */ }
      engine.cancelTurn(sessionId);
      const running = activeDriverSessions.get(sessionId);
      if (running) {
        activeDriverSessions.delete(sessionId);
        await running.session.interrupt().catch(() => {});
        await running.session.stop().catch(() => {});
      }
      const until = performance.now() + ENDS_WITHIN_MS;
      while (engine.isTurnRunning(sessionId) && performance.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return true;
    },
  };
}
