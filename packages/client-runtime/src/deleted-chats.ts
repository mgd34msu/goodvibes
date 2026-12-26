import type { GoodVibesClient } from './client.ts';

const MOST_AT_ONCE = 500;

/** Something an app keeps of a chat, such as what was being written in it. */
export interface KeptOfChat {
  readonly sessionId: string;
  /** The service it was written for. Undefined where a version has written it that didn't note that. */
  readonly service?: string | undefined;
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
 * What of all this is of chats that have been deleted, for an app that didn't hear of it then. The service is asked: a chat
 * that is not in the list can be on another computer.
 */
export async function keptOfDeleted<T extends KeptOfChat>(client: Asked, kept: readonly T[], hasOthers: boolean): Promise<readonly T[]> {
  const { sessions, serviceId } = client.getState();
  const there = new Set(sessions.map(({ id }) => id));
  const lost = kept.filter((one) => !there.has(one.sessionId) && isOfService(serviceId, one, hasOthers));
  const sessionIds = [...new Set(lost.map(({ sessionId }) => sessionId))];
  const deleted = new Set<string>();
  for (let from = 0; from < sessionIds.length; from += MOST_AT_ONCE) {
    const part = { sessionIds: sessionIds.slice(from, from + MOST_AT_ONCE) };
    const answer = await client.call<{ readonly deleted: readonly string[] }>('session.gone', part, { isRepeatable: true, isShown: true });
    for (const id of answer.deleted) deleted.add(id);
  }
  return lost.filter(({ sessionId }) => deleted.has(sessionId));
}
