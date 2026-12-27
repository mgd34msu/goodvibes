import { requestFromService, resolveSafePublicDestination, type DnsLookupFn } from '@goodvibes/sandbox';
import { cloudflareIsOver, type CloudflareFetchLike } from './types.ts';

/** The request was under way when Cloudflare was switched off in GoodVibes, or GoodVibes was stopped. What it asked for may be done. */
export class RequestCutError extends Error {
  constructor() {
    super('Cloudflare was switched off in GoodVibes in the meantime, or GoodVibes is stopping');
    this.name = 'RequestCutError';
  }
}

/** Waits for `work` as long as nobody stops it. Nothing has been asked for then. */
function unlessStopped<T>(work: Promise<T>, stop: AbortSignal | undefined): Promise<T> {
  if (!stop) return work;
  return new Promise<T>((resolve, reject) => {
    const end = (): void => reject(cloudflareIsOver());
    stop.addEventListener('abort', end, { once: true });
    void work.then(resolve, reject).finally(() => stop.removeEventListener('abort', end));
  });
}

/**
 * A request to a server of `who` on the internet, never to one in this network. It may take as long as something still comes,
 * and ends with `stop`. An answer that sends on to another address is not followed.
 */
export async function requestPublic(
  who: string,
  url: URL,
  request: { readonly method: string; readonly headers: Record<string, string>; readonly body?: string | undefined },
  { fetchImpl, dnsLookupFn, stop }: {
    readonly fetchImpl: CloudflareFetchLike;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    /** Its reason is a `RequestCutError`. */
    readonly stop?: AbortSignal | undefined;
  },
): Promise<Response> {
  if (stop?.aborted) throw cloudflareIsOver();
  const addresses = fetchImpl === fetch || dnsLookupFn
    ? (await unlessStopped(resolveSafePublicDestination(url.toString(), dnsLookupFn, { requireHttps: true }), stop)).addresses
    : [];
  return requestFromService(who, url, { ...request, addresses, fetchImpl, stop });
}
