/**
 * Goes on with another machine of the group when the one on screen is off. A device that is paired with one of them is let
 * in by all. While there is a connection, this browser asks for the ways to them and keeps those as it keeps its pairings.
 */
import type { GoodVibesClient, MultiEnvironmentConnectionPool } from '@goodvibes/client-runtime';
import { buildClusterMembershipNodes, type ClusterNodeRouteEntry } from './cluster-routes.ts';
import { isTauriDesktop } from './desktop-bridge.ts';
import { serviceAt } from './pooled-machines.ts';
import { forgetSealed, keepSealed, readSealed } from './relay-pairings.ts';
import { isSharePage } from './share-link-state.ts';

interface Way {
  readonly nodeId: string;
  readonly name: string;
  readonly serviceId?: string | undefined;
  readonly addresses: readonly string[];
  /** The `pairing` isn't told again for a code that is known here. */
  readonly relay?: { readonly id: string; readonly pairing?: string | undefined } | undefined;
}

/** So long the machines of a group wait for one that is silent before another one takes over. A restart takes less. */
const LEFT_AFTER_S = 15;
/** When the page opens, a machine that is on answers sooner than this. */
const OPENS_WITHIN_S = 5;

/** Also where the browser can't keep anything encrypted. Then it lasts as long as the page. */
const known = new Map<string, readonly Way[]>();
const wereConnected = new WeakSet<GoodVibesClient>();

/** By the token of the device, which is the same for all machines, and which nobody can read from this name. */
async function nameOf(token: string): Promise<string | undefined> {
  const digest = await globalThis.crypto.subtle?.digest('SHA-256', new TextEncoder().encode(token));
  return digest && `ways:${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

async function waysOf(token: string): Promise<readonly Way[]> {
  const here = known.get(token);
  if (here) return here;
  const name = await nameOf(token);
  return ((name && await readSealed(name)) ?? []) as readonly Way[];
}

/** Asks the machine that is connected how the others are reached. */
async function keepWays(client: GoodVibesClient, token: string): Promise<void> {
  wereConnected.add(client);
  const before = await waysOf(token);
  const relayOf = (nodeId: string): Way['relay'] => before.find((way) => way.nodeId === nodeId)?.relay;
  const knownCodes = Object.fromEntries(before.flatMap(({ nodeId, relay }) => (relay ? [[nodeId, relay.id]] : [])));
  const { machines } = await client.call<{ readonly machines: readonly Way[] }>('machines.ways', { knownCodes });
  // One that is off, or has its relay switched off, may be reached that way again later.
  const now = machines.map((way) => (way.relay?.pairing === undefined ? { ...way, relay: relayOf(way.nodeId) } : way));
  known.set(token, now);
  const name = await nameOf(token);
  if (!name || JSON.stringify(now) === JSON.stringify(before)) return;
  if (now.length > 0) await keepSealed(name, now);
  else forgetSealed(name);
}

/** Resolves after so many seconds in which the page was in front and awake. A phone that wakes up has its connection back at once. */
function secondsInFront(count: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    let left = count;
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      left = document.visibilityState === 'visible' && now - last < 3_000 ? left - 1 : count;
      last = now;
      if (left <= 0) end();
    }, 1_000);
    const end = (): void => {
      clearInterval(timer);
      resolve();
    };
    signal.addEventListener('abort', end, { once: true });
  });
}

const routesOf = ({ nodeId, name, addresses, relay }: Way): readonly ClusterNodeRouteEntry[] => {
  const machine = { nodeId, label: name, online: true, draining: false };
  return [
    ...addresses.map((url): ClusterNodeRouteEntry => ({ ...machine, id: `${nodeId}:${url}`, url, kind: 'public' })),
    ...(relay?.pairing === undefined ? [] : [{ ...machine, id: `${nodeId}:relay`, url: '', kind: 'relay' as const, relayPayload: relay.pairing }]),
  ];
};

/**
 * While the machine of `shown` is connected, this keeps how the others are reached. Otherwise it waits for that one, and
 * connects with the others when it stays away. Gives the first one that is there and what to say of it, or nothing once
 * `signal` says that the machine is back.
 */
export async function machineInstead(
  pool: MultiEnvironmentConnectionPool | null, shown: string, isConnected: boolean, signal: AbortSignal,
): Promise<{ readonly id: string; readonly client: GoodVibesClient; readonly said: string } | undefined> {
  const client = pool?.getClient(shown);
  const token = pool?.getToken(shown);
  if (!pool || !client || !token || isTauriDesktop() || isSharePage()) return undefined;
  if (isConnected) {
    await keepWays(client, token);
    return undefined;
  }
  const service = client.getState().serviceId ?? serviceAt(shown);
  const ways = await waysOf(token);
  const isShown = ({ nodeId, serviceId }: Way): boolean => nodeId === shown || (serviceId !== undefined && serviceId === service);
  const others = ways.filter((way) => !isShown(way));
  const nodes = buildClusterMembershipNodes(others.flatMap(routesOf));
  if (nodes.length === 0) return undefined;
  await secondsInFront(wereConnected.has(client) ? LEFT_AFTER_S : OPENS_WITHIN_S, signal);
  if (signal.aborted || pool.isDisposed) return undefined;

  const ids = nodes.map(({ environmentId }) => environmentId);
  const isThere = (id: string): boolean => pool.getClient(id)?.getState().connection === 'connected';
  const wasThere = ids.filter(isThere);
  for (const node of nodes) if (!isThere(node.environmentId)) pool.registerEnvironment({ ...node, token });
  const found = await new Promise<string | undefined>((resolve) => {
    const look = (): void => {
      const first = ids.find(isThere);
      if (first === undefined && !signal.aborted && !pool.isDisposed) return;
      stop();
      resolve(signal.aborted ? undefined : first);
    };
    const stop = pool.subscribe(look);
    signal.addEventListener('abort', look, { once: true });
    for (const id of ids) {
      if (isThere(id)) continue;
      // The first connection is tried once, and one that is resumed until it is there.
      void pool.connectEnvironment(id).then(({ ok }) => {
        const other = pool.getClient(id);
        if (!ok && !signal.aborted && other && !other.isClosed) void other.resume().catch(() => {});
      });
    }
    look();
  });
  for (const id of ids) if (id !== found && !wasThere.includes(id)) pool.getClient(id)?.disconnect();
  const other = found === undefined ? undefined : pool.getClient(found);
  if (found === undefined || !other) return undefined;
  const away = ways.find(isShown)?.name ?? 'The machine you were on';
  return { id: found, client: other, said: `${away} can’t be reached. You are on ${nodes.find(({ environmentId }) => environmentId === found)?.label ?? 'another one'} now.` };
}
