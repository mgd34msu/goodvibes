import { isWrittenByUser, shownMessage, type MessageRecord } from '@goodvibes/contracts';

/** What one has to know of a chat to go on in it where nothing of it stands yet. */
export interface ChatSoFar {
  /** The last message of the user. */
  readonly asked: MessageRecord | undefined;
  /** The last answer that has ended, unless the user wrote something after it. */
  readonly answer: MessageRecord | undefined;
  /** The answer that is being written. */
  readonly running: MessageRecord | undefined;
  /** How many more messages and answers the chat has. */
  readonly others: number;
}

export function chatSoFar(messages: readonly MessageRecord[]): ChatSoFar {
  const running = messages.findLast(({ deliveryState }) => deliveryState === 'streaming');
  const said = messages.filter((message) => message !== running && !message.isSummary
    && (isWrittenByUser(message) || message.role === 'assistant')
    && (shownMessage(message).trim() !== '' || message.error !== undefined || (message.attachments?.length ?? 0) > 0));
  const last = said.at(-1);
  return {
    asked: said.findLast(isWrittenByUser),
    answer: last?.role === 'assistant' ? last : undefined,
    running,
    others: Math.max(said.length - (last?.role === 'assistant' && said.some(isWrittenByUser) ? 2 : 1), 0),
  };
}

/** Whether what stands there of one chat is all that would be written of the other one, as with a branch of it. */
export const isSameSoFar = (one: ChatSoFar, other: ChatSoFar): boolean =>
  one.asked?.content === other.asked?.content && one.answer?.content === other.answer?.content && one.others === other.others;
