import { GoodVibesClient, type ClientAccess, type ClientRoute } from '@goodvibes/client-runtime';
import { accessWith, connectOrFail, neverPaired, whyNoConnection, type HostAccess } from '@goodvibes/client-runtime/hosts';
import type { ShellSnapshot } from '@goodvibes/contracts';
import type { SavedHostProfile } from './cli-hosts.ts';
import { readHostKey } from './host-keys.ts';

export interface HostClientOptions {
  readonly environmentId: string;
  readonly routes: readonly ClientRoute[];
  readonly token?: string | undefined;
  readonly renewAccess?: (() => Promise<ClientAccess | null>) | undefined;
}

export const createHostClient = (opts: HostClientOptions): GoodVibesClient => new GoodVibesClient({
  environmentId: opts.environmentId,
  routes: opts.routes,
  ...(opts.token ? { token: opts.token } : {}),
  ...(opts.renewAccess ? { renewAccess: opts.renewAccess } : {}),
  reconnect: true,
  compact: true,
  showsFiles: false,
});

export const readHostAccess = async (dataDir: string, host: SavedHostProfile): Promise<HostAccess> =>
  accessWith(host, await readHostKey(dataDir, host));

export interface OpenHost {
  readonly host: SavedHostProfile;
  readonly access: HostAccess;
  readonly client: GoodVibesClient;
  readonly snapshot: ShellSnapshot;
}

/** Connects to a saved host. */
export async function openHost(dataDir: string, host: SavedHostProfile): Promise<OpenHost> {
  const access = await readHostAccess(dataDir, host);
  if (access.routes.length === 0) throw neverPaired(host);
  const client = createHostClient({ environmentId: host.id, ...access });
  try {
    await connectOrFail(client, host.id);
    return { host, access, client, snapshot: await client.call<ShellSnapshot>('shell.snapshot', {}) };
  } catch (err) {
    client.dispose();
    throw await whyNoConnection(err, host, access);
  }
}
