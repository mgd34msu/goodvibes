/** Where the other machines can reach this one. */
import { networkInterfaces } from 'node:os';
import { z } from 'zod';

const MAX_ADDRESSES = 32;
export const AddressesSchema = z.array(z.string().max(300).regex(/^wss?:\/\//)).max(MAX_ADDRESSES);

/** Every network of this machine; the listener is on all of them. */
export const ANY_ADDRESS = '0.0.0.0';

/** Networks that exist only inside a computer, between it and its containers and virtual machines. */
const INNER_NETWORK = /^(docker|br-|veth|virbr|vmnet|vboxnet|lxc|cni|podman)/;

const isLoopback = (host: string): boolean => host === 'localhost' || host === '::1' || host.startsWith('127.');

/** The addresses for a listener on `host`: that one, or those of the network cards when it is on all of them. None when only this computer can reach it. */
export function ownAddresses(host: string, port: number, cards: ReturnType<typeof networkInterfaces> = networkInterfaces()): string[] {
  const bare = host.replace(/^\[|\]$/g, '');
  const isAll = bare === ANY_ADDRESS || bare === '::';
  const addresses = isAll
    ? Object.entries(cards)
        .filter(([name]) => !INNER_NETWORK.test(name))
        .flatMap(([, all]) => all ?? [])
        // One a card gave itself because it got none reaches nobody.
        .filter(({ internal, address }) => !internal && !/^(169\.254\.|fe[89ab])/i.test(address) && (bare === '::' || !address.includes(':')))
        .map(({ address }) => address)
        .sort((a, b) => Number(a.includes(':')) - Number(b.includes(':')))
        .slice(0, MAX_ADDRESSES)
    : isLoopback(bare) ? [] : [bare];
  return addresses.map((address) => `ws://${address.includes(':') ? `[${address}]` : address}:${port}/mesh`);
}

export const isForOthers = (host: string): boolean => !isLoopback(host.replace(/^\[|\]$/g, ''));
