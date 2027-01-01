/** Where other computers in the network can reach something that listens here. */
import { networkInterfaces } from 'node:os';

/** Every network of this computer. */
export const ANY_ADDRESS = '0.0.0.0';

/** Networks that exist only inside a computer, between it and its containers and virtual machines. */
const INNER_NETWORK = /^(docker|br-|veth|virbr|vmnet|vboxnet|lxc|cni|podman)/;

const bareHost = (host: string): string => host.replace(/^\[|\]$/g, '');
const isLoopback = (host: string): boolean => host === 'localhost' || host === '::1' || host.startsWith('127.');

/** Whether a listener on `host` can be reached from other computers. */
export const isForOthers = (host: string): boolean => !isLoopback(bareHost(host));

/** The hosts for a listener on `host`, as they stand in an address: that one, or those of the network cards when it is on all of them. */
export function networkHosts(host: string, cards: ReturnType<typeof networkInterfaces> = networkInterfaces()): string[] {
  const bare = bareHost(host);
  if (isLoopback(bare)) return [];
  const isAll = bare === ANY_ADDRESS || bare === '::';
  const hosts = isAll
    ? Object.entries(cards)
        .filter(([name]) => !INNER_NETWORK.test(name))
        .flatMap(([, all]) => all ?? [])
        // One a card gave itself because it got none reaches nobody.
        .filter(({ internal, address }) => !internal && !/^(169\.254\.|fe[89ab])/i.test(address) && (bare === '::' || !address.includes(':')))
        .map(({ address }) => address)
        .sort((a, b) => Number(a.includes(':')) - Number(b.includes(':')))
    : [bare];
  return hosts.map((one) => (one.includes(':') ? `[${one}]` : one));
}
