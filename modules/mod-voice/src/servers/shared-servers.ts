/**
 * The user's speech servers as the other machines of the group have them too, each under the same id, so that what was
 * chosen for a part of speech is the same one everywhere. Their keys go there with the other keys, and each machine asks a
 * server itself what it can do.
 */
import { entryOfKey, isThisComputer, speechServerKey, SpeechServerSchema, type SharedList, type SpeechServer } from '@goodvibes/contracts';
import { z } from 'zod';
import type { OwnServers } from './custom-servers.ts';

const SharedServerSchema = SpeechServerSchema.pick({ name: true, address: true }).extend({ hasKey: z.boolean() });

/** Another computer would find itself at such an address. */
const isOnlyHere = ({ address }: SpeechServer): boolean => {
  const url = URL.parse(address);
  return url === null || isThisComputer(url.hostname);
};

export function sharedServers(servers: () => OwnServers): SharedList {
  const all = (): Map<string, z.infer<typeof SharedServerSchema>> => new Map(servers().listed()
    .filter((server) => !isOnlyHere(server))
    .map(({ id, name, address, hasKey }) => [id, { name, address, hasKey }]));
  return {
    name: 'speech-servers',
    all,
    get: (id) => all().get(id),
    put: async (id, value) => {
      const { hasKey, ...server } = SharedServerSchema.parse(value);
      if (hasKey && !servers().hasKey(id)) return 'later';
      await servers().save({ id, ...server });
      return 'put';
    },
    remove: async (id) => { await servers().remove(id, true); },
    isOnlyHere: (id) => servers().listed().some((server) => server.id === id && isOnlyHere(server)),
    ofKey: entryOfKey(speechServerKey(''), (id) => servers().listed().some((server) => server.id === id)),
  };
}
