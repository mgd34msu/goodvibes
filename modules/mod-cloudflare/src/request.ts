import { requestFromService, resolveSafePublicDestination, type DnsLookupFn } from '@goodvibes/sandbox';
import type { CloudflareFetchLike } from './types.ts';

/**
 * A request to a server of `who` on the internet, never to one in this network. It may take as long as something still comes.
 * An answer that sends on to another address is not followed.
 */
export async function requestPublic(
  who: string,
  url: URL,
  request: { readonly method: string; readonly headers: Record<string, string>; readonly body?: string | undefined },
  { fetchImpl, dnsLookupFn }: { readonly fetchImpl: CloudflareFetchLike; readonly dnsLookupFn?: DnsLookupFn | undefined },
): Promise<Response> {
  const addresses = fetchImpl === fetch || dnsLookupFn
    ? (await resolveSafePublicDestination(url.toString(), dnsLookupFn, { requireHttps: true })).addresses
    : [];
  return requestFromService(who, url, { ...request, addresses, fetchImpl });
}
