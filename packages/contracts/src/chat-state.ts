import type { SessionRecord } from './core-records.ts';
import { CHAT_IS_CLOSED } from './chunked-rpc.ts';

/** So much may stay of a chat with GoodVibes' own agent that is shortened, also when the user asked for less: a shorter summary says too little. */
export const LEAST_CHARS_TO_KEEP = 8_192;

/** Why the messages of a chat stay as they are for now, when it isn't idle. */
export function whyNotIdle({ status }: Pick<SessionRecord, 'status'>): string {
  switch (status) {
    case 'closed': return CHAT_IS_CLOSED;
    case 'waiting_approval': return 'A reply in this chat waits for your answer. Answer it and let the reply end, or stop it first.';
    case 'suspended': return 'This chat waits for something before it goes on. Let it go on first.';
    default: return 'A reply is still running in this chat. Stop it first, or wait until it has ended.';
  }
}
