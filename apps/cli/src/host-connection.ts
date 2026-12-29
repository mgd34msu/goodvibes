import { GoodVibesClient, type ClientAccess, type ClientRoute } from '@goodvibes/client-runtime';
import { accessWith, connectOrFail, HostNotPairedError, neverPaired, whyNoConnection, type HostAccess } from '@goodvibes/client-runtime/hosts';
import type { ShellSnapshot } from '@goodvibes/contracts';
import type { SavedHostProfile } from './cli-hosts.ts';
import { readHostKey } from './host-keys.ts';

export interface HostClientOptions {
  readonly environmentId: string;
  readonly routes: readonly ClientRoute[];
  readonly token?: string | undefined;
  readonly renewAccess?: (() => Promise<ClientAccess | null>) | undefined;
  /** For the full screen, which shows a reply from its pieces. A chat that is written line by line takes the text from its end. */
  readonly isFullScreen: boolean;
}

export const createHostClient = (opts: HostClientOptions): GoodVibesClient => new GoodVibesClient({
  environmentId: opts.environmentId,
  routes: opts.routes,
  ...(opts.token ? { token: opts.token } : {}),
  ...(opts.renewAccess ? { renewAccess: opts.renewAccess } : {}),
  reconnect: true,
  compact: true,
  showsFiles: false,
  textsOnce: opts.isFullScreen,
});

export const readHostAccess = async (dataDir: string, host: SavedHostProfile): Promise<HostAccess> =>
  accessWith(host, await readHostKey(dataDir, host));

export interface OpenHost {
  readonly host: SavedHostProfile;
  readonly access: HostAccess;
  readonly client: GoodVibesClient;
  readonly snapshot: ShellSnapshot;
}

/** Connects to a saved host. `forget` is called when that says that it has removed this computer, with the key it refused. */
export async function openHost(
  dataDir: string,
  host: SavedHostProfile,
  forget: (token: string | undefined) => Promise<void>,
  isFullScreen: boolean,
): Promise<OpenHost> {
  const access = await readHostAccess(dataDir, host);
  if (access.routes.length === 0) throw neverPaired(host);
  const client = createHostClient({ environmentId: host.id, ...access, isFullScreen });
  try {
    await connectOrFail(client, host.id);
    return { host, access, client, snapshot: await client.call<ShellSnapshot>('shell.snapshot', {}) };
  } catch (err) {
    client.dispose();
    const why = await whyNoConnection(err, host, access);
    if (why instanceof HostNotPairedError && why.removal) await forget(access.token);
    throw why;
  }
}
