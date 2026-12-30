/** The chat of the assistant. It is the same on all of the user's machines, so that the chats of two that didn't know of each other become one. */
export const ASSISTANT_CHAT_ID = 'assistant';

/**
 * The setting that is there while the assistant works on another machine, so that a restart leaves alone what the copy of its
 * chat shows as being done there. It holds the reply that is being written there, for the machine that takes it over.
 */
export const ASSISTANT_ELSEWHERE = 'assistant.worksElsewhere';
