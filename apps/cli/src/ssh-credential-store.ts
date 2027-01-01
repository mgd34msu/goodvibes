/**
 * With `--ssh`, GoodVibes works with data that goes when it ends. The keys, sign-ins and connections that the person
 * enters meanwhile are saved in the GoodVibes of this computer too, as anywhere else.
 */
import { join } from 'node:path';
import { GoodVibesClient, whyNotDone } from '@goodvibes/client-runtime';
import type { Connection, ConnectionInput, ConnectionList } from '@goodvibes/contracts';
import { dropConnection, isOwnName, storeConnection, type LastingPlace } from '@goodvibes/daemon';
import { readConnectionFile } from '@goodvibes/driver-native';
import type { EncryptedSecretsStore } from '@goodvibes/secrets';
import { openVault } from './host-keys.ts';

/** What belongs to the data that goes: its mailboxes, servers, cards and links, and who that GoodVibes is to others. Connections are saved by themselves. */
const BELONGS_THERE = new RegExp(`^(?:GOODVIBES_(?:CLOUDFLARE|CLUSTER|RELAY|MCP_OAUTH)_|(?:${[
  'acp\\.agent', 'calendar\\.account', 'calendar\\.subscription', 'channels\\.target', 'cluster', 'drivers\\.account', 'email\\.account', 'hooks\\.url', 'host',
  'mcp', 'oidc', 'payments\\.card', 'peer', 'peers', 'peer_link', 'provider\\.connection', 'provider\\.pool', 'push',
].join('|')})\\.)`);

/** A service that has only just begun is waited for. */
const LONGEST_MS = 60_000;

interface Service {
  readonly wsUrl: string;
  readonly token: string;
}

type Call = <T>(method: string, params: object) => Promise<T>;

interface Ways<T> {
  readonly through: (call: Call) => Promise<T>;
  /** Straight into the data, where no service runs. */
  readonly without: (secrets: EncryptedSecretsStore) => Promise<T>;
}

/** `findService` gives the service of this computer, or nothing when none runs. */
export function savedAtHome(dataDir: string, findService: () => Promise<Service | undefined>): LastingPlace {
  const path = join(dataDir, 'providers.json');
  /** The ids that connections have there, when they are not the same. */
  const ids = new Map<string, string>();
  let last: Promise<unknown> = Promise.resolve();

  const save = async <T>({ through, without }: Ways<T>): Promise<T> => {
    const service = await findService();
    if (!service) {
      const secrets = await openVault(dataDir, { writesAside: true });
      const saved = await without(secrets);
      await secrets.allWritten();
      return saved;
    }
    const client = new GoodVibesClient({ wsUrl: service.wsUrl, token: service.token, reconnect: false, compact: true });
    try {
      await client.connect();
      return await through((method, params) => client.call(method, params));
    } finally {
      client.disconnect();
    }
  };
  /** One after the other, in the order in which they were entered. */
  const inTurn = async <T>(ways: Ways<T>): Promise<T> => {
    const saved = last.then(() => save(ways));
    last = saved.catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('GoodVibes on this computer does not answer.')), LONGEST_MS);
    });
    try {
      return await Promise.race([saved, late]);
    } catch (err) {
      throw new Error(whyNotDone('This is only kept until you leave, as it could not be saved in the GoodVibes of this computer', err), { cause: err });
    } finally {
      clearTimeout(timer);
    }
  };
  const isIn = (connections: readonly { readonly id: string }[], id: string): boolean => connections.some((one) => one.id === id);

  return {
    saveKeys: async (changes) => {
      const lasting = Object.fromEntries(Object.entries(changes).filter(([name]) => !BELONGS_THERE.test(name)));
      if (Object.keys(lasting).length === 0) return;
      await inTurn({
        through: async (call) => { await call('secrets.setAll', { secrets: lasting }); },
        without: (secrets) => secrets.save(lasting),
      });
    },
    saveConnection: async (id, input) => {
      const known = input.id === undefined ? undefined : ids.get(id) ?? id;
      /** One that is no longer there is saved anew. */
      const asThere = (connections: readonly { readonly id: string }[]): ConnectionInput => ({
        ...input, id: known !== undefined && isIn(connections, known) ? known : undefined,
      });
      ids.set(id, await inTurn({
        through: async (call) => {
          const { connections } = await call<ConnectionList>('providers.connections.list', {});
          return (await call<Connection>('providers.connections.save', asThere(connections))).id;
        },
        without: async (secrets) => (
          (await storeConnection({ path, secrets, isTaken: isOwnName }, asThere(readConnectionFile(path).entries))).id
        ),
      }));
    },
    removeConnection: async (id) => {
      const known = ids.get(id) ?? id;
      ids.delete(id);
      await inTurn({
        through: async (call) => {
          const { connections } = await call<ConnectionList>('providers.connections.list', {});
          if (isIn(connections, known)) await call('providers.connections.remove', { id: known });
        },
        without: async (secrets) => {
          if (isIn(readConnectionFile(path).entries, known)) await dropConnection({ path, secrets }, known);
        },
      });
    },
  };
}
