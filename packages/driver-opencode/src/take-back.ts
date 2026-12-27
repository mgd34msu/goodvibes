/** Goes back in a conversation of OpenCode 1. Its own undo would change files as well, which GoodVibes does itself. */
import { readBoundedTextStrict } from '@goodvibes/sandbox';
import { messagePages, type OpenCodeMessage } from './message-pages.ts';
import { rewoundCopy, type RewoundCopy } from './rewound-copy.ts';
import { discardBody, encodeSafePathSegment, requestOpenCode, type OpenCodePermissionRule, type OpenCodeServer } from './session-controls.ts';

/** Few, because each brings its text along, and mostly only the newest are taken back. */
const LOOKED_AT_ONCE = 10;
const MAX_ANSWER_BYTES = 64 * 1024;

export interface TakeBackInput {
  readonly remoteSessionId: string;
  /** The first message that goes. */
  readonly messageId: string;
  readonly permission: readonly OpenCodePermissionRule[];
  /** Whether GoodVibes has what a message of the user's side says, or OpenCode wrote it. */
  readonly isKnown: (message: OpenCodeMessage) => boolean;
}

/**
 * Takes `messageId` and all that came after it out of the conversation. When the user wrote something there in OpenCode,
 * the conversation stays as it is, and a copy that ends before `messageId` goes on. Undefined when that did not work out.
 */
export async function takeBack(server: OpenCodeServer, input: TakeBackInput): Promise<RewoundCopy | undefined> {
  const encodedRemoteSessionId = encodeSafePathSegment(input.remoteSessionId, 'sessionId');
  const going = await knownFrom(server, encodedRemoteSessionId, input);
  // The first one goes last: what is left is a conversation at any time, and one that can be copied up to there.
  for (const [at, id] of going.entries()) {
    if (!await isRemoved(server, `/session/${encodedRemoteSessionId}/message/${encodeSafePathSegment(id, 'messageId')}`)) break;
    if (at === going.length - 1) return { sessionId: input.remoteSessionId, messageIds: new Map() };
  }
  // Also for an OpenCode older than 1.3, which cannot take a message out, and for one that has begun to answer the user.
  return rewoundCopy(server, { ...input, encodedRemoteSessionId });
}

/** The ids of a message and of all after it, the newest first; none when it is not there, or one of them must not go. */
async function knownFrom(server: OpenCodeServer, encodedSessionId: string, { messageId, isKnown }: TakeBackInput): Promise<readonly string[]> {
  const ids: string[] = [];
  for await (const { messages } of messagePages(server, encodedSessionId, { atOnce: LOOKED_AT_ONCE })) {
    for (const message of messages.toReversed()) {
      const { id, role } = message.info;
      if (typeof id !== 'string' || !id || (role === 'user' && !isKnown(message))) return [];
      ids.push(id);
      if (id === messageId) return ids;
    }
  }
  return [];
}

/** An OpenCode that does not know the request answers with its web page or an error. */
async function isRemoved(server: OpenCodeServer, path: string): Promise<boolean> {
  const response = await requestOpenCode(server, 'DELETE', path);
  if (!response.ok) {
    await discardBody(response);
    return false;
  }
  return (await readBoundedTextStrict(response, MAX_ANSWER_BYTES, 'The answer of OpenCode')).trim() === 'true';
}
