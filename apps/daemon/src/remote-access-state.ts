/** Whether another device can open GoodVibes here: through the relay, a tunnel, a web server of the person's own, this network or Tailscale. */
import { addressesForDevices } from './device-addresses.ts';

/** What was switched on counts also while it has no connection right now, since it connects again by itself as long as the computer is awake. */
export async function isRemoteAccessOn(known: Parameters<typeof addressesForDevices>[0]): Promise<boolean> {
  const { live, managedPolicy } = known;
  if (managedPolicy?.limits?.allowRemoteAccess === false) return false;
  if (live.relayReachabilityController?.snapshot().enabled) return true;
  const cloudflare = live.cloudflareService?.manager;
  if (cloudflare?.isTunnelOpen() && cloudflare.nameInUse() !== undefined) return true;
  return (await addressesForDevices(known)).length > 0;
}
