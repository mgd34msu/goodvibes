import { randomUUID } from 'node:crypto';
import { isPurchaseWait, PURCHASE_TOOL, PURCHASE_WAIT } from '@goodvibes/contracts';
import type { EventSink, SessionEngine } from '@goodvibes/kernel';
import type { PurchaseHost } from '@goodvibes/mod-payments';
import type { ChannelReplies } from './channel-replies.ts';
import type { DaemonLiveServices } from './daemon-context.ts';

/** What the payments module needs of the service: who decides at which level, the question to the user, and how the agent goes on. */
export function createPurchaseHost(deps: {
  readonly engine: SessionEngine;
  readonly sink: EventSink;
  readonly live: DaemonLiveServices;
  readonly channelReplies: ChannelReplies;
  readonly isTriggerOrigin: (sessionId: string) => boolean;
  readonly subscribeSetting: (key: string, listener: () => void) => () => void;
  readonly started: () => Promise<void>;
  /** Whether a purchase on another machine waits for an answer from the same chat. */
  readonly isOtherMachineWaiting: () => Promise<boolean>;
}): PurchaseHost {
  const { engine, sink, live } = deps;
  const isStopped = (): boolean => live.daemonStopped || sink.isClosed();
  return {
    levelOf: (sessionId) => engine.effectiveAutonomyLevel(sessionId),
    waitMs: () => {
      const minutes = sink.getSetting<unknown>(PURCHASE_WAIT.key, PURCHASE_WAIT.default);
      return (isPurchaseWait(minutes) ? minutes : PURCHASE_WAIT.default) * 60_000;
    },
    timeOf: (at) => {
      const format = (timeZone?: string): string =>
        new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone }).format(at);
      try {
        return format(live.ownerProfileStore?.get()?.timezone);
      } catch {
        // The time zone in the profile is not one.
        return format();
      }
    },
    ask: async ({ sessionId, windowId, text, inReply, isOnlyOne, isRepeated }) => {
      if (!isRepeated) void deps.isOtherMachineWaiting().then((isOther) => {
        live.channelManager?.tellOwner(`${text} ${isOnlyOne && !isOther ? 'Answer "confirm" or "decline".' : 'Several purchases are waiting, so answer in the app.'}`);
      });
      const stops = engine.stopCount(sessionId);
      const answer = await engine.askOwner({
        sessionId,
        turnId: (inReply ? sink.getSession(sessionId)?.activeTurnId : undefined) ?? windowId,
        callId: windowId,
        toolName: PURCHASE_TOOL,
        riskClass: 'admin',
        summary: text,
        askedBy: 'The agent',
        scopes: ['once'],
        outlivesTurn: true,
      });
      if (answer.answered) return answer.allowed ? 'confirmed' : 'declined';
      if (isStopped()) return undefined;
      const status = sink.getSession(sessionId)?.status;
      const isOver = engine.stopCount(sessionId) !== stops || status === undefined || status === 'closed' || status === 'suspended';
      return isOver ? 'stopped' : 'replyEnded';
    },
    closeQuestion: (windowId, isApproved) => {
      if (isStopped()) return;
      for (const card of sink.listApprovals(true)) {
        if (card.toolName === PURCHASE_TOOL && card.callId === windowId) engine.resolveApproval(card.id, isApproved);
      }
    },
    onLevelChange: (listener) => {
      const stops = [
        engine.onOverridesChanged(listener),
        deps.subscribeSetting('autonomy.level', () => { listener(); }),
      ];
      return () => { for (const stop of stops) stop(); };
    },
    goOn: (sessionId, text) => {
      if (isStopped() || !sink.getSession(sessionId)) return;
      const isUsersOwn = !deps.isTriggerOrigin(sessionId) || engine.isSessionInteractiveOwner(sessionId);
      try {
        deps.channelReplies.goOn(sessionId, undefined, () => engine.sendMessage(sessionId, text, { explicitOwnerTurn: isUsersOwn }));
      } catch {
        // The session was closed in the meantime; the purchase keeps its state on the Payments page.
      }
    },
    tellUser: (sessionId, text) => {
      if (!isStopped()) engine.addLateReply(sessionId, sink.getSession(sessionId)?.activeTurnId ?? randomUUID(), text);
    },
    started: deps.started,
  };
}
