/** Waits until an agent is done, for the agent that has started it, or for a program that is no chat here. */
import { unrefTimer, type SessionRecord } from '@goodvibes/contracts';
import { NOT_WAITED_FOR, type DelegateWaitRequest, type DelegateWaitResponse } from '@goodvibes/tools-core';
import { lastReplyText } from './resume-message-text.ts';
import { goesOnWithMessage, isAgentOf } from './agent-control.ts';
import type { DaemonContext } from './daemon-context.ts';

type Ended = Pick<DelegateWaitResponse, 'sessionId' | 'status' | 'content'>;

export interface AgentWait extends Omit<DelegateWaitRequest, 'parentSessionId'> {
  /** The chat that waits, or the connection of a program. Missing for an app, whose right to the agent has been checked. */
  readonly parentSessionId?: string | undefined;
  /** Called when the answer is that of an agent which has ended. Without it the assistant needn't be told of that end any more. */
  readonly onEnd?: (() => void) | undefined;
}

type Daemon = Pick<
  DaemonContext,
  'clusterBridges' | 'daemonShutdownAbort' | 'engine' | 'exposure' | 'fleet' | 'live' | 'narrowSessionCeiling' | 'policy' | 'sessionWaits' | 'sink'
>;

export async function waitForAgent(daemon: Daemon, req: AgentWait): Promise<DelegateWaitResponse> {
  const { live, sink, engine, exposure, policy, daemonShutdownAbort, narrowSessionCeiling } = daemon;
  if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
    return { sessionId: req.childSessionId, status: 'cancelled', content: '' };
  }
  const child = sink.getSession(req.childSessionId);
  if (!child) throw new Error(`Unknown child session: ${req.childSessionId}`);
  const waiting = req.parentSessionId === undefined ? undefined : sink.getSession(req.parentSessionId);
  // Security invariant: a chat may only wait for sessions that descend from it.
  if (req.parentSessionId !== undefined && !isAgentOf(daemon, req.parentSessionId, child)) {
    throw new Error(`Session "${req.childSessionId}" is not a delegated child of "${req.parentSessionId}"`);
  }
  const noteEnd = req.onEnd ?? (() => live.assistantWork?.heard(child.id));
  /** What the agent has read counts as read by the one that gets its answer. */
  const passOn = (): void => {
    if (req.parentSessionId === undefined) return;
    exposure.inherit(child.id, req.parentSessionId);
    policy.taintLedger.inherit(child.id, req.parentSessionId);
    narrowSessionCeiling(req.parentSessionId, child.id);
  };
  /** The answer the waiting agent gets. One whose machine was lost may still finish. */
  const answerOf = (status: string, content: string): string => (
    !waiting || status === 'timeout' || status === NOT_WAITED_FOR || status === 'cancelled' || status === 'deleted' ? content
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
  const chats = daemon.clusterBridges?.chats;
  // That machine can be off for days, so nobody waits for it here.
  if (chats?.awaitedBy(child.id) && !await chats.untilSent(child.id, req.signal)) {
    const line = chats.lineOf(child.id);
    if (line !== undefined) return { sessionId: child.id, status: 'waiting', content: `The agent has not gone on yet. ${line}.`, ...resolveChildWorktreeMeta() };
  }
  /** Nothing of it runs, and no message waits that it goes on with. */
  const isOver = ({ status, activeTurnId }: SessionRecord): boolean => (
    status === 'closed' || (status === 'idle' && !goesOnWithMessage(daemon, child.id))) && !activeTurnId && !engine.isCutOffByPause(child.id);
  const now = sink.isClosed() ? child : sink.getSession(child.id) ?? child;
  if (isOver(now)) {
    const last = readLastAssistant();
    const status = now.status === 'closed' && last.status !== 'completed' ? 'cancelled' : last.status;
    noteEnd();
    return { sessionId: child.id, status, content: answerOf(status, last.content), ...resolveChildWorktreeMeta() };
  }
  /** With the end of GoodVibes the agent ends too. Otherwise only the wait for it was ended. */
  const statusOnAbort = (): string => (daemonShutdownAbort.signal.aborted || live.daemonStopped ? 'cancelled' : NOT_WAITED_FOR);
  if (req.signal?.aborted || daemonShutdownAbort.signal.aborted || live.daemonStopped) {
    return {
      sessionId: child.id,
      status: statusOnAbort(),
      content: readLastAssistant().content,
      ...resolveChildWorktreeMeta(),
    };
  }
  // The end of a reply is not the end of an agent on another machine, which can go on with the next one there.
  const isElsewhere = daemon.clusterBridges?.worksElsewhere(child.id) === true;
  const untilDone = (): Promise<DelegateWaitResponse> => new Promise((resolveWait) => {
    let settled = false;
    const finish = (res: Ended, isAgentOver = true): void => {
      if (settled) return;
      settled = true;
      if (isAgentOver) noteEnd();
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
      finish({ sessionId: child.id, status: statusOnAbort(), content: readLastAssistant().content }, false);
    };
    const timer = req.timeoutMs === undefined ? undefined : setTimeout(() => {
      finish({ sessionId: child.id, status: 'timeout', content: readLastAssistant().content }, false);
    }, req.timeoutMs);
    unrefTimer(timer);
    const unsub = sink.subscribe((env) => {
      if (env.sessionId !== child.id && !(env.event.type === 'session.deleted' && env.event.sessionId === child.id)) return;
      if (isElsewhere && env.event.type.startsWith('turn.')) return;
      // The answer to what it was told meanwhile is still to come.
      if (['turn.completed', 'turn.failed', 'turn.cancelled'].includes(env.event.type) && goesOnWithMessage(daemon, child.id)) return;
      if (env.event.type === 'turn.completed') {
        finish({ sessionId: child.id, status: 'completed', content: lastReplyText(sink, child.id) });
      } else if (env.event.type === 'turn.failed') {
        finish({ sessionId: child.id, status: 'failed', content: env.event.error });
      } else if (env.event.type === 'turn.cancelled') {
        // Stopped for an instruction, it goes on with that; paused, it goes on when it is resumed.
        if (!env.event.isSteered && !env.event.isPaused) finish({ sessionId: child.id, status: 'cancelled', content: lastReplyText(sink, child.id) || env.event.partialContent });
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
        (isElsewhere && env.event.type === 'session.updated' && env.event.session.id === child.id && env.event.session.status === 'idle'
          && !goesOnWithMessage(daemon, child.id))
        || (env.event.type === 'queue.deleted' && isOver(sink.getSession(child.id) ?? child))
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
    } else if (isOver(latestChild)) {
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
