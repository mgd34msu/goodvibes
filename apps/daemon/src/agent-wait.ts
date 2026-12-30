/** Waits until an agent is done, for the agent that has started it, or for a program that is no chat here. */
import { unrefTimer } from '@goodvibes/contracts';
import type { DelegateWaitRequest, DelegateWaitResponse } from '@goodvibes/tools-core';
import { lastReplyText } from './after-restart.ts';
import type { DaemonContext } from './daemon-context.ts';

/** How deep an agent of an agent of an agent is looked for. */
const MAX_DEPTH = 16;

type Ended = Pick<DelegateWaitResponse, 'sessionId' | 'status' | 'content'>;

export interface AgentWait extends Omit<DelegateWaitRequest, 'parentSessionId'> {
  /** The chat that waits, or the connection of a program. Missing for an app, whose right to the agent has been checked. */
  readonly parentSessionId?: string | undefined;
}

export async function waitForAgent(daemon: DaemonContext, req: AgentWait): Promise<DelegateWaitResponse> {
  const { live, sink, engine, exposure, policy, daemonShutdownAbort, narrowSessionCeiling } = daemon;
  if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
    return { sessionId: req.childSessionId, status: 'cancelled', content: '' };
  }
  const child = sink.getSession(req.childSessionId);
  if (!child) throw new Error(`Unknown child session: ${req.childSessionId}`);
  const waiting = req.parentSessionId === undefined ? undefined : sink.getSession(req.parentSessionId);
  // Security invariant: a chat may only wait for sessions that descend from it. A program that the user has connected is
  // no chat, and what it starts descends from none.
  let isDescendant = req.parentSessionId === undefined || (!waiting && !child.parentSessionId);
  let cursor: typeof child | undefined = child;
  for (let depth = 0; depth < MAX_DEPTH && !isDescendant && cursor?.parentSessionId; depth += 1) {
    if (cursor.parentSessionId === req.parentSessionId) isDescendant = true;
    cursor = sink.getSession(cursor.parentSessionId);
  }
  if (!isDescendant) {
    throw new Error(`Session "${req.childSessionId}" is not a delegated child of "${req.parentSessionId}"`);
  }
  /** What the agent has read counts as read by the one that gets its answer. */
  const passOn = (): void => {
    if (req.parentSessionId === undefined) return;
    exposure.inherit(child.id, req.parentSessionId);
    policy.taintLedger.inherit(child.id, req.parentSessionId);
    narrowSessionCeiling(req.parentSessionId, child.id);
  };
  /** The answer the waiting agent gets. One whose machine was lost may still finish. */
  const answerOf = (status: string, content: string): string => (
    !waiting || status === 'timeout' || status === 'cancelled' || status === 'deleted' ? content
      : daemon.clusterBridges?.answerFor(waiting.id, child.id, content) ?? content
  );
  const readLastAssistant = (): { readonly content: string; readonly status: 'completed' | 'failed' | 'cancelled' } => {
    if (live.daemonStopped || sink.isClosed()) {
      return { content: '', status: 'cancelled' };
    }
    try {
      passOn();
      const last = sink.lastMessage(child.id, (m) => m.role === 'assistant');
      const status: 'completed' | 'failed' | 'cancelled' =
        last?.deliveryState === 'failed'
          ? 'failed'
          : last?.deliveryState === 'cancelled'
            ? 'cancelled'
            : 'completed';
      return { content: lastReplyText(sink, child.id), status };
    } catch {
      return { content: '', status: 'cancelled' };
    }
  };
  const resolveChildWorktreeMeta = (): Pick<DelegateWaitResponse, 'worktreePath' | 'branchName'> => {
    const currentChild = (!live.daemonStopped && !sink.isClosed() ? sink.getSession(child.id) : undefined) ?? child;
    // What it did where the waiting agent works is there already.
    if (currentChild.worktreePath && currentChild.worktreePath === waiting?.worktreePath) return {};
    return {
      ...(currentChild.worktreePath ? { worktreePath: currentChild.worktreePath } : {}),
      ...(currentChild.branchName ? { branchName: currentChild.branchName } : {}),
    };
  };
  if ((child.status === 'idle' || child.status === 'closed') && !child.activeTurnId && !engine.isCutOffByPause(child.id)) {
    const last = readLastAssistant();
    const status = child.status === 'closed' && last.status !== 'completed' ? 'cancelled' : last.status;
    live.assistantWork?.heard(child.id);
    return { sessionId: child.id, status, content: answerOf(status, last.content), ...resolveChildWorktreeMeta() };
  }
  if (req.signal?.aborted || daemonShutdownAbort.signal.aborted || live.daemonStopped) {
    return {
      sessionId: child.id,
      status: 'cancelled',
      content: readLastAssistant().content,
      ...resolveChildWorktreeMeta(),
    };
  }
  // The reply of an agent on another machine is no turn of this one.
  const isElsewhere = daemon.clusterBridges?.worksElsewhere(child.id) === true;
  const untilDone = (): Promise<DelegateWaitResponse> => new Promise((resolveWait) => {
    let settled = false;
    const finish = (res: Ended, isAgentOver = true): void => {
      if (settled) return;
      settled = true;
      if (isAgentOver) live.assistantWork?.heard(child.id);
      clearTimeout(timer);
      unsub();
      req.signal?.removeEventListener('abort', onAbort);
      daemonShutdownAbort.signal.removeEventListener('abort', onAbort);
      if (!live.daemonStopped && !sink.isClosed()) {
        try { passOn(); } catch { /* ignore if sink closed during shutdown */ }
      }
      resolveWait({ ...res, content: answerOf(res.status, res.content), ...resolveChildWorktreeMeta() });
    };
    const onAbort = (): void => {
      finish({ sessionId: child.id, status: 'cancelled', content: readLastAssistant().content }, false);
    };
    const timer = req.timeoutMs === undefined ? undefined : setTimeout(() => {
      finish({ sessionId: child.id, status: 'timeout', content: readLastAssistant().content }, false);
    }, req.timeoutMs);
    unrefTimer(timer);
    const unsub = sink.subscribe((env) => {
      if (env.sessionId !== child.id && !(env.event.type === 'session.deleted' && env.event.sessionId === child.id)) return;
      if (env.event.type === 'turn.completed') {
        finish({ sessionId: child.id, status: 'completed', content: lastReplyText(sink, child.id) });
      } else if (env.event.type === 'turn.failed') {
        finish({ sessionId: child.id, status: 'failed', content: env.event.error });
      } else if (env.event.type === 'turn.cancelled') {
        // Stopped for an instruction, it goes on with that; paused, it goes on when it is resumed.
        if (!env.event.isSteered && !env.event.isPaused) finish({ sessionId: child.id, status: 'cancelled', content: env.event.partialContent });
      } else if (env.event.type === 'session.deleted') {
        finish({ sessionId: child.id, status: 'deleted', content: '' });
      } else if (
        env.event.type === 'session.updated'
        && env.event.session.id === child.id
        && env.event.session.status === 'closed'
        && !env.event.session.activeTurnId
      ) {
        const last = readLastAssistant();
        finish({
          sessionId: child.id,
          status: last.status === 'completed' ? 'completed' : 'cancelled',
          content: last.content,
        });
      } else if (
        isElsewhere
        && env.event.type === 'session.updated'
        && env.event.session.id === child.id
        && env.event.session.status === 'idle'
      ) {
        finish({ sessionId: child.id, ...readLastAssistant() });
      }
    });
    req.signal?.addEventListener('abort', onAbort, { once: true });
    daemonShutdownAbort.signal.addEventListener('abort', onAbort, { once: true });
    if (req.signal?.aborted || daemonShutdownAbort.signal.aborted || live.daemonStopped) {
      onAbort();
      return;
    }
    const latestChild = sink.isClosed() ? undefined : sink.getSession(child.id);
    if (!latestChild) {
      finish({ sessionId: child.id, status: 'deleted', content: '' });
    } else if (
      (latestChild.status === 'idle' || latestChild.status === 'closed') && !latestChild.activeTurnId && !engine.isCutOffByPause(child.id)
    ) {
      const last = readLastAssistant();
      finish({
        sessionId: child.id,
        status: latestChild.status === 'closed' && last.status !== 'completed' ? 'cancelled' : last.status,
        content: last.content,
      });
    }
  });
  return waiting
    ? daemon.sessionWaits.whileAgentWorks(waiting.id, child.id, () => engine.whileOthersWork(waiting.id, untilDone))
    : untilDone();
}
