/** Where the other machines can reach this one. */
import { networkHosts } from '@goodvibes/sandbox';
import { z } from 'zod';

const MAX_ADDRESSES = 32;
export const AddressesSchema = z.array(z.string().max(300).regex(/^wss?:\/\//)).max(MAX_ADDRESSES);

/** The addresses for a listener on `host`. None when only this computer can reach it. */
export const ownAddresses = (host: string, port: number): string[] =>
  networkHosts(host).slice(0, MAX_ADDRESSES).map((one) => `ws://${one}:${port}/mesh`);
