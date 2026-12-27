import type { GoodVibesClient } from './client.ts';

const MOST_AT_ONCE = 500;

/** Something an app keeps of a chat, such as what was being written in it. */
export interface KeptOfChat {
  readonly sessionId: string;
  /** The service it was written for. Undefined where a version has written it that didn't note that. */
  readonly service?: string | undefined;
}

/** What `session.gone` says of the chats it is asked for. The others are there, or can come back. */
export interface GoneChats {
  /** The service that says so. */
  readonly serviceId?: string | undefined;
  readonly deleted: readonly string[];
  /** Not there either, without a trace of them, as after a backup from before them was imported. */
  readonly unknown: readonly string[];
}

type Asked = Pick<GoodVibesClient, 'call' | 'getState'>;

/**
 * Whether something is of the chat that the service with this id has. A backup can bring the same chat to another computer, and
 * what was written there stays when the chat is deleted here. `hasOthers` says whether the app knows other services. Nothing is
 * of a service up to 4.4.0, which doesn't say who it is.
 */
export const isOfService = (serviceId: string | undefined, { service }: Pick<KeptOfChat, 'service'>, hasOthers: boolean): boolean =>
  serviceId !== undefined && (service === serviceId || (service === undefined && !hasOthers));

/**
 * What of all this is of chats that are gone, for an app that didn't hear of it then. The service is asked: a chat that is
 * not in the list can be on another computer.
 */
export async function keptOfDeleted<T extends KeptOfChat>(client: Asked, kept: readonly T[], hasOthers: boolean): Promise<readonly T[]> {
  const { sessions, serviceId } = client.getState();
  const there = new Set(sessions.map(({ id }) => id));
  const lost = kept.filter((one) => !there.has(one.sessionId) && isOfService(serviceId, one, hasOthers));
  const sessionIds = [...new Set(lost.map(({ sessionId }) => sessionId))];
  const deleted = new Set<string>();
  const unknown = new Set<string>();
  for (let from = 0; from < sessionIds.length; from += MOST_AT_ONCE) {
    const part = { sessionIds: sessionIds.slice(from, from + MOST_AT_ONCE) };
    const answer = await client.call<GoneChats>('session.gone', part, { isRepeatable: true, isShown: true });
    // Another one has come to its address, or the app has gone to another one. That doesn't know these chats.
    if (answer.serviceId !== serviceId) return [];
    for (const id of answer.deleted) deleted.add(id);
    for (const id of answer.unknown) unknown.add(id);
  }
  // What names no service can be of one that the app has forgotten, and its chat is still there.
  return lost.filter(({ sessionId, service }) => deleted.has(sessionId) || (service !== undefined && unknown.has(sessionId)));
}
