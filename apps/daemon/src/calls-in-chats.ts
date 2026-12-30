/** What a call does in its chat: what was said goes the way of a typed message, and the answers are heard as they are written. */
import { joinSpoken, noSuchChat } from '@goodvibes/contracts';
import type { ChatsOfCalls } from '@goodvibes/mod-voice';
import { requestPrincipalStorage } from './auth-principals.ts';
import { isOnlyShown } from './assistant-chat-copy.ts';
import type { DaemonContext } from './daemon-context.ts';
import { assertPrincipalCanAccessSession } from './principal-isolation.ts';

/** What `turn.steer` answers. */
interface Steered {
  readonly messageId?: string;
  readonly steeredInPlace?: boolean;
}

export function chatsOfCalls(
  daemon: Pick<DaemonContext, 'sink' | 'registry' | 'live' | 'answersInCalls' | 'answersAhead' | 'assistantMachines'>,
): ChatsOfCalls {
  const { sink, registry, live, answersInCalls, answersAhead } = daemon;
  const call = async (method: string, params: object): Promise<unknown> => {
    const answer = await registry.invoke(method, params);
    if (!answer.ok) throw new Error(answer.message);
    return answer.result;
  };
  /** For the machine the assistant works on, when that is another one: it knows nothing of the call. */
  const ofCall = (sessionId: string, isAhead = false): object =>
    (isOnlyShown(daemon, sessionId) ? { inCall: { heard: live.voice?.calls.heardOf(sessionId, isAhead) } } : {});
  let isBegunElsewhere = false;
  const send = async (sessionId: string, text: string): ReturnType<ChatsOfCalls['send']> => {
    const { messageId = '', steeredInPlace } = await call('turn.steer', { sessionId, content: text, messageId: answersInCalls.newMessage(), ...ofCall(sessionId) }) as Steered;
    return { isTakenIn: steeredInPlace === true, messageId, text };
  };
  const isIdle = (sessionId: string): boolean => {
    const session = sink.getSession(sessionId);
    return !session || (session.status === 'idle' && !session.activeTurnId);
  };
  const untilIdle = (sessionId: string): Promise<void> => new Promise((resolve) => {
    const stop = sink.subscribe((envelope) => {
      if (envelope.sessionId === sessionId) look();
    });
    const look = (): void => {
      if (!isIdle(sessionId)) return;
      stop();
      resolve();
    };
    look();
  });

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
        await untilIdle(sessionId);
        const again = await call('turn.resend', { sessionId, messageId, content: whole, newMessageId: answersInCalls.newMessage(), ...ofCall(sessionId) }) as Steered;
        return { isTakenIn: false, messageId: again.messageId ?? messageId, text: whole };
      } catch {
        // Something else has begun in the chat, or that message is gone: then it is one of its own
        return send(sessionId, more);
      }
    },
    beginAhead: (sessionId, content) => {
      isBegunElsewhere = isOnlyShown(daemon, sessionId);
      if (!isBegunElsewhere) answersAhead.begin(sessionId, content);
      // Without it the answer only comes later
      else void call('turn.ahead', { sessionId, content, ...ofCall(sessionId, true) }).catch(() => {});
    },
    dropAhead: (sessionId) => {
      answersAhead.drop(sessionId);
      if (isBegunElsewhere && isOnlyShown(daemon, sessionId)) void call('turn.ahead', { sessionId }).catch(() => {});
      isBegunElsewhere = false;
    },
    follow: (sessionId, onEvent) => {
      const session = sink.getSession(sessionId);
      if (!session) throw noSuchChat();
      assertPrincipalCanAccessSession(requestPrincipalStorage.getStore(), session);
      // The words of a reply come live first, and once more when they are stored
      const stops = [sink.subscribeLiveDelta, sink.subscribe].map((subscribe) => subscribe.call(sink, (envelope) => {
        if (envelope.sessionId === sessionId) onEvent(envelope.event);
      }));
      return () => { for (const stop of stops) stop(); };
    },
    ownVoiceOf: (sessionId) => {
      const voice = live.assistant?.isChat(sessionId) ? live.assistant.settings.voice : undefined;
      return voice ? { provider: voice.service, voice: voice.voice, speed: voice.speed } : undefined;
    },
  };
}
