import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { firstChars, goingOn, isPurchaseWait, PURCHASE_TOOL, PURCHASE_WAIT, type ApprovalRecord, type AssistantMachines, type BankAsksNote, type ToolActivitySummary } from '@goodvibes/contracts';
import type { EventSink, SessionEngine } from '@goodvibes/kernel';
import type { PurchaseHost } from '@goodvibes/mod-payments';
import { isStorageError } from '@goodvibes/sandbox';
import type { ChannelReplies } from './channel-replies.ts';
import type { CutOffWork } from './interrupted-work-resume.ts';
import type { DaemonLiveServices } from './daemon-context.ts';
import { answerCutOffCalls } from './model-conversation.ts';
import type { PurchaseChats } from './purchase-chats.ts';

/** What the chat was told last about each purchase, the question or that the bank asks. */
const ASKED_IN_CHAT = 'payments.askedInChat';
const MAX_ASKED = 20;

/** A call that sent an order or answered the bank and has no result, because GoodVibes ended. A program names the tool with its server in front. */
const isCutOffOrder = ({ toolName, output }: ToolActivitySummary): boolean =>
  output === undefined && (toolName.endsWith('payments_window_submit_order') || toolName.endsWith('payments_window_bank_check'));

/** What the payments module needs of the service: who decides at which level, the question to the user, and how the agent goes on. */
export function createPurchaseHost(deps: {
  readonly engine: SessionEngine;
  readonly sink: EventSink;
  readonly live: DaemonLiveServices;
  readonly channelReplies: ChannelReplies;
  readonly cutOffWork: Pick<CutOffWork, 'addResult' | 'sayFirst'>;
  readonly isUnattended: (sessionId: string) => boolean;
  readonly worksByItself: (sessionId: string) => boolean;
  readonly subscribeSetting: (key: string, listener: () => void) => () => void;
  readonly started: () => Promise<void>;
  readonly stopped: AbortSignal;
  readonly assistantMachines: Pick<AssistantMachines, 'whenClear' | 'mayBeAtItToo'>;
  readonly purchaseChats: Pick<PurchaseChats, 'linkedChats' | 'noteAsked' | 'askedIn' | 'isOneOfSeveral'>;
  readonly changed: () => void;
  /** Tells the apps that are open and the user's devices that the bank checks a payment. */
  readonly tellOfBank: (note: BankAsksNote) => void;
}): PurchaseHost {
  const { engine, sink, live } = deps;
  const isStopped = (): boolean => live.daemonStopped || sink.isClosed();
  /** The work of the assistant itself can go on on another machine. Its agents stay where they are. */
  const isAssistants = (sessionId: string): boolean => live.assistant?.isChat(sessionId) === true || live.assistant?.isLook(sessionId) === true;
  const openCards = (windowId: string): readonly ApprovalRecord[] =>
    sink.listApprovals(true).filter((card) => card.toolName === PURCHASE_TOOL && card.callId === windowId);
  const asked = (): Readonly<Record<string, string>> =>
    z.record(z.string(), z.string()).safeParse(sink.getSetting<unknown>(ASKED_IN_CHAT, {})).data ?? {};
  /**
   * Puts a question in the chat the purchase was asked for in, or else in every chat it can be answered in. When this
   * machine has none, those are the ones of the machines it is linked with. `toText` gets whether it is the only one there.
   */
  const askInChats = (sessionId: string, windowId: string, question: string, isAtBank: boolean, toText: (isOnlyOne: boolean) => string): void => {
    const askedFrom = deps.channelReplies.channelOf(sessionId);
    const own = live.channelManager?.ownerChats(askedFrom) ?? [];
    const chats = own.length > 0 ? own : deps.purchaseChats.linkedChats(askedFrom);
    if (chats.length === 0) return;
    const text = toText(!deps.purchaseChats.isOneOfSeveral(chats, isAtBank));
    const others = Object.entries(asked()).filter(([id]) => id !== windowId);
    sink.setSetting(ASKED_IN_CHAT, Object.fromEntries([...others, [windowId, question]].slice(-MAX_ASKED)));
    // Before the question goes out: whoever gets the answer has to know who waits for it.
    deps.purchaseChats.noteAsked(windowId, chats);
    for (const channelId of chats) deps.channelReplies.tell(channelId, text, windowId);
  };
  /** Says something in the chats a purchase is asked about in. */
  const tellOwner = (sessionId: string, windowId: string, text: string): void => {
    const own = live.channelManager?.ownerChats(deps.channelReplies.channelOf(sessionId)) ?? [];
    for (const channelId of own.length > 0 ? own : deps.purchaseChats.askedIn(windowId)) deps.channelReplies.tell(channelId, text);
  };
  /** A question that is put once more, as after a restart, goes to the chats only if something about it has changed. */
  const tellInChat = (sessionId: string, windowId: string, question: string, isOnlyOne: boolean): void => {
    if (isStopped() || !openCards(windowId).length) return;
    const { [windowId]: before } = asked();
    if (before === question) return;
    askInChats(sessionId, windowId, question, false, (isOnlyOneThere) =>
      `${before === undefined ? '' : 'Still open: '}${question} ${isOnlyOne && isOnlyOneThere ? 'Answer "confirm" or "decline".' : 'Several purchases are waiting, so answer in the app.'}`);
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
      tellInChat(sessionId, windowId, text, isOnlyOne);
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
    goOn: (sessionId, text, line) => {
      if (isStopped() || !sink.getSession(sessionId)) return;
      try {
        deps.channelReplies.goOn(sessionId, undefined, () => engine.sendMessage(sessionId, text, {
          explicitOwnerTurn: !deps.isUnattended(sessionId),
          beganByItself: deps.worksByItself(sessionId),
          happened: goingOn(line),
        }));
      } catch (err) {
        if (isStorageError(err)) throw err;
        // The session was closed in the meantime; the purchase keeps its state on the Payments page.
      }
    },
    chatOf: (sessionId) => engine.userSessionOf(sessionId),
    tellOfBank: ({ sessionId, windowId, payment, bank, isOnlyOne }) => {
      if (isStopped()) return;
      const readIn = engine.userSessionOf(sessionId);
      const say = (how: string): string =>
        `Your bank wants you to confirm the payment of ${payment}${bank === undefined ? '' : `. It asks at ${bank}`}. ${how} The order goes through after that.`;
      const text = say('Confirm it in your banking app, or write here what the bank asks for, such as the code it sent you.');
      engine.addLateReply(readIn, sink.getSession(readIn)?.activeTurnId ?? randomUUID(), text);
      const itsChat = `in the chat "${firstChars(sink.getSession(readIn)?.title ?? '', 80)}"`;
      if (!deps.channelReplies.isInChat(readIn)) {
        const inApp = `in the app, ${itsChat}`;
        askInChats(sessionId, windowId, text, true, (isOnlyOneThere) => say(isOnlyOne && isOnlyOneThere
          ? `Confirm it in your banking app, or write the code it sent you here. If it asks for something else, write that ${inApp}.`
          : `Confirm it in your banking app, or write what the bank asks for ${inApp}.`));
      }
      // This is read in another chat or in none.
      deps.tellOfBank({ windowId, sessionId: readIn, text: say(`Confirm it in your banking app, or write what the bank asks for, such as the code it sent you, ${itsChat}.`) });
    },
    tellByChannel: ({ id, sessionId }, text, isAnswer) => {
      if (!isStopped() && (isAnswer || !deps.channelReplies.isInChat(engine.userSessionOf(sessionId)))) tellOwner(sessionId, id, text);
    },
    tellCutOffOrders: (orders) => {
      const askedInChats = asked();
      for (const sessionId of new Set(orders.map((order) => order.sessionId))) {
        // Which call sent which of several orders can't be told any more.
        const text = orders.filter((order) => order.sessionId === sessionId).map(({ forAgent }) => forAgent).join('\n');
        answerCutOffCalls(sink, sessionId, isCutOffOrder, text);
        deps.cutOffWork.addResult(sessionId, text);
      }
      for (const { sessionId, windowId, forUser, noteTold } of orders) {
        const readIn = engine.userSessionOf(sessionId);
        deps.cutOffWork.sayFirst(readIn, sink.db.transaction(() => {
          if (deps.channelReplies.isInChat(readIn)) {
            engine.addLateReply(readIn, randomUUID(), forUser);
          } else {
            engine.addNote({ sessionId: readIn, id: `order_${windowId}`, text: forUser, tone: 'plain' });
            if (askedInChats[windowId] !== undefined) tellOwner(sessionId, windowId, forUser);
          }
          noteTold();
        }));
      }
    },
    changed: () => { if (!isStopped()) deps.changed(); },
    started: deps.started,
    goesOnHere: async (sessionId) => !isAssistants(sessionId) || await deps.assistantMachines.whenClear(deps.stopped) === undefined,
    mayBeOrderedOn: ({ sessionId, createdAt }) => (isAssistants(sessionId) ? deps.assistantMachines.mayBeAtItToo(createdAt)?.name : undefined),
    isEnding: isStopped,
  };
}
