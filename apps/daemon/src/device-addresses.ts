/** Where other devices open GoodVibes, so that the apps and the command line give out an address that works there. */
import { z } from 'zod';
import type { ModuleContext } from '@goodvibes/contracts';
import { isForOthers, networkHosts } from '@goodvibes/sandbox';
import type { DaemonContext } from './daemon-context.ts';
import { isPreviewOrigin } from './preview-addresses.ts';
import { allowedOrigins, tunnelOrigin } from './remote-origins.ts';

type Known = Pick<DaemonContext, 'sink' | 'live' | 'host' | 'managedPolicy' | 'tailscaleOrigins' | 'getBoundPort'>;

/** Those with https:// first, and among them what opens from everywhere. None when only this computer can open it. */
export async function addressesForDevices({ sink, live, host, managedPolicy, tailscaleOrigins, getBoundPort }: Known): Promise<string[]> {
  if (managedPolicy?.limits?.allowRemoteAccess === false) return [];
  await tailscaleOrigins?.look({ isAnew: true });
  const cloudflare = live.cloudflareService?.manager;
  const name = cloudflare?.connector.status().state === 'connected' ? cloudflare.nameInUse() : undefined;
  const isForPeople = (address: string): boolean => {
    if (address.includes('*') || !URL.canParse(address)) return false;
    const url = new URL(address);
    return isForOthers(url.hostname) && !isPreviewOrigin(sink, url);
  };
  const all = [
    tunnelOrigin(sink),
    name && `https://${name}`,
    // Without https:// a computer has two names there. The long one works in every app.
    ...tailscaleOrigins?.addresses.filter((address) => new URL(address).hostname.includes('.')) ?? [],
    ...allowedOrigins(sink).filter(isForPeople),
    ...networkHosts(host).map((one) => `http://${one}:${getBoundPort()}`),
  ].flatMap((address) => (address ? [address.replace(/\/+$/, '')] : []));
  const isPlain = (address: string): number => Number(address.startsWith('http:'));
  return [...new Set(all)].sort((a, b) => isPlain(a) - isPlain(b));
}

export function registerDeviceAddressRpc(ctx: ModuleContext, known: Known): void {
  ctx.registerRpc({
    method: 'daemon.addresses',
    riskClass: 'read',
    description: 'List the addresses at which other devices can open GoodVibes, the best one first',
    inputSchema: z.object({}).optional(),
    handler: async () => ({ addresses: await addressesForDevices(known) }),
  });
}
