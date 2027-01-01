/**
 * A computer can have removed this device while no page was open. It says so on a connection, but none is made to a computer
 * before somebody opens it. So each of them is asked once when the page starts, with one request that can't bring up the
 * question for a passkey.
 */
import { DeviceRemovedError, type ClientRoute, type EnvironmentPoolRecord, type MultiEnvironmentConnectionPool } from '@goodvibes/client-runtime';
import { askIfRemoved } from '@goodvibes/client-runtime/device-removal-check';
import { buildClientRoutes } from '../app/routes-and-cluster.ts';
import { HOST_ENV, isTauriDesktop } from './desktop-bridge.ts';
import type { Pairing } from './relay-pairings.ts';

/** A connection whose computer has removed this device. */
export type RemovedAt = Pick<EnvironmentPoolRecord, 'environmentId' | 'serviceId'>;

/** What this device signs in to a computer with. */
interface Kept {
  readonly environmentId: string;
  readonly routes: readonly ClientRoute[];
  readonly token: string;
  /** Another window may have paired with the host again meanwhile. For a pairing `leave` looks itself. */
  readonly isStillKept?: () => Promise<boolean>;
}

const ofPairing = (pairing: Pairing): Kept => ({
  environmentId: pairing.environmentId,
  token: pairing.token,
  routes: 'relay' in pairing ? [{ kind: 'relay', url: pairing.relay.relayUrl, relay: pairing.relay }] : buildClientRoutes(pairing.wsUrl),
});

/** The hosts of the desktop app aren't among the connections of the page before they are opened. */
async function keptForHosts(): Promise<readonly Kept[]> {
  const { accessOf, environmentOfHost, hostOfNewWindow, readHosts } = await import('./desktop-hosts.ts');
  const hosts = await readHosts();
  /** The window goes there by itself, and hears it then. */
  const next = hostOfNewWindow(hosts);
  const kept = await Promise.all(hosts.filter((host) => host !== next).map(async (host): Promise<readonly Kept[]> => {
    // One whose address was changed needs a new code anyway
    const read = () => accessOf(host).catch(() => undefined);
    const access = await read();
    const token = access?.token;
    if (!access || token === undefined) return [];
    return [{ environmentId: environmentOfHost(host.id), routes: access.routes, token, isStillKept: async () => (await read())?.token === token }];
  }));
  return kept.flat();
}

/**
 * @param shown the connection that is on the screen by now
 * @param leave is also told what the computer was asked with
 */
export async function askComputers(
  pool: MultiEnvironmentConnectionPool,
  pairings: readonly Pairing[],
  shown: () => string,
  leave: (removed: RemovedAt, token: string) => Promise<void>,
): Promise<void> {
  /** One that was opened meanwhile says itself what there is to say, and one that was paired with again has another token. */
  const isStillClosed = ({ environmentId, token }: Kept): boolean => {
    if (pool.isDisposed || environmentId === shown()) return false;
    const client = pool.getClient(environmentId);
    if (!client) return environmentId.startsWith(HOST_ENV);
    const { connection, isRemoved } = client.getState();
    return pool.getToken(environmentId) === token && connection === 'disconnected' && !isRemoved;
  };

  const kept = [...pairings.map(ofPairing), ...(isTauriDesktop() ? await keptForHosts() : [])].filter(isStillClosed);
  await Promise.all(kept.map(async (one) => {
    const { environmentId, routes, token } = one;
    const said = await askIfRemoved(routes, token);
    if (!(said instanceof DeviceRemovedError) || await one.isStillKept?.() === false || !isStillClosed(one)) return;
    await leave({ environmentId, serviceId: said.serviceId }, token);
  }));
}
