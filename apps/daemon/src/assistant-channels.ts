/** What the assistant has to do with the messaging channels: it answers in those without a project, and writes to those the user has chosen. */
import type { DaemonLiveServices } from './daemon-context.ts';

/** A message from a channel, on its way to the machine the assistant works on. The machines call this among themselves. */
export const ARRIVED_CALL = 'assistant.arrived';

/** The channels that get what the assistant writes by itself: some get only what can't go on without the user or can't wait. */
export function chosenChannels({ assistant, channelManager }: Pick<DaemonLiveServices, 'assistant' | 'channelManager'>, isUrgent: boolean): string[] {
  if (!assistant || !channelManager) return [];
  return assistant.settings.channels
    .filter(({ id, gets }) => (isUrgent || gets === 'everything') && channelManager.getProfile(id) !== undefined)
    .map(({ id }) => id);
}
