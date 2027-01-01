/** What a call does in its chat: what was said goes the way of a typed message, and the answers are heard as they are written. */
import { joinSpoken, noSuchChat, type AskingMachine, type SessionEvent } from '@goodvibes/contracts';
import type { ChatsOfCalls } from '@goodvibes/mod-voice';
import { requestPrincipalStorage } from './auth-principals.ts';
import { isOnlyShown } from './assistant-chat-copy.ts';
import { untilIdle } from './chat-idle.ts';
import type { DaemonContext } from './daemon-context.ts';
import { assertPrincipalCanAccessSession } from './principal-isolation.ts';

/** A question or a request for a password, as the screens show it. */
interface Card {
  readonly id: string;
  readonly sessionId: string;
  readonly elsewhere?: AskingMachine | undefined;
}

const notIn = <T extends Card>(cards: readonly T[], others: readonly Card[]): T[] => cards.filter(({ id }) => !others.some((other) => other.id === id));

/** What `turn.steer` answers. */
interface Steered {
  readonly messageId?: string;
  readonly steeredInPlace?: boolean;
}

export function chatsOfCalls(
  daemon: Pick<DaemonContext, 'agentChats' | 'sink' | 'registry' | 'live' | 'answersInCalls' | 'answersAhead' | 'assistantMachines'>,
): ChatsOfCalls {
  const { agentChats, sink, registry, live, answersInCalls, answersAhead } = daemon;
  const isElsewhere = (sessionId: string): boolean => isOnlyShown(daemon, sessionId) || agentChats.isElsewhere(sessionId);
  const call = async (method: string, params: object): Promise<unknown> => {
    const answer = await registry.invoke(method, params);
    if (!answer.ok) throw new Error(answer.message);
    return answer.result;
  };
  /** For the machine that answers, when that is another one: it knows nothing of the call. */
  const ofCall = (sessionId: string, isAhead = false): object =>
    (isElsewhere(sessionId) ? { inCall: { heard: live.voice?.calls.heardOf(sessionId, isAhead) } } : {});
  let isBegunElsewhere = false;
  const send = async (sessionId: string, text: string): ReturnType<ChatsOfCalls['send']> => {
    const { messageId = '', steeredInPlace } = await call('turn.steer', { sessionId, content: text, messageId: answersInCalls.newMessage(), ...ofCall(sessionId) }) as Steered;
    return { isTakenIn: steeredInPlace === true, messageId, text };
  };

  const canGoOn = (sessionId: string, messageId: string): boolean => {
    const waits = sink.listQueued(sessionId).at(-1);
    if (waits) return waits.id === messageId;
    const turnId = sink.getMessage(messageId)?.turnId;
    // What the assistant has written by itself meanwhile is no part of the reply
    const newest = sink.lastMessage(sessionId, (one) => one.role !== 'assistant' || turnId === undefined || one.turnId !== turnId);
    if (newest?.id !== messageId) return false;
    if (turnId === undefined || sink.getSession(sessionId)?.driverId !== 'native') return true;
    // GoodVibes' own agent answers a thought anew with its second half. When the first went into a running reply, that would end its work
    let isBefore = false;
    const before = sink.lastMessage(sessionId, ({ id }) => {
      const isIt = isBefore;
      isBefore ||= id === messageId;
      return isIt;
    });
    return before?.turnId !== turnId || sink.callsOfTurn(sessionId, turnId).length === 0;
  };

  /**
   * Hears what an agent asks that works for this chat on another machine than the one with the chat. Its cards come with those
   * of all machines, or stand here when it works here.
   */
  const followAsked = (sessionId: string, onEvent: (event: SessionEvent) => void): (() => void) => {
    const isOfAgent = (asks: string): boolean => live.assistantHandoff?.agentElsewhere(asks) === sessionId;
    const isIts = ({ sessionId: asks, elsewhere }: Card): boolean => asks === sessionId || elsewhere?.agentId === sessionId;
    let before = sink.listAskedElsewhere();
    return sink.subscribe(({ event }) => {
      switch (event.type) {
        case 'approval.requested':
        case 'approval.resolved':
          if (isOfAgent(event.approval.sessionId)) onEvent(event);
          return;
        case 'secret_prompt.requested':
          if (isOfAgent(event.prompt.sessionId)) onEvent(event);
          return;
        case 'secret_prompt.resolved':
          if (isOfAgent(event.sessionId)) onEvent(event);
          return;
        case 'approvals.elsewhere': {
          const { approvals, secretPrompts } = event;
          for (const approval of notIn(approvals, before.approvals)) if (isIts(approval)) onEvent({ type: 'approval.requested', approval });
          for (const prompt of notIn(secretPrompts, before.secretPrompts)) if (isIts(prompt)) onEvent({ type: 'secret_prompt.requested', prompt });
          for (const approval of notIn(before.approvals, approvals)) if (isIts(approval)) onEvent({ type: 'approval.resolved', approval });
          // How it has ended is only known there, and it is all the same for a call
          const ended = { status: 'cancelled', resolvedAt: Date.now() } as const;
          for (const { id, sessionId: asks } of notIn(before.secretPrompts, secretPrompts).filter(isIts)) {
            onEvent({ type: 'secret_prompt.resolved', promptId: id, sessionId: asks, ...ended });
          }
          before = event;
        }
      }
    });
  };

  return {
    canGoOn,
    send: async (sessionId, more, first) => {
      const whole = first && joinSpoken([first.text, more]);
      if (!first || !whole || !canGoOn(sessionId, first.messageId)) return send(sessionId, more);
      const { messageId } = first;
      if (sink.listQueued(sessionId).some(({ id }) => id === messageId)) {
        // Unless its turn has just come
        const isEdited = await call('queue.edit', { sessionId, itemId: messageId, content: whole }).then(() => true, () => false);
        if (isEdited) return { isTakenIn: false, messageId, text: whole };
      }
      try {
        const { messageId: sent } = await call('turn.steer', { sessionId, content: more, goesOnWith: messageId, ...ofCall(sessionId, true) }) as Steered;
        if (sent) {
          ofCall(sessionId);
          return { isTakenIn: true, messageId: sent, text: whole };
        }
        const turnId = sink.getSession(sessionId)?.activeTurnId;
        if (turnId) await call('turn.cancel', { sessionId, turnId });
        await untilIdle(sink, sessionId);
        const again = await call('turn.resend', { sessionId, messageId, content: whole, newMessageId: answersInCalls.newMessage(), ...ofCall(sessionId) }) as Steered;
        return { isTakenIn: false, messageId: again.messageId ?? messageId, text: whole };
      } catch {
        // Something else has begun in the chat, or that message is gone: then it is one of its own
        return send(sessionId, more);
      }
    },
    beginAhead: (sessionId, content) => {
      isBegunElsewhere = isElsewhere(sessionId);
      if (!isBegunElsewhere) answersAhead.begin(sessionId, content);
      // Without it the answer only comes later
      else void call('turn.ahead', { sessionId, content, ...ofCall(sessionId, true) }).catch(() => {});
    },
    dropAhead: (sessionId) => {
      answersAhead.drop(sessionId);
      if (isBegunElsewhere && isElsewhere(sessionId)) void call('turn.ahead', { sessionId }).catch(() => {});
      isBegunElsewhere = false;
    },
    follow: (sessionId, onEvent) => {
      const leave = agentChats.subscribe(sessionId, onEvent);
      const stops = leave ? [leave] : [];
      if (!leave) {
        const session = sink.getSession(sessionId);
        if (!session) throw noSuchChat();
        assertPrincipalCanAccessSession(requestPrincipalStorage.getStore(), session);
        // The words of a reply come live first, and once more when they are stored
        stops.push(...[sink.subscribeLiveDelta, sink.subscribe].map((subscribe) => subscribe.call(sink, (envelope) => {
          if (envelope.sessionId === sessionId) onEvent(envelope.event);
        })));
      }
      stops.push(followAsked(sessionId, onEvent));
      return () => { for (const stop of stops) stop(); };
    },
    ownVoiceOf: (sessionId) => {
      const voice = live.assistant?.isChat(sessionId) ? live.assistant.settings.voice : undefined;
      return voice ? { provider: voice.service, voice: voice.voice, speed: voice.speed } : undefined;
    },
  };
}
