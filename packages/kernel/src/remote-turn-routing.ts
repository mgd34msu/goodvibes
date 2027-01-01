import type { MessageRecord } from '@goodvibes/contracts';

/**
 * Where a session goes on with a message: here, or on the other machine its agent has worked on, `later` when that one
 * can't be reached now. `note` is what the chat says about going on here.
 */
export type PlaceOfTurn =
  | { readonly at: 'here'; readonly note?: string | undefined }
  | { readonly at: 'there' | 'later' }
  | { readonly at: 'nowhere'; readonly why: string };

export const HERE: PlaceOfTurn = { at: 'here' };

/** A message that an agent on another machine goes on with, and the turn that its reply is to have. */
export type MessageForElsewhere = MessageRecord & { readonly turnId: string };

/** Who sent such a message, as for a turn here. */
export interface SentBy {
  readonly explicitOwnerTurn: boolean;
  readonly beganByItself: boolean;
}

/** Whoever knows the sessions whose agent works on another machine. */
export interface TurnsElsewhere {
  /** For a message that comes after `after`, with null as the first one of the chat, and without it at the end. */
  placeOf(sessionId: string, after?: string | null): PlaceOfTurn;
  /** Has the agent go on there with this message, which is in the chat already. Gives why it can't. */
  begin(message: MessageForElsewhere, by: SentBy): string | undefined;
  /** What is in the queue of this session waits for that machine. The queue is to be looked at again once it can be reached. */
  waits(sessionId: string): void;
}
