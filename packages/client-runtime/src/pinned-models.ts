import type { PinnedModels } from '@goodvibes/contracts';
import type { GoodVibesClient } from './client.ts';

/** The lists as they are once a model is pinned or taken down, to be shown at once. */
export const withPin = ({ pinned, recent }: PinnedModels, model: string, isPinned: boolean): PinnedModels =>
  ({ recent, pinned: [...(isPinned ? [model] : []), ...pinned.filter((id) => id !== model)] });

export const pinModel = (client: Pick<GoodVibesClient, 'call'>, model: string, isPinned: boolean): Promise<PinnedModels> =>
  client.call<PinnedModels>('models.pin', { models: [model], pinned: isPinned }, { isRepeatable: true });

export const notPinned = (model: string, isPinned: boolean): string => `${model} could not be ${isPinned ? 'pinned' : 'unpinned'}`;
