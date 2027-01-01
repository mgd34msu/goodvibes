/** The addresses of channels as they were entered. They can be on the internet, in the network at home or on this computer. */
import { assertSafeServiceBaseUrl, isAtHome, resolveSafeServiceDestination, type DnsLookupFn, type ResolvedDestination } from '@goodvibes/sandbox';
import { lookedUp } from './channel-errors.ts';

const AS_ENTERED = { allowQuery: true, preserveTrailingSlash: true } as const;

export const notUnencrypted = (host: string): string => `The address has to begin with https:// because ${host} is on the internet.`;

/** Throws for a number on the internet without encryption. Where a name leads is only known when it is looked up. */
export function assertEncrypted(url: URL): void {
  const isNumber = /^[\d.]+$/.test(url.hostname) || url.hostname.includes(':');
  if (isNumber && url.protocol === 'http:' && !isAtHome({ url, addresses: [] })) throw new Error(notUnencrypted(url.hostname));
}

/** Reads an address that belongs to `what`. With something secret in it or sent along, it has to be encrypted on the internet. */
export function ownAddress(entered: string, what: string, isSecret: boolean): URL {
  const url = new URL(assertSafeServiceBaseUrl(entered, `the address of ${what}`, AS_ENTERED));
  if (isSecret) assertEncrypted(url);
  return url;
}

export async function ownDestination(entered: string, what: string, options: {
  readonly isSecret: boolean;
  /** A stand-in for the network gets the address as it is. */
  readonly isLookedUp: boolean;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<ResolvedDestination> {
  const { isSecret, isLookedUp, dnsLookupFn, signal } = options;
  const url = ownAddress(entered, what, isSecret);
  const found = isLookedUp
    ? await lookedUp(resolveSafeServiceDestination(url.toString(), `the address of ${what}`, { ...AS_ENTERED, dnsLookupFn, signal }), signal)
    : { url, addresses: [] };
  if (isSecret && url.protocol === 'http:' && !isAtHome(found)) throw new Error(notUnencrypted(url.hostname));
  return found;
}
