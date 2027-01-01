/** The addresses at which the person's own web server passes GoodVibes on, as both apps show and change them. */
import type { ProgramRpcCall } from './program-models.ts';

export interface OwnAddress {
  /** As a browser names the pages from there; with a `*` for every name right below a domain. */
  readonly address: string;
  /** The preview of a dev server is there, and a preview never counts as GoodVibes. */
  readonly isPreview: boolean;
}

export const OWN_ADDRESS_WORDS = {
  title: 'Addresses of your own web server',
  about: 'If a web server of yours passes GoodVibes on, add the address you open there: GoodVibes only answers pages from addresses it knows. What you open with Tailscale or Cloudflare in GoodVibes needs no entry here.',
  field: 'Address in the browser',
  example: 'https://goodvibes.example.com',
  isPreview: 'The preview of a dev server is there, so GoodVibes can\'t be opened at it.',
} as const;

export const aboutRemovingAddress = (address: string): string => `GoodVibes no longer works in a browser that opens it at ${address}.`;

export async function readOwnAddresses(call: ProgramRpcCall): Promise<readonly OwnAddress[]> {
  const { addresses } = await call('settings.allowedOrigins.list', {}) as { readonly addresses: readonly OwnAddress[] };
  return addresses;
}

export async function addOwnAddress(call: ProgramRpcCall, typed: string): Promise<string> {
  const { address, isNew } = await call('settings.allowedOrigins.add', { address: typed }) as { readonly address: string; readonly isNew: boolean };
  return isNew ? `GoodVibes can be opened at ${address} now.` : `${address} is in the list already.`;
}

export async function removeOwnAddress(call: ProgramRpcCall, address: string): Promise<string> {
  await call('settings.allowedOrigins.remove', { address });
  return `${address} is removed.`;
}
