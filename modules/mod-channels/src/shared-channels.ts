/** The channels as the other machines of the group have them too. An address that is a secret goes there with the other keys. */
import type { SharedList } from '@goodvibes/contracts';
import { z } from 'zod';
import type { ChannelManager } from './index.ts';

export const SharedChannelSchema = z.object({
  kind: z.string(),
  label: z.string(),
  /** Without what is secret in it. */
  target: z.string(),
  /** The ID of the chat, for one that is given by its name, once it is known. */
  chatId: z.string().optional(),
  enabled: z.boolean(),
  projectId: z.string().nullable(),
  allowedSenderIds: z.string().nullable(),
  quarantineNonOwner: z.boolean(),
  accountCode: z.string().nullable(),
  /** Whether the user has begun or stopped listening to it; null when they did neither. */
  isListenedTo: z.boolean().nullable(),
  createdAt: z.number(),
});
export type SharedChannel = z.infer<typeof SharedChannelSchema>;

export const sharedChannels = (manager: () => ChannelManager): SharedList => ({
  name: 'channels',
  all: () => manager().sharedChannels(),
  get: (id) => manager().sharedChannels(id).get(id),
  put: (id, value) => manager().putShared(id, SharedChannelSchema.parse(value)),
  remove: (id) => { manager().removeProfile(id); },
});
