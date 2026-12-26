import type { DriverTurnPoint } from '@goodvibes/driver-core';
import { readBoundedJsonStrict } from '@goodvibes/sandbox';
import { messagePages } from './message-pages.ts';
import {
  discardBody,
  encodeSafePathSegment,
  requestOpenCode,
  type OpenCodePermissionRule,
  type OpenCodeServer,
} from './session-controls.ts';

const MAX_SESSION_JSON_BYTES = 1024 * 1024;

export interface RewoundCopy {
  readonly sessionId: string;
  /** From the ids of the kept messages to those of their copies. */
  readonly messageIds: ReadonlyMap<string, string>;
}

/** Turns under the ids their messages have in a copy. */
export function pointsInCopy<Point extends DriverTurnPoint>(points: readonly Point[], messageIds: ReadonlyMap<string, string>): readonly Point[] {
  const inCopy = (id: string): string => messageIds.get(id) ?? id;
  return points.map((point) => ({ ...point, nativeId: inCopy(point.nativeId), writtenIds: point.writtenIds?.map(inCopy) }));
}

/**
 * Rewinds a conversation of OpenCode 1 through a copy that ends before `messageId`. Undefined unless the copy is whole and
 * has the session's rules; the conversation itself stays as it is.
 */
export async function rewoundCopy(server: OpenCodeServer, input: {
  readonly encodedRemoteSessionId: string;
  readonly messageId: string;
  readonly permission: readonly OpenCodePermissionRule[];
}): Promise<RewoundCopy | undefined> {
  const own = await messageIdsOf(server, input.encodedRemoteSessionId);
  const kept = own?.indexOf(input.messageId) ?? -1;
  if (!own || kept < 0) return undefined;

  const forked = await requestOpenCode(server, 'POST', `/session/${input.encodedRemoteSessionId}/fork`, {
    body: { messageID: input.messageId },
  });
  if (!forked.ok) {
    await discardBody(forked);
    return undefined;
  }
  const { id } = await readBoundedJsonStrict(forked, MAX_SESSION_JSON_BYTES, 'OpenCode copy') as { readonly id?: unknown };
  const sessionId = typeof id === 'string' ? id.trim() : '';
  if (!sessionId) return undefined;
  const encodedCopyId = encodeSafePathSegment(sessionId, 'sessionId');

  const copied = await messageIdsOf(server, encodedCopyId);
  if (copied?.length !== kept) return undefined;
  // A copy starts without the rules of the session it was made from.
  const ruled = await requestOpenCode(server, 'PATCH', `/session/${encodedCopyId}`, { body: { permission: input.permission } });
  await discardBody(ruled);
  if (!ruled.ok) return undefined;
  return { sessionId, messageIds: new Map(copied.map((copiedId, index) => [own[index]!, copiedId])) };
}

/** The ids of all messages, the oldest first. Undefined when one has none. */
async function messageIdsOf(server: OpenCodeServer, encodedSessionId: string): Promise<readonly string[] | undefined> {
  const pages: unknown[][] = [];
  for await (const { messages } of messagePages(server, encodedSessionId)) pages.push(messages.map(({ info }) => info['id']));
  const ids = pages.toReversed().flat();
  return ids.every((id): id is string => typeof id === 'string' && id !== '') ? ids : undefined;
}
