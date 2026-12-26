/** Where a chat stands in the list: pinned above the others, or only among the archived ones. The service keeps it for all apps. */
import type { SessionRecord } from '@goodvibes/contracts';
import type { ProgramRpcCall } from './program-models.ts';

export interface ChatPlace {
  readonly pinned?: boolean | undefined;
  readonly archived?: boolean | undefined;
}

/** Pins or archives a chat, or takes that back. An older service answers as if it had done it. */
export async function placeChat(call: ProgramRpcCall, sessionId: string, place: ChatPlace): Promise<void> {
  const told = await call('session.update', { sessionId, ...place }) as SessionRecord;
  if ((place.pinned && !told.pinned) || (place.archived && !told.archived)) {
    throw new Error('GoodVibes on that computer is too old to keep this. Update it there first.');
  }
}
