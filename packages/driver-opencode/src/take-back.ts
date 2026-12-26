/** Goes back in a conversation of OpenCode 1. Its own undo would change files as well, which GoodVibes does itself. */
import { readBoundedTextStrict } from '@goodvibes/sandbox';
import { messagePages } from './message-pages.ts';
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
}

/**
 * Takes `messageId` and all that came after it out of the conversation. Undefined when that did not work out: then the
 * conversation may only be used again from an earlier message.
 */
export async function takeBack(server: OpenCodeServer, input: TakeBackInput): Promise<RewoundCopy | undefined> {
  const encodedRemoteSessionId = encodeSafePathSegment(input.remoteSessionId, 'sessionId');
  const going = await messagesFrom(server, encodedRemoteSessionId, input.messageId);
  if (!going) return undefined;
  let gone = 0;
  // The newest first, so that what is left is a conversation at any time.
  for (const id of going) {
    if (!await isRemoved(server, `/session/${encodedRemoteSessionId}/message/${encodeSafePathSegment(id, 'messageId')}`)) break;
    gone += 1;
  }
  if (gone === going.length) return { sessionId: input.remoteSessionId, messageIds: new Map() };
  // One older than 1.3 cannot take a message out, but copy the conversation up to it. That takes long for a long one.
  return gone === 0 ? rewoundCopy(server, { ...input, encodedRemoteSessionId }) : undefined;
}

/** The ids of a message and of all after it, the newest first. Undefined when the conversation does not have it. */
async function messagesFrom(server: OpenCodeServer, encodedSessionId: string, messageId: string): Promise<readonly string[] | undefined> {
  const ids: string[] = [];
  for await (const { messages } of messagePages(server, encodedSessionId, { atOnce: LOOKED_AT_ONCE })) {
    for (const { info } of messages.toReversed()) {
      const { id } = info;
      if (typeof id !== 'string' || !id) return undefined;
      ids.push(id);
      if (id === messageId) return ids;
    }
  }
  return undefined;
}

/** An OpenCode that does not know the request answers with its web page or an error. */
async function isRemoved(server: OpenCodeServer, path: string): Promise<boolean> {
  const response = await requestOpenCode(server, 'DELETE', path);
  if (!response.ok) {
    await discardBody(response);
    return false;
  }
  return (await readBoundedTextStrict(response, MAX_ANSWER_BYTES, 'OpenCode answer')).trim() === 'true';
}
