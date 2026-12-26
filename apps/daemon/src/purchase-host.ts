import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { isPurchaseWait, PURCHASE_TOOL, PURCHASE_WAIT, type ApprovalRecord, type ToolActivitySummary } from '@goodvibes/contracts';
import type { EventSink, SessionEngine } from '@goodvibes/kernel';
import type { PurchaseHost } from '@goodvibes/mod-payments';
import type { ChannelReplies } from './channel-replies.ts';
import type { CutOffWork } from './cut-off-work.ts';
import type { DaemonLiveServices } from './daemon-context.ts';
import { changeFailedResult } from './model-conversation.ts';

/** The question about each purchase as the chat was told it last. */
const ASKED_IN_CHAT = 'payments.askedInChat';
const MAX_ASKED = 20;

/** A call that sent an order and has no result, because GoodVibes ended. A program names the tool with its server in front. */
const isCutOffOrder = ({ toolName, output }: ToolActivitySummary): boolean => output === undefined && toolName.endsWith('payments_window_submit_order');

/** What the payments module needs of the service: who decides at which level, the question to the user, and how the agent goes on. */
export function createPurchaseHost(deps: {
  readonly engine: SessionEngine;
  readonly sink: EventSink;
  readonly live: DaemonLiveServices;
  readonly channelReplies: ChannelReplies;
  readonly cutOffWork: Pick<CutOffWork, 'addResult' | 'sayFirst'>;
  readonly isTriggerOrigin: (sessionId: string) => boolean;
  readonly subscribeSetting: (key: string, listener: () => void) => () => void;
  readonly started: () => Promise<void>;
  /** Whether a purchase on another machine waits for an answer from the same chat. */
  readonly isOtherMachineWaiting: () => Promise<boolean>;
  readonly changed: () => void;
}): PurchaseHost {
  const { engine, sink, live } = deps;
  const isStopped = (): boolean => live.daemonStopped || sink.isClosed();
  const openCards = (windowId: string): readonly ApprovalRecord[] =>
    sink.listApprovals(true).filter((card) => card.toolName === PURCHASE_TOOL && card.callId === windowId);
  const asked = (): Readonly<Record<string, string>> =>
    z.record(z.string(), z.string()).safeParse(sink.getSetting<unknown>(ASKED_IN_CHAT, {})).data ?? {};
  /** Writes to the chat the purchase was asked for in, or else to the user's others. False when there is none. */
  const tellOwner = (sessionId: string, text: string): boolean => {
    const chats = live.channelManager?.ownerChats(deps.channelReplies.channelOf(sessionId)) ?? [];
    for (const channelId of chats) deps.channelReplies.tell(channelId, text);
    return chats.length > 0;
  };
  /**
   * The question goes to the chat the purchase was asked for in, or else to every chat it can be answered in. One that is
   * put once more, as after a restart, goes there only if something about it has changed.
   */
  const tellInChat = async (sessionId: string, windowId: string, question: string, isOnlyOne: boolean): Promise<void> => {
    const isClear = isOnlyOne && !await deps.isOtherMachineWaiting();
    if (isStopped() || !openCards(windowId).length) return;
    const { [windowId]: before, ...others } = asked();
    if (before === question) return;
    const text = `${before === undefined ? '' : 'Still open: '}${question} ${isClear ? 'Answer "confirm" or "decline".' : 'Several purchases are waiting, so answer in the app.'}`;
    if (!tellOwner(sessionId, text)) return;
    sink.setSetting(ASKED_IN_CHAT, Object.fromEntries([...Object.entries(others), [windowId, question]].slice(-MAX_ASKED)));
  };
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
    ask: async ({ sessionId, windowId, text, inReply, isOnlyOne }) => {
      const stops = engine.stopCount(sessionId);
      const answering = engine.askOwner({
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
      void tellInChat(sessionId, windowId, text, isOnlyOne);
      const answer = await answering;
      if (answer.answered) return answer.allowed ? 'confirmed' : 'declined';
      if (isStopped()) return undefined;
      const status = sink.getSession(sessionId)?.status;
      const isOver = engine.stopCount(sessionId) !== stops || status === undefined || status === 'closed' || status === 'suspended';
      return isOver ? 'stopped' : 'replyEnded';
    },
    closeQuestion: (windowId, isApproved) => {
      if (isStopped()) return;
      for (const { id } of openCards(windowId)) engine.resolveApproval(id, isApproved);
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
    tellCutOffOrders: (orders) => {
      const askedInChats = asked();
      for (const sessionId of new Set(orders.map((order) => order.sessionId))) {
        // Which call sent which of several orders can't be told any more.
        const text = orders.filter((order) => order.sessionId === sessionId).map(({ forAgent }) => forAgent).join('\n');
        const { turnId, tools = [] } = sink.listMessages(sessionId).findLast(({ role }) => role === 'assistant') ?? {};
        if (turnId !== undefined) {
          for (const { callId } of tools.filter(isCutOffOrder)) {
            sink.commit([{
              sessionId,
              event: { type: 'turn.tool_result', sessionId, turnId, callId, status: 'error', error: text, finishedAt: Date.now() },
            }]);
            changeFailedResult(sink, { sessionId, turnId }, callId, text);
          }
        }
        deps.cutOffWork.addResult(sessionId, text);
      }
      for (const { sessionId, windowId, forUser, noteTold } of orders) {
        const readIn = engine.userSessionOf(sessionId);
        deps.cutOffWork.sayFirst(readIn, sink.db.transaction(() => {
          if (deps.channelReplies.isInChat(readIn)) {
            engine.addLateReply(readIn, randomUUID(), forUser);
          } else {
            engine.addNote({ sessionId: readIn, id: `order_${windowId}`, text: forUser, tone: 'plain' });
            if (askedInChats[windowId] !== undefined) tellOwner(sessionId, forUser);
          }
          noteTold();
        }));
      }
    },
    changed: () => { if (!isStopped()) deps.changed(); },
    started: deps.started,
    isEnding: isStopped,
  };
}
