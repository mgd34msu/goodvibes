/** For a connection that may not do everything: what the apps say there, and when they know that it is one. */
import type { LimitedRights } from '@goodvibes/contracts';
import type { GoodVibesClient } from './client.ts';
import type { ClientRuntimeState } from './state-reducer.ts';

export const limitedLine = (rights: LimitedRights): string =>
  rights === 'chats' ? 'This connection may only use the chats.' : 'This connection may only use its own projects.';

/** The state once the service has sent it. A connection is there a moment before that, when its rights aren't known yet. */
export function whenLoaded(client: Pick<GoodVibesClient, 'getState' | 'subscribeState'>): Promise<ClientRuntimeState> {
  return new Promise((resolve) => {
    const look = (): void => {
      const state = client.getState();
      if (state.isLoaded === false) return;
      unsubscribe();
      resolve(state);
    };
    const unsubscribe = client.subscribeState(look);
    look();
  });
}
